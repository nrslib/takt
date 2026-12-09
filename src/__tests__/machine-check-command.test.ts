import { statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCommandMachineCheck } from '../core/workflow/machine-checks/command.js';
import { resolveMachineCheckExecutable } from '../core/workflow/machine-checks/executable.js';
import { buildCommandEnv, runBoundedCommand, type BoundedCommandResult } from '../shared/utils/bounded-command-runner.js';
import { pickCommandGateNestedObservabilityEnv } from '../shared/telemetry/index.js';
import { withExecutionEnvironment, withExecutionEnvironmentRefresher } from '../shared/utils/execution-env.js';

vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
  statSync: vi.fn(),
}));
vi.mock('../core/workflow/machine-checks/executable.js', () => ({ resolveMachineCheckExecutable: vi.fn() }));
vi.mock('../shared/utils/bounded-command-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../shared/utils/bounded-command-runner.js')>()),
  runBoundedCommand: vi.fn(),
}));

const projectRoot = resolve('machine-check-project');
const input = {
  executor: { type: 'command' as const, command: 'gh "two words"', cwd: 'checks', timeoutMs: 1234 },
  projectRoot,
  repositoryRoot: projectRoot,
  inputPath: join(projectRoot, 'input.json'),
};
const success: BoundedCommandResult = {
  exitCode: 0, stdout: '', stderr: '', timedOut: false, aborted: false, outputLimitExceeded: false,
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(statSync, { partial: true }).mockReturnValue({ isDirectory: () => true });
  vi.mocked(resolveMachineCheckExecutable).mockReturnValue(join(projectRoot, 'gh'));
  vi.mocked(runBoundedCommand).mockResolvedValue({ ...success });
  vi.stubEnv('GH_TOKEN', 'ambient-fixture-value');
  vi.stubEnv('GITHUB_TOKEN', 'ambient-github-fixture-value');
});
afterEach(() => vi.unstubAllEnvs());

describe('machine check command authentication', () => {
  it.each(['none', 'empty'] as const)('keeps the main command environment with %s authentication context', async (context) => {
    vi.stubEnv('GH_CONFIG_DIR', join(projectRoot, 'parent-gh-config'));
    const childProcessEnv = { TAKT_OBSERVABILITY: 'true', GH_TOKEN: 'stale-fixture-value' };
    const parent = { ...process.env };
    const run = () => runCommandMachineCheck({ ...input, childProcessEnv });
    if (context === 'none') await run();
    else await withExecutionEnvironment({}, run);

    const env = vi.mocked(runBoundedCommand).mock.calls[0]![0].env;
    expect(env).toEqual({
      ...buildCommandEnv(process.env),
      ...pickCommandGateNestedObservabilityEnv(childProcessEnv),
      TAKT_MACHINE_CHECK_INPUT: input.inputPath,
      TAKT_MACHINE_CHECK_REPOSITORY_ROOT: projectRoot,
    });
    for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_CONFIG_DIR']) expect(env).not.toHaveProperty(key);
    expect(process.env).toEqual(parent);
  });

  it('uses the current assignment for each command and redacts output inside that scope', async () => {
    const original = 'original-assignment-fixture';
    const changed = 'changed-assignment-fixture';
    const parent = { ...process.env };
    const signal = new AbortController().signal;
    let selected: string | undefined = original;
    const lookups: Array<AbortSignal | undefined> = [];
    const refresh = async <T>(action: () => Promise<T>, lookupSignal?: AbortSignal) => {
      lookups.push(lookupSignal);
      await Promise.resolve();
      return withExecutionEnvironment(selected === undefined ? {} : { GH_TOKEN: selected, GITHUB_TOKEN: selected }, action);
    };
    vi.mocked(runBoundedCommand).mockImplementation(async ({ env }) => ({
      ...success, stdout: env.GH_TOKEN === undefined ? 'unassigned' : 'retained ' + original + ' current ' + env.GH_TOKEN,
    }));

    await withExecutionEnvironment({ GH_TOKEN: original, GITHUB_TOKEN: original }, () =>
      withExecutionEnvironmentRefresher(refresh, async () => {
        const results: string[] = [];
        for (const assignment of [original, changed, undefined]) {
          selected = assignment;
          const result = await runCommandMachineCheck({ ...input, signal, childProcessEnv: { GH_TOKEN: original } });
          expect(result.status).toBe('PASS');
          results.push(result.stdout!);
        }
        expect(results).toEqual(['retained [REDACTED] current [REDACTED]', 'retained [REDACTED] current [REDACTED]', 'unassigned']);
      }));

    expect(lookups).toEqual([signal, signal, signal]);
    expect(vi.mocked(runBoundedCommand).mock.calls.map(([command]) => [command.env.GH_TOKEN, command.env.GITHUB_TOKEN]))
      .toEqual([[original, original], [changed, changed], [undefined, undefined]]);
    expect(process.env).toEqual(parent);
  });

  it('uses assigned authentication while preserving command inputs and environment restrictions', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'unrelated-fixture-value');
    const parent = { ...process.env };
    const signal = new AbortController().signal;
    await withExecutionEnvironment({
      GH_TOKEN: 'assigned-fixture-value', GITHUB_TOKEN: 'assigned-fixture-value',
      GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '!gh auth git-credential',
    }, () => runCommandMachineCheck({ ...input, signal, childProcessEnv: {
      TAKT_OBSERVABILITY: 'true', OTEL_EXPORTER_OTLP_HEADERS: 'private-header', GH_TOKEN: 'stale-fixture-value',
    } }));

    expect(runBoundedCommand).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      command: join(projectRoot, 'gh'), argv0: 'gh', args: ['two words'],
      cwd: join(projectRoot, 'checks'), timeoutMs: 1234, signal,
      env: expect.objectContaining({
        PATH: process.env.PATH, GH_TOKEN: 'assigned-fixture-value', GITHUB_TOKEN: 'assigned-fixture-value',
        GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '!gh auth git-credential',
        TAKT_OBSERVABILITY: 'true', TAKT_MACHINE_CHECK_INPUT: input.inputPath,
        TAKT_MACHINE_CHECK_REPOSITORY_ROOT: projectRoot,
      }),
    }));
    const env = vi.mocked(runBoundedCommand).mock.calls[0]![0].env;
    expect(env).not.toHaveProperty('OPENAI_API_KEY');
    expect(env).not.toHaveProperty('OTEL_EXPORTER_OTLP_HEADERS');
    expect(process.env).toEqual(parent);
  });

  it.each([0, 7])('redacts assigned tokens while preserving ordinary diagnostics (exit %s)', async (exitCode) => {
    vi.mocked(runBoundedCommand).mockResolvedValue({ ...success, exitCode,
      stdout: 'diagnostic assigned-fixture-value', stderr: 'ordinary detail' });
    const result = await withExecutionEnvironment({ GH_TOKEN: 'assigned-fixture-value' }, () => runCommandMachineCheck(input));
    expect(result).toMatchObject({ status: exitCode === 0 ? 'PASS' : 'FAIL', exitCode,
      stdout: 'diagnostic [REDACTED]', stderr: 'ordinary detail' });
    expect(JSON.stringify(result)).not.toContain('assigned-fixture-value');
    if (exitCode !== 0) expect(result.findings[0]?.message).toContain('diagnostic [REDACTED]\nordinary detail');
  });

  it('redacts assigned tokens before truncating a failure finding', async () => {
    vi.mocked(runBoundedCommand).mockResolvedValue({ ...success, exitCode: 7,
      stdout: 'x'.repeat(8180) + 'assigned-fixture-value tail' });
    const result = await withExecutionEnvironment({ GH_TOKEN: 'assigned-fixture-value' }, () => runCommandMachineCheck(input));
    expect(result.findings[0]?.message).toContain('x'.repeat(8180) + '[REDACTED]');
  });

  it('redacts assigned tokens in startup errors while keeping their ERROR classification', async () => {
    vi.mocked(resolveMachineCheckExecutable).mockImplementation(() => { throw new Error('lookup assigned-fixture-value'); });
    const result = await withExecutionEnvironment({ GH_TOKEN: 'assigned-fixture-value' }, () => runCommandMachineCheck(input));
    expect(result).toMatchObject({ status: 'ERROR', findings: [],
      reason: 'Machine check command cannot start: lookup [REDACTED]' });
    expect(runBoundedCommand).not.toHaveBeenCalled();
  });

  it.each([
    { error: new Error('spawn assigned-fixture-value'), reason: 'spawn [REDACTED]' },
    { timedOut: true, reason: 'Command timed out after 1234ms' },
    { outputLimitExceeded: true, reason: 'Command exceeded the bounded output limit' },
    { aborted: true, reason: 'Command was aborted' },
    { signal: 'SIGTERM' as const, reason: 'Command terminated by signal SIGTERM' },
  ])('preserves bounded runner errors ($reason)', async ({ reason, ...failure }) => {
    vi.mocked(runBoundedCommand).mockResolvedValue({ ...success, ...failure, exitCode: null,
      stdout: 'assigned-fixture-value', stderr: 'ordinary detail' });
    const result = await withExecutionEnvironment({ GH_TOKEN: 'assigned-fixture-value' }, () => runCommandMachineCheck(input));
    expect(result).toMatchObject({ status: 'ERROR', exitCode: null, findings: [],
      reason, stdout: '[REDACTED]', stderr: 'ordinary detail' });
  });

  it.each(['before', 'during'] as const)('keeps cancellation %s the command', async (stage) => {
    const controller = new AbortController();
    if (stage === 'before') controller.abort();
    vi.mocked(runBoundedCommand).mockImplementation(async () => { controller.abort(); return { ...success, aborted: true }; });
    await expect(runCommandMachineCheck({ ...input, signal: controller.signal })).rejects.toBe(controller.signal.reason);
    expect(runBoundedCommand).toHaveBeenCalledTimes(stage === 'before' ? 0 : 1);
  });
});
