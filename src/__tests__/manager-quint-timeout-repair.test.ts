import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { verifyQuintProposal } from '../features/manager/proposalFormalVerification.js';
import type { ProviderAgent } from '../infra/providers/types.js';
import { makeProvider } from './test-helpers.js';

const doubles = vi.hoisted(() => ({
  spawnManagedProcess: vi.fn(),
  feedback: vi.fn<ProviderAgent['call']>(),
}));

vi.mock('../shared/utils/spawn.js', () => ({
  spawnManagedProcess: (...args: unknown[]) => doubles.spawnManagedProcess(...args),
}));
vi.mock('../features/interactive/assistantConfig.js', () => ({
  resolveAssistantProviderModel: () => ({ provider: 'mock', model: undefined, runtimeManaged: true }),
}));
vi.mock('../infra/providers/index.js', async (original) => ({
  ...await original<typeof import('../infra/providers/index.js')>(),
  getProvider: () => makeProvider({ setup: () => ({ call: doubles.feedback }) }),
}));
vi.mock('../features/interactive/taskInstructionFormat.js', () => ({
  resolveFormalSpecConfigurationWithoutPrompt: () => ({ mode: false, comments: false, modelCheckTimeoutSeconds: 0.05 }),
}));
vi.mock('../infra/task/process.js', async (original) => ({
  ...await original<typeof import('../infra/task/process.js')>(),
  getSelfProcessIdentity: () => ({ startTime: 'darwin-start-v2:100' }),
}));

type CheckOutcome = 'timeout' | 'passed' | 'spawn_error' | 'signal';

const model = 'module counter {\n  var count: int\n}';
const invariantDeclarations = [
  { kind: 'def', name: 'init', qualifier: 'action' },
  { kind: 'def', name: 'step', qualifier: 'action' },
  { kind: 'def', name: 'invCapacity', qualifier: 'val' },
];
const temporalDeclarations = [
  ...invariantDeclarations,
  { kind: 'def', name: 'propEventually', qualifier: 'temporal' },
];
const itfTrace = JSON.stringify({
  '#meta': { format: 'ITF', status: 'ok' },
  vars: ['count'],
  states: [{ 'mbt::actionTaken': 'init', 'mbt::nondetPicks': {}, count: 0 }],
});

let repository: string;
let declarations: typeof invariantDeclarations;
let parseErrors: ReadonlyArray<{ explanation: string }>;
let checkOutcomes: CheckOutcome[];
let checks: Array<{ args: readonly string[]; source: string; signal: AbortSignal }>;
let onCheckStarted: () => void;

function fakeProcess(args: readonly string[], signal: AbortSignal) {
  const stdout = Object.assign(new EventEmitter(), { setEncoding: () => {} });
  const stderr = Object.assign(new EventEmitter(), { setEncoding: () => {} });
  const subcommand = args[1];
  let outcome: CheckOutcome = 'passed';
  if (subcommand === 'verify') {
    const next = checkOutcomes.shift();
    if (next === undefined) throw new Error('Unexpected extra Quint check');
    outcome = next;
    checks.push({ args, source: readFileSync(args[2]!, 'utf8'), signal });
  }
  const wait = async () => {
    if (args[0] === '-version') stderr.emit('data', 'openjdk version "17.0.1"');
    if (subcommand === 'parse') {
      writeFileSync(args[args.indexOf('--out') + 1]!, JSON.stringify({
        modules: [{ name: 'counter', declarations }], errors: parseErrors,
      }));
      return { code: parseErrors.length === 0 ? 0 : 1, signal: null };
    }
    if (subcommand === 'run') writeFileSync(args[args.indexOf('--out-itf') + 1]!, itfTrace);
    if (outcome === 'spawn_error') throw new Error('spawn quint ENOENT');
    if (outcome === 'signal') return { code: null, signal: 'SIGKILL' as const };
    if (outcome === 'timeout') {
      await new Promise<never>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        onCheckStarted();
      });
    }
    return { code: 0, signal: null };
  };
  return { child: { stdout, stderr }, wait, waitForExit: wait };
}

function feedbackResponse(decision: 'accept' | 'repair', source: string | null) {
  return {
    persona: 'quint-proposal-feedback', status: 'done' as const, content: '',
    structuredOutput: { decision, source, message: null }, timestamp: new Date(),
  };
}

function feedbackInput(call: number): unknown {
  return JSON.parse(doubles.feedback.mock.calls[call]![0]);
}

function verify(repair: boolean, signal = new AbortController().signal) {
  return verifyQuintProposal({
    proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 1, repositoryDirectory: repository,
    summary: {
      objective: 'Keep capacity', outOfScope: [], acceptanceCriteria: ['Never exceed two.'], constraints: [],
      specifications: { quint: model },
    },
  }, { cwd: repository, language: 'en', signal, repair });
}

beforeEach(() => {
  repository = mkdtempSync(join(tmpdir(), 'takt-quint-timeout-repair-'));
  declarations = invariantDeclarations;
  parseErrors = [];
  checkOutcomes = [];
  checks = [];
  onCheckStarted = () => {};
  doubles.feedback.mockReset();
  doubles.spawnManagedProcess.mockReset().mockImplementation(
    (_command: string, args: readonly string[], _options: unknown, signal: AbortSignal) => fakeProcess(args, signal),
  );
});

afterEach(() => {
  rmSync(repository, { recursive: true, force: true });
});

describe('Quint proposal verification when quint verify times out', () => {
  it.each([
    { checker: 'Apalache', targets: invariantDeclarations, backend: [], guidance: /nondet/ },
    { checker: 'TLC', targets: temporalDeclarations, backend: ['--backend', 'tlc'], guidance: /finite|有限/ },
  ])('sends the $checker timeout to the repair AI and returns the repaired model that passes', async ({ targets, backend, guidance }) => {
    declarations = targets;
    checkOutcomes = ['timeout', 'passed'];
    const repaired = `${model}\n// smaller state space`;
    doubles.feedback.mockResolvedValueOnce(feedbackResponse('repair', repaired))
      .mockResolvedValueOnce(feedbackResponse('accept', null));

    const outcome = await verify(true);

    expect(outcome).toMatchObject({ kind: 'passed', verified: { quint: repaired, quintTrace: expect.any(String) } });
    expect(feedbackInput(0)).toMatchObject({
      machinePassed: false, source: model,
      modelIssue: { stage: 'verify', message: expect.stringMatching(/timed out/) },
    });
    expect(feedbackInput(0)).toHaveProperty('modelIssue.message', expect.stringMatching(guidance));
    expect(feedbackInput(1)).toMatchObject({ machinePassed: true, source: repaired });
    expect(checks.map(({ source }) => source)).toEqual([model, repaired]);
    for (const { args } of checks) expect(args).toEqual(expect.arrayContaining(['--max-steps', '20', ...backend]));
    if (backend.length === 0) expect(checks[0]!.args).not.toContain('--backend');
  });

  it('stops with retry_limit after the initial check and two repairs all time out', async () => {
    checkOutcomes = ['timeout', 'timeout', 'timeout'];
    let repairs = 0;
    doubles.feedback.mockImplementation(async () => feedbackResponse('repair', `${model}\n// repair ${++repairs}`));

    const outcome = await verify(true);

    expect(outcome.kind).toBe('retry_limit');
    expect(checks).toHaveLength(3);
    expect(doubles.feedback).toHaveBeenCalledTimes(3);
  });

  it('reports the Apalache guidance without asking the repair AI when repair is disabled', async () => {
    checkOutcomes = ['timeout'];

    const outcome = await verify(false);

    expect(outcome.kind).toBe('reported');
    expect(outcome.message).toMatch(/timed out/);
    expect(outcome.message).toMatch(/nondet/);
    expect(doubles.feedback).not.toHaveBeenCalled();
    expect(checks).toHaveLength(1);
  });

  it.each(['spawn_error', 'signal'] as const)('stops with checker_error without repairing after %s', async (failure) => {
    checkOutcomes = [failure];

    const outcome = await verify(true);

    expect(outcome.kind).toBe('checker_error');
    expect(doubles.feedback).not.toHaveBeenCalled();
    expect(checks).toHaveLength(1);
  });

  it('stops the check process and does not repair when the user aborts', async () => {
    checkOutcomes = ['timeout'];
    const controller = new AbortController();
    const reason = new Error('user aborted');
    onCheckStarted = () => controller.abort(reason);

    await expect(verify(true, controller.signal)).rejects.toBe(reason);

    expect(checks).toHaveLength(1);
    expect(checks[0]!.signal.aborted).toBe(true);
    expect(doubles.feedback).not.toHaveBeenCalled();
  });

  it('still sends a syntax error to the repair AI', async () => {
    parseErrors = [{ explanation: 'Unexpected token' }];
    doubles.feedback.mockResolvedValueOnce({
      ...feedbackResponse('accept', null),
      structuredOutput: { decision: 'cannot_repair', source: null, message: 'Cannot repair the syntax.' },
    });

    const outcome = await verify(true);

    expect(outcome.kind).toBe('cannot_repair');
    expect(feedbackInput(0)).toMatchObject({ modelIssue: { stage: 'parse', message: 'Unexpected token' } });
    expect(checks).toHaveLength(0);
  });
});
