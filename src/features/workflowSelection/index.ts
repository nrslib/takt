import { info, warn } from '../../shared/ui/index.js';
import {
  checkSelectedWorkflow,
  loadAllWorkflowSelectionEntriesWithSources,
  listWorkflowSelectionEntries,
  getWorkflowCategories,
  getWorkflowDescriptions,
  resolveIgnoredWorkflows,
  buildCategorizedWorkflows,
} from '../../infra/config/index.js';
import { DEFAULT_WORKFLOW_NAME } from '../../shared/constants.js';
import type { WorkflowSystemCommandsConfig } from '../../core/models/config-types.js';
export {
  buildWorkflowSelectionItems,
  buildTopLevelSelectOptions,
  parseCategorySelection,
  buildCategoryWorkflowOptions,
  applyBookmarks,
  warnMissingWorkflows,
  type WorkflowSelectionItem,
  type SelectionOption,
} from './options.js';
export { selectWorkflowFromCategorizedWorkflows } from './categorizedSelection.js';
export { selectWorkflowFromEntries } from './entrySelection.js';
import { selectWorkflowFromCategorizedWorkflows } from './categorizedSelection.js';
import { selectWorkflowFromEntries } from './entrySelection.js';
import { warnMissingWorkflows } from './options.js';

export interface SelectWorkflowOptions {
  fallbackToDefault?: boolean;
  workflowSystemCommandsPolicy?: WorkflowSystemCommandsConfig;
}

export async function selectWorkflow(
  cwd: string,
  options?: SelectWorkflowOptions,
): Promise<string | null> {
  const fallbackToDefault = options?.fallbackToDefault !== false;
  const categoryConfig = getWorkflowCategories(cwd);
  const lookupOptions = options?.workflowSystemCommandsPolicy === undefined
    ? undefined
    : { workflowSystemCommandsPolicy: options.workflowSystemCommandsPolicy };

  // The list only reads each file's top-level fields, so a workflow is fully
  // loaded once picked. One that fails is reported, dropped, and the user
  // picks again.
  const usable = (identifier: string): boolean => {
    const problem = checkSelectedWorkflow(identifier, cwd, lookupOptions);
    if (problem !== undefined) {
      warn(problem);
    }
    return problem === undefined;
  };

  if (categoryConfig) {
    const allWorkflows = loadAllWorkflowSelectionEntriesWithSources(cwd, { onWarning: warn });
    if (allWorkflows.size === 0) {
      return noWorkflowsFound(fallbackToDefault);
    }
    const ignoredWorkflows = resolveIgnoredWorkflows(cwd);
    let categorized = buildCategorizedWorkflows(allWorkflows, categoryConfig, ignoredWorkflows);
    warnMissingWorkflows(categorized.missingWorkflows.filter((missing) => missing.source === 'user'));
    for (;;) {
      const selected = await selectWorkflowFromCategorizedWorkflows(categorized);
      if (selected === null || usable(selected)) {
        return selected;
      }
      allWorkflows.delete(selected);
      if (allWorkflows.size === 0) {
        return null;
      }
      categorized = buildCategorizedWorkflows(allWorkflows, categoryConfig, ignoredWorkflows);
    }
  }

  let entries = listWorkflowSelectionEntries(cwd, { onWarning: warn });
  if (entries.length === 0) {
    return noWorkflowsFound(fallbackToDefault);
  }
  const descriptions = getWorkflowDescriptions(cwd);
  for (;;) {
    const selected = await selectWorkflowFromEntries(entries, descriptions);
    if (selected === null || usable(selected)) {
      return selected;
    }
    entries = entries.filter((entry) => entry.name !== selected);
    if (entries.length === 0) {
      return null;
    }
  }
}

function noWorkflowsFound(fallbackToDefault: boolean): string | null {
  if (fallbackToDefault) {
    info(`No workflows found. Using default workflow: ${DEFAULT_WORKFLOW_NAME}`);
    return DEFAULT_WORKFLOW_NAME;
  }
  info('No workflows found.');
  return null;
}
