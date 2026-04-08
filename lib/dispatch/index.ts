/**
 * dispatch/index.ts — Core dispatch logic used by projectTick (heartbeat).
 *
 * Handles: session lookup, spawn/reuse via Gateway RPC, task dispatch via CLI,
 * state update (activateWorker), and audit logging.
 */
import type { PluginRuntime } from "openclaw/plugin-sdk";
import type { RunCommand } from "../context.js";
import { log as auditLog } from "../audit.js";
import {
  type Project,
  activateWorker,
  updateSlot,
  getRoleWorker,
  emptySlot,
} from "../projects/index.js";
import { resolveModel } from "../roles/index.js";
import { notify, getNotificationConfig } from "./notify.js";
import { loadConfig, type ResolvedRoleConfig } from "../config/index.js";
import { ReviewPolicy, TestPolicy, resolveReviewRouting, resolveTestRouting, resolveNotifyChannel, isFeedbackState, hasReviewCheck, producesReviewableWork, hasTestPhase, detectOwner, getOwnerLabel, OWNER_LABEL_COLOR, getRoleLabelColor, STEP_ROUTING_COLOR, getStateLabels } from "../workflow/index.js";
import { fetchPrFeedback, fetchPrContext, type PrFeedback, type PrContext } from "./pr-context.js";
import { formatAttachmentsForTask } from "./attachments.js";
import { loadRoleInstructions } from "./bootstrap-hook.js";
import { slotName } from "../names.js";

import { buildTaskMessage, buildConflictFixMessage, buildAnnouncement, formatSessionLabel } from "./message-builder.js";
import { ensureSessionFireAndForget, sendToAgent, shouldClearSession } from "./session.js";
import { spawnCliAgent, CLI_AGENT_DEFAULTS, type CliAgentConfig } from "./cli-agent.js";
import { acknowledgeComments, EYES_EMOJI } from "./acknowledge.js";

export type DispatchOpts = {
  workspaceDir: string;
  agentId?: string;
  project: Project;
  issueId: number;
  issueTitle: string;
  issueDescription: string;
  issueUrl: string;
  role: string;
  /** Developer level (junior, mid, senior) or raw model ID */
  level: string;
  /** Label to transition FROM (e.g. "To Do", "To Test", "To Improve") */
  fromLabel: string;
  /** Label to transition TO (e.g. "Doing", "Testing") */
  toLabel: string;
  /** Issue provider for issue operations and label transitions */
  provider: import("../providers/provider.js").IssueProvider;
  /** Plugin config for model resolution and notification config */
  pluginConfig?: Record<string, unknown>;
  /** Orchestrator's session key (used as spawnedBy for subagent tracking) */
  sessionKey?: string;
  /** Plugin runtime for direct API access (avoids CLI subprocess timeouts) */
  runtime?: PluginRuntime;
  /** Slot index within the role's worker slots (defaults to 0 for single-worker compat) */
  slotIndex?: number;
  /** Instance name for ownership labels (auto-claimed on dispatch if not already owned) */
  instanceName?: string;
  /** Injected runCommand for dependency injection. */
  runCommand: RunCommand;
  /** Override model for this dispatch (e.g., from review_pipeline entry). */
  modelOverride?: string;
  /** Reviewer name from review_pipeline (injected as {reviewer_name}). */
  reviewerName?: string;
  /** Reviewer focus from review_pipeline (injected as {focus_areas}). */
  reviewerFocus?: string;
};

export type DispatchResult = {
  sessionAction: "spawn" | "send";
  sessionKey: string;
  level: string;
  model: string;
  announcement: string;
};

/**
 * Dispatch a task to a worker session.
 *
 * Flow:
 *   1. Resolve model, session key, build task message (setup — no side effects)
 *   2. Transition label (commitment point — issue leaves queue)
 *   3. Apply labels, send notification
 *   4. Ensure session (fire-and-forget) + send to agent
 *   5. Update worker state
 *   6. Audit
 *
 * If setup fails, the issue stays in its queue untouched.
 * On state update failure after dispatch: logs warning (session IS running).
 */
/** Generic defaults safe to merge into any backend (not Claude-specific). */
const GENERIC_CLI_DEFAULTS: Partial<CliAgentConfig> = {
  maxOutputBytes: CLI_AGENT_DEFAULTS.maxOutputBytes,
};

/**
 * Resolve CLI backend config by provider prefix from the model ID.
 * cli_backends entries are treated as complete configs (command and baseArgs
 * required) — only truly generic defaults (maxOutputBytes) are merged.
 * Falls back to single cliAgent config merged over CLI_AGENT_DEFAULTS.
 */
function resolveCliBackend(
  model: string,
  pluginConfig?: Record<string, unknown>,
  workspaceDir?: string,
): CliAgentConfig {
  const provider = model.includes("/") ? model.split("/")[0] : null;

  const backends = pluginConfig?.cli_backends as
    Record<string, Partial<CliAgentConfig>> | undefined;
  if (backends && provider && backends[provider]) {
    const entry = { ...GENERIC_CLI_DEFAULTS, ...backends[provider] };
    if (typeof entry.command !== "string" || !entry.command || !Array.isArray(entry.baseArgs)) {
      auditLog(workspaceDir ?? "", "cli_backend_invalid", {
        provider, reason: "cli_backends entry missing command or baseArgs, falling back",
      }).catch(() => {});
      // Fall through to cliAgent / defaults
    } else {
      return entry as CliAgentConfig;
    }
  }

  return {
    ...CLI_AGENT_DEFAULTS,
    ...(pluginConfig?.cliAgent as Partial<CliAgentConfig> | undefined),
  };
}

export async function dispatchTask(
  opts: DispatchOpts,
): Promise<DispatchResult> {
  const {
    workspaceDir, agentId, project, issueId, issueTitle,
    issueDescription, issueUrl, role, level, fromLabel, toLabel,
    provider, pluginConfig, runtime,
  } = opts;

  const slotIndex = opts.slotIndex ?? 0;
  const rc = opts.runCommand;

  // ── Setup (no side effects — safe to fail) ──────────────────────────
  const resolvedConfig = await loadConfig(workspaceDir, project.name);
  const resolvedRole = resolvedConfig.roles[role];
  const { timeouts } = resolvedConfig;
  const model = opts.modelOverride ?? resolveModel(role, level, resolvedRole);
  const roleWorker = getRoleWorker(project, role);
  const slot = roleWorker.levels[level]?.[slotIndex] ?? emptySlot();
  let existingSessionKey = slot.sessionKey;
  const dispatchMode = (pluginConfig?.dispatchMode as string) ?? "gateway";
  const isCliMode = dispatchMode === "cli-agent";

  // Gateway-only session management (skip for CLI agent mode)
  if (!isCliMode) {
    // Deactivated slot: preserve session if same issue is returning (feedback cycle)
    if (existingSessionKey && !slot.issueId) {
      const isSameIssueReturn = slot.lastIssueId && String(issueId) === String(slot.lastIssueId);
      if (!isSameIssueReturn) {
        await rc(
          ["openclaw", "gateway", "call", "sessions.delete", "--params", JSON.stringify({ key: existingSessionKey })],
          { timeoutMs: 10_000 },
        ).catch(() => {});
        existingSessionKey = null;
      }
    }

    // Context budget check: clear session if over budget (unless same issue — feedback cycle)
    if (existingSessionKey && timeouts.sessionContextBudget < 1) {
      const shouldClear = await shouldClearSession(existingSessionKey, slot.issueId, issueId, timeouts, workspaceDir, project.name, rc);
      if (shouldClear) {
        await rc(
          ["openclaw", "gateway", "call", "sessions.delete", "--params", JSON.stringify({ key: existingSessionKey })],
          { timeoutMs: 10_000 },
        ).catch(() => {});
        await updateSlot(workspaceDir, project.slug, role, level, slotIndex, {
          sessionKey: null,
        });
        existingSessionKey = null;
      }
    }
  }

  // Compute session key deterministically (avoids waiting for gateway)
  // Slot name provides both collision prevention and human-readable identity
  const botName = slotName(project.name, role, level, slotIndex);
  let sessionKey = `agent:${agentId ?? "unknown"}:subagent:${project.name}-${role}-${level}-${botName.toLowerCase()}`;

  // Gateway-only: clear stale session key if it doesn't match the current deterministic key
  if (!isCliMode && existingSessionKey && existingSessionKey !== sessionKey) {
    await rc(
      ["openclaw", "gateway", "call", "sessions.delete", "--params", JSON.stringify({ key: existingSessionKey })],
      { timeoutMs: 10_000 },
    ).catch(() => {});
    existingSessionKey = null;
  }

  const sessionAction = existingSessionKey ? "send" : "spawn";

  // Fetch comments to include in task context
  const comments = await provider.listComments(issueId);

  // Fetch PR context based on workflow role semantics (no hardcoded role/label checks)
  const { workflow } = resolvedConfig;
  const prFeedback = isFeedbackState(workflow, fromLabel)
    ? await fetchPrFeedback(provider, issueId) : undefined;
  const prContext = hasReviewCheck(workflow, role)
    ? await fetchPrContext(provider, issueId) : undefined;

  // Fetch attachment context (best-effort — never blocks dispatch)
  let attachmentContext: string | undefined;
  try {
    attachmentContext = await formatAttachmentsForTask(workspaceDir, project.slug, issueId) || undefined;
  } catch { /* best-effort */ }

  const primaryChannelId = project.channels[0]?.channelId ?? project.slug;
  const isConflictFix = prFeedback?.reason === "merge_conflict";
  const taskMessage = isConflictFix && prFeedback
    ? buildConflictFixMessage({
        projectName: project.name, channelId: primaryChannelId, role, issueId,
        issueTitle, issueUrl,
        repo: project.repo, baseBranch: project.baseBranch,
        resolvedRole, prFeedback,
      })
    : buildTaskMessage({
        projectName: project.name, channelId: primaryChannelId, role, issueId,
        issueTitle, issueDescription, issueUrl,
        repo: project.repo, baseBranch: project.baseBranch,
        comments, resolvedRole, prContext, prFeedback, attachmentContext,
      });

  // Load role-specific instructions to inject into the worker's system prompt
  let roleInstructions = await loadRoleInstructions(workspaceDir, project.name, role);

  // Inject review pipeline variables into reviewer prompt
  if (opts.reviewerName) {
    roleInstructions = roleInstructions.replace(/\{reviewer_name\}/g, () => opts.reviewerName!);
  }
  if (opts.reviewerFocus) {
    roleInstructions = roleInstructions.replace(/\{focus_areas\}/g, () => opts.reviewerFocus!);
  }

  // ── Commitment point — transition label (issue leaves queue) ────────
  await provider.transitionLabel(issueId, fromLabel, toLabel);

  // Mark issue + PR as managed and all consumed comments as seen (fire-and-forget)
  provider.reactToIssue(issueId, EYES_EMOJI).catch(() => {});
  provider.reactToPr(issueId, EYES_EMOJI).catch(() => {});
  acknowledgeComments(provider, issueId, comments, prFeedback, workspaceDir).catch((err) => {
    auditLog(workspaceDir, "dispatch_warning", {
      step: "acknowledgeComments",
      issue: issueId,
      error: (err as Error).message ?? String(err),
    }).catch(() => {});
  });

  // Apply role:level label (best-effort — failure must not abort dispatch)
  // IMPORTANT: Never pass state labels to removeLabels() — state transitions are
  // handled exclusively by transitionLabel(). Accidentally removing a state label
  // makes the issue invisible to the queue scanner. See #473 for context.
  let issue: { labels: string[] } | undefined;
  try {
    issue = await provider.getIssue(issueId);
    const stateLabels = getStateLabels(workflow);

    const oldRoleLabels = issue.labels.filter((l) => l.startsWith(`${role}:`));
    const safeRoleLabels = filterNonStateLabels(oldRoleLabels, stateLabels);
    if (safeRoleLabels.length > 0) {
      await provider.removeLabels(issueId, safeRoleLabels);
    }
    const roleLabel = `${role}:${level}:${botName}`;
    await provider.ensureLabel(roleLabel, getRoleLabelColor(role));
    await provider.addLabel(issueId, roleLabel);

    // Apply review routing label when role produces reviewable work (best-effort)
    if (producesReviewableWork(workflow, role)) {
      const reviewLabel = resolveReviewRouting(
        workflow.reviewPolicy ?? ReviewPolicy.HUMAN, level,
      );
      const oldRouting = issue.labels.filter((l) => l.startsWith("review:"));
      const safeRouting = filterNonStateLabels(oldRouting, stateLabels);
      if (safeRouting.length > 0) await provider.removeLabels(issueId, safeRouting);
      await provider.ensureLabel(reviewLabel, STEP_ROUTING_COLOR);
      await provider.addLabel(issueId, reviewLabel);
    }

    // Apply test routing label when workflow has a test phase (best-effort)
    if (hasTestPhase(workflow)) {
      const testLabel = resolveTestRouting(
        workflow.testPolicy ?? TestPolicy.SKIP, level,
      );
      const oldTestRouting = issue.labels.filter((l) => l.startsWith("test:"));
      const safeTestRouting = filterNonStateLabels(oldTestRouting, stateLabels);
      if (safeTestRouting.length > 0) await provider.removeLabels(issueId, safeTestRouting);
      await provider.ensureLabel(testLabel, STEP_ROUTING_COLOR);
      await provider.addLabel(issueId, testLabel);
    }

    // Apply owner label if issue is unclaimed (auto-claim on pickup)
    if (opts.instanceName && !detectOwner(issue.labels)) {
      const ownerLabel = getOwnerLabel(opts.instanceName);
      await provider.ensureLabel(ownerLabel, OWNER_LABEL_COLOR);
      await provider.addLabel(issueId, ownerLabel);
    }
  } catch {
    // Best-effort — label failure must not abort dispatch
  }

  // Step 2: Send notification early (before session dispatch which can timeout)
  // This ensures users see the notification even if gateway is slow
  const notifyConfig = getNotificationConfig(pluginConfig);
  const notifyTarget = resolveNotifyChannel(issue?.labels ?? [], project.channels);
  notify(
    {
      type: "workerStart",
      project: project.name,
      issueId,
      issueTitle,
      issueUrl,
      role,
      level,
      name: botName,
      sessionAction,
    },
    {
      workspaceDir,
      config: notifyConfig,
      channelId: notifyTarget?.channelId,
      channel: notifyTarget?.channel ?? "telegram",
      runtime,
      accountId: notifyTarget?.accountId,
      runCommand: rc,
    },
  ).catch((err) => {
    auditLog(workspaceDir, "dispatch_warning", {
      step: "notify", issue: issueId, role,
      error: (err as Error).message ?? String(err),
    }).catch(() => {});
  });

  // Step 3+4: Dispatch worker (gateway session or CLI agent)
  const cliAgentConfig = resolveCliBackend(model, pluginConfig, workspaceDir);

  if (isCliMode) {
    // CLI agent mode: record worker state FIRST so the slot is active
    // before the process can exit (prevents race with handleCliAgentExit)
    // Generate a single tracking ID used for slot state, process tracking, and audit.
    // Separate from the resume ID which is only passed to --resume for feedback cycles.
    const cliTrackingId = `cli-${Date.now()}-${project.slug}-${role}-${level}-${slotIndex}`;
    // Only resume sessions with valid UUID format (Claude CLI requires UUIDs).
    // Our tracking IDs (cli-*) are NOT valid resume IDs.
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const cliResumeId = existingSessionKey && UUID_RE.test(existingSessionKey) ? existingSessionKey : null;

    try {
      await recordWorkerState(workspaceDir, project.slug, role, slotIndex, {
        issueId, level, sessionKey: cliTrackingId, sessionAction: cliResumeId ? "send" : "spawn", fromLabel, name: botName,
      });
    } catch (err) {
      await auditLog(workspaceDir, "dispatch", {
        project: project.name, issue: issueId, role,
        warning: "CLI state pre-record failed", error: (err as Error).message,
      });
    }

    spawnCliAgent({
      config: cliAgentConfig,
      model,
      taskMessage,
      roleInstructions,
      repoPath: project.repo,
      baseBranch: project.baseBranch,
      trackingSessionId: cliTrackingId,
      resumeSessionId: cliResumeId,
      workspaceDir,
      projectSlug: project.slug,
      projectName: project.name,
      issueId,
      role,
      level,
      slotIndex,
      channels: project.channels,
      pluginConfig,
      runCommand: rc,
    });
    sessionKey = cliTrackingId;

    // Skip step 5 below — already recorded
  } else {
    // Gateway mode (default): dispatch via OpenClaw gateway session
    const sessionLabel = formatSessionLabel(project.name, role, level, botName);
    ensureSessionFireAndForget(sessionKey, model, workspaceDir, rc, timeouts.sessionPatchMs, sessionLabel);

    sendToAgent(sessionKey, taskMessage, {
      agentId, projectName: project.name, issueId, role, level, slotIndex, fromLabel,
      orchestratorSessionKey: opts.sessionKey, workspaceDir,
      dispatchTimeoutMs: timeouts.dispatchMs,
      extraSystemPrompt: roleInstructions.trim() || undefined,
      runCommand: rc,
    });
  }

  // Step 5: Update worker state (skip for CLI mode — already recorded before spawn)
  if (!isCliMode) {
    try {
      await recordWorkerState(workspaceDir, project.slug, role, slotIndex, {
        issueId, level, sessionKey, sessionAction, fromLabel, name: botName,
      });
    } catch (err) {
      // Session is already dispatched — log warning but don't fail
      await auditLog(workspaceDir, "dispatch", {
        project: project.name, issue: issueId, role,
        warning: "State update failed after successful dispatch",
        error: (err as Error).message, sessionKey,
      });
    }
  }

  // Step 6: Audit
  await auditDispatch(workspaceDir, {
    project: project.name, issueId, issueTitle,
    role, level, model, sessionAction, sessionKey,
    fromLabel, toLabel,
  });

  const announcement = buildAnnouncement(level, role, sessionAction, issueId, issueTitle, issueUrl, resolvedRole, botName);

  return { sessionAction, sessionKey, level, model, announcement };
}

async function recordWorkerState(
  workspaceDir: string, slug: string, role: string, slotIndex: number,
  opts: { issueId: number; level: string; sessionKey: string; sessionAction: "spawn" | "send"; fromLabel?: string; name?: string },
): Promise<void> {
  await activateWorker(workspaceDir, slug, role, {
    issueId: String(opts.issueId),
    level: opts.level,
    sessionKey: opts.sessionKey,
    startTime: new Date().toISOString(),
    previousLabel: opts.fromLabel,
    slotIndex,
    name: opts.name,
  });
}

/**
 * Filter out state labels from a label array to prevent accidental state loss.
 * State labels should only be modified via transitionLabel(). See #473.
 */
function filterNonStateLabels(labels: string[], stateLabels: string[]): string[] {
  return labels.filter((l) => !stateLabels.includes(l));
}

async function auditDispatch(
  workspaceDir: string,
  opts: {
    project: string; issueId: number; issueTitle: string;
    role: string; level: string; model: string; sessionAction: string;
    sessionKey: string; fromLabel: string; toLabel: string;
  },
): Promise<void> {
  await auditLog(workspaceDir, "dispatch", {
    project: opts.project,
    issue: opts.issueId, issueTitle: opts.issueTitle,
    role: opts.role, level: opts.level,
    sessionAction: opts.sessionAction, sessionKey: opts.sessionKey,
    labelTransition: `${opts.fromLabel} → ${opts.toLabel}`,
  });
  await auditLog(workspaceDir, "model_selection", {
    issue: opts.issueId, role: opts.role, level: opts.level, model: opts.model,
  });
}

