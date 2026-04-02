/**
 * cli-agent.ts — Dispatch workers via external CLI agents (Claude Code, Codex, Copilot, etc.)
 *
 * Instead of dispatching through OpenClaw gateway sessions, spawns a CLI agent
 * process that implements the task directly. Uses the agent's native auth and
 * tool system, bypassing OpenClaw's provider layer entirely.
 *
 * Designed to be CLI-agnostic: the command, args, and flags are all configurable.
 */
import { spawn } from "node:child_process";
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
  /** Flag to set the working directory (e.g. "--workdir"). If not set, uses cwd option. */
  workdirFlag?: string;
  /** Additional environment variables for the CLI process */
  env?: Record<string, string>;
};

export const CLI_AGENT_DEFAULTS: CliAgentConfig = {
  command: "claude",
  baseArgs: ["--print", "--permission-mode", "bypassPermissions", "--output-format", "text"],
  modelFlag: "--model",
  resumeFlag: "--resume",
};

export type CliDispatchOpts = {
  config: CliAgentConfig;
  model: string;
  taskMessage: string;
  roleInstructions: string;
  repoPath: string;
  /** Existing session ID for resume (feedback cycles) */
  sessionId: string | null;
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

const activeProcesses = new Map<string, { pid: number; startTime: string; issueId: number }>();

export function getActiveCliProcesses(): Map<string, { pid: number; startTime: string; issueId: number }> {
  return activeProcesses;
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

/**
 * Spawn a CLI agent process to implement a task.
 *
 * Fire-and-forget: the process runs in the background. On exit,
 * completion is handled automatically via executeCompletion().
 */
export function spawnCliAgent(opts: CliDispatchOpts): { sessionId: string } {
  const { config, model, taskMessage, roleInstructions, repoPath, sessionId } = opts;
  const resolvedRepo = resolveRepoPath(repoPath);

  // Build the full prompt (role instructions + task message)
  const fullPrompt = roleInstructions.trim()
    ? `${roleInstructions.trim()}\n\n---\n\n${taskMessage}`
    : taskMessage;

  // Build CLI args
  const args = [...config.baseArgs];

  if (config.modelFlag && model) {
    args.push(config.modelFlag, model);
  }

  if (sessionId && config.resumeFlag) {
    args.push(config.resumeFlag, sessionId);
  }

  if (config.workdirFlag) {
    args.push(config.workdirFlag, resolvedRepo);
  }

  // The prompt goes as the last positional arg
  args.push(fullPrompt);

  // Process key for tracking
  const processKey = `${opts.projectSlug}-${opts.role}-${opts.level}-${opts.slotIndex}`;

  // Spawn the process
  const env = {
    ...process.env,
    ...(config.env ?? {}),
  };

  const child = spawn(config.command, args, {
    cwd: config.workdirFlag ? undefined : resolvedRepo,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: false,
  });

  // Track the process
  const newSessionId = sessionId ?? `cli-${child.pid}-${Date.now()}`;
  activeProcesses.set(processKey, {
    pid: child.pid!,
    startTime: new Date().toISOString(),
    issueId: opts.issueId,
  });

  // Collect output for audit
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
  child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });

  // Handle completion on exit
  child.on("exit", (code, signal) => {
    activeProcesses.delete(processKey);
    handleCliAgentExit({
      ...opts,
      exitCode: code,
      signal,
      stdout,
      stderr,
      sessionId: newSessionId,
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
    model,
    pid: child.pid,
    sessionId: newSessionId,
    resumed: !!sessionId,
  }).catch(() => {});

  return { sessionId: newSessionId };
}

// ---------------------------------------------------------------------------
// Completion handling
// ---------------------------------------------------------------------------

async function handleCliAgentExit(opts: CliDispatchOpts & {
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  sessionId: string;
}): Promise<void> {
  const { workspaceDir, projectSlug, projectName, issueId, role, level, slotIndex,
    exitCode, signal, stdout, stderr, sessionId } = opts;

  // Save output for debugging
  try {
    const logDir = join(workspaceDir, DATA_DIR, "cli-agent-logs");
    await mkdir(logDir, { recursive: true });
    await writeFile(
      join(logDir, `${projectSlug}-${issueId}-${role}-${Date.now()}.log`),
      `Exit code: ${exitCode}\nSignal: ${signal}\nSession: ${sessionId}\n\n--- STDOUT ---\n${stdout}\n\n--- STDERR ---\n${stderr}`,
    );
  } catch { /* best-effort */ }

  // Determine result from exit code
  const result = exitCode === 0 ? "done" : "blocked";
  const summary = exitCode === 0
    ? `CLI agent completed successfully`
    : `CLI agent exited with code ${exitCode}${signal ? ` (signal: ${signal})` : ""}`;

  // Execute completion via the standard pipeline.
  // We resolve the provider and project data, then call executeCompletion directly.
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
      slotIndex,
      workflow,
      runCommand: opts.runCommand,
    });
  } catch (err) {
    // If completion pipeline fails, at least deactivate the worker slot
    try {
      await deactivateWorker(workspaceDir, projectSlug, role, slotIndex);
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
