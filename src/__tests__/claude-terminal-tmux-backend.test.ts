import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  mockExecFile,
  mockSpawn,
} = vi.hoisted(() => ({
  mockExecFile: vi.fn(),
  mockSpawn: vi.fn(),
}));

vi.mock('node:child_process', () => ({
  execFile: mockExecFile,
  spawn: mockSpawn,
}));

import { TmuxTerminalBackend } from '../infra/claude-terminal/tmux-backend.js';
import { enterCentralExecution } from '../shared/utils/child-process-env.js';

function mockExecFileSuccess(): void {
  let captureCount = 0;
  mockExecFile.mockImplementation((_file, _args, _options, callback) => {
    if (_args[0] === 'capture-pane') {
      captureCount += 1;
      const stdout = captureCount === 1 ? '❯' : `pane-${captureCount}`;
      callback(null, { stdout, stderr: '' });
      return;
    }
    callback(null, { stdout: '', stderr: '' });
  });
}

function createExecFileError(message: string, code: number, stderr: string): Error & { code: number; stderr: string } {
  return Object.assign(new Error(message), { code, stderr });
}

function createSpawnChild(
  stdinWrites: string[],
  exitCode: number,
  stderrText: string,
  streamError?: { stream: 'stdin' | 'stderr'; error: Error },
) {
  const child = new EventEmitter() as EventEmitter & {
    stderr: EventEmitter & { setEncoding: ReturnType<typeof vi.fn> };
    stdin: EventEmitter & { end: ReturnType<typeof vi.fn> };
    kill: ReturnType<typeof vi.fn>;
  };
  const stderr = new EventEmitter() as EventEmitter & { setEncoding: ReturnType<typeof vi.fn> };
  const stdin = new EventEmitter() as EventEmitter & { end: ReturnType<typeof vi.fn> };
  stderr.setEncoding = vi.fn();
  child.stderr = stderr;
  child.kill = vi.fn(() => true);
  child.stdin = stdin;
  stdin.end = vi.fn((text: string) => {
    stdinWrites.push(text);
    if (stderrText.length > 0) {
      stderr.emit('data', stderrText);
    }
    if (streamError?.stream === 'stdin') {
      stdin.emit('error', streamError.error);
    } else if (streamError?.stream === 'stderr') {
      stderr.emit('error', streamError.error);
    }
    queueMicrotask(() => child.emit('close', exitCode));
  });
  return child;
}

function getNonCaptureTmuxArgs(): unknown[] {
  return mockExecFile.mock.calls
    .map((call) => call[1])
    .filter((args) => args[0] !== 'capture-pane');
}

describe('TmuxTerminalBackend', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockExecFileSuccess();
    mockSpawn.mockImplementation(() => createSpawnChild([], 0, ''));
  });

  it('Given terminal start options, When start is called, Then tmux new-session receives cwd and Claude command', async () => {
    const backend = new TmuxTerminalBackend();

    const session = await backend.start({
      cwd: '/tmp/worktree',
      backend: 'tmux',
      command: {
        executable: 'claude',
        args: ['--model', 'opus'],
      },
    });

    expect(session.name).toMatch(/^takt-claude-terminal-/);
    expect(mockExecFile).toHaveBeenCalledWith(
      'tmux',
      [
        'new-session',
        '-d',
        '-s',
        session.name,
        '-c',
        '/tmp/worktree',
        '/usr/bin/env', '-u', 'TAKT_SLACK_APP_TOKEN', '-u', 'TAKT_SLACK_BOT_TOKEN',
        'claude',
        '--model',
        'opus',
      ],
      {
        cwd: '/tmp/worktree',
        encoding: 'utf-8',
        maxBuffer: 1024 * 1024 * 4,
        env: expect.any(Object),
      },
      expect.any(Function),
    );
  });

  it('Given childProcessEnv, When start is called, Then tmux new-session receives nested observability env args', async () => {
    const backend = new TmuxTerminalBackend();
    const previousTaktObservability = process.env.TAKT_OBSERVABILITY;
    const previousOtlpEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    process.env.TAKT_OBSERVABILITY = '{"enabled":false}';
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'https://ambient.example.test';

    try {
      await backend.start({
        cwd: '/tmp/worktree',
        backend: 'tmux',
        command: {
          executable: 'claude',
          args: [],
        },
        childProcessEnv: {
          TAKT_OBSERVABILITY: '{"enabled":true}',
          OTEL_EXPORTER_OTLP_ENDPOINT: 'https://collector.example.test',
          OTEL_EXPORTER_OTLP_HEADERS: 'authorization=Bearer secret',
          OTEL_EXPORTER_OTLP_CLIENT_KEY: '/tmp/client.key',
        },
      });

      const newSessionArgs = mockExecFile.mock.calls[0]?.[1];
      expect(newSessionArgs).toEqual([
        'new-session',
        '-d',
        '-s',
        expect.stringMatching(/^takt-claude-terminal-/),
        '-c',
        '/tmp/worktree',
        '-e',
        'TAKT_OBSERVABILITY={"enabled":true}',
        '-e',
        'OTEL_EXPORTER_OTLP_ENDPOINT=https://collector.example.test',
        '/usr/bin/env', '-u', 'TAKT_SLACK_APP_TOKEN', '-u', 'TAKT_SLACK_BOT_TOKEN',
        'claude',
      ]);
      expect(newSessionArgs).not.toContain('TAKT_OBSERVABILITY={"enabled":false}');
      expect(newSessionArgs).not.toContain('OTEL_EXPORTER_OTLP_ENDPOINT=https://ambient.example.test');
      expect(newSessionArgs).not.toContain('OTEL_EXPORTER_OTLP_HEADERS=authorization=Bearer secret');
      expect(newSessionArgs).not.toContain('OTEL_EXPORTER_OTLP_CLIENT_KEY=/tmp/client.key');
    } finally {
      if (previousTaktObservability === undefined) {
        delete process.env.TAKT_OBSERVABILITY;
      } else {
        process.env.TAKT_OBSERVABILITY = previousTaktObservability;
      }
      if (previousOtlpEndpoint === undefined) {
        delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
      } else {
        process.env.OTEL_EXPORTER_OTLP_ENDPOINT = previousOtlpEndpoint;
      }
    }
  });

  it.each(['missing', 'other-id', 'history', 'generic', 'normal-exit'] as const)('checks only the complete failed startup diagnostic before sending input (%s)', async (kind) => {
    const backend = new TmuxTerminalBackend();
    const session = await backend.start({ cwd: '/tmp/project', backend: 'tmux', resumeSessionId: 'saved-session',
      command: { executable: 'claude', args: ['--resume', 'saved-session'] } });
    const launch = mockExecFile.mock.calls[0]![1] as string[];
    expect(launch.slice(-3)).toEqual(['claude', '--resume', 'saved-session']);
    const diagnostic = kind === 'other-id' ? 'No conversation found with session ID: another-session'
      : kind === 'history' ? 'Assistant history\nNo conversation found with session ID: saved-session'
        : kind === 'generic' ? 'Authentication failed' : 'No conversation found with session ID: saved-session';
    mockExecFile.mockImplementation((_file, args, _options, callback) => {
      callback(null, { stdout: args[0] === 'display-message' ? (kind === 'normal-exit' ? '1:0' : '1:1') : diagnostic, stderr: '' });
    });
    const attempt = backend.pasteText(session, 'continue');
    if (kind === 'missing') await expect(attempt).rejects.toMatchObject({ failureCategory: 'session_continuation_unsupported' });
    else await expect(attempt).rejects.not.toHaveProperty('failureCategory', 'session_continuation_unsupported');
    expect(mockSpawn).not.toHaveBeenCalled();
    expect(mockExecFile.mock.calls.some((call) => call[1][0] === 'send-keys')).toBe(false);
    await backend.stop(session);
  });

  it('does not treat the diagnostic in a running resumed pane as a rejection, or inspect it after input', async () => {
    const backend = new TmuxTerminalBackend();
    const session = await backend.start({ cwd: '/tmp/project', backend: 'tmux', resumeSessionId: 'saved-session',
      command: { executable: 'claude', args: ['--resume', 'saved-session'] } });
    let captures = 0;
    mockExecFile.mockImplementation((_file, args, _options, callback) => {
      callback(null, { stdout: args[0] === 'display-message' ? '0:' : args[0] === 'capture-pane'
        ? (++captures % 3 === 0 ? 'prompt pasted' : 'No conversation found with session ID: saved-session\n❯') : '', stderr: '' });
    });
    await backend.pasteText(session, 'first');
    const checks = mockExecFile.mock.calls.filter((call) => call[1][0] === 'display-message').length;
    await backend.pasteText(session, 'second');
    expect(mockExecFile.mock.calls.filter((call) => call[1][0] === 'display-message')).toHaveLength(checks);
    expect(mockSpawn).toHaveBeenCalledTimes(2);
    await backend.stop(session);
  });

  it('Given prompt text, When pasteText is called, Then tmux waits for prompt and submits pasted text', async () => {
    const backend = new TmuxTerminalBackend();
    const stdinWrites: string[] = [];
    mockSpawn.mockImplementation(() => createSpawnChild(stdinWrites, 0, ''));

    await backend.pasteText({ id: 'tmux-session', name: 'takt-session' }, 'implement task');

    expect(mockSpawn).toHaveBeenCalledWith('tmux', ['load-buffer', '-b', 'takt-session-prompt', '-'], {
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    expect(stdinWrites).toEqual(['implement task']);
    expect(mockExecFile.mock.calls.map((call) => call[1][0])).toEqual([
      'capture-pane',
      'capture-pane',
      'paste-buffer',
      'capture-pane',
      'send-keys',
      'delete-buffer',
    ]);
    expect(getNonCaptureTmuxArgs()).toEqual([
      ['paste-buffer', '-p', '-b', 'takt-session-prompt', '-t', 'takt-session'],
      ['send-keys', '-t', 'takt-session', 'Enter'],
      ['delete-buffer', '-b', 'takt-session-prompt'],
    ]);
  });

  it('cleans up the buffer without submitting when the resume is discarded during paste', async () => {
    const backend = new TmuxTerminalBackend();
    const discarded = new Error('discarded before input confirmation');
    const validate = vi.fn().mockImplementationOnce(() => undefined).mockImplementationOnce(() => { throw discarded; });
    const markDispatched = vi.fn();
    mockSpawn.mockImplementation(() => createSpawnChild([], 0, ''));
    await expect(backend.pasteText({ id: 'tmux-session', name: 'takt-session' }, 'prompt', {
      validate, markDispatched,
    })).rejects.toBe(discarded);
    expect(getNonCaptureTmuxArgs()).toEqual([
      ['paste-buffer', '-p', '-b', 'takt-session-prompt', '-t', 'takt-session'],
      ['delete-buffer', '-b', 'takt-session-prompt'],
    ]);
    expect(markDispatched).not.toHaveBeenCalled();
  });

  it('Given central execution, When the tmux buffer child starts, Then ownership environment is stripped', async () => {
    const backend = new TmuxTerminalBackend();
    const previousConfig = process.env.TAKT_CONFIG_DIR;
    const previousOwnerToken = process.env.TAKT_CENTRAL_OWNER_TOKEN;
    process.env.TAKT_CONFIG_DIR = '/private/central-config';
    process.env.TAKT_CENTRAL_OWNER_TOKEN = 'secret-owner-token';
    const leaveCentralExecution = enterCentralExecution();
    try {
      await backend.pasteText({ id: 'tmux-session', name: 'takt-session' }, 'implement task');
    } finally {
      leaveCentralExecution();
      if (previousConfig === undefined) delete process.env.TAKT_CONFIG_DIR;
      else process.env.TAKT_CONFIG_DIR = previousConfig;
      if (previousOwnerToken === undefined) delete process.env.TAKT_CENTRAL_OWNER_TOKEN;
      else process.env.TAKT_CENTRAL_OWNER_TOKEN = previousOwnerToken;
    }

    const spawnOptions = mockSpawn.mock.calls[0]?.[2] as { env?: NodeJS.ProcessEnv } | undefined;
    expect(spawnOptions?.env?.TAKT_CONFIG_DIR).toBeUndefined();
    expect(spawnOptions?.env?.TAKT_CENTRAL_OWNER_TOKEN).toBeUndefined();
  });

  it('Given a tmux stdio error, When pasteText is called, Then the stream failure is returned and the child is terminated', async () => {
    const backend = new TmuxTerminalBackend();
    const stdinWrites: string[] = [];
    const childError = new Error('tmux pipe closed');
    let child: ReturnType<typeof createSpawnChild> | undefined;
    mockSpawn.mockImplementation(() => {
      child = createSpawnChild(stdinWrites, 0, '', { stream: 'stderr', error: childError });
      return child;
    });

    await expect(backend.pasteText({ id: 'tmux-session', name: 'takt-session' }, 'implement task'))
      .rejects.toThrow('tmux stderr stream error: tmux pipe closed');

    expect(child?.kill).toHaveBeenCalledOnce();
  });

  it('Given Claude pane is still busy, When pasteText is called, Then prompt is not pasted until input is ready', async () => {
    const backend = new TmuxTerminalBackend();
    const stdinWrites: string[] = [];
    const capturedPanes = [
      'Running tool...',
      'Thinking...',
      'Ready\n❯\n? for shortcuts',
      'Ready\n❯\n? for shortcuts',
      'prompt entered',
    ];
    mockSpawn.mockImplementation(() => createSpawnChild(stdinWrites, 0, ''));
    mockExecFile.mockImplementation((_file, args, _options, callback) => {
      if (args[0] === 'capture-pane') {
        callback(null, { stdout: capturedPanes.shift() ?? 'prompt entered', stderr: '' });
        return;
      }
      callback(null, { stdout: '', stderr: '' });
    });

    await backend.pasteText({ id: 'tmux-session', name: 'takt-session' }, 'implement task');

    expect(stdinWrites).toEqual(['implement task']);
    expect(mockExecFile.mock.calls.map((call) => call[1][0])).toEqual([
      'capture-pane',
      'capture-pane',
      'capture-pane',
      'capture-pane',
      'paste-buffer',
      'capture-pane',
      'send-keys',
      'delete-buffer',
    ]);
  });

  it('Given old busy output remains in pane history, When tail prompt is ready, Then prompt is pasted', async () => {
    const backend = new TmuxTerminalBackend();
    const stdinWrites: string[] = [];
    const readyPaneWithHistory = [
      'Running tool...',
      'Tool completed',
      'Ready',
      '❯',
      '? for shortcuts',
    ].join('\n');
    const capturedPanes = [
      readyPaneWithHistory,
      readyPaneWithHistory,
      'implement task',
    ];
    mockSpawn.mockImplementation(() => createSpawnChild(stdinWrites, 0, ''));
    mockExecFile.mockImplementation((_file, args, _options, callback) => {
      if (args[0] === 'capture-pane') {
        callback(null, { stdout: capturedPanes.shift() ?? 'implement task', stderr: '' });
        return;
      }
      callback(null, { stdout: '', stderr: '' });
    });

    await backend.pasteText({ id: 'tmux-session', name: 'takt-session' }, 'implement task');

    expect(stdinWrites).toEqual(['implement task']);
    expect(mockExecFile.mock.calls.map((call) => call[1][0])).toEqual([
      'capture-pane',
      'capture-pane',
      'paste-buffer',
      'capture-pane',
      'send-keys',
      'delete-buffer',
    ]);
  });

  it('Given Claude trust dialog with numbered menu, When pasteText is called, Then trust dialog is not treated as ready and prompt is only pasted after transition to real input', async () => {
    const backend = new TmuxTerminalBackend();
    const stdinWrites: string[] = [];
    const trustDialogPane = [
      '────────────────────────────────────────',
      '❯ 1. Yes, I trust this folder',
      '  2. No, exit',
    ].join('\n');
    const realReadyPane = [
      '────────────────────────────────────────',
      '❯ Try "refactor routing.ts"',
      '────────────────────────────────────────',
    ].join('\n');
    const capturedPanes = [
      trustDialogPane,
      trustDialogPane,
      realReadyPane,
      realReadyPane,
      'pasted prompt',
    ];
    mockSpawn.mockImplementation(() => createSpawnChild(stdinWrites, 0, ''));
    mockExecFile.mockImplementation((_file, args, _options, callback) => {
      if (args[0] === 'capture-pane') {
        callback(null, { stdout: capturedPanes.shift() ?? 'pasted prompt', stderr: '' });
        return;
      }
      callback(null, { stdout: '', stderr: '' });
    });

    await backend.pasteText({ id: 'tmux-session', name: 'takt-session' }, 'implement task');

    expect(stdinWrites).toEqual(['implement task']);
    expect(mockExecFile.mock.calls.map((call) => call[1][0])).toEqual([
      'capture-pane',
      'capture-pane',
      'capture-pane',
      'capture-pane',
      'paste-buffer',
      'capture-pane',
      'send-keys',
      'delete-buffer',
    ]);
  });

  it('Given Claude v2.1 pane with placeholder hint after prompt char, When pasteText is called, Then prompt is detected as ready', async () => {
    const backend = new TmuxTerminalBackend();
    const stdinWrites: string[] = [];
    const v21ReadyPane = [
      '────────────────────────────────────────',
      '❯ Try "refactor routing.ts"',
      '────────────────────────────────────────',
      '  ⏵⏵ auto mode on · ◉ xhigh · /effort',
    ].join('\n');
    const capturedPanes = [
      v21ReadyPane,
      v21ReadyPane,
      'implement task',
    ];
    mockSpawn.mockImplementation(() => createSpawnChild(stdinWrites, 0, ''));
    mockExecFile.mockImplementation((_file, args, _options, callback) => {
      if (args[0] === 'capture-pane') {
        callback(null, { stdout: capturedPanes.shift() ?? 'implement task', stderr: '' });
        return;
      }
      callback(null, { stdout: '', stderr: '' });
    });

    await backend.pasteText({ id: 'tmux-session', name: 'takt-session' }, 'implement task');

    expect(stdinWrites).toEqual(['implement task']);
    expect(mockExecFile.mock.calls.map((call) => call[1][0])).toEqual([
      'capture-pane',
      'capture-pane',
      'paste-buffer',
      'capture-pane',
      'send-keys',
      'delete-buffer',
    ]);
  });

  it('Given tmux paste-buffer fails after loading prompt, When pasteText rejects, Then tmux buffer is deleted', async () => {
    const backend = new TmuxTerminalBackend();
    const stdinWrites: string[] = [];
    let captureCount = 0;
    mockSpawn.mockImplementation(() => createSpawnChild(stdinWrites, 0, ''));
    mockExecFile.mockImplementation((_file, args, _options, callback) => {
      if (args[0] === 'capture-pane') {
        captureCount += 1;
        callback(null, { stdout: captureCount === 1 ? '❯' : `pane-${captureCount}`, stderr: '' });
        return;
      }
      if (args[0] === 'paste-buffer') {
        callback(createExecFileError('Command failed with sensitive argv', 1, 'tmux paste-buffer failed'));
        return;
      }
      callback(null, { stdout: '', stderr: '' });
    });

    await expect(backend.pasteText({ id: 'tmux-session', name: 'takt-session' }, 'secret prompt'))
      .rejects.toThrow(/paste-buffer failed/i);

    expect(stdinWrites).toEqual(['secret prompt']);
    expect(getNonCaptureTmuxArgs()).toEqual([
      ['paste-buffer', '-p', '-b', 'takt-session-prompt', '-t', 'takt-session'],
      ['delete-buffer', '-b', 'takt-session-prompt'],
    ]);
  });

  it('Given tmux send-keys fails after pasting prompt, When pasteText rejects, Then tmux buffer is deleted', async () => {
    const backend = new TmuxTerminalBackend();
    const stdinWrites: string[] = [];
    let captureCount = 0;
    mockSpawn.mockImplementation(() => createSpawnChild(stdinWrites, 0, ''));
    mockExecFile.mockImplementation((_file, args, _options, callback) => {
      if (args[0] === 'capture-pane') {
        captureCount += 1;
        callback(null, { stdout: captureCount === 1 ? '❯' : `pane-${captureCount}`, stderr: '' });
        return;
      }
      if (args[0] === 'send-keys') {
        callback(createExecFileError('Command failed with sensitive argv', 1, 'tmux send-keys failed'));
        return;
      }
      callback(null, { stdout: '', stderr: '' });
    });

    await expect(backend.pasteText({ id: 'tmux-session', name: 'takt-session' }, 'secret prompt'))
      .rejects.toThrow(/send-keys failed/i);

    expect(stdinWrites).toEqual(['secret prompt']);
    expect(getNonCaptureTmuxArgs()).toEqual([
      ['paste-buffer', '-p', '-b', 'takt-session-prompt', '-t', 'takt-session'],
      ['send-keys', '-t', 'takt-session', 'Enter'],
      ['delete-buffer', '-b', 'takt-session-prompt'],
    ]);
  });

  it('Given terminal session, When stop is called, Then tmux kill-session targets the session', async () => {
    const backend = new TmuxTerminalBackend();

    await backend.stop({ id: 'tmux-session', name: 'takt-session' });

    expect(mockExecFile).toHaveBeenCalledWith(
      'tmux',
      ['kill-session', '-t', 'takt-session'],
      {
        cwd: undefined,
        encoding: 'utf-8',
        maxBuffer: 1024 * 1024 * 4,
        env: expect.any(Object),
      },
      expect.any(Function),
    );
  });

  it('Given tmux executable is missing, When start is called, Then a clear provider error is thrown', async () => {
    const backend = new TmuxTerminalBackend();
    const enoent = Object.assign(new Error('spawn tmux ENOENT'), { code: 'ENOENT' });
    mockExecFile.mockImplementation((_file, _args, _options, callback) => {
      callback(enoent);
    });

    await expect(backend.start({
      cwd: '/tmp/worktree',
      backend: 'tmux',
      command: {
        executable: 'claude',
        args: [],
      },
    })).rejects.toThrow(/tmux command not found/i);
  });

  it('Given tmux start fails with sensitive Claude args in execFile error, When start rejects, Then error is sanitized', async () => {
    const backend = new TmuxTerminalBackend();
    const secretPrompt = 'do not leak this system prompt';
    mockExecFile.mockImplementation((_file, _args, _options, callback) => {
      callback(createExecFileError(
        `Command failed: tmux new-session claude --system-prompt ${secretPrompt}`,
        1,
        `tmux failed for claude --system-prompt ${secretPrompt}`,
      ));
    });

    let startError: unknown;
    try {
      await backend.start({
        cwd: '/tmp/worktree',
        backend: 'tmux',
        command: {
          executable: 'claude',
          args: ['--system-prompt', secretPrompt],
        },
      });
    } catch (error) {
      startError = error;
    }

    expect(startError).toBeInstanceOf(Error);
    const message = (startError as Error).message;
    expect(message).toMatch(/tmux command failed with code 1: tmux failed for claude --system-prompt \[redacted\]/i);
    expect(message).not.toContain(secretPrompt);
    expect(message).not.toContain('Command failed: tmux new-session');
    expect(mockExecFile).toHaveBeenCalledWith(
      'tmux',
      expect.arrayContaining(['--system-prompt', secretPrompt]),
      expect.any(Object),
      expect.any(Function),
    );
  });
});
