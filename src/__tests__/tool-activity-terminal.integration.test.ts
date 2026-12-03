import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { format, stripVTControlCharacters } from 'node:util';
import { Terminal } from '@xterm/headless';
import type { StreamCallback, StreamEvent } from '../shared/types/provider.js';
import type { ToolActivityDisplayMode } from '../shared/tool-activity/types.js';
import { StreamDisplay } from '../shared/ui/StreamDisplay.js';
import { statusLine } from '../shared/ui/StatusLine.js';
import { Spinner } from '../shared/ui/Spinner.js';
import { TaskPrefixWriter } from '../shared/ui/TaskPrefixWriter.js';
import { createPrefixedStreamHandler } from '../features/tasks/execute/outputFns.js';
import { ParallelLogger } from '../core/workflow/engine/parallel-logger.js';
import { emitToolResult, emitToolUse } from '../infra/opencode/OpenCodeStreamHandler.js';

interface TerminalAdapter {
  handler: StreamCallback;
  flush: () => void;
}

function start(id: string, tool: string, input: Record<string, unknown>): StreamEvent {
  return { type: 'tool_use', data: { id, tool, input } };
}

function finish(id: string, content: string, isError = false): StreamEvent {
  return { type: 'tool_result', data: { id, content, isError } };
}

const adapters: Array<{
  name: string;
  create: (write: (text: string) => void, mode?: ToolActivityDisplayMode, quiet?: boolean) => TerminalAdapter;
}> = [
  {
    name: 'StreamDisplay',
    create: (_write, mode, quiet = false) => {
      const display = new StreamDisplay('coder', quiet, undefined, mode);
      return { handler: display.createHandler(), flush: () => display.flush() };
    },
  },
  {
    name: 'task prefix',
    create: (writeFn, mode, quiet = false) => {
      const writer = new TaskPrefixWriter({ taskName: 'task', colorIndex: 0, writeFn });
      const handler = createPrefixedStreamHandler(writer, mode, quiet);
      return { handler, flush: () => { handler.flush(); writer.flush(); } };
    },
  },
  {
    name: 'parallel prefix',
    create: (writeFn, mode, quiet = false) => {
      const logger = new ParallelLogger({ subStepNames: ['coder'], writeFn, toolDisplayMode: mode, quiet });
      return { handler: logger.createStreamHandler('coder', 0), flush: () => logger.flush() };
    },
  },
];

describe.each(adapters)('$name non-interactive tool activity', ({ create }) => {
  let output: string[];
  let adapter: TerminalAdapter;
  let ttyDescriptor: PropertyDescriptor | undefined;

  const visible = (): string => output.join('').replace(/\x1b\[[0-9;]*m/g, '');
  const lines = (): string[] => visible().split('\n').filter(Boolean);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1000);
    ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
    Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: false });
    output = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      output.push(`${args.map(String).join(' ')}\n`);
    });
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      output.push(String(chunk));
      return true;
    });
    adapter = create((text) => output.push(text));
  });

  afterEach(() => {
    adapter.flush();
    statusLine.stop();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    if (ttyDescriptor) Object.defineProperty(process.stdout, 'isTTY', ttyDescriptor);
    else Reflect.deleteProperty(process.stdout, 'isTTY');
  });

  it('should log the command at start without waiting for completion', () => {
    adapter.handler(start('shell', 'Bash', { command: 'printf 日本語' }));

    expect(visible()).toContain('printf 日本語');
    expect(visible()).toMatch(/Bash|Ran/);
  });

  it.each([false, true])('should retain masked OpenCode completion text with isError=%s', (isError) => {
    const input = { command: 'printf ready', token: 'secret123' };
    for (const content of ['ready', 'secret123 ready']) {
      const id = content === 'ready' ? 'plain' : 'masked';
      emitToolUse(adapter.handler, 'bash', input, id, {});
      emitToolResult(adapter.handler, content, isError, input, id, 'bash', input);
    }
    adapter.flush();
    const results = lines().filter((line) => line.includes('│'));
    expect(results.some((line) => line.includes('[REDACTED] ready'))).toBe(true);
    expect(results.some((line) => /│ ready/u.test(line))).toBe(true);
    for (const line of results) expect(line).not.toMatch(/secret123|structured output omitted/u);
    expect(visible()).toContain(isError ? '✗' : '✓');
  });

  it.each(['ready secret123\n', 'ready sec\x1b[31mret123\x1b[0m\n'])('should sanitize normalized secrets in CI results %j', (content) => {
    adapter.handler(start('shell', 'Bash', { command: 'printf ready', token: 'secret123' }));
    adapter.handler(finish('shell', content));
    adapter.flush();
    const results = lines().filter((line) => line.includes('│'));
    expect(results.some((line) => line.includes('ready [REDACTED]'))).toBe(true);
    for (const line of results) expect(line).not.toMatch(/secret123|\x1b/u);
  });

  it.each([
    ['MCP', '{"content":[{"type":"text","text":"ready"}],"structured_content":null}', 'ready'],
    ['ANSI JSON', '\x1b[32m{"stdout":"ready secret123","api\\u005fkey":"secret123"}\x1b[0m', 'ready'],
    ['log', '[INFO] ready\n', '[INFO] ready'],
  ])('should display safe %s results through the real output adapter', (_name, content, expected) => {
    adapter.handler(start('shell', 'Bash', { command: 'printf tool-output' }));
    const event = finish('shell', content);
    const original = structuredClone(event);
    adapter.handler(event);
    adapter.flush();
    expect(visible()).toContain(expected);
    expect(visible()).not.toContain('secret123');
    expect(visible()).not.toContain('structured_content');
    expect(event).toEqual(original);
  });

  it('should safely flush split ANSI JSON through the real output adapter', () => {
    adapter.handler(start('shell', 'Bash', { command: 'printf tool-output' }));
    for (const chunk of ['\x1b[', '32m{"stdout":"ready secret', '123","api\\u005fkey":"secret123"}', '\x1b[0m']) {
      adapter.handler({ type: 'tool_output', data: { id: 'shell', tool: 'Bash', output: chunk } });
      expect(visible()).not.toContain('secret123');
    }
    adapter.flush();
    expect(visible()).toContain('ready');
    expect(visible()).toContain('[running]');
    expect(visible()).not.toContain('secret123');
    expect(visible()).not.toContain('api\\u005fkey');
  });

  it('should keep unknown tool names within the log budget', () => {
    adapter.handler(start('custom', 'Custom' + '日'.repeat(10_000), { query: 'safe-query' }));
    adapter.handler(finish('custom', 'safe-result'));
    adapter.flush();
    expect(visible()).toContain('safe-query');
    expect(visible()).toContain('safe-result');
    expect(visible()).toContain('[name truncated]');
    expect(Buffer.byteLength(visible())).toBeLessThan(2048);
  });

  it('should display the filePath emitted by the real OpenCode adapter', () => {
    emitToolUse(adapter.handler, 'read', { filePath: '日本語.ts' }, 'read-1', {});
    adapter.handler(finish('read-1', 'file-result'));
    adapter.flush();
    expect(visible()).toContain('日本語.ts');
    expect(visible()).toContain('Read');
    expect(visible()).toContain('file-result');
  });

  it('should flush observed output without inventing completion when no result arrives', () => {
    adapter.handler(start('shell', 'Bash', { command: 'printf pending' }));
    adapter.handler({ type: 'tool_output', data: { id: 'shell', tool: 'Bash', output: 'observed-while-running' } });
    adapter.flush();
    expect(visible()).toContain('observed-while-running');
    expect(visible()).toContain('[running]');
    expect(visible()).not.toMatch(/✓|success|成功/);
  });

  it('should not emit spinner frames or terminal erase sequences on non-TTY output', () => {
    statusLine.start('Running...');
    adapter.handler(start('shell', 'Bash', { command: 'printf 日本語' }));
    vi.advanceTimersByTime(240);
    adapter.handler(finish('shell', 'done'));
    adapter.handler({ type: 'thinking', data: { thinking: 'private-reasoning' } });
    vi.advanceTimersByTime(240);
    adapter.handler({ type: 'text', data: { text: '公開する応答\n' } });
    adapter.flush();
    statusLine.stop();

    expect(visible()).toContain('printf 日本語');
    expect(visible()).toContain('done');
    expect(visible()).toContain('公開する応答');
    for (const chunk of output) {
      expect(chunk).not.toMatch(/\r|\x1b\[(?:[0-9;]*[JKHf]|\?25[hl])|[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/u);
      expect(chunk).not.toContain('private-reasoning');
    }
  });

  it('should retain a full command and expanded result beyond the compact preview', () => {
    const command = `printf ${'日本語'.repeat(24)} command-end`;
    adapter.handler(start('shell', 'Bash', { command }));
    adapter.handler(finish('shell', 'first\nsecond\nthird\nfourth'));
    adapter.flush();

    expect(visible()).toContain(command);
    for (const result of ['first', 'second', 'third', 'fourth']) {
      expect(lines().some((line) => line.includes(result))).toBe(true);
    }
    expect(visible()).toMatch(/✓|success|成功/);
  });

  it('should report success and 250 ms for the tool started at time 1000', () => {
    adapter.handler(start('item_0', 'Bash', { command: 'printf done' }));
    vi.setSystemTime(1250);
    adapter.handler(finish('item_0', 'done'));
    adapter.flush();

    expect(visible()).toContain('done');
    expect(visible()).toMatch(/Bash|Ran/);
    expect(visible()).toMatch(/✓|success|成功/);
    expect(visible()).toMatch(/250\s*ms|0\.25\s*s|250\s*ミリ秒/);
  });

  it('should associate delayed failure with its own tool and preserve completion reception order', () => {
    adapter.handler(start('read-a', 'Read', { file_path: 'src/a.ts' }));
    adapter.handler(start('shell-b', 'Bash', { command: 'printf beta' }));
    adapter.handler(finish('shell-b', 'beta-result'));
    const beforeFailure = visible();

    adapter.handler(finish('read-a', 'alpha-result', true));
    adapter.flush();

    const delayedCompletion = visible().slice(beforeFailure.length);
    expect(beforeFailure).toContain('beta-result');
    expect(delayedCompletion).toContain('Read');
    expect(delayedCompletion).toContain('alpha-result');
    expect(delayedCompletion).toMatch(/✗|fail|失敗/i);
    expect(visible().indexOf('beta-result')).toBeLessThan(visible().indexOf('alpha-result'));
  });

  it('should report every ID in a batched completion without inventing separate results', () => {
    adapter.handler(start('read-a', 'Read', { file_path: 'src/a.ts' }));
    adapter.handler(start('shell-b', 'Bash', { command: 'printf beta' }));
    const beforeResult = visible();
    adapter.handler({
      type: 'tool_result',
      data: { id: 'read-a', completedToolIds: ['shell-b', 'read-a'], content: 'batch-result', isError: true },
    });
    adapter.flush();

    const completion = visible().slice(beforeResult.length);
    expect(completion).toContain('Read');
    expect(completion).toMatch(/Bash|Ran/);
    expect(completion).toContain('batch-result');
    expect(completion).toMatch(/✗|fail|失敗/i);
    expect(completion).not.toMatch(/✓|success|成功/);
  });

  it('should not change a failed execution to success on a later successful result', () => {
    adapter.handler(start('shell', 'Bash', { command: 'false' }));
    adapter.handler(finish('shell', 'original-result', true));
    const failureOutput = visible();
    expect(failureOutput).toContain('original-result');
    expect(failureOutput).toMatch(/✗|fail|失敗/i);

    adapter.handler(finish('shell', 'late-result'));
    adapter.flush();

    expect(visible().slice(failureOutput.length)).not.toMatch(/✓|success|成功/);
  });

  it('should keep response text visible and hidden thinking private between tool events', () => {
    adapter.handler(start('read', 'Read', { file_path: 'src/a.ts' }));
    adapter.handler({ type: 'thinking', data: { thinking: 'hidden-reasoning-first\nhidden-reasoning-second' } });
    adapter.handler({ type: 'text', data: { text: '回答本文\n' } });
    adapter.handler(finish('read', 'file-result'));
    adapter.flush();

    expect(visible()).toContain('回答本文');
    expect(visible()).toContain('file-result');
    for (const line of lines()) {
      expect(line).not.toContain('hidden-reasoning-first');
      expect(line).not.toContain('hidden-reasoning-second');
    }
  });

  it('should redact structured input and output at display time without modifying the events', () => {
    const use = start('shell', 'Bash', { command: 'printf ready', api_key: 'secret123' });
    const result = finish('shell', '{"stdout":"ready\\nsecret123","token":"secret456"}');
    const original = structuredClone([use, result]);

    adapter.handler(use);
    adapter.handler(result);
    adapter.flush();

    for (const line of lines()) {
      expect(line).not.toContain('secret123');
      expect(line).not.toContain('secret456');
    }
    expect(visible()).toContain('printf ready');
    expect(visible()).toContain('ready');
    expect([use, result]).toEqual(original);
  });

  it.each([
    '{"private_blob":{"text":"do-not-display"}}',
    '[{"token":"secret123"}]',
    '{"token":"secret123',
    '{"stdout":"ready","api\\u005fkey":"secret123"}',
  ])('should not fall back to displaying raw structured output: %s', (content) => {
    adapter.handler(start('shell', 'Bash', { command: 'printf ready' }));
    adapter.handler(finish('shell', content));
    adapter.flush();

    for (const line of lines()) {
      expect(line).not.toContain('do-not-display');
      expect(line).not.toContain('secret123');
      expect(line).not.toContain(content);
    }
    expect(visible()).toContain('printf ready');
  });

  it('should redact known secrets split across tool output chunks and neutralize terminal controls', () => {
    adapter.handler(start('shell', 'Bash', { command: 'printf ready', token: 'test-only-secret' }));
    adapter.handler({ type: 'tool_output', data: { id: 'shell', tool: 'Bash', output: 'ready test-only-' } });
    adapter.handler({ type: 'tool_output', data: { id: 'shell', tool: 'Bash', output: 'secret\x1b]52;c;payload\x07\n' } });
    adapter.handler(finish('shell', 'ready test-only-secret\n'));
    adapter.flush();

    expect(visible()).toContain('ready');
    for (const line of lines()) {
      expect(line).not.toContain('test-only-');
      expect(line).not.toMatch(/\x1b|[\x00-\x08\x0b-\x1f\x7f-\x9f]/u);
    }
  });

  it.each([
    Array.from({ length: 10_000 }, (_, index) => `output-${index}`).join('\n'),
    '日本語'.repeat(100_000),
  ])('should bound long results and explicitly record omission', (content) => {
    adapter.handler(start('shell', 'Bash', { command: 'produce-large-output' }));
    const beforeResult = visible();
    adapter.handler(finish('shell', content));
    adapter.flush();

    const resultOutput = visible().slice(beforeResult.length);
    expect(resultOutput.length).toBeLessThan(content.length);
    expect(resultOutput).toMatch(/truncat|omitt|省略|…|\.\.\./i);
    expect(visible()).toContain('produce-large-output');
    expect(visible()).toMatch(/✓|success|成功/);
  });

  it('should apply one output budget across streaming chunks and final completion', () => {
    const chunk = Array.from({ length: 100 }, (_, index) => `stream-line-${index}\n`).join('');
    adapter.handler(start('shell', 'Bash', { command: 'produce-stream-output' }));
    for (let index = 0; index < 100; index += 1) {
      adapter.handler({ type: 'tool_output', data: { id: 'shell', tool: 'Bash', output: chunk } });
    }
    adapter.handler(finish('shell', chunk.repeat(100)));
    adapter.flush();

    expect(visible().length).toBeLessThan(chunk.length * 100);
    expect(visible()).toMatch(/truncat|omitt|省略|…|\.\.\./i);
    expect(visible()).toMatch(/✓|success|成功/);
  });
});

const spinnerFrame = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/u;

describe('shared terminal status rendering', () => {
  let output: string[];
  let terminal: Terminal;
  let replayed: number;
  let activeAdapters: TerminalAdapter[];
  let ttyDescriptor: PropertyDescriptor | undefined;

  const write = (text: string): void => { process.stdout.write(text); };
  const framesSince = (offset: number): string[] => output.slice(offset)
    .map((chunk) => stripVTControlCharacters(chunk))
    .filter((chunk) => spinnerFrame.test(chunk));

  async function screen(): Promise<string[]> {
    const pending = output.slice(replayed).join('');
    replayed = output.length;
    if (pending !== '') await new Promise<void>((resolve) => terminal.write(pending, resolve));
    return Array.from({ length: terminal.rows }, (_, index) => (
      terminal.buffer.active.getLine(terminal.buffer.active.baseY + index)?.translateToString(true) ?? ''
    ));
  }

  function track(adapter: TerminalAdapter): TerminalAdapter {
    activeAdapters.push(adapter);
    return adapter;
  }

  beforeEach(() => {
    statusLine.stop();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
    Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true });
    output = [];
    replayed = 0;
    activeAdapters = [];
    terminal = new Terminal({ cols: 200, rows: 40, convertEol: true, allowProposedApi: true });
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      output.push(String(chunk));
      return true;
    });
    // 本文も本番と同じ stdout のラップを通し、状態欄に行の開閉を観測させる。
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      write(`${format(...args)}\n`);
    });
  });

  afterEach(() => {
    for (const adapter of activeAdapters) adapter.flush();
    statusLine.stop();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    terminal.dispose();
    if (ttyDescriptor) Object.defineProperty(process.stdout, 'isTTY', ttyDescriptor);
    else Reflect.deleteProperty(process.stdout, 'isTTY');
  });

  describe.each(adapters)('$name', ({ create }) => {
    it.each(['compact', 'expanded'] as const)('keeps the tool and running state together in every frame across repeated calls and output (mode=%s)', async (mode) => {
      const adapter = track(create(write, mode));
      statusLine.start('Running...');
      vi.advanceTimersByTime(35);

      for (const id of ['call-1', 'call-2']) {
        adapter.handler(start(id, 'write_stdin', { input: 'session 7' }));
        let offset = output.length;
        for (let tick = 0; tick < 3; tick++) {
          vi.advanceTimersByTime(80);
          const frames = framesSince(offset);
          expect(frames.length).toBeGreaterThan(0);
          for (const frame of frames) {
            expect(frame).toContain('Running...');
            expect(frame).toContain('write_stdin');
          }
          const visibleStatus = (await screen()).filter((line) => spinnerFrame.test(line));
          expect(visibleStatus).toHaveLength(1);
          expect(visibleStatus[0]).toContain('write_stdin');
          offset = output.length;
        }
        offset = output.length;
        adapter.handler({ type: 'tool_output', data: { id, tool: 'write_stdin', output: `log-${id}\n` } });
        vi.advanceTimersByTime(160);
        const resumedFrames = framesSince(offset);
        expect(resumedFrames.length).toBeGreaterThan(0);
        for (const frame of resumedFrames) {
          expect(frame).toContain('Running...');
          expect(frame).toContain('write_stdin');
        }
        adapter.handler(finish(id, `log-${id}\ndone-${id}`));
        vi.advanceTimersByTime(80);
        const completedScreen = await screen();
        expect(completedScreen.join('\n')).toContain(`log-${id}`);
        const status = completedScreen.filter((line) => spinnerFrame.test(line));
        expect(status).toHaveLength(1);
        expect(status[0]).toContain('Running...');
        expect(status[0]).not.toContain('write_stdin');
        if (mode === 'expanded') {
          const logs = output.filter((chunk) => !spinnerFrame.test(chunk))
            .map((chunk) => stripVTControlCharacters(chunk)).join('');
          expect(logs).toContain('[tool] write_stdin');
          expect(logs).toContain(`log-${id}`);
          expect(logs).toContain(`done-${id}`);
        }
      }
    });

    it.each([false, true])('animates thinking between body chunks without losing prior text (base status=%s)', async (withBase) => {
      const adapter = track(create(write));
      if (withBase) statusLine.start('Running...');
      adapter.handler({ type: 'text', data: { text: '出力済みの本文\n' } });
      const beforeThinking = await screen();
      expect(beforeThinking.join('\n')).toContain('出力済みの本文');

      adapter.handler({ type: 'thinking', data: { thinking: 'private-reasoning' } });
      const offset = output.length;
      vi.advanceTimersByTime(80);
      const first = await screen();
      vi.advanceTimersByTime(80);
      const second = await screen();
      const frames = framesSince(offset);
      expect(frames.length).toBeGreaterThanOrEqual(2);
      expect(new Set(frames.map((frame) => frame.match(spinnerFrame)?.[0])).size).toBeGreaterThan(1);
      for (const current of [first, second]) {
        expect(current.join('\n')).toContain('出力済みの本文');
        const status = current.filter((line) => spinnerFrame.test(line));
        expect(status).toHaveLength(1);
        expect(status[0]).toMatch(/thinking/iu);
      }
      for (const chunk of output) expect(chunk).not.toContain('private-reasoning');

      adapter.handler({ type: 'text', data: { text: '再開した本文\n' } });
      adapter.flush();
      vi.advanceTimersByTime(160);
      const resumed = await screen();
      expect(resumed.join('\n')).toContain('出力済みの本文');
      expect(resumed.join('\n')).toContain('再開した本文');
      for (const line of resumed.filter((line) => spinnerFrame.test(line))) {
        expect(line).not.toMatch(/thinking/iu);
      }
    });

    it.each([
      ['compact', false], ['compact', true],
      ['expanded', false], ['expanded', true],
    ] as const)('defers activity redraws during an open body line and resumes after the same line is completed (mode=%s, base status=%s)', async (mode, withBase) => {
      const adapter = track(create(write, mode));
      if (withBase) statusLine.start('Running...');
      adapter.handler(start('open-line', 'write_stdin', { input: 'session 7' }));
      vi.advanceTimersByTime(80);
      write('日本語の');
      const partialOffset = output.length;

      adapter.handler({ type: 'tool_output', data: { id: 'open-line', tool: 'write_stdin', output: '' } });
      statusLine.update('Still running...');
      vi.advanceTimersByTime(240);
      expect(output.slice(partialOffset).join('')).toBe('');
      const partial = await screen();
      expect(partial.filter((line) => line.includes('日本語の'))).toEqual(['日本語の']);

      write('本文を保持\n');
      const resumedOffset = output.length;
      vi.advanceTimersByTime(160);
      const completed = await screen();
      expect(completed.filter((line) => line.includes('日本語の'))).toEqual(['日本語の本文を保持']);
      const frames = framesSince(resumedOffset);
      expect(frames.length).toBeGreaterThan(0);
      for (const frame of frames) {
        if (withBase) expect(frame).toContain('Still running...');
        expect(frame).toContain('write_stdin');
      }
    });

    it('releases only its own activity on flush and can display activity again', async () => {
      const first = track(create(write));
      const second = track(create(write));
      statusLine.start('Running...');
      first.handler(start('first', 'Read', { file_path: 'first.ts' }));
      second.handler(start('second', 'write_stdin', { input: 'session 7' }));
      first.flush();
      let offset = output.length;
      vi.advanceTimersByTime(160);
      const frames = framesSince(offset);
      expect(frames.length).toBeGreaterThan(0);
      for (const frame of frames) {
        expect(frame).toContain('write_stdin');
        expect(frame).toContain('Running...');
      }
      second.flush();
      offset = output.length;
      vi.advanceTimersByTime(160);
      expect(framesSince(offset).length).toBeGreaterThan(0);
      for (const frame of framesSince(offset)) {
        expect(frame).toContain('Running...');
        expect(frame).not.toMatch(/write_stdin|first\.ts/u);
      }

      first.handler({ type: 'thinking', data: { thinking: 'private-reasoning' } });
      vi.advanceTimersByTime(160);
      const status = (await screen()).filter((line) => spinnerFrame.test(line));
      expect(status).toHaveLength(1);
      expect(status[0]).toMatch(/thinking/iu);
      first.handler(start('reused', 'Bash', { command: 'printf ready' }));
      first.handler(finish('reused', 'ready'));
      vi.advanceTimersByTime(160);
      const afterReuse = (await screen()).filter((line) => spinnerFrame.test(line));
      expect(afterReuse).toHaveLength(1);
      expect(afterReuse[0]).toContain('Running...');
      expect(afterReuse[0]).not.toMatch(/Read|Bash|thinking/iu);
    });

    it('keeps activity suspended until the last prompt resumes', () => {
      const adapter = track(create(write));
      statusLine.start('Running...');
      adapter.handler(start('prompt', 'write_stdin', { input: 'session 7' }));
      vi.advanceTimersByTime(160);
      statusLine.suspend();
      statusLine.suspend();
      let offset = output.length;
      vi.advanceTimersByTime(160);
      expect(output.slice(offset)).toEqual([]);
      statusLine.resume();
      vi.advanceTimersByTime(160);
      expect(output.slice(offset)).toEqual([]);
      statusLine.resume();
      offset = output.length;
      vi.advanceTimersByTime(160);
      const frames = framesSince(offset);
      expect(frames.length).toBeGreaterThan(0);
      for (const frame of frames) {
        expect(frame).toContain('Running...');
        expect(frame).toContain('write_stdin');
      }
    });

    it.each([
      { mode: 'silent' as const, quiet: false },
      { mode: 'compact' as const, quiet: true },
    ])('does not register suppressed activity in $mode mode (quiet=$quiet)', ({ mode, quiet }) => {
      const adapter = track(create(write, mode, quiet));
      adapter.handler({ type: 'thinking', data: { thinking: 'private-reasoning' } });
      adapter.handler(start('suppressed', 'Bash', { command: 'printf ready' }));
      vi.advanceTimersByTime(240);
      adapter.handler(finish('suppressed', 'ready'));
      adapter.flush();
      expect(framesSince(0)).toEqual([]);
      for (const chunk of output) expect(chunk).not.toContain('private-reasoning');
      if (mode === 'silent') expect(output).toEqual([]);
    });

    it.each(['compact', 'expanded'] as const)('emits only ordinary logs on non-TTY output with explicit %s mode', (mode) => {
      Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: false });
      const adapter = track(create(write, mode));
      statusLine.start('Running...');
      adapter.handler(start('redirected', 'Bash', { command: 'printf ready' }));
      vi.advanceTimersByTime(160);
      adapter.handler(finish('redirected', 'ready-result'));
      adapter.handler({ type: 'thinking', data: { thinking: 'private-reasoning' } });
      vi.advanceTimersByTime(160);
      adapter.handler({ type: 'text', data: { text: '公開する応答\n' } });
      adapter.flush();

      expect(framesSince(0)).toEqual([]);
      const visible = output.map((chunk) => stripVTControlCharacters(chunk)).join('');
      expect(visible).toContain('ready-result');
      expect(visible).toContain('公開する応答');
      for (const chunk of output) {
        expect(stripVTControlCharacters(chunk)).not.toMatch(/\r|[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/u);
        expect(chunk).not.toMatch(/\x1b\[(?:[0-9;]*[JKHf]|\?25[hl])/u);
        expect(chunk).not.toContain('private-reasoning');
      }
    });
  });

  it('releases a completed sub-step while another sub-step keeps thinking in the same logger', async () => {
    const logger = new ParallelLogger({ subStepNames: ['coder', 'reviewer'], writeFn: write });
    track({ handler: logger.createStreamHandler('coder', 0), flush: () => logger.flush() });
    const coder = logger.createStreamHandler('coder', 0);
    const reviewer = logger.createStreamHandler('reviewer', 1);
    statusLine.start('Running...');
    coder(start('read', 'Read', { file_path: 'file.ts' }));
    reviewer({ type: 'thinking', data: { thinking: 'private-reasoning' } });
    logger.flushSubStep('coder');
    vi.advanceTimersByTime(160);
    let status = (await screen()).filter((line) => spinnerFrame.test(line));
    expect(status).toHaveLength(1);
    expect(status[0]).toMatch(/thinking/iu);
    expect(status[0]).toContain('Running...');
    logger.flushSubStep('reviewer');
    vi.advanceTimersByTime(160);
    status = (await screen()).filter((line) => spinnerFrame.test(line));
    expect(status).toHaveLength(1);
    expect(status[0]).toContain('Running...');
    expect(status[0]).not.toMatch(/thinking|Read/iu);
  });

  it('does not let a stopped display redraw or clear activity belonging to the next run', () => {
    const adapter = track(adapters[0]!.create(write));
    statusLine.start('Running...');
    adapter.handler(start('old', 'write_stdin', { input: 'old session' }));
    vi.advanceTimersByTime(160);
    statusLine.stop();
    statusLine.start('Next run...');
    const offset = output.length;
    vi.advanceTimersByTime(160);
    adapter.flush();
    vi.advanceTimersByTime(160);

    const frames = framesSince(offset);
    expect(frames.length).toBeGreaterThan(0);
    for (const frame of frames) {
      expect(frame).toContain('Next run...');
      expect(frame).not.toContain('write_stdin');
    }
  });

  it('applies the shared body protection and prompt suspension to Spinner', async () => {
    const spinner = new Spinner('Preparing...');
    statusLine.start('Running...');
    spinner.start();
    try {
      vi.advanceTimersByTime(160);
      write('保持する');
      const offset = output.length;
      spinner.update('Updated preparation...');
      vi.advanceTimersByTime(160);
      expect(output.slice(offset)).toEqual([]);
      write('本文\n');
      vi.advanceTimersByTime(160);
      const visible = await screen();
      expect(visible).toContain('保持する本文');
      expect(visible.filter((line) => spinnerFrame.test(line)).join('')).toContain('Updated preparation...');
      statusLine.suspend();
      const suspendedOffset = output.length;
      vi.advanceTimersByTime(160);
      expect(output.slice(suspendedOffset)).toEqual([]);
      statusLine.resume();
      spinner.stop('Preparation complete');
      vi.advanceTimersByTime(160);
      const completed = await screen();
      expect(completed.join('\n')).toContain('Preparation complete');
      expect(completed.filter((line) => spinnerFrame.test(line)).join('')).toContain('Running...');
    } finally {
      spinner.stop();
    }
  });
});

it('prints a new task thinking heading after the previous task handler is flushed', () => {
  const output: string[] = [];
  const writer = new TaskPrefixWriter({ taskName: 'task', colorIndex: 0, writeFn: (text) => output.push(text) });
  const handler = createPrefixedStreamHandler(writer, 'expanded');
  const thinking: StreamEvent = { type: 'thinking', data: { thinking: 'hidden' } };

  handler(thinking);
  handler.flush();
  handler(thinking);

  expect(output.filter((line) => line.includes('thinking:'))).toHaveLength(2);
  expect(output.join('')).not.toContain('hidden');
});

describe('quiet non-interactive tool activity', () => {
  it('should preserve tool commands and results while suppressing response text', () => {
    const output: string[] = [];
    const ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
    Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: false });
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => output.push(`${args.map(String).join(' ')}\n`));
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => { output.push(String(chunk)); return true; });
    const display = new StreamDisplay('coder', true);
    try {
      const handler = display.createHandler();
      handler(start('success', 'Bash', { command: 'printf ready' }));
      handler(finish('success', 'ready-result'));
      handler(start('failure', 'Read', { file_path: 'missing.ts' }));
      handler(finish('failure', 'missing-file-result', true));
      handler({ type: 'text', data: { text: 'suppressed-response' } });
      display.flush();

      const rendered = output.join('').replace(/\x1b\[[0-9;]*m/g, '');
      for (const expected of ['printf ready', 'ready-result', 'missing.ts', 'missing-file-result']) {
        expect(rendered).toContain(expected);
      }
      expect(rendered).toMatch(/✓|success|成功/);
      expect(rendered).toMatch(/✗|fail|失敗/i);
      expect(rendered).not.toContain('suppressed-response');
    } finally {
      display.flush();
      vi.restoreAllMocks();
      if (ttyDescriptor) Object.defineProperty(process.stdout, 'isTTY', ttyDescriptor);
      else Reflect.deleteProperty(process.stdout, 'isTTY');
    }
  });
});
