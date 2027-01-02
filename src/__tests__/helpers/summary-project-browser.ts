import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect } from 'vitest';
import type { captureSummaryMedia } from '../../infra/pr-summary/capture.js';
import { observeSummaryChild } from './summary-child.js';

export function projectBrowserUnavailable(project: string, dependencyInstalled: boolean) {
  if (dependencyInstalled) {
    const directory = join(project, 'node_modules', 'playwright');
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'index.js'), 'exports.chromium = { launch: async () => { throw new Error("Fixture has no browser"); } };');
  }
  return captureWithProjectBrowser(dependencyInstalled ? 'browser-unavailable' : 'unavailable');
}

export function captureWithProjectBrowser(
  expectedStatus: 'unavailable' | 'browser-unavailable' | 'ready',
  env: NodeJS.ProcessEnv = process.env,
): typeof captureSummaryMedia {
  return async ({ signal: _signal, ...request }) => {
    const captureModule = pathToFileURL(join(process.cwd(), 'dist/infra/pr-summary/capture.js')).href;
    const script = `
      import { ChildProcess } from 'node:child_process';
      import { registerHooks } from 'node:module';
      import { basename } from 'node:path';
      const resolveErrors = [];
      registerHooks({ resolve(specifier, context, next) {
        if (specifier === 'playwright' && context.parentURL === ${JSON.stringify(captureModule)}) {
          const error = Object.assign(new Error('Fixture missing dependency'), { code: 'ERR_MODULE_NOT_FOUND' });
          resolveErrors.push(error.code);
          throw error;
        }
        return next(specifier, context);
      } });
      const workerMessages = [];
      const emit = ChildProcess.prototype.emit;
      ChildProcess.prototype.emit = function(event, ...args) {
        if (event === 'message' && this.spawnargs[1] && basename(this.spawnargs[1]) === 'capture-browser-worker.js') {
          workerMessages.push(args[0].kind);
        }
        return emit.call(this, event, ...args);
      };
      const { captureSummaryMedia } = await import(${JSON.stringify(captureModule)});
      const media = await captureSummaryMedia(JSON.parse(process.argv[1]));
      process.send({ media, resolveErrors, workerMessages });
      process.disconnect();
    `;
    const child = observeSummaryChild(spawn(process.execPath, ['--input-type=module', '-e', script, JSON.stringify(request)], {
      env, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    }));
    try {
      const result = await child.message(30_000) as {
        media: Awaited<ReturnType<typeof captureSummaryMedia>>;
        resolveErrors: string[];
        workerMessages: string[];
      };
      expect(await child.exit()).toEqual({ code: 0, signal: null });
      expect(result.resolveErrors).toEqual(['ERR_MODULE_NOT_FOUND']);
      expect(result.workerMessages[0]).toBe(expectedStatus);
      return result.media;
    } finally {
      await child.stop();
    }
  };
}
