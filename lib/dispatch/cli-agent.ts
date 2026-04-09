/**
 * cli-agent.ts — Dispatch workers via external CLI agents (Claude Code, Codex, Copilot, etc.)
 *
 * Instead of dispatching through OpenClaw gateway sessions, spawns a CLI agent
 * process that implements the task directly. Uses the agent's native auth and
 * tool system, bypassing OpenClaw's provider layer entirely.
 *
 * Designed to be CLI-agnostic: the command, args, and flags are all configurable.
 */
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { writeFile, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { log as auditLog } from "../audit.js";
import { executeCompletion } from "../services/pipeline.js";
import { deactivateWorker, resolveRepoPath } from "../projects/index.js";
import { STEP_ROUTING_COLOR } from "../workflow/labels.js";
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
  /** Base branch for worktree creation (e.g. "develop", "main"). */
  baseBranch: string;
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
// Worktree management
// ---------------------------------------------------------------------------

/**
 * Create an isolated git worktree for a worker. Each worker gets its own
 * checkout so multiple workers can operate on the same repo in parallel.
 * Returns the worktree path, or null if creation fails.
 */
function createWorktree(repoPath: string, baseBranch: string, worktreeName: string, workspaceDir: string, projectName: string, issueId: number): string | null {
  const resolvedRepo = resolveRepoPath(repoPath);
  // Sanitize worktree name — remove path separators and special characters
  const safeName = worktreeName.replace(/[^a-zA-Z0-9_-]/g, "-");
  const worktreeDir = join(resolvedRepo, "..", `${safeName}-worktree`);

  try {
    // Clean up stale worktree if it exists
    if (existsSync(worktreeDir)) {
      try {
        execFileSync("git", ["worktree", "remove", "--force", "--", worktreeDir], { cwd: resolvedRepo, timeout: 10_000 });
      } catch {
        // Not a registered worktree — remove the directory directly
        try { execFileSync("rm", ["-rf", worktreeDir], { timeout: 10_000 }); } catch { /* ignore */ }
      }
    }

    // Fetch latest base branch
    execFileSync("git", ["fetch", "origin", "--", baseBranch], { cwd: resolvedRepo, timeout: 30_000 });

    // Create worktree from base branch
    execFileSync("git", ["worktree", "add", worktreeDir, `origin/${baseBranch}`, "--detach"], { cwd: resolvedRepo, timeout: 10_000 });

    return worktreeDir;
  } catch (err) {
    auditLog(workspaceDir, "cli_agent_worktree_failed", {
      project: projectName, issue: issueId, worktree: worktreeDir,
      error: (err as Error).message,
    }).catch(() => {});
    return null;
  }
}

/**
 * Remove a worktree after the worker finishes.
 */
async function removeWorktree(repoPath: string, worktreeDir: string): Promise<void> {
  try {
    const resolvedRepo = resolveRepoPath(repoPath);
    execFileSync("git", ["worktree", "remove", "--force", "--", worktreeDir], { cwd: resolvedRepo, timeout: 10_000 });
  } catch {
    // Best-effort cleanup — worktree may already be gone
    try {
      await rm(worktreeDir, { recursive: true, force: true });
    } catch { /* ignore */ }
  }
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

  // Create an isolated worktree for this worker (developer/tester roles).
  // Reviewers don't need a worktree — they only read the diff.
  const needsWorktree = opts.role === "developer" || opts.role === "tester";
  const baseBranch = opts.baseBranch ?? "develop";
  const worktreeName = `${opts.projectSlug}-${opts.role}-${opts.level}-${opts.slotIndex}`;
  let worktreeDir: string | null = null;

  if (needsWorktree && !resumeSessionId) {
    worktreeDir = createWorktree(repoPath, baseBranch, worktreeName, opts.workspaceDir, opts.projectName, opts.issueId);
    if (worktreeDir) {
      auditLog(opts.workspaceDir, "cli_agent_worktree_created", {
        project: opts.projectName, issue: opts.issueId, worktree: worktreeDir,
      }).catch(() => {});
    }
  }

  // Use worktree as cwd if created, otherwise fall back to main repo
  const workingDir = worktreeDir ?? resolvedRepo;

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
    args.push(config.workdirFlag, workingDir);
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
      handleCliAgentExit({ worktreeDir,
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
      cwd: config.workdirFlag ? undefined : workingDir,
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
    handleCliAgentExit({ worktreeDir,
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
  // Cleanup worktree after any exit path (including stale exits)
  async function cleanupWorktreeIfNeeded() {
    if (worktreeDir) {
      await removeWorktree(opts.repoPath, worktreeDir);
      auditLog(opts.workspaceDir, "cli_agent_worktree_removed", {
        project: opts.projectName, issue: opts.issueId, worktree: worktreeDir,
      }).catch(() => {});
    }
  }

  child.on("error", (err) => {
    cleanupTracking();
    handleCliAgentExit({ worktreeDir,
      ...opts,
      exitCode: 1, signal: null,
      stdout, stderr: stderr + `\nSpawn error: ${err.message}`,
      sessionId: trackingSessionId,
    }).finally(cleanupWorktreeIfNeeded).catch((exitErr) => {
      auditLog(opts.workspaceDir, "cli_agent_error", {
        project: opts.projectName, issue: opts.issueId, role: opts.role,
        error: (exitErr as Error).message,
      }).catch(() => {});
    });
  });

  // Handle completion on exit
  child.on("exit", (code, signal) => {
    cleanupTracking();
    handleCliAgentExit({ worktreeDir,
      ...opts,
      exitCode: code,
      signal,
      stdout,
      stderr,
      sessionId: trackingSessionId,
    }).finally(cleanupWorktreeIfNeeded).catch((err) => {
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

/**
 * Map a reviewer's textual verdict to a DevClaw completion result.
 * Reviewer prompts output "Verdict: approve|request_changes|blocked".
 * DevClaw's workflow uses "approve", "reject", "blocked".
 */
const VERDICT_TO_RESULT: Record<string, string> = {
  approve: "approve",
  request_changes: "reject",
  blocked: "blocked",
};

/**
 * Parse the reviewer's verdict from structured CLI output.
 *
 * Matches any occurrence of a verdict keyword near the word "verdict":
 *   **Verdict:** request_changes        (structured findings)
 *   Verdict: approve                    (plain text)
 *   with verdict **request_changes**    (narrative summary)
 *   verdict of **approve**              (alternative phrasing)
 *
 * Returns the mapped DevClaw result, or null if no verdict found.
 */
function parseReviewerVerdict(stdout: string): string | null {
  const verdictWords = "approve|request_changes|blocked";

  // Pattern 1: "Verdict:" followed by verdict (structured findings)
  const directMatch = stdout.match(new RegExp(`\\*?\\*?Verdict:?\\*?\\*?\\s+(${verdictWords})\\b`, "i"));
  if (directMatch) return VERDICT_TO_RESULT[directMatch[1].toLowerCase()] ?? null;

  // Pattern 2: "verdict" followed by preposition + verdict (narrative: "with verdict X", "verdict of X")
  const narrativeMatch = stdout.match(new RegExp(`verdict\\s+(?:of\\s+|is\\s+)?\\*?\\*?(${verdictWords})\\*?\\*?`, "i"));
  if (narrativeMatch) return VERDICT_TO_RESULT[narrativeMatch[1].toLowerCase()] ?? null;

  return null;
}

async function handleCliAgentExit(opts: CliDispatchOpts & {
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  sessionId: string;
  worktreeDir?: string | null;
}): Promise<void> {
  const { workspaceDir, projectSlug, projectName, issueId, role, level, slotIndex: si,
    exitCode, signal, stdout, stderr, sessionId, worktreeDir } = opts;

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

  // Determine result based on exit code and role.
  // For reviewers, parse the structured verdict from stdout — exit code 0 only
  // means the CLI process ran successfully, not that the review was an approval.
  let result = resolveCompletionResult(role, exitCode);
  if (role === "reviewer" && exitCode === 0) {
    const parsedVerdict = parseReviewerVerdict(stdout);
    if (parsedVerdict) {
      result = parsedVerdict;
      auditLog(workspaceDir, "reviewer_verdict_parsed", {
        project: projectName, issue: issueId, parsedResult: result,
        defaultResult: "approve",
      }).catch(() => {});
    }
  }

  // Timeout recovery: if a developer was killed (SIGTERM=143) but already pushed
  // work to the remote, treat it as success — the work is published, the agent
  // just didn't stop. Only checks the remote (local-only commits don't count).
  if (role === "developer" && result === "blocked" && (exitCode === 143 || exitCode === 137)) {
    const cwd = worktreeDir ?? resolveRepoPath(opts.repoPath);
    try {
      // Check if any branch on the remote has commits ahead of the base branch
      // that were pushed by this worker (feature branch exists on remote).
      const branches = execFileSync(
        "git", ["branch", "-r", "--contains", "HEAD", "--no-contains", `origin/${opts.baseBranch}`],
        { cwd, timeout: 5000 },
      ).toString().trim();
      if (branches.length > 0) {
        result = "done";
        auditLog(workspaceDir, "cli_agent_timeout_recovered", {
          project: projectName, issue: issueId, role,
          reason: "Feature branch found on remote — treating timeout as success",
        }).catch(() => {});
      }
    } catch { /* can't check git state — stay blocked */ }
  }

  const summary = exitCode === 0
    ? `CLI agent completed successfully (${result})`
    : result === "done"
      ? `CLI agent timed out but work was pushed (${result})`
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

  // Track whether we entered the pipeline path and whether it successfully re-queued.
  // Declared outside try so the catch block can read them.
  let pipelinePathEntered = false;
  let pipelineRequeued = false;

  // Execute completion — with review pipeline interception.
  try {
    const { loadProjectBySlug } = await import("../projects/index.js");
    const { createProvider } = await import("../providers/index.js");
    const { loadConfig } = await import("../config/index.js");
    const project = await loadProjectBySlug(workspaceDir, projectSlug);
    const { provider } = await createProvider({
      repo: project.repo,
      provider: project.provider ?? "github",
      runCommand: opts.runCommand,
    });
    const workflow = await loadWorkflow(workspaceDir, projectName);
    const resolvedConfig = await loadConfig(workspaceDir, projectName);
    const hasPipeline = resolvedConfig.reviewPipeline.length > 0;

    // Review pipeline interception: if a reviewer approved and there's a
    // pipeline, DON'T run executeCompletion (which would merge the PR and
    // transition to To Test). Instead, handle the step advancement ourselves.
    if (role === "reviewer" && result === "approve" && hasPipeline) {
      pipelinePathEntered = true;
      const issue = await provider.getIssue(issueId);
      const stepLabels = issue.labels.filter((l: string) => l.startsWith("review-step:"));
      const validSteps = stepLabels
        .map((label: string) => Number.parseInt(label.split(":")[1] ?? "", 10))
        .filter((step: number) => Number.isInteger(step) && step >= 0);
      const currentStep = validSteps.length > 0 ? Math.max(...validSteps) : 0;
      const nextStep = currentStep + 1;

      // Remove all existing step labels so advancement is deterministic
      if (stepLabels.length > 0) {
        await provider.removeLabels(issueId, stepLabels);
      }

      if (nextStep < resolvedConfig.reviewPipeline.length) {
        // More reviewers — add next step label, move back to To Review queue
        const nextLabel = `review-step:${nextStep}`;
        await provider.ensureLabel(nextLabel, STEP_ROUTING_COLOR);
        await provider.addLabel(issueId, nextLabel);

        // Transition active reviewer label → To Review (back to queue for next reviewer)
        const { getActiveLabel, getRevertLabel } = await import("../workflow/index.js");
        const activeLabel = getActiveLabel(workflow, "reviewer");
        const queueLabel = getRevertLabel(workflow, "reviewer");
        await provider.transitionLabel(issueId, activeLabel, queueLabel);
        pipelineRequeued = true;

        await auditLog(workspaceDir, "review_pipeline_step", {
          project: projectName, issue: issueId,
          from: currentStep, to: nextStep,
          nextReviewer: resolvedConfig.reviewPipeline[nextStep]?.name,
        });
      } else {
        // All pipeline reviewers done — transition to review:human for PR/human review.
        await provider.removeLabels(issueId, ["review:agent"]);
        await provider.ensureLabel("review:human", STEP_ROUTING_COLOR);
        await provider.addLabel(issueId, "review:human");

        const { getActiveLabel, getRevertLabel } = await import("../workflow/index.js");
        const activeLabel = getActiveLabel(workflow, "reviewer");
        const queueLabel = getRevertLabel(workflow, "reviewer");
        await provider.transitionLabel(issueId, activeLabel, queueLabel);
        pipelineRequeued = true;

        await auditLog(workspaceDir, "review_pipeline_complete", {
          project: projectName, issue: issueId,
          totalSteps: resolvedConfig.reviewPipeline.length,
        });
      }

      // Deactivate worker slot LAST — after issue is safely back in queue.
      // If deactivation fails, the slot stays active but the issue is re-queued,
      // which is recoverable by the health check.
      await deactivateWorker(workspaceDir, projectSlug, role, {
        level, slotIndex: si, issueId: String(issueId),
      });
    } else {
      // Standard completion path (non-pipeline or non-reviewer-approve)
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

      // Review pipeline initialization: when developer completes and pipeline exists,
      // add review-step:0 to seed the pipeline.
      if (role === "developer" && result === "done" && hasPipeline) {
        try {
          await provider.ensureLabel("review-step:0", STEP_ROUTING_COLOR);
          await provider.addLabel(issueId, "review-step:0");
          await auditLog(workspaceDir, "review_pipeline_init", {
            project: projectName, issue: issueId,
            totalSteps: resolvedConfig.reviewPipeline.length,
            firstReviewer: resolvedConfig.reviewPipeline[0]?.name,
          });
        } catch { /* best-effort */ }
      }
    }
  } catch (err) {
    // Only deactivate if the issue was safely re-queued (or this isn't a pipeline path).
    // If the pipeline path failed before re-queueing, leave the slot active so the
    // health check can detect the stuck Reviewing state and recover it.
    // Skip deactivation ONLY when the pipeline path was entered but failed before re-queue.
    // This keeps the slot active so health checks can recover the stuck issue.
    // All other cases (non-pipeline, successful re-queue, standard path): deactivate.
    const skipDeactivation = pipelinePathEntered && !pipelineRequeued;
    if (!skipDeactivation) {
      try {
        await deactivateWorker(workspaceDir, projectSlug, role, {
          level,
          slotIndex: si,
          issueId: String(issueId),
        });
      } catch { /* best-effort */ }
    }
    await auditLog(workspaceDir, "cli_agent_completion_error", {
      project: projectName, issue: issueId, role, result,
      error: (err as Error).message,
      pipelineRequeued,
    }).catch(() => {});
  }

  await auditLog(workspaceDir, "cli_agent_exit", {
    project: projectName, issue: issueId, role,
    exitCode, signal, result, sessionId,
  });
}
