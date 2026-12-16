import { parentPort, workerData } from 'node:worker_threads';
import type { RunPaths } from '../../core/workflow/run/run-paths.js';
import { tryLoadWorkflowExecutionBundleMetadata } from '../tasks/execute/workflowExecutionBundle.js';
import type { RunWorkflowDiagram } from './run-workflow-reader.js';
import { resolvedWorkflowSteps } from './workflow-draft-step.js';

if (parentPort === null) throw new Error('Workflow reader requires a worker port');

const bundle = tryLoadWorkflowExecutionBundleMetadata(workerData as RunPaths);
const workflow = bundle?.rootWorkflow;
const result: RunWorkflowDiagram | undefined = workflow && {
  name: workflow.name,
  initialStep: workflow.initialStep,
  steps: resolvedWorkflowSteps(workflow),
};
parentPort.postMessage(result);
