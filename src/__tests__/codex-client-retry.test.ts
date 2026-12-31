vi.mock('../infra/managed-providers/loader.js', async () => {
  const { loadManagedSdk } = await import('./helpers/managed-sdk.js');
  // The completion assessor runs real MCP commands against the development SDK.
  return { loadManagedSdk: async (provider: string) => ({ ...await loadManagedSdk(provider), directory: process.cwd() }) };
});
vi.mock('../infra/codex/codex-spawn-guard.js', async (original) => ({
  ...await original<typeof import('../infra/codex/codex-spawn-guard.js')>(),
  captureCodexSdkExec: vi.fn(),
}));
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { inspect } from 'node:util';
import { interpolateMcpEnv, McpSectionSchema } from '../infra/config/runtime-provider/mcp-schema.js';
import { resolveMcpAssignment } from '../infra/config/runtime-provider/mcp-assignment.js';
import { createCodexMcpAdapter } from '../infra/providers/mcp/codex.js';
import { CODEX_SPAWN_OPTIONS, type CodexSpawnEnvironment } from '../infra/codex/types.js';
import { withToolActivityCall } from '../shared/tool-activity/stream.js';
import { captureCodexSdkExec } from '../infra/codex/codex-spawn-guard.js';
import { runAgent } from '../agents/runner.js';
import { enableRoutingTelemetry, invalidateGlobalConfigCache, loadGlobalConfig } from '../infra/config/global/globalConfig.js';
import { getGlobalConfigDir, getGlobalConfigPath } from '../infra/config/paths.js';
import { DebugLogger } from '../shared/utils/debug.js';
import { phase1SessionRetryPolicy, runPhase1WithEmptyRecovery } from '../core/workflow/engine/phase1-empty-recovery.js';

type MockEvent = Record<string, unknown>;
type RunPlan =
  | { type: 'events'; events: MockEvent[] }
  | { type: 'throw'; error: Error }
  | { type: 'stream'; createEvents: (signal?: AbortSignal) => AsyncGenerator<MockEvent> };

let runPlans: RunPlan[] = [];
let runPlanIndex = 0;
let startThreadCalls: Array<Record<string, unknown> | undefined> = [];
let resumeThreadCalls: Array<{ threadId: string; options?: Record<string, unknown> }> = [];
let runStreamedInputs: unknown[] = [];
let codexConstructorCalls: Array<Record<string, unknown> | undefined> = [];
let attemptOrder: string[] = [];
const tempRoots = new Set<string>();
let projectDirectory: string;
let startThreadId: string | undefined = 'thread-1';
const CODEX_STREAM_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const CODEX_RECONNECT_FAILURE_MESSAGE = 'Reconnecting... 2/5 (timeout waiting for child process to exit)';
const CODEX_RETRY_MAX_DELAY_MS = 30_000;
const CODEX_CAPPED_RETRY_DELAYS_MS = [
  1000,
  2000,
  4000,
  8000,
  16000,
  CODEX_RETRY_MAX_DELAY_MS,
  CODEX_RETRY_MAX_DELAY_MS,
  CODEX_RETRY_MAX_DELAY_MS,
];
const CODEX_RECONNECT_RETRYABLE_MESSAGES = [
  'Reconnecting... 2/5',
  'timeout waiting for child process to exit',
  CODEX_RECONNECT_FAILURE_MESSAGE,
];

function createEvents(events: MockEvent[]) {
  return (async function* () {
    for (const event of events) {
      yield event;
    }
  })();
}

function waitForAbort(signal?: AbortSignal): Promise<never> {
  return new Promise<never>((_, reject) => {
    const onAbort = (): void => {
      signal?.removeEventListener('abort', onAbort);
      reject(new Error('stream aborted'));
    };

    if (signal?.aborted) {
      onAbort();
      return;
    }

    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function createIdleTimeoutPlan(onThreadStarted?: () => void): RunPlan {
  return {
    type: 'stream',
    createEvents: (signal?: AbortSignal) => (async function* () {
      yield { type: 'thread.started', thread_id: 'thread-1' };
      onThreadStarted?.();
      await waitForAbort(signal);
    })(),
  };
}

function createReconnectCommandFailureEvents(message: string, command: string): MockEvent[] {
  return [
    { type: 'thread.started', thread_id: 'thread-1' },
    {
      type: 'item.started',
      item: {
        id: 'cmd-e2e',
        type: 'command_execution',
        command,
      },
    },
    { type: 'turn.failed', error: { message } },
  ];
}

function createThread(id: string | undefined) {
  return {
    id,
    runStreamed: async (input: unknown, turnOptions?: { signal?: AbortSignal }) => {
      runStreamedInputs.push(input);
      const plan = runPlans[runPlanIndex];
      runPlanIndex += 1;
      if (!plan) {
        throw new Error(`Missing run plan for attempt ${runPlanIndex}`);
      }
      if (plan.type === 'throw') {
        throw plan.error;
      }
      if (plan.type === 'stream') {
        return { events: plan.createEvents(turnOptions?.signal) };
      }
      return { events: createEvents(plan.events) };
    },
  };
}

function createTempImage(fileName: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-codex-image-test-'));
  tempRoots.add(root);
  const filePath = path.join(root, fileName);
  fs.writeFileSync(filePath, Buffer.from('image-bytes'));
  return filePath;
}

vi.mock('@openai/codex-sdk', () => {
  return {
    Codex: class MockCodex {
      constructor(options?: Record<string, unknown>) {
        codexConstructorCalls.push(options);
      }

      async startThread(options?: Record<string, unknown>) {
        attemptOrder.push('provider');
        startThreadCalls.push(options);
        return createThread(startThreadId);
      }

      async resumeThread(threadId: string, options?: Record<string, unknown>) {
        attemptOrder.push('provider');
        resumeThreadCalls.push({ threadId, options });
        return createThread(threadId);
      }
    },
  };
});

const { CodexClient } = await import('../infra/codex/client.js');
const { CodexProvider } = await import('../infra/providers/codex.js');

describe('CodexClient retry', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    runPlans = [];
    runPlanIndex = 0;
    startThreadCalls = [];
    resumeThreadCalls = [];
    runStreamedInputs = [];
    codexConstructorCalls = [];
    attemptOrder = [];
    startThreadId = 'thread-1';
    projectDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-codex-retry-'));
    tempRoots.add(projectDirectory);
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    for (const root of tempRoots) {
      fs.rmSync(root, { recursive: true, force: true });
    }
    tempRoots.clear();
  });

  describe('configuration credentials used by Codex', () => {
    const globalKey = 'fixture-global-codex-credential';
    const projectKey = 'fixture-project-codex-credential';
    const worktreeKey = 'fixture-worktree-codex-credential';
    const envKey = 'fixture-environment-codex-credential';
    const legacyKey = 'fixture-legacy-codex-credential';
    const filename = 'credentials.yaml';
    let worktree: string;
    let warnings: () => string[];

    function writeProjectCredentials(project: string, yaml: string): void {
      const directory = path.join(project, '.takt');
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, filename), yaml);
    }

    async function runCodex() {
      return runAgent(undefined, 'Check project configuration', {
        cwd: worktree, projectCwd: projectDirectory, provider: 'codex',
      });
    }

    function expectMigrationWarning(secret: string): void {
      const messages = warnings();
      expect(messages.some((message) => message.includes('config.yaml')
        && message.includes('openai_api_key')
        && message.includes(filename)
        && /next (?:release|version)/iu.test(message)
        && /error|reject/iu.test(message))).toBe(true);
      expect(messages.some((message) => message.includes(secret))).toBe(false);
    }

    beforeEach(() => {
      invalidateGlobalConfigCache();
      vi.stubEnv('TAKT_OPENAI_API_KEY', undefined);
      vi.stubEnv('OPENAI_API_KEY', undefined);
      vi.stubEnv('CODEX_API_KEY', undefined);
      vi.stubEnv('CODEX_HOME', path.join(getGlobalConfigDir(), 'codex-home'));
      worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-codex-credentials-worktree-'));
      tempRoots.add(worktree);
      const nodeWarning = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
      const consoleWarning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      warnings = () => [...nodeWarning.mock.calls, ...consoleWarning.mock.calls]
        .map((args) => args.map(String).join(' '));
      runPlans = [{ type: 'events', events: [{ type: 'thread.started', thread_id: 'thread-1' }, { type: 'turn.completed' }] }];
    });

    afterEach(() => {
      vi.restoreAllMocks();
      invalidateGlobalConfigCache();
    });

    it('authenticates with the global credentials file without a migration warning', async () => {
      fs.writeFileSync(getGlobalConfigPath(), 'language: en\n');
      fs.writeFileSync(path.join(getGlobalConfigDir(), 'runtime.yaml'), 'version: 1\n');
      fs.writeFileSync(path.join(getGlobalConfigDir(), filename), `openai_api_key: ${globalKey}\n`);

      expect((await runCodex()).status).toBe('done');
      expect(codexConstructorCalls[0]?.apiKey === globalKey).toBe(true);
      expect(warnings()).toHaveLength(0);
    });

    it('authenticates with a quoted project key instead of the execution worktree key', async () => {
      writeProjectCredentials(projectDirectory, `{"openai_api_key": "${projectKey}"}\n`);
      writeProjectCredentials(worktree, `openai_api_key: ${worktreeKey}\n`);

      expect((await runCodex()).status).toBe('done');
      expect(codexConstructorCalls[0]?.apiKey === projectKey).toBe(true);
    });

    it.each([
      { source: 'environment', environment: envKey, project: projectKey, expected: envKey },
      { source: 'project', environment: undefined, project: projectKey, expected: projectKey },
      { source: 'global', environment: undefined, project: '', expected: globalKey },
    ])('uses the $source credential when it is the highest-priority candidate', async ({ environment, project, expected }) => {
      vi.stubEnv('TAKT_OPENAI_API_KEY', environment);
      fs.writeFileSync(path.join(getGlobalConfigDir(), filename), `openai_api_key: ${globalKey}\n`);
      writeProjectCredentials(projectDirectory, `anthropic_api_key: fixture-project-anthropic\nopenai_api_key: ${project}\n`);

      expect((await runCodex()).status).toBe('done');
      expect(codexConstructorCalls[0]?.apiKey === expected).toBe(true);
    });

    it.each(['global', 'project'] as const)('ignores the key text outside the top-level credential mapping in the %s file', async (scope) => {
      if (scope === 'global') {
        fs.writeFileSync(path.join(getGlobalConfigDir(), filename), `unused: {openai_api_key: ${globalKey}}\n`);
      } else {
        writeProjectCredentials(projectDirectory, `note: "openai_api_key: ${projectKey}"\n`);
      }

      expect((await runCodex()).status).toBe('done');
      expect(codexConstructorCalls[0]?.apiKey === undefined).toBe(true);
    });

    it.each([
      { source: 'legacy config', environment: undefined, expected: legacyKey },
      { source: 'environment override', environment: envKey, expected: envKey },
    ])('uses the $source and warns about the existing config key without exposing its value', async ({ environment, expected }) => {
      vi.stubEnv('TAKT_OPENAI_API_KEY', environment);
      fs.writeFileSync(getGlobalConfigPath(), `language: en\nopenai_api_key: ${legacyKey}\n`);

      expect((await runCodex()).status).toBe('done');
      expect(codexConstructorCalls[0]?.apiKey === expected).toBe(true);
      expectMigrationWarning(legacyKey);
    });

    it('does not warn when the legacy config key exists only in a YAML comment', async () => {
      fs.writeFileSync(getGlobalConfigPath(), `language: en\n# openai_api_key: ${legacyKey}\n`);

      expect((await runCodex()).status).toBe('done');
      expect(codexConstructorCalls[0]?.apiKey === undefined).toBe(true);
      expect(warnings().some((message) => message.includes('openai_api_key'))).toBe(false);
    });

    it('reports malformed legacy configuration without echoing the included key value', () => {
      const configPath = getGlobalConfigPath();
      fs.writeFileSync(configPath, `language: en\nopenai_api_key: "${legacyKey}\n`);

      let failure: unknown;
      try {
        loadGlobalConfig();
      } catch (error) {
        failure = error;
      }

      expect(failure instanceof Error && failure.message.includes('config.yaml')).toBe(true);
      expect(inspect(failure).includes(legacyKey)).toBe(false);
      expect(warnings().some((message) => message.includes(legacyKey))).toBe(false);
    });

    it('reports the credentials file and YAML position without echoing the malformed entry', async () => {
      const credentialsPath = path.join(getGlobalConfigDir(), filename);
      const malformed = `openai_api_key: "${globalKey}`;
      fs.writeFileSync(credentialsPath, `${malformed}\n`);

      let failure: unknown;
      try {
        await runCodex();
      } catch (error) {
        failure = error;
      }

      expect(failure instanceof Error && failure.message.includes(credentialsPath)
        && /line \d+, column \d+.*MISSING_CHAR/u.test(failure.message)).toBe(true);
      expect([inspect(failure), ...warnings()].some((output) =>
        output.includes(globalKey) || output.includes(malformed))).toBe(false);
      expect(codexConstructorCalls).toHaveLength(0);
    });

    it.each([false, true])('saves telemetry without persisting the effective key (legacy key present: %s)', (hasLegacyKey) => {
      const credentialsPath = path.join(getGlobalConfigDir(), filename);
      const credentials = `openai_api_key: ${globalKey}\n`;
      fs.writeFileSync(credentialsPath, credentials);
      fs.writeFileSync(getGlobalConfigPath(), hasLegacyKey ? `openai_api_key: ${legacyKey}\n` : 'language: en\n');
      vi.stubEnv('TAKT_OPENAI_API_KEY', envKey);

      expect(enableRoutingTelemetry().localRecordingEnabled).toBe(true);

      const saved = fs.readFileSync(getGlobalConfigPath(), 'utf-8');
      expect(saved.includes('routing_decisions: true')).toBe(true);
      expect(saved.includes('openai_api_key:')).toBe(hasLegacyKey);
      expect(saved.includes(legacyKey)).toBe(hasLegacyKey);
      expect([globalKey, envKey].some((secret) => saved.includes(secret))).toBe(false);
      expect(fs.readFileSync(credentialsPath, 'utf-8') === credentials).toBe(true);
    });
  });

  it.each([undefined, false, true].flatMap((aiReviewPermissions) =>
    (['takt', 'codex'] as const).map((permissionControl) => ({ aiReviewPermissions, permissionControl })),
  ))('configures AI permission review only when requested (auto=$aiReviewPermissions, control=$permissionControl)', async ({ aiReviewPermissions, permissionControl }) => {
    runPlans = Array.from({ length: 2 }, () => ({ type: 'events' as const, events: [
      { type: 'thread.started', thread_id: 'thread-permissions' },
      { type: 'turn.completed' },
    ] }));
    const client = new CodexClient();
    for (const sessionId of [undefined, 'thread-permissions']) {
      const result = await client.call('manager', 'continue', {
        cwd: projectDirectory, permissionMode: 'full', aiReviewPermissions, sessionId,
        networkAccess: false, permissionControl,
      });
      expect(result.status).toBe('done');
    }
    for (const options of [startThreadCalls[0], resumeThreadCalls[0]?.options]) {
      expect(options?.approvalPolicy).toBe(aiReviewPermissions ? 'on-request' : 'never');
      if (aiReviewPermissions) {
        expect(options).toMatchObject({ sandboxMode: 'workspace-write', networkAccessEnabled: true });
      } else if (permissionControl === 'codex') {
        expect(options).not.toHaveProperty('sandboxMode');
        expect(options).not.toHaveProperty('networkAccessEnabled');
      } else {
        expect(options).toMatchObject({ sandboxMode: 'danger-full-access', networkAccessEnabled: false });
      }
    }
    for (const options of codexConstructorCalls) {
      if (aiReviewPermissions) expect(options?.config).toHaveProperty('approvals_reviewer', 'auto_review');
      else expect(options?.config).not.toHaveProperty('approvals_reviewer');
      expect((options?.env as CodexSpawnEnvironment)[CODEX_SPAWN_OPTIONS]?.execArgs)
        .toEqual(aiReviewPermissions || permissionControl === 'takt' ? ['--ignore-rules'] : []);
    }
  });

  it.each(['turn.failed', 'error', 'exception'] as const)('classifies a confirmed resume rejection from %s through both provider entrances', async (source) => {
    const sessionId = '00000000-0000-4000-8000-000000000099';
    const diagnostic = `Error: thread/resume: thread/resume failed: no rollout found for thread id ${sessionId} (code -32600)`;
    for (const systemPrompt of [undefined, 'manager instruction']) {
      runPlans.push(source === 'exception'
        ? { type: 'throw', error: new Error(`Codex Exec exited with code 1: Reading prompt from stdin...\n${diagnostic}\n`) }
        : { type: 'events', events: [source === 'error' ? { type: 'error', message: diagnostic } : { type: 'turn.failed', error: { message: diagnostic } }] });
      const onStream = vi.fn();
      const response = await new CodexProvider().setup({ name: 'manager', systemPrompt }).call('continue', {
        cwd: projectDirectory, sessionId, callerManagedSession: true, onStream,
      });
      expect(response).toMatchObject({ status: 'error', failureCategory: 'session_continuation_unsupported', sessionId });
      expect(onStream).toHaveBeenCalledWith(expect.objectContaining({ type: 'result', data: expect.objectContaining({
        success: false, failureCategory: 'session_continuation_unsupported',
      }) }));
      expect(response.error).not.toContain(sessionId);
    }
    expect(runPlanIndex).toBe(2);
    expect(startThreadCalls).toHaveLength(0);
  });

  it.each(['authentication failed', 'network error', 'Codex Exec exited with code 1',
    'Error: thread/resume: thread/resume failed: no rollout found for thread id another-session (code -32600)'])
  ('keeps general failures separate from rejected resumes (%s)', async (message) => {
    runPlans = [{ type: 'events', events: [{ type: 'turn.failed', error: { message } }] }];
    const response = await new CodexClient().call('manager', 'continue', { cwd: projectDirectory, sessionId: 'saved-session', callerManagedSession: true });
    expect(response.failureCategory).toBe('provider_error');
    expect(runPlanIndex).toBe(1);
  });

  it('does not classify assistant or tool content as a resume rejection', async () => {
    const message = 'Error: thread/resume: thread/resume failed: no rollout found for thread id saved-session (code -32600)';
    runPlans = [{ type: 'events', events: [
      { type: 'item.completed', item: { id: 'tool', type: 'command_execution', command: 'test', aggregated_output: message, exit_code: 0, status: 'completed' } },
      { type: 'item.completed', item: { id: 'quoted', type: 'agent_message', text: message } },
      { type: 'item.completed', item: { id: 'reply', type: 'agent_message', text: JSON.stringify({ message: 'session_continuation_unsupported', summary: null }) } },
      { type: 'turn.completed' },
    ] }];
    const response = await new CodexProvider().setup({ name: 'manager' }).call('continue', { cwd: projectDirectory, sessionId: 'saved-session', callerManagedSession: true, outputSchema: { type: 'object' } });
    expect(response).toMatchObject({ status: 'done', sessionId: 'saved-session', structuredOutput: { message: 'session_continuation_unsupported', summary: null } });
    expect(response.failureCategory).toBeUndefined();
    expect(runPlanIndex).toBe(1);
  });

  it('does not replay a caller-owned conversation after a transient provider failure', async () => {
    runPlans = [{ type: 'events', events: [{ type: 'turn.failed', error: { message: 'HTTP 429: rate limit exceeded' } }] }];
    const result = await new CodexClient().call('manager', 'private text', { cwd: '/tmp', callerManagedSession: true });
    expect(result.status).not.toBe('done');
    expect(runPlanIndex).toBe(1);
    expect(result.retryCount).toBeUndefined();
  });

  it.each([undefined, 'takt', 'codex'] as const)(
    '新規・再開スレッドで Git repository check を省略する (permissionControl=%s)',
    async (permissionControl) => {
      runPlans = [
        {
          type: 'events',
          events: [
            { type: 'thread.started', thread_id: 'thread-1' },
            { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
          ],
        },
        {
          type: 'events',
          events: [
            { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
          ],
        },
      ];
      const client = new CodexClient();

      const first = await client.call('coder', 'prompt', { cwd: '/tmp', permissionControl });
      const resumed = await client.call('coder', 'prompt', {
        cwd: '/tmp',
        permissionControl,
        sessionId: first.sessionId,
      });

      expect(first.status).toBe('done');
      expect(resumed.status).toBe('done');
      expect(startThreadCalls).toHaveLength(1);
      expect(startThreadCalls[0]).toMatchObject({ skipGitRepoCheck: true });
      expect(resumeThreadCalls).toHaveLength(1);
      expect(resumeThreadCalls[0]).toMatchObject({
        threadId: 'thread-1',
        options: { skipGitRepoCheck: true },
      });
    },
  );

  it('turn.failed の429は8回の待機後に rate_limited を返す', async () => {
    vi.useFakeTimers();
    runPlans = Array.from({ length: 9 }, () => ({
      type: 'events',
      events: [
        { type: 'turn.failed', error: { message: 'HTTP 429: rate limit exceeded' } },
      ],
    }));

    const client = new CodexClient();

    const onStream = vi.fn();
    const pending = client.call('coder', 'prompt', { cwd: '/tmp', onStream });
    await vi.advanceTimersByTimeAsync(0);
    for (const [index, delay] of CODEX_CAPPED_RETRY_DELAYS_MS.entries()) {
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(runPlanIndex).toBe(index + 1);
      expect(onStream.mock.calls.filter(([event]) => event.type === 'result')).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(runPlanIndex).toBe(index + 2);
    }
    const result = await pending;

    expect(runPlanIndex).toBe(9);
    expect(result.status).toBe('rate_limited');
    expect(result.errorKind).toBe('rate_limit');
    expect(result.content).toBe('');
    expect(result.retryCount).toBe(8);
    expect(result.rateLimitInfo?.provider).toBe('codex');
    expect(onStream.mock.calls.filter(([event]) => event.type === 'result')).toHaveLength(1);
  });

  it.each(['turn.failed', 'error', 'exception'] as const)(
    '%s の429を同じ呼び出し内で2回再試行して成功する', async (channel) => {
      vi.useFakeTimers();
      const failure: RunPlan = channel === 'exception'
        ? { type: 'throw', error: new Error('HTTP 429: Too Many Requests') }
        : { type: 'events', events: [channel === 'error'
          ? { type: 'error', message: 'HTTP 429: Too Many Requests' }
          : { type: 'turn.failed', error: { message: 'HTTP 429: Too Many Requests' } }] };
      runPlans = [failure, failure, { type: 'events', events: [
        { type: 'thread.started', thread_id: 'thread-success' },
        { type: 'item.completed', item: { id: 'answer', type: 'agent_message', text: '{"ok":true}' } },
        { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 2 } },
      ] }];
      const onStream = vi.fn();
      const pending = new CodexClient().call('coder', 'original prompt', {
        cwd: '/tmp', model: 'gpt-5.4', permissionMode: 'readonly', networkAccess: true,
        outputSchema: { type: 'object' }, onStream,
      });
      await vi.advanceTimersByTimeAsync(999);
      expect(runPlanIndex).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(runPlanIndex).toBe(2);
      await vi.advanceTimersByTimeAsync(1999);
      expect(runPlanIndex).toBe(2);
      await vi.advanceTimersByTimeAsync(1);
      const result = await pending;
      expect(result).toMatchObject({ status: 'done', content: '{"ok":true}', structuredOutput: { ok: true } });
      expect(result.errorKind).toBeUndefined();
      expect(runPlanIndex).toBe(3);
      expect(runStreamedInputs).toEqual(['original prompt', 'original prompt', 'original prompt']);
      for (const options of [...startThreadCalls, ...resumeThreadCalls.map((call) => call.options)]) {
        expect(options).toMatchObject({ model: 'gpt-5.4' });
        expect(options).not.toHaveProperty('sandboxMode');
        expect(options).not.toHaveProperty('networkAccessEnabled');
      }
      expect(codexConstructorCalls).toHaveLength(3);
      for (const options of codexConstructorCalls) {
        expect(options?.config).toMatchObject({
          default_permissions: 'takt-readonly-network',
          permissions: { 'takt-readonly-network': { extends: ':read-only', network: { enabled: true } } },
        });
      }
      const terminal = onStream.mock.calls.filter(([event]) => event.type === 'result');
      expect(terminal).toHaveLength(1);
      expect(terminal[0]?.[0].data.success).toBe(true);
    },
  );

  it.each([
    { eventType: 'item.started', item: { id: 'command', type: 'command_execution', command: 'touch marker' } },
    { eventType: 'item.updated', item: { id: 'file', type: 'file_change', changes: [{ path: 'file.ts', kind: 'update' }] } },
    { eventType: 'item.completed', item: { id: 'mcp', type: 'mcp_tool_call', tool: 'write_file', arguments: { path: 'file.ts' } } },
  ])('$eventType のツールイベント後に429を受けても同じ入力を再実行しない', async ({ eventType, item }) => {
    runPlans = [{ type: 'events', events: [
      { type: 'thread.started', thread_id: 'thread-1' },
      { type: eventType, item },
      { type: 'turn.failed', error: { message: 'HTTP 429: Too Many Requests' } },
    ] }];
    const onStream = vi.fn();

    const result = await new CodexClient().call('coder', 'prompt', { cwd: '/tmp', onStream });

    expect(result).toMatchObject({ status: 'rate_limited', errorKind: 'rate_limit', sessionId: 'thread-1' });
    expect(result.retryCount).toBeUndefined();
    expect(runPlanIndex).toBe(1);
    expect(runStreamedInputs).toEqual(['prompt']);
    expect(resumeThreadCalls).toHaveLength(0);
    expect(onStream.mock.calls.filter(([event]) => event.type === 'result')).toHaveLength(1);
  });

  it('ツールイベント後に stream が429を投げても再実行しない', async () => {
    runPlans = [{
      type: 'stream',
      createEvents: async function* () {
        yield { type: 'thread.started', thread_id: 'thread-1' };
        yield { type: 'item.started', item: { id: 'command', type: 'command_execution', command: 'touch marker' } };
        throw new Error('HTTP 429: Too Many Requests');
      },
    }];

    const result = await new CodexClient().call('coder', 'prompt', { cwd: '/tmp' });

    expect(result).toMatchObject({ status: 'rate_limited', errorKind: 'rate_limit' });
    expect(runPlanIndex).toBe(1);
    expect(resumeThreadCalls).toHaveLength(0);
  });

  it('ツールイベント後に error event の429を受けても再実行しない', async () => {
    runPlans = [{ type: 'events', events: [
      { type: 'thread.started', thread_id: 'thread-1' },
      { type: 'item.completed', item: { id: 'command', type: 'command_execution', command: 'touch marker', exit_code: 0 } },
      { type: 'error', message: 'HTTP 429: Too Many Requests' },
    ] }];

    const result = await new CodexClient().call('coder', 'prompt', { cwd: '/tmp' });

    expect(result).toMatchObject({ status: 'rate_limited', errorKind: 'rate_limit' });
    expect(runPlanIndex).toBe(1);
    expect(resumeThreadCalls).toHaveLength(0);
  });

  it.each(['HTTP 429', 'Too Many Requests', 'rate limit exceeded', 'rate_limit_error'])(
    '使い切りを含まない失敗文言を再試行する: %s', async (message) => {
      vi.useFakeTimers();
      runPlans = [{ type: 'events', events: [{ type: 'turn.failed', error: { message } }] }, {
        type: 'events', events: [
          { type: 'item.completed', item: { id: 'answer', type: 'agent_message', text: 'final answer' } },
          { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
        ],
      }];
      const pending = new CodexClient().call('coder', 'prompt', { cwd: '/tmp' });
      await vi.advanceTimersByTimeAsync(1000);
      expect(await pending).toMatchObject({ status: 'done', content: 'final answer' });
      expect(runPlanIndex).toBe(2);
    },
  );

  it.each([
    "You've hit your usage limit. Try again later.",
    "You've hit your weekly limit · resets 2:30pm (Asia/Tokyo)",
    "You've hit your 5-hour limit · resets 2:30pm (Asia/Tokyo)",
    "You've hit your session limit · resets 2:30pm (Asia/Tokyo)",
    "You're out of extra usage. Please retry later.",
    'usage_limit_exceeded',
    'Your workspace is out of credits. Add credits to continue.',
    'You hit your spend cap set in your workspace. Increase your spend cap to continue.',
  ])('使い切り単独と429の混在は出現順によらず即終了する: %s', async (notice) => {
    vi.useFakeTimers();
    for (const message of [notice, `HTTP 429: ${notice}`, `${notice} HTTP 429: Too Many Requests`]) {
      runPlans = [{ type: 'events', events: [{ type: 'turn.failed', error: { message } }] }];
      runPlanIndex = 0;
      const pending = new CodexClient().call('coder', 'prompt', { cwd: '/tmp' });
      await vi.advanceTimersByTimeAsync(0);
      expect(runPlanIndex).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
      expect(await pending).toMatchObject({ status: 'rate_limited', errorKind: 'rate_limit' });
    }
  });

  it('429の再試行中に使い切り通知を受けたら以後は呼び出さない', async () => {
    vi.useFakeTimers();
    runPlans = ['HTTP 429: Too Many Requests', 'HTTP 429: usage_limit_exceeded'].map((message) => ({
      type: 'events', events: [{ type: 'turn.failed', error: { message } }],
    }));
    const pending = new CodexClient().call('coder', 'prompt', { cwd: '/tmp' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(await pending).toMatchObject({ status: 'rate_limited', errorKind: 'rate_limit' });
    await vi.advanceTimersByTimeAsync(121_000);
    expect(runPlanIndex).toBe(2);
  });

  it.each(['turn.failed', 'error', 'exception'] as const)('%s の429の待機中に中断したら次の試行を開始しない', async (channel) => {
    vi.useFakeTimers();
    const controller = new AbortController();
    runPlans = [channel === 'exception'
      ? { type: 'throw', error: new Error('HTTP 429: Too Many Requests') }
      : { type: 'events', events: [channel === 'error'
        ? { type: 'error', message: 'HTTP 429: Too Many Requests' }
        : { type: 'turn.failed', error: { message: 'HTTP 429: Too Many Requests' } }] }];
    const pending = new CodexClient().call('coder', 'prompt', { cwd: '/tmp', abortSignal: controller.signal });
    await vi.advanceTimersByTimeAsync(500);
    controller.abort();
    await vi.advanceTimersByTimeAsync(121_000);
    expect(await pending).toMatchObject({ status: 'error', failureCategory: 'external_abort' });
    expect(runPlanIndex).toBe(1);
  });

  it('429と既存の一時障害は同じ8回の標準再試行予算を消費する', async () => {
    vi.useFakeTimers();
    runPlans = Array.from({ length: 9 }, (_, index) => ({
      type: 'events', events: [{ type: 'turn.failed', error: {
        message: index % 2 === 0 ? 'HTTP 429: Too Many Requests' : 'at capacity',
      } }],
    }));
    const pending = new CodexClient().call('coder', 'prompt', { cwd: '/tmp' });
    await vi.advanceTimersByTimeAsync(121_000);
    expect(await pending).toMatchObject({ status: 'rate_limited', retryCount: 8 });
    expect(runPlanIndex).toBe(9);
  });

  it.each([
    { precedingMessages: [] },
    { precedingMessages: ['Sure, let me check that.'] },
    { precedingMessages: ['This request was flagged for possible cybersecurity risk.'] },
  ])('classifies the final usage notice before safety refusal handling: $precedingMessages', async ({ precedingMessages }) => {
    const notice = "You've hit your usage limit. Try again at 7:04 PM.";
    runPlans = [{
      type: 'events',
      events: [
        { type: 'thread.started', thread_id: 'thread-1' },
        ...[...precedingMessages, notice].map((text, index) => ({
          type: 'item.completed',
          item: { id: `msg-${index}`, type: 'agent_message', text },
        })),
        { type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 2, cached_input_tokens: 3 } },
      ],
    }];
    const onStream = vi.fn();

    const result = await new CodexClient().call('coder', 'prompt', { cwd: '/tmp', onStream });

    expect(result).toMatchObject({
      status: 'rate_limited',
      errorKind: 'rate_limit',
      content: '',
      error: notice,
      sessionId: 'thread-1',
      rateLimitInfo: { provider: 'codex', source: 'error_text', resetAtRaw: '7:04 PM' },
      providerUsage: { usageMissing: false, inputTokens: 10, outputTokens: 2, totalTokens: 12, cachedInputTokens: 3 },
    });
    expect(startThreadCalls).toHaveLength(1);
    expect(result.retryCount).toBeUndefined();
    expect(onStream).toHaveBeenLastCalledWith({
      type: 'result',
      data: { success: false, result: notice, error: notice, sessionId: 'thread-1' },
    });
  });

  it.each([
    "```text\nYou've hit your usage limit. Try again at 7:04 PM.\n```\n検証完了",
    "You've hit your usage limit. Here's how to fix the code, or try again later.",
    "The exact error is:\nYou've hit your usage limit. Try again later.",
    "The exact error is:\nYour workspace is out of credits. Add credits to continue.",
    "You've hit your usage limit. Try again at Xxx 99th, 2026 99:99 AM.",
    "You've hit your usage limit. Try again at Sep 1th, 2026 3:45 PM.",
  ])('preserves an ordinary final agent message quoting a usage limit: %j', async (text) => {
    runPlans = [{
      type: 'events',
      events: [
        { type: 'thread.started', thread_id: 'thread-1' },
        { type: 'item.completed', item: { id: 'msg-1', type: 'agent_message', text } },
        { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 2 } },
      ],
    }];
    const onStream = vi.fn();

    const result = await new CodexClient().call('coder', 'prompt', { cwd: '/tmp', onStream });

    expect(result).toMatchObject({ status: 'done', content: text });
    expect(result.errorKind).toBeUndefined();
    expect(startThreadCalls).toHaveLength(1);
    expect(onStream).toHaveBeenLastCalledWith({
      type: 'result', data: { success: true, result: text, sessionId: 'thread-1' },
    });
  });

  it('安全フィルタ拒否後の rate limit 応答に refusal retry 数を含める', async () => {
    vi.useFakeTimers();

    runPlans = [
      {
        type: 'events',
        events: [
          { type: 'thread.started', thread_id: 'thread-1' },
          { type: 'item.completed', item: { id: 'msg-refusal', type: 'agent_message', text: 'This request was flagged for possible cybersecurity risk.' } },
          { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 2 } },
        ],
      },
      {
        type: 'events',
        events: [
          { type: 'thread.started', thread_id: 'thread-2' },
          { type: 'turn.failed', error: { message: 'usage_limit_exceeded' } },
        ],
      },
    ];

    const client = new CodexClient();
    const resultPromise = client.call('coder', 'prompt', { cwd: '/tmp' });

    await vi.advanceTimersByTimeAsync(1000);
    const result = await resultPromise;

    expect(result.status).toBe('rate_limited');
    expect(result.retryCount).toBe(1);
  });

  it('imageAttachments がある場合は Codex SDK に local_image 入力として渡す', async () => {
    runPlans = [
      {
        type: 'events',
        events: [
          { type: 'thread.started', thread_id: 'thread-1' },
          { type: 'item.completed', item: { id: 'msg-1', type: 'agent_message', text: 'saw image' } },
          { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 2 } },
        ],
      },
    ];

    const client = new CodexClient();
    const imagePath = createTempImage('image-1.png');

    const result = await client.call('coder', 'この画像を見て [Image #1]', {
      cwd: '/tmp',
      imageAttachments: [{ placeholder: '[Image #1]', path: imagePath }],
    });

    expect(result.status).toBe('done');
    expect(runStreamedInputs[0]).toEqual([
      { type: 'text', text: 'この画像を見て [Image #1]' },
      { type: 'text', text: '[Image #1]' },
      { type: 'local_image', path: imagePath },
    ]);
  });

  it('imageAttachments の validation error は reject せず AgentResponse.error として返す', async () => {
    const client = new CodexClient();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-codex-missing-image-test-'));
    tempRoots.add(root);
    const missingPath = path.join(root, 'missing.png');
    const onStream = vi.fn();

    const result = await client.call('coder', 'この画像を見て [Image #1]', {
      cwd: '/tmp',
      imageAttachments: [{ placeholder: '[Image #1]', path: missingPath }],
      onStream,
    });

    expect(startThreadCalls).toHaveLength(0);
    expect(runStreamedInputs).toHaveLength(0);
    expect(result.status).toBe('error');
    expect(result.error).toContain(`Failed to read image attachment at ${missingPath}`);
    expect(result.failureCategory).toBe('provider_error');
    expect(onStream).toHaveBeenCalledWith({
      type: 'result',
      data: expect.objectContaining({
        success: false,
        error: expect.stringContaining(`Failed to read image attachment at ${missingPath}`),
        failureCategory: 'provider_error',
      }),
    });
  });

  it('turn.failed の at capacity を 1 秒後に retry して成功を返す', async () => {
    vi.useFakeTimers();

    runPlans = [
      {
        type: 'events',
        events: [
          { type: 'turn.failed', error: { message: 'Selected model is at capacity. Please try a different model.' } },
        ],
      },
      {
        type: 'events',
        events: [
          { type: 'thread.started', thread_id: 'thread-1' },
          { type: 'item.completed', item: { id: 'msg-1', type: 'agent_message', text: 'retry succeeded' } },
          { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 2 } },
        ],
      },
    ];

    const client = new CodexClient();
    const onActivity = vi.fn(() => attemptOrder.push('activity'));

    const resultPromise = client.call('coder', 'prompt', { cwd: '/tmp', onActivity });

    await vi.advanceTimersByTimeAsync(999);
    expect(resumeThreadCalls).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1);
    const result = await resultPromise;

    expect(startThreadCalls).toHaveLength(1);
    expect(resumeThreadCalls).toEqual([
      {
        threadId: 'thread-1',
        options: expect.objectContaining({ workingDirectory: '/tmp' }),
      },
    ]);
    expect(result.status).toBe('done');
    expect(result.content).toBe('retry succeeded');
    expect(result.retryCount).toBe(1);
    expect(onActivity).toHaveBeenCalledTimes(2);
    expect(onActivity).toHaveBeenNthCalledWith(1, { kind: 'attempt_started' });
    expect(onActivity).toHaveBeenNthCalledWith(2, { kind: 'attempt_started' });
    expect(attemptOrder).toEqual(['activity', 'provider', 'activity', 'provider']);
  });

  it('内部 retry ごとに新しい tool activity call ID を保つ', async () => {
    vi.useFakeTimers();
    runPlans = [
      { type: 'events', events: [
        { type: 'thread.started', thread_id: 'thread-1' },
        { type: 'item.started', item: { id: 'item_0', type: 'command_execution', command: 'first attempt' } },
        { type: 'turn.failed', error: { message: CODEX_RECONNECT_FAILURE_MESSAGE } },
      ] },
      { type: 'events', events: [
        { type: 'thread.started', thread_id: 'thread-1' },
        { type: 'item.started', item: { id: 'item_0', type: 'command_execution', command: 'second attempt' } },
        { type: 'item.completed', item: { id: 'item_0', type: 'command_execution', aggregated_output: 'done', exit_code: 0 } },
        { type: 'item.completed', item: { id: 'message', type: 'agent_message', text: 'retry succeeded' } },
        { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
      ] },
    ];
    const received = vi.fn();
    const onStream = withToolActivityCall(received)!;

    const pending = new CodexClient().call('coder', 'prompt', { cwd: '/tmp', onStream });
    await vi.runAllTimersAsync();
    expect(await pending).toMatchObject({ status: 'done', content: 'retry succeeded' });

    const events = received.mock.calls.map(([event]) => event as { type: string; toolActivity?: { callId: string } });
    const uses = events.filter((event) => event.type === 'tool_use');
    const results = events.filter((event) => event.type === 'tool_result');
    expect(uses).toHaveLength(2);
    expect(uses[0]!.toolActivity?.callId).toBeTruthy();
    expect(uses[0]!.toolActivity!.callId).not.toBe(uses[1]!.toolActivity!.callId);
    expect(results).toHaveLength(1);
    expect(results[0]!.toolActivity?.callId).toBe(uses[1]!.toolActivity!.callId);
  });

  it('config profile の内部マーカーを呼び出し単位の Codex 環境へ設定する', async () => {
    runPlans = [{
      type: 'events',
      events: [
        { type: 'thread.started', thread_id: 'thread-profile' },
        { type: 'item.completed', item: { id: 'msg-profile', type: 'agent_message', text: 'ok' } },
        { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
      ],
    }];

    const result = await new CodexClient().call('coder', 'prompt', {
      cwd: '/tmp',
      permissionControl: 'codex',
      configProfile: 'automation-review',
    } as never);

    expect(result.status).toBe('done');
    expect(codexConstructorCalls[0]?.env).toMatchObject({
      TAKT_CODEX_CONFIG_PROFILE: 'automation-review',
    });
  });

  it('config profile の内部マーカーを retry ごとに保持する', async () => {
    vi.useFakeTimers();
    runPlans = [
      {
        type: 'events',
        events: [{
          type: 'turn.failed',
          error: { message: 'Selected model is at capacity. Please try a different model.' },
        }],
      },
      {
        type: 'events',
        events: [
          { type: 'thread.started', thread_id: 'thread-profile-retry' },
          { type: 'item.completed', item: { id: 'msg-profile-retry', type: 'agent_message', text: 'ok' } },
          { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
        ],
      },
    ];

    const resultPromise = new CodexClient().call('coder', 'prompt', {
      cwd: '/tmp',
      permissionControl: 'codex',
      configProfile: 'automation-review',
    } as never);
    await vi.advanceTimersByTimeAsync(1000);
    const result = await resultPromise;

    expect(result.status).toBe('done');
    expect(codexConstructorCalls.map((call) => call?.env)).toEqual([
      expect.objectContaining({ TAKT_CODEX_CONFIG_PROFILE: 'automation-review' }),
      expect.objectContaining({ TAKT_CODEX_CONFIG_PROFILE: 'automation-review' }),
    ]);
  });

  it('並行 run の config profile を呼び出し履歴間で混在させない', async () => {
    runPlans = [
      {
        type: 'events',
        events: [
          { type: 'thread.started', thread_id: 'thread-review' },
          { type: 'item.completed', item: { id: 'msg-review', type: 'agent_message', text: 'review' } },
          { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
        ],
      },
      {
        type: 'events',
        events: [
          { type: 'thread.started', thread_id: 'thread-implement' },
          { type: 'item.completed', item: { id: 'msg-implement', type: 'agent_message', text: 'implement' } },
          { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
        ],
      },
    ];

    const [review, implement] = await Promise.all([
      new CodexClient().call('review', 'prompt', {
        cwd: '/tmp/review',
        permissionControl: 'codex',
        configProfile: 'review',
      } as never),
      new CodexClient().call('implement', 'prompt', {
        cwd: '/tmp/implement',
        permissionControl: 'codex',
        configProfile: 'implement',
      } as never),
    ]);

    expect(review.content).toBe('review');
    expect(implement.content).toBe('implement');
    expect(codexConstructorCalls
      .map((call) => call?.env as Record<string, string> | undefined)
      .map((env) => env?.TAKT_CODEX_CONFIG_PROFILE))
      .toEqual(['review', 'implement']);
  });

  it('プロファイル選択失敗を profile なしで再試行せず AgentResponse.error にする', async () => {
    runPlans = [{
      type: 'throw',
      error: new Error('Codex Exec exited with code 1: profile missing'),
    }];

    const result = await new CodexClient().call('coder', 'prompt', {
      cwd: '/tmp',
      permissionControl: 'codex',
      configProfile: 'missing-profile',
    } as never);

    expect(result.status).toBe('error');
    expect(result.error).toContain('Codex Exec exited with code 1');
    expect(runPlanIndex).toBe(1);
    expect(codexConstructorCalls).toHaveLength(1);
    expect((codexConstructorCalls[0]?.env as Record<string, string>)?.TAKT_CODEX_CONFIG_PROFILE)
      .toBe('missing-profile');
  });

  it('retry と session resume に同じ Codex Skill override を適用する', async () => {
    vi.useFakeTimers();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-codex-skill-retry-'));
    tempRoots.add(root);
    fs.mkdirSync(path.join(root, '.git'));
    const skillDir = path.join(root, '.agents', 'skills', 'repo-skill');
    fs.mkdirSync(skillDir, { recursive: true });
    const skillPath = path.join(skillDir, 'SKILL.md');
    fs.writeFileSync(skillPath, '# repo-skill\n', 'utf-8');

    runPlans = [
      {
        type: 'events',
        events: [
          { type: 'thread.started', thread_id: 'thread-1' },
          { type: 'turn.failed', error: { message: 'Selected model is at capacity.' } },
        ],
      },
      {
        type: 'events',
        events: [
          { type: 'item.completed', item: { id: 'msg-1', type: 'agent_message', text: 'done' } },
          { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
        ],
      },
    ];

    const client = new CodexClient();
    const resultPromise = client.call('coder', 'prompt', {
      cwd: root,
      childProcessEnv: { HOME: path.join(root, 'home') },
      skills: { repo: false, user: true },
    });

    await vi.advanceTimersByTimeAsync(1000);
    const result = await resultPromise;
    const expectedConfig = {
      skills: {
        config: [{ path: fs.realpathSync(skillPath), enabled: false }],
      },
      model_reasoning_summary: 'auto',
      shell_environment_policy: {
        set: { PATH: process.env.PATH },
      },
    };

    expect(result.status).toBe('done');
    expect(resumeThreadCalls).toHaveLength(1);
    expect(codexConstructorCalls).toHaveLength(2);
    expect(codexConstructorCalls.map((options) => options?.config)).toEqual([
      expectedConfig,
      expectedConfig,
    ]);
  });

  it('Codex の tool shell に CLI process と同じ PATH を渡す', async () => {
    const shellPath = '/opt/takt/bin:/usr/bin:/bin';
    vi.stubEnv('PATH', shellPath);
    runPlans = [
      {
        type: 'events',
        events: [
          { type: 'thread.started', thread_id: 'thread-1' },
          { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
        ],
      },
    ];

    const result = await new CodexClient().call('coder', 'prompt', { cwd: '/tmp' });

    expect(result.status).toBe('done');
    expect(codexConstructorCalls).toHaveLength(1);
    expect(codexConstructorCalls[0]).toMatchObject({
      env: { PATH: shellPath },
      config: {
        shell_environment_policy: {
          set: { PATH: shellPath },
        },
      },
    });
  });

  it('passes runtime header secrets to the Codex process while excluding their names from its tool shell', async () => {
    const shellPath = '/opt/takt/bin:/usr/bin:/bin';
    const secret = 'synthetic-access-fragment.signature-fragment';
    vi.stubEnv('PATH', shellPath);
    vi.stubEnv('MCP_HEADER_ACCESS', secret);
    vi.stubEnv('MCP_HEADER_KEY', 'synthetic-key-fragment');
    const section = McpSectionSchema.parse({
      servers: { datadog: {
        type: 'http', url: 'https://example.com/mcp',
        headers: { Authorization: 'Bearer ${env:MCP_HEADER_ACCESS}', 'X-Key': '${env:MCP_HEADER_KEY}' },
      } },
      defaults: { servers: ['datadog'] },
    });
    const servers = resolveMcpAssignment(section, {
      persona: 'coder', tags: [], stepQualifiedName: 'default/implement',
      isWorkflowCallNode: false, isInternalAgent: false,
    });
    const preparedMcp = await createCodexMcpAdapter().prepare(servers, { cwd: '/tmp' });
    runPlans = [{
      type: 'events', events: [
        { type: 'thread.started', thread_id: 'thread-1' },
        { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
      ],
    }];

    try {
      const result = await new CodexClient().call('coder', 'prompt', { cwd: '/tmp', preparedMcp });
      expect(result.status).toBe('done');
      expect(codexConstructorCalls[0]).toMatchObject({
        env: { PATH: shellPath, MCP_HEADER_ACCESS: secret, MCP_HEADER_KEY: 'synthetic-key-fragment' },
        config: {
          mcp_servers: { datadog: {
            bearer_token_env_var: 'MCP_HEADER_ACCESS', env_http_headers: { 'X-Key': 'MCP_HEADER_KEY' },
          } },
          shell_environment_policy: {
            set: { PATH: shellPath },
            filters: { MCP_HEADER_ACCESS: 'exclude', MCP_HEADER_KEY: 'exclude' },
          },
        },
      });
      const config = JSON.stringify(codexConstructorCalls[0]?.config);
      for (const fragment of ['synthetic-access-fragment', 'signature-fragment', 'synthetic-key-fragment']) {
        expect(config).not.toContain(fragment);
      }
    } finally {
      await preparedMcp.dispose();
    }
  });

  it('does not copy PATH into shell settings when PATH itself is a provider header secret', async () => {
    const shellPath = '/opt/takt/bin:/usr/bin:/bin';
    vi.stubEnv('PATH', shellPath);
    const server = interpolateMcpEnv({
      type: 'http', url: 'https://example.com/mcp', headers: { 'X-Path': '${env:PATH}' },
    });
    const preparedMcp = await createCodexMcpAdapter().prepare({
      enabled: true, servers: { datadog: server }, serverNames: ['datadog'], identity: 'datadog:http',
    }, { cwd: '/tmp' });
    runPlans = [{
      type: 'events', events: [
        { type: 'thread.started', thread_id: 'thread-1' },
        { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
      ],
    }];

    try {
      const result = await new CodexClient().call('coder', 'prompt', { cwd: '/tmp', preparedMcp });
      expect(result.status).toBe('done');
      expect(codexConstructorCalls[0]).toMatchObject({
        env: { PATH: shellPath },
        config: { shell_environment_policy: { filters: { PATH: 'exclude' } } },
      });
      const config = codexConstructorCalls[0]?.config as Record<string, unknown>;
      const policy = config.shell_environment_policy as { set?: Record<string, string> };
      expect(policy.set?.PATH).toBeUndefined();
      expect(JSON.stringify(config)).not.toContain('/opt/takt/bin');
    } finally {
      await preparedMcp.dispose();
    }
  });

  it('例外経路の at capacity を 1 秒、2 秒の指数バックオフで retry する', async () => {
    vi.useFakeTimers();

    runPlans = [
      { type: 'throw', error: new Error('Selected model is at capacity. Please try a different model.') },
      { type: 'throw', error: new Error('Selected model is at capacity. Please try a different model.') },
      {
        type: 'events',
        events: [
          { type: 'thread.started', thread_id: 'thread-1' },
          { type: 'item.completed', item: { id: 'msg-1', type: 'agent_message', text: 'third attempt succeeded' } },
          { type: 'turn.completed', usage: { input_tokens: 2, output_tokens: 3 } },
        ],
      },
    ];

    const client = new CodexClient();

    const resultPromise = client.call('coder', 'prompt', { cwd: '/tmp' });

    await vi.advanceTimersByTimeAsync(999);
    expect(resumeThreadCalls).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1);
    expect(resumeThreadCalls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1999);
    expect(resumeThreadCalls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    const result = await resultPromise;

    expect(resumeThreadCalls).toHaveLength(2);
    expect(result.status).toBe('done');
    expect(result.content).toBe('third attempt succeeded');
    expect(result.retryCount).toBe(2);
  });

  it('at capacity が続く場合は 初回実行後に 8 回 retry して最後の失敗を返す', async () => {
    vi.useFakeTimers();

    runPlans = Array.from({ length: 9 }, () => ({
      type: 'events' as const,
      events: [
        { type: 'turn.failed', error: { message: 'Selected model is at capacity. Please try a different model.' } },
      ],
    }));

    const client = new CodexClient();
    const resultPromise = client.call('coder', 'prompt', { cwd: '/tmp' });
    await vi.runAllTimersAsync();
    const result = await resultPromise;

    expect(startThreadCalls).toHaveLength(1);
    expect(resumeThreadCalls).toHaveLength(8);
    expect(result.status).toBe('error');
    expect(result.content).toBe('Selected model is at capacity. Please try a different model.');
    expect(result.retryCount).toBe(8);
  });

  it('at capacity が続く場合は 30 秒 cap で最後の retry を行う', async () => {
    vi.useFakeTimers();

    runPlans = Array.from({ length: 9 }, () => ({
      type: 'events' as const,
      events: [
        { type: 'turn.failed', error: { message: 'Selected model is at capacity. Please try a different model.' } },
      ],
    }));

    const client = new CodexClient();
    const resultPromise = client.call('coder', 'prompt', { cwd: '/tmp' });

    let elapsedMs = 0;

    for (let index = 0; index < CODEX_CAPPED_RETRY_DELAYS_MS.length; index += 1) {
      const delayMs = CODEX_CAPPED_RETRY_DELAYS_MS[index]!;
      await vi.advanceTimersByTimeAsync(delayMs - 1);
      expect(resumeThreadCalls).toHaveLength(index);

      await vi.advanceTimersByTimeAsync(1);
      elapsedMs += delayMs;
      expect(resumeThreadCalls).toHaveLength(index + 1);
      expect(elapsedMs).toBe(CODEX_CAPPED_RETRY_DELAYS_MS.slice(0, index + 1).reduce((sum, value) => sum + value, 0));
    }

    const result = await resultPromise;

    expect(startThreadCalls).toHaveLength(1);
    expect(resumeThreadCalls).toHaveLength(8);
    expect(elapsedMs).toBe(121000);
    expect(result.status).toBe('error');
    expect(result.content).toBe('Selected model is at capacity. Please try a different model.');
    expect(result.retryCount).toBe(8);
  });

  it.each(CODEX_RECONNECT_RETRYABLE_MESSAGES)(
    'turn.failed の %s provider_error を 1 秒後に retry して成功を返す',
    async (reconnectMessage) => {
      vi.useFakeTimers();

      runPlans = [
        {
          type: 'events',
          events: [
            { type: 'thread.started', thread_id: 'thread-1' },
            { type: 'turn.failed', error: { message: reconnectMessage } },
          ],
        },
        {
          type: 'events',
          events: [
            { type: 'thread.started', thread_id: 'thread-1' },
            { type: 'item.completed', item: { id: 'msg-reconnect', type: 'agent_message', text: 'reconnect retry succeeded' } },
            { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 2 } },
          ],
        },
      ];

      const client = new CodexClient();

      const resultPromise = client.call('coder', 'prompt', { cwd: '/tmp' });

      await vi.advanceTimersByTimeAsync(999);
      expect(resumeThreadCalls).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(1);
      const result = await resultPromise;

      expect(startThreadCalls).toHaveLength(1);
      expect(resumeThreadCalls).toEqual([
        {
          threadId: 'thread-1',
          options: expect.objectContaining({ workingDirectory: '/tmp' }),
        },
      ]);
      expect(result.status).toBe('done');
      expect(result.content).toBe('reconnect retry succeeded');
    },
  );

  it('stream error event の Reconnecting provider_error は retry せず同一 stream を継続して成功を返す', async () => {
    runPlans = [
      {
        type: 'events',
        events: [
          { type: 'thread.started', thread_id: 'thread-1' },
          { type: 'error', message: CODEX_RECONNECT_FAILURE_MESSAGE },
          { type: 'item.completed', item: { id: 'msg-reconnect-event-error', type: 'agent_message', text: 'stream error continued' } },
          { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 2 } },
        ],
      },
    ];

    const client = new CodexClient();

    const result = await client.call('coder', 'prompt', { cwd: '/tmp' });

    expect(startThreadCalls).toHaveLength(1);
    expect(resumeThreadCalls).toHaveLength(0);
    expect(result.status).toBe('done');
    expect(result.content).toBe('stream error continued');
  });

  it('stream error event 後に有効な出力があれば turn.completed なしの自然終了でも成功を返す', async () => {
    runPlans = [
      {
        type: 'events',
        events: [
          { type: 'thread.started', thread_id: 'thread-1' },
          { type: 'error', message: CODEX_RECONNECT_FAILURE_MESSAGE },
          { type: 'item.completed', item: { id: 'msg-reconnect-event-output', type: 'agent_message', text: 'stream output without turn completed' } },
        ],
      },
    ];

    const client = new CodexClient();

    const result = await client.call('coder', 'prompt', { cwd: '/tmp' });

    expect(startThreadCalls).toHaveLength(1);
    expect(resumeThreadCalls).toHaveLength(0);
    expect(result.status).toBe('done');
    expect(result.content).toBe('stream output without turn completed');
  });

  it('stream error event だけで自然終了した場合は retry せず最後の error を provider_error として返す', async () => {
    runPlans = [
      {
        type: 'events',
        events: [
          { type: 'thread.started', thread_id: 'thread-1' },
          { type: 'error', message: CODEX_RECONNECT_FAILURE_MESSAGE },
        ],
      },
    ];

    const client = new CodexClient();
    const onStream = vi.fn();
    const result = await client.call('coder', 'prompt', { cwd: '/tmp', onStream });

    expect(startThreadCalls).toHaveLength(1);
    expect(resumeThreadCalls).toHaveLength(0);
    expect(result.status).toBe('error');
    expect(result.failureCategory).toBe('provider_error');
    expect(result.content).toContain(CODEX_RECONNECT_FAILURE_MESSAGE);
    expect(onStream).toHaveBeenCalledWith({
      type: 'result',
      data: expect.objectContaining({
        success: false,
        error: expect.stringContaining(CODEX_RECONNECT_FAILURE_MESSAGE),
        failureCategory: 'provider_error',
      }),
    });
  });

  it('安全フィルタ拒否の応答は新セッションで retry して成功を返す', async () => {
    vi.useFakeTimers();

    runPlans = [
      {
        type: 'events',
        events: [
          { type: 'thread.started', thread_id: 'thread-1' },
          { type: 'item.completed', item: { id: 'msg-1', type: 'agent_message', text: 'This request was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request. To get authorized for security work, join the Trusted Access for Cyber program: https://chatgpt.com/cyber' } },
          { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 2 } },
        ],
      },
      {
        type: 'events',
        events: [
          { type: 'thread.started', thread_id: 'thread-2' },
          { type: 'item.completed', item: { id: 'msg-2', type: 'agent_message', text: 'review completed' } },
          { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 2 } },
        ],
      },
    ];

    const client = new CodexClient();
    const resultPromise = client.call('security-reviewer', 'prompt', {
      cwd: '/tmp',
      permissionControl: 'codex',
      configProfile: 'automation-review',
    });

    await vi.advanceTimersByTimeAsync(1000);
    const result = await resultPromise;

    // 呼び出し元がセッションを渡していないため、拒否文脈を持ち越さない新セッションで再試行する
    expect(startThreadCalls).toHaveLength(2);
    expect(resumeThreadCalls).toHaveLength(0);
    expect(result.status).toBe('done');
    expect(result.content).toBe('review completed');
    expect(result.retryCount).toBe(1);
    expect(codexConstructorCalls.map((call) => call?.env)).toEqual([
      expect.objectContaining({ TAKT_CODEX_CONFIG_PROFILE: 'automation-review' }),
      expect.objectContaining({ TAKT_CODEX_CONFIG_PROFILE: 'automation-review' }),
    ]);
  });

  it('渡された既存セッションは安全フィルタ拒否の retry でも破棄しない', async () => {
    vi.useFakeTimers();

    const refusal = 'Request was flagged for possible cybersecurity risk.';
    runPlans = [
      {
        type: 'events',
        events: [
          { type: 'item.completed', item: { id: 'msg-1', type: 'agent_message', text: refusal } },
          { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 2 } },
        ],
      },
      {
        type: 'events',
        events: [
          { type: 'item.completed', item: { id: 'msg-2', type: 'agent_message', text: 'phase output' } },
          { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 2 } },
        ],
      },
    ];

    const client = new CodexClient();
    const resultPromise = client.call('security-reviewer', 'prompt', { cwd: '/tmp', sessionId: 'session-1' });

    await vi.advanceTimersByTimeAsync(1000);
    const result = await resultPromise;

    expect(startThreadCalls).toHaveLength(0);
    expect(resumeThreadCalls).toHaveLength(2);
    expect(resumeThreadCalls.every((call) => call.threadId === 'session-1')).toBe(true);
    expect(result.status).toBe('done');
    expect(result.content).toBe('phase output');
  });

  it('安全フィルタ拒否が続く場合は retry 上限後に provider_error を返す', async () => {
    vi.useFakeTimers();

    const refusal = 'This request was flagged for possible cybersecurity risk. To get authorized, join the Trusted Access for Cyber program.';
    const refusalPlan = (threadId: string): RunPlan => ({
      type: 'events',
      events: [
        { type: 'thread.started', thread_id: threadId },
        { type: 'item.completed', item: { id: `msg-${threadId}`, type: 'agent_message', text: refusal } },
        { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 2 } },
      ],
    });
    runPlans = [refusalPlan('t-1'), refusalPlan('t-2'), refusalPlan('t-3')];

    const client = new CodexClient();
    const resultPromise = client.call('security-reviewer', 'prompt', { cwd: '/tmp' });

    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(2000);
    const result = await resultPromise;

    expect(startThreadCalls).toHaveLength(3);
    expect(result.status).toBe('error');
    expect(result.failureCategory).toBe('provider_error');
    expect(result.error).toContain('safety filter refused');
    expect(result.retryCount).toBe(2);
  });

  it('拒否文を引用した短い structured output は拒否として扱わない', async () => {
    const judgment = '{"step": 1, "reason": "前回の実行は flagged for possible cybersecurity risk という拒否で失敗したため再レビューが必要"}';
    runPlans = [
      {
        type: 'events',
        events: [
          { type: 'thread.started', thread_id: 'thread-1' },
          { type: 'item.completed', item: { id: 'msg-1', type: 'agent_message', text: judgment } },
          { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 2 } },
        ],
      },
    ];

    const client = new CodexClient();
    const result = await client.call('judge', 'prompt', {
      cwd: '/tmp',
      outputSchema: { type: 'object', properties: { step: { type: 'number' } } },
    });

    expect(startThreadCalls).toHaveLength(1);
    expect(result.status).toBe('done');
    expect(result.structuredOutput).toEqual(expect.objectContaining({ step: 1 }));
  });

  it('進捗メモの後に続く、拒否文を引用した structured output も拒否として扱わない', async () => {
    const judgment = '{"step": 1, "reason": "前回の実行は flagged for possible cybersecurity risk という拒否で失敗したため再レビューが必要"}';
    runPlans = [
      {
        type: 'events',
        events: [
          { type: 'thread.started', thread_id: 'thread-1' },
          { type: 'item.completed', item: { id: 'note', type: 'agent_message', text: 'Checked the previous run log. Remaining: judgment.' } },
          { type: 'item.completed', item: { id: 'answer', type: 'agent_message', text: judgment } },
          { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 2 } },
        ],
      },
    ];

    const result = await new CodexClient().call('judge', 'prompt', {
      cwd: '/tmp',
      outputSchema: { type: 'object', properties: { step: { type: 'number' } } },
    });

    expect(startThreadCalls).toHaveLength(1);
    expect(result).toMatchObject({ status: 'done', content: judgment, structuredOutput: { step: 1 } });
  });

  it('ツール呼び出しで終わるターンは、その前の進捗メモを回答にせず空の成功結果と session ID を返す', async () => {
    runPlans = [
      {
        type: 'events',
        events: [
          { type: 'thread.started', thread_id: 'thread-1' },
          { type: 'item.completed', item: { id: 'note', type: 'agent_message', text: 'Checked input.ts. Remaining: tests.' } },
          { type: 'item.started', item: { id: 'cmd', type: 'command_execution', command: 'npm test', status: 'in_progress' } },
          { type: 'item.completed', item: { id: 'cmd', type: 'command_execution', command: 'npm test', aggregated_output: 'ok', exit_code: 0, status: 'completed' } },
          { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 2 } },
        ],
      },
    ];
    const onStream = vi.fn();

    const result = await new CodexClient().call('coder', 'prompt', { cwd: '/tmp', onStream });

    expect(startThreadCalls).toHaveLength(1);
    expect(result).toMatchObject({ status: 'done', content: '', sessionId: 'thread-1' });
    expect(onStream).toHaveBeenCalledWith({ type: 'text', data: { text: 'Checked input.ts. Remaining: tests.' } });
    expect(onStream).toHaveBeenCalledWith({
      type: 'result',
      data: expect.objectContaining({ result: '', success: true, sessionId: 'thread-1' }),
    });
  });

  it('拒否文で始まり末尾にJSONが続く応答は structured output があっても拒否として扱う', async () => {
    vi.useFakeTimers();

    const refusalWithJson = 'This request was flagged for possible cybersecurity risk. {"error":"refused"}';
    runPlans = [
      {
        type: 'events',
        events: [
          { type: 'thread.started', thread_id: 'thread-1' },
          { type: 'item.completed', item: { id: 'msg-1', type: 'agent_message', text: refusalWithJson } },
          { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 2 } },
        ],
      },
      {
        type: 'events',
        events: [
          { type: 'thread.started', thread_id: 'thread-2' },
          { type: 'item.completed', item: { id: 'msg-2', type: 'agent_message', text: '{"step": 2, "reason": "verified"}' } },
          { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 2 } },
        ],
      },
    ];

    const client = new CodexClient();
    const resultPromise = client.call('judge', 'prompt', {
      cwd: '/tmp',
      outputSchema: { type: 'object', properties: { step: { type: 'number' } } },
    });

    await vi.advanceTimersByTimeAsync(1000);
    const result = await resultPromise;

    expect(startThreadCalls).toHaveLength(2);
    expect(result.status).toBe('done');
    expect(result.structuredOutput).toEqual(expect.objectContaining({ step: 2 }));
  });

  it('拒否文を引用しただけの長い正常応答は拒否として扱わない', async () => {
    const quoted = `レビュー結果: 前回の実行は "flagged for possible cybersecurity risk" という拒否で失敗していました。${'この点を踏まえた分析と該当箇所の検証結果を以下に記載します。'.repeat(25)}`;
    runPlans = [
      {
        type: 'events',
        events: [
          { type: 'thread.started', thread_id: 'thread-1' },
          { type: 'item.completed', item: { id: 'msg-1', type: 'agent_message', text: quoted } },
          { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 2 } },
        ],
      },
    ];

    const client = new CodexClient();
    const result = await client.call('coder', 'prompt', { cwd: '/tmp' });

    expect(startThreadCalls).toHaveLength(1);
    expect(result.status).toBe('done');
    expect(result.content).toBe(quoted);
  });

  it('command 実行中に stream error event だけで自然終了した場合は retry せず reconnect 診断を返す', async () => {
    runPlans = [
      {
        type: 'events',
        events: [
          { type: 'thread.started', thread_id: 'thread-1' },
          {
            type: 'item.started',
            item: {
              id: 'cmd-stream-error',
              type: 'command_execution',
              command: 'npm run test:e2e:mock',
            },
          },
          { type: 'error', message: CODEX_RECONNECT_FAILURE_MESSAGE },
        ],
      },
    ];

    const client = new CodexClient();
    const onStream = vi.fn();
    const result = await client.call('coder', 'prompt', { cwd: '/tmp', onStream });

    expect(startThreadCalls).toHaveLength(1);
    expect(resumeThreadCalls).toHaveLength(0);
    expect(result.status).toBe('error');
    expect(result.failureCategory).toBe('provider_error');
    expect(result.content).toContain('provider reconnect failure');
    expect(result.content).toContain(CODEX_RECONNECT_FAILURE_MESSAGE);
    expect(result.content).toContain('Active tool: Bash');
    expect(result.content).toContain('Bash command: npm run test:e2e:mock');
    expect(result.content).toContain('Command result: unknown');
    const resultEvent = onStream.mock.calls.find(([event]) => event.type === 'result')?.[0];
    expect(resultEvent).toEqual({
      type: 'result',
      data: expect.objectContaining({
        success: false,
        error: expect.any(String),
        failureCategory: 'provider_error',
      }),
    });
    expect(resultEvent?.data.error).toContain('provider reconnect failure');
    expect(resultEvent?.data.error).toContain('Active tool: Bash');
    expect(resultEvent?.data.error).toContain('Bash command: npm run test:e2e:mock');
    expect(resultEvent?.data.error).toContain('Command result: unknown');
  });

  it.each(CODEX_RECONNECT_RETRYABLE_MESSAGES)(
    '例外経路の %s provider_error を 1 秒後に retry して成功を返す',
    async (reconnectMessage) => {
      vi.useFakeTimers();

      runPlans = [
        { type: 'throw', error: new Error(reconnectMessage) },
        {
          type: 'events',
          events: [
            { type: 'thread.started', thread_id: 'thread-1' },
            { type: 'item.completed', item: { id: 'msg-reconnect-exception', type: 'agent_message', text: 'exception retry succeeded' } },
            { type: 'turn.completed', usage: { input_tokens: 2, output_tokens: 3 } },
          ],
        },
      ];

      const client = new CodexClient();

      const resultPromise = client.call('coder', 'prompt', { cwd: '/tmp' });

      await vi.advanceTimersByTimeAsync(999);
      expect(resumeThreadCalls).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(1);
      const result = await resultPromise;

      expect(startThreadCalls).toHaveLength(1);
      expect(resumeThreadCalls).toEqual([
        {
          threadId: 'thread-1',
          options: expect.objectContaining({ workingDirectory: '/tmp' }),
        },
      ]);
      expect(result.status).toBe('done');
      expect(result.content).toBe('exception retry succeeded');
    },
  );

  it('Reconnecting 系 provider_error の retry を使い切った場合は実行中 command の結果不明を診断する', async () => {
    vi.useFakeTimers();

    runPlans = Array.from({ length: 9 }, () => ({
      type: 'events' as const,
      events: [
        ...createReconnectCommandFailureEvents(
          CODEX_RECONNECT_FAILURE_MESSAGE,
          'npm run test:e2e:mock',
        ),
      ],
    }));

    const client = new CodexClient();
    const onStream = vi.fn();
    const resultPromise = client.call('coder', 'prompt', { cwd: '/tmp', onStream });
    await vi.runAllTimersAsync();
    const result = await resultPromise;

    expect(startThreadCalls).toHaveLength(1);
    expect(resumeThreadCalls).toHaveLength(8);
    expect(result.status).toBe('error');
    expect(result.failureCategory).toBe('provider_error');
    expect(result.content).toContain('provider reconnect failure');
    expect(result.content).toContain(CODEX_RECONNECT_FAILURE_MESSAGE);
    expect(result.content).toContain('Active tool: Bash');
    expect(result.content).toContain('Bash command: npm run test:e2e:mock');
    expect(result.content).toContain('Command result: unknown');
    expect(onStream).toHaveBeenCalledWith({
      type: 'result',
      data: expect.objectContaining({
        success: false,
        error: expect.stringContaining('provider reconnect failure'),
        failureCategory: 'provider_error',
      }),
    });
  });

  it('例外経路の Reconnecting 系 provider_error の retry を使い切った場合も実行中 command の結果不明を診断する', async () => {
    vi.useFakeTimers();

    runPlans = Array.from({ length: 9 }, () => ({
      type: 'stream' as const,
      createEvents: async function* () {
        yield { type: 'thread.started', thread_id: 'thread-1' };
        yield {
          type: 'item.started',
          item: {
            id: 'cmd-exception',
            type: 'command_execution',
            command: 'npm run test:e2e:mock',
          },
        };
        throw new Error(CODEX_RECONNECT_FAILURE_MESSAGE);
      },
    }));

    const client = new CodexClient();
    const resultPromise = client.call('coder', 'prompt', { cwd: '/tmp' });
    await vi.runAllTimersAsync();
    const result = await resultPromise;

    expect(startThreadCalls).toHaveLength(1);
    expect(resumeThreadCalls).toHaveLength(8);
    expect(result.status).toBe('error');
    expect(result.failureCategory).toBe('provider_error');
    expect(result.content).toContain('provider reconnect failure');
    expect(result.content).toContain(CODEX_RECONNECT_FAILURE_MESSAGE);
    expect(result.content).toContain('Active tool: Bash');
    expect(result.content).toContain('Bash command: npm run test:e2e:mock');
    expect(result.content).toContain('Command result: unknown');
  });

  it('Reconnecting 系 provider_error の command 診断は機密値をマスクする', async () => {
    vi.useFakeTimers();

    const secretCommand = [
      'curl -H "Authorization: Bearer sk-abcdefghijklmnopqrstuvwxyz"',
      'curl -H "Authorization: Basic dXNlcjpwYXNz"',
      'curl -H "Authorization:    Bearer leading-space-token"',
      'curl -H "Cookie: sessionid=plain-session-id; theme=dark"',
      'curl -H "Set-Cookie: sessionid=set-cookie-secret; Path=/"',
      'curl -u user:plain-password',
      'curl -uuser:compact-password',
      'curl --user other:other-password',
      'curl --user=third:third-password',
      'curl --proxy-user proxy:proxy-password',
      'curl --proxy-user=proxy-eq:proxy-eq-password',
      'curl https://url-user:url-password@example.test/path',
      'https://example.test?api_key=query-secret',
      '--token ghp_abcdefghijklmnopqrstuvwxyz1234567890',
      'OPENAI_API_KEY=sk-proj-secret_1234567890',
      "PASSWORD='correct horse battery staple'",
      "AWS_SECRET_ACCESS_KEY='aws secret phrase with spaces'",
      'SERVICE_PRIVATE_KEY="private key phrase with spaces"',
      '--aws-access-key-id access-key-secret',
      'PASSWORD="abc\\" double assignment leaked tail"',
      "SECRET='abc\\' single assignment leaked tail'",
      '--token "abc\\" double option leaked tail"',
      "--private-key 'abc\\' single option leaked tail'",
    ].join(' ');

    runPlans = Array.from({ length: 9 }, () => ({
      type: 'events' as const,
      events: [
        { type: 'thread.started', thread_id: 'thread-1' },
        {
          type: 'item.started',
          item: {
            id: 'cmd-secret',
            type: 'command_execution',
            command: secretCommand,
          },
        },
        { type: 'turn.failed', error: { message: CODEX_RECONNECT_FAILURE_MESSAGE } },
      ],
    }));

    const client = new CodexClient();
    const resultPromise = client.call('coder', 'prompt', { cwd: '/tmp' });
    await vi.runAllTimersAsync();
    const result = await resultPromise;

    expect(result.status).toBe('error');
    expect(result.content).toContain('Bash command:');
    expect(result.content).toContain('Authorization: Bearer [REDACTED]');
    expect(result.content).toContain('Authorization: Basic [REDACTED]');
    expect(result.content).toContain('Authorization:    Bearer [REDACTED]');
    expect(result.content).toContain('Cookie: [REDACTED]');
    expect(result.content).toContain('Set-Cookie: [REDACTED]');
    expect(result.content).toContain('-u [REDACTED]');
    expect(result.content).toContain('-u[REDACTED]');
    expect(result.content).toContain('--user [REDACTED]');
    expect(result.content).toContain('--user=[REDACTED]');
    expect(result.content).toContain('--proxy-user [REDACTED]');
    expect(result.content).toContain('--proxy-user=[REDACTED]');
    expect(result.content).toContain('https://[REDACTED]@example.test/path');
    expect(result.content).toContain('api_key=[REDACTED]');
    expect(result.content).toContain('--token [REDACTED]');
    expect(result.content).toContain('OPENAI_API_KEY=[REDACTED]');
    expect(result.content).toContain("PASSWORD='[REDACTED]'");
    expect(result.content).toContain("AWS_SECRET_ACCESS_KEY='[REDACTED]'");
    expect(result.content).toContain('SERVICE_PRIVATE_KEY="[REDACTED]"');
    expect(result.content).toContain('--aws-access-key-id [REDACTED]');
    expect(result.content).toContain('PASSWORD="[REDACTED]"');
    expect(result.content).toContain("SECRET='[REDACTED]'");
    expect(result.content).toContain('--private-key [REDACTED]');
    expect(result.content).not.toContain('sk-abcdefghijklmnopqrstuvwxyz');
    expect(result.content).not.toContain('dXNlcjpwYXNz');
    expect(result.content).not.toContain('leading-space-token');
    expect(result.content).not.toContain('plain-session-id');
    expect(result.content).not.toContain('set-cookie-secret');
    expect(result.content).not.toContain('plain-password');
    expect(result.content).not.toContain('compact-password');
    expect(result.content).not.toContain('other-password');
    expect(result.content).not.toContain('third-password');
    expect(result.content).not.toContain('proxy-password');
    expect(result.content).not.toContain('proxy-eq-password');
    expect(result.content).not.toContain('url-password');
    expect(result.content).not.toContain('query-secret');
    expect(result.content).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz1234567890');
    expect(result.content).not.toContain('sk-proj-secret_1234567890');
    expect(result.content).not.toContain('correct horse battery staple');
    expect(result.content).not.toContain('aws secret phrase with spaces');
    expect(result.content).not.toContain('private key phrase with spaces');
    expect(result.content).not.toContain('access-key-secret');
    expect(result.content).not.toContain('double assignment leaked tail');
    expect(result.content).not.toContain('single assignment leaked tail');
    expect(result.content).not.toContain('double option leaked tail');
    expect(result.content).not.toContain('single option leaked tail');
    expect(result.error).not.toContain('correct horse battery staple');
    expect(result.error).not.toContain('dXNlcjpwYXNz');
    expect(result.error).not.toContain('leading-space-token');
    expect(result.error).not.toContain('plain-session-id');
    expect(result.error).not.toContain('set-cookie-secret');
    expect(result.error).not.toContain('plain-password');
    expect(result.error).not.toContain('compact-password');
    expect(result.error).not.toContain('other-password');
    expect(result.error).not.toContain('third-password');
    expect(result.error).not.toContain('proxy-password');
    expect(result.error).not.toContain('proxy-eq-password');
    expect(result.error).not.toContain('url-password');
    expect(result.error).not.toContain('aws secret phrase with spaces');
    expect(result.error).not.toContain('private key phrase with spaces');
    expect(result.error).not.toContain('access-key-secret');
    expect(result.error).not.toContain('double assignment leaked tail');
    expect(result.error).not.toContain('single assignment leaked tail');
    expect(result.error).not.toContain('double option leaked tail');
    expect(result.error).not.toContain('single option leaked tail');
  });

  it('ストリームの idle timeout を 1 回 retry して成功を返す', async () => {
    vi.useFakeTimers();

    runPlans = [
      createIdleTimeoutPlan(),
      {
        type: 'events',
        events: [
          { type: 'thread.started', thread_id: 'thread-1' },
          { type: 'item.completed', item: { id: 'msg-timeout', type: 'agent_message', text: 'timeout retry succeeded' } },
          { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
        ],
      },
    ];

    const client = new CodexClient();
    const resultPromise = client.call('coder', 'prompt', {
      cwd: '/tmp',
      permissionControl: 'codex',
      configProfile: 'automation-review',
    });

    await vi.advanceTimersByTimeAsync(CODEX_STREAM_IDLE_TIMEOUT_MS - 1);
    expect(resumeThreadCalls).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1);
    expect(resumeThreadCalls).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(999);
    expect(resumeThreadCalls).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1);
    const result = await resultPromise;

    expect(startThreadCalls).toHaveLength(1);
    expect(resumeThreadCalls).toEqual([
      {
        threadId: 'thread-1',
        options: expect.objectContaining({ workingDirectory: '/tmp' }),
      },
    ]);
    expect(result.status).toBe('done');
    expect(result.content).toBe('timeout retry succeeded');
    expect(result.retryCount).toBe(1);
    expect(codexConstructorCalls.map((call) => call?.env)).toEqual([
      expect.objectContaining({ TAKT_CODEX_CONFIG_PROFILE: 'automation-review' }),
      expect.objectContaining({ TAKT_CODEX_CONFIG_PROFILE: 'automation-review' }),
    ]);
  });

  it('ストリームの idle timeout は最大 2 回まで retry して停止する', async () => {
    vi.useFakeTimers();

    runPlans = Array.from({ length: 3 }, () => createIdleTimeoutPlan());

    const client = new CodexClient();
    const onStream = vi.fn();
    const resultPromise = client.call('coder', 'prompt', { cwd: '/tmp', onStream });

    await vi.advanceTimersByTimeAsync(CODEX_STREAM_IDLE_TIMEOUT_MS + 1000);
    expect(resumeThreadCalls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(CODEX_STREAM_IDLE_TIMEOUT_MS + 2000);
    expect(resumeThreadCalls).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(CODEX_STREAM_IDLE_TIMEOUT_MS);
    const result = await resultPromise;

    expect(startThreadCalls).toHaveLength(1);
    expect(resumeThreadCalls).toHaveLength(2);
    expect(result.status).toBe('error');
    expect(result.failureCategory).toBe('stream_idle_timeout');
    expect(result.content).toBe('Codex stream timed out after 10 minutes of inactivity');
    expect(result.retryCount).toBe(2);
    expect(onStream).toHaveBeenCalledWith({
      type: 'result',
      data: expect.objectContaining({
        success: false,
        error: 'Codex stream timed out after 10 minutes of inactivity',
        failureCategory: 'stream_idle_timeout',
      }),
    });
  });

  it('non-retriable provider error は provider_error 分類を返す', async () => {
    runPlans = [
      {
        type: 'events',
        events: [
          { type: 'thread.started', thread_id: 'thread-1' },
          { type: 'turn.failed', error: { message: 'Upstream model returned 500' } },
        ],
      },
    ];

    const client = new CodexClient();
    const onStream = vi.fn();
    const result = await client.call('coder', 'prompt', { cwd: '/tmp', onStream });

    expect(startThreadCalls).toHaveLength(1);
    expect(resumeThreadCalls).toHaveLength(0);
    expect(result.status).toBe('error');
    expect(result.failureCategory).toBe('provider_error');
    expect(result.content).toBe('Upstream model returned 500');
    expect(onStream).toHaveBeenCalledWith({
      type: 'result',
      data: expect.objectContaining({
        success: false,
        error: 'Upstream model returned 500',
        failureCategory: 'provider_error',
      }),
    });
  });

  it('通常 retry を 8 回使い切った後でも idle timeout を retry して成功を返す', async () => {
    vi.useFakeTimers();

    runPlans = [
      ...Array.from({ length: 8 }, () => ({
        type: 'events' as const,
        events: [
          { type: 'turn.failed', error: { message: 'Selected model is at capacity. Please try a different model.' } },
        ],
      })),
      createIdleTimeoutPlan(),
      {
        type: 'events',
        events: [
          { type: 'thread.started', thread_id: 'thread-1' },
          { type: 'item.completed', item: { id: 'msg-timeout-after-capacity', type: 'agent_message', text: 'mixed retry succeeded' } },
          { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
        ],
      },
    ];

    const client = new CodexClient();
    const resultPromise = client.call('coder', 'prompt', { cwd: '/tmp' });

    for (let index = 0; index < CODEX_CAPPED_RETRY_DELAYS_MS.length; index += 1) {
      await vi.advanceTimersByTimeAsync(CODEX_CAPPED_RETRY_DELAYS_MS[index]!);
      expect(resumeThreadCalls).toHaveLength(index + 1);
    }

    await vi.advanceTimersByTimeAsync(CODEX_STREAM_IDLE_TIMEOUT_MS - 1);
    expect(resumeThreadCalls).toHaveLength(8);

    await vi.advanceTimersByTimeAsync(1);
    expect(resumeThreadCalls).toHaveLength(8);

    await vi.advanceTimersByTimeAsync(CODEX_RETRY_MAX_DELAY_MS - 1);
    expect(resumeThreadCalls).toHaveLength(8);

    await vi.advanceTimersByTimeAsync(1);
    const result = await resultPromise;

    expect(startThreadCalls).toHaveLength(1);
    expect(resumeThreadCalls).toHaveLength(9);
    expect(result.status).toBe('done');
    expect(result.content).toBe('mixed retry succeeded');
    expect(result.retryCount).toBe(9);
  });

  it('external abort は retry せずに停止する', async () => {
    let notifyStreamReady!: () => void;
    const streamReady = new Promise<void>((resolve) => {
      notifyStreamReady = resolve;
    });

    runPlans = [
      createIdleTimeoutPlan(() => {
        notifyStreamReady();
      }),
    ];

    const controller = new AbortController();
    const client = new CodexClient();
    const onStream = vi.fn();
    const resultPromise = client.call('coder', 'prompt', {
      cwd: '/tmp',
      abortSignal: controller.signal,
      onStream,
    });

    await streamReady;
    controller.abort(new Error('Workflow interrupted by user (SIGINT)'));
    const result = await resultPromise;

    expect(startThreadCalls).toHaveLength(1);
    expect(resumeThreadCalls).toHaveLength(0);
    expect(result.status).toBe('error');
    expect(result.failureCategory).toBe('external_abort');
    expect(result.content).toContain('external abort');
    expect(result.content).toContain('Workflow interrupted by user (SIGINT)');
    expect(onStream).toHaveBeenCalledWith({
      type: 'result',
      data: expect.objectContaining({
        success: false,
        error: expect.stringContaining('external abort'),
        failureCategory: 'external_abort',
      }),
    });
  });

  it('part timeout abort は retry せずに timeout分類を返す', async () => {
    let notifyStreamReady!: () => void;
    const streamReady = new Promise<void>((resolve) => {
      notifyStreamReady = resolve;
    });

    runPlans = [
      createIdleTimeoutPlan(() => {
        notifyStreamReady();
      }),
    ];

    const controller = new AbortController();
    const client = new CodexClient();
    const onStream = vi.fn();
    const resultPromise = client.call('coder', 'prompt', {
      cwd: '/tmp',
      abortSignal: controller.signal,
      onStream,
    });

    await streamReady;
    controller.abort(new Error('Part timeout after 1000ms'));
    const result = await resultPromise;

    expect(startThreadCalls).toHaveLength(1);
    expect(resumeThreadCalls).toHaveLength(0);
    expect(result.status).toBe('error');
    expect(result.failureCategory).toBe('part_timeout');
    expect(result.content).toContain('part timeout');
    expect(result.content).toContain('Part timeout after 1000ms');
    expect(onStream).toHaveBeenCalledWith({
      type: 'result',
      data: expect.objectContaining({
        success: false,
        error: expect.stringContaining('part timeout'),
        failureCategory: 'part_timeout',
      }),
    });
  });

  it('call 前に aborted 済み signal でも part_timeout 分類を返す', async () => {
    runPlans = [
      { type: 'throw', error: new Error('stream aborted before run') },
    ];

    const controller = new AbortController();
    controller.abort(new Error('Part timeout after 2000ms'));

    const client = new CodexClient();
    const onStream = vi.fn();
    const result = await client.call('coder', 'prompt', {
      cwd: '/tmp',
      abortSignal: controller.signal,
      onStream,
    });

    expect(startThreadCalls).toHaveLength(1);
    expect(resumeThreadCalls).toHaveLength(0);
    expect(result.status).toBe('error');
    expect(result.failureCategory).toBe('part_timeout');
    expect(result.content).toContain('part timeout');
    expect(result.content).toContain('Part timeout after 2000ms');
    expect(onStream).toHaveBeenCalledWith({
      type: 'result',
      data: expect.objectContaining({
        success: false,
        error: expect.stringContaining('part timeout'),
        failureCategory: 'part_timeout',
      }),
    });
  });

  it('retry delay 中の abort は external_abort 分類を返して retry しない', async () => {
    vi.useFakeTimers();

    runPlans = [
      {
        type: 'events',
        events: [
          { type: 'turn.failed', error: { message: 'Selected model is at capacity. Please try a different model.' } },
        ],
      },
    ];

    const controller = new AbortController();
    const client = new CodexClient();
    const onStream = vi.fn();
    const resultPromise = client.call('coder', 'prompt', {
      cwd: '/tmp',
      abortSignal: controller.signal,
      onStream,
    });

    await vi.advanceTimersByTimeAsync(500);
    controller.abort(new Error('Workflow interrupted by user (SIGINT)'));
    const result = await resultPromise;

    expect(startThreadCalls).toHaveLength(1);
    expect(resumeThreadCalls).toHaveLength(0);
    expect(result.status).toBe('error');
    expect(result.failureCategory).toBe('external_abort');
    expect(result.content).toContain('external abort');
    expect(result.content).toContain('Workflow interrupted by user (SIGINT)');
    expect(onStream).toHaveBeenCalledWith({
      type: 'result',
      data: expect.objectContaining({
        success: false,
        error: expect.stringContaining('external abort'),
        failureCategory: 'external_abort',
      }),
    });
  });

  it.skipIf(process.platform !== 'darwin' && process.platform !== 'linux').each([
    'interrupted', 'interrupted after reconnect', 'completed', 'external abort', 'provider failure', 'rate limit', 'unconfirmed stop',
    'transient rate limit event', 'transient rate limit exit',
  ] as const)('coordinates the native exec interruption with the live rollout ($0)', async (outcome) => {
    const now = new Date();
    const threadId = 'native-thread';
    const turnId = 'native-turn';
    const directory = path.join(projectDirectory, 'sessions', String(now.getFullYear()),
      String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0'));
    fs.mkdirSync(directory, { recursive: true });
    const rollout = path.join(directory, `rollout-test-${threadId}.jsonl`);
    vi.stubEnv('CODEX_HOME', projectDirectory);
    const append = (...records: MockEvent[]) => fs.appendFileSync(rollout,
      records.map((record) => JSON.stringify(record) + '\n').join(''));
    append({ type: 'session_meta', payload: { id: threadId } });
    const controller = new AbortController();
    let markStopRequested!: () => void;
    const stopRequested = new Promise<void>((resolve) => { markStopRequested = resolve; });
    const child = {
      exitCode: null as number | null,
      signalCode: null,
      killed: false,
      kill: vi.fn(() => { markStopRequested(); return true; }),
    };
    const capture = vi.mocked(captureCodexSdkExec).mockImplementationOnce(
      (_signal, receive) => receive(child as unknown as ChildProcess),
    );
    const onStream = vi.fn();
    runPlans = [{
      type: 'stream',
      createEvents: (signal) => (async function* () {
        yield { type: 'thread.started', thread_id: threadId };
        yield { type: 'turn.started' };
        if (outcome === 'interrupted after reconnect' || outcome === 'rate limit') {
          yield { type: 'error', message: CODEX_RECONNECT_FAILURE_MESSAGE };
        }
        append(
          { type: 'event_msg', payload: { type: 'task_started', turn_id: turnId } },
          { type: 'compacted', payload: { replacement_history: [{ role: 'assistant', content: '圧縮後の要約' }] } },
          { type: 'turn_context', payload: { turn_id: turnId } },
        );
        const deadline = setTimeout(() => controller.abort(new Error('fixture did not receive SIGINT')), 2_000);
        try { await Promise.race([stopRequested, waitForAbort(signal)]); } finally { clearTimeout(deadline); }
        if (outcome === 'completed') {
          yield { type: 'item.completed', item: { type: 'agent_message', id: 'verdict', text: 'REJECT: a.ts accepts invalid input.' } };
          yield { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } };
          child.exitCode = 0;
          return;
        }
        if (outcome === 'external abort') controller.abort(new Error('user cancelled'));
        if (outcome === 'provider failure') {
          yield { type: 'turn.failed', error: { message: 'stream disconnected before completion' } };
          return;
        }
        if (outcome === 'rate limit') {
          yield { type: 'turn.failed', error: { message: "You've hit your usage limit." } };
          return;
        }
        if (outcome === 'transient rate limit event') {
          yield { type: 'turn.failed', error: { message: 'HTTP 429: rate limit exceeded' } };
          return;
        }
        child.exitCode = 1;
        if (outcome === 'transient rate limit exit') {
          throw new Error('Codex Exec exited with code 1: HTTP 429: rate limit exceeded');
        }
        append({ type: 'event_msg', payload: { type: 'turn_aborted', reason: 'interrupted',
          turn_id: outcome === 'unconfirmed stop' ? 'another-turn' : turnId,
        } });
        throw new Error('Codex Exec exited with code 1: stream disconnected before completion');
      })(),
    }, {
      type: 'events',
      events: [
        { type: 'item.completed', item: { type: 'agent_message', id: 'response',
          text: outcome === 'completed' ? '{"decision":"complete"}' : 'Recovered in the original thread.',
        } },
        { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
      ],
    }];
    try {
      const { AgentRunner } = await import('../agents/runner.js');
      const response = await new AgentRunner().run(undefined, 'Original Phase 1 assignment', {
        cwd: projectDirectory, executionPhase: 1, sessionId: threadId, edit: false,
        abortSignal: controller.signal, childProcessEnv: { CODEX_HOME: projectDirectory }, onStream,
        resolvedExecution: { provider: 'codex', model: 'gpt-test', providerOptions: undefined, permissionMode: 'readonly' },
        progressNotesRecorder: {
          observe: vi.fn(), finish: vi.fn(),
          recoveryInstruction: () => 'Original Phase 1 assignment\n\nSaved progress: checked the caller.',
        },
      });

      expect(capture).toHaveBeenCalled();
      expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGINT');
      const recovered = outcome === 'interrupted' || outcome === 'interrupted after reconnect';
      expect(runPlanIndex).toBe(recovered || outcome === 'completed' ? 2 : 1);
      if (recovered) {
        expect(response).toMatchObject({ status: 'done', sessionId: threadId, content: 'Recovered in the original thread.' });
        expect(resumeThreadCalls.map((call) => call.threadId)).toEqual([threadId, threadId]);
        expect(runStreamedInputs[1]).toContain('Saved progress: checked the caller.');
      } else {
        expect(resumeThreadCalls.map((call) => call.threadId)).toEqual([threadId]);
        if (outcome === 'completed') {
          expect(response).toMatchObject({ status: 'done', sessionId: threadId, content: 'REJECT: a.ts accepts invalid input.' });
        } else if (outcome === 'rate limit') {
          expect(response).toMatchObject({ status: 'rate_limited', errorKind: 'rate_limit', rateLimitInfo: { rateLimitClass: 'Exhausted' } });
        } else if (outcome === 'transient rate limit event' || outcome === 'transient rate limit exit') {
          expect(response).toMatchObject({ status: 'rate_limited', errorKind: 'rate_limit', rateLimitInfo: { rateLimitClass: 'Transient' } });
        } else {
          expect(response).toMatchObject({ status: 'error', failureCategory: outcome === 'external abort' ? 'external_abort' : 'provider_error' });
        }
      }
    } finally {
      capture.mockReset();
    }
  });

  it.each([
    { finalThread: 'saved-thread', compacted: true },
    { finalThread: 'different-thread', compacted: false },
  ])('detects an earlier attempt’s rollout compaction only for the final thread ($finalThread)', async ({ finalThread, compacted }) => {
    vi.useFakeTimers();
    vi.stubEnv('CODEX_HOME', projectDirectory);
    const now = new Date();
    const directory = path.join(projectDirectory, 'sessions', String(now.getFullYear()),
      String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0'));
    fs.mkdirSync(directory, { recursive: true });
    const threadId = 'saved-thread';
    const rollout = path.join(directory, `rollout-test-${threadId}.jsonl`);
    fs.writeFileSync(rollout, JSON.stringify({ type: 'session_meta', payload: { id: threadId } }) + '\n');
    runPlans = [{
      type: 'stream',
      createEvents: () => (async function* () {
        yield { type: 'thread.started', thread_id: threadId };
        fs.appendFileSync(rollout, JSON.stringify({ type: 'compacted', payload: { replacement_history: [] } }) + '\n');
        yield { type: 'turn.failed', error: { message: 'stream disconnected before completion' } };
      })(),
    }, {
      type: 'events',
      events: [
        { type: 'thread.started', thread_id: finalThread },
        { type: 'item.completed', item: { id: 'review', type: 'agent_message', text: 'Review complete.' } },
        { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
      ],
    }];
    const onStream = vi.fn();
    const pending = new CodexClient().call('reviewer', 'Review the change', { cwd: projectDirectory, sessionId: threadId, onStream });
    await vi.advanceTimersByTimeAsync(1000);
    expect(await pending).toMatchObject({ status: 'done', sessionId: finalThread, retryCount: 1 });
    expect(onStream.mock.calls.filter(([event]) => event.type === 'context_compacted')).toEqual(compacted
      ? [[{ type: 'context_compacted', data: { sessionId: threadId } }]]
      : []);
  });

  it.each([false, true])('rollout の compacted 検出後に同一 thread・同一 options で元の Phase 1 指示を再投入する (explicit new_context=%s)', async (explicitNewContext) => {
    const now = new Date();
    const directory = path.join(
      projectDirectory,
      'sessions',
      String(now.getFullYear()),
      String(now.getMonth() + 1).padStart(2, '0'),
      String(now.getDate()).padStart(2, '0'),
    );
    fs.mkdirSync(directory, { recursive: true });
    const records = [
      ...(explicitNewContext ? [{
        timestamp: now.toISOString(),
        ordinal: 27,
        type: 'response_item',
        payload: { type: 'function_call', name: 'new_context', arguments: '{}', call_id: 'call-context' },
      }] : []),
      {
        timestamp: now.toISOString(),
        ordinal: 31,
        type: 'compacted',
        payload: { message: '', replacement_history: [] },
      },
    ];
    fs.writeFileSync(
      path.join(directory, 'rollout-current-thread-compacted.jsonl'),
      records.map((record) => JSON.stringify(record)).join('\n') + '\n',
    );
    vi.stubEnv('CODEX_HOME', projectDirectory);
    runPlans = [
      {
        type: 'events',
        events: [
          { type: 'thread.started', thread_id: 'thread-compacted' },
          { type: 'item.completed', item: { id: 'lost', type: 'agent_message', text: '作業依頼を教えてください' } },
          { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
        ],
      },
      {
        type: 'events',
        events: [
          { type: 'item.completed', item: { id: 'assessment-1', type: 'agent_message', text: '{"decision":"needs_recovery"}' } },
          { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
        ],
      },
      {
        type: 'events',
        events: [
          { type: 'item.completed', item: { id: 'recovered', type: 'agent_message', text: 'verification completed' } },
          { type: 'turn.completed', usage: { input_tokens: 2, output_tokens: 2 } },
        ],
      },
    ];
    const { AgentRunner } = await import('../agents/runner.js');
    const abortController = new AbortController();
    const onStream = vi.fn();

    const response = await new AgentRunner().run(undefined, 'original Phase 1 instruction', {
      cwd: projectDirectory,
      executionPhase: 1,
      edit: false,
      abortSignal: abortController.signal,
      childProcessEnv: { CODEX_HOME: projectDirectory, TAKT_TEST_ENV: 'preserved' },
      onStream,
      resolvedExecution: {
        provider: 'codex',
        model: 'gpt-6-luna',
        providerOptions: {
          codex: { networkAccess: false, reasoningEffort: 'high' },
        },
        permissionMode: 'readonly',
      },
      progressNotesRecorder: { observe: vi.fn(), finish: vi.fn(), recoveryInstruction: () => 'original Phase 1 instruction' },
    });

    expect(response).toMatchObject({
      status: 'done',
      content: 'verification completed',
      sessionId: 'thread-compacted',
    });
    expect(runPlanIndex).toBe(3);
    expect(startThreadCalls).toHaveLength(2);
    expect(resumeThreadCalls).toEqual([{
      threadId: 'thread-compacted',
      options: startThreadCalls[0],
    }]);
    expect(codexConstructorCalls[2]).toEqual(codexConstructorCalls[0]);
    expect(runStreamedInputs).toHaveLength(3);
    const firstInput = JSON.parse(runStreamedInputs[0] as string) as { taktCurrentInstructions: string; userInstruction: string };
    const recoveryInput = JSON.parse(runStreamedInputs[2] as string) as { taktCurrentInstructions: string; userInstruction: string };
    expect(firstInput.userInstruction).toBe('original Phase 1 instruction');
    expect(recoveryInput.userInstruction).toContain('original Phase 1 instruction');
    expect(recoveryInput.taktCurrentInstructions).toBe(firstInput.taktCurrentInstructions);
    expect(codexConstructorCalls[0]?.config).toHaveProperty('developer_instructions');
    expect(onStream).toHaveBeenCalledWith({
      type: 'context_compacted',
      data: { sessionId: 'thread-compacted' },
    });
    const successfulResults = onStream.mock.calls.filter(([event]) => (
      event.type === 'result' && event.data.success
    ));
    expect(successfulResults).toHaveLength(1);
    expect(successfulResults[0]?.[0]).toMatchObject({
      data: { result: 'verification completed', success: true },
    });
  });

  it('破棄した thread の compacted 通知で safety refusal 後の新規 thread の成功を復帰対象にしない', async () => {
    vi.useFakeTimers();
    const retryTimer = vi.spyOn(globalThis, 'setTimeout');
    runPlans = [
      {
        type: 'events',
        events: [
          { type: 'thread.started', thread_id: 'thread-a' },
          { type: 'compacted' },
          { type: 'item.completed', item: { id: 'refusal', type: 'agent_message', text: 'This request was flagged for possible cybersecurity risk.' } },
          { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
        ],
      },
      {
        type: 'events',
        events: [
          { type: 'thread.started', thread_id: 'thread-b' },
          { type: 'item.completed', item: { id: 'answer', type: 'agent_message', text: 'new thread completed' } },
          { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
        ],
      },
    ];
    const { AgentRunner } = await import('../agents/runner.js');
    const onStream = vi.fn();

    const pending = new AgentRunner().run(undefined, 'original Phase 1 instruction', {
      cwd: projectDirectory,
      executionPhase: 1,
      edit: false,
      childProcessEnv: { CODEX_HOME: projectDirectory },
      onStream,
      resolvedExecution: {
        provider: 'codex',
        model: 'gpt-test',
        providerOptions: { codex: { networkAccess: false } },
        permissionMode: 'readonly',
      },
      progressNotesRecorder: { observe: vi.fn(), finish: vi.fn(), recoveryInstruction: () => 'original Phase 1 instruction' },
    });
    try {
      await vi.waitFor(() => expect(retryTimer.mock.calls.some(([, delay]) => delay === 1000)).toBe(true));
    } finally {
      retryTimer.mockRestore();
    }
    await vi.advanceTimersByTimeAsync(1000);
    const response = await pending;

    expect(response).toMatchObject({
      status: 'done',
      content: 'new thread completed',
      sessionId: 'thread-b',
    });
    expect(runPlanIndex).toBe(2);
    expect(startThreadCalls).toHaveLength(2);
    expect(resumeThreadCalls).toHaveLength(0);
    expect(onStream.mock.calls.filter(([event]) => (
      event.type === 'result' && event.data.success
    ))).toEqual([[
      {
        type: 'result',
        data: { result: 'new thread completed', sessionId: 'thread-b', success: true },
      },
    ]]);
  });

  it('safety refusal 後の新規 thread も個別に compaction 復帰し transport と rollout の重複検出で再復帰しない', async () => {
    vi.useFakeTimers();
    const retryTimer = vi.spyOn(globalThis, 'setTimeout');
    const now = new Date();
    const directory = path.join(
      projectDirectory,
      'sessions',
      String(now.getFullYear()),
      String(now.getMonth() + 1).padStart(2, '0'),
      String(now.getDate()).padStart(2, '0'),
    );
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(
      path.join(directory, 'rollout-current-thread-b.jsonl'),
      `${JSON.stringify({
        timestamp: now.toISOString(),
        ordinal: 0,
        type: 'compacted',
        payload: { message: '', replacement_history: [] },
      })}\n`,
    );
    runPlans = [
      {
        type: 'events',
        events: [
          { type: 'thread.started', thread_id: 'thread-a' },
          { type: 'compacted' },
          { type: 'item.completed', item: { id: 'refusal', type: 'agent_message', text: 'This request was flagged for possible cybersecurity risk.' } },
          { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
        ],
      },
      {
        type: 'events',
        events: [
          { type: 'thread.started', thread_id: 'thread-b' },
          { type: 'compacted' },
          { type: 'item.completed', item: { id: 'lost', type: 'agent_message', text: 'new thread lost instruction' } },
          { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
        ],
      },
      {
        type: 'events',
        events: [
          { type: 'item.completed', item: { id: 'assessment', type: 'agent_message', text: '{"decision":"needs_recovery"}' } },
          { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
        ],
      },
      {
        type: 'events',
        events: [
          { type: 'item.completed', item: { id: 'recovered', type: 'agent_message', text: 'new thread recovered' } },
          { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
        ],
      },
    ];
    const { AgentRunner } = await import('../agents/runner.js');
    const onStream = vi.fn();

    const pending = new AgentRunner().run(undefined, 'original Phase 1 instruction', {
      cwd: projectDirectory,
      executionPhase: 1,
      edit: false,
      childProcessEnv: { CODEX_HOME: projectDirectory },
      onStream,
      resolvedExecution: {
        provider: 'codex',
        model: 'gpt-test',
        providerOptions: { codex: { networkAccess: false } },
        permissionMode: 'readonly',
      },
      progressNotesRecorder: { observe: vi.fn(), finish: vi.fn(), recoveryInstruction: () => 'original Phase 1 instruction' },
    });
    try {
      await vi.waitFor(() => expect(retryTimer.mock.calls.some(([, delay]) => delay === 1000)).toBe(true));
    } finally {
      retryTimer.mockRestore();
    }
    await vi.advanceTimersByTimeAsync(1000);
    const response = await pending;

    expect(response).toMatchObject({
      status: 'done',
      content: 'new thread recovered',
      sessionId: 'thread-b',
    });
    expect(runPlanIndex).toBe(4);
    expect(startThreadCalls).toHaveLength(3);
    expect(resumeThreadCalls).toEqual([{
      threadId: 'thread-b',
      options: startThreadCalls[1],
    }]);
    expect(onStream.mock.calls.filter(([event]) => (
      event.type === 'context_compacted'
    ))).toEqual([
      [{ type: 'context_compacted', data: { sessionId: 'thread-a' } }],
      [{ type: 'context_compacted', data: { sessionId: 'thread-b' } }],
    ]);
    expect(onStream.mock.calls.filter(([event]) => (
      event.type === 'result' && event.data.success
    ))).toEqual([[
      {
        type: 'result',
        data: { result: 'new thread recovered', sessionId: 'thread-b', success: true },
      },
    ]]);
  });

  it('同一 thread の transient retry では compacted 通知を保持して復帰する', async () => {
    vi.useFakeTimers();
    const retryTimer = vi.spyOn(globalThis, 'setTimeout');
    runPlans = [
      {
        type: 'events',
        events: [
          { type: 'compacted' },
          { type: 'turn.failed', error: { message: 'Selected model is at capacity.' } },
        ],
      },
      {
        type: 'events',
        events: [
          { type: 'item.completed', item: { id: 'lost', type: 'agent_message', text: 'lost instruction' } },
          { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
        ],
      },
      {
        type: 'events',
        events: [
          { type: 'item.completed', item: { id: 'assessment', type: 'agent_message', text: '{"decision":"needs_recovery"}' } },
          { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
        ],
      },
      {
        type: 'events',
        events: [
          { type: 'item.completed', item: { id: 'recovered', type: 'agent_message', text: 'same thread recovered' } },
          { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
        ],
      },
    ];
    const { AgentRunner } = await import('../agents/runner.js');
    const onStream = vi.fn();

    const pending = new AgentRunner().run(undefined, 'original Phase 1 instruction', {
      cwd: projectDirectory,
      executionPhase: 1,
      sessionId: 'thread-a',
      edit: false,
      childProcessEnv: { CODEX_HOME: projectDirectory },
      onStream,
      resolvedExecution: {
        provider: 'codex',
        model: 'gpt-test',
        providerOptions: { codex: { networkAccess: false } },
        permissionMode: 'readonly',
      },
      progressNotesRecorder: { observe: vi.fn(), finish: vi.fn(), recoveryInstruction: () => 'original Phase 1 instruction' },
    });
    try {
      await vi.waitFor(() => expect(retryTimer.mock.calls.some(([, delay]) => delay === 1000)).toBe(true));
    } finally {
      retryTimer.mockRestore();
    }
    await vi.advanceTimersByTimeAsync(1000);
    const response = await pending;

    expect(response).toMatchObject({
      status: 'done',
      content: 'same thread recovered',
      sessionId: 'thread-a',
    });
    expect(runPlanIndex).toBe(4);
    expect(startThreadCalls).toHaveLength(1);
    expect(resumeThreadCalls).toHaveLength(3);
    expect(resumeThreadCalls.every((call) => call.threadId === 'thread-a')).toBe(true);
    expect(onStream.mock.calls.filter(([event]) => (
      event.type === 'result' && event.data.success
    ))).toEqual([[
      {
        type: 'result',
        data: { result: 'same thread recovered', sessionId: 'thread-a', success: true },
      },
    ]]);
  });

  it('resume 前の rollout 観測失敗でも同一 session の正常応答を返す', async () => {
    const codexHomeFile = path.join(projectDirectory, 'codex-home-file');
    fs.writeFileSync(codexHomeFile, 'not a directory');
    runPlans = [{
      type: 'events',
      events: [
        { type: 'item.completed', item: { id: 'answer', type: 'agent_message', text: 'resume completed' } },
        { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
      ],
    }];
    const onStream = vi.fn();

    const response = await new CodexClient().call('coder', 'prompt', {
      cwd: projectDirectory,
      sessionId: 'saved-session',
      childProcessEnv: { CODEX_HOME: codexHomeFile },
      onStream,
    });

    expect(response).toMatchObject({
      status: 'done',
      content: 'resume completed',
      sessionId: 'saved-session',
    });
    expect(runPlanIndex).toBe(1);
    expect(resumeThreadCalls).toEqual([{
      threadId: 'saved-session',
      options: expect.objectContaining({ workingDirectory: projectDirectory }),
    }]);
    expect(onStream).toHaveBeenCalledWith({
      type: 'result',
      data: { result: 'resume completed', sessionId: 'saved-session', success: true },
    });
  });

  it('rollout 末尾の不完全な JSON を未検出として扱い完了済みの応答を返す', async () => {
    const now = new Date();
    const directory = path.join(
      projectDirectory,
      'sessions',
      String(now.getFullYear()),
      String(now.getMonth() + 1).padStart(2, '0'),
      String(now.getDate()).padStart(2, '0'),
    );
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(
      path.join(directory, 'rollout-current-thread-malformed.jsonl'),
      '{"type":',
    );
    runPlans = [{
      type: 'events',
      events: [
        { type: 'thread.started', thread_id: 'thread-malformed' },
        { type: 'item.completed', item: { id: 'answer', type: 'agent_message', text: 'completed normally' } },
        { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
      ],
    }];
    const onStream = vi.fn();

    const response = await new CodexClient().call('coder', 'prompt', {
      cwd: projectDirectory,
      childProcessEnv: { CODEX_HOME: projectDirectory },
      onStream,
    });

    expect(response).toMatchObject({
      status: 'done',
      content: 'completed normally',
      sessionId: 'thread-malformed',
    });
    expect(onStream).toHaveBeenCalledWith({
      type: 'result',
      data: { result: 'completed normally', sessionId: 'thread-malformed', success: true },
    });
    expect(onStream.mock.calls.filter(([event]) => event.type === 'context_compacted')).toHaveLength(0);
  });

  it.each([
    { outcome: 'success', error: undefined, retry: undefined },
    {
      outcome: 'safety refusal',
      error: /safety filter refused the request after 1 attempt\b/,
      retry: { type: 'events', events: [
        { type: 'thread.started', thread_id: 'thread-1' },
        { type: 'item.completed', item: { id: 'refusal', type: 'agent_message',
          text: 'This request was flagged for possible cybersecurity risk. To get authorized, join the Trusted Access for Cyber program.' } },
        { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
      ] },
    },
    {
      outcome: 'transient stream failure', error: /HTTP 429/,
      retry: { type: 'events', events: [{ type: 'turn.failed', error: { message: 'HTTP 429: rate limit exceeded' } }] },
    },
    {
      outcome: 'transient exception', error: /HTTP 429/,
      retry: { type: 'throw', error: new Error('Codex Exec exited with code 1: HTTP 429: rate limit exceeded') },
    },
  ] satisfies { outcome: string; error?: RegExp; retry?: RunPlan }[])(
    'sends Phase 1 once in a new thread after a rejected resume ($outcome)', async ({ error, retry }) => {
      const sessionId = '00000000-0000-4000-8000-000000000099';
      const success: RunPlan = { type: 'events', events: [
        { type: 'thread.started', thread_id: 'thread-1' },
        { type: 'item.completed', item: { id: 'answer', type: 'agent_message', text: 'Validation complete.' } },
        { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
      ] };
      runPlans = [{ type: 'events', events: [{ type: 'turn.failed', error: {
        message: `Error: thread/resume: thread/resume failed: no rollout found for thread id ${sessionId} (code -32600)`,
      } }] }];
      if (retry !== undefined) runPlans.push(retry);
      runPlans.push(success);
      const discardSession = vi.fn(() => { attemptOrder.push('discard'); });
      const writeLog = vi.spyOn(DebugLogger.getInstance(), 'writeLog');

      try {
        const result = await runPhase1WithEmptyRecovery({
          instruction: 'Check validation.',
          initialSessionId: sessionId,
          discardSession,
          execute: (attempt, observe) => runAgent(undefined, attempt.instruction, {
            cwd: projectDirectory,
            executionPhase: 1,
            edit: false,
            sessionId: attempt.sessionId,
            validateSessionForDispatch: attempt.validateSessionForDispatch,
            sessionRetryPolicy: phase1SessionRetryPolicy(attempt),
            childProcessEnv: { CODEX_HOME: projectDirectory },
            resolvedExecution: {
              provider: 'codex', model: 'gpt-test', providerOptions: undefined, permissionMode: 'readonly',
            },
            onStream: observe,
          }, attempt.recoveryContext),
        });
        expect(resumeThreadCalls.map((call) => call.threadId)).toEqual([sessionId]);
        expect(discardSession).toHaveBeenCalledExactlyOnceWith(sessionId);
        expect(startThreadCalls).toHaveLength(1);
        expect(runStreamedInputs).toHaveLength(2);
        expect(attemptOrder).toEqual(['provider', 'discard', 'provider']);
        expect(result.finalAttempt.reason).toBe('resume_refusal_fresh');
        expect(runStreamedInputs[1]).toContain('Failure reason: Codex rejected the saved session.');
        expect(runStreamedInputs[1]).toContain('Progress notes: absent');
        expect(runStreamedInputs[1]).toContain('No tool events observed.');
        expect(runStreamedInputs[1]).toContain('Check the current state before acting.');
        expect(runStreamedInputs[1]).toContain('Check validation.');
        if (error === undefined) {
          expect(result.response).toMatchObject({ status: 'done', sessionId: 'thread-1', content: 'Validation complete.' });
        } else {
          expect(result.response).toMatchObject({ status: 'error', error: expect.stringMatching(error) });
          expect(result.recovery?.resumeRecoveryFailed).toBe(true);
          expect(writeLog).toHaveBeenCalledWith('WARN', 'phase1-recovery',
            'Phase 1 resume recovery failed to transfer the previous attempt', expect.objectContaining({ attempt: 2 }));
        }
      } finally {
        writeLog.mockRestore();
      }
    },
  );

  it('進捗メモ保存中の TypeError を provider エラーにせず、新規 session で Phase 1 を再実行しない', async () => {
    const failure = new TypeError('Cannot read properties of undefined');
    const turn = (id: string): RunPlan => ({ type: 'events', events: [
      { type: 'thread.started', thread_id: id },
      { type: 'item.completed', item: { id: 'note', type: 'agent_message', text: 'Changed input.ts. Remaining: tests.' } },
      { type: 'item.started', item: { id: 'cmd', type: 'command_execution', command: 'npm test', status: 'in_progress' } },
      { type: 'item.completed', item: { id: 'cmd', type: 'command_execution', command: 'npm test', aggregated_output: 'ok', exit_code: 0, status: 'completed' } },
      { type: 'item.completed', item: { id: 'answer', type: 'agent_message', text: 'Implementation complete.' } },
      { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
    ] });
    runPlans = [turn('thread-edit'), turn('thread-fresh')];
    const { runAgent } = await import('../agents/runner.js');
    const { runPhase1WithEmptyRecovery } = await import('../core/workflow/engine/phase1-empty-recovery.js');
    const { ProgressNotesStore } = await import('../infra/progress-notes/store.js');
    const append = vi.spyOn(ProgressNotesStore.prototype, 'append').mockImplementation(() => { throw failure; });
    const execute = vi.fn((attempt: { instruction: string; sessionId: string | undefined }) => runAgent(undefined, attempt.instruction, {
      cwd: projectDirectory,
      executionPhase: 1,
      edit: true,
      sessionId: attempt.sessionId,
      childProcessEnv: { CODEX_HOME: projectDirectory },
      resolvedExecution: {
        provider: 'codex',
        model: 'gpt-test',
        providerOptions: { codex: { networkAccess: false } },
        permissionMode: 'edit',
      },
      progressNotes: {
        reportDir: path.join(projectDirectory, '.takt', 'runs', 'run', 'reports'),
        task: 'implement validation',
        stepName: 'implement',
        definition: 'editing step',
        bindsSourceRevision: false,
      },
    }));

    try {
      await expect(runPhase1WithEmptyRecovery({
        instruction: 'Implement validation.', initialSessionId: undefined, discardSession: vi.fn(), execute,
      })).rejects.toBe(failure);
      expect(append).toHaveBeenCalledOnce();
      expect(execute).toHaveBeenCalledOnce();
      expect(runPlanIndex).toBe(1);
    } finally { append.mockRestore(); }
  });

  it('session ID がない compaction 復帰は失敗応答と result event を返し新規 thread を開始しない', async () => {
    startThreadId = undefined;
    runPlans = [{
      type: 'events',
      events: [
        { type: 'compacted' },
        { type: 'item.completed', item: { id: 'lost', type: 'agent_message', text: 'lost instruction' } },
        { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
      ],
    }];
    const { AgentRunner } = await import('../agents/runner.js');
    const onStream = vi.fn();

    const response = await new AgentRunner().run(undefined, 'original Phase 1 instruction', {
      cwd: projectDirectory,
      executionPhase: 1,
      edit: false,
      childProcessEnv: { CODEX_HOME: projectDirectory },
      onStream,
      resolvedExecution: {
        provider: 'codex',
        model: 'gpt-test',
        providerOptions: { codex: { networkAccess: false } },
        permissionMode: 'readonly',
      },
      progressNotesRecorder: { observe: vi.fn(), finish: vi.fn(), recoveryInstruction: () => 'original Phase 1 instruction' },
    });

    expect(response).toMatchObject({
      persona: 'default',
      status: 'error',
      error: expect.any(String),
      failureCategory: 'provider_error',
    });
    expect(response.sessionId).toBeUndefined();
    expect(response.timestamp).toBeInstanceOf(Date);
    expect(startThreadCalls).toHaveLength(1);
    expect(resumeThreadCalls).toHaveLength(0);
    expect(runPlanIndex).toBe(1);
    const resultEvents = onStream.mock.calls
      .map(([event]) => event)
      .filter((event) => event.type === 'result');
    expect(resultEvents).toHaveLength(1);
    expect(resultEvents[0]).toMatchObject({
      type: 'result',
      data: {
        success: false,
        sessionId: 'unknown',
        error: response.error,
        failureCategory: 'provider_error',
      },
    });
  });
});
