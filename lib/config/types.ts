/**
 * config/types.ts — Types for the unified DevClaw configuration.
 *
 * A single workflow.yaml combines roles, models, and workflow.
 * Three-layer resolution: built-in → workspace → per-project.
 */
import type { WorkflowConfig } from "../workflow/index.js";

/**
 * Role override in workflow.yaml. All fields optional — only override what you need.
 * Set to `false` to disable a role entirely for a project.
 */
/** Model entry: plain string or object with per-level maxWorkers override. */
export type ModelEntry = string | { model: string; maxWorkers?: number };

export type RoleOverride = {
  maxWorkers?: number; // @deprecated — kept for backward compat, ignored by resolver
  levels?: string[];
  defaultLevel?: string;
  models?: Record<string, ModelEntry>;
  emoji?: Record<string, string>;
  completionResults?: string[];
};

/**
 * Configurable timeout values (in milliseconds).
 * All fields optional — defaults applied at resolution time.
 */
export type TimeoutConfig = {
  gitPullMs?: number;
  gatewayMs?: number;
  sessionPatchMs?: number;
  dispatchMs?: number;
  staleWorkerHours?: number;
  /** Context budget ratio (0-1). Clear session when context exceeds this fraction of the context window. Default: 0.6 */
  sessionContextBudget?: number;
  /** Minutes of session inactivity before stall detection kicks in. Default: 15 */
  stallTimeoutMinutes?: number;
};

/**
 * Instance identity config. Optional — auto-generated if not set.
 */
export type InstanceConfig = {
  /** Override the auto-generated instance name (CS pioneer name). */
  name?: string;
};

/**
 * A single entry in the review pipeline — one reviewer with its own model and focus.
 */
export type ReviewPipelineEntry = {
  name: string;
  model: string;
  focus: string;
  max_rounds?: number;
};

/**
 * Stop conditions for the pipeline.
 */
export type StopConditions = {
  validation_fix_loops?: number;
  self_review_fix_loops?: number;
  max_review_rounds_per_reviewer?: number;
  max_total_review_rounds?: number;
  max_pr_review_rounds?: number;
  on_churn?: "escalate" | "stop";
};

/**
 * The full workflow.yaml shape.
 * All fields optional — missing fields inherit from the layer below.
 */
export type DevClawConfig = {
  roles?: Record<string, RoleOverride | false>;
  workflow?: Partial<WorkflowConfig>;
  timeouts?: TimeoutConfig;
  instance?: InstanceConfig;
  review_pipeline?: ReviewPipelineEntry[];
  test_pipeline?: Array<{ name: string; type: string; model: string; enabled?: boolean }>;
  pr_review?: { copilot?: boolean; max_rounds?: number; auto_merge?: boolean };
  stop_conditions?: StopConditions;
};

/**
 * Fully resolved timeout config — all fields present with defaults.
 */
export type ResolvedTimeouts = {
  gitPullMs: number;
  gatewayMs: number;
  sessionPatchMs: number;
  dispatchMs: number;
  staleWorkerHours: number;
  /** Context budget ratio (0-1). Clear session when context exceeds this fraction of the context window. Default: 0.6 */
  sessionContextBudget: number;
  /** Minutes of session inactivity before stall detection kicks in. Default: 15 */
  stallTimeoutMinutes: number;
};

/**
 * Fully resolved config — all fields guaranteed present.
 * Built by merging three layers over the built-in defaults.
 */
export type ResolvedConfig = {
  roles: Record<string, ResolvedRoleConfig>;
  workflow: WorkflowConfig;
  timeouts: ResolvedTimeouts;
  /** Instance name override from config. Undefined = use auto-generated from instance.json. */
  instanceName?: string;
  /** Ordered list of reviewer workers to dispatch after developer completes. */
  reviewPipeline: ReviewPipelineEntry[];
  /** Stop conditions for review/test loops. */
  stopConditions: Required<StopConditions>;
};

/**
 * Fully resolved role config — all fields present.
 */
export type ResolvedRoleConfig = {
  /** Per-level max workers. Resolved from: per-model maxWorkers → workflow maxWorkersPerLevel → default 2. */
  levelMaxWorkers: Record<string, number>;
  levels: string[];
  defaultLevel: string;
  /** Flattened model map (string IDs only, for existing consumers). */
  models: Record<string, string>;
  emoji: Record<string, string>;
  completionResults: string[];
  enabled: boolean;
};
