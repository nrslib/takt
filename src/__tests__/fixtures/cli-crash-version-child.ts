import type { WorkflowEngine } from '../../core/workflow/engine/WorkflowEngine.js';

const scenario = process.argv[2];
const exit = process.exit;
process.argv = [process.argv[0]!, 'takt', '--version'];
process.exit = (() => undefined) as never;
await import('../../app/cli/index.js');
await new Promise((resolve) => setTimeout(resolve, 100));
process.exit = exit;

switch (scenario) {
  case 'throw':
    setTimeout(() => {
      throw new Error('fixture uncaught failure');
    });
    break;
  case 'reject':
    void Promise.reject(new Error('fixture rejected failure'));
    break;
  case 'epipe':
  case 'rethrown': {
    const { AbortHandler } = await import('../../features/tasks/execute/abortHandler.js');
    new AbortHandler({
      externalSignal: AbortSignal.abort('fixture'),
      handleSigint: false,
      internalController: new AbortController(),
      getEngine: () => ({}) as WorkflowEngine,
    }).install();
    setTimeout(() => {
      throw Object.assign(new Error(`fixture ${scenario}`), { code: scenario === 'epipe' ? 'EPIPE' : 'EIO' });
    });
    setTimeout(() => {
      process.stdout.write('reached after the suppressed failure\n');
    }, 50);
    break;
  }
  default:
    throw new Error(`Unknown scenario: ${String(scenario)}`);
}
