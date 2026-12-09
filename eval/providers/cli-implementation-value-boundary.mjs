import { fileURLToPath } from 'node:url';
import {
  createCliReviewSession,
  mergeCliReviewConfig,
  prepareWorkingDirectory,
  rewriteWorkingDirectoryPaths,
  runProcess,
} from './cli-review.mjs';
import { recordProviderCalls } from './execution-record.mjs';

const probePath = fileURLToPath(new URL('../asserts/observe-implementation-value-boundary.mjs', import.meta.url));

export default class CliImplementationValueBoundaryProvider {
  constructor(options = {}) {
    this.config = options.config ?? {};
    this.callApi = recordProviderCalls(this, this.callApi);
  }

  id() {
    return `cli-implementation-value-boundary:${this.config.cli}:${this.config.model}`;
  }

  async callApi(prompt, context, options = {}) {
    const config = mergeCliReviewConfig(this.config, context);
    const workspace = prepareWorkingDirectory({ ...config, isolate_working_dir: true });
    const { cwd } = workspace;
    try {
      const session = createCliReviewSession(config, {
        cwd,
        abortSignal: options.abortSignal,
        sandboxMode: 'workspace-write',
        processRunner: (command, args, options) => runProcess(command, [
          'exec', '--ephemeral', '-c', 'approval_policy="never"', '-c', 'sandbox_workspace_write.network_access=false',
          ...args.slice(1),
        ], options),
      });
      const response = await session.run(rewriteWorkingDirectoryPaths(prompt, workspace));
      const observations = JSON.parse(await runProcess(process.execPath, [
        '--permission', `--allow-fs-read=${cwd}`, `--allow-fs-read=${probePath}`,
        probePath, context.prompt.label, cwd,
      ], { cwd, timeoutMs: 15_000, abortSignal: options.abortSignal }));
      return { output: JSON.stringify({ response, observations }) };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    } finally {
      workspace.cleanup();
    }
  }
}
