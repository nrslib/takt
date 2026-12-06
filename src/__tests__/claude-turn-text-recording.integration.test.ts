import { expect, it, vi } from 'vitest';
import { QueryExecutor } from '../infra/claude/executor.js';
import { ClaudeProvider } from '../infra/providers/claude.js';
import { createToolEventIdentifier, createTurnActivityReporter, reportTurnStream } from '../features/manager/turnActivity.js';

const { query } = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('../infra/managed-providers/loader.js', () => import('./helpers/managed-sdk.js'));
vi.mock('@anthropic-ai/claude-agent-sdk', async (original) => ({
  ...await original<typeof import('@anthropic-ai/claude-agent-sdk')>(), query,
}));

it.each(['Read', 'StructuredOutput'])('retains raw fullContent while masking or suppressing progress before %s', async (tool) => {
  const draft = 'a'.repeat(16378) + ' sk-abcdefghijk\n' + '記録本文'.repeat(2000);
  const expected = 'a'.repeat(16378) + ' [REDACTED]\n' + '記録本文'.repeat(2000);
  const structuredOutput = { message: '確定した返答C', summary: null };
  const toolInput = tool === 'Read' ? { file_path: 'source.ts' } : structuredOutput;
  const messages = [
    { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: draft } } },
    { type: 'assistant', message: { content: [
      { type: 'text', text: draft },
      { type: 'tool_use', id: 'final', name: tool, input: toolInput },
    ] } },
    { type: 'result', subtype: 'success', result: structuredOutput.message, structured_output: structuredOutput },
  ];
  query.mockReturnValue({
    interrupt: vi.fn(async () => {}),
    setPermissionMode: vi.fn(async () => {}),
    async *[Symbol.asyncIterator]() { yield* messages; },
  });
  const onText = vi.fn<(message: string) => void>();
  const onToolEvent = vi.fn();
  const reporter = createTurnActivityReporter(() => {}, onText, new ClaudeProvider().nativeStructuredOutputToolName);
  const identify = createToolEventIdentifier();
  const input = { abortSignal: new AbortController().signal, onToolEvent };

  const result = await new QueryExecutor().execute('test', {
    cwd: '/virtual',
    onStream: (event) => { reportTurnStream(event, identify, reporter, input); },
  });
  reporter.flush();

  expect(result).toMatchObject({ success: true, fullContent: draft, content: structuredOutput.message, structuredOutput });
  expect(onText.mock.calls.map(([message]) => message).join('')).toBe(tool === 'Read' ? expected : '');
  expect(onToolEvent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    type: 'tool_use', data: { id: 'final', tool, input: toolInput },
  }));
});
