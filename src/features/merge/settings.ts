import type { MergeConfig, MergeSettings } from '../../core/models/config-types.js';

export const DEFAULT_PR_MERGE_WORKFLOW = 'merge-review-fix-simple';
export const DEFAULT_PR_PREPARE_WORKFLOW = 'merge-prepare';

export function resolveMergeSettings(config: MergeConfig | undefined): MergeSettings {
  return {
    ci: config?.ci ?? 'auto',
    workflow: config?.workflow ?? DEFAULT_PR_MERGE_WORKFLOW,
    prepareWorkflow: config?.prepareWorkflow ?? DEFAULT_PR_PREPARE_WORKFLOW,
    method: config?.method ?? 'squash',
    concurrency: config?.concurrency ?? 2,
    autoStart: config?.autoStart ?? false,
    includeDraft: config?.includeDraft ?? false,
    includeForks: config?.includeForks ?? false,
    threatCheckMaxDiffBytes: config?.threatCheckMaxDiffBytes ?? 200_000,
    ...(config?.where === undefined ? {} : { where: config.where }),
  };
}
