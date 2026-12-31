import { EventEmitter } from 'node:events';
import { chmodSync, mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockSpawn } = vi.hoisted(() => ({
  mockSpawn: vi.fn(),
}));

vi.mock('node:child_process', () => ({
  spawn: mockSpawn,
}));

import { invalidateGlobalConfigCache } from '../infra/config/global/globalConfig.js';
import { runAgent } from '../agents/runner.js';
import type { AgentResponse } from '../core/models/index.js';
import { runPhase1WithEmptyRecovery } from '../core/workflow/engine/phase1-empty-recovery.js';
import { listKiroSessions } from '../infra/kiro/sessionList.js';
import { kiroSessionExists } from '../infra/kiro/sessionExistence.js';
import { KiroProvider } from '../infra/providers/kiro.js';
import { AGENT_FAILURE_CATEGORIES } from '../shared/types/agent-failure.js';

type MockChildProcess = EventEmitter & {
  stdin: EventEmitter & {
    write: ReturnType<typeof vi.fn>;
    end: ReturnType<typeof vi.fn>;
  };
  stdout: EventEmitter;
  stderr: EventEmitter;
  kill: ReturnType<typeof vi.fn>;
};

function createMockChildProcess(): MockChildProcess {
  const child = new EventEmitter() as MockChildProcess;
  child.stdin = new EventEmitter() as EventEmitter & {
    write: ReturnType<typeof vi.fn>;
    end: ReturnType<typeof vi.fn>;
  };
  child.stdin.write = vi.fn();
  child.stdin.end = vi.fn();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = vi.fn(() => true);
  return child;
}

function successfulSpawn(stdout: string): () => MockChildProcess {
  return () => {
    const child = createMockChildProcess();

    queueMicrotask(() => {
      child.stdout.emit('data', Buffer.from(stdout, 'utf-8'));
      child.emit('close', 0, null);
    });

    return child;
  };
}

function mockSpawnSuccess(stdout: string): void {
  mockSpawn.mockImplementation(successfulSpawn(stdout));
}

const checkBeforeActing = 'Check the current state before acting.';
const observationsAreNotProof = 'These observations do not prove that work completed.';

function expectRecoveryPrompt(prompt: string, instruction: string, failureReason: string | undefined, title: string): void {
  const parts = prompt.split(/\r?\n## Previous attempt information\r?\n/);
  expect(parts).toHaveLength(2);
  const [request, recovery] = parts as [string, string];
  expect(request).toContain(instruction);
  const body = /^([\s\S]*?)\r?\n[ \t]*\r?\n([\s\S]*)$/.exec(recovery);
  expect(body).not.toBeNull();
  const [, fields, guidance] = body!;
  expect(fields?.match(/^- Failure reason:[ \t]*(\S.*)$/m)?.[1]).toBe(failureReason);
  expect(fields?.match(/^- Progress notes:[ \t]*(\S.*)$/m)?.[1]).toBe('absent');
  const toolRows = fields?.split(/\r?\n/).filter((line) => /\btool_(?:use|output|result)\s*:/.test(line));
  expect(toolRows).toHaveLength(1);
  const tool = toolRows?.[0]?.match(/^(.+?): tool_use: (\d+), tool_output: (\d+), tool_result: (\d+)$/);
  expect(tool?.slice(1)).toEqual([title, '1', '0', '1']);
  expect(guidance).toContain(checkBeforeActing);
  expect(guidance).toContain(observationsAreNotProof);
  expect(guidance).not.toContain('Check the current state after completing the remaining work.');
  expect(guidance).not.toContain('the previous work is complete.');
}

describe('Kiro recovery prompt assertions', () => {
  const instruction = 'Continue the task.';
  const reason = 'No response was returned after context compaction.';
  const fields = [
    `- Failure reason: ${reason}`,
    '- Progress notes: absent',
    '- Observed tool events:',
    'Read File: tool_use: 1, tool_output: 0, tool_result: 1',
  ].join('\n');
  const recoveryGuidance = `${observationsAreNotProof} ${checkBeforeActing}`;
  const prompt = (metadata: string, guidance: string) => [
    'Tool observations do not prove completion.', instruction, `## Previous attempt information\n\n${metadata}\n\n${guidance}`,
  ].join('\n\n');

  it.each([
    ['the state check is absent', observationsAreNotProof],
    ['an additional instruction puts the state check after the work', `${recoveryGuidance} Check the current state after completing the remaining work.`],
    ['the recovery block omits the evidentiary limit', checkBeforeActing],
    ['the recovery block asserts completion alongside the limit', `${recoveryGuidance} The observed tool events prove that the previous work is complete.`],
  ])('rejects guidance when %s even with correct shared guidance', (_label, guidance) => {
    expect(() => expectRecoveryPrompt(prompt(fields, guidance), instruction, reason, 'Read File')).toThrow();
  });

  it.each([
    [reason, 'The connection failed.'],
    ['absent', 'present'],
    ['tool_result: 1', 'tool_result: 0'],
    ['tool_result: 1', 'tool_result: 1\nWrite File: tool_use: 1, tool_output: 0, tool_result: 1'],
  ])('rejects missing or incorrect recovery fields (%s → %s)', (original, replacement) => {
    const changed = fields.replace(original, replacement);
    expect(() => expectRecoveryPrompt(prompt(changed, recoveryGuidance), instruction, reason, 'Read File')).toThrow();
  });
});

describe('KiroProvider integration', () => {
  const originalConfigDir = process.env.TAKT_CONFIG_DIR;
  const originalKiroApiKey = process.env.KIRO_API_KEY;
  const originalTaktKiroApiKey = process.env.TAKT_KIRO_API_KEY;
  const originalTaktKiroCliPath = process.env.TAKT_KIRO_CLI_PATH;
  let testDir: string;
  let taktDir: string;

  beforeEach(() => {
    testDir = join(tmpdir(), `takt-kiro-provider-integration-${randomUUID()}`);
    mkdirSync(testDir);
    testDir = realpathSync.native(testDir);
    taktDir = join(testDir, '.takt');
    mkdirSync(taktDir);
    vi.stubEnv('TAKT_KIRO_TRUSTED_WORKSPACES', JSON.stringify([testDir]));
    process.env.TAKT_CONFIG_DIR = taktDir;
    delete process.env.KIRO_API_KEY;
    delete process.env.TAKT_KIRO_API_KEY;
    delete process.env.TAKT_KIRO_CLI_PATH;
    mockSpawn.mockReset();
    invalidateGlobalConfigCache();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    if (originalConfigDir !== undefined) {
      process.env.TAKT_CONFIG_DIR = originalConfigDir;
    } else {
      delete process.env.TAKT_CONFIG_DIR;
    }
    if (originalKiroApiKey !== undefined) {
      process.env.KIRO_API_KEY = originalKiroApiKey;
    } else {
      delete process.env.KIRO_API_KEY;
    }
    if (originalTaktKiroApiKey !== undefined) {
      process.env.TAKT_KIRO_API_KEY = originalTaktKiroApiKey;
    } else {
      delete process.env.TAKT_KIRO_API_KEY;
    }
    if (originalTaktKiroCliPath !== undefined) {
      process.env.TAKT_KIRO_CLI_PATH = originalTaktKiroCliPath;
    } else {
      delete process.env.TAKT_KIRO_CLI_PATH;
    }
    invalidateGlobalConfigCache();
    rmSync(testDir, { recursive: true, force: true });
  });

  it('does not launch an unapproved readonly workspace or accept approval from child process env', async () => {
    vi.stubEnv('TAKT_KIRO_TRUSTED_WORKSPACES', undefined);
    const agent = new KiroProvider().setup({ name: 'planner' });
    const result = await agent.call('inspect the workspace', {
      cwd: testDir,
      permissionMode: 'readonly',
      childProcessEnv: { TAKT_KIRO_TRUSTED_WORKSPACES: JSON.stringify([testDir]) },
    });

    expect(result.status).toBe('error');
    expect(result.error).toContain('TAKT_KIRO_TRUSTED_WORKSPACES');
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it.each(['{', '{}', '["relative/path"]', '[42]'])('rejects invalid workspace approval %s', async (approval) => {
    vi.stubEnv('TAKT_KIRO_TRUSTED_WORKSPACES', approval);
    const agent = new KiroProvider().setup({ name: 'planner' });

    const result = await agent.call('inspect the workspace', { cwd: testDir });

    expect(result.status).toBe('error');
    expect(result.error).toContain('must be a JSON array of absolute workspace paths');
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('does not list sessions in an unapproved child directory or through a listed symlink', async () => {
    const childDir = join(testDir, 'child');
    const alias = join(testDir, 'alias');
    mkdirSync(childDir);
    symlinkSync(childDir, alias, 'junction');
    vi.stubEnv('TAKT_KIRO_TRUSTED_WORKSPACES', JSON.stringify([testDir, alias]));

    expect(await listKiroSessions({ cwd: childDir })).toBeUndefined();
    expect(await listKiroSessions({ cwd: alias })).toBeUndefined();
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('lists sessions under the approved canonical path when launched through an alias', async () => {
    const target = join(testDir, 'workspace');
    const alias = join(testDir, 'alias');
    mkdirSync(target);
    symlinkSync(target, alias, 'junction');
    vi.stubEnv('TAKT_KIRO_TRUSTED_WORKSPACES', JSON.stringify([target]));
    const session = { sessionId: 'sess_existing', source: 'v3' };
    mockSpawnSuccess(JSON.stringify([{ cwd: target, sessions: [session] }]));

    expect(await listKiroSessions({ cwd: alias })).toEqual([{ ...session, cwd: target }]);
    expect(mockSpawn).toHaveBeenCalledWith('kiro-cli', ['chat', '--list-sessions', '--format', 'json'],
      expect.objectContaining({ cwd: target }));
  });

  it('passes the project credential to session listing and falls back to the global file', async () => {
    const workspace = join(testDir, 'workspace');
    const projectConfigDir = join(workspace, '.takt');
    mkdirSync(projectConfigDir, { recursive: true });
    vi.stubEnv('TAKT_KIRO_TRUSTED_WORKSPACES', JSON.stringify([workspace]));
    const projectFile = join(projectConfigDir, 'credentials.yaml');
    const projectKey = 'fixture-project-kiro-credential';
    const globalKey = 'fixture-global-kiro-credential';
    writeFileSync(projectFile, `kiro_api_key: ${projectKey}\n`);
    writeFileSync(join(taktDir, 'credentials.yaml'), `kiro_api_key: ${globalKey}\n`);
    const sessionId = 'sess_existing';
    mockSpawnSuccess(JSON.stringify([{ cwd: workspace, sessions: [{ sessionId, source: 'v3' }] }]));

    expect(await kiroSessionExists(workspace, sessionId)).toBe(true);
    expect(mockSpawn).toHaveBeenCalledExactlyOnceWith('kiro-cli', ['chat', '--list-sessions', '--format', 'json'],
      expect.objectContaining({ cwd: workspace }));
    expect(mockSpawn.mock.calls[0]?.[2]?.env?.KIRO_API_KEY === projectKey).toBe(true);

    rmSync(projectFile);
    expect(await kiroSessionExists(workspace, sessionId)).toBe(true);
    expect(mockSpawn).toHaveBeenCalledTimes(2);
    expect(mockSpawn.mock.calls[1]?.[2]?.env?.KIRO_API_KEY === globalKey).toBe(true);
  });

  it.each(['another-workspace', undefined])('does not resume a session with workspace %s', async (listedWorkspace) => {
    const agent = new KiroProvider().setup({ name: 'planner' });
    const sessionId = 'sess_existing';
    mockSpawnSuccess(JSON.stringify([{
      cwd: listedWorkspace === undefined ? undefined : join(testDir, listedWorkspace),
      sessions: [{ sessionId, source: 'v3' }],
    }]));

    const result = await agent.call('inspect the workspace', { cwd: testDir, sessionId });

    expect(result).toMatchObject({
      status: 'error',
      error: expect.stringContaining('could not be verified in the current workspace. Start a new session.'),
      failureCategory: AGENT_FAILURE_CATEGORIES.SESSION_VERIFICATION_FAILED,
      sessionId,
    });
    expect(mockSpawn).toHaveBeenCalledExactlyOnceWith('kiro-cli', ['chat', '--list-sessions', '--format', 'json'],
      expect.objectContaining({ cwd: testDir }));
  });

  it.each(['invalid JSON', '{}', '[{"sessions":[{}]}]'])('keeps the session ID after malformed session list output %s', async (stdout) => {
    const agent = new KiroProvider().setup({ name: 'planner' });
    const sessionId = 'sess_existing';
    mockSpawnSuccess(stdout);

    const result = await agent.call('continue the conversation', { cwd: testDir, sessionId });

    expect(result).toMatchObject({
      status: 'error',
      error: expect.stringContaining('Kiro session lookup failed. Retry the turn.'),
      failureCategory: AGENT_FAILURE_CATEGORIES.SESSION_VERIFICATION_FAILED,
      sessionId,
    });
    expect(mockSpawn).toHaveBeenCalledExactlyOnceWith('kiro-cli', ['chat', '--list-sessions', '--format', 'json'],
      expect.objectContaining({ cwd: testDir }));
  });

  it('reports a session lookup timeout and can resume the same session on the next attempt', async () => {
    vi.useFakeTimers();
    const sessionId = 'sess_existing';
    const child = createMockChildProcess();
    child.kill.mockImplementation((signal) => {
      queueMicrotask(() => child.emit('close', null, signal));
      return true;
    });
    mockSpawn.mockReturnValueOnce(child).mockImplementationOnce(successfulSpawn(JSON.stringify([
      { cwd: testDir, sessions: [{ sessionId, source: 'v3' }] },
    ])));
    mockSpawnSuccess('continued');
    const agent = new KiroProvider().setup({ name: 'planner' });

    const pending = agent.call('continue the conversation', { cwd: testDir, sessionId });
    await vi.advanceTimersByTimeAsync(10_000);

    expect(await pending).toMatchObject({
      status: 'error',
      error: expect.stringMatching(/Retry the turn.*timed out/),
      failureCategory: AGENT_FAILURE_CATEGORIES.SESSION_VERIFICATION_FAILED,
      sessionId,
    });
    expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
    expect(mockSpawn).toHaveBeenCalledTimes(1);

    expect(await agent.call('try again', { cwd: testDir, sessionId })).toMatchObject({
      status: 'done', content: 'continued', sessionId,
    });
    expect(mockSpawn).toHaveBeenNthCalledWith(2, 'kiro-cli', ['chat', '--list-sessions', '--format', 'json'],
      expect.objectContaining({ cwd: testDir }));
    expect(mockSpawn).toHaveBeenNthCalledWith(3, 'kiro-cli', expect.arrayContaining(['--resume-id', sessionId]),
      expect.objectContaining({ cwd: testDir }));
  });

  it('starts the resumed turn in the verified workspace if the original link changes', async () => {
    const alias = join(testDir, 'alias');
    const workspace = join(testDir, 'workspace');
    const other = join(testDir, 'other');
    mkdirSync(workspace);
    mkdirSync(other);
    symlinkSync(workspace, alias, 'junction');
    vi.stubEnv('TAKT_KIRO_TRUSTED_WORKSPACES', JSON.stringify([workspace, other]));
    const sessionId = 'sess_existing';
    mockSpawn.mockImplementationOnce(() => {
      rmSync(alias);
      symlinkSync(other, alias, 'junction');
      return successfulSpawn(JSON.stringify([{ cwd: workspace, sessions: [{ sessionId, source: 'v3' }] }]))();
    });
    mockSpawnSuccess('continued');

    const agent = new KiroProvider().setup({ name: 'planner' });
    const result = await agent.call('continue the conversation', { cwd: alias, sessionId });

    expect(result).toMatchObject({ status: 'done', content: 'continued', sessionId });
    expect(mockSpawn).toHaveBeenCalledTimes(2);
    expect(mockSpawn).toHaveBeenNthCalledWith(1, 'kiro-cli', ['chat', '--list-sessions', '--format', 'json'],
      expect.objectContaining({ cwd: workspace }));
    expect(mockSpawn).toHaveBeenNthCalledWith(2, 'kiro-cli', expect.arrayContaining(['--resume-id', sessionId]),
      expect.objectContaining({ cwd: workspace }));
  });

  it('refuses to resume when the verified path itself now points to another workspace', async () => {
    const workspace = join(testDir, 'workspace');
    const other = join(testDir, 'other');
    mkdirSync(workspace);
    mkdirSync(other);
    vi.stubEnv('TAKT_KIRO_TRUSTED_WORKSPACES', JSON.stringify([workspace, other]));
    const sessionId = 'sess_existing';
    mockSpawn.mockImplementationOnce(() => {
      renameSync(workspace, join(testDir, 'moved'));
      symlinkSync(other, workspace, 'junction');
      return successfulSpawn(JSON.stringify([{ cwd: workspace, sessions: [{ sessionId, source: 'v3' }] }]))();
    });

    const agent = new KiroProvider().setup({ name: 'planner' });
    const result = await agent.call('continue the conversation', { cwd: workspace, sessionId });

    expect(result).toMatchObject({
      status: 'error',
      error: 'The verified Kiro workspace has changed. Retry the turn.',
      failureCategory: AGENT_FAILURE_CATEGORIES.SESSION_VERIFICATION_FAILED,
      sessionId,
    });
    expect(mockSpawn).toHaveBeenCalledExactlyOnceWith('kiro-cli', ['chat', '--list-sessions', '--format', 'json'],
      expect.objectContaining({ cwd: workspace }));
  });

  it('Given Kiro global config, When provider agent calls real client, Then resolved key and path reach spawn', async () => {
    const kiroCliPath = join(testDir, 'kiro-cli');
    writeFileSync(kiroCliPath, '#!/bin/sh\necho kiro\n', 'utf-8');
    chmodSync(kiroCliPath, 0o755);
    writeFileSync(
      join(taktDir, 'config.yaml'),
      [
        'language: en',
        'provider: kiro',
        `kiro_cli_path: ${kiroCliPath}`,
        'kiro_api_key: kiro-chain-key',
      ].join('\n'),
      'utf-8',
    );
    const sessionId = 'sess_chain';
    mockSpawn.mockImplementationOnce(successfulSpawn(JSON.stringify([
      { cwd: testDir, sessions: [{ sessionId, source: 'v3' }] },
    ])));
    mockSpawnSuccess('chain ok');

    const provider = new KiroProvider();
    const agent = provider.setup({
      name: 'coder',
      systemPrompt: 'System instructions',
    });

    const result = await agent.call('implement & verify | summarize', {
      cwd: testDir,
      permissionMode: 'edit',
      sessionId,
    });

    expect(result.status).toBe('done');
    expect(result.content).toBe('chain ok');

    expect(mockSpawn).toHaveBeenCalledTimes(2);
    expect(mockSpawn).toHaveBeenNthCalledWith(1, kiroCliPath, ['chat', '--list-sessions', '--format', 'json'],
      expect.objectContaining({ cwd: testDir }));
    const [command, args, options] = mockSpawn.mock.calls[1] as [
      string,
      string[],
      { cwd?: string; env?: NodeJS.ProcessEnv; shell?: boolean },
    ];
    const child = mockSpawn.mock.results[1]?.value as MockChildProcess;
    expect(command).toBe(kiroCliPath);
    expect(args).toEqual([
      'chat',
      '--no-interactive',
      '--agent-engine',
      'v3',
      '--output-format',
      'stream-json',
      '--trust-tools=read_file,list_directory,file_search,grep_search,fs_write,fs_append,str_replace,run_command,execute_pwsh,execute_bash',
      '--resume-id',
      sessionId,
    ]);
    expect(options.cwd).toBe(testDir);
    expect(options.env?.KIRO_API_KEY).toBe('kiro-chain-key');
    expect(options.shell).toBeUndefined();
    expect(child.stdin.write).toHaveBeenCalledWith('System instructions\n\nimplement & verify | summarize');
    expect(child.stdin.end).toHaveBeenCalledWith();
  });

  it('Given providerOptions.kiro.agent, When provider agent calls real client, Then --agent reaches spawn args', async () => {
    writeFileSync(
      join(taktDir, 'config.yaml'),
      [
        'language: en',
        'provider: kiro',
      ].join('\n'),
      'utf-8',
    );
    mockSpawnSuccess('agent ok');

    const provider = new KiroProvider();
    const agent = provider.setup({ name: 'planner' });

    const result = await agent.call('plan the feature', {
      cwd: testDir,
      permissionMode: 'readonly',
      providerOptions: {
        kiro: { agent: 'planner-agent' },
      },
    });

    expect(result.status).toBe('done');
    expect(result.content).toBe('agent ok');

    const [, args] = mockSpawn.mock.calls[0] as [string, string[]];
    const agentFlagIndex = args.indexOf('--agent');
    expect(agentFlagIndex).toBeGreaterThanOrEqual(0);
    expect(args[agentFlagIndex + 1]).toBe('planner-agent');
    const child = mockSpawn.mock.results[0]?.value as MockChildProcess;
    expect(child.stdin.write).toHaveBeenCalledWith('plan the feature');
  });

  it('Given no session ID, When provider agent calls the real client and succeeds, Then takes the session ID from the stream-json output in a single spawn (issue #781)', async () => {
    const kiroCliPath = join(testDir, 'kiro-cli');
    writeFileSync(kiroCliPath, '#!/bin/sh\necho kiro\n', 'utf-8');
    chmodSync(kiroCliPath, 0o755);
    writeFileSync(
      join(taktDir, 'config.yaml'),
      [
        'language: en',
        'provider: kiro',
        `kiro_cli_path: ${kiroCliPath}`,
      ].join('\n'),
      'utf-8',
    );

    const sessionId = 'sess_123e4567-e89b-12d3-a456-426614174000';
    mockSpawn.mockImplementationOnce(() => {
      const child = createMockChildProcess();
      queueMicrotask(() => {
        child.stdout.emit('data', Buffer.from([
          JSON.stringify({ type: 'sessionUpdate', data: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'turn one result' } } } }),
          JSON.stringify({ type: 'runFinished', data: { sessionId, status: 'success' } }),
          '',
        ].join('\n'), 'utf-8'));
        child.emit('close', 0, null);
      });
      return child;
    });

    const provider = new KiroProvider();
    const agent = provider.setup({ name: 'coder' });

    const result = await agent.call('implement feature', {
      cwd: testDir,
      permissionMode: 'edit',
    });

    expect(result.status).toBe('done');
    expect(result.content).toBe('turn one result');
    expect(result.sessionId).toBe(sessionId);
    expect(mockSpawn).toHaveBeenCalledTimes(1);
  });

  it.each([
    { title: 'Write File', kind: 'edit', toolResult: 'written' },
    { title: 'Read File', kind: 'read', toolResult: 'File content mentions Write File' },
  ])('reports only observed $title events in the next CLI prompt after compaction without an answer', async ({
    title, kind, toolResult,
  }) => {
    const instruction = 'Inspect the current report and finish the requested work.';
    const sessionId = 'sess_compacted';
    const toolCallId = 'tc-before-compaction';
    const stdout = [
      { type: 'runStarted', data: { sessionId, engine: 'v3' } },
      ...[
        { sessionUpdate: 'tool_call', toolCallId, title, kind, rawInput: { path: 'report.md' } },
        { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', rawOutput: { message: toolResult } },
        {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'The context window has overflowed, summarizing the history...' },
        },
      ].map((update) => ({ type: 'sessionUpdate', data: { sessionId, update } })),
    ].map((event) => JSON.stringify(event)).join('\n') + '\n';
    const followUpText = 'Finished the requested work.';
    const retry = vi.fn(successfulSpawn(followUpText));
    mockSpawn.mockImplementationOnce(successfulSpawn(stdout)).mockImplementationOnce(retry);
    const recordSupersededAttempt = vi.fn<(response: AgentResponse) => void>();

    const result = await runPhase1WithEmptyRecovery({
      instruction,
      initialSessionId: undefined,
      discardSession: vi.fn(),
      recordSupersededAttempt,
      execute: (attempt, observe) => runAgent(undefined, attempt.instruction, {
        cwd: testDir,
        projectCwd: testDir,
        resolvedProvider: 'kiro',
        language: 'en',
        executionPhase: 1,
        sessionId: attempt.sessionId,
        onStream: observe,
        progressNotes: {
          reportDir: join(taktDir, 'reports'), task: instruction,
          stepName: 'implement', definition: instruction, bindsSourceRevision: false,
        },
      }, attempt.recoveryContext),
    });

    expect(recordSupersededAttempt).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ status: 'error' }),
      expect.objectContaining({ reason: 'initial' }),
    );
    const failureReason = recordSupersededAttempt.mock.calls[0]?.[0].error;
    expect(failureReason).toMatch(/\S/);
    expect(result.response).toMatchObject({ status: 'done', content: followUpText });
    expect(mockSpawn).toHaveBeenCalledTimes(2);
    const [, retryArgs] = mockSpawn.mock.calls[1] as [string, string[]];
    expect(retryArgs).not.toContain('--resume-id');
    const stdinWrite = retry.mock.results[0]?.value.stdin.write;
    expect(stdinWrite).toHaveBeenCalledTimes(1);
    const prompt = stdinWrite?.mock.calls[0]?.[0] as string;
    expectRecoveryPrompt(prompt, instruction, failureReason, title);
  });

  it('Given a V2-store UUID session ID, When provider agent calls the real client, Then spawns kiro-cli without --resume-id', async () => {
    writeFileSync(
      join(taktDir, 'config.yaml'),
      [
        'language: en',
        'provider: kiro',
      ].join('\n'),
      'utf-8',
    );
    mockSpawnSuccess('v2 migration ok');

    const provider = new KiroProvider();
    const agent = provider.setup({ name: 'coder' });
    const v2SessionId = '123e4567-e89b-12d3-a456-426614174000';

    const result = await agent.call('implement', {
      cwd: testDir,
      permissionMode: 'readonly',
      sessionId: v2SessionId,
    });

    expect(result.status).toBe('done');
    expect(mockSpawn).toHaveBeenCalledTimes(1);
    const [, args] = mockSpawn.mock.calls[0] as [string, string[]];
    expect(args).not.toContain('--resume-id');
    expect(args).not.toContain(v2SessionId);
  });

  it('Given no providerOptions, When provider agent calls real client, Then spawn args have no --agent flag', async () => {
    writeFileSync(
      join(taktDir, 'config.yaml'),
      [
        'language: en',
        'provider: kiro',
      ].join('\n'),
      'utf-8',
    );
    mockSpawnSuccess('default agent ok');

    const provider = new KiroProvider();
    const agent = provider.setup({ name: 'coder' });

    const result = await agent.call('implement', {
      cwd: testDir,
      permissionMode: 'readonly',
    });

    expect(result.status).toBe('done');
    const [, args] = mockSpawn.mock.calls[0] as [string, string[]];
    expect(args).not.toContain('--agent');
  });

  it('Given a resolved model, When provider agent calls real client, Then --model reaches spawn args', async () => {
    writeFileSync(
      join(taktDir, 'config.yaml'),
      [
        'language: en',
        'provider: kiro',
      ].join('\n'),
      'utf-8',
    );
    mockSpawnSuccess('model ok');

    const provider = new KiroProvider();
    const agent = provider.setup({ name: 'coder' });

    const result = await agent.call('implement', {
      cwd: testDir,
      permissionMode: 'readonly',
      model: 'claude-3-opus',
    });

    expect(result.status).toBe('done');
    const [, args] = mockSpawn.mock.calls[0] as [string, string[]];
    const modelFlagIndex = args.indexOf('--model');
    expect(modelFlagIndex).toBeGreaterThanOrEqual(0);
    expect(args[modelFlagIndex + 1]).toBe('claude-3-opus');
  });

  it('Given no model, When provider agent calls real client, Then spawn args have no --model flag', async () => {
    writeFileSync(
      join(taktDir, 'config.yaml'),
      [
        'language: en',
        'provider: kiro',
      ].join('\n'),
      'utf-8',
    );
    mockSpawnSuccess('no model ok');

    const provider = new KiroProvider();
    const agent = provider.setup({ name: 'coder' });

    const result = await agent.call('implement', {
      cwd: testDir,
      permissionMode: 'readonly',
    });

    expect(result.status).toBe('done');
    const [, args] = mockSpawn.mock.calls[0] as [string, string[]];
    expect(args).not.toContain('--model');
  });
});
