import { dirname } from 'node:path';
import { isScopeRef } from '#faceted-prompting';
import type { WorkflowCallStep, WorkflowConfig } from '../../../core/models/index.js';
import type { WorkflowSystemCommandsConfig } from '../../../core/models/config-types.js';
import { getAttachedWorkflowTrustInfo, getWorkflowSourcePath } from './workflowSourceMetadata.js';
import { validateWorkflowCallRulesAgainstChildReturns } from './workflowCallContracts.js';
import { getWorkflowTrustInfo, type WorkflowTrustInfo } from './workflowTrustSource.js';
import type { WorkflowSourceReader } from './workflowFileLoader.js';
import { loadWorkflowByIdentifierForWorkflowCall, isWorkflowPath } from './workflowResolver.js';
import { validateWorkflowCallTrustBoundary } from './workflowTrustBoundary.js';
import { annotateWorkflowConfigFragmentError } from './workflowRawParser.js';
import { withWorkflowConfigErrorPath as withWorkflowStepErrorPath } from '../../../core/workflow/workflow-config-error.js';
import { findWorkflowStepLocation } from '../../../core/workflow/workflow-step-location.js';
import { explainNamedWorkflowLookup } from './workflowLookupDirectories.js';

export interface WorkflowCallParentContext {
  workflowSystemCommandsPolicy?: WorkflowSystemCommandsConfig;
  sourcePath?: string;
  trustInfo?: WorkflowTrustInfo;
  resourceRoot?: string;
  readSource?: WorkflowSourceReader;
}

function hasUnsafeNamedWorkflowSegments(identifier: string): boolean {
  return identifier.split('/').some((segment) => segment.length === 0 || segment === '.' || segment === '..');
}

function validateWorkflowCallNamedIdentifier(identifier: string, stepName: string): void {
  if (hasUnsafeNamedWorkflowSegments(identifier)) {
    throw new Error(`Workflow step "${stepName}" cannot call invalid workflow identifier "${identifier}"`);
  }
}

export function resolveWorkflowCallTarget(
  parentWorkflow: WorkflowConfig,
  parentStep: WorkflowCallStep,
  projectCwd: string,
  lookupCwd = projectCwd,
  parentContext?: WorkflowCallParentContext,
): WorkflowConfig | null {
  const stepPath = findWorkflowStepLocation(parentWorkflow, parentStep);
  const decorateParentError = (error: unknown): Error => {
    const located = stepPath ? withWorkflowStepErrorPath(error, [...stepPath, 'call']) : error;
    return annotateWorkflowConfigFragmentError(located, parentWorkflow);
  };

  const stepName = parentStep.name;
  const identifier = parentStep.call;
  if (!isScopeRef(identifier) && !isWorkflowPath(identifier)) {
    try {
      validateWorkflowCallNamedIdentifier(identifier, stepName);
    } catch (error) {
      throw decorateParentError(error);
    }
  }

  const parentSourcePath = getWorkflowSourcePath(parentWorkflow) ?? parentContext?.sourcePath;
  const basePath = parentSourcePath ? dirname(parentSourcePath) : lookupCwd;
  const parentTrustInfo = getAttachedWorkflowTrustInfo(parentWorkflow)
    ?? parentContext?.trustInfo
    ?? getWorkflowTrustInfo(parentWorkflow, projectCwd);
  const childWorkflow = loadWorkflowByIdentifierForWorkflowCall(identifier, projectCwd, {
    basePath,
    lookupCwd,
    callableArgs: parentStep.args,
    parentTrustInfo,
    skipWorkflowCallContractValidation: true,
    resourceRoot: parentContext?.resourceRoot,
    workflowSystemCommandsPolicy: parentContext?.workflowSystemCommandsPolicy,
    readSource: parentContext?.readSource,
  });

  if (!childWorkflow) return null;

  try {
    validateWorkflowCallTrustBoundary(parentTrustInfo, childWorkflow, stepName, projectCwd);
    validateWorkflowCallRulesAgainstChildReturns(parentStep, childWorkflow, stepPath);
    return childWorkflow;
  } catch (error) {
    throw decorateParentError(error);
  }
}

/**
 * Lists the call, the cwd, the searched candidates, and the excluded candidates of an unresolved workflow_call.
 * Kept on one line because terminal output escapes newlines.
 */
export function describeUnresolvedWorkflowCall(input: {
  readonly parentWorkflow: WorkflowConfig;
  readonly call: string;
  readonly projectCwd: string;
  readonly lookupCwd: string;
}): string {
  const parts = [`call: ${input.call}`, `cwd: ${input.lookupCwd}`, `project: ${input.projectCwd}`];
  if (isScopeRef(input.call)) {
    parts.push('searched: installed repertoire packages');
  } else if (isWorkflowPath(input.call)) {
    const parentSourcePath = getWorkflowSourcePath(input.parentWorkflow);
    parts.push(`searched: path relative to ${parentSourcePath ? dirname(parentSourcePath) : input.lookupCwd}`);
  } else {
    const { searched, excluded } = explainNamedWorkflowLookup(input.call, input.projectCwd);
    parts.push(`searched: ${searched.join(', ')}`);
    if (excluded.length > 0) parts.push(`excluded: ${excluded.join(', ')}`);
  }
  return parts.join('; ');
}
