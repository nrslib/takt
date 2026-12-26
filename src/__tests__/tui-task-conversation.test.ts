/**
 * The retry and instruct conversations on the TUI: the mode's own action
 * selector is what decides, and `/retry` / `/replay` are gated exactly as the
 * readline loop gates them.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SlashCommand } from '../shared/constants.js';
import type { InteractiveImageAttachment } from '../features/interactive/imageAttachments.js';

const { mockRunTuiConversation, mockCreateTuiConversation, sessionStoreCalls, sessionStoreAttachments } = vi.hoisted(() => ({
  mockRunTuiConversation: vi.fn(),
  mockCreateTuiConversation: vi.fn(),
  sessionStoreCalls: [] as unknown[][],
  sessionStoreAttachments: [] as InteractiveImageAttachment[],
}));

vi.mock('../features/tui/conversationRunner.js', () => ({
  runTuiConversation: (...args: unknown[]) => mockRunTuiConversation(...args),
}));

vi.mock('../features/tui/tuiConversation.js', () => ({
  createTuiConversation: (...args: unknown[]) => mockCreateTuiConversation(...args),
}));

vi.mock('../features/interactive/imageAttachments.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../features/interactive/imageAttachments.js')>();
  return {
    ...actual,
    createSessionImageAttachmentStore: (...args: unknown[]) => {
      sessionStoreCalls.push(args);
      return {
        saveImage: vi.fn(),
        listAttachments: () => [...sessionStoreAttachments],
        cleanup: vi.fn(),
        seal: vi.fn(),
      };
    },
  };
});

import { runTuiTaskConversation } from '../features/tui/runTuiTask.js';
import type { ConversationStrategy } from '../features/interactive/conversationLoop.js';
import type { ConversationPlan } from '../features/interactive/conversationPlan.js';
import { makeSessionContext } from './test-helpers.js';

function createPlan(strategy: Partial<ConversationStrategy>): ConversationPlan {
  return {
    ctx: makeSessionContext({ personaName: 'retry' }),
    strategy: {
      systemPrompt: 'system',
      allowedTools: [],
      transformPrompt: (message: string) => message,
      introMessage: 'Retry mode - describe additional instructions.',
      modelCheckTimeoutSeconds: strategy.modelCheckTimeoutSeconds ?? 300,
      ...strategy,
      formalSpec: strategy.formalSpec ?? false,
    },
  };
}

beforeEach(() => {
  // Module-scope state: a later assertion on `at(-1)` must not read a call some
  // earlier test made.
  sessionStoreCalls.length = 0;
  sessionStoreAttachments.length = 0;
  vi.clearAllMocks();
});

describe('runTuiTaskConversation', () => {
  it('should open with the intro and use the mode selector for a finished summary', async () => {
    const selectAction = vi.fn().mockResolvedValue('save_task');
    mockRunTuiConversation.mockImplementation(async (options: {
      initialEntries: { role: string; content: string }[];
      chooseAction: (
      task: string,
      source?: string,
    ) => Promise<{ action: string; task: string } | null>;
      submitMode: string;
      autoSubmit: boolean;
    }) => {
      expect(options.initialEntries).toEqual([
        { role: 'system', content: 'Retry mode - describe additional instructions.' },
      ]);
      expect(options.submitMode).toBe('chat');
      expect(options.autoSubmit).toBe(false);
      // The mode's own selector decides, not the workflow one.
      expect(await options.chooseAction('proposed task'))
        .toEqual({ action: 'save_task', task: 'proposed task' });
      return { action: 'save_task', task: 'proposed task' };
    });

    const result = await runTuiTaskConversation({
      cwd: '/repo',
      plan: createPlan({ selectAction }),
    });

    expect(result).toMatchObject({ action: 'save_task', task: 'proposed task' });
    expect(selectAction).toHaveBeenCalledWith('proposed task', 'en');
  });

  it('should revise the order with the mode selector when the task came from /go', async () => {
    const selectGoAction = vi.fn().mockResolvedValue('execute');
    const selectRetryAction = vi.fn().mockResolvedValue('execute');
    const selectAction = vi.fn().mockResolvedValue('save_task');
    const normalizeSummaryTask = vi.fn((task: string) => ({
      task: `${task}\n\n## Attachments`,
      attachments: [],
    }));
    mockRunTuiConversation.mockImplementation(async (options: {
      chooseAction: (
        task: string,
        source?: string,
      ) => Promise<{ action: string; task: string } | null>;
    }) => {
      // A `/go` draft is confirmed with the approve/reject selector, and what it
      // shows is the draft with its attachment list already appended.
      expect(await options.chooseAction('revised order', 'go')).toEqual({
        action: 'execute',
        task: 'revised order\n\n## Attachments',
      });
      expect(selectGoAction).toHaveBeenCalledWith('revised order\n\n## Attachments', 'en');
      expect(selectAction).not.toHaveBeenCalled();

      // `/retry` resubmits the order the mode already has, unnormalized.
      expect(await options.chooseAction('previous order', 'retry'))
        .toEqual({ action: 'execute', task: 'previous order' });
      expect(selectRetryAction).toHaveBeenCalledWith('previous order', 'en');
      expect(normalizeSummaryTask).toHaveBeenCalledTimes(1);

      // Anything else keeps the mode's plain selector.
      expect(await options.chooseAction('some task'))
        .toEqual({ action: 'save_task', task: 'some task' });
      return { action: 'cancel', task: '' };
    });

    await runTuiTaskConversation({
      cwd: '/repo',
      plan: createPlan({
        selectAction,
        selectGoAction,
        selectRetryAction,
        normalizeSummaryTask,
      }),
    });
  });

  it('should number pasted images past the ones the canonical order already has', async () => {
    mockRunTuiConversation.mockResolvedValue({ action: 'cancel', task: '' });

    await runTuiTaskConversation({
      cwd: '/repo',
      plan: createPlan({ initialImageAttachmentIndex: 3 }),
    });

    expect(sessionStoreCalls.at(-1)).toEqual(['/repo', undefined, 3]);
  });

  it('should hand the model of the session to the status row', async () => {
    mockRunTuiConversation.mockImplementation(async (options: { modelLabel: () => string }) => {
      // Read per mount, so a session swapped mid-run is reflected.
      expect(options.modelLabel()).toBe('Model: mock/mock-model');
      return { action: 'cancel', task: '' };
    });

    await runTuiTaskConversation({ cwd: '/repo', plan: createPlan({}) });
  });

  it('should keep the conversation command availability live through the task wrapper', async () => {
    let availability: Record<string, unknown> = { enableRetryCommand: false };
    mockCreateTuiConversation.mockReturnValue({
      get commandAvailability() {
        return availability;
      },
      submit: vi.fn().mockResolvedValue({ kind: 'assistant_response', content: 'ok' }),
      createInstruction: vi.fn(),
      resumeSession: vi.fn(async () => {
        availability = { enableRetryCommand: true };
        return undefined;
      }),
    });
    mockRunTuiConversation.mockImplementation(async (options: {
      conversation: {
        readonly commandAvailability: Record<string, unknown>;
        resumeSession: (sessionId: string) => Promise<string | undefined>;
      };
    }) => {
      expect(options.conversation.commandAvailability).toEqual({ enableRetryCommand: false });
      await options.conversation.resumeSession('session-1');
      expect(options.conversation.commandAvailability).toEqual({ enableRetryCommand: true });
      return { action: 'cancel', task: '' };
    });

    await runTuiTaskConversation({ cwd: '/repo', plan: createPlan({}) });
  });

  it('should delegate image selection to the conversation', async () => {
    const selectImages = vi.fn((text: string) =>
      text.includes('[Image #1]') ? ['[Image #1]'] : []);
    mockCreateTuiConversation.mockReturnValue({
      selectImages,
      submit: vi.fn(),
      createInstruction: vi.fn(),
      resumeSession: vi.fn(),
    });
    mockRunTuiConversation.mockImplementation(async (options: {
      conversation: { selectImages: (text: string) => readonly string[] };
    }) => {
      expect(options.conversation.selectImages('use [Image #1]')).toEqual(['[Image #1]']);
      return { action: 'cancel', task: '' };
    });

    await runTuiTaskConversation({ cwd: '/repo', plan: createPlan({}) });

    expect(selectImages).toHaveBeenCalledWith('use [Image #1]');
  });

  it('should delegate image withdrawal to the conversation', async () => {
    const withdrawImages = vi.fn();
    mockCreateTuiConversation.mockReturnValue({
      withdrawImages,
      submit: vi.fn(),
      createInstruction: vi.fn(),
      resumeSession: vi.fn(),
    });
    mockRunTuiConversation.mockImplementation(async (options: {
      conversation: { withdrawImages: (text: string, queued: readonly string[]) => void };
    }) => {
      options.conversation.withdrawImages('use [Image #1]', ['[Image #2]']);
      return { action: 'cancel', task: '' };
    });

    await runTuiTaskConversation({ cwd: '/repo', plan: createPlan({}) });

    expect(withdrawImages).toHaveBeenCalledWith('use [Image #1]', ['[Image #2]']);
  });

  it('should give the summary confirmation and the result only the sent images', async () => {
    sessionStoreAttachments.push(
      { placeholder: '[Image #1]', tempPath: '/tmp/image-1.png', fileName: 'image-1.png' },
      { placeholder: '[Image #2]', tempPath: '/tmp/image-2.png', fileName: 'image-2.png' },
      { placeholder: '[Image #3]', tempPath: '/tmp/image-3.png', fileName: 'image-3.png' },
    );
    mockCreateTuiConversation.mockReturnValue({
      submit: vi.fn().mockResolvedValue({ kind: 'assistant_response', content: 'ok' }),
      createInstruction: vi.fn().mockResolvedValue({
        kind: 'task_instruction', task: 'draft', origin: 'go', notices: [],
      }),
    });
    const submitInput = (text: string, images?: readonly string[]) => ({
      text,
      ...(images === undefined ? {} : { images }),
      abortSignal: new AbortController().signal,
      onAssistantChunk: vi.fn(),
    });
    const normalizeSummaryTask = vi.fn((
      task: string,
      attachments: readonly InteractiveImageAttachment[],
    ) => ({
      task: `${task} [${attachments.map((attachment) => attachment.placeholder).join(', ')}]`,
      attachments,
    }));
    const selectGoAction = vi.fn().mockResolvedValue('execute');
    mockRunTuiConversation.mockImplementation(async (options: {
      conversation: {
        submit: (value: { text: string }) => Promise<unknown>;
        createInstruction: (value: { text: string }) => Promise<unknown>;
      };
      chooseAction: (
        task: string,
        origin?: string,
      ) => Promise<{ action: string; task: string } | null>;
    }) => {
      await options.conversation.submit(submitInput('use [Image #1]', ['[Image #1]']));
      await options.conversation.createInstruction(submitInput('and [Image #3]', ['[Image #3]']));
      const chosen = await options.chooseAction('revised order', 'go');
      expect(chosen).toEqual({
        action: 'execute',
        task: 'revised order [[Image #1], [Image #3]]',
      });
      return { action: 'execute', task: chosen?.task ?? '' };
    });

    let result: Awaited<ReturnType<typeof runTuiTaskConversation>> | undefined;
    try {
      result = await runTuiTaskConversation({
        cwd: '/repo',
        plan: createPlan({ selectGoAction, normalizeSummaryTask }),
      });
      expect(normalizeSummaryTask).toHaveBeenCalledExactlyOnceWith('revised order', [
        sessionStoreAttachments[0],
        sessionStoreAttachments[2],
      ]);
      expect(selectGoAction).toHaveBeenCalledWith(
        'revised order [[Image #1], [Image #3]]',
        'en',
      );
      expect(result.attachments).toEqual([
        sessionStoreAttachments[0],
        sessionStoreAttachments[2],
      ]);
      expect(mockCreateTuiConversation).toHaveBeenCalledOnce();
      const conversationOptions = mockCreateTuiConversation.mock.calls[0]?.[0] as {
        sentImageAttachments?: { list(): readonly InteractiveImageAttachment[] };
      } | undefined;
      expect(conversationOptions?.sentImageAttachments).toBeDefined();
      expect(conversationOptions?.sentImageAttachments?.list()).toEqual([
        sessionStoreAttachments[0],
        sessionStoreAttachments[2],
      ]);
    } finally {
      result?.cleanupAttachments?.();
    }
  });

  it('should not give the summary confirmation or result an image saved after its placeholder was sent', async () => {
    mockCreateTuiConversation.mockReturnValue({
      submit: vi.fn().mockResolvedValue({ kind: 'assistant_response', content: 'ok' }),
      createInstruction: vi.fn(),
    });
    const submitInput = (text: string, images?: readonly string[]) => ({
      text,
      ...(images === undefined ? {} : { images }),
      abortSignal: new AbortController().signal,
      onAssistantChunk: vi.fn(),
    });
    const normalizeSummaryTask = vi.fn((
      task: string,
      attachments: readonly InteractiveImageAttachment[],
    ) => ({ task, attachments }));
    const selectGoAction = vi.fn().mockResolvedValue('execute');
    mockRunTuiConversation.mockImplementation(async (options: {
      conversation: {
        submit: (value: { text: string }) => Promise<unknown>;
      };
      chooseAction: (
        task: string,
        origin?: string,
      ) => Promise<{ action: string; task: string } | null>;
    }) => {
      await options.conversation.submit(submitInput('look at [Image #1] before any image is saved', []));
      sessionStoreAttachments.push({
        placeholder: '[Image #1]',
        tempPath: '/tmp/image-1.png',
        fileName: 'image-1.png',
      });
      const chosen = await options.chooseAction('revised order', 'go');
      expect(chosen).toEqual({ action: 'execute', task: 'revised order' });
      return { action: 'execute', task: chosen?.task ?? '' };
    });

    let result: Awaited<ReturnType<typeof runTuiTaskConversation>> | undefined;
    try {
      result = await runTuiTaskConversation({
        cwd: '/repo',
        plan: createPlan({ selectGoAction, normalizeSummaryTask }),
      });
      expect(normalizeSummaryTask).toHaveBeenCalledExactlyOnceWith('revised order', []);
      expect(result.attachments).toBeUndefined();
      expect(result.cleanupAttachments).toBeDefined();
    } finally {
      result?.cleanupAttachments?.();
    }
  });
});

describe('retry and replay availability', () => {
  /** Builds the real conversation so its command gating can be exercised. */
  async function resolveCommand(
    strategy: Record<string, unknown>,
    text: string,
  ): Promise<unknown> {
    // `importActual` bypasses the mock registry on its own; unmocking or
    // resetting the module cache would only add side effects.
    const { createTuiConversation } = await vi.importActual<
      typeof import('../features/tui/tuiConversation.js')
    >('../features/tui/tuiConversation.js');
    const conversation = createTuiConversation({
      cwd: '/repo',
      plan: createPlan(strategy),
      attachmentStore: {
        saveImage: vi.fn(),
        listAttachments: () => [],
        cleanup: vi.fn(),
        seal: vi.fn(),
      },
    });
    return { command: conversation.resolveLocalCommand(text), conversation };
  }

  it('should offer /retry only where the mode enabled it', async () => {
    const enabled = await resolveCommand(
      { enableRetryCommand: true, previousOrderContent: 'previous order' },
      SlashCommand.Retry,
    ) as { command: unknown; conversation: { commandAvailability: unknown } };
    // `/retry` puts the previous order through the action selector.
    expect(enabled.command)
      .toEqual({ kind: 'choose_action', task: 'previous order', origin: 'retry' });
    expect(enabled.conversation.commandAvailability)
      .toMatchObject({ enableRetryCommand: true, hasPreviousOrder: true });

    const withoutOrder = await resolveCommand({ enableRetryCommand: true }, SlashCommand.Retry);
    expect(withoutOrder).toMatchObject({ command: { kind: 'notice' } });

    const disabled = await resolveCommand({ previousOrderContent: 'previous order' }, SlashCommand.Retry);
    expect(disabled).toMatchObject({ command: null });
  });

  it('should run /replay without asking when an order exists', async () => {
    const withOrder = await resolveCommand(
      { previousOrderContent: 'previous order' },
      SlashCommand.Replay,
    );
    expect(withOrder).toMatchObject({
      command: { kind: 'execute', task: 'previous order', origin: 'replay' },
    });

    const withoutOrder = await resolveCommand({}, SlashCommand.Replay);
    expect(withoutOrder).toMatchObject({ command: { kind: 'notice' } });
  });

  it('should leave resident TUI setting commands disabled in task conversations', async () => {
    const resolved = await resolveCommand({}, '/model custom-model') as {
      command: unknown;
      conversation: { isCommandLine: (text: string) => boolean };
    };

    expect(resolved.command).toBeNull();
    expect(resolved.conversation.isCommandLine('/model custom-model')).toBe(false);
  });
});
