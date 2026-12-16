import { Worker } from 'node:worker_threads';
import type { RunPaths } from '../../core/workflow/run/run-paths.js';
import type { ResolvedWorkflowDraftStep } from './workflow-draft-step.js';

export interface RunWorkflowDiagram {
  readonly name: string;
  readonly initialStep: string;
  readonly steps: readonly ResolvedWorkflowDraftStep[];
}

export async function readRunWorkflowInWorker(paths: RunPaths, signal: AbortSignal): Promise<RunWorkflowDiagram | undefined> {
  signal.throwIfAborted();
  const worker = new Worker(new URL('./run-workflow-reader-worker.js', import.meta.url), {
    workerData: paths,
    execArgv: import.meta.url.endsWith('.ts') ? ['--import', 'tsx'] : [],
    // Limit the V8 heap used by parsed bundle data. The validator bounds file reads separately.
    resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 16 },
  });
  let stop: (() => void) | undefined;
  try {
    return await new Promise<RunWorkflowDiagram | undefined>((resolve, reject) => {
      stop = () => reject(signal.reason);
      signal.addEventListener('abort', stop, { once: true });
      worker.once('message', resolve);
      worker.once('messageerror', reject);
      worker.once('error', reject);
      worker.once('exit', (code) => reject(new Error(`Workflow reader exited before sending a result (${code})`)));
    });
  } finally {
    if (stop !== undefined) signal.removeEventListener('abort', stop);
    await worker.terminate();
  }
}
