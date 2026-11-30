import { afterEach, describe, expect, it, vi } from 'vitest';
import { openCodeRuntimeSelection, resolveOpenCodeRuntime } from '../infra/opencode/runtime.js';

const { execFile } = vi.hoisted(() => ({ execFile: vi.fn() }));
vi.mock('node:child_process', () => ({ execFile }));

afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });

function version(stdout: string, error: Error | null = null): void {
  execFile.mockImplementation((_command, _args, _options, callback) => callback(error, stdout));
}

describe('OpenCode runtime compatibility', () => {
  it('checks the version of the default executable', async () => {
    vi.stubEnv('TAKT_OPENCODE_PATH', undefined);
    version('opencode v2.0.18\n');
    await expect(resolveOpenCodeRuntime()).resolves.toEqual({ command: 'opencode', version: 'opencode v2.0.18' });
  });

  it('accepts the official v2 version prefix and selected binary', async () => {
    vi.stubEnv('TAKT_OPENCODE_PATH', '/isolated/opencode');
    version('opencode v2.0.18\n');
    await expect(resolveOpenCodeRuntime()).resolves.toEqual({ command: '/isolated/opencode', version: 'opencode v2.0.18' });
    expect(execFile).toHaveBeenCalledWith('/isolated/opencode', ['--version'], expect.objectContaining({ timeout: 10_000 }), expect.any(Function));
  });

  it.each(['1.18.2', '3.0.0', 'unrecognized'])('rejects incompatible CLI version %s', async (cli) => {
    version(cli);
    await expect(resolveOpenCodeRuntime()).rejects.toThrow('incompatible');
  });

  it('reports a missing or unresponsive executable', async () => {
    version('', new Error('ENOENT'));
    await expect(resolveOpenCodeRuntime()).rejects.toThrow('TAKT_OPENCODE_PATH');
  });

  it('does not launch a version probe when already aborted', async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(resolveOpenCodeRuntime(controller.signal)).rejects.toBe(controller.signal.reason);

    expect(execFile).not.toHaveBeenCalled();
  });

  it('rejects invalid selection before invoking the CLI', () => {
    vi.stubEnv('TAKT_OPENCODE_PATH', ' ');
    expect(openCodeRuntimeSelection).toThrow('must not be empty');
    expect(execFile).not.toHaveBeenCalled();
  });
});
