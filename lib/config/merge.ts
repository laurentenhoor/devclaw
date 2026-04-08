/**
 * config/merge.ts — Deep merge for DevClaw config layers.
 *
 * Merge semantics:
 * - Objects: recursively merge (sparse override)
 * - Arrays: replace entirely (no merging array elements)
 * - `false` for a role: marks it as disabled
 * - Primitives: override
 */
import type { DevClawConfig, RoleOverride } from "./types.js";

/**
 * Merge a config overlay on top of a base config.
 * Returns a new config — does not mutate inputs.
 */
export function mergeConfig(
  base: DevClawConfig,
  overlay: DevClawConfig,
): DevClawConfig {
  const merged: DevClawConfig = {};

  // Merge roles
  if (base.roles || overlay.roles) {
    merged.roles = { ...base.roles };
    if (overlay.roles) {
      for (const [roleId, overrideValue] of Object.entries(overlay.roles)) {
        if (overrideValue === false) {
          // Disable role
          merged.roles[roleId] = false;
        } else if (merged.roles[roleId] === false) {
          // Re-enable with override
          merged.roles[roleId] = overrideValue;
        } else {
          // Merge role override on top of base role
          const baseRole = merged.roles[roleId];
          merged.roles[roleId] = mergeRoleOverride(
            typeof baseRole === "object" ? baseRole : {},
            overrideValue,
          );
        }
      }
    }
  }

  // Merge workflow
  if (base.workflow || overlay.workflow) {
    merged.workflow = {
      initial: overlay.workflow?.initial ?? base.workflow?.initial,
      reviewPolicy: overlay.workflow?.reviewPolicy ?? base.workflow?.reviewPolicy,
      testPolicy: overlay.workflow?.testPolicy ?? base.workflow?.testPolicy,
      roleExecution: overlay.workflow?.roleExecution ?? base.workflow?.roleExecution,
      maxWorkersPerLevel: overlay.workflow?.maxWorkersPerLevel ?? base.workflow?.maxWorkersPerLevel,
      states: {
        ...base.workflow?.states,
        ...overlay.workflow?.states,
      },
    };
    // Clean up undefined initial
    if (merged.workflow.initial === undefined) {
      delete merged.workflow.initial;
    }
  }

  // Merge timeouts
  if (base.timeouts || overlay.timeouts) {
    merged.timeouts = { ...base.timeouts, ...overlay.timeouts };
  }

  // Arrays replace entirely (review_pipeline, test_pipeline)
  if (overlay.review_pipeline !== undefined) {
    merged.review_pipeline = overlay.review_pipeline;
  } else if (base.review_pipeline) {
    merged.review_pipeline = base.review_pipeline;
  }

  if (overlay.test_pipeline !== undefined) {
    merged.test_pipeline = overlay.test_pipeline;
  } else if (base.test_pipeline) {
    merged.test_pipeline = base.test_pipeline;
  }

  // Shallow object merge for pr_review and stop_conditions
  if (base.pr_review || overlay.pr_review) {
    merged.pr_review = { ...base.pr_review, ...overlay.pr_review };
  }
  if (base.stop_conditions || overlay.stop_conditions) {
    merged.stop_conditions = { ...base.stop_conditions, ...overlay.stop_conditions };
  }

  // Instance
  if (base.instance || overlay.instance) {
    merged.instance = { ...base.instance, ...overlay.instance };
  }

  return merged;
}

function mergeRoleOverride(
  base: RoleOverride,
  overlay: RoleOverride,
): RoleOverride {
  return {
    ...base,
    ...overlay,
    // Models: merge (don't replace)
    models: base.models || overlay.models
      ? { ...base.models, ...overlay.models }
      : undefined,
    // Emoji: merge (don't replace)
    emoji: base.emoji || overlay.emoji
      ? { ...base.emoji, ...overlay.emoji }
      : undefined,
    // Arrays replace entirely
    ...(overlay.levels ? { levels: overlay.levels } : {}),
    ...(overlay.completionResults ? { completionResults: overlay.completionResults } : {}),
  };
}
