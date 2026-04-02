/**
 * Health service — worker health checks and auto-fix.
 *
 * Triangulates THREE sources of truth:
 *   1. projects.json — worker state (active, issueId, sessions per level)
 *   2. Issue label — current GitHub/GitLab label (from workflow config)
 *   3. Session state — whether the OpenClaw session exists via gateway status (including abortedLastRun flag)
 *
 * Detection matrix:
 *   | projects.json | Issue label       | Session state           | Action                                    |
 *   |---------------|-------------------|-------------------------|-------------------------------------------|
 *   | active        | Active label      | abortedLastRun: true    | HEAL: Revert to queue + clear session     |
 *   | active        | Active label      | dead/missing            | Deactivate worker, revert to queue        |
 *   | active        | NOT Active label  | any                     | Deactivate worker (moved externally)      |
 *   | active        | Active label      | alive + normal          | Healthy (flag if stale >2h)               |
 *   | inactive      | Active label      | any                     | Revert issue to queue (label stuck)       |
 *   | inactive      | issueId set       | any                     | Clear issueId (warning)                   |
 *   | active        | issue deleted     | any                     | Deactivate worker, clear state            |
 *
 * Session state notes:
 *   - gateway status `sessions.recent` is capped at 10 entries. We avoid this cap by
 *     reading session keys directly from the session files listed in `sessions.paths`.
 *   - Grace period: workers activated within the last GRACE_PERIOD_MS are never
 *     considered session-dead (they may not appear in sessions yet).
 *   - abortedLastRun: indicates session hit context limit (#287, #290) — triggers immediate healing.
 */
import type { StateLabel, IssueProvider, Issue } from "../../providers/provider.js";
import { PrState } from "../../providers/provider.js";
import {
  getRoleWorker,
  readProjects,
  getProject,
  updateSlot,
  deactivateWorker,
  type Project,
} from "../../projects/index.js";
import { log as auditLog } from "../../audit.js";
import {
  DEFAULT_WORKFLOW,
  getActiveLabel,
  getRevertLabel,
  getQueueLabels,
  getStateLabels,
  hasWorkflowStates,
  getCurrentStateLabel,
  isOwnedByOrUnclaimed,
  isFeedbackState,
  type WorkflowConfig,
  type Role,
} from "../../workflow/index.js";
import { isSessionAlive, type SessionLookup } from "../gateway-sessions.js";
import { sendToAgent } from "../../dispatch/session.js";
import { isCliAgentActive } from "../../dispatch/cli-agent.js";
import type { RunCommand } from "../../context.js";

// Re-export for consumers that import from health.ts
export { fetchGatewaySessions, isSessionAlive, type GatewaySession, type SessionLookup } from "../gateway-sessions.js";

/** Grace period: skip session-dead checks for workers started within this window. */
export const GRACE_PERIOD_MS = 5 * 60 * 1_000; // 5 minutes

/** Context token threshold below which we assume the task message never arrived. */
const STALL_CONTEXT_THRESHOLD = 1_000;

/** Message sent to nudge a stalled session back to life. */
const NUDGE_MESSAGE = `You appear to have stalled. Continue working on your current task. If you are blocked or unable to proceed, call work_finish with result "blocked".`;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type HealthIssue = {
  type:
    | "session_dead"         // Case 1: active worker but session missing/dead
    | "label_mismatch"       // Case 2: active worker but issue not in active label
    | "stale_worker"         // Case 3: active for >2h
    | "stuck_label"          // Case 4: inactive but issue still has active label
    | "orphan_issue_id"      // Case 5: inactive but issueId set
    | "issue_gone"           // Case 6: active but issue deleted/inaccessible
    | "issue_closed"         // Case 6b: active but issue closed externally
    | "orphaned_label"       // Case 7: active label but no worker tracking it
    | "context_overflow"     // Case 1c: active worker but session hit context limit (abortedLastRun)
    | "session_stalled"     // Active worker but session inactive for >stallTimeoutMinutes
    | "stateless_issue";     // Case 8: open managed issue with no state label (#473)
  severity: "critical" | "warning";
  project: string;
  projectSlug: string;
  role: Role;
  message: string;
  level?: string | null;
  sessionKey?: string | null;
  hoursActive?: number;
  issueId?: string | null;
  expectedLabel?: string;
  actualLabel?: string | null;
  slotIndex?: number;
};

export type HealthFix = {
  issue: HealthIssue;
  fixed: boolean;
  labelReverted?: string;
  labelRevertFailed?: boolean;
  nudgeSent?: boolean;
};

// ---------------------------------------------------------------------------
// Issue label lookup
// ---------------------------------------------------------------------------

/**
 * Fetch current issue state from the provider.
 * Returns null if issue doesn't exist or is inaccessible.
 */
async function fetchIssue(
  provider: IssueProvider,
  issueId: number,
): Promise<Issue | null> {
  try {
    return await provider.getIssue(issueId);
  } catch {
    return null; // Issue deleted, closed, or inaccessible
  }
}

/** Check if an issue is closed (GitHub returns "CLOSED", GitLab returns "closed"). */
function isIssueClosed(issue: Issue): boolean {
  return issue.state.toLowerCase() === "closed";
}

/**
 * Determine the correct revert label for an orphaned issue.
 *
 * If the issue has an open PR with feedback (changes requested, comments),
 * revert to the feedback queue ("To Improve") instead of the default queue ("To Do").
 * This prevents feedback cycles from being re-dispatched as fresh tasks.
 */
async function resolveOrphanRevertLabel(
  provider: IssueProvider,
  issueId: number,
  role: Role,
  defaultQueueLabel: string,
  workflow: WorkflowConfig,
): Promise<string> {
  try {
    const prStatus = await provider.getPrStatus(issueId);
    // If a PR exists (open, approved, changes requested, or has comments),
    // the issue was in a feedback cycle — revert to the feedback queue.
    if (prStatus.url && (
      prStatus.state === PrState.OPEN ||
      prStatus.state === PrState.APPROVED ||
      prStatus.state === PrState.CHANGES_REQUESTED ||
      prStatus.state === PrState.HAS_COMMENTS
    )) {
      const queueLabels = getQueueLabels(workflow, role);
      const feedbackLabel = queueLabels.find((l) => isFeedbackState(workflow, l));
      if (feedbackLabel) return feedbackLabel;
    }
  } catch {
    // Best-effort — fall back to default queue on API failure
  }
  return defaultQueueLabel;
}

// ---------------------------------------------------------------------------
// Health check logic
// ---------------------------------------------------------------------------


export async function checkWorkerHealth(opts: {
  workspaceDir: string;
  projectSlug: string;
  project: Project;
  role: Role;
  autoFix: boolean;
  provider: IssueProvider;
  sessions: SessionLookup | null;
  /** Workflow config (defaults to DEFAULT_WORKFLOW) */
  workflow?: WorkflowConfig;
  /** Hours after which an active worker is considered stale (default: 2) */
  staleWorkerHours?: number;
  /** Minutes of session inactivity before stall detection (default: 15) */
  stallTimeoutMinutes?: number;
  /** Required for sending nudge messages to stalled sessions */
  runCommand: RunCommand;
  /** Agent ID for sendToAgent calls */
  agentId?: string;
}): Promise<HealthFix[]> {
  const {
    workspaceDir, projectSlug, project, role, autoFix, provider, sessions,
    workflow = DEFAULT_WORKFLOW,
    staleWorkerHours = 2,
  } = opts;

  const fixes: HealthFix[] = [];

  // Skip roles without workflow states (e.g. architect — tool-triggered only)
  if (!hasWorkflowStates(workflow, role)) return fixes;

  const roleWorker = getRoleWorker(project, role);

  // Get labels from workflow config
  const expectedLabel = getActiveLabel(workflow, role);
  const queueLabel = getRevertLabel(workflow, role);

  // Iterate over all levels and their slots
  for (const [level, slots] of Object.entries(roleWorker.levels)) {
    for (let slotIndex = 0; slotIndex < slots.length; slotIndex++) {
      const slot = slots[slotIndex]!;
      const sessionKey = slot.sessionKey;

      // Use the label stored at dispatch time (previousLabel) if available
      const slotQueueLabel: string = slot.previousLabel ?? queueLabel;

      // Grace period: skip session liveness checks for recently-started workers
      const workerStartTime = slot.startTime ? new Date(slot.startTime).getTime() : null;
      const withinGracePeriod = workerStartTime !== null && (Date.now() - workerStartTime) < GRACE_PERIOD_MS;

      // Parse issueId
      const issueIdNum = slot.issueId ? Number(slot.issueId) : null;

      // Fetch issue state if we have an issueId
      let issue: Issue | null = null;
      let currentLabel: StateLabel | null = null;
      if (issueIdNum) {
        issue = await fetchIssue(provider, issueIdNum);
        currentLabel = issue ? getCurrentStateLabel(issue.labels, workflow) : null;
      }

      // Helper to revert label for this issue
      async function revertLabel(fix: HealthFix, from: StateLabel, to: StateLabel) {
        if (!issueIdNum) return;
        try {
          await provider.transitionLabel(issueIdNum, from, to);
          fix.labelReverted = `${from} → ${to}`;
        } catch {
          fix.labelRevertFailed = true;
        }
      }

      // Helper to deactivate this slot
      async function deactivateSlot() {
        await deactivateWorker(workspaceDir, projectSlug, role, {
          level,
          slotIndex,
          issueId: slot.issueId ?? undefined,
        });
      }

      // Case 6: Active but issue doesn't exist (deleted/closed externally)
      if (slot.active && issueIdNum && !issue) {
        const fix: HealthFix = {
          issue: {
            type: "issue_gone",
            severity: "critical",
            project: project.name,
            projectSlug,
            role,
            level,
            sessionKey,
            issueId: slot.issueId,
            slotIndex,
            message: `${role.toUpperCase()} ${level}[${slotIndex}] active but issue #${issueIdNum} no longer exists or is closed`,
          },
          fixed: false,
        };
        if (autoFix) {
          await deactivateSlot();
          fix.fixed = true;
        }
        fixes.push(fix);
        continue;
      }

      // Case 6b: Active but issue is closed (externally or by another process)
      // getIssue() returns closed issues on GitHub/GitLab, so Case 6 doesn't catch this.
      if (slot.active && issue && isIssueClosed(issue)) {
        const fix: HealthFix = {
          issue: {
            type: "issue_closed",
            severity: "critical",
            project: project.name,
            projectSlug,
            role,
            level,
            sessionKey,
            issueId: slot.issueId,
            slotIndex,
            message: `${role.toUpperCase()} ${level}[${slotIndex}] active but issue #${issueIdNum} is closed`,
          },
          fixed: false,
        };
        if (autoFix) {
          await deactivateSlot();
          fix.fixed = true;
        }
        fixes.push(fix);
        continue;
      }

      // Case 2: Active but issue label is NOT the expected in-progress label
      if (slot.active && issue && currentLabel !== expectedLabel) {
        const fix: HealthFix = {
          issue: {
            type: "label_mismatch",
            severity: "critical",
            project: project.name,
            projectSlug,
            role,
            level,
            sessionKey,
            issueId: slot.issueId,
            expectedLabel,
            actualLabel: currentLabel,
            slotIndex,
            message: `${role.toUpperCase()} ${level}[${slotIndex}] active but issue #${issueIdNum} has label "${currentLabel}" (expected "${expectedLabel}")`,
          },
          fixed: false,
        };
        if (autoFix) {
          await deactivateSlot();
          fix.fixed = true;
        }
        fixes.push(fix);
        continue;
      }

      // Case 1: Active with correct label but session is dead/missing
      // Skip for CLI agent workers — they don't use gateway sessions.
      // Detect CLI workers by active process tracking OR cli-* session key prefix
      // (the prefix check covers the window between process exit and slot deactivation).
      const isCliWorker = isCliAgentActive(projectSlug, role, level, slotIndex)
        || (typeof sessionKey === "string" && sessionKey.startsWith("cli-"));
      if (slot.active && sessionKey && sessions && !withinGracePeriod && !isCliWorker && !isSessionAlive(sessionKey, sessions)) {
        const fix: HealthFix = {
          issue: {
            type: "session_dead",
            severity: "critical",
            project: project.name,
            projectSlug,
            role,
            sessionKey,
            level,
            issueId: slot.issueId,
            slotIndex,
            message: `${role.toUpperCase()} ${level}[${slotIndex}] active but session "${sessionKey}" not found in gateway`,
          },
          fixed: false,
        };
        if (autoFix) {
          await revertLabel(fix, expectedLabel, slotQueueLabel);
          await deactivateSlot();
          fix.fixed = true;
        }
        fixes.push(fix);
        continue;
      }

      // Case 1b: Active but no session key at all
      if (slot.active && !sessionKey) {
        const fix: HealthFix = {
          issue: {
            type: "session_dead",
            severity: "critical",
            project: project.name,
            projectSlug,
            role,
            level,
            issueId: slot.issueId,
            slotIndex,
            message: `${role.toUpperCase()} ${level}[${slotIndex}] active but no session key`,
          },
          fixed: false,
        };
        if (autoFix) {
          if (issue && currentLabel === expectedLabel) {
            await revertLabel(fix, expectedLabel, slotQueueLabel);
          }
          await deactivateSlot();
          fix.fixed = true;
        }
        fixes.push(fix);
        continue;
      }

      // Case 1c: Active with correct label but session hit context limit (abortedLastRun)
      // Only applies to gateway sessions — CLI agents manage their own context.
      if (slot.active && sessionKey && sessions && !isCliWorker && isSessionAlive(sessionKey, sessions)) {
        const session = sessions.get(sessionKey);
        if (session?.abortedLastRun) {
          const fix: HealthFix = {
            issue: {
              type: "context_overflow",
              severity: "critical",
              project: project.name,
              projectSlug,
              role,
              sessionKey,
              level,
              issueId: slot.issueId,
              expectedLabel,
              actualLabel: currentLabel,
              slotIndex,
              message: `${role.toUpperCase()} ${level}[${slotIndex}] session "${sessionKey}" hit context limit (abortedLastRun: true). Healing by reverting to queue.`,
            },
            fixed: false,
          };
          if (autoFix) {
            if (issue && currentLabel === expectedLabel) {
              await revertLabel(fix, expectedLabel, slotQueueLabel);
            }
            await deactivateSlot();
            fix.fixed = true;
          }
          fixes.push(fix);
          await auditLog(workspaceDir, "context_overflow_healed", {
            project: project.name,
            projectSlug,
            role,
            issueId: slot.issueId,
            sessionKey,
            level,
            slotIndex,
          }).catch(() => {});
          continue;
        }
      }

      // Case: Active with alive session but no recent activity (stalled)
      // Only applies to gateway sessions — CLI agents don't expose idle time.
      if (slot.active && sessionKey && sessions && !withinGracePeriod && !isCliWorker && isSessionAlive(sessionKey, sessions)) {
        const session = sessions.get(sessionKey)!;
        const stallThresholdMs = (opts.stallTimeoutMinutes ?? 15) * 60_000;
        const sessionIdleMs = Date.now() - (session.updatedAt || 0);

        if (sessionIdleMs > stallThresholdMs) {
          const idleMinutes = Math.round(sessionIdleMs / 60_000);
          const taskNeverArrived = (session.contextTokens ?? 0) < STALL_CONTEXT_THRESHOLD;

          const fix: HealthFix = {
            issue: {
              type: "session_stalled",
              severity: "critical",
              project: project.name,
              projectSlug,
              role,
              level,
              sessionKey,
              issueId: slot.issueId,
              slotIndex,
              message: taskNeverArrived
                ? `${role.toUpperCase()} ${level}[${slotIndex}] session idle ${idleMinutes}m, task likely never arrived — re-queuing`
                : `${role.toUpperCase()} ${level}[${slotIndex}] session idle ${idleMinutes}m — sending nudge`,
            },
            fixed: false,
          };

          if (autoFix) {
            if (taskNeverArrived) {
              // Task never arrived → revert label, deactivate, let next tick re-dispatch
              if (issue && currentLabel === expectedLabel) {
                await revertLabel(fix, expectedLabel, slotQueueLabel);
              }
              await deactivateSlot();
            } else {
              // Task arrived but worker stalled → nudge the session
              sendToAgent(sessionKey, NUDGE_MESSAGE, {
                agentId: opts.agentId,
                projectName: project.name,
                issueId: issueIdNum!,
                role,
                level,
                slotIndex,
                workspaceDir,
                runCommand: opts.runCommand,
              });
              fix.nudgeSent = true;
            }
            fix.fixed = true;
          }

          await auditLog(workspaceDir, "session_stalled", {
            project: project.name,
            projectSlug,
            role,
            level,
            sessionKey,
            issueId: slot.issueId,
            slotIndex,
            idleMinutes,
            taskNeverArrived,
            action: taskNeverArrived ? "requeue" : "nudge",
          }).catch(() => {});
          fixes.push(fix);
          continue;
        }
      }

      // Case 3: Active with correct label — check for staleness.
      // Gateway workers: check if session is alive. CLI workers: time-based only.
      const isAliveGateway = !isCliWorker && sessionKey && sessions && isSessionAlive(sessionKey, sessions);
      const shouldCheckStaleness = isAliveGateway || isCliWorker;
      if (slot.active && slot.startTime && shouldCheckStaleness) {
        const hours = (Date.now() - new Date(slot.startTime).getTime()) / 3_600_000;
        if (hours > staleWorkerHours) {
          const fix: HealthFix = {
            issue: {
              type: "stale_worker",
              severity: "warning",
              project: project.name,
              projectSlug,
              role,
              hoursActive: Math.round(hours * 10) / 10,
              sessionKey,
              issueId: slot.issueId,
              slotIndex,
              message: `${role.toUpperCase()} ${level}[${slotIndex}] active for ${Math.round(hours * 10) / 10}h — may need attention`,
            },
            fixed: false,
          };
          if (autoFix) {
            await revertLabel(fix, expectedLabel, slotQueueLabel);
            await deactivateSlot();
            fix.fixed = true;
          }
          fixes.push(fix);
        }
      }

      // Case 4: Inactive but issue has stuck active label
      if (!slot.active && issue && currentLabel === expectedLabel) {
        const fix: HealthFix = {
          issue: {
            type: "stuck_label",
            severity: "critical",
            project: project.name,
            projectSlug,
            role,
            issueId: slot.issueId,
            expectedLabel: slotQueueLabel,
            actualLabel: currentLabel,
            slotIndex,
            message: `${role.toUpperCase()} ${level}[${slotIndex}] inactive but issue #${issueIdNum} still has "${currentLabel}" label`,
          },
          fixed: false,
        };
        if (autoFix) {
          await revertLabel(fix, expectedLabel, slotQueueLabel);
          // Clear the slot's issueId
          if (slot.issueId) {
            await updateSlot(workspaceDir, projectSlug, role, level, slotIndex, { issueId: null });
          }
          fix.fixed = true;
        }
        fixes.push(fix);
        continue;
      }

      // Case 5: Inactive but still has issueId set (orphan reference)
      if (!slot.active && slot.issueId) {
        const fix: HealthFix = {
          issue: {
            type: "orphan_issue_id",
            severity: "warning",
            project: project.name,
            projectSlug,
            role,
            issueId: slot.issueId,
            slotIndex,
            message: `${role.toUpperCase()} ${level}[${slotIndex}] inactive but still has issueId "${slot.issueId}"`,
          },
          fixed: false,
        };
        if (autoFix) {
          await updateSlot(workspaceDir, projectSlug, role, level, slotIndex, { issueId: null });
          fix.fixed = true;
        }
        fixes.push(fix);
      }
    }
  }

  return fixes;
}
// ---------------------------------------------------------------------------
// Orphaned label scan
// ---------------------------------------------------------------------------

/**
 * Scan for issues with active labels (Doing, Testing) that are NOT tracked
 * in projects.json. This catches cases where:
 * - Worker crashed and state was cleared (issueId: null)
 * - Label was set externally
 * - State corruption
 *
 * Returns fixes for all orphaned labels found.
 */
export async function scanOrphanedLabels(opts: {
  workspaceDir: string;
  projectSlug: string;
  project: Project;
  role: Role;
  autoFix: boolean;
  provider: IssueProvider;
  /** Workflow config (defaults to DEFAULT_WORKFLOW) */
  workflow?: WorkflowConfig;
  /** Instance name for ownership filtering. Only processes issues owned by this instance or unclaimed. */
  instanceName?: string;
}): Promise<HealthFix[]> {
  const {
    workspaceDir, projectSlug, project, role, autoFix, provider,
    workflow = DEFAULT_WORKFLOW,
    instanceName,
  } = opts;

  const fixes: HealthFix[] = [];

  // Skip roles without workflow states (e.g. architect — tool-triggered only)
  if (!hasWorkflowStates(workflow, role)) return fixes;

  // Re-read projects.json from disk to avoid stale snapshot.
  // The heartbeat reads projects once per tick, but work_finish may have
  // deactivated a slot between then and now — using the stale snapshot
  // causes false-positive orphan detection.
  let freshProject: Project;
  try {
    const data = await readProjects(workspaceDir);
    freshProject = getProject(data, projectSlug) ?? project;
  } catch {
    freshProject = project; // Fall back to stale snapshot on read failure
  }

  const roleWorker = getRoleWorker(freshProject, role);

  // Get labels from workflow config
  const activeLabel = getActiveLabel(workflow, role);
  const queueLabel = getRevertLabel(workflow, role);

  // Fetch all issues with the active label
  let issuesWithLabel: Issue[];
  try {
    issuesWithLabel = await provider.listIssuesByLabel(activeLabel);
  } catch {
    // Provider error (timeout, network, etc) — skip this scan
    return fixes;
  }

  // Filter by ownership: only process issues owned by this instance or unclaimed
  const ownedIssues = instanceName
    ? issuesWithLabel.filter((i) => isOwnedByOrUnclaimed(i.labels, instanceName))
    : issuesWithLabel;

  // Check each issue to see if it's tracked in any slot across all levels
  for (const issue of ownedIssues) {
    const issueIdStr = String(issue.iid);

    let isTracked = false;
    for (const slots of Object.values(roleWorker.levels)) {
      if (slots.some(slot => slot.active && slot.issueId === issueIdStr)) {
        isTracked = true;
        break;
      }
    }

    if (!isTracked) {
      // Orphaned label: issue has active label but no slot tracking it
      const fix: HealthFix = {
        issue: {
          type: "orphaned_label",
          severity: "critical",
          project: project.name,
          projectSlug,
          role,
          issueId: issueIdStr,
          expectedLabel: queueLabel,
          actualLabel: activeLabel,
          message: `Issue #${issue.iid} has "${activeLabel}" label but no ${role.toUpperCase()} slot is tracking it`,
        },
        fixed: false,
      };

      if (autoFix) {
        try {
          const revertTarget = await resolveOrphanRevertLabel(
            provider, issue.iid, role, queueLabel, workflow,
          );
          await provider.transitionLabel(issue.iid, activeLabel, revertTarget);
          fix.fixed = true;
          fix.labelReverted = `${activeLabel} → ${revertTarget}`;
          fix.issue.expectedLabel = revertTarget;
        } catch {
          fix.labelRevertFailed = true;
        }
      }

      fixes.push(fix);
    }
  }

  return fixes;
}

/**
 * Scan for open, DevClaw-managed issues that have lost their state label.
 * These issues are invisible to the queue scanner and effectively stuck.
 *
 * Detection: open issue has workflow-related labels but zero state labels.
 * Recovery: restore to initial state (e.g. "Planning") so operator can re-triage.
 * See #473 for the root cause analysis.
 */
export async function scanStatelessIssues(opts: {
  workspaceDir: string;
  projectSlug: string;
  project: Project;
  provider: IssueProvider;
  workflow?: WorkflowConfig;
  autoFix: boolean;
  instanceName?: string;
}): Promise<HealthFix[]> {
  const {
    workspaceDir, projectSlug, project, provider,
    workflow = DEFAULT_WORKFLOW,
    autoFix,
    instanceName,
  } = opts;

  const fixes: HealthFix[] = [];
  const stateLabels = getStateLabels(workflow);
  const initialLabel = workflow.states[workflow.initial]?.label;
  if (!initialLabel) return fixes;

  // Fetch all open issues and filter client-side for missing state labels
  let allOpenIssues: Issue[];
  try {
    allOpenIssues = await provider.listIssues({ state: "open" });
  } catch {
    return fixes; // Provider error — skip this scan
  }

  for (const issue of allOpenIssues) {
    const hasStateLabel = issue.labels.some((l) => stateLabels.includes(l));
    if (hasStateLabel) continue;

    // Only flag DevClaw-managed issues (have workflow labels like role:*, review:*, etc.)
    const hasWorkflowLabels = issue.labels.some((l) =>
      l.startsWith("developer:") || l.startsWith("tester:") || l.startsWith("reviewer:") ||
      l.startsWith("architect:") || l.startsWith("review:") || l.startsWith("test:") ||
      l.startsWith("owner:") || l.startsWith("notify:"),
    );
    if (!hasWorkflowLabels) continue;

    // Ownership filter
    if (instanceName && !isOwnedByOrUnclaimed(issue.labels, instanceName)) continue;

    const fix: HealthFix = {
      issue: {
        type: "stateless_issue",
        severity: "critical",
        project: project.name,
        projectSlug,
        role: "developer" as Role,
        issueId: String(issue.iid),
        expectedLabel: initialLabel,
        actualLabel: null,
        message: `Issue #${issue.iid} has no state label — invisible to queue scanner. Labels: [${issue.labels.join(", ")}]`,
      },
      fixed: false,
    };

    if (autoFix) {
      try {
        await provider.ensureLabel(initialLabel, "");
        await provider.addLabel(issue.iid, initialLabel);
        fix.fixed = true;
        fix.labelReverted = `(none) → ${initialLabel}`;

        await auditLog(workspaceDir, "stateless_issue_recovered", {
          project: project.name,
          issueId: issue.iid,
          restoredTo: initialLabel,
          originalLabels: issue.labels,
        });
      } catch {
        fix.labelRevertFailed = true;
      }
    }

    fixes.push(fix);
  }

  return fixes;
}
