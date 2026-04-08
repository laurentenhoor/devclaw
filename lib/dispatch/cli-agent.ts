/**
 * cli-agent.ts — Dispatch workers via external CLI agents (Claude Code, Codex, Copilot, etc.)
 *
 * Instead of dispatching through OpenClaw gateway sessions, spawns a CLI agent
 * process that implements the task directly. Uses the agent's native auth and
 * tool system, bypassing OpenClaw's provider layer entirely.
 *
 * Designed to be CLI-agnostic: the command, args, and flags are all configurable.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { log as auditLog } from "../audit.js";
import { executeCompletion } from "../services/pipeline.js";
import { deactivateWorker, resolveRepoPath } from "../projects/index.js";
import type { RunCommand } from "../context.js";
import { loadWorkflow } from "../workflow/index.js";
import { DATA_DIR } from "../setup/migrate-layout.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type CliAgentConfig = {
  /** CLI binary name or path (e.g. "claude", "codex", "gh") */
  command: string;
  /** Base args before the prompt (e.g. ["--print", "--permission-mode", "bypassPermissions"]) */
  baseArgs: string[];
  /** Flag to specify the model (e.g. "--model"). Omit to skip model selection. */
  modelFlag?: string;
  /** Flag to resume a session (e.g. "--resume"). Omit to disable session resume. */
  resumeFlag?: string;
  /**
   * Flag to pass the prompt as a CLI argument (e.g. "-p"). If omitted,
   * prompt is sent via stdin (preferred — no argv exposure or size limits).
   *
   * Security: promptFlag backends expose the full prompt in the child
   * process argv, visible to same-user process listings. Only use in
   * trusted environments (e.g., dedicated containers). A hard size guard
   * (MAX_PROMPT_FLAG_BYTES) rejects prompts that exceed safe argv limits.
   */
  promptFlag?: string;
  /** Flag to set the working directory (e.g. "--workdir"). If not set, uses cwd option. */
  workdirFlag?: string;
  /** Additional environment variables for the CLI process */
  env?: Record<string, string>;
  /** Maximum stdout/stderr buffer size in bytes (default: 1MB). Prevents memory issues with long-running agents. */
  maxOutputBytes?: number;
};

export const CLI_AGENT_DEFAULTS: CliAgentConfig = {
  command: "claude",
  baseArgs: ["--print", "--permission-mode", "bypassPermissions", "--output-format", "text"],
  modelFlag: "--model",
  resumeFlag: "--resume",
  maxOutputBytes: 1_048_576, // 1MB
};

/**
 * Hard limit for prompts delivered via promptFlag (argv).
 * macOS ARG_MAX is 262144 bytes (shared with env); Linux is typically 2MB+.
 * 200KB leaves headroom for env vars and other args.
 */
const MAX_PROMPT_FLAG_BYTES = 200 * 1024; // 200 KiB

/** Map role to the correct "success" completion result. */
const ROLE_SUCCESS_RESULT: Record<string, string> = {
  developer: "done",
  architect: "done",
  tester: "pass",
  reviewer: "approve",
};

export type CliDispatchOpts = {
  config: CliAgentConfig;
  model: string;
  taskMessage: string;
  roleInstructions: string;
  repoPath: string;
  /** Pre-generated tracking ID for this dispatch. Used for slot state, process tracking, and audit. */
  trackingSessionId: string;
  /** CLI resume session ID to pass via --resume flag. Null for fresh dispatches. */
  resumeSessionId: string | null;
  /** Metadata for audit and state management */
  workspaceDir: string;
  projectSlug: string;
  projectName: string;
  issueId: number;
  role: string;
  level: string;
  slotIndex: number;
  channels: Array<{ channelId: string; channel: string }>;
  pluginConfig?: Record<string, unknown>;
  runCommand: RunCommand;
};

// ---------------------------------------------------------------------------
// Active process tracking (for health checks)
// ---------------------------------------------------------------------------

type TrackedProcess = { pid: number | undefined; startTime: string; issueId: number; sessionId: string };

/** Tracked CLI agent processes, keyed by sessionId (unique per spawn). */
const activeProcesses = new Map<string, TrackedProcess>();

/** Slot → sessionId index for fast lookup by slot coordinates. */
const slotIndex = new Map<string, string>();

function slotKey(projectSlug: string, role: string, level: string, idx: number): string {
  return `${projectSlug}-${role}-${level}-${idx}`;
}

/**
 * Get all active CLI agent processes. Used by health checks.
 */
export function getActiveCliProcesses(): Map<string, TrackedProcess> {
  return activeProcesses;
}

/**
 * Check if a worker slot is being served by an active CLI agent process.
 * Health checks should call this before treating a worker as stale.
 */
export function isCliAgentActive(projectSlug: string, role: string, level: string, idx: number): boolean {
  const key = slotKey(projectSlug, role, level, idx);
  const sid = slotIndex.get(key);
  return sid !== undefined && activeProcesses.has(sid);
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

/**
 * Spawn a CLI agent process to implement a task.
 *
 * Fire-and-forget: the process runs in the background. On exit,
 * completion is handled automatically via executeCompletion().
 *
 * Prompt delivery depends on the backend:
 * - stdin (default): avoids arg-length limits and keeps the prompt out of
 *   argv and process listings.
 * - promptFlag (e.g. "-p"): for CLIs that require the prompt as a flag arg.
 *   The prompt is passed directly in argv — it will appear in process
 *   listings. This is inherent to flag-based CLIs; no workaround exists.
 *   A hard size guard (MAX_PROMPT_FLAG_BYTES) rejects oversized prompts.
 *   Only suitable for trusted environments.
 */
export function spawnCliAgent(opts: CliDispatchOpts): { sessionId: string } {
  const { config, model, taskMessage, roleInstructions, repoPath, trackingSessionId, resumeSessionId } = opts;
  const resolvedRepo = resolveRepoPath(repoPath);

  // Build the full prompt (role instructions + task message)
  const fullPrompt = roleInstructions.trim()
    ? `${roleInstructions.trim()}\n\n---\n\n${taskMessage}`
    : taskMessage;

  // Build CLI args
  const args = [...config.baseArgs];

  // Strip provider prefix (e.g. "anthropic/claude-sonnet-4-6" → "claude-sonnet-4-6")
  // CLI agents use model names directly, not OpenClaw provider-prefixed IDs.
  const cliModel = model.includes("/") ? model.split("/").slice(1).join("/") : model;

  if (config.modelFlag && model) {
    args.push(config.modelFlag, cliModel);
  }

  if (resumeSessionId && config.resumeFlag) {
    args.push(config.resumeFlag, resumeSessionId);
  }

  if (config.workdirFlag) {
    args.push(config.workdirFlag, resolvedRepo);
  }

  // For promptFlag backends: enforce hard size guard. The prompt goes directly
  // into argv, which is bounded by OS ARG_MAX and visible in process listings.
  // Reject rather than truncate to avoid silent behavior changes.
  if (config.promptFlag) {
    const promptBytes = Buffer.byteLength(fullPrompt, "utf-8");
    if (promptBytes > MAX_PROMPT_FLAG_BYTES) {
      const msg = `Prompt too large for promptFlag backend (${promptBytes} bytes, max ${MAX_PROMPT_FLAG_BYTES}). Use a stdin-capable backend or reduce context.`;
      auditLog(opts.workspaceDir, "cli_agent_prompt_too_large", {
        project: opts.projectName, issue: opts.issueId, role: opts.role,
        promptBytes, maxBytes: MAX_PROMPT_FLAG_BYTES, command: config.command,
      }).catch(() => {});
      handleCliAgentExit({
        ...opts,
        exitCode: 1, signal: null,
        stdout: "", stderr: msg,
        sessionId: trackingSessionId,
      }).catch(() => {});
      return { sessionId: trackingSessionId };
    }
    args.push(config.promptFlag, fullPrompt);
  }

  const sk = slotKey(opts.projectSlug, opts.role, opts.level, opts.slotIndex);

  const env = {
    ...process.env,
    ...(config.env ?? {}),
  };

  let child: ChildProcess;
  try {
    child = spawn(config.command, args, {
      cwd: config.workdirFlag ? undefined : resolvedRepo,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: false,
    });
  } catch (err) {
    // Synchronous spawn failure (e.g. invalid command)
    auditLog(opts.workspaceDir, "cli_agent_spawn_error", {
      project: opts.projectName, issue: opts.issueId, role: opts.role,
      command: config.command, error: (err as Error).message,
    }).catch(() => {});
    handleCliAgentExit({
      ...opts,
      exitCode: 1, signal: null,
      stdout: "", stderr: (err as Error).message,
      sessionId: trackingSessionId,
    }).catch(() => {});
    return { sessionId: trackingSessionId };
  }

  // Write prompt via stdin for backends without promptFlag
  if (!config.promptFlag && child.stdin) {
    child.stdin.write(fullPrompt);
    child.stdin.end();
  } else if (child.stdin) {
    child.stdin.end();
  }

  // Track the process by sessionId (unique) with slot index for lookup
  activeProcesses.set(trackingSessionId, {
    pid: child.pid,
    startTime: new Date().toISOString(),
    issueId: opts.issueId,
    sessionId: trackingSessionId,
  });
  slotIndex.set(sk, trackingSessionId);

  // Collect output for audit (with size cap to prevent memory issues)
  const maxBytes = config.maxOutputBytes ?? 1_048_576;
  let stdout = "";
  let stderr = "";
  let stdoutBytes = 0;
  let stderrBytes = 0;
  child.stdout?.on("data", (chunk: Buffer) => {
    if (stdoutBytes < maxBytes) { stdout += chunk.toString(); stdoutBytes += chunk.length; }
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    if (stderrBytes < maxBytes) { stderr += chunk.toString(); stderrBytes += chunk.length; }
  });

  // Cleanup helper — only removes tracking if sessionId matches (prevents race with re-dispatch)
  function cleanupTracking() {
    if (activeProcesses.get(trackingSessionId)?.sessionId === trackingSessionId) {
      activeProcesses.delete(trackingSessionId);
    }
    if (slotIndex.get(sk) === trackingSessionId) {
      slotIndex.delete(sk);
    }
  }

  // Handle spawn errors (e.g. command not found, ENOENT, permission denied)
  child.on("error", (err) => {
    cleanupTracking();
    handleCliAgentExit({
      ...opts,
      exitCode: 1, signal: null,
      stdout, stderr: stderr + `\nSpawn error: ${err.message}`,
      sessionId: trackingSessionId,
    }).catch((exitErr) => {
      auditLog(opts.workspaceDir, "cli_agent_error", {
        project: opts.projectName, issue: opts.issueId, role: opts.role,
        error: (exitErr as Error).message,
      }).catch(() => {});
    });
  });

  // Handle completion on exit
  child.on("exit", (code, signal) => {
    cleanupTracking();
    handleCliAgentExit({
      ...opts,
      exitCode: code,
      signal,
      stdout,
      stderr,
      sessionId: trackingSessionId,
    }).catch((err) => {
      auditLog(opts.workspaceDir, "cli_agent_error", {
        project: opts.projectName,
        issue: opts.issueId,
        role: opts.role,
        error: (err as Error).message,
      }).catch(() => {});
    });
  });

  // Audit the dispatch
  auditLog(opts.workspaceDir, "cli_agent_dispatch", {
    project: opts.projectName,
    issue: opts.issueId,
    role: opts.role,
    level: opts.level,
    command: config.command,
    model: cliModel,
    modelProvider: model,
    pid: child.pid,
    sessionId: trackingSessionId,
    resumed: !!resumeSessionId,
  }).catch(() => {});

  return { sessionId: trackingSessionId };
}

// ---------------------------------------------------------------------------
// Completion handling
// ---------------------------------------------------------------------------

/**
 * Resolve the completion result based on exit code and role.
 * Exit 0 → role-appropriate success result.
 * Non-zero → "blocked" (valid for all roles).
 */
function resolveCompletionResult(role: string, exitCode: number | null): string {
  if (exitCode !== 0) return "blocked";
  return ROLE_SUCCESS_RESULT[role] ?? "done";
}

async function handleCliAgentExit(opts: CliDispatchOpts & {
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  sessionId: string;
}): Promise<void> {
  const { workspaceDir, projectSlug, projectName, issueId, role, level, slotIndex: si,
    exitCode, signal, stdout, stderr, sessionId } = opts;

  // Save output for debugging (truncate to avoid unbounded disk writes)
  try {
    const logDir = join(workspaceDir, DATA_DIR, "cli-agent-logs");
    await mkdir(logDir, { recursive: true });
    const maxLogSize = 512_000; // 500KB per log file
    const truncatedStdout = stdout.length > maxLogSize ? stdout.slice(0, maxLogSize) + "\n[truncated]" : stdout;
    const truncatedStderr = stderr.length > maxLogSize ? stderr.slice(0, maxLogSize) + "\n[truncated]" : stderr;
    await writeFile(
      join(logDir, `${projectSlug}-${issueId}-${role}-${Date.now()}.log`),
      `Exit code: ${exitCode}\nSignal: ${signal}\nSession: ${sessionId}\n\n--- STDOUT ---\n${truncatedStdout}\n\n--- STDERR ---\n${truncatedStderr}`,
    );
  } catch { /* best-effort */ }

  // Determine result based on exit code and role
  const result = resolveCompletionResult(role, exitCode);
  const summary = exitCode === 0
    ? `CLI agent completed successfully (${result})`
    : `CLI agent exited with code ${exitCode}${signal ? ` (signal: ${signal})` : ""}`;

  // Verify the current slot still belongs to this issue before completing.
  // This prevents a race where an old process clears a newer worker's state.
  try {
    const { readProjects, getRoleWorker } = await import("../projects/index.js");
    const data = await readProjects(workspaceDir);
    const project = data.projects[projectSlug];
    if (project) {
      const roleWorker = getRoleWorker(project, role);
      const slot = roleWorker.levels[level]?.[si];
      const typedSlot = slot as { issueId?: unknown; active?: boolean; sessionKey?: string } | undefined;
      const slotActive = typedSlot?.active === true;
      const slotIssueMatches = typedSlot?.issueId != null && String(typedSlot.issueId) === String(issueId);
      const slotSessionMatches = typedSlot?.sessionKey != null && typedSlot.sessionKey === sessionId;
      if (!typedSlot || !slotActive || !slotIssueMatches || !slotSessionMatches) {
        await auditLog(workspaceDir, "cli_agent_stale_exit", {
          project: projectName, issue: issueId, role,
          currentSlotIssue: typedSlot?.issueId,
          currentSlotSessionKey: typedSlot?.sessionKey,
          currentSlotActive: slotActive,
          message: "Slot not active or reassigned — skipping completion for stale process",
        });
        return;
      }
    }
  } catch {
    // If we can't read state, proceed with completion (fail-open for deactivation)
  }

  // Execute completion via the standard pipeline.
  try {
    const { loadProjectBySlug } = await import("../projects/index.js");
    const { createProvider } = await import("../providers/index.js");
    const project = await loadProjectBySlug(workspaceDir, projectSlug);
    const { provider } = await createProvider({
      repo: project.repo,
      provider: project.provider ?? "github",
      runCommand: opts.runCommand,
    });
    const workflow = await loadWorkflow(workspaceDir, projectName);

    await executeCompletion({
      workspaceDir,
      projectSlug,
      role,
      result,
      issueId,
      summary,
      provider,
      repoPath: resolveRepoPath(project.repo),
      projectName,
      channels: opts.channels,
      pluginConfig: opts.pluginConfig,
      level,
      slotIndex: si,
      workflow,
      runCommand: opts.runCommand,
    });
  } catch (err) {
    // If completion pipeline fails, at least deactivate the worker slot
    try {
      await deactivateWorker(workspaceDir, projectSlug, role, {
        level,
        slotIndex: si,
        issueId: String(issueId),
      });
    } catch { /* best-effort */ }
    await auditLog(workspaceDir, "cli_agent_completion_error", {
      project: projectName, issue: issueId, role, result,
      error: (err as Error).message,
    }).catch(() => {});
  }

  await auditLog(workspaceDir, "cli_agent_exit", {
    project: projectName, issue: issueId, role,
    exitCode, signal, result, sessionId,
  });
}
