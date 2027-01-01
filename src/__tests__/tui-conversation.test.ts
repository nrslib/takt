import { getLabel } from '../shared/i18n/index.js';
/**
 * Tests for the TUI session connection layer: the provider stays silent, the
 * React tree receives assistant text through the chunk sink, and every slash
 * command lands on the right outcome — locally or through the session.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssistantInteractiveMode, PermissionMode } from '../core/models/index.js';
import { SlashCommand } from '../shared/constants.js';
import { filterSlashCommands } from '../features/interactive/slashCommandRegistry.js';
import type { StreamCallback, StreamEvent } from '../shared/types/provider.js';
import type { ImageAttachmentReference } from '../shared/types/image-attachments.js';
import type { WorkflowContext } from '../features/interactive/interactive-summary-types.js';

const {
  mockCallAIWithRetry,
  mockInitializeSession,
  mockLoadTemplate,
  mockLoadAssistantInitContext,
  mockRunFormalSpecVerification,
  mockResolveFormalSpecConfigurationWithoutPrompt,
} = vi.hoisted(() => ({
  mockCallAIWithRetry: vi.fn(),
  mockInitializeSession: vi.fn(),
  mockLoadTemplate: vi.fn(),
  mockLoadAssistantInitContext: vi.fn(),
  mockRunFormalSpecVerification: vi.fn(),
  mockResolveFormalSpecConfigurationWithoutPrompt: vi.fn(),
}));

vi.mock('../features/interactive/aiCaller.js', () => ({
  callAIWithRetry: (...args: unknown[]) => mockCallAIWithRetry(...args),
}));

vi.mock('../features/interactive/sessionInitialization.js', () => ({
  initializeSession: (...args: unknown[]) => mockInitializeSession(...args),
}));

vi.mock('../shared/prompts/index.js', () => ({
  loadTemplate: (...args: unknown[]) => mockLoadTemplate(...args),
}));

vi.mock('../features/interactive/assistantInitFiles.js', () => ({
  loadAssistantInitContext: (...args: unknown[]) => mockLoadAssistantInitContext(...args),
}));

vi.mock('../features/interactive/formalSpecVerification.js', () => ({
  runFormalSpecVerification: (...args: unknown[]) => mockRunFormalSpecVerification(...args),
  cleanupFormalSpecVerificationArtifacts: () => undefined,
}));

vi.mock('../features/interactive/taskInstructionFormat.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveFormalSpecConfigurationWithoutPrompt: (...args: unknown[]) => mockResolveFormalSpecConfigurationWithoutPrompt(...args),
}));

import {
  createAssistantConversationPlan,
  createPersonaConversationPlan,
  type ConversationPlan,
} from '../features/interactive/conversationPlan.js';
import { createInstructConversationPlan } from '../features/interactive/taskActionConversationPlan.js';
import {
  createImageAttachmentStore,
  createSessionImageAttachmentStore,
} from '../features/interactive/imageAttachments.js';
import { InteractiveSessionRecords } from '../features/interactive/interactiveSessionRecords.js';
import {
  createTuiConversation,
  type TuiConversation,
  type TuiConversationOptions,
} from '../features/tui/tuiConversation.js';
import { resolveSlashCompletions } from '../features/tui/slashCompletion.js';

interface CallAIOptions {
  outputMode?: 'terminal' | 'silent';
  onStream?: StreamCallback;
  persistSession?: boolean;
  permissionMode?: PermissionMode;
  imageAttachments?: ImageAttachmentReference[];
}

const WORKFLOW_CONTEXT: WorkflowContext = {
  name: 'default',
  description: 'default workflow',
  workflowStructure: '1. plan',
};

function lastCallOptions(): CallAIOptions {
  const call = mockCallAIWithRetry.mock.calls.at(-1);
  if (!call) {
    throw new Error('callAIWithRetry was not called');
  }
  return call[5] as CallAIOptions;
}

function lastCallAllowedTools(): string[] {
  const call = mockCallAIWithRetry.mock.calls.at(-1);
  if (!call) {
    throw new Error('callAIWithRetry was not called');
  }
  return call[2] as string[];
}

function lastCallSystemPrompt(): string {
  const call = mockCallAIWithRetry.mock.calls.at(-1);
  if (!call) {
    throw new Error('callAIWithRetry was not called');
  }
  return call[1] as string;
}

function summaryTemplateVars(): Record<string, unknown> {
  const call = mockLoadTemplate.mock.calls.find((args) => args[0] === 'score_summary_system_prompt');
  if (!call) {
    throw new Error('summary prompt template was not rendered');
  }
  return call[2] as Record<string, unknown>;
}

function createPlan(
  assistantMode: AssistantInteractiveMode = 'assistant',
  permissionMode?: PermissionMode,
): ConversationPlan {
  const resolvedSessionContext = permissionMode === undefined
    ? undefined
    : {
      provider: {
        supportsStructuredOutput: false,
        supportsNativeImageInput: false,
        keepsAllowedToolWithoutEdit: vi.fn(() => true),
        setup: vi.fn(),
        getRuntimeInstructions: vi.fn(() => null),
      },
      providerType: 'mock' as const,
      model: 'mock-model',
      lang: 'en' as const,
      personaName: 'interactive',
      sessionId: undefined,
      permissionMode,
    };
  return createAssistantConversationPlan('/repo', {
    assistantMode,
    formalSpec: false,
    formalSpecComments: true,
    modelCheckTimeoutSeconds: 300,
    workflowContext: WORKFLOW_CONTEXT,
    ...(resolvedSessionContext === undefined ? {} : { resolvedSessionContext }),
  });
}

function createConversation(overrides?: Partial<TuiConversationOptions>): TuiConversation {
  return createTuiConversation({
    cwd: '/repo',
    plan: createPlan(),
    workflowContext: WORKFLOW_CONTEXT,
    attachmentStore: createSessionImageAttachmentStore('/repo'),
    enableSettingsCommands: true,
    ...overrides,
  });
}

function createConversationForMode(mode: 'assistant' | 'grill-me' | 'persona'): TuiConversation {
  const plan = mode === 'persona'
    ? createPersonaConversationPlan('/repo', {
      personaContent: 'You are the reviewer.',
      personaDisplayName: 'Reviewer',
      allowedTools: ['Read'],
    }, { modelCheckTimeoutSeconds: 300 })
    : createPlan(mode);
  return createConversation({ plan });
}

function send(
  conversation: TuiConversation,
  text: string,
  chunks: string[],
  abortSignal: AbortSignal = new AbortController().signal,
) {
  return conversation.submit({
    text,
    abortSignal,
    onAssistantChunk: (chunk) => chunks.push(chunk),
  });
}

function expectPermissionResolution(callIndex: number): void {
  const call = mockCallAIWithRetry.mock.calls[callIndex];
  expect(call?.[4]).toEqual(expect.objectContaining({ permissionMode: 'readonly' }));
  expect(call?.[5]).toEqual(expect.objectContaining({ permissionMode: undefined }));
}

async function submit(text: string, chunks: string[], overrides?: Partial<TuiConversationOptions>) {
  return send(createConversation(overrides), text, chunks);
}

beforeEach(() => {
  vi.clearAllMocks();
  mockInitializeSession.mockReturnValue({
    provider: { setup: vi.fn(), getRuntimeInstructions: vi.fn(() => null) },
    providerType: 'mock',
    model: 'mock-model',
    lang: 'en',
    personaName: 'interactive',
    sessionId: undefined,
  });
  mockLoadTemplate.mockImplementation((name: string, _lang: string, vars?: Record<string, unknown>) =>
    name === 'parts/inline_utterance' ? String(vars?.utterance) : 'rendered template');
  mockLoadAssistantInitContext.mockReturnValue(undefined);
  mockResolveFormalSpecConfigurationWithoutPrompt.mockReturnValue({
    mode: false,
    comments: true,
    modelCheckTimeoutSeconds: 300,
  });
  mockRunFormalSpecVerification.mockResolvedValue({
    verdict: 'passed',
    verificationStarted: true,
    quint: { status: 'passed' },
    alloy: { status: 'passed' },
  });
  mockCallAIWithRetry.mockImplementation((...args: unknown[]) => {
    const options = args[5] as CallAIOptions;
    options.onStream?.({ type: 'text', data: { text: 'chunk-1' } });
    options.onStream?.({ type: 'thinking', data: { thinking: 'ignored' } });
    options.onStream?.({ type: 'text', data: { text: 'chunk-2' } });
    return Promise.resolve({
      result: { content: 'Assistant answer', sessionId: 'session-1', success: true },
      sessionId: 'session-1',
    });
  });
});

describe('TUI conversation layer', () => {
  it.each(['chat', 'go', 'instruction'] as const)(
    'should forward activity events in order during %s without duplicating text or forwarding settled events',
    async (route) => {
      const events: StreamEvent[] = [
        { type: 'thinking', data: { thinking: 'private reasoning' } },
        { type: 'tool_use', data: { id: 'read-1', tool: 'Read', input: { file_path: 'src/index.ts' } } },
        { type: 'tool_output', data: { id: 'read-1', tool: 'Read', output: 'partial output' } },
        { type: 'tool_result', data: { id: 'read-1', completedToolIds: ['read-1', 'read-2'], content: 'file content', isError: false } },
        { type: 'text', data: { text: 'answer chunk' } },
      ];
      let stream: StreamCallback | undefined;
      mockCallAIWithRetry.mockImplementationOnce((...args: unknown[]) => {
        stream = (args[5] as CallAIOptions).onStream;
        events.forEach((event) => stream?.(event));
        return Promise.resolve({
          result: { content: 'completed', sessionId: 'session-1', success: true },
          sessionId: 'session-1',
        });
      });
      const conversation = createConversation({ userMessage: 'seeded task' });
      const onStreamEvent = vi.fn<StreamCallback>();
      const onAssistantChunk = vi.fn<(chunk: string) => void>();
      const input = {
        text: route === 'go' ? '/go' : 'hello',
        abortSignal: new AbortController().signal,
        onAssistantChunk,
        onStreamEvent,
      };

      await (route === 'instruction' ? conversation.createInstruction(input) : conversation.submit(input));

      expect(onStreamEvent.mock.calls.map(([event]) => event)).toEqual(events);
      expect(onAssistantChunk.mock.calls).toEqual([['answer chunk']]);
      expect(lastCallOptions().outputMode).toBe('silent');
      stream?.({ type: 'thinking', data: { thinking: 'late reasoning' } });
      stream?.({ type: 'text', data: { text: 'late text' } });
      stream?.(events[3]!);
      expect(onStreamEvent.mock.calls.map(([event]) => event)).toEqual(events);
      expect(onAssistantChunk.mock.calls).toEqual([['answer chunk']]);
    },
  );

  it('should forward activity from both verify calls through the same submission', async () => {
    const plan = createPlan();
    const conversation = createConversation({
      plan: { ...plan, strategy: { ...plan.strategy, formalSpec: true } },
      persistSession: false,
    });
    const events: StreamEvent[] = [
      { type: 'thinking', data: { thinking: 'generation reasoning' } },
      { type: 'tool_use', data: { id: 'read-artifact', tool: 'Read', input: { file_path: 'spec.qnt' } } },
      { type: 'tool_result', data: { id: 'read-artifact', completedToolIds: ['read-artifact', 'read-other'], content: 'spec contents', isError: false } },
    ];
    for (const [index, content] of ['```quint\nmodule agreement {}\n```', 'verification passed'].entries()) {
      mockCallAIWithRetry.mockImplementationOnce((...args: unknown[]) => {
        (args[5] as CallAIOptions).onStream?.(events[index]!);
        if (index === 1) (args[5] as CallAIOptions).onStream?.(events[2]!);
        return Promise.resolve({ result: { content, success: true, sessionId: 'verify-session' }, sessionId: 'verify-session' });
      });
    }
    const onStreamEvent = vi.fn<StreamCallback>();
    const input = { text: '/verify', abortSignal: new AbortController().signal, onAssistantChunk: vi.fn(), onStreamEvent };

    const outcome = await conversation.submit(input);

    expect(outcome).toMatchObject({ kind: 'assistant_response', content: expect.stringContaining('verification passed') });
    expect(onStreamEvent.mock.calls.map(([event]) => event)).toEqual(events);
  });

  it('should run the provider in silent mode and forward text chunks to the caller', async () => {
    const chunks: string[] = [];

    const outcome = await submit('hello', chunks);

    expect(outcome).toMatchObject({ kind: 'assistant_response', content: 'Assistant answer' });
    expect(chunks).toEqual(['chunk-1', 'chunk-2']);
    expect(lastCallOptions().outputMode).toBe('silent');
  });

  it('should forward disabled session persistence to the real session factory', async () => {
    const conversation = createConversation({ persistSession: false });

    await send(conversation, 'use the temporary provider', []);

    expect(lastCallOptions().persistSession).toBe(false);
  });

  it('should forward handoff history through the real session factory only once', async () => {
    const conversation = createConversation({
      handoffHistory: [
        { role: 'user', content: 'distinct prior request' },
        { role: 'assistant', content: 'distinct prior answer' },
      ],
    });

    await send(conversation, 'first new message', []);
    await send(conversation, 'second new message', []);

    const firstPrompt = String(mockCallAIWithRetry.mock.calls[0]?.[0]);
    const secondPrompt = String(mockCallAIWithRetry.mock.calls[1]?.[0]);
    expect(firstPrompt).toContain('User: distinct prior request');
    expect(firstPrompt).toContain('Assistant: distinct prior answer');
    expect(secondPrompt).not.toContain('User: distinct prior request');
    expect(secondPrompt).not.toContain('Assistant: distinct prior answer');
    expect(conversation.snapshotHistory?.()).toEqual([
      { role: 'user', content: 'distinct prior request' },
      { role: 'assistant', content: 'distinct prior answer' },
      { role: 'user', content: 'first new message' },
      { role: 'assistant', content: 'Assistant answer' },
      { role: 'user', content: 'second new message' },
      { role: 'assistant', content: 'Assistant answer' },
    ]);
  });

  it('should pass pending handoff history on a manual retry after a provider failure', async () => {
    const handoffHistory = [
      { role: 'user' as const, content: 'distinct prior request' },
      { role: 'assistant' as const, content: 'distinct prior answer' },
    ];
    const conversation = createConversation({ handoffHistory });
    mockCallAIWithRetry.mockResolvedValueOnce({
      result: { content: 'unsupported model', sessionId: undefined, success: false },
      sessionId: undefined,
    });
    mockCallAIWithRetry.mockResolvedValueOnce({
      result: { content: 'recovered answer', sessionId: 'session-2', success: true },
      sessionId: 'session-2',
    });

    const failed = await send(conversation, 'retry this', []);
    const recovered = await send(conversation, 'retry this manually', []);

    expect(failed).toMatchObject({ kind: 'error', message: 'unsupported model' });
    expect(recovered).toMatchObject({ kind: 'assistant_response', content: 'recovered answer' });
    const retryPrompt = String(mockCallAIWithRetry.mock.calls[1]?.[0]);
    expect(retryPrompt).toContain('User: distinct prior request');
    expect(retryPrompt).toContain('Assistant: distinct prior answer');
    expect(conversation.snapshotHistory?.()).toEqual([
      ...handoffHistory,
      { role: 'user', content: 'retry this manually' },
      { role: 'assistant', content: 'recovered answer' },
    ]);
  });

  it('should stop forwarding chunks once the submission settled', async () => {
    const chunks: string[] = [];
    let captured: StreamCallback | undefined;
    mockCallAIWithRetry.mockImplementationOnce((...args: unknown[]) => {
      captured = (args[5] as CallAIOptions).onStream;
      return Promise.resolve({
        result: { content: 'done', sessionId: undefined, success: true },
        sessionId: undefined,
      });
    });

    await submit('hello', chunks);
    captured?.({ type: 'text', data: { text: 'late chunk' } });

    expect(chunks).toEqual([]);
  });

  it('should turn /go into a task instruction built from the summary call', async () => {
    const conversation = createConversation();
    const chunks: string[] = [];
    await send(conversation, 'add a login page', chunks);
    mockCallAIWithRetry.mockResolvedValueOnce({
      result: { content: 'Task instruction', sessionId: 'session-2', success: true },
      sessionId: 'session-2',
    });

    const outcome = await send(conversation, '/go', chunks);

    expect(outcome).toMatchObject({ kind: 'task_instruction', task: 'Task instruction' });
  });

  it('should report /go without any conversation as a localized error', async () => {
    const chunks: string[] = [];

    const outcome = await submit('/go', chunks);

    expect(outcome).toMatchObject({
      kind: 'error',
      message: getLabel('tui.errors.noConversation', 'en'),
    });
    expect(mockCallAIWithRetry).not.toHaveBeenCalled();
  });

  it('should summarize a seeded task message when /go is the first input', async () => {
    mockCallAIWithRetry.mockResolvedValueOnce({
      result: { content: 'Task instruction', sessionId: undefined, success: true },
      sessionId: undefined,
    });
    const chunks: string[] = [];

    const outcome = await submit('/go', chunks, { userMessage: 'ship the login page' });

    expect(outcome).toMatchObject({ kind: 'task_instruction', task: 'Task instruction' });
    expect(summaryTemplateVars().conversation).toContain('ship the login page');
  });

  it('should summarize the source context when /go is the first input', async () => {
    mockCallAIWithRetry.mockResolvedValueOnce({
      result: { content: 'Task instruction', sessionId: undefined, success: true },
      sessionId: undefined,
    });
    const chunks: string[] = [];

    const outcome = await submit('/go', chunks, { sourceContext: 'Issue #12 body' });

    expect(outcome).toMatchObject({ kind: 'task_instruction', task: 'Task instruction' });
    expect(summaryTemplateVars().sourceContext).toContain('Issue #12 body');
  });

  it('should carry the workflow context into the summary prompt', async () => {
    mockCallAIWithRetry.mockResolvedValueOnce({
      result: { content: 'Task instruction', sessionId: undefined, success: true },
      sessionId: undefined,
    });
    const chunks: string[] = [];

    await submit('/go', chunks, { userMessage: 'ship the login page' });

    expect(summaryTemplateVars()).toMatchObject({
      hasWorkflowPreview: true,
      workflowName: 'default',
      workflowDescription: 'default workflow',
    });
  });

  it('shows a pending Grill Me decision as a reply when creating instructions directly', async () => {
    const conversation = createConversation({ plan: createPlan('grill-me', 'readonly') });
    mockCallAIWithRetry.mockResolvedValueOnce({ result: { content: 'Keep the alias?', success: true } });
    const outcome = await conversation.createInstruction({
      text: 'Rename the flag', abortSignal: new AbortController().signal, onAssistantChunk: () => {},
    });
    expect(outcome).toMatchObject({ kind: 'assistant_response', content: 'Keep the alias?' });
  });

  it('should build a task instruction directly, skipping the chat turn', async () => {
    const conversation = createConversation({ userMessage: 'ship the login page' });
    mockCallAIWithRetry.mockResolvedValueOnce({
      result: { content: 'Task instruction', sessionId: undefined, success: true },
      sessionId: undefined,
    });
    const chunks: string[] = [];

    const outcome = await conversation.createInstruction({
      text: 'keep it small',
      abortSignal: new AbortController().signal,
      onAssistantChunk: (chunk) => chunks.push(chunk),
    });

    expect(outcome).toMatchObject({ kind: 'task_instruction', task: 'Task instruction' });
    const vars = summaryTemplateVars();
    expect(vars.conversation).toContain('ship the login page');
    expect(vars.conversation).not.toContain('keep it small');
    expect(Object.entries(vars).filter(([key]) => key !== 'conversation').some(([, value]) => typeof value === 'string' && value.includes('keep it small'))).toBe(true);
  });

  it('should send only user-sent images to the instruction call when the response mentions an unsent one', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'takt-tui-sent-images-'));
    try {
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const store = createImageAttachmentStore({ tmpRoot, sessionId: 'session-1' });
      const sent = await store.saveImage(png, 'image/png');
      const unsent = await store.saveImage(png, 'image/png');
      const sentImageAttachments = {
        record: () => undefined,
        list: () => [sent],
        select: () => [],
        withdraw: () => undefined,
      };
      const conversationOptions = {
        cwd: '/repo',
        plan: createPlan(),
        workflowContext: WORKFLOW_CONTEXT,
        attachmentStore: store,
        enableSettingsCommands: true,
        sentImageAttachments,
      };
      const conversation = createTuiConversation(conversationOptions);
      mockCallAIWithRetry
        .mockResolvedValueOnce({
          result: {
            content: `The response mentions ${unsent.placeholder}.`,
            sessionId: 'session-1',
            success: true,
          },
          sessionId: 'session-1',
        })
        .mockResolvedValueOnce({
          result: { content: 'Task instruction', sessionId: 'session-2', success: true },
          sessionId: 'session-2',
        });
      const chunks: string[] = [];

      await send(conversation, `look at ${sent.placeholder}`, chunks);
      expect(lastCallOptions().imageAttachments).toEqual([
        { placeholder: sent.placeholder, path: sent.tempPath },
      ]);

      const originalLoadTemplate = mockLoadTemplate.getMockImplementation();
      mockLoadTemplate.mockImplementation((name: string, _lang: string, vars?: Record<string, unknown>) => {
        if (name === 'score_summary_system_prompt') {
          return String(vars?.conversation ?? '');
        }
        if (name === 'parts/inline_utterance') {
          return String(vars?.utterance ?? '');
        }
        return 'rendered template';
      });
      try {
        const outcome = await conversation.createInstruction({
          text: 'make the task',
          abortSignal: new AbortController().signal,
          onAssistantChunk: vi.fn(),
        });

        expect(outcome).toMatchObject({ kind: 'task_instruction', task: 'Task instruction' });
        const summaryPrompt = String(mockCallAIWithRetry.mock.calls[1]?.[0]);
        expect(summaryPrompt).toContain(unsent.placeholder);
        expect(lastCallOptions().imageAttachments).toEqual([
          { placeholder: sent.placeholder, path: sent.tempPath },
        ]);
      } finally {
        if (originalLoadTemplate !== undefined) {
          mockLoadTemplate.mockImplementation(originalLoadTemplate);
        }
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('should select images from the conversation attachment store', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'takt-tui-select-images-'));
    try {
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const store = createImageAttachmentStore({ tmpRoot, sessionId: 'select-images' });
      const image = await store.saveImage(png, 'image/png');
      const conversation = createTuiConversation({
        cwd: '/repo',
        plan: createPlan(),
        workflowContext: WORKFLOW_CONTEXT,
        attachmentStore: store,
        enableSettingsCommands: true,
      });

      expect(conversation.selectImages(`see ${image.tempPath}.`)).toEqual([image.placeholder]);
      expect(conversation.selectImages('plain message')).toEqual([]);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('should not select images a cleared draft withdrew', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'takt-tui-withdraw-images-'));
    try {
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const store = createImageAttachmentStore({ tmpRoot, sessionId: 'withdraw-images' });
      const image = await store.saveImage(png, 'image/png');
      const conversation = createTuiConversation({
        cwd: '/repo',
        plan: createPlan(),
        workflowContext: WORKFLOW_CONTEXT,
        attachmentStore: store,
        enableSettingsCommands: true,
      });

      conversation.withdrawImages(`use ${image.placeholder}`, []);

      expect(conversation.selectImages(`use ${image.placeholder}`)).toEqual([]);
      expect(conversation.selectImages(`see ${image.tempPath}`)).toEqual([]);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('should localize a fixed session failure', async () => {
    mockCallAIWithRetry.mockResolvedValueOnce({ result: null, sessionId: undefined });
    const chunks: string[] = [];

    const outcome = await submit('hello', chunks);

    expect(outcome).toMatchObject({
      kind: 'error',
      message: getLabel('tui.errors.emptyAiResponse', 'en'),
    });
  });

  it('should surface provider failure text unchanged', async () => {
    mockCallAIWithRetry.mockResolvedValueOnce({
      result: { content: 'rate limit reached', sessionId: undefined, success: false },
      sessionId: undefined,
    });
    const chunks: string[] = [];

    const outcome = await submit('hello', chunks);

    expect(outcome).toMatchObject({ kind: 'error', message: 'rate limit reached' });
  });

  it('should preserve configured Grill Me permission through initial and subsequent TUI turns', async () => {
    const chunks: string[] = [];
    const grillMe = createConversation({ plan: createPlan('grill-me', 'readonly') });

    await send(grillMe, 'hello', chunks);

    expectPermissionResolution(0);
    expect(lastCallAllowedTools()).toContain('Bash');

    await send(grillMe, 'hello again', chunks);

    expectPermissionResolution(1);
    expect(lastCallAllowedTools()).toContain('Bash');
  });
});

describe('chunks from a turn the user left behind', () => {
  it('should not draw them into the turn that followed', async () => {
    let releaseFirst!: (content: string) => void;
    let firstStream: ((event: { type: string; data: { text: string } }) => void) | undefined;
    mockCallAIWithRetry.mockImplementationOnce((...args: unknown[]) => {
      const options = args[5] as { onStream?: (event: unknown) => void };
      firstStream = options.onStream as never;
      return new Promise((resolve) => {
        releaseFirst = (content: string) => resolve({
          result: { content, sessionId: 'session-1', success: true },
          sessionId: 'session-1',
        });
      });
    });
    const conversation = createConversation();

    const firstChunks: string[] = [];
    const first = conversation.submit({
      text: 'first question',
      abortSignal: new AbortController().signal,
      onAssistantChunk: (chunk) => firstChunks.push(chunk),
    });
    firstStream?.({ type: 'text', data: { text: 'from the first turn' } });
    expect(firstChunks).toEqual(['from the first turn']);

    // The user interrupts and asks something else; the old call answers anyway.
    mockCallAIWithRetry.mockResolvedValueOnce({
      result: { content: 'second answer', sessionId: 'session-1', success: true },
      sessionId: 'session-1',
    });
    const secondChunks: string[] = [];
    const second = conversation.submit({
      text: 'second question',
      abortSignal: new AbortController().signal,
      onAssistantChunk: (chunk) => secondChunks.push(chunk),
    });
    firstStream?.({ type: 'text', data: { text: 'late chunk' } });

    expect(secondChunks, 'a chunk from the abandoned turn must not be drawn').toEqual([]);

    releaseFirst('first answer');
    await first;
    await second;
  });
});

describe('notices from a turn the user left behind', () => {
  it('should not attach them to the turn that followed', async () => {
    let releaseFirst!: (content: string) => void;
    let firstNotice: ((message: string) => void) | undefined;
    mockCallAIWithRetry.mockImplementationOnce((...args: unknown[]) => {
      const options = args[5] as { onNotice?: (message: string) => void };
      firstNotice = options.onNotice;
      return new Promise((resolve) => {
        releaseFirst = (content: string) => resolve({
          result: { content, sessionId: undefined, success: true },
          sessionId: undefined,
        });
      });
    });
    const conversation = createConversation();

    const first = conversation.submit({
      text: 'first question',
      abortSignal: new AbortController().signal,
      onAssistantChunk: vi.fn(),
    });

    mockCallAIWithRetry.mockResolvedValueOnce({
      result: { content: 'second answer', sessionId: undefined, success: true },
      sessionId: undefined,
    });
    const second = conversation.submit({
      text: 'second question',
      abortSignal: new AbortController().signal,
      onAssistantChunk: vi.fn(),
    });
    // The abandoned call reports something after the next turn already started.
    firstNotice?.('images went as paths');

    expect(await second).toMatchObject({ kind: 'assistant_response', notices: [] });

    releaseFirst('first answer');
    await first;
  });
});

describe('TUI local commands', () => {
  it('discards a selected session confirmed missing before calling the provider', async () => {
    mockInitializeSession.mockReturnValue({
      provider: { setup: vi.fn(), getRuntimeInstructions: vi.fn(() => null) },
      providerType: 'claude', model: 'mock-model', lang: 'en', personaName: 'interactive', sessionId: undefined,
    });
    const records = new InteractiveSessionRecords('/repo');
    const discard = vi.spyOn(records, 'discard').mockImplementation(() => {});
    const conversation = createConversation({ interactiveSessionRecords: records });

    const notice = await conversation.resumeSession('nested/missing-session');

    expect(notice).toBe(getLabel('interactive.resumeSessionFailed', 'en'));
    expect(discard).toHaveBeenCalledWith({ provider: 'claude', sessionId: 'nested/missing-session' });
    expect(mockCallAIWithRetry).not.toHaveBeenCalled();
  });

  it('reports a failed resume and continues with the fresh session', async () => {
    const conversation = createConversation();
    await conversation.resumeSession('missing-session');
    mockCallAIWithRetry.mockImplementationOnce((...args: unknown[]) => {
      const options = args[5] as { onSessionResumeFailure?: () => void };
      options.onSessionResumeFailure?.();
      return Promise.resolve({
        result: { content: 'Fresh answer', sessionId: 'fresh-session', success: true },
        sessionId: 'fresh-session',
      });
    });

    const first = await send(conversation, 'first input', []);
    expect(first).toMatchObject({ kind: 'assistant_response', notices: [getLabel('interactive.resumeSessionFailed', 'en')] });
    expect(conversation.getSessionId()).toBe('fresh-session');
    await send(conversation, 'next input', []);
    expect(mockCallAIWithRetry.mock.calls.at(-1)?.[4]).toMatchObject({ sessionId: 'fresh-session' });
  });

  it('exposes the active provider session after /resume updates the conversation', async () => {
    const conversation = createConversation();

    expect(conversation.getSessionId()).toBeUndefined();
    await conversation.resumeSession('resumed-session');

    expect(conversation.getSessionId()).toBe('resumed-session');
    expect(conversation.snapshotHistory?.()).toEqual([]);
  });

  it.each(['assistant', 'grill-me'] as const)(
    'should hand off assistant task commands from %s mode',
    (mode) => {
      const conversation = createConversationForMode(mode);

      expect(conversation.commandAvailability.enableAssistantRetryCommands).toBe(true);
      expect(filterSlashCommands('/requeue', conversation.commandAvailability)).toEqual([{
        command: '/requeue',
        labelKey: 'interactive.commands.requeue',
      }]);
      const completions = resolveSlashCompletions(
        '/re',
        conversation.lang,
        conversation.commandAvailability,
      ).map((completion) => completion.command);
      expect(completions).toContain('/requeue');
      expect(completions).toContain('/retry');
      expect(conversation.isCommandLine('/requeue')).toBe(true);
      expect(conversation.resolveLocalCommand('/requeue')).toEqual({
        kind: 'handoff',
        id: 'assistant-requeue',
      });
      expect(conversation.resolveLocalCommand('/retry')).toEqual({
        kind: 'handoff',
        id: 'assistant-retry',
      });
    },
  );

  it.each([
    ['assistant description in English', 'en', { enableAssistantRetryCommands: true }, 'Revise a failed task instruction and queue it'],
    ['assistant description in Japanese', 'ja', { enableAssistantRetryCommands: true }, '失敗タスクの指示書を改訂して再投入'],
    ['saved-order description in English', 'en', { enableRetryCommand: true }, 'Review and resubmit the saved task instruction'],
    ['saved-order description in Japanese', 'ja', { enableRetryCommand: true }, '保存済みの指示書を確認して再投入'],
  ] as const)('uses the operation-specific /retry completion for %s', (_label, lang, availability, expected) => {
    expect(resolveSlashCompletions('/retry', lang, availability)).toEqual([{
      command: '/retry',
      description: expected,
    }]);
  });

  it('should treat assistant task commands as regular messages in persona mode', () => {
    const conversation = createConversationForMode('persona');

    expect(conversation.commandAvailability.enableAssistantRetryCommands).not.toBe(true);
    const completions = resolveSlashCompletions(
      '/re',
      conversation.lang,
      conversation.commandAvailability,
    ).map((completion) => completion.command);
    expect(completions).not.toContain('/requeue');
    expect(completions).not.toContain('/retry');
    expect(conversation.isCommandLine('/requeue')).toBe(false);
    expect(conversation.isCommandLine('/retry')).toBe(false);
    expect(conversation.resolveLocalCommand('/requeue')).toBeNull();
    expect(conversation.resolveLocalCommand('/retry')).toBeNull();
  });

  it.each(['assistant', 'grill-me', 'persona'] as const)(
    'should expose and recognize /tell in %s mode',
    (mode) => {
      const conversation = createConversationForMode(mode);
      const input = '/tell continue the selected task';

      expect(conversation.commandAvailability.enableTellCommand).toBe(true);
      expect(filterSlashCommands('/tell', conversation.commandAvailability)).toEqual([{
        command: SlashCommand.Tell,
        labelKey: 'interactive.commands.tell',
      }]);
      expect(conversation.isCommandLine(input)).toBe(true);
      expect(conversation.resolveLocalCommand(input)).toEqual({
        kind: 'handoff',
        id: 'tell',
        text: 'continue the selected task',
      });
    },
  );

  it('should resolve /cancel and /tell locally and defer /go and plain text to the session', () => {
    const conversation = createConversation();

    expect(conversation.resolveLocalCommand('/cancel')).toEqual({ kind: 'cancel' });
    expect(conversation.resolveLocalCommand('  /cancel  ')).toEqual({ kind: 'cancel' });
    expect(conversation.resolveLocalCommand('/tell')).toEqual({ kind: 'handoff', id: 'tell' });
    expect(conversation.resolveLocalCommand('/tell skip Android support')).toEqual({
      kind: 'handoff',
      id: 'tell',
      text: 'skip Android support',
    });
    expect(conversation.resolveLocalCommand('/go')).toBeNull();
    expect(conversation.resolveLocalCommand('hello')).toBeNull();
    expect(mockCallAIWithRetry).not.toHaveBeenCalled();
  });

  it.each(['assistant', 'grill-me', 'persona'] as const)(
    'should offer /issue and hand its arguments to the TUI runner in %s mode',
    (mode) => {
      const conversation = createConversationForMode(mode);

      expect(resolveSlashCompletions('/iss', conversation.lang, conversation.commandAvailability)
        .map((completion) => completion.command)).toContain('/issue');
      expect(conversation.isCommandLine('/issue #456')).toBe(true);
      expect(conversation.resolveLocalCommand('/issue #456')).toMatchObject({
        kind: 'handoff',
        text: '#456',
      });
      expect(conversation.isCommandLine('この /issue #456 を説明して')).toBe(false);
      expect(conversation.isCommandLine('/issueX 456')).toBe(false);
      expect(conversation.resolveLocalCommand('/issueX 456')).toBeNull();
      expect(mockCallAIWithRetry).not.toHaveBeenCalled();
    },
  );

  it('should retain the default interactive completion commands without manager commands', () => {
    expect(resolveSlashCompletions('/', 'en', { enableSettingsCommands: true, enableTellCommand: true })
      .map((completion) => completion.command)).toEqual([
      '/accept', '/go', '/issue', '/tell', '/cancel', '/resume', '/paste-image',
      '/workflow', '/interaction', '/provider', '/model', '/effort',
    ]);
    expect(resolveSlashCompletions('/iss', 'en', {}).map((completion) => completion.command))
      .toContain('/issue');
  });

  it.each([
    ['/workflow', { kind: 'handoff', id: 'workflow' }],
    ['/interaction', { kind: 'handoff', id: 'mode' }],
    ['/provider', { kind: 'handoff', id: 'provider' }],
    ['/model custom-model', { kind: 'handoff', id: 'model', text: 'custom-model' }],
    ['/effort custom-effort', { kind: 'handoff', id: 'effort', text: 'custom-effort' }],
  ])('should hand the setting command %s to the TUI runner without calling AI', (input, expected) => {
    const conversation = createConversation();

    expect(conversation.resolveLocalCommand(input)).toEqual(expected);
    expect(mockCallAIWithRetry).not.toHaveBeenCalled();
  });

  it.each([
    '/workflow default',
    '/interaction persona',
    '/model',
    '/effort',
  ])('should reject invalid setting command syntax locally: %s', (input) => {
    const conversation = createConversation();

    expect(conversation.resolveLocalCommand(input)).toEqual({
      kind: 'notice',
      message: expect.any(String),
    });
    expect(mockCallAIWithRetry).not.toHaveBeenCalled();
  });

  it.each([
    'please use /workflow later',
    '`/interaction`',
    '> /workflow',
    '```text\n/interaction\n```',
    '```text\n/workflow',
  ])('should send non-command text containing a setting command to the provider: %s', async (input) => {
    const conversation = createConversation();

    expect(conversation.resolveLocalCommand(input)).toBeNull();
    await send(conversation, input, []);

    expect(mockCallAIWithRetry).toHaveBeenCalledTimes(1);
  });

  it('should remain usable for a manual resend after a provider error', async () => {
    const conversation = createConversation();
    mockCallAIWithRetry.mockResolvedValueOnce({
      result: { content: 'unsupported model', success: false },
      sessionId: 'session-existing',
    });

    const failed = await send(conversation, 'send once', []);

    expect(failed).toEqual({
      kind: 'error',
      message: 'unsupported model',
      notices: [],
    });
    mockCallAIWithRetry.mockResolvedValueOnce({
      result: { content: 'manual retry succeeded', success: true },
      sessionId: 'session-existing',
    });
    const retried = await send(conversation, 'send once', []);

    expect(retried).toMatchObject({
      kind: 'assistant_response',
      content: 'manual retry succeeded',
    });
    expect(mockCallAIWithRetry).toHaveBeenCalledTimes(2);
  });

  it('should summarize a resumed session that has no local transcript yet', async () => {
    mockInitializeSession.mockReturnValue({
      provider: { setup: vi.fn(), getRuntimeInstructions: vi.fn(() => null) },
      providerType: 'mock',
      model: 'mock-model',
      lang: 'en',
      personaName: 'interactive',
      sessionId: 'resumed-session',
    });
    mockCallAIWithRetry.mockResolvedValueOnce({
      result: { content: 'Task instruction', sessionId: 'resumed-session', success: true },
      sessionId: 'resumed-session',
    });
    const chunks: string[] = [];

    const outcome = await submit('/go', chunks);

    expect(outcome).toMatchObject({ kind: 'task_instruction', task: 'Task instruction' });
    expect(summaryTemplateVars().conversation).toContain('No local transcript');
  });

  it('should re-resolve formal specification mode and apply it after /resume', async () => {
    const plan = createPlan();
    const resolveResumedSessionConfiguration = vi.fn().mockResolvedValue({
      systemPrompt: 'resumed system prompt',
      formalSpec: true,
    });
    const conversation = createConversation({
      plan: {
        ...plan,
        strategy: {
          ...plan.strategy,
          systemPrompt: 'initial system prompt',
          formalSpec: false,
          resolveResumedSessionConfiguration,
        },
      },
    });
    const chunks: string[] = [];

    await conversation.resumeSession('resumed-session');
    expect(resolveResumedSessionConfiguration).toHaveBeenCalledOnce();

    await send(conversation, 'continue the task', chunks);
    const regularCall = mockCallAIWithRetry.mock.calls.at(-1);
    expect(lastCallSystemPrompt()).toBe('resumed system prompt');
    expect(regularCall?.[4]).toMatchObject({ sessionId: 'resumed-session' });

    await send(conversation, '/go', chunks);
    expect(mockLoadTemplate).toHaveBeenCalledWith(
      'score_summary_formal_spec_instructions',
      'en',
      expect.objectContaining({
        formalSpecComments: true,
        formalSpecVerifierConstraints: expect.any(String),
      }),
    );
  });

  it.each([false, true])('should preserve the session, transcript, and formal specification mode=%s after resume confirmation cancellation', async (formalSpec) => {
    const plan = createPlan();
    const resolveResumedSessionConfiguration = vi.fn().mockResolvedValue(null);
    const conversation = createConversation({
      plan: {
        ...plan,
        ctx: { ...plan.ctx, sessionId: 'initial-session' },
        strategy: {
          ...plan.strategy, systemPrompt: 'initial system prompt', formalSpec,
          formalSpecComments: false, modelCheckTimeoutSeconds: 45,
          resolveResumedSessionConfiguration,
        },
      },
    });
    await send(conversation, 'before resume', []);
    const previousSession = conversation.getSessionId();
    const previousHistory = conversation.snapshotHistory!();
    const completions = () => resolveSlashCompletions('/ver', conversation.lang, conversation.commandAvailability)
      .map((completion) => completion.command);
    expect(completions()).toEqual(formalSpec ? ['/verify'] : []);

    const notice = await conversation.resumeSession('unapproved-session');

    expect(notice).toEqual(expect.any(String));
    expect(conversation.getSessionId()).toBe(previousSession);
    expect(conversation.snapshotHistory!()).toEqual(previousHistory);
    expect(completions()).toEqual(formalSpec ? ['/verify'] : []);
    await send(conversation, 'after cancellation', []);
    expect(lastCallSystemPrompt()).toBe('initial system prompt');
    expect(mockCallAIWithRetry.mock.calls.at(-1)?.[4]).toMatchObject({ sessionId: previousSession });
    expect(conversation.snapshotHistory!()).toEqual(expect.arrayContaining([...previousHistory]));
    await send(conversation, '/go', []);
    expect(summaryTemplateVars().conversation).toContain('before resume');
    expect(summaryTemplateVars().conversation).toContain('after cancellation');
    if (formalSpec) {
      expect(mockLoadTemplate).toHaveBeenCalledWith('score_summary_formal_spec_instructions', 'en', expect.objectContaining({
        formalSpecComments: false,
      }));
    }
  });

  it.each([
    [false, true],
    [true, false],
  ] as const)('should update /verify completion availability on the same conversation after resume (%s to %s)', async (initialFormalSpec, resumedFormalSpec) => {
    const plan = createPlan();
    const resolveResumedSessionConfiguration = vi.fn().mockResolvedValue({
      systemPrompt: 'resumed system prompt',
      formalSpec: resumedFormalSpec,
    });
    const conversation = createConversation({
      plan: {
        ...plan,
        strategy: {
          ...plan.strategy,
          formalSpec: initialFormalSpec,
          enabledCommands: [SlashCommand.Go, SlashCommand.Cancel, SlashCommand.Resume],
          resolveResumedSessionConfiguration,
        },
      },
      persistSession: false,
    });

    const completionCommands = () => resolveSlashCompletions(
      '/ver',
      conversation.lang,
      conversation.commandAvailability,
    ).map((completion) => completion.command);

    expect(completionCommands()).toEqual(initialFormalSpec ? ['/verify'] : []);
    expect(conversation.isCommandLine('/verify')).toBe(true);

    await conversation.resumeSession('resumed-session');

    expect(resolveResumedSessionConfiguration).toHaveBeenCalledOnce();
    expect(completionCommands()).toEqual(resumedFormalSpec ? ['/verify'] : []);
    expect(conversation.isCommandLine('/verify')).toBe(true);

    if (resumedFormalSpec) {
      const outcome = await send(conversation, '/verify', []);
      expect(outcome.kind).toBe('assistant_response');
      expect(mockRunFormalSpecVerification).toHaveBeenCalledOnce();
    } else {
      expect(conversation.resolveLocalCommand('/verify')).toEqual({
        kind: 'notice',
        message: expect.any(String),
      });
      const outcome = await send(conversation, '/verify', []);
      expect(outcome).toMatchObject({ kind: 'error', message: expect.any(String) });
      expect(mockCallAIWithRetry).not.toHaveBeenCalled();
      expect(mockRunFormalSpecVerification).not.toHaveBeenCalled();
    }
  });

  it('should reject /verify outside formal specification mode without sending it to the provider', async () => {
    const conversation = createConversation();

    expect(conversation.commandAvailability.enabledCommands).not.toContain(SlashCommand.Verify);
    expect(resolveSlashCompletions('/ver', conversation.lang, conversation.commandAvailability)).toEqual([]);
    expect(conversation.resolveLocalCommand('/verify')).toEqual({
      kind: 'notice',
      message: expect.any(String),
    });

    const outcome = await send(conversation, '/verify', []);

    expect(outcome.kind).toBe('error');
    expect(mockCallAIWithRetry).not.toHaveBeenCalled();
  });

  it('should route Codex /verify through generation, verification, and interpretation in the TUI', async () => {
    mockInitializeSession.mockReturnValueOnce({
      provider: { setup: vi.fn(), getRuntimeInstructions: vi.fn(() => null) },
      providerType: 'codex',
      model: 'codex-model',
      lang: 'en',
      personaName: 'interactive',
      sessionId: undefined,
    });
    const plan = createPlan();
    const conversation = createConversation({
      plan: {
        ...plan,
        strategy: { ...plan.strategy, formalSpec: true },
      },
      persistSession: false,
    });
    mockRunFormalSpecVerification.mockResolvedValueOnce({
      verdict: 'passed',
      verificationStarted: true,
      quint: { status: 'passed' },
      alloy: { status: 'passed' },
      artifacts: {
        runDirectory: '/repo/.takt/runs/verify-test',
        specifications: { quint: '/repo/.takt/runs/verify-test/specs/spec.qnt' },
        parseJson: '/repo/.takt/runs/verify-test/specs/parse.json',
        logs: {
          'quint-run': {
            stdout: '/repo/.takt/runs/verify-test/logs/quint-run.stdout.log',
            stderr: '/repo/.takt/runs/verify-test/logs/quint-run.stderr.log',
          },
        },
      },
    });
    mockCallAIWithRetry
      .mockResolvedValueOnce({
        result: { content: '```quint\nmodule currentAgreement {}\n```', sessionId: 'session-1', success: true },
        sessionId: 'session-1',
      })
      .mockResolvedValueOnce({
        result: { content: 'The formal specification passed.', sessionId: 'session-1', success: true },
        sessionId: 'session-1',
      });
    const chunks: string[] = [];
    const abortController = new AbortController();

    const outcome = await send(conversation, '/verify', chunks, abortController.signal);

    expect(outcome).toMatchObject({ kind: 'assistant_response', content: expect.stringContaining('passed') });
    expect(mockCallAIWithRetry).toHaveBeenCalledTimes(2);
    expect(mockRunFormalSpecVerification).toHaveBeenCalledWith(
      '```quint\nmodule currentAgreement {}\n```',
      '/repo',
      { abortSignal: abortController.signal, modelCheckTimeoutSeconds: 300 },
    );
    expect(mockCallAIWithRetry.mock.calls[0]?.[5]).toEqual(expect.objectContaining({
      permissionMode: 'readonly',
      internalAgentIsolation: 'strict-readonly',
    }));
    expect(mockCallAIWithRetry.mock.calls[1]?.[5]).toEqual(expect.objectContaining({
      permissionMode: 'readonly',
      internalAgentIsolation: 'strict-readonly',
      allowReadonlyFileRead: true,
      readonlyFileReadPaths: [
        '/repo/.takt/runs/verify-test/specs/spec.qnt',
        '/repo/.takt/runs/verify-test/specs/parse.json',
        '/repo/.takt/runs/verify-test/logs/quint-run.stdout.log',
        '/repo/.takt/runs/verify-test/logs/quint-run.stderr.log',
      ],
    }));
    expect(mockCallAIWithRetry.mock.calls[1]?.[2]).toEqual(['Read']);
    expect(chunks).toEqual([]);
  });

  it('shows retained verification artifacts when the interpretation response is empty', async () => {
    mockInitializeSession.mockReturnValueOnce({
      provider: { setup: vi.fn(), getRuntimeInstructions: vi.fn(() => null) },
      providerType: 'codex',
      model: 'codex-model',
      lang: 'en',
      personaName: 'interactive',
      sessionId: undefined,
    });
    const plan = createPlan();
    const conversation = createConversation({
      plan: { ...plan, strategy: { ...plan.strategy, formalSpec: true } },
      persistSession: false,
    });
    const runDirectory = '/repo/.takt/runs/verify-empty-interpretation';
    mockRunFormalSpecVerification.mockResolvedValueOnce({
      verdict: 'failed',
      verificationStarted: true,
      quint: { status: 'passed' },
      alloy: { status: 'failed' },
      artifactRetention: { status: 'passed' },
      artifacts: { runDirectory, specifications: {}, logs: {} },
    });
    mockCallAIWithRetry
      .mockResolvedValueOnce({
        result: { content: '```alloy\nrun Scenario for 3\n```', sessionId: 'session-1', success: true },
        sessionId: 'session-1',
      })
      .mockResolvedValueOnce({ result: null, sessionId: 'session-1' });

    const outcome = await send(conversation, '/verify', []);

    expect(outcome).toMatchObject({
      kind: 'error',
      message: `${getLabel('tui.errors.emptyAiResponse', 'en')}\n\nVerification specifications and logs retained at: ${runDirectory}\nRemove this directory manually when it is no longer needed.`,
      retainedArtifactsMessage: expect.stringContaining(runDirectory),
    });
  });

  it('passes retained artifact notification through an interrupted verification submission', async () => {
    const plan = createPlan();
    const conversation = createConversation({ plan: { ...plan, strategy: { ...plan.strategy, formalSpec: true } } });
    const controller = new AbortController();
    const runDirectory = '/repo/.takt/runs/verify-interrupted';
    mockCallAIWithRetry.mockResolvedValueOnce({ result: { content: '```alloy\nrun Scenario for 3\n```', success: true } });
    mockRunFormalSpecVerification.mockImplementationOnce(async () => {
      controller.abort();
      return { verdict: 'failed', verificationStarted: true, quint: { status: 'skipped' }, alloy: { status: 'failed' }, artifactRetention: { status: 'passed' }, artifacts: { runDirectory, specifications: {}, logs: {} } };
    });

    const outcome = await send(conversation, '/verify', [], controller.signal);

    expect(outcome).toMatchObject({ kind: 'error', message: expect.stringContaining(runDirectory), retainedArtifactsMessage: expect.stringContaining(runDirectory) });
    expect(mockCallAIWithRetry).toHaveBeenCalledTimes(1);
  });

  it('should pass the plan model-check timeout to the TUI verifier', async () => {
    const plan = createPlan();
    const conversation = createConversation({
      plan: {
        ...plan,
        strategy: { ...plan.strategy, formalSpec: true, modelCheckTimeoutSeconds: 9 },
      },
      persistSession: false,
    });
    mockCallAIWithRetry
      .mockResolvedValueOnce({
        result: { content: '```quint\nmodule currentAgreement {}\n```', sessionId: 'session-1', success: true },
        sessionId: 'session-1',
      })
      .mockResolvedValueOnce({
        result: { content: 'The formal specification passed.', sessionId: 'session-1', success: true },
        sessionId: 'session-1',
      });

    await send(conversation, '/verify', []);

    expect(mockRunFormalSpecVerification).toHaveBeenCalledWith(
      expect.any(String),
      '/repo',
      { abortSignal: expect.any(AbortSignal), modelCheckTimeoutSeconds: 9 },
    );
  });

  it('should leave /replay unavailable while assistant /retry uses the task handoff', () => {
    const conversation = createConversation();

    expect(conversation.resolveLocalCommand('/replay')).toEqual({
      kind: 'notice',
      message: getLabel('instruct.ui.replayNoOrder', 'en'),
    });
    expect(conversation.resolveLocalCommand('/retry')).toMatchObject({ kind: 'handoff' });
    expect(conversation.commandAvailability).toMatchObject({
      enableRetryCommand: false,
      hasPreviousOrder: false,
      enableSettingsCommands: true,
      enableTellCommand: true,
    });
    expect(conversation.commandAvailability.enableAssistantRetryCommands).toBe(true);
    expect(conversation.commandAvailability.enabledCommands).toEqual(
      expect.arrayContaining([SlashCommand.Go, SlashCommand.Cancel]),
    );
    expect(conversation.commandAvailability.enabledCommands).not.toContain(SlashCommand.Verify);
  });

  it('should treat an empty previous order as no order, like the readline loop', () => {
    const plan = createPlan();
    const conversation = createTuiConversation({
      cwd: '/repo',
      plan: {
        ...plan,
        strategy: Object.assign({}, plan.strategy, {
          ...plan.strategy,
          previousOrderContent: '',
          enableRetryCommand: true,
          enableAssistantRetryCommands: false,
        }),
      },
      attachmentStore: createSessionImageAttachmentStore('/repo'),
    });

    expect(conversation.resolveLocalCommand('/replay')).toEqual({
      kind: 'notice',
      message: getLabel('instruct.ui.replayNoOrder', 'en'),
    });
    expect(conversation.resolveLocalCommand('/retry')).toEqual({
      kind: 'notice',
      message: getLabel('interactive.ui.retryNoOrder', 'en'),
      operationResult: true,
    });
    expect(conversation.commandAvailability).toMatchObject({
      enableRetryCommand: true,
      hasPreviousOrder: false,
      enableTellCommand: true,
    });
    expect(conversation.commandAvailability.enabledCommands).not.toContain(SlashCommand.Verify);
  });

  it('should resubmit a previous order that has content', () => {
    const plan = createPlan();
    const conversation = createTuiConversation({
      cwd: '/repo',
      plan: {
        ...plan,
        strategy: Object.assign({}, plan.strategy, {
          ...plan.strategy,
          previousOrderContent: '# Previous order',
          enableRetryCommand: true,
          enableAssistantRetryCommands: false,
        }),
      },
      attachmentStore: createSessionImageAttachmentStore('/repo'),
    });

    expect(conversation.resolveLocalCommand('/replay'))
      .toEqual({ kind: 'execute', task: '# Previous order', origin: 'replay' });
    expect(conversation.resolveLocalCommand('/retry'))
      .toEqual({ kind: 'choose_action', task: '# Previous order', origin: 'retry' });
    expect(conversation.commandAvailability).toMatchObject({
      enableRetryCommand: true,
      hasPreviousOrder: true,
      enableTellCommand: true,
    });
    expect(conversation.commandAvailability.enabledCommands).not.toContain(SlashCommand.Verify);
  });

  it('should build /go from the mode prompt builder and mark where the task came from', async () => {
    // Retry and Instruct revise the task's order.md instead of writing a new
    // instruction, and they record that the task came from `/go` so the caller
    // knows to persist the revision.
    const plan = createPlan();
    const summaryPromptBuilder = vi.fn(() => 'revise this order');
    const conversation = createTuiConversation({
      cwd: '/repo',
      plan: {
        ...plan,
        strategy: { ...plan.strategy, summaryPromptBuilder, trackResultSource: true },
      },
      attachmentStore: createSessionImageAttachmentStore('/repo'),
    });

    await send(conversation, 'describe the change', []);
    mockCallAIWithRetry.mockResolvedValueOnce({
      result: { content: 'Revised order', sessionId: undefined, success: true },
      sessionId: undefined,
    });
    const outcome = await send(conversation, '/go', []);

    expect(summaryPromptBuilder).toHaveBeenCalledWith(expect.objectContaining({
      history: [
        { role: 'user', content: 'describe the change' },
        { role: 'assistant', content: 'Assistant answer' },
      ],
      userNote: '',
      lang: 'en',
    }));
    expect(mockCallAIWithRetry.mock.calls.at(-1)?.[0]).toBe('revise this order');
    expect(outcome).toEqual({
      kind: 'task_instruction',
      task: 'Revised order',
      origin: 'go',
      notices: [],
    });
  });

  it('should say a task came from /go even where the mode does not publish it', async () => {
    const conversation = createConversation();

    await send(conversation, 'describe the change', []);
    mockCallAIWithRetry.mockResolvedValueOnce({
      result: { content: 'Task instruction', sessionId: undefined, success: true },
      sessionId: undefined,
    });

    // The origin decides which selector runs and what a rejected draft means, so
    // it travels with every task; only publishing it on the result is optional.
    expect(await send(conversation, '/go', []))
      .toEqual({ kind: 'task_instruction', task: 'Task instruction', origin: 'go', notices: [] });
    expect(conversation.tracksResultSource).toBe(false);
  });

  it('should put a rejected /go draft back into the conversation', async () => {
    const plan = createPlan();
    const summaryPromptBuilder = vi.fn(() => 'revise this order');
    const conversation = createTuiConversation({
      cwd: '/repo',
      plan: { ...plan, strategy: { ...plan.strategy, summaryPromptBuilder } },
      attachmentStore: createSessionImageAttachmentStore('/repo'),
    });

    conversation.recordRejectedDraft?.('rejected draft');
    mockCallAIWithRetry.mockResolvedValueOnce({
      result: { content: 'Second order', sessionId: undefined, success: true },
      sessionId: undefined,
    });
    await send(conversation, '/go', []);

    // The next revision starts from what was proposed, not from nothing.
    expect(summaryPromptBuilder).toHaveBeenLastCalledWith(expect.objectContaining({
      history: [{ role: 'assistant', content: 'rejected draft' }],
    }));
  });

  it('should refuse the commands a guarded mode did not enable', () => {
    const plan = createPlan();
    const conversation = createTuiConversation({
      cwd: '/repo',
      plan: {
        ...plan,
        strategy: {
          ...plan.strategy,
          previousOrderContent: 'previous order',
          trackResultSource: true,
          enabledCommands: [
            SlashCommand.Go,
            SlashCommand.Replay,
            SlashCommand.Cancel,
            SlashCommand.Resume,
            SlashCommand.PasteImage,
          ],
        },
      },
      attachmentStore: createSessionImageAttachmentStore('/repo'),
    });

    // Not on the mode's list: the line is text, exactly as the readline loop
    // treats it once `enabledCommands` is set.
    expect(conversation.isCommandLine('/accept')).toBe(false);
    expect(conversation.resolveLocalCommand('/accept')).toBeNull();
    expect(conversation.isCommandLine('/replay')).toBe(true);
    expect(conversation.resolveLocalCommand('/replay'))
      .toEqual({ kind: 'execute', task: 'previous order', origin: 'replay' });
    expect(conversation.tracksResultSource).toBe(true);
  });

  it('should add /verify to the actual task-action plan and execute it when formal specification mode is enabled', async () => {
    const instructOptions = {
      cwd: '/repo',
      branchContext: 'branch context',
      branchName: 'feature/verify',
      taskName: 'verify command',
      taskContent: 'add formal verification',
      retryNote: '',
      workflowContext: WORKFLOW_CONTEXT,
    } as const;
    mockResolveFormalSpecConfigurationWithoutPrompt.mockReturnValueOnce({
      mode: true,
      comments: true,
      modelCheckTimeoutSeconds: 300,
    });
    const formalPlan = createInstructConversationPlan('/repo', instructOptions);
    expect(formalPlan.strategy.enabledCommands).toContain(SlashCommand.Verify);
    const formalConversation = createTuiConversation({
      cwd: '/repo',
      plan: formalPlan,
      workflowContext: WORKFLOW_CONTEXT,
      attachmentStore: createSessionImageAttachmentStore('/repo'),
      persistSession: false,
    });
    expect(resolveSlashCompletions('/ver', 'en', formalConversation.commandAvailability))
      .toEqual([{ command: '/verify', description: expect.any(String) }]);
    expect(formalConversation.isCommandLine('/verify')).toBe(true);
    mockCallAIWithRetry
      .mockResolvedValueOnce({
        result: { content: '```quint\nmodule taskActionAgreement {}\n```', sessionId: undefined, success: true },
        sessionId: undefined,
      })
      .mockResolvedValueOnce({
        result: { content: 'The task-action specification passed.', sessionId: undefined, success: true },
        sessionId: undefined,
      });
    const outcome = await send(formalConversation, '/verify', []);
    expect(outcome).toMatchObject({ kind: 'assistant_response', content: expect.stringContaining('passed') });
    expect(mockRunFormalSpecVerification).toHaveBeenCalledWith(
      '```quint\nmodule taskActionAgreement {}\n```',
      '/repo',
      { abortSignal: expect.any(AbortSignal), modelCheckTimeoutSeconds: 300 },
    );
  });

  it('should keep /verify unavailable in a regular task-action plan', async () => {
    const instructOptions = {
      cwd: '/repo',
      branchContext: 'branch context',
      branchName: 'feature/verify',
      taskName: 'verify command',
      taskContent: 'add formal verification',
      retryNote: '',
      workflowContext: WORKFLOW_CONTEXT,
    } as const;
    mockResolveFormalSpecConfigurationWithoutPrompt.mockReturnValueOnce({
      mode: false,
      comments: true,
      modelCheckTimeoutSeconds: 300,
    });
    const regularPlan = createInstructConversationPlan('/repo', instructOptions);
    expect(regularPlan.strategy.enabledCommands).not.toContain(SlashCommand.Verify);
    const regularConversation = createTuiConversation({
      cwd: '/repo',
      plan: regularPlan,
      attachmentStore: createSessionImageAttachmentStore('/repo'),
      persistSession: false,
    });
    expect(resolveSlashCompletions('/ver', 'en', regularConversation.commandAvailability)).toEqual([]);
    expect(regularConversation.isCommandLine('/verify')).toBe(true);
    mockCallAIWithRetry.mockClear();
    mockRunFormalSpecVerification.mockClear();
    expect(regularConversation.resolveLocalCommand('/verify')).toEqual({
      kind: 'notice',
      message: expect.any(String),
    });
    const unavailable = await send(regularConversation, '/verify', []);
    expect(unavailable).toMatchObject({ kind: 'error', message: expect.any(String) });
    expect(mockCallAIWithRetry).not.toHaveBeenCalled();
    expect(mockRunFormalSpecVerification).not.toHaveBeenCalled();
  });

  it('should send a command the mode disabled to the provider as text', async () => {
    const plan = createPlan();
    const conversation = createTuiConversation({
      cwd: '/repo',
      plan: {
        ...plan,
        strategy: {
          ...plan.strategy,
          enabledCommands: [SlashCommand.Go, SlashCommand.Cancel],
        },
      },
      attachmentStore: createSessionImageAttachmentStore('/repo'),
    });

    const outcome = await send(conversation, '/accept', []);

    // The session reads the same allow-list as the front-end, so a line the mode
    // disabled is not re-read as a command it happens to understand.
    expect(outcome).toMatchObject({ kind: 'assistant_response' });
    expect(mockCallAIWithRetry.mock.calls.at(-1)?.[0]).toContain('/accept');
  });

  it('should send /retry through the mode selector with its own source', () => {
    const plan = createPlan();
    const conversation = createTuiConversation({
      cwd: '/repo',
      plan: {
        ...plan,
        strategy: {
          ...plan.strategy,
          enableRetryCommand: true,
          enableAssistantRetryCommands: false,
          previousOrderContent: 'previous order',
          trackResultSource: true,
        },
      },
      attachmentStore: createSessionImageAttachmentStore('/repo'),
    });

    expect(conversation.resolveLocalCommand('/retry'))
      .toEqual({ kind: 'choose_action', task: 'previous order', origin: 'retry' });
  });

  it('should hand /resume and /paste-image back to the caller', () => {
    const conversation = createConversation();

    expect(conversation.resolveLocalCommand('/resume')).toEqual({ kind: 'resume_session' });
    expect(conversation.resolveLocalCommand('/paste-image')).toEqual({ kind: 'paste_image' });
  });

  it('should accept the latest assistant response only after one exists', async () => {
    const conversation = createConversation();

    expect(conversation.resolveLocalCommand('/accept')).toEqual({
      kind: 'notice',
      message: getLabel('interactive.ui.acceptNoAssistant', 'en'),
    });

    await send(conversation, 'hello', []);

    expect(conversation.resolveLocalCommand('/accept')).toEqual({
      kind: 'execute',
      task: 'Assistant answer',
      origin: 'accept',
    });
  });
});
