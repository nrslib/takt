/**
 * Tests for the runTui lifecycle contract: the readline selectors run on the
 * bare terminal before and between Ink mounts, the terminal is released around
 * each of them, and the conversation result reaches the caller.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskHistorySummaryItem } from '../features/interactive/interactive-summary-types.js';
import type { ConversationViewProps } from '../features/tui/ConversationView.js';
import type { RunTuiOptions } from '../features/tui/runTui.js';
import type {
  TuiConversationWithSourceContext,
  TuiLocalCommand,
} from '../features/tui/tuiConversation.js';
import type { GitProvider, Issue } from '../infra/git/index.js';
import type { ProviderAgent, ProviderCallOptions } from '../infra/providers/index.js';
import { SlashCommand } from '../shared/constants.js';
import { matchSlashCommand } from '../features/interactive/commandMatcher.js';
import { filterSlashCommands } from '../features/interactive/slashCommandRegistry.js';
import {
  selectNamedImages,
  type ImageAttachmentStore,
  type InteractiveImageAttachment,
} from '../features/interactive/imageAttachments.js';
import { getLabel } from '../shared/i18n/index.js';
import { describeExecutionResult } from '../features/interactive/operationFeedback.js';
import { expectUndeliveredPrompt } from './helpers/undelivered.js';
import { inspectProviderInstallation } from '../infra/managed-providers/loader.js';

const {
  mockRender,
  mockCreateTuiConversation,
  mockDetermineWorkflow,
  mockSelectInteractiveMode,
  mockSelectInteractiveProvider,
  mockSelectRecentSession,
  mockSelectAction,
  mockGetWorkflowDescription,
  mockLoadPersonaSessions,
  mockResolveAssistantProviderModel,
  mockRunTellCommand,
  mockRunAssistantRetryCommand,
  mockInfo,
  mockWatchProcessExit,
  mockReleaseProcessExit,
  mockGetGitProvider,
  mockUpdatePersonaSession,
  storeOverride,
  realTuiConversation,
  mockResolveFormalSpecConfiguration,
} = vi.hoisted(() => ({
  mockRender: vi.fn(),
  mockCreateTuiConversation: vi.fn(),
  mockDetermineWorkflow: vi.fn(),
  mockSelectInteractiveMode: vi.fn(),
  mockSelectInteractiveProvider: vi.fn(),
  mockSelectRecentSession: vi.fn(),
  mockSelectAction: vi.fn(),
  mockGetWorkflowDescription: vi.fn(),
  mockLoadPersonaSessions: vi.fn(),
  mockResolveAssistantProviderModel: vi.fn(),
  mockRunTellCommand: vi.fn(),
  mockRunAssistantRetryCommand: vi.fn(),
  mockInfo: vi.fn(),
  mockWatchProcessExit: vi.fn(),
  mockReleaseProcessExit: vi.fn(),
  mockGetGitProvider: vi.fn(),
  mockUpdatePersonaSession: vi.fn(),
  /** Lets one test hand runTui a real store in a temp directory. */
  storeOverride: { current: undefined as ((cwd: string) => unknown) | undefined },
  /** Lets persistence coverage use the production conversation/session factory. */
  realTuiConversation: { current: false },
  mockResolveFormalSpecConfiguration: vi.fn(),
}));

vi.mock('../features/interactive/taskInstructionFormat.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../features/interactive/taskInstructionFormat.js')>()),
  resolveFormalSpecConfiguration: mockResolveFormalSpecConfiguration,
}));

const recordWriteFailure = vi.hoisted(() => ({ enabled: false }));
vi.mock('../infra/config/project/sessionStore.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../infra/config/project/sessionStore.js')>();
  return { ...actual, writeFileAtomic: (...args: Parameters<typeof actual.writeFileAtomic>) => {
    if (recordWriteFailure.enabled && String(args[0]).endsWith('interactive-sessions.json')) throw new Error('write failed');
    return actual.writeFileAtomic(...args);
  } };
});

const mockCreateStore = (cwd: string): unknown => storeOverride.current?.(cwd);

vi.mock('../infra/managed-providers/loader.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../infra/managed-providers/loader.js')>()),
  inspectProviderInstallation: vi.fn(async () => ({ state: 'ready', directory: '/test/managed' })),
}));

vi.mock('ink', () => ({
  render: (...args: unknown[]) => mockRender(...args),
  Static: () => null,
  Box: () => null,
  Text: () => null,
  useInput: () => undefined,
  useCursor: () => ({ setCursorPosition: () => undefined }),
  useStdout: () => ({ stdout: undefined }),
  useWindowSize: () => ({ columns: 100, rows: 24 }),
}));

vi.mock('../features/tui/tuiConversation.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../features/tui/tuiConversation.js')>();
  return {
    ...actual,
    createTuiConversation: (...args: Parameters<typeof actual.createTuiConversation>) =>
      realTuiConversation.current
        ? actual.createTuiConversation(...args)
        : mockCreateTuiConversation(...args),
  };
});

vi.mock('../shared/ui/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../shared/ui/index.js')>()),
  info: (message: string) => mockInfo(message),
}));

vi.mock('../features/tasks/index.js', () => ({
  determineWorkflow: (...args: unknown[]) => mockDetermineWorkflow(...args),
}));

vi.mock('../features/interactive/modeSelection.js', () => ({
  selectInteractiveMode: (...args: unknown[]) => mockSelectInteractiveMode(...args),
}));

vi.mock('../features/interactive/providerSelection.js', () => ({
  selectInteractiveProvider: (...args: unknown[]) => mockSelectInteractiveProvider(...args),
}));

vi.mock('../features/interactive/tellCommand.js', () => ({
  runTellCommand: (...args: unknown[]) => mockRunTellCommand(...args),
}));

vi.mock('../features/interactive/assistantRetryCommand.js', () => ({
  runAssistantRetryCommand: (...args: unknown[]) => mockRunAssistantRetryCommand(...args),
}));

vi.mock('../features/interactive/assistantConfig.js', () => ({
  resolveAssistantProviderModel: (...args: unknown[]) => mockResolveAssistantProviderModel(...args),
}));

vi.mock('../features/interactive/sessionSelector.js', () => ({
  selectRecentSession: (...args: unknown[]) => mockSelectRecentSession(...args),
}));

vi.mock('../infra/config/paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../infra/config/paths.js')>();
  return {
    ...actual,
    getProjectConfigDir: (projectDir: string) => projectDir === '/repo'
      ? join(actual.getGlobalConfigDir(), 'synthetic-project', '.takt')
      : actual.getProjectConfigDir(projectDir),
    ensureDir: (directory: string) => {
      // The synthetic cwd must not create a directory outside the test sandbox.
      if (directory !== '/repo/.takt') actual.ensureDir(directory);
    },
  };
});

vi.mock('../features/interactive/interactive-summary.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../features/interactive/interactive-summary.js')>()),
  createPostSummaryActionSelector: () => mockSelectAction,
}));

vi.mock('../features/interactive/imageAttachments.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../features/interactive/imageAttachments.js')>();
  return {
    ...actual,
    // Delegates to the real net so the process listener really is registered,
    // and records the calls so the wiring can be asserted.
    cleanupImageAttachmentStoreOnProcessExit: (store: ImageAttachmentStore) => {
      mockWatchProcessExit(store);
      const release = actual.cleanupImageAttachmentStoreOnProcessExit(store);
      return () => {
        mockReleaseProcessExit();
        release();
      };
    },
    createSessionImageAttachmentStore: (cwd: string) =>
      mockCreateStore(cwd) ?? actual.createSessionImageAttachmentStore(cwd),
  };
});

vi.mock('../infra/config/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../infra/config/index.js')>()),
  getWorkflowDescription: (...args: unknown[]) => mockGetWorkflowDescription(...args),
  loadPersonaSessions: (...args: unknown[]) => mockLoadPersonaSessions(...args),
  updatePersonaSession: (...args: unknown[]) => mockUpdatePersonaSession(...args),
}));

vi.mock('../infra/git/index.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getGitProvider: (...args: unknown[]) => mockGetGitProvider(...args),
}));

import { resolveAssistantProviderModelFromConfig, type AssistantCliOverrides } from '../core/config/provider-resolution.js';
import { composeRuntimeProviderOverride } from '../infra/config/runtime-provider/override.js';
import { runTui } from '../features/tui/runTui.js';
import { runTuiTaskConversation } from '../features/tui/runTuiTask.js';
import { makeSessionContext } from './test-helpers.js';
import { takeTerminalOwnership } from '../features/tui/terminalOwnership.js';
import { ProviderNotConfiguredError } from '../features/interactive/sessionInitialization.js';
import { getProvider } from '../infra/providers/index.js';
import * as prompt from '../shared/prompt/index.js';
import { recordTurn } from '../features/interactive/interactiveSessionRecords.js';
import * as sessionExistence from '../features/interactive/interactiveSessionExistence.js';

const originalStdoutWrite = process.stdout.write;

/** Ownership can only be taken again once the previous holder released it. */
function expectTerminalReleased(): void {
  const reacquired = takeTerminalOwnership();
  reacquired.release();
}

const TASK_HISTORY: TaskHistorySummaryItem[] = [];

interface MountedTree {
  conversationProps(): ConversationViewProps;
  exitInk(): void;
  readonly mounts: { readonly count: number };
  readonly unmount: ReturnType<typeof vi.fn>;
}

/**
 * Ink double that records each mount. Every mount gets its own exit promise, so
 * a remount behaves like a fresh tree rather than resolving the previous one.
 */
function scriptRender(): MountedTree {
  const mounts = { count: 0 };
  let rendered: ConversationViewProps | undefined;
  let exitInk: (() => void) | undefined;
  const unmount = vi.fn(() => exitInk?.());

  mockRender.mockImplementation((element: { props: ConversationViewProps }) => {
    mounts.count += 1;
    rendered = element.props;
    let resolveExit!: () => void;
    const exited = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });
    exitInk = resolveExit;
    return {
      unmount,
      clear: () => undefined,
      waitUntilRenderFlush: async () => undefined,
      waitUntilExit: () => exited,
    };
  });

  const requireProps = (): ConversationViewProps => {
    if (!rendered) {
      throw new Error('no Ink tree is mounted');
    }
    return rendered;
  };

  return {
    mounts,
    unmount,
    conversationProps: requireProps,
    exitInk: () => exitInk?.(),
  };
}

function startRun(overrides?: Partial<RunTuiOptions>) {
  const run = runTui({
    cwd: '/repo',
    lang: 'en',
    previewCount: undefined,
    taskHistory: TASK_HISTORY,
    ...overrides,
  });
  // A run can fail before the test attaches its expectation — the selectors are
  // async, so the failure lands during the wait. Marking it handled here keeps
  // that from being reported as an unhandled rejection; the later `rejects`
  // assertion still sees it.
  run.catch(() => undefined);
  return run;
}

function createConversationDouble(
  overrides: Partial<TuiConversationWithSourceContext> = {},
): TuiConversationWithSourceContext & { recordOperationResult: (notice: string) => void } {
  let sourceContext: string | undefined;
  return {
    lang: 'en' as const,
    commandAvailability: {},
    tracksResultSource: false,
    isCommandLine: vi.fn(() => false),
    resolveLocalCommand: vi.fn(() => null),
    submit: vi.fn().mockResolvedValue({ kind: 'assistant_response', content: 'answer' }),
    createInstruction: vi.fn().mockResolvedValue({
      kind: 'task_instruction',
      task: 'instruction',
      origin: 'go',
      notices: [],
    }),
    resumeSession: vi.fn(),
    recordRejectedDraft: vi.fn(),
    recordOperationResult: vi.fn(),
    snapshotHistory: vi.fn(() => []),
    getSessionId: vi.fn(() => undefined),
    setEffort: vi.fn(),
    setSourceContext: vi.fn((nextSourceContext: string) => {
      sourceContext = nextSourceContext;
    }),
    getSourceContext: vi.fn(() => sourceContext),
    selectImages: vi.fn(() => []),
    withdrawImages: vi.fn(),
    pasteClipboardImage: vi.fn(),
    sealImages: vi.fn(),
    saveInlineImage: vi.fn(),
    ...overrides,
  };
}

function createTellAwareConversation(
  enableTellCommand: boolean | undefined,
  overrides: Partial<TuiConversationWithSourceContext> = {},
): TuiConversationWithSourceContext {
  const commandAvailability = { enableTellCommand };
  return createConversationDouble({
    commandAvailability,
    isCommandLine: vi.fn((text: string) =>
      matchSlashCommand(text.trim(), commandAvailability) !== null),
    resolveLocalCommand: vi.fn((text: string): TuiLocalCommand | null => {
      const match = matchSlashCommand(text.trim(), commandAvailability);
      return match?.command === SlashCommand.Tell
        ? { kind: 'handoff', id: 'tell', text: match.text || undefined }
        : null;
    }),
    ...overrides,
  });
}

function installIssueProvider() {
  const checkCliStatus = vi.fn((_cwd?: string) => ({ available: true as const }));
  const fetchIssue = vi.fn((number: number, _cwd?: string): Issue => {
    if (number === 999999) {
      throw new Error('Issue #999999 was not found');
    }
    return {
      number,
      title: `Issue ${number}`,
      body: `Body ${number}`,
      labels: [],
      comments: [],
    };
  });
  mockGetGitProvider.mockReturnValue({
    checkCliStatus,
    fetchIssue,
  } as unknown as GitProvider);
  return { checkCliStatus, fetchIssue };
}

/** Waits until the tree the run mounts next is rendered and its props readable. */
async function waitForMount(tree: MountedTree, expected: number): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (tree.mounts.count >= expected) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`the run never mounted tree #${expected}`);
}

afterEach(() => {
  // A failed teardown test must not leave the process streams swapped.
  process.stdout.write = originalStdoutWrite;
  storeOverride.current = undefined;
  realTuiConversation.current = false;
  recordWriteFailure.enabled = false;
  vi.restoreAllMocks();
  mockSelectAction.mockReset();
});

beforeEach(() => {
  vi.clearAllMocks();
  mockGetGitProvider.mockReset();
  mockUpdatePersonaSession.mockReset();
  realTuiConversation.current = false;
  // clearAllMocks keeps implementations, and some cases install a throwing one.
  mockCreateTuiConversation.mockReset();
  mockResolveFormalSpecConfiguration.mockResolvedValue({ mode: false, comments: true, modelCheckTimeoutSeconds: 300 });
  // The run talks to the conversation between mounts — a resumed session, a
  // rejected draft — so the double answers that contract by default.
  mockCreateTuiConversation.mockReturnValue(createConversationDouble());
  mockDetermineWorkflow.mockResolvedValue('default');
  mockSelectInteractiveMode.mockResolvedValue('assistant');
  mockSelectInteractiveProvider.mockResolvedValue('mock');
  mockResolveAssistantProviderModel.mockImplementation((
    _cwd: string,
    overrides?: { provider?: string; model?: string },
  ) => ({
    runtimeManaged: false,
    provider: overrides?.provider ?? 'mock',
    model: overrides?.model ?? 'mock-model',
  }));
  mockSelectRecentSession.mockResolvedValue(null);
  mockRunTellCommand.mockResolvedValue('The instruction was sent.');
  mockRunAssistantRetryCommand.mockResolvedValue('The task was queued.');
  mockSelectAction.mockResolvedValue('execute');
  mockLoadPersonaSessions.mockReturnValue({});
  mockGetWorkflowDescription.mockReturnValue({
    name: 'default',
    description: 'default workflow',
    workflowStructure: '1. plan',
    stepPreviews: [],
  });
});

describe('runTui', () => {
  it('enables skill expansion on the ordinary conversation view', async () => {
    const tree = scriptRender();
    const run = startRun();
    await waitForMount(tree, 1);
    try {
      expect(tree.conversationProps()).toMatchObject({ enableSkillExpansion: true });
    } finally {
      tree.conversationProps().onExit(
        { kind: 'result', result: { action: 'cancel', task: '' } }, { history: [], queue: [] },
      );
      const result = await run;
      if (result.kind === 'selected') result.result.cleanupAttachments?.();
    }
  });

  it('delegates image selection to the current conversation', async () => {
    const selectImages = vi.fn((text: string) =>
      text.includes('[Image #1]') ? ['[Image #1]'] : []);
    mockCreateTuiConversation.mockReturnValue(createConversationDouble({ selectImages }));
    const tree = scriptRender();
    const run = startRun();
    await waitForMount(tree, 1);
    try {
      expect(tree.conversationProps().conversation.selectImages('use [Image #1]'))
        .toEqual(['[Image #1]']);
      expect(selectImages).toHaveBeenCalledWith('use [Image #1]');
    } finally {
      tree.conversationProps().onExit(
        { kind: 'result', result: { action: 'cancel', task: '' } }, { history: [], queue: [] },
      );
      const result = await run;
      if (result.kind === 'selected') result.result.cleanupAttachments?.();
    }
  });

  it('delegates image withdrawal to the current conversation', async () => {
    const withdrawImages = vi.fn();
    mockCreateTuiConversation.mockReturnValue(createConversationDouble({ withdrawImages }));
    const tree = scriptRender();
    const run = startRun();
    await waitForMount(tree, 1);
    try {
      tree.conversationProps().conversation.withdrawImages('use [Image #1]', ['[Image #2]']);
      expect(withdrawImages).toHaveBeenCalledWith('use [Image #1]', ['[Image #2]']);
    } finally {
      tree.conversationProps().onExit(
        { kind: 'result', result: { action: 'cancel', task: '' } }, { history: [], queue: [] },
      );
      const result = await run;
      if (result.kind === 'selected') result.result.cleanupAttachments?.();
    }
  });

  describe('operation feedback in the same conversation', () => {
    const input = (text: string) => ({
      text, abortSignal: new AbortController().signal, onAssistantChunk: vi.fn(),
    });

    it.each([
      ['tell', 'Sent to running-login-fix (instruction #3).'],
      ['tell', 'Tell cancelled. No instruction was sent.'],
      ['tell', 'Tell target is stale: running-login-fix.'],
      ['tell', 'Tell generation failed: provider unavailable.'],
      ['tell', getLabel('tui.errors.tellSelectionFailed', 'en', { error: 'Interactive selection input exceeds 65536 byte limit' })],
      ['assistant-retry', 'Task saved: retried-login-fix.'],
      ['assistant-retry', 'Retry cancelled. No task was changed.'],
      ['assistant-retry', 'Retry target is stale: failed-login-fix.'],
      ['assistant-retry', 'Retry generation failed: provider unavailable.'],
      ['assistant-requeue', 'Task requeued: failed-login-fix.'],
      ['assistant-requeue', 'Requeue cancelled. No task was changed.'],
      ['assistant-requeue', 'Requeue target is stale: failed-login-fix.'],
      ['assistant-requeue', 'Requeue failed: task storage unavailable.'],
    ] as const)('should retain the %s notice "%s" in history and the next provider input', async (id, notice) => {
      realTuiConversation.current = true;
      const handler = id === 'tell' ? mockRunTellCommand : mockRunAssistantRetryCommand;
      handler.mockResolvedValueOnce(notice);
      const call = vi.fn().mockResolvedValue({
        persona: 'interactive', status: 'done', content: 'Original proposal', timestamp: new Date(),
      });
      const setup = vi.spyOn(getProvider('mock'), 'setup').mockReturnValue({ call });
      const tree = scriptRender();
      const run = startRun();
      try {
        await waitForMount(tree, 1);
        const first = tree.conversationProps();
        await first.conversation.submit(input('Prepare a login fix'));
        first.onExit({ kind: 'handoff', id, text: '' }, { history: ['Prepare a login fix'], queue: [] });
        await waitForMount(tree, 2);

        const next = tree.conversationProps();
        expect(next.initialEntries).toEqual([{ role: 'system', content: notice }]);
        expect(next.conversation.snapshotHistory?.().map((message) => message.content)).toContain(notice);
        expect(next.conversation.snapshotHistory?.().filter((message) => message.operationResult).map((message) => message.content))
          .toEqual([notice]);
        expect(next.conversation.resolveLocalCommand('/accept')).toMatchObject({
          kind: 'execute', task: 'Original proposal', origin: 'accept',
        });
        expect(call).toHaveBeenCalledTimes(1);
        await expect(next.conversation.submit(input('どうなった？'))).resolves.toMatchObject({ kind: 'assistant_response' });
        expect(call.mock.calls[1]?.[0]).toContain(notice);
        expect(call.mock.calls[1]?.[0]).toContain('どうなった？');
        expect(handler).toHaveBeenCalledTimes(1);
      } finally {
        tree.conversationProps().onExit(
          { kind: 'result', result: { action: 'cancel', task: '' } }, { history: [], queue: [] },
        );
        const finished = await run;
        if (finished.kind === 'selected') finished.result.cleanupAttachments?.();
        setup.mockRestore();
      }
    });

    it.each([
      ['save_task', 'Task saved: actual-login-fix.'],
      ['create_issue', 'Issue #42 created. Task saved: actual-issue-fix.'],
      ['create_issue', 'Issue #42 created. No task was saved: disk full.'],
      ['execute', 'Execution finished.'],
      ['execute', describeExecutionResult({ success: false, reason: 'workflow aborted' }, 'en').notice],
      ['execute', describeExecutionResult({ success: false, reason: 'Workflow not found: missing-workflow' }, 'en').notice],
      ['execute', describeExecutionResult({ success: false, reason: 'Managed provider installation was declined' }, 'en').notice],
      ['execute', describeExecutionResult({ success: false }, 'en').notice],
    ] as const)('should record the /go %s result "%s" in the same conversation', async (action, notice) => {
      realTuiConversation.current = true;
      const dispatch = vi.fn().mockResolvedValue({ kind: 'dispatched', notice });
      mockSelectAction.mockResolvedValueOnce(action);
      const call = vi.fn().mockResolvedValue({
        persona: 'interactive', status: 'done', content: 'Original proposal', timestamp: new Date(),
      });
      const setup = vi.spyOn(getProvider('mock'), 'setup').mockReturnValue({ call });
      const tree = scriptRender();
      const run = startRun({ dispatch });
      try {
        await waitForMount(tree, 1);
        const first = tree.conversationProps();
        await first.conversation.submit(input('Prepare a login fix'));
        first.onExit({ kind: 'choose_action', origin: 'go', task: 'Original proposal' }, { history: ['/go'], queue: [] });
        await waitForMount(tree, 2);

        const next = tree.conversationProps();
        expect(next.initialEntries).toEqual([{ role: 'system', content: notice }]);
        expect(next.conversation.snapshotHistory?.().map((message) => message.content)).toContain(notice);
        expect(next.conversation.resolveLocalCommand('/accept')).toMatchObject({
          kind: 'execute', task: 'Original proposal', origin: 'accept',
        });
        expect(call).toHaveBeenCalledTimes(1);
        await next.conversation.submit(input('どうなった？'));
        expect(call.mock.calls[1]?.[0]).toContain(notice);
        expect(call.mock.calls[1]?.[0]).toContain('どうなった？');
        expect(dispatch).toHaveBeenCalledTimes(1);
      } finally {
        tree.conversationProps().onExit(
          { kind: 'result', result: { action: 'cancel', task: '' } }, { history: [], queue: [] },
        );
        const finished = await run;
        if (finished.kind === 'selected') finished.result.cleanupAttachments?.();
        setup.mockRestore();
      }
    });

    it.each(['tell', 'assistant-retry', 'assistant-requeue'] as const)('should record the %s result after a settings rebuild succeeds or fails', async (id) => {
      for (const rebuildFails of [true, false]) {
        realTuiConversation.current = true;
        mockRunTellCommand.mockClear();
        mockRunAssistantRetryCommand.mockClear();
        const handler = id === 'tell' ? mockRunTellCommand : mockRunAssistantRetryCommand;
        const completedNotice = `${id} completed`;
        handler.mockResolvedValue(completedNotice);
        const call = vi.fn().mockResolvedValue({
          persona: 'interactive', status: 'done', content: 'Original proposal', timestamp: new Date(),
        });
        const setup = vi.spyOn(getProvider('mock'), 'setup').mockReturnValue({ call });
        const tree = scriptRender();
        const run = startRun();
        try {
          await waitForMount(tree, 1);
          const first = tree.conversationProps();
          await first.conversation.submit(input('Prepare a login fix'));
          first.onExit({ kind: 'handoff', id: 'model', text: 'temporary-model' }, { history: [], queue: [] });
          await waitForMount(tree, 2);
          if (rebuildFails) {
            mockGetWorkflowDescription.mockImplementationOnce(() => { throw new Error('rebuild failed'); });
          }
          tree.conversationProps().onExit({ kind: 'handoff', id, text: 'follow up' }, { history: [], queue: [] });
          await waitForMount(tree, 3);

          const next = tree.conversationProps();
          const notice = next.initialEntries.find((entry) => entry.role === 'system')?.content;
          expect(notice).toBeDefined();
          if (rebuildFails) {
            expect(notice).toMatch(/failed/i);
            expect(notice).toContain('rebuild failed');
            expect(mockRunTellCommand).not.toHaveBeenCalled();
            expect(mockRunAssistantRetryCommand).not.toHaveBeenCalled();
          } else {
            expect(notice).toBe(completedNotice);
            expect(handler).toHaveBeenCalledTimes(1);
            expect(handler).toHaveBeenCalledWith(expect.objectContaining({
              inlineText: 'follow up',
              ...(id === 'tell' ? {} : { command: id === 'assistant-retry' ? 'retry' : 'requeue' }),
            }));
          }
          const records = next.conversation.snapshotHistory?.().filter((message) => message.operationResult);
          expect(records?.map((message) => message.content)).toEqual([notice]);
          await expect(next.conversation.submit(input('どうなった？'))).resolves.toMatchObject({ kind: 'assistant_response' });
          expect(call).toHaveBeenCalledTimes(2);
          expect(call.mock.calls[1]?.[0]).toContain(notice);
          expect(call.mock.calls[1]?.[0]).toContain('どうなった？');
        } finally {
          tree.conversationProps().onExit(
            { kind: 'result', result: { action: 'cancel', task: '' } }, { history: [], queue: [] },
          );
          const finished = await run;
          if (finished.kind === 'selected') finished.result.cleanupAttachments?.();
          setup.mockRestore();
        }
      }
    });

    it.each(['save_task', 'create_issue', 'execute'] as const)('should record a /go %s exception and process the next question in the same run', async (action) => {
      realTuiConversation.current = true;
      const reason = 'Active task target already exists: login-fix';
      const dispatch = vi.fn().mockRejectedValue(new Error(reason));
      mockSelectAction.mockResolvedValueOnce(action).mockResolvedValue('continue');
      const call = vi.fn().mockResolvedValue({
        persona: 'interactive', status: 'done', content: 'Original proposal', timestamp: new Date(),
      });
      const setup = vi.spyOn(getProvider('mock'), 'setup').mockReturnValue({ call });
      const tree = scriptRender();
      const run = startRun({ dispatch });
      try {
        await waitForMount(tree, 1);
        const first = tree.conversationProps();
        await first.conversation.submit(input('Prepare a login fix'));
        const instruction = await first.conversation.createInstruction(input(''));
        expect(instruction).toMatchObject({ kind: 'task_instruction' });
        if (instruction.kind !== 'task_instruction') throw new Error('Expected a task instruction');
        first.onExit({ kind: 'choose_action', origin: 'go', task: instruction.task }, { history: ['/go'], queue: [] });
        await waitForMount(tree, 2);

        const next = tree.conversationProps();
        const notice = next.initialEntries.find((entry) => entry.role === 'system')?.content;
        expect(notice).toContain(reason);
        expect(next.conversation.snapshotHistory?.().map((message) => message.content)).toContain(notice);
        await next.conversation.submit(input('積まれた？'));
        expect(call.mock.calls[2]?.[0]).toContain(reason);
        expect(call.mock.calls[2]?.[0]).toContain('積まれた？');
        expect(dispatch).toHaveBeenCalledTimes(1);
      } finally {
        tree.conversationProps().onExit(
          { kind: 'result', result: { action: 'cancel', task: '' } }, { history: [], queue: [] },
        );
        const finished = await run.catch(() => undefined);
        if (finished?.kind === 'selected') finished.result.cleanupAttachments?.();
        setup.mockRestore();
      }
    });

    it('should record a cancelled /go save and answer the next question without reopening its selector', async () => {
      realTuiConversation.current = true;
      const dispatch = vi.fn().mockResolvedValue({ kind: 'cancelled', notice: 'Task saving cancelled. No task was saved.' });
      mockSelectAction.mockResolvedValueOnce('save_task').mockResolvedValue('continue');
      const call = vi.fn().mockResolvedValue({
        persona: 'interactive', status: 'done', content: 'Original proposal', timestamp: new Date(),
      });
      const setup = vi.spyOn(getProvider('mock'), 'setup').mockReturnValue({ call });
      const tree = scriptRender();
      const run = startRun({ dispatch });
      try {
        await waitForMount(tree, 1);
        const first = tree.conversationProps();
        await first.conversation.submit(input('Prepare a login fix'));
        first.onExit({ kind: 'choose_action', origin: 'go', task: 'Original proposal' }, { history: ['/go'], queue: [] });
        await waitForMount(tree, 2);

        const next = tree.conversationProps();
        expect(mockSelectAction).toHaveBeenCalledTimes(1);
        const notice = next.initialEntries.find((entry) => entry.role === 'system')?.content;
        expect(notice).toMatch(/cancel/i);
        expect(next.conversation.snapshotHistory?.().map((message) => message.content)).toContain(notice);
        await next.conversation.submit(input('積まれた？'));
        expect(call.mock.calls[1]?.[0]).toContain(notice);
        expect(dispatch).toHaveBeenCalledTimes(1);
      } finally {
        tree.conversationProps().onExit(
          { kind: 'result', result: { action: 'cancel', task: '' } }, { history: [], queue: [] },
        );
        const finished = await run;
        if (finished.kind === 'selected') finished.result.cleanupAttachments?.();
        setup.mockRestore();
      }
    });
  });

  it.each(['en', 'ja'] as const)('reports Issue-only creation as an Issue notice in %s and redisplays the conversation', async (lang) => {
    const tree = scriptRender();
    const notice = getLabel('interactive.operation.issueOnlyCreated', lang, { issueNumber: '123' });
    const dispatch = vi.fn().mockResolvedValue({ kind: 'dispatched', notice });
    mockSelectAction.mockResolvedValueOnce('create_issue_only');
    const run = startRun({ lang, dispatch });
    await waitForMount(tree, 1);

    try {
      tree.conversationProps().onExit(
        { kind: 'choose_action', origin: 'go', task: 'Issue instruction' }, { history: ['/go'], queue: [] },
      );
      await waitForMount(tree, 2);

      expect(dispatch).toHaveBeenCalledExactlyOnceWith('default', expect.objectContaining({
        action: 'create_issue_only', task: 'Issue instruction',
      }));
      expect(tree.conversationProps().initialEntries).toEqual([
        { role: 'system', content: notice },
      ]);
    } finally {
      tree.conversationProps().onExit(
        { kind: 'result', result: { action: 'cancel', task: '' } }, { history: [], queue: [] },
      );
      const outcome = await run;
      outcome.kind === 'selected' && outcome.result.cleanupAttachments?.();
    }
  });

  it.each([true, false])('should wait for the initial formal specification answer=%s before mounting Ink', async (mode) => {
    let answer!: (configuration: { mode: boolean; comments: boolean; modelCheckTimeoutSeconds: number }) => void;
    mockResolveFormalSpecConfiguration.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    const tree = scriptRender();
    const run = startRun();
    await vi.waitFor(() => expect(mockResolveFormalSpecConfiguration).toHaveBeenCalledOnce());

    expect(mockResolveFormalSpecConfiguration).toHaveBeenCalledWith(expect.any(String));
    expect(mockCreateTuiConversation).not.toHaveBeenCalled();
    expect(tree.mounts.count).toBe(0);
    answer({ mode, comments: false, modelCheckTimeoutSeconds: 45 });
    await waitForMount(tree, 1);

    try {
      expect(mockCreateTuiConversation).toHaveBeenCalledOnce();
      expect(mockCreateTuiConversation.mock.calls[0]![0].plan.strategy.formalSpec).toBe(mode);
      expect(mockCreateTuiConversation.mock.calls[0]![0].plan.strategy.formalSpecComments).toBe(false);
    } finally {
      tree.conversationProps().onExit(
        { kind: 'result', result: { action: 'cancel', task: '' } },
        { history: [], queue: [] },
      );
      await run;
    }
  });

  it('should allow cancelling resumed formal specification configuration through the assistant plan', async () => {
    const tree = scriptRender();
    const run = startRun();
    await waitForMount(tree, 1);
    mockResolveFormalSpecConfiguration.mockResolvedValueOnce(null);

    try {
      const plan = mockCreateTuiConversation.mock.calls[0]![0].plan;
      await expect(plan.strategy.resolveResumedSessionConfiguration()).resolves.toBeNull();
      expect(mockResolveFormalSpecConfiguration).toHaveBeenNthCalledWith(1, expect.any(String));
      expect(mockResolveFormalSpecConfiguration).toHaveBeenNthCalledWith(2, expect.any(String), { allowCancel: true });
    } finally {
      tree.conversationProps().onExit(
        { kind: 'result', result: { action: 'cancel', task: '' } },
        { history: [], queue: [] },
      );
      await run;
    }
  });

  it('should keep persona mode and carried input after cancelling formal specification during a mode change', async () => {
    const initial = createConversationDouble();
    mockCreateTuiConversation.mockReturnValue(initial);
    mockSelectInteractiveMode.mockResolvedValueOnce('persona').mockResolvedValueOnce('assistant');
    mockGetWorkflowDescription.mockReturnValue({
      name: 'default', description: 'default workflow', workflowStructure: '1. plan', stepPreviews: [],
      firstStep: { personaDisplayName: 'Reviewer', personaContent: 'Review the task.', allowedTools: ['Read'] },
    });
    mockResolveFormalSpecConfiguration.mockResolvedValueOnce(null);
    const tree = scriptRender();
    const run = startRun();
    await waitForMount(tree, 1);

    try {
      tree.conversationProps().onExit(
        { kind: 'handoff', id: 'mode' },
        { history: ['prior input'], queue: [{ text: 'queued input', images: [] }] },
      );
      await waitForMount(tree, 2);
      expect(mockResolveFormalSpecConfiguration).toHaveBeenCalledOnce();
      expect(mockResolveFormalSpecConfiguration).toHaveBeenCalledWith(expect.any(String), { allowCancel: true });
      expect(tree.conversationProps().initialHistory).toEqual(['prior input']);
      expect(tree.conversationProps().initialQueue).toEqual([{ text: 'queued input', images: [] }]);

      await tree.conversationProps().conversation.submit({
        text: 'continue the task', abortSignal: new AbortController().signal, onAssistantChunk: () => undefined,
      });

      expect(mockCreateTuiConversation).toHaveBeenCalledTimes(1);
      expect(initial.submit).toHaveBeenCalledOnce();
    } finally {
      tree.conversationProps().onExit(
        { kind: 'result', result: { action: 'cancel', task: '' } },
        { history: [], queue: [] },
      );
      await run;
    }
  });

  it('should retain an interrupted message across a model settings rebuild in the same run', async () => {
    realTuiConversation.current = true;
    let settle!: (value: { persona: string; status: 'done'; content: string; timestamp: Date }) => void;
    const call = vi.fn().mockImplementationOnce(() => new Promise((resolve) => { settle = resolve; }))
      .mockResolvedValue({ persona: 'interactive', status: 'done', content: 'answer C', timestamp: new Date() });
    const setup = vi.spyOn(getProvider('mock'), 'setup').mockReturnValue({ call });
    const tree = scriptRender();
    const run = startRun();
    let pending: Promise<unknown> | undefined;
    try {
      await waitForMount(tree, 1);
      const controller = new AbortController();
      pending = tree.conversationProps().conversation.submit({
        text: 'A', abortSignal: controller.signal, onAssistantChunk: vi.fn(),
      });
      await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(1));
      controller.abort();
      tree.conversationProps().onExit(
        { kind: 'handoff', id: 'model', text: 'temporary-model' },
        { history: ['A', '/model temporary-model'], queue: [] },
      );
      await waitForMount(tree, 2);
      await tree.conversationProps().conversation.submit({
        text: 'C', abortSignal: new AbortController().signal, onAssistantChunk: vi.fn(),
      });
      expect(call).toHaveBeenCalledTimes(2);
      expectUndeliveredPrompt(String(call.mock.calls[1]?.[0]), ['A'], 'C');
      const lastOptions = call.mock.calls[1]?.[1] as ProviderCallOptions;
      expect(lastOptions.model).toBe('temporary-model');
      await tree.conversationProps().conversation.createInstruction({
        text: '', abortSignal: new AbortController().signal, onAssistantChunk: vi.fn(),
      });
      expect(String(call.mock.calls[2]?.[0]).match(/User: A/gu)).toHaveLength(1);
    } finally {
      settle?.({ persona: 'interactive', status: 'done', content: 'late A', timestamp: new Date() });
      await pending;
      tree.conversationProps().onExit(
        { kind: 'result', result: { action: 'cancel', task: '' } },
        { history: [], queue: [] },
      );
      await run;
      setup.mockRestore();
    }
  });

  it('should resume paused terminal input before mounting Ink', async () => {
    const isTty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
    Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: true });
    const resume = vi.spyOn(process.stdin, 'resume').mockImplementation(() => process.stdin);
    const isPaused = vi.spyOn(process.stdin, 'isPaused').mockReturnValue(true);
    const ref = vi.spyOn(process.stdin, 'ref').mockImplementation(() => process.stdin);
    try {
      const tree = scriptRender();
      const run = startRun();
      await waitForMount(tree, 1);

      expect(isPaused).toHaveBeenCalledOnce();
      expect(resume).toHaveBeenCalledOnce();

      tree.conversationProps().onExit(
        { kind: 'result', result: { action: 'cancel', task: '' } },
        { history: [], queue: [] },
      );
      await run;
    } finally {
      resume.mockRestore();
      isPaused.mockRestore();
      ref.mockRestore();
      if (isTty) {
        Object.defineProperty(process.stdin, 'isTTY', isTty);
      } else {
        Reflect.deleteProperty(process.stdin, 'isTTY');
      }
    }
  });

  it('should select the workflow and the mode before mounting Ink', async () => {
    const tree = scriptRender();
    const run = startRun();
    await waitForMount(tree, 1);

    expect(mockDetermineWorkflow).toHaveBeenCalledWith('/repo', undefined);
    expect(mockSelectInteractiveMode).toHaveBeenCalledWith(
      'en',
      ['assistant', 'grill-me', 'persona'],
    );
    expect(tree.mounts.count).toBe(1);
    const intro = tree.conversationProps().initialEntries.map((entry) => entry.content).join('\n');
    expect(intro).toBe(
      getLabel('interactive.ui.intro', 'en'),
    );

    tree.conversationProps().onExit({ kind: 'result', result: { action: 'execute', task: 'do it' } }, { history: [], queue: [] });
    await expect(run).resolves.toEqual({
      kind: 'selected',
      workflowId: 'default',
      result: { action: 'execute', task: 'do it' },
    });
    expect(tree.unmount).toHaveBeenCalled();
  });

  it('should pass an explicit workflow through the same selector', async () => {
    const tree = scriptRender();
    mockDetermineWorkflow.mockResolvedValue('review');
    const run = startRun({ workflowId: 'review' });
    await waitForMount(tree, 1);

    expect(mockDetermineWorkflow).toHaveBeenCalledWith('/repo', 'review');
    tree.conversationProps().onExit({ kind: 'result', result: { action: 'cancel', task: '' } }, { history: [], queue: [] });
    await expect(run).resolves.toMatchObject({ workflowId: 'review' });
  });

  it('should route the TUI /tell handoff through the current reference and resume the same conversation', async () => {
    const currentReference = vi.fn(() => 'current-run');
    const snapshotHistory = vi.fn(() => [
      { role: 'user' as const, content: 'Inspect the authentication task.' },
      { role: 'assistant' as const, content: 'The task is currently in review.' },
    ]);
    const conversation = createConversationDouble({
      getReferenceRunSlug: currentReference,
      snapshotHistory,
    });
    mockCreateTuiConversation.mockReturnValue(conversation);
    const tree = scriptRender();
    const run = startRun({ initialTellRunSlug: 'initial-run' });
    await waitForMount(tree, 1);

    tree.conversationProps().onExit(
      { kind: 'handoff', id: 'tell', text: '' },
      { history: ['carried by the view'], queue: [] },
    );
    await waitForMount(tree, 2);
    const initialEntries = tree.conversationProps().initialEntries;
    tree.conversationProps().onExit(
      { kind: 'result', result: { action: 'cancel', task: '' } },
      { history: [], queue: [] },
    );
    await run;

    expect(mockRunTellCommand).toHaveBeenCalledWith(expect.objectContaining({
      cwd: '/repo',
      lang: 'en',
      inlineText: '',
      history: [
        { role: 'user', content: 'Inspect the authentication task.' },
        { role: 'assistant', content: 'The task is currently in review.' },
      ],
      preferredRunSlug: 'current-run',
      showProgress: true,
      sessionContext: expect.objectContaining({
        providerType: 'mock',
        lang: 'en',
      }),
    }));
    expect(currentReference).toHaveBeenCalled();
    expect(mockCreateTuiConversation).toHaveBeenCalledTimes(1);
    expect(initialEntries).toEqual([{
      role: 'system',
      content: 'The instruction was sent.',
    }]);
  });

  it('should generate instructions before and after /issue in the same TUI conversation', async () => {
    realTuiConversation.current = true;
    const issueProvider = installIssueProvider();
    const providerCalls: Array<{ prompt: string; sessionId?: string }> = [];
    const call = vi.fn(async (prompt: string, callOptions: ProviderCallOptions) => {
      providerCalls.push({ prompt, ...(callOptions.sessionId ? { sessionId: callOptions.sessionId } : {}) });
      return {
        persona: 'interactive',
        status: 'done' as const,
        content: providerCalls.length === 2
          ? '# Fix first Issue\n\nIssue: #123\n\nFix the first problem.'
          : providerCalls.length === 4
            ? '# Fix next Issue\n\nIssue: #456\n\nFix the next problem.'
            : 'Conversation response',
        timestamp: new Date(),
        sessionId: 'ai-session',
      };
    });
    const setup = vi.spyOn(getProvider('mock'), 'setup').mockReturnValue({ call } as ProviderAgent);
    const tree = scriptRender();
    const run = startRun({
      sourceContext: '## Issue #123: Issue 123\n\nBody 123',
      agentOverrides: { provider: 'mock' },
    });
    await waitForMount(tree, 1);
    const conversation = tree.conversationProps().conversation;
    const input = (text: string) => ({
      text,
      abortSignal: new AbortController().signal,
      onAssistantChunk: vi.fn(),
    });

    try {
      const beforeIssue = await conversation.submit(input('before the Issue change'));
      if (beforeIssue.kind === 'error') {
        throw new Error(`The initial TUI message failed: ${beforeIssue.message}`);
      }
      expect(beforeIssue).toMatchObject({ kind: 'assistant_response' });
      expect(providerCalls).toHaveLength(1);
      expect(providerCalls[0]?.prompt).toContain('## Issue #123: Issue 123');

      await expect(conversation.createInstruction(input(''))).resolves.toMatchObject({
        kind: 'task_instruction', task: '# Fix first Issue\n\nIssue: #123\n\nFix the first problem.',
      });
      expect(providerCalls[1]?.prompt).toContain('## Issue #123: Issue 123');
      conversation.recordRejectedDraft?.('# Fix first Issue\n\nIssue: #123\n\nFix the first problem.');

      const command = conversation.resolveLocalCommand('/issue #456');
      expect(conversation.isCommandLine('/issue #456')).toBe(true);
      expect(command).toMatchObject({ kind: 'handoff', text: '#456' });
      if (command?.kind !== 'handoff') {
        throw new Error('Expected /issue to be handed to the TUI runner');
      }

      tree.conversationProps().onExit(command, { history: ['/issue #456'], queue: [] });
      await waitForMount(tree, 2);

      expect(providerCalls).toHaveLength(2);
      expect(issueProvider.checkCliStatus).toHaveBeenCalledWith('/repo');
      expect(issueProvider.fetchIssue).toHaveBeenCalledWith(456, '/repo');
      expect(tree.conversationProps().initialEntries.some((entry) =>
        entry.content.includes('#456') && entry.content.includes('Issue 456')),
      ).toBe(true);

      await expect(tree.conversationProps().conversation.submit(input('after the Issue change')))
        .resolves.toMatchObject({ kind: 'assistant_response' });
      expect(providerCalls[2]?.prompt).toContain('## Issue #456: Issue 456');
      expect(providerCalls[2]?.prompt).not.toContain('## Issue #123: Issue 123');
      expect(providerCalls[2]?.sessionId).toBe('ai-session');

      await expect(tree.conversationProps().conversation.createInstruction(input('')))
        .resolves.toMatchObject({ kind: 'task_instruction', task: '# Fix next Issue\n\nIssue: #456\n\nFix the next problem.' });
      expect(providerCalls[3]?.prompt).toContain('## Issue #456: Issue 456');
      expect(providerCalls[3]?.prompt).not.toContain('## Issue #123: Issue 123');
      expect(providerCalls[3]?.prompt).toContain('before the Issue change');
      expect(providerCalls[3]?.prompt).toContain('after the Issue change');
      expect(providerCalls[3]?.prompt).toContain('# Fix first Issue\n\nIssue: #123');

      const failedCommand = conversation.resolveLocalCommand('/issue 999999');
      expect(failedCommand).toMatchObject({ kind: 'handoff', text: '999999' });
      if (failedCommand?.kind !== 'handoff') {
        throw new Error('Expected the failed /issue request to be handed to the TUI runner');
      }
      tree.conversationProps().onExit(failedCommand, { history: ['/issue 999999'], queue: [] });
      await waitForMount(tree, 3);

      expect(providerCalls).toHaveLength(4);
      expect(tree.conversationProps().initialEntries.some((entry) => entry.content.includes('#999999'))).toBe(true);
      const failureNotice = tree.conversationProps().initialEntries.find((entry) => entry.content.includes('#999999'))?.content;
      expect(failureNotice).toBeDefined();
      expect(tree.conversationProps().conversation.snapshotHistory?.().map((message) => message.content))
        .not.toContain(failureNotice);
      await expect(tree.conversationProps().conversation.submit(input('after the failed Issue change')))
        .resolves.toMatchObject({ kind: 'assistant_response' });
      expect(providerCalls[4]?.prompt).toContain('## Issue #456: Issue 456');
      expect(providerCalls[4]?.prompt).not.toContain('## Issue #123: Issue 123');
      expect(providerCalls[4]?.prompt).not.toContain(failureNotice);
      expect(providerCalls[4]?.sessionId).toBe('ai-session');
    } finally {
      tree.conversationProps().onExit(
        { kind: 'result', result: { action: 'cancel', task: '' } },
        { history: [], queue: [] },
      );
      await run;
      setup.mockRestore();
    }
  });

  it.each([true, false])('should retain the replaced Source Context and permission %s when a setting handoff rebuilds the conversation', async (customScripts) => {
    installIssueProvider();
    mockDetermineWorkflow.mockResolvedValueOnce('default').mockResolvedValueOnce('review');
    const initial = createConversationDouble();
    mockCreateTuiConversation
      .mockReturnValueOnce(initial)
      .mockReturnValueOnce(createConversationDouble());
    const tree = scriptRender();
    const policy = { customScripts };
    const run = startRun({ getWorkflowSystemCommandsPolicy: () => policy });
    await waitForMount(tree, 1);

    tree.conversationProps().onExit(
      { kind: 'handoff', id: 'issue', text: '456' },
      { history: [], queue: [] },
    );
    await waitForMount(tree, 2);
    tree.conversationProps().onExit(
      { kind: 'handoff', id: 'workflow' },
      { history: [], queue: [] },
    );
    await waitForMount(tree, 3);
    expect(mockDetermineWorkflow).toHaveBeenLastCalledWith('/repo', undefined, policy);
    await tree.conversationProps().conversation.submit({
      text: 'continue after the workflow change',
      abortSignal: new AbortController().signal,
      onAssistantChunk: vi.fn(),
    });

    expect(mockCreateTuiConversation.mock.calls[1]?.[0]).toEqual(expect.objectContaining({
      sourceContext: expect.stringContaining('## Issue #456: Issue 456'),
    }));
    expect(mockGetWorkflowDescription).toHaveBeenLastCalledWith('review', '/repo', undefined, '/repo', undefined, undefined, policy);

    tree.conversationProps().onExit(
      { kind: 'result', result: { action: 'cancel', task: '' } },
      { history: [], queue: [] },
    );
    await run;
  });

  it('should return the latest Issue replacement with a TUI task result', async () => {
    const issueProvider = installIssueProvider();
    const tree = scriptRender();
    const run = startRun();
    await waitForMount(tree, 1);

    tree.conversationProps().onExit(
      { kind: 'handoff', id: 'issue', text: '456' },
      { history: [], queue: [] },
    );
    await waitForMount(tree, 2);
    tree.conversationProps().onExit(
      { kind: 'handoff', id: 'issue', text: '12 34' },
      { history: [], queue: [] },
    );
    await waitForMount(tree, 3);
    tree.conversationProps().onExit(
      { kind: 'result', result: { action: 'execute', task: 'task for multiple Issues' } },
      { history: [], queue: [] },
    );

    await expect(run).resolves.toMatchObject({
      kind: 'selected',
      result: {
        action: 'execute',
        task: 'task for multiple Issues',
        issueContextReplacement: {},
      },
    });
    expect(issueProvider.fetchIssue.mock.calls).toEqual([
      [456, '/repo'],
      [12, '/repo'],
      [34, '/repo'],
    ]);
  });

  it.each(['assistant-retry', 'assistant-requeue'] as const)('passes the Issue replacement to the %s handoff', async (id) => {
    installIssueProvider();
    const tree = scriptRender();
    const run = startRun({ sourceContext: 'Original Issue context' });
    await waitForMount(tree, 1);

    tree.conversationProps().onExit(
      { kind: 'handoff', id: 'issue', text: '456' },
      { history: [], queue: [] },
    );
    await waitForMount(tree, 2);
    tree.conversationProps().onExit(
      { kind: 'handoff', id, text: '' },
      { history: [], queue: [] },
    );
    await waitForMount(tree, 3);

    expect(mockRunAssistantRetryCommand).toHaveBeenCalledWith(expect.objectContaining({
      command: id === 'assistant-retry' ? 'retry' : 'requeue',
      sourceContext: expect.stringContaining('## Issue #456: Issue 456'),
    }));
    expect(mockCreateTuiConversation).toHaveBeenCalledTimes(1);
    tree.conversationProps().onExit(
      { kind: 'result', result: { action: 'cancel', task: '' } },
      { history: [], queue: [] },
    );
    await run;
  });

  it('routes the assistant /retry handoff through the shared handler and resumes the conversation', async () => {
    const history = [
      { role: 'user' as const, content: 'The diagnostics task fails in review.' },
      { role: 'assistant' as const, content: 'The task is fix-quint-diagnostics.' },
    ];
    const conversation = createConversationDouble({
      snapshotHistory: vi.fn(() => history),
    });
    mockCreateTuiConversation.mockReturnValue(conversation);
    const tree = scriptRender();
    const run = startRun();
    await waitForMount(tree, 1);

    tree.conversationProps().onExit(
      { kind: 'handoff', id: 'assistant-retry', text: 'restart from the beginning' },
      { history: [], queue: [] },
    );
    await waitForMount(tree, 2);
    const initialEntries = tree.conversationProps().initialEntries;
    tree.conversationProps().onExit(
      { kind: 'result', result: { action: 'cancel', task: '' } },
      { history: [], queue: [] },
    );
    await run;

    expect(mockRunAssistantRetryCommand).toHaveBeenCalledWith(expect.objectContaining({
      cwd: '/repo',
      lang: 'en',
      command: 'retry',
      inlineText: 'restart from the beginning',
      showProgress: true,
      history,
      sessionContext: expect.objectContaining({
        providerType: 'mock',
        lang: 'en',
        sessionId: undefined,
      }),
      formalSpec: expect.any(Boolean),
    }));
    expect(mockCreateTuiConversation).toHaveBeenCalledTimes(1);
    expect(initialEntries).toEqual([{
      role: 'system',
      content: 'The task was queued.',
    }]);
  });

  it('routes the assistant /requeue handoff as requeue through the shared handler', async () => {
    const conversation = createConversationDouble();
    mockCreateTuiConversation.mockReturnValue(conversation);
    const tree = scriptRender();
    const run = startRun();
    await waitForMount(tree, 1);

    tree.conversationProps().onExit(
      { kind: 'handoff', id: 'assistant-requeue', text: 'resume from review' },
      { history: [], queue: [] },
    );
    await waitForMount(tree, 2);
    tree.conversationProps().onExit(
      { kind: 'result', result: { action: 'cancel', task: '' } },
      { history: [], queue: [] },
    );
    await run;

    expect(mockRunAssistantRetryCommand).toHaveBeenCalledWith(expect.objectContaining({
      command: 'requeue',
      inlineText: 'resume from review',
      showProgress: true,
      sessionContext: expect.objectContaining({ sessionId: undefined }),
    }));
  });

  it.each([
    { label: 'without a resumed session', selectedSession: null, expectedSessionId: undefined },
    { label: 'after /resume', selectedSession: 'session-abc', expectedSessionId: 'session-abc' },
  ])('passes the current provider session to /retry $label', async ({ selectedSession, expectedSessionId }) => {
    let currentSessionId: string | undefined;
    const conversation: TuiConversationWithSourceContext = {
      ...createConversationDouble({ snapshotHistory: vi.fn(() => []) }),
      resumeSession: vi.fn(async (sessionId: string) => {
        currentSessionId = sessionId;
        return undefined;
      }),
      getSessionId: vi.fn(() => currentSessionId),
    };
    mockCreateTuiConversation.mockReturnValue(conversation);
    const tree = scriptRender();
    const run = startRun();
    await waitForMount(tree, 1);

    if (selectedSession !== null) {
      await tree.conversationProps().conversation.resumeSession(selectedSession);
    }

    const mountCount = tree.mounts.count;
    tree.conversationProps().onExit(
      { kind: 'handoff', id: 'assistant-retry', text: '' },
      { history: [], queue: [] },
    );
    await waitForMount(tree, mountCount + 1);

    const call = mockRunAssistantRetryCommand.mock.calls[0]?.[0] as {
      history: readonly unknown[];
      sessionContext: { sessionId?: string };
    };
    expect(call.history).toEqual([]);
    const handedOffSessionId = call.sessionContext.sessionId;

    tree.conversationProps().onExit(
      { kind: 'result', result: { action: 'cancel', task: '' } },
      { history: [], queue: [] },
    );
    await run;
    expect(handedOffSessionId).toBe(expectedSessionId);
  });

  it('should report a cancelled workflow selection without mounting Ink', async () => {
    scriptRender();
    mockDetermineWorkflow.mockResolvedValue(null);

    await expect(startRun()).resolves.toEqual({ kind: 'cancelled' });
    expect(mockRender).not.toHaveBeenCalled();
    expect(mockSelectInteractiveMode).not.toHaveBeenCalled();
  });

  it('should report a cancelled mode selection without mounting Ink', async () => {
    scriptRender();
    mockSelectInteractiveMode.mockResolvedValue(null);

    await expect(startRun()).resolves.toEqual({ kind: 'cancelled' });
    expect(mockRender).not.toHaveBeenCalled();
  });

  describe('interactive setting handoffs', () => {
    const submitInput = () => ({
      text: 'continue with the task',
      abortSignal: new AbortController().signal,
      onAssistantChunk: vi.fn(),
    });

    it('uses the retained command permission when changing workflows after a PR execution', async () => {
      let policy: { customScripts: boolean } | undefined;
      const tree = scriptRender();
      const run = startRun({ getWorkflowSystemCommandsPolicy: () => policy });
      await waitForMount(tree, 1);
      policy = { customScripts: false };
      mockDetermineWorkflow.mockResolvedValueOnce('review');
      tree.conversationProps().onExit({ kind: 'handoff', id: 'workflow' }, { history: [], queue: [] });
      await waitForMount(tree, 2);
      expect(mockDetermineWorkflow).toHaveBeenLastCalledWith('/repo', undefined, policy);
      await tree.conversationProps().conversation.submit(submitInput());
      expect(mockGetWorkflowDescription).toHaveBeenLastCalledWith('review', '/repo', undefined, '/repo', undefined, undefined, policy);
      tree.conversationProps().onExit({ kind: 'result', result: { action: 'cancel', task: '' } }, { history: [], queue: [] });
      await run;
    });

    describe.each(['workflow', 'mode', 'provider'] as const)('/%s selector cancellation', (id) => {
      it('should preserve the active conversation and carried input state', async () => {
        const initial = createConversationDouble();
        mockCreateTuiConversation.mockReturnValue(initial);
        const tree = scriptRender();
        const run = startRun();
        await waitForMount(tree, 1);

        if (id === 'workflow') {
          mockDetermineWorkflow.mockResolvedValueOnce(null);
        } else if (id === 'mode') {
          mockSelectInteractiveMode.mockResolvedValueOnce(null);
        } else {
          mockSelectInteractiveProvider.mockResolvedValueOnce(null);
        }
        tree.conversationProps().onExit(
          { kind: 'handoff', id },
          { history: ['prior input'], queue: [{ text: 'queued input', images: [] }] },
        );
        await waitForMount(tree, 2);

        if (id === 'workflow') {
          expect(mockDetermineWorkflow).toHaveBeenCalledTimes(2);
          expect(mockDetermineWorkflow).toHaveBeenLastCalledWith('/repo', undefined);
        } else if (id === 'mode') {
          expect(mockSelectInteractiveMode).toHaveBeenCalledTimes(2);
          expect(mockSelectInteractiveMode).toHaveBeenLastCalledWith(
            'en',
            ['assistant', 'grill-me', 'persona'],
          );
        } else {
          expect(mockSelectInteractiveProvider).toHaveBeenCalledTimes(1);
          expect(mockSelectInteractiveProvider).toHaveBeenCalledWith('en', 'mock');
        }
        expect(mockCreateTuiConversation).toHaveBeenCalledTimes(1);
        expect(initial.snapshotHistory).not.toHaveBeenCalled();
        expect(tree.conversationProps().initialHistory).toEqual(['prior input']);
        expect(tree.conversationProps().initialQueue).toEqual([{ text: 'queued input', images: [] }]);
        await tree.conversationProps().conversation.submit(submitInput());
        expect(initial.submit).toHaveBeenCalledTimes(1);

        tree.conversationProps().onExit(
          { kind: 'result', result: { action: 'cancel', task: '' } },
          { history: [], queue: [] },
        );
        await run;
      });
    });

    it('should defer a mode switch until the next message and preserve the workflow', async () => {
      const history = [
        { role: 'user' as const, content: 'add auth' },
        { role: 'assistant' as const, content: 'Which method?' },
      ];
      const first = createTellAwareConversation(true, { snapshotHistory: vi.fn(() => history) });
      const second = createConversationDouble();
      mockCreateTuiConversation
        .mockReturnValueOnce(first)
        .mockReturnValueOnce(second);
      const tree = scriptRender();
      const run = startRun({
        initialTellRunSlug: 'initial-run',
        initialTaskContext: {
          name: 'authentication',
          summary: 'Add login handling',
          workflow: 'review-fix',
          runSlug: 'initial-run',
        },
      });
      await waitForMount(tree, 1);

      try {
        expect(mockCreateTuiConversation).toHaveBeenCalledWith(expect.objectContaining({
          enableSettingsCommands: true,
        }));

        mockSelectInteractiveMode.mockResolvedValue('grill-me');
        tree.conversationProps().onExit(
          { kind: 'handoff', id: 'mode' },
          { history: ['/interaction'], queue: [] },
        );
        await waitForMount(tree, 2);

        expect(mockSelectInteractiveMode).toHaveBeenLastCalledWith(
          'en',
          ['assistant', 'grill-me', 'persona'],
        );
        expect(mockCreateTuiConversation).toHaveBeenCalledTimes(1);
        expect(tree.conversationProps().conversation.commandAvailability.enableTellCommand).toBe(true);
        expect(tree.conversationProps().conversation.isCommandLine('/tell do not change scope')).toBe(true);
        expect(tree.conversationProps().conversation.resolveLocalCommand('/tell do not change scope')).toEqual({
          kind: 'handoff',
          id: 'tell',
          text: 'do not change scope',
        });

        await tree.conversationProps().conversation.submit(submitInput());

        expect(mockCreateTuiConversation).toHaveBeenCalledTimes(2);
        expect(mockCreateTuiConversation.mock.calls[1]?.[0]).toEqual(expect.objectContaining({
          workflowContext: expect.objectContaining({ name: 'default' }),
          handoffHistory: history,
          plan: expect.objectContaining({
            strategy: expect.objectContaining({
              initialReferenceRunSlug: 'initial-run',
              initialPromptContext: expect.stringContaining("authentication"),
            }),
          }),
        }));
        expect(second.submit).toHaveBeenCalledTimes(1);
      } finally {
        tree.conversationProps().onExit(
          { kind: 'result', result: { action: 'cancel', task: '' } },
          { history: [], queue: [] },
        );
        await run;
      }
    });

    it('should apply only the final mode after multiple switches', async () => {
      const history = [
        { role: 'user' as const, content: 'distinct prior request' },
        { role: 'assistant' as const, content: 'distinct prior answer' },
      ];
      const snapshotHistory = vi.fn(() => history);
      const first = createConversationDouble({ snapshotHistory });
      const finalConversation = createConversationDouble();
      mockCreateTuiConversation
        .mockReturnValueOnce(first)
        .mockReturnValueOnce(finalConversation);
      const tree = scriptRender();
      const run = startRun();
      await waitForMount(tree, 1);

      mockSelectInteractiveMode.mockResolvedValueOnce('persona');
      tree.conversationProps().onExit(
        { kind: 'handoff', id: 'mode' },
        { history: [], queue: [] },
      );
      await waitForMount(tree, 2);
      mockSelectInteractiveMode.mockResolvedValueOnce('grill-me');
      tree.conversationProps().onExit(
        { kind: 'handoff', id: 'mode' },
        { history: [], queue: [] },
      );
      await waitForMount(tree, 3);

      expect(mockCreateTuiConversation).toHaveBeenCalledTimes(1);
      await tree.conversationProps().conversation.submit(submitInput());
      expect(mockCreateTuiConversation).toHaveBeenCalledTimes(2);
      expect(snapshotHistory).toHaveBeenCalledTimes(1);
      const finalPlan = mockCreateTuiConversation.mock.calls[1]?.[0]?.plan;
      expect(finalPlan.ctx.personaName).toBe('grill-me-interactive');
      expect(finalPlan.strategy.permissionMode).toBeUndefined();
      expect(mockCreateTuiConversation.mock.calls[1]?.[0]?.handoffHistory).toEqual(history);
      expect(finalConversation.submit).toHaveBeenCalledTimes(1);

      tree.conversationProps().onExit(
        { kind: 'result', result: { action: 'cancel', task: '' } },
        { history: [], queue: [] },
      );
      await run;
    });

    it('retains the latest run reference across assistant, persona, and assistant conversations', async () => {
      const assistant = createConversationDouble({ getReferenceRunSlug: vi.fn(() => 'latest-run') });
      const persona = createConversationDouble({ getReferenceRunSlug: vi.fn(() => undefined) });
      const resumed = createConversationDouble();
      mockCreateTuiConversation.mockReturnValueOnce(assistant).mockReturnValueOnce(persona).mockReturnValueOnce(resumed);
      mockGetWorkflowDescription.mockReturnValue({
        name: 'default', description: 'default workflow', workflowStructure: '1. review', stepPreviews: [],
        firstStep: { personaContent: 'Review this change', personaDisplayName: 'Reviewer', allowedTools: ['Read'] },
      });
      const tree = scriptRender();
      const run = startRun({ initialTellRunSlug: 'initial-run' });
      await waitForMount(tree, 1);
      try {
        mockSelectInteractiveMode.mockResolvedValueOnce('persona');
        tree.conversationProps().onExit({ kind: 'handoff', id: 'mode' }, { history: [], queue: [] });
        await waitForMount(tree, 2);
        await tree.conversationProps().conversation.submit(submitInput());
        expect(persona.submit).toHaveBeenCalledOnce();
        tree.conversationProps().onExit({ kind: 'handoff', id: 'tell', text: 'Continue the selected task' }, { history: [], queue: [] });
        await waitForMount(tree, 3);
        expect(mockRunTellCommand).toHaveBeenCalledWith(expect.objectContaining({ preferredRunSlug: 'latest-run' }));
        mockSelectInteractiveMode.mockResolvedValueOnce('assistant');
        tree.conversationProps().onExit({ kind: 'handoff', id: 'mode' }, { history: [], queue: [] });
        await waitForMount(tree, 4);
        await tree.conversationProps().conversation.submit(submitInput());

        expect(resumed.submit).toHaveBeenCalledOnce();
        expect(mockCreateTuiConversation.mock.calls[2]?.[0].plan.strategy.initialReferenceRunSlug).toBe('latest-run');
      } finally {
        tree.conversationProps().onExit({ kind: 'result', result: { action: 'cancel', task: '' } }, { history: [], queue: [] });
        await run;
      }
    });

    it('rebuilds the assistant before a bodyful /tell immediately after leaving persona mode', async () => {
      realTuiConversation.current = true;
      mockSelectInteractiveMode.mockResolvedValueOnce('persona');
      mockGetWorkflowDescription.mockReturnValue({
        name: 'default', description: 'default workflow', workflowStructure: '1. review', stepPreviews: [],
        firstStep: { personaContent: 'Review this change', personaDisplayName: 'Reviewer', allowedTools: ['Read'] },
      });
      const tree = scriptRender();
      const run = startRun({
        userMessage: 'Preserve this task context',
        initialTellRunSlug: 'selected-run',
        agentOverrides: { provider: 'mock' },
      });
      await waitForMount(tree, 1);
      try {
        expect(tree.conversationProps().conversation.commandAvailability.enableTellCommand).toBe(true);
        mockSelectInteractiveMode.mockResolvedValueOnce('assistant');
        tree.conversationProps().onExit({ kind: 'handoff', id: 'mode' }, { history: [], queue: [] });
        await waitForMount(tree, 2);

        const text = '/tell Continue the selected task';
        const facade = tree.conversationProps().conversation;
        expect(facade.commandAvailability.enableTellCommand).toBe(true);
        expect(facade.isCommandLine(text)).toBe(true);
        const command = facade.resolveLocalCommand(text);
        expect(command).toEqual({ kind: 'handoff', id: 'tell', text: 'Continue the selected task' });
        if (command?.kind !== 'handoff') throw new Error('Expected the real /tell handoff');
        tree.conversationProps().onExit(command, { history: [], queue: [] });
        await waitForMount(tree, 3);

        expect(mockRunTellCommand).toHaveBeenCalledWith(expect.objectContaining({
          inlineText: 'Continue the selected task',
          preferredRunSlug: 'selected-run',
          history: [{ role: 'user', content: 'Preserve this task context' }],
          sessionContext: expect.objectContaining({
            personaName: 'interactive',
            providerType: 'mock',
            mcpServers: expect.objectContaining({ takt: expect.any(Object) }),
          }),
        }));
        expect(mockCreateTuiConversation).not.toHaveBeenCalled();
      } finally {
        tree.conversationProps().onExit({ kind: 'result', result: { action: 'cancel', task: '' } }, { history: [], queue: [] });
        await run;
      }
    });

    it.each([
      ['assistant', 'assistant'],
      ['assistant', 'grill-me'],
      ['assistant', 'persona'],
      ['grill-me', 'assistant'],
      ['grill-me', 'grill-me'],
      ['grill-me', 'persona'],
      ['persona', 'assistant'],
      ['persona', 'grill-me'],
      ['persona', 'persona'],
    ] as const)('should keep /tell available when switching from %s to %s', async (initialMode, nextMode) => {
      mockSelectInteractiveMode.mockResolvedValueOnce(initialMode);
      mockGetWorkflowDescription.mockReturnValue({
        name: 'default',
        description: 'default workflow',
        workflowStructure: '1. plan',
        stepPreviews: [],
        firstStep: {
          personaContent: 'Review this change',
          personaDisplayName: 'Reviewer',
          allowedTools: ['Read'],
        },
      });
      mockCreateTuiConversation.mockImplementation((input: { plan: { strategy: { enableTellCommand?: boolean } } }) =>
        createTellAwareConversation(input.plan.strategy.enableTellCommand));
      const tree = scriptRender();
      const run = startRun();
      await waitForMount(tree, 1);

      try {
        expect(tree.conversationProps().conversation.commandAvailability.enableTellCommand).toBe(true);
        expect(filterSlashCommands('/tell', tree.conversationProps().conversation.commandAvailability)).toEqual([{
          command: SlashCommand.Tell,
          labelKey: 'interactive.commands.tell',
        }]);

        mockSelectInteractiveMode.mockResolvedValueOnce(nextMode);
        tree.conversationProps().onExit(
          { kind: 'handoff', id: 'mode' },
          { history: [], queue: [] },
        );
        await waitForMount(tree, 2);

        const input = '/tell keep the selected task in scope';
        const conversation = tree.conversationProps().conversation;
        expect(conversation.commandAvailability.enableTellCommand).toBe(true);
        expect(filterSlashCommands('/tell', conversation.commandAvailability)).toEqual([{
          command: SlashCommand.Tell,
          labelKey: 'interactive.commands.tell',
        }]);
        expect(conversation.isCommandLine(input)).toBe(true);
        expect(conversation.resolveLocalCommand(input)).toEqual({
          kind: 'handoff',
          id: 'tell',
          text: 'keep the selected task in scope',
        });

        const command = conversation.resolveLocalCommand(input);
        if (command?.kind !== 'handoff') {
          throw new Error('Expected the /tell handoff');
        }
        tree.conversationProps().onExit(
          command,
          { history: [], queue: [] },
        );
        await waitForMount(tree, 3);

        expect(mockRunTellCommand).toHaveBeenCalledWith(expect.objectContaining({
          inlineText: 'keep the selected task in scope',
        }));
      } finally {
        tree.conversationProps().onExit(
          { kind: 'result', result: { action: 'cancel', task: '' } },
          { history: [], queue: [] },
        );
        await run;
      }
    });

    it('should rebuild the selected persona lazily with its prompt and tools', async () => {
      const history = [
        { role: 'user' as const, content: 'review this change' },
        { role: 'assistant' as const, content: 'I will inspect it.' },
      ];
      const first = createConversationDouble({ snapshotHistory: vi.fn(() => history) });
      const personaConversation = createConversationDouble();
      mockCreateTuiConversation
        .mockReturnValueOnce(first)
        .mockReturnValueOnce(personaConversation);
      mockGetWorkflowDescription.mockReturnValue({
        name: 'default',
        description: 'default workflow',
        workflowStructure: '1. review',
        stepPreviews: [],
        firstStep: {
          personaContent: 'You are the exact review persona.',
          personaDisplayName: 'Exact Reviewer',
          allowedTools: ['Read', 'Grep'],
        },
      });
      const tree = scriptRender();
      const run = startRun();
      await waitForMount(tree, 1);

      mockSelectInteractiveMode.mockResolvedValue('persona');
      tree.conversationProps().onExit(
        { kind: 'handoff', id: 'mode' },
        { history: ['/interaction'], queue: [] },
      );
      await waitForMount(tree, 2);

      expect(mockCreateTuiConversation).toHaveBeenCalledTimes(1);
      await tree.conversationProps().conversation.submit(submitInput());

      const personaSetup = mockCreateTuiConversation.mock.calls[1]?.[0];
      expect(personaSetup.plan.ctx.personaName).toBe('persona-interactive');
      expect(personaSetup.plan.strategy.systemPrompt).toContain('You are the exact review persona.');
      expect(personaSetup.plan.strategy.allowedTools).toEqual(['Read', 'Grep']);
      expect(personaSetup.handoffHistory).toEqual(history);
      expect(personaConversation.submit).toHaveBeenCalledTimes(1);

      tree.conversationProps().onExit(
        { kind: 'result', result: { action: 'cancel', task: '' } },
        { history: [], queue: [] },
      );
      await run;
    });

    it('should use the switched workflow for the first /go call and the returned result', async () => {
      const history = [
        { role: 'user' as const, content: 'old request' },
        { role: 'assistant' as const, content: 'old answer' },
      ];
      const snapshotHistory = vi.fn(() => history);
      const first = createConversationDouble({
        snapshotHistory,
      });
      const second = createConversationDouble();
      mockCreateTuiConversation
        .mockReturnValueOnce(first)
        .mockReturnValueOnce(second);
      mockGetWorkflowDescription.mockImplementation((workflowId: string) => ({
        name: workflowId,
        description: `${workflowId} workflow`,
        workflowStructure: '1. plan',
        stepPreviews: [],
      }));
      const tree = scriptRender();
      const run = startRun();
      await waitForMount(tree, 1);

      mockDetermineWorkflow.mockResolvedValue('review');
      tree.conversationProps().onExit(
        { kind: 'handoff', id: 'workflow' },
        { history: ['/workflow'], queue: [] },
      );
      await waitForMount(tree, 2);
      expect(mockCreateTuiConversation).toHaveBeenCalledTimes(1);

      const instruction = await tree.conversationProps().conversation.createInstruction({
        ...submitInput(),
        text: '',
      });

      expect(mockGetWorkflowDescription).toHaveBeenLastCalledWith(
        'review',
        '/repo',
        undefined,
        '/repo',
        undefined,
        undefined,
      );
      expect(mockCreateTuiConversation.mock.calls[1]?.[0]).toEqual(expect.objectContaining({
        workflowContext: expect.objectContaining({ name: 'review' }),
        handoffHistory: history,
      }));
      expect(snapshotHistory).toHaveBeenCalledTimes(1);
      expect(mockCreateTuiConversation).toHaveBeenCalledTimes(2);
      expect(second.createInstruction).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        text: '',
      }));
      expect(instruction).toEqual({
        kind: 'task_instruction',
        task: 'instruction',
        origin: 'go',
        notices: [],
      });

      tree.conversationProps().onExit(
        { kind: 'result', result: { action: 'execute', task: 'ship it' } },
        { history: [], queue: [] },
      );
      await expect(run).resolves.toMatchObject({ workflowId: 'review' });
    });

    it('should rebuild before dispatch and use the rebuilt workflow id', async () => {
      const first = createConversationDouble();
      const rebuilt = createConversationDouble();
      mockCreateTuiConversation
        .mockReturnValueOnce(first)
        .mockReturnValueOnce(rebuilt);
      mockGetWorkflowDescription.mockImplementation((workflowId: string) => ({
        name: workflowId,
        description: `${workflowId} workflow`,
        workflowStructure: '1. plan',
        stepPreviews: [],
      }));
      const dispatch = vi.fn().mockResolvedValue({ kind: 'dispatched', notice: 'Execution finished.' });
      const tree = scriptRender();
      const run = startRun({ dispatch });
      await waitForMount(tree, 1);

      mockDetermineWorkflow.mockResolvedValue('review');
      tree.conversationProps().onExit(
        { kind: 'handoff', id: 'workflow' },
        { history: ['/workflow'], queue: [] },
      );
      await waitForMount(tree, 2);

      tree.conversationProps().onExit(
        { kind: 'result', result: { action: 'execute', task: 'ship it' } },
        { history: [], queue: [] },
      );
      await waitForMount(tree, 3);

      expect(dispatch).toHaveBeenCalledWith('review', expect.objectContaining({
        action: 'execute',
        task: 'ship it',
      }));
      expect(mockCreateTuiConversation).toHaveBeenCalledTimes(2);
      tree.conversationProps().onExit(
        { kind: 'result', result: { action: 'cancel', task: '' } },
        { history: [], queue: [] },
      );
      await run;
    });

    it('should keep the old conversation after a rebuild failure and allow a retry', async () => {
      const submit = vi.fn().mockResolvedValue({
        kind: 'assistant_response',
        content: 'old conversation recovered',
      });
      const initial = createConversationDouble({ submit });
      mockCreateTuiConversation.mockReturnValue(initial);
      mockGetWorkflowDescription
        .mockImplementationOnce(() => ({
          name: 'default',
          description: 'default workflow',
          workflowStructure: '1. plan',
          stepPreviews: [],
        }))
        .mockImplementationOnce(() => {
          throw new Error('rebuild failed');
        });
      const tree = scriptRender();
      const run = startRun();
      await waitForMount(tree, 1);

      tree.conversationProps().onExit(
        { kind: 'handoff', id: 'model', text: 'broken-model' },
        { history: ['/model broken-model'], queue: [] },
      );
      await waitForMount(tree, 2);

      await expect(tree.conversationProps().conversation.submit(submitInput())).resolves.toEqual({
        kind: 'error',
        message: 'Failed to switch conversation settings: rebuild failed',
      });
      expect(submit).not.toHaveBeenCalled();

      await expect(tree.conversationProps().conversation.submit(submitInput())).resolves.toEqual({
        kind: 'assistant_response',
        content: 'old conversation recovered',
      });
      expect(submit).toHaveBeenCalledTimes(1);

      tree.conversationProps().onExit(
        { kind: 'result', result: { action: 'cancel', task: '' } },
        { history: [], queue: [] },
      );
      await run;
    });

    it('should show a rebuild failure instead of a successful /resume notice', async () => {
      const submit = vi.fn().mockResolvedValue({
        kind: 'assistant_response',
        content: 'old conversation recovered',
      });
      const initial = createConversationDouble({ submit });
      mockCreateTuiConversation.mockReturnValue(initial);
      mockGetWorkflowDescription
        .mockImplementationOnce(() => ({
          name: 'default',
          description: 'default workflow',
          workflowStructure: '1. plan',
          stepPreviews: [],
        }))
        .mockImplementationOnce(() => {
          throw new Error('rebuild failed');
        });
      mockSelectRecentSession.mockResolvedValueOnce('session-abc');
      const tree = scriptRender();
      const run = startRun();
      await waitForMount(tree, 1);

      tree.conversationProps().onExit(
        { kind: 'handoff', id: 'model', text: 'broken-model' },
        { history: ['/model broken-model'], queue: [] },
      );
      await waitForMount(tree, 2);

      tree.conversationProps().onExit(
        { kind: 'resume_session' },
        { history: ['/resume'], queue: [] },
      );
      await waitForMount(tree, 3);

      expect(tree.conversationProps().initialEntries).toEqual([{
        role: 'system',
        content: 'Failed to switch conversation settings: rebuild failed',
      }]);
      expect(tree.conversationProps().modelLabel()).toContain('mock/mock-model');
      expect(mockInfo).not.toHaveBeenCalled();
      expect(initial.resumeSession).not.toHaveBeenCalled();

      await expect(tree.conversationProps().conversation.submit(submitInput())).resolves.toEqual({
        kind: 'assistant_response',
        content: 'old conversation recovered',
      });
      expect(submit).toHaveBeenCalledTimes(1);

      tree.conversationProps().onExit(
        { kind: 'result', result: { action: 'cancel', task: '' } },
        { history: [], queue: [] },
      );
      await run;
    });

    it('should rebuild persona mode from the switched workflow first step', async () => {
      mockSelectInteractiveMode.mockResolvedValue('persona');
      mockGetWorkflowDescription.mockImplementation((workflowId: string) => ({
        name: workflowId,
        description: `${workflowId} workflow`,
        workflowStructure: '1. plan',
        stepPreviews: [],
        firstStep: {
          personaContent: workflowId === 'review' ? 'New reviewer persona' : 'Old coder persona',
          personaDisplayName: workflowId === 'review' ? 'Reviewer' : 'Coder',
          allowedTools: workflowId === 'review' ? ['Read'] : ['Read', 'Edit'],
        },
      }));
      const history = [
        { role: 'user' as const, content: 'review this' },
        { role: 'assistant' as const, content: 'I will inspect it.' },
      ];
      const snapshotHistory = vi.fn(() => history);
      const first = createConversationDouble({ snapshotHistory });
      const second = createConversationDouble();
      mockCreateTuiConversation
        .mockReturnValueOnce(first)
        .mockReturnValueOnce(second);
      const tree = scriptRender();
      const run = startRun();
      await waitForMount(tree, 1);

      mockDetermineWorkflow.mockResolvedValue('review');
      tree.conversationProps().onExit(
        { kind: 'handoff', id: 'workflow' },
        { history: ['/workflow'], queue: [] },
      );
      await waitForMount(tree, 2);
      await tree.conversationProps().conversation.submit(submitInput());

      const nextPlan = mockCreateTuiConversation.mock.calls[1]?.[0]?.plan;
      expect(nextPlan.strategy.systemPrompt).toContain('New reviewer persona');
      expect(nextPlan.strategy.systemPrompt).not.toContain('Old coder persona');
      expect(nextPlan.strategy.allowedTools).toEqual(['Read']);
      expect(mockCreateTuiConversation.mock.calls[1]?.[0]).toEqual(expect.objectContaining({
        handoffHistory: history,
      }));
      expect(snapshotHistory).toHaveBeenCalledTimes(1);
      expect(mockCreateTuiConversation).toHaveBeenCalledTimes(2);
      expect(mockSelectInteractiveMode).toHaveBeenCalledTimes(1);

      tree.conversationProps().onExit(
        { kind: 'result', result: { action: 'cancel', task: '' } },
        { history: [], queue: [] },
      );
      await run;
    });

    it('should apply a free-form model lazily and update effort on the active session', async () => {
      const history = [
        { role: 'user' as const, content: 'configure the model' },
        { role: 'assistant' as const, content: 'I will use the requested model.' },
      ];
      const snapshotHistory = vi.fn(() => history);
      const first = createConversationDouble({ snapshotHistory });
      const second = createConversationDouble();
      mockCreateTuiConversation
        .mockReturnValueOnce(first)
        .mockReturnValueOnce(second);
      const tree = scriptRender();
      mockGetWorkflowDescription.mockImplementation((
        _workflowId: string,
        _projectCwd: string,
        _previewCount: number | undefined,
        _lookupCwd: string,
        overrides?: { model?: string },
      ) => {
        if (overrides?.model !== undefined) {
          throw new Error('temporary model reached workflow preview');
        }
        return {
          name: 'default',
          description: 'default workflow',
          workflowStructure: '1. plan',
          stepPreviews: [],
        };
      });
      const run = startRun();
      await waitForMount(tree, 1);
      const resolverCallsBeforeCommands = mockResolveAssistantProviderModel.mock.calls.length;

      tree.conversationProps().onExit(
        { kind: 'handoff', id: 'model', text: 'custom-model' },
        { history: ['/model custom-model'], queue: [] },
      );
      await waitForMount(tree, 2);
      tree.conversationProps().onExit(
        { kind: 'handoff', id: 'effort', text: 'custom-effort' },
        { history: ['/effort custom-effort'], queue: [] },
      );
      await waitForMount(tree, 3);
      const modelLabel = tree.conversationProps().modelLabel;
      expect(modelLabel()).toContain('mock/custom-model');
      expect(mockCreateTuiConversation).toHaveBeenCalledTimes(1);
      expect(mockResolveAssistantProviderModel).toHaveBeenCalledTimes(resolverCallsBeforeCommands);
      expect(first.submit).not.toHaveBeenCalled();

      await tree.conversationProps().conversation.submit(submitInput());

      expect(mockCreateTuiConversation).toHaveBeenCalledTimes(2);
      expect(mockCreateTuiConversation.mock.calls[1]?.[0]).toEqual(expect.objectContaining({
        handoffHistory: history,
      }));
      expect(snapshotHistory).toHaveBeenCalledTimes(1);
      expect(mockResolveAssistantProviderModel).toHaveBeenCalledTimes(resolverCallsBeforeCommands);
      expect(mockGetWorkflowDescription).toHaveBeenLastCalledWith(
        'default',
        '/repo',
        undefined,
        '/repo',
        undefined,
        undefined,
      );
      const nextPlan = mockCreateTuiConversation.mock.calls[1]?.[0]?.plan;
      expect(nextPlan.ctx).toEqual(expect.objectContaining({
        model: 'custom-model',
        effort: 'custom-effort',
        sessionId: undefined,
      }));
      expect(mockCreateTuiConversation.mock.calls[1]?.[0]).toEqual(expect.objectContaining({
        persistSession: false,
      }));
      expect(modelLabel()).toContain('custom-model');

      tree.conversationProps().onExit(
        { kind: 'result', result: { action: 'cancel', task: '' } },
        { history: [], queue: [] },
      );
      await run;
    });

    it('should preserve the resolved persona provider when only the model changes', async () => {
      mockSelectInteractiveMode.mockResolvedValue('persona');
      mockGetWorkflowDescription.mockReturnValue({
        name: 'default',
        description: 'default workflow',
        workflowStructure: '1. plan',
        stepPreviews: [],
        firstStep: {
          personaContent: 'Reviewer persona',
          personaDisplayName: 'Reviewer',
          allowedTools: ['Read'],
        },
      });
      const initial = createConversationDouble();
      const rebuilt = createConversationDouble();
      mockCreateTuiConversation
        .mockReturnValueOnce(initial)
        .mockReturnValueOnce(rebuilt);
      const tree = scriptRender();
      const run = startRun();
      await waitForMount(tree, 1);

      const initialPlan = mockCreateTuiConversation.mock.calls[0]?.[0]?.plan;
      const initialProvider = initialPlan.ctx.providerType;
      const resolverCallsBeforeCommand = mockResolveAssistantProviderModel.mock.calls.length;
      const fallbackProvider = initialProvider === 'claude' ? 'codex' : 'claude';
      mockResolveAssistantProviderModel.mockImplementation((
        _cwd: string,
        overrides?: { provider?: string; model?: string },
      ) => ({
        runtimeManaged: false,
        provider: overrides?.provider ?? fallbackProvider,
        model: overrides?.model,
      }));

      tree.conversationProps().onExit(
        { kind: 'handoff', id: 'model', text: 'custom-model' },
        { history: ['/model custom-model'], queue: [] },
      );
      await waitForMount(tree, 2);
      await tree.conversationProps().conversation.submit(submitInput());

      const rebuiltPlan = mockCreateTuiConversation.mock.calls[1]?.[0]?.plan;
      expect(mockResolveAssistantProviderModel).toHaveBeenCalledTimes(resolverCallsBeforeCommand);
      expect(rebuiltPlan.ctx).toEqual(expect.objectContaining({
        providerType: initialProvider,
        model: 'custom-model',
      }));

      tree.conversationProps().onExit(
        { kind: 'result', result: { action: 'cancel', task: '' } },
        { history: [], queue: [] },
      );
      await run;
    });

    it('should preserve runtime-managed session settings across an implicit rebuild', async () => {
      mockResolveAssistantProviderModel.mockReturnValue({
        runtimeManaged: true,
        provider: 'codex',
        model: 'runtime-model',
        providerOptions: { codex: { reasoningEffort: 'high' } },
        permissionMode: 'readonly',
      });
      const first = createConversationDouble();
      const rebuilt = createConversationDouble();
      mockCreateTuiConversation
        .mockReturnValueOnce(first)
        .mockReturnValueOnce(rebuilt);
      const tree = scriptRender();
      const run = startRun();
      await waitForMount(tree, 1);
      const resolverCallsBeforeSwitch = mockResolveAssistantProviderModel.mock.calls.length;

      mockSelectInteractiveMode.mockResolvedValue('grill-me');
      tree.conversationProps().onExit(
        { kind: 'handoff', id: 'mode' },
        { history: ['/interaction'], queue: [] },
      );
      await waitForMount(tree, 2);
      await tree.conversationProps().conversation.submit(submitInput());

      const rebuiltPlan = mockCreateTuiConversation.mock.calls[1]?.[0]?.plan;
      expect(mockResolveAssistantProviderModel).toHaveBeenCalledTimes(resolverCallsBeforeSwitch);
      expect(rebuiltPlan.ctx).toEqual(expect.objectContaining({
        providerType: 'codex',
        model: 'runtime-model',
        providerOptions: { codex: { reasoningEffort: 'high' } },
        permissionMode: 'readonly',
      }));

      tree.conversationProps().onExit(
        { kind: 'result', result: { action: 'cancel', task: '' } },
        { history: [], queue: [] },
      );
      await run;
    });

    it('should apply a model change before the manual resend after a provider error', async () => {
      const first = createConversationDouble({
        submit: vi.fn().mockResolvedValue({ kind: 'error', message: 'unsupported model' }),
      });
      const recovered = createConversationDouble({
        submit: vi.fn().mockResolvedValue({
          kind: 'assistant_response',
          content: 'manual retry succeeded',
        }),
      });
      mockCreateTuiConversation
        .mockReturnValueOnce(first)
        .mockReturnValueOnce(recovered);
      const tree = scriptRender();
      const run = startRun();
      await waitForMount(tree, 1);

      const failed = await tree.conversationProps().conversation.submit(submitInput());
      expect(failed).toEqual({ kind: 'error', message: 'unsupported model' });

      tree.conversationProps().onExit(
        { kind: 'handoff', id: 'model', text: 'supported-model' },
        { history: ['/model supported-model'], queue: [] },
      );
      await waitForMount(tree, 2);

      const retried = await tree.conversationProps().conversation.submit(submitInput());

      const recoveredPlan = mockCreateTuiConversation.mock.calls[1]?.[0]?.plan;
      expect(recoveredPlan.ctx).toEqual(expect.objectContaining({
        model: 'supported-model',
        sessionId: undefined,
        disableSessionRetry: true,
      }));
      expect(retried).toMatchObject({
        kind: 'assistant_response',
        content: 'manual retry succeeded',
      });
      expect(first.submit).toHaveBeenCalledTimes(1);
      expect(recovered.submit).toHaveBeenCalledTimes(1);

      tree.conversationProps().onExit(
        { kind: 'result', result: { action: 'cancel', task: '' } },
        { history: [], queue: [] },
      );
      await run;
    });

    it('should apply an effort change without automatically resending after a provider error', async () => {
      const submit = vi.fn()
        .mockResolvedValueOnce({ kind: 'error', message: 'unsupported effort' })
        .mockResolvedValueOnce({ kind: 'assistant_response', content: 'manual retry succeeded' });
      const conversation = createConversationDouble({ submit });
      mockCreateTuiConversation.mockReturnValue(conversation);
      const tree = scriptRender();
      const run = startRun();
      await waitForMount(tree, 1);

      expect(await tree.conversationProps().conversation.submit(submitInput())).toEqual({
        kind: 'error',
        message: 'unsupported effort',
      });
      tree.conversationProps().onExit(
        { kind: 'handoff', id: 'effort', text: 'supported-effort' },
        { history: ['/effort supported-effort'], queue: [] },
      );
      await waitForMount(tree, 2);

      expect(submit).toHaveBeenCalledTimes(1);
      expect(conversation.setEffort).toHaveBeenCalledWith('supported-effort');
      expect(await tree.conversationProps().conversation.submit(submitInput())).toMatchObject({
        kind: 'assistant_response',
        content: 'manual retry succeeded',
      });
      expect(mockCreateTuiConversation).toHaveBeenCalledTimes(1);
      expect(submit).toHaveBeenCalledTimes(2);

      tree.conversationProps().onExit(
        { kind: 'result', result: { action: 'cancel', task: '' } },
        { history: [], queue: [] },
      );
      await run;
    });

    it('should apply a provider change without automatically resending after a provider error', async () => {
      const history = [
        { role: 'user' as const, content: 'switch providers' },
        { role: 'assistant' as const, content: 'The current provider is unavailable.' },
      ];
      const snapshotHistory = vi.fn(() => history);
      const failed = createConversationDouble({
        submit: vi.fn().mockResolvedValue({ kind: 'error', message: 'provider unavailable' }),
        snapshotHistory,
      });
      const recovered = createConversationDouble({
        submit: vi.fn().mockResolvedValue({
          kind: 'assistant_response',
          content: 'manual retry succeeded',
        }),
      });
      mockCreateTuiConversation
        .mockReturnValueOnce(failed)
        .mockReturnValueOnce(recovered);
      const tree = scriptRender();
      const run = startRun();
      await waitForMount(tree, 1);

      expect(await tree.conversationProps().conversation.submit(submitInput())).toEqual({
        kind: 'error',
        message: 'provider unavailable',
      });
      mockSelectInteractiveProvider.mockResolvedValue('claude');
      tree.conversationProps().onExit(
        { kind: 'handoff', id: 'provider' },
        { history: ['/provider'], queue: [] },
      );
      await waitForMount(tree, 2);

      expect(mockCreateTuiConversation).toHaveBeenCalledTimes(1);
      expect(tree.conversationProps().modelLabel()).toContain('claude');
      expect(inspectProviderInstallation).toHaveBeenLastCalledWith('claude-sdk');
      expect(vi.mocked(inspectProviderInstallation).mock.invocationCallOrder.at(-1))
        .toBeLessThan(mockRender.mock.invocationCallOrder[1]!);
      expect(tree.conversationProps().modelLabel()).not.toContain('mock-model');
      expect(recovered.submit).not.toHaveBeenCalled();
      expect(await tree.conversationProps().conversation.submit(submitInput())).toMatchObject({
        kind: 'assistant_response',
        content: 'manual retry succeeded',
      });
      expect(mockCreateTuiConversation.mock.calls[1]?.[0]).toEqual(expect.objectContaining({
        handoffHistory: history,
      }));
      expect(snapshotHistory).toHaveBeenCalledTimes(1);
      expect(mockCreateTuiConversation).toHaveBeenCalledTimes(2);
      expect(mockCreateTuiConversation.mock.calls[1]?.[0]?.plan.ctx.providerType).toBe('claude');
      expect(mockCreateTuiConversation.mock.calls[1]?.[0]?.plan.ctx.disableSessionRetry).toBe(true);
      expect(failed.submit).toHaveBeenCalledTimes(1);
      expect(recovered.submit).toHaveBeenCalledTimes(1);

      tree.conversationProps().onExit(
        { kind: 'result', result: { action: 'cancel', task: '' } },
        { history: [], queue: [] },
      );
      await run;
    });

    it('should notify after switching to an MCP-unsupported provider and accept the next input', async () => {
      const initial = createConversationDouble();
      const switched = createConversationDouble({
        submit: vi.fn().mockResolvedValue({
          kind: 'assistant_response',
          content: 'continued after provider switch',
        }),
      });
      mockCreateTuiConversation
        .mockReturnValueOnce(initial)
        .mockReturnValueOnce(switched);
      mockSelectInteractiveProvider.mockResolvedValue('pi');
      const tree = scriptRender();
      const run = startRun();
      await waitForMount(tree, 1);

      tree.conversationProps().onExit(
        { kind: 'handoff', id: 'provider' },
        { history: ['/provider'], queue: [] },
      );
      await waitForMount(tree, 2);

      expect(tree.conversationProps().initialEntries).toEqual([{
        role: 'system',
        content: expect.stringContaining('MCP'),
      }]);
      expect(switched.submit).not.toHaveBeenCalled();

      await expect(tree.conversationProps().conversation.submit(submitInput())).resolves.toEqual({
        kind: 'assistant_response',
        content: 'continued after provider switch',
      });
      expect(switched.submit).toHaveBeenCalledOnce();
      expect(mockCreateTuiConversation.mock.calls[1]?.[0]?.plan.ctx.providerType).toBe('pi');

      tree.conversationProps().onExit(
        { kind: 'result', result: { action: 'cancel', task: '' } },
        { history: [], queue: [] },
      );
      await run;
    });

    it.each(['assistant', 'grill-me'] as const)(
      'should switch in %s mode to a provider that rejects the assigned MCP servers and report it when the conversation is rebuilt',
      async (mode) => {
        const projectDir = mkdtempSync(join(tmpdir(), 'takt-tui-provider-switch-mcp-'));
        try {
          mkdirSync(join(projectDir, '.takt'), { recursive: true });
          // claude accepts sse, codex accepts only stdio and http.
          writeFileSync(join(projectDir, '.takt', 'runtime.yaml'), [
            'version: 1',
            'mcp:',
            '  servers:',
            '    backlog:',
            '      type: sse',
            '      url: https://example.test/mcp',
            '  targets:',
            '    personas:',
            '      assistant:',
            '        servers: [backlog]',
            '',
          ].join('\n'));
          mockSelectInteractiveMode.mockResolvedValue(mode);
          mockResolveAssistantProviderModel.mockImplementation((
            _cwd: string,
            overrides?: { provider?: string; model?: string },
          ) => ({
            runtimeManaged: false,
            provider: overrides?.provider ?? 'claude',
            model: overrides?.model ?? 'mock-model',
          }));
          mockSelectInteractiveProvider.mockResolvedValue('codex');
          mockCreateTuiConversation.mockReturnValueOnce(createConversationDouble());
          const tree = scriptRender();
          const run = startRun({ cwd: projectDir });
          await waitForMount(tree, 1);

          tree.conversationProps().onExit(
            { kind: 'handoff', id: 'provider' },
            { history: ['/provider'], queue: [] },
          );
          await waitForMount(tree, 2);

          expect(tree.conversationProps().initialEntries ?? []).toEqual([]);
          await expect(tree.conversationProps().conversation.submit(submitInput())).resolves.toMatchObject({
            kind: 'error',
            message: expect.stringContaining('Failed to switch conversation settings:'),
          });
          expect(mockCreateTuiConversation).toHaveBeenCalledTimes(1);

          tree.conversationProps().onExit(
            { kind: 'result', result: { action: 'cancel', task: '' } },
            { history: [], queue: [] },
          );
          await expect(run).resolves.toBeDefined();
        } finally {
          rmSync(projectDir, { recursive: true, force: true });
        }
      },
    );

    it('should retain real conversation history when switching to an MCP-unsupported provider', async () => {
      realTuiConversation.current = true;
      const piProvider = getProvider('pi');
      const call = vi.fn(async (prompt: string) => ({
        persona: 'interactive',
        status: 'done' as const,
        content: 'continued after provider switch',
        timestamp: new Date(),
        prompt,
      }));
      const setup = vi.spyOn(piProvider, 'setup').mockReturnValue({ call });
      try {
        mockSelectInteractiveProvider.mockResolvedValue('pi');
        const tree = scriptRender();
        const run = startRun({ userMessage: 'prior task context' });
        await waitForMount(tree, 1);

        tree.conversationProps().onExit(
          { kind: 'handoff', id: 'provider' },
          { history: ['/provider'], queue: [] },
        );
        await waitForMount(tree, 2);

        expect(tree.conversationProps().initialEntries).toEqual([{
          role: 'system',
          content: expect.stringContaining('MCP'),
        }]);

        await expect(tree.conversationProps().conversation.submit(submitInput())).resolves.toMatchObject({
          kind: 'assistant_response',
          content: 'continued after provider switch',
        });
        expect(call).toHaveBeenCalledOnce();
        expect(call.mock.calls[0]?.[0]).toContain('User: prior task context');

        tree.conversationProps().onExit(
          { kind: 'result', result: { action: 'cancel', task: '' } },
          { history: [], queue: [] },
        );
        await run;
      } finally {
        setup.mockRestore();
      }
    });

    it('should keep the resolved provider model visible during a later mode handoff', async () => {
      mockResolveAssistantProviderModel.mockImplementation((
        _cwd: string,
        overrides?: { provider?: string; model?: string },
      ) => ({
        runtimeManaged: false,
        provider: overrides?.provider ?? 'mock',
        model: overrides?.provider === 'claude'
          ? 'claude-resolved-model'
          : overrides?.model ?? 'mock-model',
      }));
      const initial = createConversationDouble();
      const providerConversation = createConversationDouble();
      mockCreateTuiConversation
        .mockReturnValueOnce(initial)
        .mockReturnValueOnce(providerConversation);
      mockSelectInteractiveProvider.mockResolvedValue('claude');
      const tree = scriptRender();
      const run = startRun();
      await waitForMount(tree, 1);

      tree.conversationProps().onExit(
        { kind: 'handoff', id: 'provider' },
        { history: ['/provider'], queue: [] },
      );
      await waitForMount(tree, 2);
      await tree.conversationProps().conversation.submit(submitInput());

      expect(tree.conversationProps().modelLabel()).toContain('claude/claude-resolved-model');

      mockSelectInteractiveMode.mockResolvedValue('grill-me');
      tree.conversationProps().onExit(
        { kind: 'handoff', id: 'mode' },
        { history: ['/interaction'], queue: [] },
      );
      await waitForMount(tree, 3);

      expect(mockCreateTuiConversation).toHaveBeenCalledTimes(2);
      const modelLabelDuringModeHandoff = tree.conversationProps().modelLabel();

      tree.conversationProps().onExit(
        { kind: 'result', result: { action: 'cancel', task: '' } },
        { history: [], queue: [] },
      );
      await run;

      expect(modelLabelDuringModeHandoff).toContain('claude/claude-resolved-model');
    });

    it('should keep the current session when only effort changes', async () => {
      const conversation = createConversationDouble();
      mockCreateTuiConversation.mockReturnValue(conversation);
      const tree = scriptRender();
      const run = startRun();
      await waitForMount(tree, 1);

      tree.conversationProps().onExit(
        { kind: 'handoff', id: 'effort', text: 'custom-effort' },
        { history: ['/effort custom-effort'], queue: [] },
      );
      await waitForMount(tree, 2);
      await tree.conversationProps().conversation.submit(submitInput());

      expect(mockCreateTuiConversation).toHaveBeenCalledTimes(1);
      expect(conversation.setEffort).toHaveBeenCalledWith('custom-effort');
      expect(conversation.submit).toHaveBeenCalledTimes(1);

      tree.conversationProps().onExit(
        { kind: 'result', result: { action: 'cancel', task: '' } },
        { history: [], queue: [] },
      );
      await run;
    });

    it('should clear temporary model and effort only when the provider actually changes', async () => {
      mockSelectInteractiveMode.mockResolvedValue('persona');
      mockGetWorkflowDescription.mockImplementation((
        workflowId: string,
        _projectCwd: string,
        _previewCount: number | undefined,
        _lookupCwd: string,
        _workflowOverrides?: { provider?: string },
        firstStepOverrides?: { provider?: string },
      ) => ({
        name: workflowId,
        description: `${workflowId} workflow`,
        workflowStructure: '1. plan',
        stepPreviews: [],
        firstStep: {
          personaContent: 'Reviewer persona',
          personaDisplayName: 'Reviewer',
          allowedTools: firstStepOverrides?.provider === 'claude' ? ['Read'] : ['Bash'],
        },
      }));
      mockResolveAssistantProviderModel.mockImplementation((
        _cwd: string,
        overrides?: { provider?: string; model?: string },
      ) => ({
        runtimeManaged: false,
        provider: overrides?.provider ?? 'mock',
        model: overrides?.model ?? (overrides?.provider === 'claude' ? 'claude-default' : 'mock-model'),
      }));
      const initial = createConversationDouble();
      const changed = createConversationDouble();
      mockCreateTuiConversation
        .mockReturnValueOnce(initial)
        .mockReturnValueOnce(changed);
      const agentOverrides = { provider: 'codex', model: 'startup-model' } as const;
      const tree = scriptRender();
      const run = startRun({
        agentOverrides,
      });
      await waitForMount(tree, 1);

      for (const [id, text] of [
        ['model', 'custom-model'],
        ['effort', 'custom-effort'],
      ] as const) {
        tree.conversationProps().onExit(
          { kind: 'handoff', id, text },
          { history: [`/${id} ${text}`], queue: [] },
        );
        await waitForMount(tree, id === 'model' ? 2 : 3);
      }
      mockSelectInteractiveProvider.mockResolvedValue('claude');
      tree.conversationProps().onExit(
        { kind: 'handoff', id: 'provider' },
        { history: ['/provider'], queue: [] },
      );
      await waitForMount(tree, 4);
      expect(mockCreateTuiConversation).toHaveBeenCalledTimes(1);

      await tree.conversationProps().conversation.submit(submitInput());

      const nextPlan = mockCreateTuiConversation.mock.calls[1]?.[0]?.plan;
      expect(nextPlan.ctx.providerType).toBe('claude');
      expect(nextPlan.ctx.model).toBe('claude-default');
      expect(nextPlan.ctx.effort).toBeUndefined();
      expect(nextPlan.strategy.allowedTools).toEqual(['Read']);
      expect(mockResolveAssistantProviderModel).toHaveBeenLastCalledWith('/repo', {
        provider: 'claude',
      });
      expect(mockGetWorkflowDescription).toHaveBeenLastCalledWith(
        'default',
        '/repo',
        undefined,
        '/repo',
        { provider: 'codex', model: 'startup-model' },
        { provider: 'claude' },
      );
      expect(agentOverrides).toEqual({ provider: 'codex', model: 'startup-model' });
      expect(mockCreateTuiConversation.mock.calls[1]?.[0]).toEqual(expect.objectContaining({
        persistSession: false,
      }));

      tree.conversationProps().onExit(
        { kind: 'result', result: { action: 'cancel', task: '' } },
        { history: [], queue: [] },
      );
      await run;
    });

    it.each([
      ['claude', 'claude-sdk', 'startup'],
      ['claude-sdk', 'claude', 'startup'],
      ['claude', 'claude-sdk', 'legacy'],
      ['claude-sdk', 'claude', 'legacy'],
      ['claude', 'claude-sdk', 'runtime'],
      ['claude-sdk', 'claude', 'runtime'],
    ] as const)('should match the pending and executed models from %s to %s (%s)', async (fromProvider, toProvider, source) => {
      const model = source === 'startup' ? 'startup-model' : 'configured-model';
      if (source !== 'startup') {
        mockResolveAssistantProviderModel.mockImplementation((
          _cwd: string,
          overrides?: AssistantCliOverrides,
        ) => ({
          runtimeManaged: source === 'runtime',
          ...(source === 'runtime'
            ? composeRuntimeProviderOverride(
              { provider: fromProvider, model, providerOptions: undefined },
              { provider: overrides?.provider, model: overrides?.model },
            )
            : resolveAssistantProviderModelFromConfig(
              { local: {}, global: { provider: fromProvider, model } },
              overrides,
            )),
        }));
      }
      mockCreateTuiConversation
        .mockReturnValueOnce(createConversationDouble())
        .mockReturnValueOnce(createConversationDouble());
      const tree = scriptRender();
      const run = startRun(source === 'startup'
        ? { agentOverrides: { provider: fromProvider, model } }
        : {});
      try {
        await waitForMount(tree, 1);
        expect(tree.conversationProps().modelLabel()).toContain(`${fromProvider}/${model}`);
        mockSelectInteractiveProvider.mockResolvedValue(toProvider);
        tree.conversationProps().onExit(
          { kind: 'handoff', id: 'provider' },
          { history: ['/provider'], queue: [] },
        );
        await waitForMount(tree, 2);

        expect(mockCreateTuiConversation).toHaveBeenCalledTimes(1);
        const nextModel = source === 'runtime' ? undefined : model;
        const label = tree.conversationProps().modelLabel();
        if (nextModel === undefined) {
          expect(label).toContain(toProvider);
          expect(label).not.toContain(model);
        } else {
          expect(label).toContain(`${toProvider}/${nextModel}`);
        }
        await tree.conversationProps().conversation.submit(submitInput());
        expect(mockCreateTuiConversation.mock.calls[1]?.[0]?.plan.ctx).toMatchObject({
          providerType: toProvider,
          model: nextModel,
        });
        if (source !== 'startup') {
          expect(mockResolveAssistantProviderModel).toHaveBeenLastCalledWith('/repo', { provider: toProvider });
        }
      } finally {
        tree.conversationProps().onExit(
          { kind: 'result', result: { action: 'cancel', task: '' } },
          { history: [], queue: [] },
        );
        await run;
      }
    });

    it('should show the selected SDK alias when retrying a failed rebuild with a new model', async () => {
      mockCreateTuiConversation
        .mockReturnValueOnce(createConversationDouble())
        .mockReturnValueOnce(createConversationDouble());
      mockGetWorkflowDescription
        .mockImplementationOnce(() => ({
          name: 'default',
          description: 'default workflow',
          workflowStructure: '1. plan',
          stepPreviews: [],
        }))
        .mockImplementationOnce(() => {
          throw new Error('rebuild failed');
        });
      const tree = scriptRender();
      const run = startRun({ agentOverrides: { provider: 'claude', model: 'startup-model' } });
      try {
        await waitForMount(tree, 1);
        mockSelectInteractiveProvider.mockResolvedValue('claude-sdk');
        tree.conversationProps().onExit(
          { kind: 'handoff', id: 'provider' },
          { history: ['/provider'], queue: [] },
        );
        await waitForMount(tree, 2);
        await expect(tree.conversationProps().conversation.submit(submitInput())).resolves.toMatchObject({
          kind: 'error',
        });
        expect(tree.conversationProps().modelLabel()).toContain('claude/startup-model');

        tree.conversationProps().onExit(
          { kind: 'handoff', id: 'model', text: 'retry-model' },
          { history: ['/model retry-model'], queue: [] },
        );
        await waitForMount(tree, 3);
        expect(tree.conversationProps().modelLabel()).toContain('claude-sdk/retry-model');
        await tree.conversationProps().conversation.submit(submitInput());
        expect(mockCreateTuiConversation.mock.calls[1]?.[0]?.plan.ctx).toMatchObject({
          providerType: 'claude-sdk',
          model: 'retry-model',
        });
      } finally {
        tree.conversationProps().onExit(
          { kind: 'result', result: { action: 'cancel', task: '' } },
          { history: [], queue: [] },
        );
        await run;
      }
    });

    it('should not restore a reset SDK model after switching through headless before rebuilding', async () => {
      mockCreateTuiConversation
        .mockReturnValueOnce(createConversationDouble())
        .mockReturnValueOnce(createConversationDouble());
      const tree = scriptRender();
      const run = startRun({ agentOverrides: { provider: 'claude', model: 'startup-model' } });
      try {
        await waitForMount(tree, 1);
        for (const [index, provider] of ['claude-headless', 'claude-sdk', 'claude'].entries()) {
          mockSelectInteractiveProvider.mockResolvedValue(provider);
          tree.conversationProps().onExit(
            { kind: 'handoff', id: 'provider' },
            { history: ['/provider'], queue: [] },
          );
          await waitForMount(tree, index + 2);
          expect(tree.conversationProps().modelLabel()).toContain(provider);
          expect(tree.conversationProps().modelLabel()).not.toContain('startup-model');
        }
        expect(mockCreateTuiConversation).toHaveBeenCalledTimes(1);
        await tree.conversationProps().conversation.submit(submitInput());
        expect(mockCreateTuiConversation.mock.calls[1]?.[0]?.plan.ctx.model).not.toBe('startup-model');
      } finally {
        tree.conversationProps().onExit(
          { kind: 'result', result: { action: 'cancel', task: '' } },
          { history: [], queue: [] },
        );
        await run;
      }
    });

    it.each([
      ['codex', 'codex'],
      ['claude', 'claude-sdk'],
      ['claude-sdk', 'claude'],
    ] as const)('should preserve temporary model and effort from %s to %s', async (fromProvider, toProvider) => {
      const initial = createConversationDouble();
      const changed = createConversationDouble();
      mockCreateTuiConversation
        .mockReturnValueOnce(initial)
        .mockReturnValueOnce(changed);
      const tree = scriptRender();
      const run = startRun({ agentOverrides: { provider: fromProvider } });
      try {
        await waitForMount(tree, 1);

        for (const [index, id, text] of [
          [2, 'model', 'custom-model'],
          [3, 'effort', 'custom-effort'],
        ] as const) {
          tree.conversationProps().onExit(
            { kind: 'handoff', id, text },
            { history: [`/${id} ${text}`], queue: [] },
          );
          await waitForMount(tree, index);
        }
        mockSelectInteractiveProvider.mockResolvedValue(toProvider);
        tree.conversationProps().onExit(
          { kind: 'handoff', id: 'provider' },
          { history: ['/provider'], queue: [] },
        );
        await waitForMount(tree, 4);
        expect(tree.conversationProps().modelLabel()).toContain(`${toProvider}/custom-model`);
        await tree.conversationProps().conversation.submit(submitInput());

        const nextPlan = mockCreateTuiConversation.mock.calls[1]?.[0]?.plan;
        expect(nextPlan.ctx).toEqual(expect.objectContaining({
          providerType: toProvider,
          model: 'custom-model',
          effort: 'custom-effort',
        }));
      } finally {
        tree.conversationProps().onExit(
          { kind: 'result', result: { action: 'cancel', task: '' } },
          { history: [], queue: [] },
        );
        await run;
      }
    });

    it('should keep a free-form OpenCode model out of workflow selector preview validation', async () => {
      mockSelectInteractiveProvider.mockResolvedValue('opencode');
      mockResolveAssistantProviderModel.mockImplementation((
        _cwd: string,
        overrides?: { provider?: string; model?: string },
      ) => ({
        runtimeManaged: false,
        provider: overrides?.provider ?? 'mock',
        model: overrides?.model ?? (overrides?.provider === 'opencode' ? undefined : 'mock-model'),
      }));
      mockGetWorkflowDescription.mockImplementation((
        workflowId: string,
        _projectCwd: string,
        _previewCount: number | undefined,
        _lookupCwd: string,
        workflowOverrides?: { provider?: string; model?: string },
        firstStepOverrides?: { provider?: string; model?: string },
      ) => {
        if (workflowOverrides?.provider === 'opencode' || firstStepOverrides?.model !== undefined) {
          throw new Error('temporary assistant settings reached workflow selector validation');
        }
        return {
          name: workflowId,
          description: `${workflowId} workflow`,
          workflowStructure: '1. plan',
          stepPreviews: [],
        };
      });
      const initial = createConversationDouble();
      const rebuilt = createConversationDouble();
      mockCreateTuiConversation
        .mockReturnValueOnce(initial)
        .mockReturnValueOnce(rebuilt);
      const tree = scriptRender();
      const run = startRun();
      await waitForMount(tree, 1);

      tree.conversationProps().onExit(
        { kind: 'handoff', id: 'provider' },
        { history: ['/provider'], queue: [] },
      );
      await waitForMount(tree, 2);
      tree.conversationProps().onExit(
        { kind: 'handoff', id: 'model', text: 'free-form-model' },
        { history: ['/model free-form-model'], queue: [] },
      );
      await waitForMount(tree, 3);

      await expect(tree.conversationProps().conversation.submit(submitInput()))
        .resolves.toMatchObject({ kind: 'assistant_response' });

      expect(mockGetWorkflowDescription).toHaveBeenLastCalledWith(
        'default',
        '/repo',
        undefined,
        '/repo',
        undefined,
        { provider: 'opencode' },
      );
      expect(mockCreateTuiConversation.mock.calls[1]?.[0]?.plan.ctx).toEqual(expect.objectContaining({
        providerType: 'opencode',
        model: 'free-form-model',
      }));

      tree.conversationProps().onExit(
        { kind: 'result', result: { action: 'cancel', task: '' } },
        { history: [], queue: [] },
      );
      await run;
    });

    it('should not restore temporary settings in a new TUI process', async () => {
      const projectDir = mkdtempSync(join(tmpdir(), 'takt-interactive-state-'));
      try {
        const firstTree = scriptRender();
        const firstRun = startRun({ cwd: projectDir });
        await waitForMount(firstTree, 1);
        mockSelectInteractiveProvider.mockResolvedValueOnce('claude');
        firstTree.conversationProps().onExit(
          { kind: 'handoff', id: 'provider' },
          { history: ['/provider'], queue: [] },
        );
        await waitForMount(firstTree, 2);
        for (const [mount, id, text] of [
          [3, 'model', 'temporary-model'],
          [4, 'effort', 'temporary-effort'],
        ] as const) {
          firstTree.conversationProps().onExit(
            { kind: 'handoff', id, text },
            { history: [`/${id} ${text}`], queue: [] },
          );
          await waitForMount(firstTree, mount);
        }
        firstTree.conversationProps().onExit(
          { kind: 'result', result: { action: 'cancel', task: '' } },
          { history: [], queue: [] },
        );
        await firstRun;
        mockCreateTuiConversation.mockClear();
        const secondTree = scriptRender();
        const secondRun = startRun({ cwd: projectDir });
        await waitForMount(secondTree, 1);

        const restartedPlan = mockCreateTuiConversation.mock.calls[0]?.[0]?.plan;
        expect(restartedPlan.ctx.providerType).toBe('mock');
        expect(restartedPlan.ctx.model).toBe('mock-model');
        expect(restartedPlan.ctx.effort).toBeUndefined();
        expect(restartedPlan.ctx.model).not.toBe('temporary-model');
        secondTree.conversationProps().onExit(
          { kind: 'result', result: { action: 'cancel', task: '' } },
          { history: [], queue: [] },
        );
        await secondRun;
      } finally {
        rmSync(projectDir, { recursive: true, force: true });
      }
    });

    it('should not persist a successful session created with temporary provider settings', async () => {
      const projectDir = mkdtempSync(join(tmpdir(), 'takt-interactive-state-'));
      realTuiConversation.current = true;
      try {
        const tree = scriptRender();
        const run = startRun({
          cwd: projectDir,
          agentOverrides: { provider: 'codex' },
        });
        await waitForMount(tree, 1);

        mockSelectInteractiveProvider.mockResolvedValueOnce('mock');
        for (const [mount, id, text] of [
          [2, 'provider', undefined],
          [3, 'model', 'temporary-model'],
          [4, 'effort', 'temporary-effort'],
        ] as const) {
          tree.conversationProps().onExit(
            { kind: 'handoff', id, ...(text === undefined ? {} : { text }) },
            { history: [`/${id}${text === undefined ? '' : ` ${text}`}`], queue: [] },
          );
          await waitForMount(tree, mount);
        }

        await expect(tree.conversationProps().conversation.submit({
          text: 'run the temporary session',
          abortSignal: new AbortController().signal,
          onAssistantChunk: vi.fn(),
        })).resolves.toMatchObject({ kind: 'assistant_response' });

        expect(existsSync(join(projectDir, '.takt', 'persona_sessions.json'))).toBe(false);
        expect(existsSync(join(projectDir, '.takt', 'interactive-state.json'))).toBe(false);
        tree.conversationProps().onExit(
          { kind: 'result', result: { action: 'cancel', task: '' } },
          { history: [], queue: [] },
        );
        await run;

        expect(mockCreateTuiConversation).not.toHaveBeenCalled();
      } finally {
        rmSync(projectDir, { recursive: true, force: true });
      }
    });
  });

  describe('selectors between mounts', () => {
    it.each(['resident', 'task'] as const)('keeps resume and subsequent input usable in %s TUI when record recovery cannot write', async (mode) => {
      const projectDir = mkdtempSync(join(tmpdir(), 'takt-record-recovery-'));
      const recordsPath = join(projectDir, '.takt', 'interactive-sessions.json');
      mkdirSync(dirname(recordsPath), { recursive: true });
      writeFileSync(recordsPath, '{invalid json');
      recordWriteFailure.enabled = true;
      realTuiConversation.current = true;
      const call = vi.fn(async () => ({ persona: 'interactive', status: 'done' as const,
        content: 'reply', timestamp: new Date(), sessionId: 'conversation' }));
      vi.spyOn(getProvider('mock'), 'setup').mockReturnValue({ call } as ProviderAgent);
      mockSelectRecentSession.mockImplementation(async (...args) => {
        const actual = await vi.importActual<typeof import('../features/interactive/sessionSelector.js')>('../features/interactive/sessionSelector.js');
        return actual.selectRecentSession(args[0], args[1], args[2], args[3]);
      });
      vi.spyOn(prompt, 'selectOption').mockImplementation(async (_message, choices) => {
        expect(choices).toEqual(expect.arrayContaining([expect.objectContaining({ label: 'first', value: 'conversation' })]));
        expect(readFileSync(recordsPath, 'utf8')).toBe('{invalid json');
        recordWriteFailure.enabled = false;
        return '__new__';
      });
      const tree = scriptRender();
      const run = mode === 'resident' ? startRun({ cwd: projectDir }) : runTuiTaskConversation({
        cwd: projectDir, plan: { ctx: makeSessionContext({ provider: getProvider('mock') }), strategy: {
          systemPrompt: 'system', allowedTools: [], formalSpec: false, modelCheckTimeoutSeconds: 300,
          transformPrompt: (message: string) => message, introMessage: 'task conversation',
        } },
      });
      const input = (text: string) => ({ text, abortSignal: new AbortController().signal, onAssistantChunk: vi.fn() });
      try {
        await waitForMount(tree, 1);
        await tree.conversationProps().conversation.submit(input('first'));
        tree.conversationProps().onExit({ kind: 'resume_session' }, { history: [], queue: [] });
        await waitForMount(tree, 2);
        await tree.conversationProps().conversation.submit(input('second'));
        expect(JSON.parse(readFileSync(recordsPath, 'utf8'))).toMatchObject([
          { sessionId: 'conversation', inputs: ['first', 'second'], response: 'reply' },
        ]);
        tree.conversationProps().onExit({ kind: 'result', result: { action: 'cancel', task: '' } }, { history: [], queue: [] });
        await run;
      } finally {
        rmSync(projectDir, { recursive: true, force: true });
      }
    });

    it('uses the changed provider for the session list in the same TUI', async () => {
      const projectDir = mkdtempSync(join(tmpdir(), 'takt-provider-records-'));
      recordTurn({ cwd: projectDir, provider: 'mock', sessionId: 'mock-session', input: 'mock input', response: 'mock reply' });
      recordTurn({ cwd: projectDir, provider: 'codex', sessionId: 'codex-session', input: 'codex input', response: 'codex reply' });
      const displayed: string[][] = [];
      vi.spyOn(sessionExistence, 'interactiveSessionExists').mockResolvedValue(undefined);
      vi.spyOn(prompt, 'selectOption').mockImplementation(async (_message, choices) => {
        displayed.push(choices.map((choice) => String(choice.value)));
        return '__new__';
      });
      mockSelectRecentSession.mockImplementation(async (...args) => {
        const actual = await vi.importActual<typeof import('../features/interactive/sessionSelector.js')>('../features/interactive/sessionSelector.js');
        return actual.selectRecentSession(args[0], args[1], args[2], args[3]);
      });
      const tree = scriptRender();
      mockSelectInteractiveProvider.mockResolvedValue('codex');
      const run = startRun({ cwd: projectDir });
      try {
        await waitForMount(tree, 1);
        tree.conversationProps().onExit({ kind: 'resume_session' }, { history: [], queue: [] });
        await waitForMount(tree, 2);
        tree.conversationProps().onExit({ kind: 'handoff', id: 'provider' }, { history: [], queue: [] });
        await waitForMount(tree, 3);
        tree.conversationProps().onExit({ kind: 'resume_session' }, { history: [], queue: [] });
        await waitForMount(tree, 4);
        expect(displayed).toEqual([['__new__', 'mock-session'], ['__new__', 'codex-session']]);
        tree.conversationProps().onExit({ kind: 'result', result: { action: 'cancel', task: '' } }, { history: [], queue: [] });
        await run;
      } finally {
        rmSync(projectDir, { recursive: true, force: true });
      }
    });
    it('should run the action selector with Ink unmounted and finish on its choice', async () => {
      const tree = scriptRender();
      mockSelectAction.mockImplementation(() => {
        // The selector owns the bare terminal while it prompts.
        expectTerminalReleased();
        expect(tree.unmount).toHaveBeenCalled();
        return Promise.resolve('save_task');
      });
      const run = startRun();
      await waitForMount(tree, 1);

      tree.conversationProps().onExit({ kind: 'choose_action', task: 'ship it' }, { history: ['ship it'], queue: [] });

      await expect(run).resolves.toEqual({
        kind: 'selected',
        workflowId: 'default',
        result: { action: 'save_task', task: 'ship it' },
      });
      expect(tree.mounts.count).toBe(1);
    });

    it('should return to the conversation after a cancelled save without reopening the action menu', async () => {
      const tree = scriptRender();
      const attachment = {
        placeholder: '[Image #1]',
        tempPath: '/tmp/tui-image.png',
        fileName: 'image-1.png',
      };
      const attachmentStore: ImageAttachmentStore = {
        saveImage: vi.fn().mockResolvedValue(attachment),
        listAttachments: vi.fn(() => [attachment]),
        cleanup: vi.fn(),
        seal: vi.fn(),
      };
      storeOverride.current = () => attachmentStore;
      const conversation = createConversationDouble();
      mockCreateTuiConversation.mockReturnValue(conversation);
      mockSelectAction
        .mockResolvedValueOnce('save_task')
        .mockResolvedValueOnce('save_task')
        .mockResolvedValueOnce('continue');
      const dispatch = vi.fn().mockResolvedValue({ kind: 'cancelled', notice: 'Task saving cancelled. No task was saved.' });
      const run = startRun({ dispatch });
      let result: Awaited<typeof run> | undefined;
      let exitRequested = false;
      try {
        await waitForMount(tree, 1);

        const first = tree.conversationProps();
        await first.conversation.submit({
          text: 'Review task with [Image #1]',
          images: ['[Image #1]'],
          abortSignal: new AbortController().signal,
          onAssistantChunk: vi.fn(),
        });
        first.onExit(
          { kind: 'choose_action', task: 'Review task', origin: 'go' },
          { history: ['Review task'], queue: [] },
        );
        await waitForMount(tree, 2);

        expect(mockSelectAction).toHaveBeenCalledExactlyOnceWith('Review task');
        expect(dispatch).toHaveBeenCalledTimes(1);
        expect(dispatch).toHaveBeenNthCalledWith(1, 'default', expect.objectContaining({
          action: 'save_task',
          task: 'Review task',
          attachments: [attachment],
        }));
        expect(mockInfo).not.toHaveBeenCalledWith(getLabel('tui.ui.taskSaved', 'en'));
        expect(attachmentStore.cleanup).not.toHaveBeenCalled();
        expect(attachmentStore.seal).not.toHaveBeenCalled();

        const second = tree.conversationProps();
        expect(second.initialHistory).toEqual(['Review task']);
        expect(second.initialEntries.map((entry) => entry.content))
          .not.toContain(getLabel('tui.ui.taskSaved', 'en'));
        second.onExit(
          { kind: 'result', result: { action: 'cancel', task: '' } },
          { history: [], queue: [] },
        );
        exitRequested = true;
        result = await run;
        expect(result).toMatchObject({ kind: 'selected', result: { action: 'cancel' } });
      } finally {
        if (!exitRequested) {
          tree.conversationProps().onExit(
            { kind: 'result', result: { action: 'cancel', task: '' } },
            { history: [], queue: [] },
          );
        }
        result ??= await run.catch(() => undefined);
        if (result?.kind === 'selected') {
          result.result.cleanupAttachments?.();
        }
      }
      expect(attachmentStore.cleanup).toHaveBeenCalledOnce();
      expect(attachmentStore.seal).toHaveBeenCalledOnce();
    });

    it.each(['execute', 'create_issue'] as const)(
      'should dispatch a newly requested %s after returning from a cancelled save with the attachments',
      async (action) => {
        const tree = scriptRender();
        const attachment = {
          placeholder: '[Image #1]',
          tempPath: '/tmp/tui-action-image.png',
          fileName: 'image-1.png',
        };
        const attachmentStore: ImageAttachmentStore = {
          saveImage: vi.fn().mockResolvedValue(attachment),
          listAttachments: vi.fn(() => [attachment]),
          cleanup: vi.fn(),
          seal: vi.fn(),
        };
        storeOverride.current = () => attachmentStore;
        const conversation = createConversationDouble();
        mockCreateTuiConversation.mockReturnValue(conversation);
        mockSelectAction
          .mockResolvedValueOnce('save_task')
          .mockResolvedValueOnce(action);
        const dispatch = vi.fn()
          .mockResolvedValueOnce({ kind: 'cancelled', notice: 'Task saving cancelled. No task was saved.' })
          .mockResolvedValueOnce({ kind: 'dispatched', notice: 'Execution finished.' });
        const run = startRun({ dispatch });
        let result: Awaited<typeof run> | undefined;
        let exitRequested = false;
        try {
          await waitForMount(tree, 1);

          const first = tree.conversationProps();
          await first.conversation.submit({
            text: 'Review task with [Image #1]',
            images: ['[Image #1]'],
            abortSignal: new AbortController().signal,
            onAssistantChunk: vi.fn(),
          });
          first.onExit(
            { kind: 'choose_action', task: 'Review task', origin: 'go' },
            { history: ['Review task'], queue: [] },
          );
          await waitForMount(tree, 2);

          expect(mockSelectAction).toHaveBeenCalledTimes(1);
          tree.conversationProps().onExit(
            { kind: 'choose_action', task: 'Review task', origin: 'go' },
            { history: ['Review task', '/go'], queue: [] },
          );
          await waitForMount(tree, 3);

          expect(mockSelectAction.mock.calls).toEqual([
            ['Review task'],
            ['Review task'],
          ]);
          expect(dispatch).toHaveBeenNthCalledWith(1, 'default', expect.objectContaining({
            action: 'save_task',
            task: 'Review task',
            attachments: [attachment],
          }));
          expect(dispatch).toHaveBeenNthCalledWith(2, 'default', expect.objectContaining({
            action,
            task: 'Review task',
            attachments: [attachment],
          }));
          expect(attachmentStore.cleanup).not.toHaveBeenCalled();
          expect(attachmentStore.seal).not.toHaveBeenCalled();
          expect(tree.conversationProps().initialHistory).toEqual(['Review task', '/go']);

          tree.conversationProps().onExit(
            { kind: 'result', result: { action: 'cancel', task: '' } },
            { history: [], queue: [] },
          );
          exitRequested = true;
          result = await run;
          expect(result).toMatchObject({ kind: 'selected', result: { action: 'cancel' } });
        } finally {
          if (!exitRequested) {
            tree.conversationProps().onExit(
              { kind: 'result', result: { action: 'cancel', task: '' } },
              { history: [], queue: [] },
            );
          }
          result ??= await run.catch(() => undefined);
          if (result?.kind === 'selected') {
            result.result.cleanupAttachments?.();
          }
        }
        expect(attachmentStore.cleanup).toHaveBeenCalledOnce();
        expect(attachmentStore.seal).toHaveBeenCalledOnce();
      },
    );

    it('should mount the conversation again when the action selector is cancelled', async () => {
      const tree = scriptRender();
      // The selector's own Cancel row resolves to null, which the readline loop
      // treats exactly like "Continue editing" (conversationLoop.ts).
      mockSelectAction.mockResolvedValue(null);
      const run = startRun();
      await waitForMount(tree, 1);

      tree.conversationProps().onExit({ kind: 'choose_action', task: 'ship it' }, { history: ['ship it'], queue: [] });
      await waitForMount(tree, 2);

      expect(tree.mounts.count).toBe(2);
      tree.conversationProps().onExit({ kind: 'result', result: { action: 'cancel', task: '' } }, { history: [], queue: [] });
      await run;
    });

    it('should mount the conversation again when the action selector continues', async () => {
      const tree = scriptRender();
      mockSelectAction.mockResolvedValue('continue');
      const run = startRun();
      await waitForMount(tree, 1);

      const first = tree.conversationProps();
      expect(first.initialEntries.length).toBeGreaterThan(0);
      first.onExit({ kind: 'choose_action', task: 'ship it' }, { history: ['ship it'], queue: [] });
      await waitForMount(tree, 2);

      expect(tree.mounts.count).toBe(2);
      const second = tree.conversationProps();
      // The transcript is already in the scrollback; printing it again would double it.
      expect(second.initialEntries).toEqual([]);
      expect(second.initialHistory).toEqual(['ship it']);
      expect(second.autoSubmit).toBe(false);

      second.onExit({ kind: 'result', result: { action: 'cancel', task: '' } }, { history: [], queue: [] });
      await run;
    });

    it('should give a rejected /go draft back to the conversation before remounting', async () => {
      const tree = scriptRender();
      const conversation = {
        resumeSession: vi.fn(),
        commandAvailability: {},
        tracksResultSource: true,
        recordRejectedDraft: vi.fn(),
      };
      mockCreateTuiConversation.mockReturnValue(conversation);
      mockSelectAction.mockResolvedValue('continue');
      const run = startRun();
      await waitForMount(tree, 1);

      tree.conversationProps().onExit(
        { kind: 'choose_action', task: 'proposed order', origin: 'go' },
        { history: ['ship it'], queue: [] },
      );
      await waitForMount(tree, 2);

      // The next revision has to start from the draft that was turned down.
      expect(conversation.recordRejectedDraft).toHaveBeenCalledWith('proposed order');

      tree.conversationProps().onExit({ kind: 'result', result: { action: 'cancel', task: '' } }, { history: [], queue: [] });
      await run;
    });

    it('should keep a /retry order out of the conversation when it is not confirmed', async () => {
      const tree = scriptRender();
      const conversation = {
        resumeSession: vi.fn(),
        commandAvailability: {},
        tracksResultSource: true,
        recordRejectedDraft: vi.fn(),
      };
      mockCreateTuiConversation.mockReturnValue(conversation);
      mockSelectAction.mockResolvedValue('continue');
      const run = startRun();
      await waitForMount(tree, 1);

      // `/retry` offers the order the task already has; declining it says nothing
      // about the conversation, and recording it would poison the next summary.
      tree.conversationProps().onExit(
        { kind: 'choose_action', task: 'previous order', origin: 'retry' },
        { history: [], queue: [] },
      );
      await waitForMount(tree, 2);

      expect(conversation.recordRejectedDraft).not.toHaveBeenCalled();

      tree.conversationProps().onExit({ kind: 'result', result: { action: 'cancel', task: '' } }, { history: [], queue: [] });
      await run;
    });

    it('should record nothing when the selector is left without choosing', async () => {
      const tree = scriptRender();
      const conversation = {
        resumeSession: vi.fn(),
        commandAvailability: {},
        tracksResultSource: true,
        recordRejectedDraft: vi.fn(),
      };
      mockCreateTuiConversation.mockReturnValue(conversation);
      // The selector's own Cancel row resolves to null, which is not a rejected
      // draft — the readline loop records nothing for it either.
      mockSelectAction.mockResolvedValue(null);
      const run = startRun();
      await waitForMount(tree, 1);

      tree.conversationProps().onExit(
        { kind: 'choose_action', task: 'proposed order', origin: 'go' },
        { history: [], queue: [] },
      );
      await waitForMount(tree, 2);

      expect(conversation.recordRejectedDraft).not.toHaveBeenCalled();

      tree.conversationProps().onExit({ kind: 'result', result: { action: 'cancel', task: '' } }, { history: [], queue: [] });
      await run;
    });

    it('should carry the command path of a confirmed task only where the mode records it', async () => {
      const tree = scriptRender();
      mockCreateTuiConversation.mockReturnValue({
        resumeSession: vi.fn(),
        commandAvailability: {},
        tracksResultSource: true,
        recordRejectedDraft: vi.fn(),
      });
      mockSelectAction.mockResolvedValue('execute');
      const run = startRun();
      await waitForMount(tree, 1);

      tree.conversationProps().onExit(
        { kind: 'choose_action', task: 'revised order', origin: 'go' },
        { history: [], queue: [] },
      );

      // The caller writes the revised order.md only for a task that came from /go.
      await expect(run).resolves.toEqual({
        kind: 'selected',
        workflowId: 'default',
        result: { action: 'execute', task: 'revised order', source: 'go' },
      });
    });

    it('should leave the command path off for a mode that does not record it', async () => {
      const tree = scriptRender();
      mockSelectAction.mockResolvedValue('execute');
      const run = startRun();
      await waitForMount(tree, 1);

      tree.conversationProps().onExit(
        { kind: 'choose_action', task: 'ship it', origin: 'go' },
        { history: [], queue: [] },
      );

      await expect(run).resolves.toEqual({
        kind: 'selected',
        workflowId: 'default',
        result: { action: 'execute', task: 'ship it' },
      });
    });

    it.each([undefined, 'Cancelled'])('should remount after session selection and propagate the resume notice=%s', async (notice) => {
      const tree = scriptRender();
      const conversation = { resumeSession: vi.fn(async () => notice), commandAvailability: {} };
      mockCreateTuiConversation.mockReturnValue(conversation);
      mockSelectRecentSession.mockResolvedValue('session-abc');
      const run = startRun();
      await waitForMount(tree, 1);

      tree.conversationProps().onExit({ kind: 'resume_session' }, { history: ['/resume'], queue: [] });
      await waitForMount(tree, 2);

      expect(mockSelectRecentSession).toHaveBeenCalledWith('/repo', 'en', 'mock', expect.anything());
      expect(conversation.resumeSession).toHaveBeenCalledWith('session-abc');
      expect(tree.mounts.count).toBe(2);
      expect(tree.conversationProps().initialHistory).toEqual(['/resume']);
      expect(tree.conversationProps().initialEntries).toEqual(
        notice === undefined ? [] : [{ role: 'system', content: notice }],
      );
      if (notice !== undefined) {
        expect(mockInfo).not.toHaveBeenCalledWith(getLabel('interactive.resumeSessionLoaded', 'en'));
      }

      tree.conversationProps().onExit({ kind: 'result', result: { action: 'cancel', task: '' } }, { history: [], queue: [] });
      await run;
    });

    it('should keep the session untouched when the picker chooses none', async () => {
      const tree = scriptRender();
      const conversation = { resumeSession: vi.fn(), commandAvailability: {} };
      mockCreateTuiConversation.mockReturnValue(conversation);
      mockSelectRecentSession.mockResolvedValue(null);
      const run = startRun();
      await waitForMount(tree, 1);

      tree.conversationProps().onExit({ kind: 'resume_session' }, { history: [], queue: [] });
      await waitForMount(tree, 2);

      expect(conversation.resumeSession).not.toHaveBeenCalled();
      expect(tree.mounts.count).toBe(2);

      tree.conversationProps().onExit({ kind: 'result', result: { action: 'cancel', task: '' } }, { history: [], queue: [] });
      await run;
    });
  });

  describe('temp file safety net', () => {
    it('should watch the process exit while the run owns the pasted images', async () => {
      const tree = scriptRender();
      const run = startRun();
      await waitForMount(tree, 1);

      // A selector can end the process on Ctrl+C, so the net is armed for the
      // whole run — including the stretches where Ink is unmounted.
      expect(mockWatchProcessExit).toHaveBeenCalledTimes(1);
      expect(mockReleaseProcessExit).not.toHaveBeenCalled();

      tree.conversationProps().onExit({ kind: 'result', result: { action: 'execute', task: 'go' } }, { history: [], queue: [] });
      await run;

      // The caller owns the files now and cleans them up after the task ran.
      expect(mockReleaseProcessExit).toHaveBeenCalledTimes(1);
    });

    it('should keep the net armed until the caller cleans the attachments up', async () => {
      // A real store with a real file, because the point is what survives on disk.
      const { createImageAttachmentStore } = await import('../features/interactive/imageAttachments.js');
      const tmpRoot = mkdtempSync(join(tmpdir(), 'takt-tui-net-'));
      const store = createImageAttachmentStore({ tmpRoot, sessionId: 'session-1' });
      storeOverride.current = () => store;
      const attachment = await store.saveImage(
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        'image/png',
      );
      const sessionDir = dirname(dirname(attachment.tempPath));
      const listenersBefore = process.listeners('exit');

      try {
        const tree = scriptRender();
        const run = startRun();
        await waitForMount(tree, 1);
        await tree.conversationProps().conversation.submit({
          text: 'run with [Image #1]',
          images: ['[Image #1]'],
          abortSignal: new AbortController().signal,
          onAssistantChunk: vi.fn(),
        });
        tree.conversationProps().onExit(
          { kind: 'result', result: { action: 'execute', task: 'go' } },
          { history: [], queue: [] },
        );
        const finished = await run;

        // The caller runs a label selector and the workflow next, and either can
        // end the process, so the net must still be armed after runTui returned.
        expect(mockReleaseProcessExit).not.toHaveBeenCalled();
        const added = process.listeners('exit')
          .filter((listener) => !listenersBefore.includes(listener));
        expect(added).toHaveLength(1);
        (added[0] as () => void)();
        expect(existsSync(sessionDir)).toBe(false);

        // The caller's own attachment cleanup is what finally takes it down.
        if (finished.kind !== 'selected') {
          throw new Error('expected the run to hand a result back');
        }
        // The pasted image travels with the result: the caller passes it to the
        // task it starts, so losing it here would silently drop the attachment.
        expect(finished.result.attachments).toEqual([attachment]);

        finished.result.cleanupAttachments?.();
        finished.result.cleanupAttachments?.();
        expect(mockReleaseProcessExit).toHaveBeenCalledTimes(1);
        expect(process.listeners('exit').filter((listener) => !listenersBefore.includes(listener)))
          .toEqual([]);
      } finally {
        // A failed assertion must not leave the temp directory behind.
        rmSync(tmpRoot, { recursive: true, force: true });
      }
    });

    it('should release the net when the selection is cancelled before Ink', async () => {
      scriptRender();
      mockDetermineWorkflow.mockResolvedValue(null);

      await expect(startRun()).resolves.toEqual({ kind: 'cancelled' });

      expect(mockWatchProcessExit).toHaveBeenCalledTimes(1);
      expect(mockReleaseProcessExit).toHaveBeenCalledTimes(1);
    });
  });

  describe('task attachment filtering', () => {
    const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const input = (text: string, images?: readonly string[]) => ({
      text,
      ...(images === undefined ? {} : { images }),
      abortSignal: new AbortController().signal,
      onAssistantChunk: vi.fn(),
    });

    async function createRealStore(
      tmpRoot: string,
      initialAttachments?: readonly InteractiveImageAttachment[],
    ): Promise<ImageAttachmentStore> {
      const { createImageAttachmentStore } = await import('../features/interactive/imageAttachments.js');
      const store = createImageAttachmentStore({
        tmpRoot,
        sessionId: 'session-1',
        ...(initialAttachments === undefined ? {} : { initialAttachments }),
      });
      storeOverride.current = () => store;
      return store;
    }

    it('should not hand an unsent image to a dispatched task or the final result', async () => {
      const tmpRoot = mkdtempSync(join(tmpdir(), 'takt-tui-filter-unsent-'));
      const store = await createRealStore(tmpRoot);
      const attachment = await store.saveImage(PNG, 'image/png');
      const tree = scriptRender();
      const dispatch = vi.fn().mockResolvedValue({ kind: 'dispatched', notice: 'Execution finished.' });
      const run = startRun({ dispatch });
      let finished: Awaited<typeof run> | undefined;
      let exitRequested = false;
      try {
        await waitForMount(tree, 1);
        // The image was pasted and then cleared with Ctrl+C: it stays in the
        // store, but the sent text never mentions it.
        await tree.conversationProps().conversation.submit(input('write the task without images'));
        // A save that finishes after the clear must not be handed over either.
        await store.saveImage(PNG, 'image/png');
        tree.conversationProps().onExit(
          // A placeholder from somewhere else (an old order) must not select it.
          { kind: 'choose_action', task: 'summary that mentions [Image #1]', origin: 'go' },
          { history: ['write the task without images'], queue: [] },
        );
        await waitForMount(tree, 2);

        expect(dispatch).toHaveBeenCalledOnce();
        const dispatched = dispatch.mock.calls[0]?.[1] as { action: string; attachments?: unknown };
        expect(dispatched.action).toBe('execute');
        expect(dispatched.attachments).toBeUndefined();

        tree.conversationProps().onExit(
          { kind: 'result', result: { action: 'cancel', task: '' } },
          { history: [], queue: [] },
        );
        exitRequested = true;
        finished = await run;
        if (finished?.kind !== 'selected') {
          throw new Error('expected the run to hand a result back');
        }
        expect(finished.result.attachments).toBeUndefined();
        expect(attachment.placeholder).toBe('[Image #1]');
      } finally {
        if (!exitRequested) {
          tree.conversationProps().onExit(
            { kind: 'result', result: { action: 'cancel', task: '' } },
            { history: [], queue: [] },
          );
        }
        finished ??= await run.catch(() => undefined);
        if (finished?.kind === 'selected') {
          finished.result.cleanupAttachments?.();
        }
        rmSync(tmpRoot, { recursive: true, force: true });
      }
    });

    it('should hand only the sent image when the store also holds an unsent one', async () => {
      const tmpRoot = mkdtempSync(join(tmpdir(), 'takt-tui-filter-mixed-'));
      const store = await createRealStore(tmpRoot);
      const sent = await store.saveImage(PNG, 'image/png');
      const unsent = await store.saveImage(PNG, 'image/png');
      const tree = scriptRender();
      const dispatch = vi.fn().mockResolvedValue({ kind: 'dispatched', notice: 'Execution finished.' });
      const run = startRun({ dispatch });
      let finished: Awaited<typeof run> | undefined;
      let exitRequested = false;
      try {
        await waitForMount(tree, 1);
        await tree.conversationProps().conversation.submit(input('use [Image #1] for this task', ['[Image #1]']));
        tree.conversationProps().onExit(
          { kind: 'choose_action', task: 'summary without a placeholder', origin: 'go' },
          { history: ['use [Image #1] for this task'], queue: [] },
        );
        await waitForMount(tree, 2);

        expect(dispatch).toHaveBeenCalledOnce();
        const dispatched = dispatch.mock.calls[0]?.[1] as { task: string; attachments?: readonly unknown[] };
        expect(dispatched.task).toBe('summary without a placeholder');
        expect(dispatched.attachments).toEqual([sent]);

        tree.conversationProps().onExit(
          { kind: 'result', result: { action: 'cancel', task: '' } },
          { history: [], queue: [] },
        );
        exitRequested = true;
        finished = await run;
        if (finished?.kind !== 'selected') {
          throw new Error('expected the run to hand a result back');
        }
        expect(finished.result.attachments).toEqual([sent]);
        expect(unsent.placeholder).toBe('[Image #2]');
      } finally {
        if (!exitRequested) {
          tree.conversationProps().onExit(
            { kind: 'result', result: { action: 'cancel', task: '' } },
            { history: [], queue: [] },
          );
        }
        finished ??= await run.catch(() => undefined);
        if (finished?.kind === 'selected') {
          finished.result.cleanupAttachments?.();
        }
        rmSync(tmpRoot, { recursive: true, force: true });
      }
    });

    it('should hand an image that appears only after /go', async () => {
      const tmpRoot = mkdtempSync(join(tmpdir(), 'takt-tui-filter-go-'));
      const store = await createRealStore(tmpRoot);
      const sent = await store.saveImage(PNG, 'image/png');
      const unsent = await store.saveImage(PNG, 'image/png');
      const tree = scriptRender();
      const dispatch = vi.fn().mockResolvedValue({ kind: 'dispatched', notice: 'Execution finished.' });
      const run = startRun({ dispatch });
      let finished: Awaited<typeof run> | undefined;
      let exitRequested = false;
      try {
        await waitForMount(tree, 1);
        await tree.conversationProps().conversation.submit(input('/go [Image #1] implement it', ['[Image #1]']));
        tree.conversationProps().onExit(
          { kind: 'choose_action', task: 'generated instruction', origin: 'go' },
          { history: ['/go [Image #1] implement it'], queue: [] },
        );
        await waitForMount(tree, 2);

        expect(dispatch).toHaveBeenCalledOnce();
        const dispatched = dispatch.mock.calls[0]?.[1] as { attachments?: readonly unknown[] };
        expect(dispatched.attachments).toEqual([sent]);

        tree.conversationProps().onExit(
          { kind: 'result', result: { action: 'cancel', task: '' } },
          { history: [], queue: [] },
        );
        exitRequested = true;
        finished = await run;
        if (finished?.kind !== 'selected') {
          throw new Error('expected the run to hand a result back');
        }
        expect(finished.result.attachments).toEqual([sent]);
        expect(unsent.placeholder).toBe('[Image #2]');
      } finally {
        if (!exitRequested) {
          tree.conversationProps().onExit(
            { kind: 'result', result: { action: 'cancel', task: '' } },
            { history: [], queue: [] },
          );
        }
        finished ??= await run.catch(() => undefined);
        if (finished?.kind === 'selected') {
          finished.result.cleanupAttachments?.();
        }
        rmSync(tmpRoot, { recursive: true, force: true });
      }
    });

    it('should keep images sent before a settings rebuild after the conversation is recreated', async () => {
      const tmpRoot = mkdtempSync(join(tmpdir(), 'takt-tui-filter-rebuild-'));
      const store = await createRealStore(tmpRoot);
      const sentBefore = await store.saveImage(PNG, 'image/png');
      const sentAfter = await store.saveImage(PNG, 'image/png');
      const unsent = await store.saveImage(PNG, 'image/png');
      const first = createConversationDouble();
      const rebuilt = createConversationDouble();
      mockCreateTuiConversation
        .mockReturnValueOnce(first)
        .mockReturnValueOnce(rebuilt);
      const tree = scriptRender();
      const run = startRun();
      let finished: Awaited<typeof run> | undefined;
      let exitRequested = false;
      try {
        await waitForMount(tree, 1);
        await tree.conversationProps().conversation.submit(input('keep [Image #1]', ['[Image #1]']));
        tree.conversationProps().onExit(
          { kind: 'handoff', id: 'model', text: 'temporary-model' },
          { history: ['keep [Image #1]', '/model temporary-model'], queue: [] },
        );
        await waitForMount(tree, 2);
        await tree.conversationProps().conversation.createInstruction(input('add [Image #2]', ['[Image #2]']));
        expect(mockCreateTuiConversation).toHaveBeenCalledTimes(2);
        const conversationOptions = mockCreateTuiConversation.mock.calls.map(
          ([options]) => options as {
            sentImageAttachments?: { list(): readonly InteractiveImageAttachment[] };
          },
        );
        for (const options of conversationOptions) {
          expect(options.sentImageAttachments).toBeDefined();
          expect(options.sentImageAttachments?.list()).toEqual([sentBefore, sentAfter]);
        }

        tree.conversationProps().onExit(
          { kind: 'result', result: { action: 'execute', task: 'after rebuild' } },
          { history: [], queue: [] },
        );
        exitRequested = true;
        finished = await run;
        if (finished?.kind !== 'selected') {
          throw new Error('expected the run to hand a result back');
        }
        expect(finished.result.attachments).toEqual([sentBefore, sentAfter]);
        expect(unsent.placeholder).toBe('[Image #3]');
      } finally {
        if (!exitRequested) {
          tree.conversationProps().onExit(
            { kind: 'result', result: { action: 'cancel', task: '' } },
            { history: [], queue: [] },
          );
        }
        finished ??= await run.catch(() => undefined);
        if (finished?.kind === 'selected') {
          finished.result.cleanupAttachments?.();
        }
        rmSync(tmpRoot, { recursive: true, force: true });
      }
    });

    it('should keep a sent image for the next task dispatched in the same conversation', async () => {
      const tmpRoot = mkdtempSync(join(tmpdir(), 'takt-tui-filter-next-task-'));
      const store = await createRealStore(tmpRoot);
      const sent = await store.saveImage(PNG, 'image/png');
      const unsent = await store.saveImage(PNG, 'image/png');
      const tree = scriptRender();
      mockSelectAction.mockResolvedValueOnce('save_task');
      const dispatch = vi.fn()
        .mockResolvedValueOnce({ kind: 'dispatched', notice: 'Task saved.' })
        .mockResolvedValueOnce({ kind: 'dispatched', notice: 'Execution finished.' });
      const run = startRun({ dispatch });
      let finished: Awaited<typeof run> | undefined;
      let exitRequested = false;
      try {
        await waitForMount(tree, 1);
        await tree.conversationProps().conversation.submit(input('use [Image #1]', ['[Image #1]']));
        tree.conversationProps().onExit(
          { kind: 'choose_action', task: 'first task', origin: 'go' },
          { history: ['use [Image #1]'], queue: [] },
        );
        await waitForMount(tree, 2);
        tree.conversationProps().onExit(
          { kind: 'choose_action', task: 'second task', origin: 'go' },
          { history: ['use [Image #1]', '/go second'], queue: [] },
        );
        await waitForMount(tree, 3);

        expect(dispatch).toHaveBeenCalledTimes(2);
        expect(dispatch.mock.calls[0]?.[1]).toMatchObject({
          action: 'save_task', task: 'first task', attachments: [sent],
        });
        expect(dispatch.mock.calls[1]?.[1]).toMatchObject({
          action: 'execute', task: 'second task', attachments: [sent],
        });

        tree.conversationProps().onExit(
          { kind: 'result', result: { action: 'cancel', task: '' } },
          { history: [], queue: [] },
        );
        exitRequested = true;
        finished = await run;
        expect(unsent.placeholder).toBe('[Image #2]');
      } finally {
        if (!exitRequested) {
          tree.conversationProps().onExit(
            { kind: 'result', result: { action: 'cancel', task: '' } },
            { history: [], queue: [] },
          );
        }
        finished ??= await run.catch(() => undefined);
        if (finished?.kind === 'selected') {
          finished.result.cleanupAttachments?.();
        }
        rmSync(tmpRoot, { recursive: true, force: true });
      }
    });

    it('should clean the store up when no image was sent but the store still holds files', async () => {
      const tmpRoot = mkdtempSync(join(tmpdir(), 'takt-tui-filter-cleanup-'));
      const store = await createRealStore(tmpRoot);
      const attachment = await store.saveImage(PNG, 'image/png');
      const sessionDir = dirname(dirname(attachment.tempPath));
      const tree = scriptRender();
      const run = startRun();
      let finished: Awaited<typeof run> | undefined;
      let exitRequested = false;
      try {
        await waitForMount(tree, 1);
        expect(existsSync(sessionDir)).toBe(true);
        tree.conversationProps().onExit(
          { kind: 'result', result: { action: 'execute', task: 'go' } },
          { history: [], queue: [] },
        );
        exitRequested = true;
        finished = await run;
        if (finished?.kind !== 'selected') {
          throw new Error('expected the run to hand a result back');
        }
        expect(finished.result.attachments).toBeUndefined();
        expect(finished.result.cleanupAttachments).toBeDefined();
        expect(mockReleaseProcessExit).not.toHaveBeenCalled();

        finished.result.cleanupAttachments?.();
        expect(existsSync(sessionDir)).toBe(false);
        expect(mockReleaseProcessExit).toHaveBeenCalledTimes(1);
      } finally {
        if (!exitRequested) {
          tree.conversationProps().onExit(
            { kind: 'result', result: { action: 'cancel', task: '' } },
            { history: [], queue: [] },
          );
        }
        finished ??= await run.catch(() => undefined);
        if (finished?.kind === 'selected') {
          finished.result.cleanupAttachments?.();
        }
        rmSync(tmpRoot, { recursive: true, force: true });
      }
    });

    it('should not attach an image saved after its placeholder was sent, but attach it after it is sent again', async () => {
      const tmpRoot = mkdtempSync(join(tmpdir(), 'takt-tui-filter-late-save-'));
      const store = await createRealStore(tmpRoot);
      const tree = scriptRender();
      mockSelectAction.mockResolvedValueOnce('save_task');
      const dispatch = vi.fn().mockResolvedValue({ kind: 'dispatched', notice: 'Execution finished.' });
      const run = startRun({ dispatch });
      let finished: Awaited<typeof run> | undefined;
      let exitRequested = false;
      try {
        await waitForMount(tree, 1);
        await tree.conversationProps().conversation.submit(input('look at [Image #1] before any image is saved', []));
        const savedAfter = await store.saveImage(PNG, 'image/png');
        expect(savedAfter.placeholder).toBe('[Image #1]');

        tree.conversationProps().onExit(
          { kind: 'choose_action', task: 'first task', origin: 'go' },
          { history: ['look at [Image #1] before any image is saved'], queue: [] },
        );
        await waitForMount(tree, 2);
        expect(dispatch).toHaveBeenCalledTimes(1);
        const firstDispatched = dispatch.mock.calls[0]?.[1] as { attachments?: readonly unknown[] };
        expect(firstDispatched.attachments).toBeUndefined();

        await tree.conversationProps().conversation.submit(input('now use [Image #1]', ['[Image #1]']));
        tree.conversationProps().onExit(
          { kind: 'choose_action', task: 'second task', origin: 'go' },
          { history: ['look at [Image #1] before any image is saved', 'now use [Image #1]'], queue: [] },
        );
        await waitForMount(tree, 3);
        expect(dispatch).toHaveBeenCalledTimes(2);
        const secondDispatched = dispatch.mock.calls[1]?.[1] as { attachments?: readonly unknown[] };
        expect(secondDispatched.attachments).toEqual([savedAfter]);

        tree.conversationProps().onExit(
          { kind: 'result', result: { action: 'cancel', task: '' } },
          { history: [], queue: [] },
        );
        exitRequested = true;
        finished = await run;
        if (finished?.kind !== 'selected') {
          throw new Error('expected the run to hand a result back');
        }
        expect(finished.result.attachments).toEqual([savedAfter]);
      } finally {
        if (!exitRequested) {
          tree.conversationProps().onExit(
            { kind: 'result', result: { action: 'cancel', task: '' } },
            { history: [], queue: [] },
          );
        }
        finished ??= await run.catch(() => undefined);
        if (finished?.kind === 'selected') {
          finished.result.cleanupAttachments?.();
        }
        rmSync(tmpRoot, { recursive: true, force: true });
      }
    });

    it.each(['submit', 'createInstruction'] as const)(
      'should not record an image sent through %s while the conversation rebuild fails',
      async (route) => {
        const tmpRoot = mkdtempSync(join(tmpdir(), 'takt-tui-filter-rebuild-fail-'));
        const store = await createRealStore(tmpRoot);
        const rejected = await store.saveImage(PNG, 'image/png');
        const resent = await store.saveImage(PNG, 'image/png');
        const conversation = createConversationDouble();
        mockCreateTuiConversation.mockReturnValue(conversation);
        mockGetWorkflowDescription
          .mockImplementationOnce(() => ({
            name: 'default',
            description: 'default workflow',
            workflowStructure: '1. plan',
            stepPreviews: [],
          }))
          .mockImplementationOnce(() => {
            throw new Error('rebuild failed');
          });
        const dispatch = vi.fn().mockResolvedValue({ kind: 'dispatched', notice: 'Execution finished.' });
        const tree = scriptRender();
        const run = startRun({ dispatch });
        let finished: Awaited<typeof run> | undefined;
        let exitRequested = false;
        try {
          await waitForMount(tree, 1);
          tree.conversationProps().onExit(
            { kind: 'handoff', id: 'model', text: 'broken-model' },
            { history: ['/model broken-model'], queue: [] },
          );
          await waitForMount(tree, 2);

          const conversationFacade = tree.conversationProps().conversation;
          const sendThroughRoute = (text: string, images: readonly string[]) => route === 'submit'
            ? conversationFacade.submit(input(text, images))
            : conversationFacade.createInstruction(input(text, images));
          const rejectedResult = await sendThroughRoute(`rejected ${rejected.placeholder}`, [rejected.placeholder]);
          expect(rejectedResult).toEqual({
            kind: 'error',
            message: 'Failed to switch conversation settings: rebuild failed',
          });
          const resentResult = await sendThroughRoute(`resent ${resent.placeholder}`, [resent.placeholder]);
          expect(resentResult).toMatchObject(
            route === 'submit'
              ? { kind: 'assistant_response' }
              : { kind: 'task_instruction' },
          );

          tree.conversationProps().onExit(
            { kind: 'choose_action', task: 'summary', origin: 'go' },
            { history: [], queue: [] },
          );
          await waitForMount(tree, 3);
          expect(dispatch).toHaveBeenCalledOnce();
          const dispatched = dispatch.mock.calls[0]?.[1] as { attachments?: readonly unknown[] };
          expect(dispatched.attachments).toEqual([resent]);

          tree.conversationProps().onExit(
            { kind: 'result', result: { action: 'cancel', task: '' } },
            { history: [], queue: [] },
          );
          exitRequested = true;
          finished = await run;
          if (finished?.kind !== 'selected') {
            throw new Error('expected the run to hand a result back');
          }
          expect(finished.result.attachments).toEqual([resent]);
        } finally {
          if (!exitRequested) {
            tree.conversationProps().onExit(
              { kind: 'result', result: { action: 'cancel', task: '' } },
              { history: [], queue: [] },
            );
          }
          finished ??= await run.catch(() => undefined);
          if (finished?.kind === 'selected') {
            finished.result.cleanupAttachments?.();
          }
          rmSync(tmpRoot, { recursive: true, force: true });
        }
      },
    );

    it('should keep an image recorded when its turn fails at the provider', async () => {
      const tmpRoot = mkdtempSync(join(tmpdir(), 'takt-tui-filter-provider-fail-'));
      const store = await createRealStore(tmpRoot);
      const sent = await store.saveImage(PNG, 'image/png');
      const conversation = createConversationDouble({
        submit: vi.fn().mockResolvedValue({
          kind: 'error',
          message: 'provider unavailable',
        }),
      });
      mockCreateTuiConversation.mockReturnValue(conversation);
      const dispatch = vi.fn().mockResolvedValue({ kind: 'dispatched', notice: 'Execution finished.' });
      const tree = scriptRender();
      const run = startRun({ dispatch });
      let finished: Awaited<typeof run> | undefined;
      let exitRequested = false;
      try {
        await waitForMount(tree, 1);
        await expect(tree.conversationProps().conversation.submit(input('use [Image #1]', ['[Image #1]'])))
          .resolves.toEqual({ kind: 'error', message: 'provider unavailable' });

        tree.conversationProps().onExit(
          { kind: 'choose_action', task: 'summary', origin: 'go' },
          { history: [], queue: [] },
        );
        await waitForMount(tree, 2);
        expect(dispatch).toHaveBeenCalledOnce();
        const dispatched = dispatch.mock.calls[0]?.[1] as { attachments?: readonly unknown[] };
        expect(dispatched.attachments).toEqual([sent]);

        tree.conversationProps().onExit(
          { kind: 'result', result: { action: 'cancel', task: '' } },
          { history: [], queue: [] },
        );
        exitRequested = true;
        finished = await run;
        if (finished?.kind !== 'selected') {
          throw new Error('expected the run to hand a result back');
        }
        expect(finished.result.attachments).toEqual([sent]);
      } finally {
        if (!exitRequested) {
          tree.conversationProps().onExit(
            { kind: 'result', result: { action: 'cancel', task: '' } },
            { history: [], queue: [] },
          );
        }
        finished ??= await run.catch(() => undefined);
        if (finished?.kind === 'selected') {
          finished.result.cleanupAttachments?.();
        }
        rmSync(tmpRoot, { recursive: true, force: true });
      }
    });

    it('should hand images named only by their temp path in raw or slash-separated form', async () => {
      const tmpRoot = mkdtempSync(join(tmpdir(), 'takt-tui-filter-paths-'));
      const attachments: InteractiveImageAttachment[] = [
        { placeholder: '[Image #1]', tempPath: 'C:\\tmp\\image-1.png', fileName: 'image-1.png' },
        { placeholder: '[Image #2]', tempPath: 'C:\\tmp\\image-2.png', fileName: 'image-2.png' },
        { placeholder: '[Image #3]', tempPath: '/tmp/image-3.png', fileName: 'image-3.png' },
        { placeholder: '[Image #4]', tempPath: '/tmp/image-4.png', fileName: 'image-4.png' },
      ];
      const store = await createRealStore(tmpRoot, attachments);
      const tree = scriptRender();
      const dispatch = vi.fn().mockResolvedValue({ kind: 'dispatched', notice: 'Execution finished.' });
      const run = startRun({ dispatch });
      let finished: Awaited<typeof run> | undefined;
      let exitRequested = false;
      try {
        await waitForMount(tree, 1);
        const text = 'C:\\tmp\\image-1.png and C:/tmp/image-2.png and /tmp/image-3.png';
        await tree.conversationProps().conversation.submit(input(text, selectNamedImages(store, text)));
        tree.conversationProps().onExit(
          { kind: 'choose_action', task: 'summary', origin: 'go' },
          { history: [], queue: [] },
        );
        await waitForMount(tree, 2);
        expect(dispatch).toHaveBeenCalledOnce();
        const dispatched = dispatch.mock.calls[0]?.[1] as { attachments?: readonly unknown[] };
        expect(dispatched.attachments).toEqual([attachments[0], attachments[1], attachments[2]]);

        tree.conversationProps().onExit(
          { kind: 'result', result: { action: 'cancel', task: '' } },
          { history: [], queue: [] },
        );
        exitRequested = true;
        finished = await run;
        if (finished?.kind !== 'selected') {
          throw new Error('expected the run to hand a result back');
        }
        expect(finished.result.attachments).toEqual([attachments[0], attachments[1], attachments[2]]);
      } finally {
        if (!exitRequested) {
          tree.conversationProps().onExit(
            { kind: 'result', result: { action: 'cancel', task: '' } },
            { history: [], queue: [] },
          );
        }
        finished ??= await run.catch(() => undefined);
        if (finished?.kind === 'selected') {
          finished.result.cleanupAttachments?.();
        }
        rmSync(tmpRoot, { recursive: true, force: true });
      }
    });

    it('should not hand an image for a longer temp path that only shares its prefix', async () => {
      const tmpRoot = mkdtempSync(join(tmpdir(), 'takt-tui-filter-path-prefix-'));
      const attachments: InteractiveImageAttachment[] = [
        { placeholder: '[Image #1]', tempPath: 'C:\\tmp\\image-1.png', fileName: 'image-1.png' },
      ];
      const store = await createRealStore(tmpRoot, attachments);
      const tree = scriptRender();
      const dispatch = vi.fn().mockResolvedValue({ kind: 'dispatched', notice: 'Execution finished.' });
      const run = startRun({ dispatch });
      let finished: Awaited<typeof run> | undefined;
      let exitRequested = false;
      try {
        await waitForMount(tree, 1);
        const text = 'show C:/tmp/image-10.png';
        await tree.conversationProps().conversation.submit(input(text, selectNamedImages(store, text)));
        tree.conversationProps().onExit(
          { kind: 'choose_action', task: 'summary', origin: 'go' },
          { history: [], queue: [] },
        );
        await waitForMount(tree, 2);
        expect(dispatch).toHaveBeenCalledOnce();
        const dispatched = dispatch.mock.calls[0]?.[1] as { attachments?: readonly unknown[] };
        expect(dispatched.attachments).toBeUndefined();

        tree.conversationProps().onExit(
          { kind: 'result', result: { action: 'cancel', task: '' } },
          { history: [], queue: [] },
        );
        exitRequested = true;
        finished = await run;
        if (finished?.kind !== 'selected') {
          throw new Error('expected the run to hand a result back');
        }
        expect(finished.result.attachments).toBeUndefined();
      } finally {
        if (!exitRequested) {
          tree.conversationProps().onExit(
            { kind: 'result', result: { action: 'cancel', task: '' } },
            { history: [], queue: [] },
          );
        }
        finished ??= await run.catch(() => undefined);
        if (finished?.kind === 'selected') {
          finished.result.cleanupAttachments?.();
        }
        rmSync(tmpRoot, { recursive: true, force: true });
      }
    });
  });

  describe('startup transcript', () => {
    it('should show the conversation intro without consuming an unrelated saved result', async () => {
      const projectDir = mkdtempSync(join(tmpdir(), 'takt-tui-stale-state-'));
      const noticePath = join(projectDir, '.takt', 'session-state.json');
      const serialized = JSON.stringify({
        version: 1, publicationId: 'unrelated-run', status: 'pending',
        state: { status: 'error', workflowName: 'unrelated-workflow',
          errorMessage: 'unrelated provider unavailable', timestamp: '2026-10-09T00:00:00.000Z' },
      });
      mkdirSync(dirname(noticePath), { recursive: true });
      writeFileSync(noticePath, serialized);
      const tree = scriptRender();
      const run = startRun({ cwd: projectDir });
      await waitForMount(tree, 1);

      try {
        expect(tree.conversationProps().initialEntries).toEqual([
          { role: 'system', content: getLabel('interactive.ui.intro', 'en') },
        ]);
        expect(readFileSync(noticePath, 'utf8')).toBe(serialized);
      } finally {
        tree.conversationProps().onExit(
          { kind: 'result', result: { action: 'cancel', task: '' } }, { history: [], queue: [] },
        );
        await run;
        rmSync(projectDir, { recursive: true, force: true });
      }
    });
  });

  describe('resident session', () => {
    it('should dispatch with no interactive overrides after provider, model, and effort handoffs', async () => {
      const first = createConversationDouble();
      const rebuilt = createConversationDouble();
      mockCreateTuiConversation
        .mockReturnValueOnce(first)
        .mockReturnValueOnce(rebuilt);
      mockSelectInteractiveProvider.mockResolvedValue('claude');
      const dispatch = vi.fn().mockResolvedValue({ kind: 'dispatched', notice: 'Execution finished.' });
      const startupOverrides = { provider: 'codex', model: 'workflow-model' } as const;
      const tree = scriptRender();
      const run = startRun({ agentOverrides: startupOverrides, dispatch });
      await waitForMount(tree, 1);

      tree.conversationProps().onExit(
        { kind: 'handoff', id: 'provider' },
        { history: ['/provider'], queue: [] },
      );
      await waitForMount(tree, 2);
      tree.conversationProps().onExit(
        { kind: 'handoff', id: 'model', text: 'conversation-model' },
        { history: ['/model conversation-model'], queue: [] },
      );
      await waitForMount(tree, 3);
      tree.conversationProps().onExit(
        { kind: 'handoff', id: 'effort', text: 'conversation-effort' },
        { history: ['/effort conversation-effort'], queue: [] },
      );
      await waitForMount(tree, 4);

      const operationRecordsBeforeDispatch = [
        vi.mocked(first.recordOperationResult).mock.calls.length,
        vi.mocked(rebuilt.recordOperationResult).mock.calls.length,
      ];
      await tree.conversationProps().conversation.createInstruction({
        text: '',
        abortSignal: new AbortController().signal,
        onAssistantChunk: vi.fn(),
      });
      tree.conversationProps().onExit(
        { kind: 'result', result: { action: 'execute', task: 'generated instruction' } },
        { history: ['/go'], queue: [] },
      );
      await waitForMount(tree, 5);

      expect(mockCreateTuiConversation.mock.calls[1]?.[0]?.plan.ctx).toEqual(expect.objectContaining({
        providerType: 'claude',
        model: 'conversation-model',
        effort: 'conversation-effort',
      }));
      expect(dispatch).toHaveBeenCalledExactlyOnceWith('default', {
        action: 'execute',
        task: 'generated instruction',
      });
      expect(startupOverrides).toEqual({ provider: 'codex', model: 'workflow-model' });

      tree.conversationProps().onExit(
        { kind: 'result', result: { action: 'cancel', task: '' } },
        { history: [], queue: [] },
      );
      await run;
      expect(operationRecordsBeforeDispatch).toEqual([0, 0]);
    });

    it('should run the decision and come back to the same conversation', async () => {
      const tree = scriptRender();
      const notice = 'Execution finished for ship it.';
      const dispatch = vi.fn().mockResolvedValue({ kind: 'dispatched', notice });
      const conversation = createConversationDouble();
      mockCreateTuiConversation.mockReturnValue(conversation);
      const run = startRun({ dispatch });
      await waitForMount(tree, 1);

      try {
        const first = tree.conversationProps();
        first.onExit({ kind: 'result', result: { action: 'execute', task: 'ship it' } }, { history: ['ship it'], queue: [] });
        await waitForMount(tree, 2);

        expect(dispatch).toHaveBeenCalledExactlyOnceWith(
          'default',
          expect.objectContaining({ action: 'execute', task: 'ship it' }),
        );
        const second = tree.conversationProps();
        expect(second.initialEntries.map((entry) => entry.content)).toContain(notice);
        expect(second.initialHistory).toEqual(['ship it']);
      } finally {
        tree.conversationProps().onExit(
          { kind: 'result', result: { action: 'cancel', task: '' } }, { history: [], queue: [] },
        );
        const finished = await run;
        if (finished.kind === 'selected') finished.result.cleanupAttachments?.();
      }
      await expect(run).resolves.toMatchObject({ result: { action: 'cancel' } });
    });

    it('should put the line the last mount was writing back into the next one', async () => {
      const tree = scriptRender();
      const dispatch = vi.fn().mockResolvedValue({ kind: 'dispatched', notice: 'Execution finished.' });
      mockCreateTuiConversation.mockReturnValue(createConversationDouble());
      const run = startRun({ dispatch });
      await waitForMount(tree, 1);

      const first = tree.conversationProps();
      // Nothing carried into the first mount, and a half-written line out of it.
      expect(first.initialDraft).toBeUndefined();
      first.onExit(
        { kind: 'result', result: { action: 'execute', task: 'ship it' } },
        { history: ['ship it'], queue: [], draft: { text: 'half typed', cursor: 5 } },
      );
      await waitForMount(tree, 2);

      const second = tree.conversationProps();
      expect(second.initialDraft).toEqual({ text: 'half typed', cursor: 5 });

      // An empty prompt carries nothing, and the mount after it starts blank.
      second.onExit({ kind: 'result', result: { action: 'execute', task: 'again' } }, { history: [], queue: [] });
      await waitForMount(tree, 3);
      expect(tree.conversationProps().initialDraft).toBeUndefined();

      tree.conversationProps().onExit(
        { kind: 'result', result: { action: 'cancel', task: '' } },
        { history: [], queue: [] },
      );
      await expect(run).resolves.toMatchObject({ result: { action: 'cancel' } });
    });

    it.each([
      { lang: 'ja', action: 'save_task', label: 'tui.ui.taskSaved' },
      { lang: 'en', action: 'save_task', label: 'tui.ui.taskSaved' },
      { lang: 'ja', action: 'create_issue', label: 'tui.ui.issueCreated' },
      { lang: 'en', action: 'create_issue', label: 'tui.ui.issueCreated' },
      { lang: 'ja', action: 'execute', label: 'tui.ui.runFinished' },
      { lang: 'en', action: 'execute', label: 'tui.ui.runFinished' },
    ] as const)('should keep the $action notice in $lang after another run fails in the same conversation', async ({ lang, action, label }) => {
      const projectDir = mkdtempSync(join(tmpdir(), 'takt-tui-dispatch-'));
      const noticePath = join(projectDir, '.takt', 'session-state.json');
      const tree = scriptRender();
      const conversation = createConversationDouble();
      mockCreateTuiConversation.mockReturnValueOnce(conversation);
      mockSelectAction.mockResolvedValue(action);
      const notice = `${getLabel(label, lang)}: actual-task / #42`;
      const dispatch = vi.fn().mockResolvedValue({ kind: 'dispatched', notice });
      const run = startRun({ cwd: projectDir, lang, dispatch });
      await waitForMount(tree, 1);

      try {
        tree.conversationProps().onExit(
          { kind: 'choose_action', origin: 'go', task: 'first task' }, { history: ['/go'], queue: [] },
        );
        await waitForMount(tree, 2);
        const expectedNotice = [{ role: 'system', content: notice }];
        expect(tree.conversationProps().initialEntries).toEqual(expectedNotice);

        mkdirSync(dirname(noticePath), { recursive: true });
        const serialized = JSON.stringify({
          version: 1, publicationId: 'unrelated-run', status: 'pending',
          state: { status: 'error', workflowName: 'unrelated-workflow',
            errorMessage: 'unrelated provider unavailable', timestamp: '2026-10-09T00:00:00.000Z' },
        });
        writeFileSync(noticePath, serialized);
        expect(tree.conversationProps().initialEntries).toEqual(expectedNotice);
        tree.conversationProps().onExit(
          { kind: 'choose_action', origin: 'go', task: 'second task' }, { history: ['/go', '/go'], queue: [] },
        );
        await waitForMount(tree, 3);
        const next = tree.conversationProps();
        expect(next.initialEntries).toEqual(expectedNotice);
        expect(readFileSync(noticePath, 'utf8')).toBe(serialized);
        expect(dispatch).toHaveBeenNthCalledWith(2, 'default', expect.objectContaining({ action, task: 'second task' }));
        const nextInput = {
          text: 'describe the next task', abortSignal: new AbortController().signal, onAssistantChunk: vi.fn(),
        };
        await next.conversation.submit(nextInput);
        expect(conversation.submit).toHaveBeenCalledExactlyOnceWith(nextInput);
      } finally {
        tree.conversationProps().onExit(
          { kind: 'result', result: { action: 'cancel', task: '' } }, { history: [], queue: [] },
        );
        await run;
        rmSync(projectDir, { recursive: true, force: true });
      }
    });

    it('should end the run on cancel without dispatching anything', async () => {
      const tree = scriptRender();
      const dispatch = vi.fn().mockResolvedValue(undefined);
      const run = startRun({ dispatch });
      await waitForMount(tree, 1);

      tree.conversationProps().onExit({ kind: 'result', result: { action: 'cancel', task: '' } }, { history: [], queue: [] });

      await expect(run).resolves.toMatchObject({
        kind: 'selected',
        result: { action: 'cancel', task: '' },
      });
      expect(dispatch).not.toHaveBeenCalled();
      expect(tree.mounts.count).toBe(1);
    });

    it('should hand the result straight back when no dispatcher was given', async () => {
      const tree = scriptRender();
      const run = startRun();
      await waitForMount(tree, 1);

      tree.conversationProps().onExit({ kind: 'result', result: { action: 'execute', task: 'go' } }, { history: [], queue: [] });

      await expect(run).resolves.toMatchObject({ result: { action: 'execute', task: 'go' } });
      expect(tree.mounts.count).toBe(1);
    });
  });

  describe('mode setup', () => {
    it('should announce a resumed session and a missing one with --continue', async () => {
      const tree = scriptRender();
      mockLoadPersonaSessions.mockReturnValue({ interactive: { mock: 'saved-session' } });
      const resumed = startRun({ continueSession: true });
      await waitForMount(tree, 1);
      expect(tree.conversationProps().initialEntries.map((entry) => entry.content))
        .toContain(getLabel('interactive.ui.resume', 'en'));
      tree.conversationProps().onExit({ kind: 'result', result: { action: 'cancel', task: '' } }, { history: [], queue: [] });
      await resumed;

      mockLoadPersonaSessions.mockReturnValue({});
      const fresh = startRun({ continueSession: true });
      await waitForMount(tree, 2);
      expect(tree.conversationProps().initialEntries.map((entry) => entry.content))
        .toContain(getLabel('interactive.continueNoSession', 'en'));
      tree.conversationProps().onExit({ kind: 'result', result: { action: 'cancel', task: '' } }, { history: [], queue: [] });
      await fresh;
    });

    it('should stay silent about sessions without --continue', async () => {
      const tree = scriptRender();
      const run = startRun();
      await waitForMount(tree, 1);

      const contents = tree.conversationProps().initialEntries.map((entry) => entry.content);
      expect(contents).not.toContain(getLabel('interactive.ui.resume', 'en'));
      expect(contents).not.toContain(getLabel('interactive.continueNoSession', 'en'));

      tree.conversationProps().onExit({ kind: 'result', result: { action: 'cancel', task: '' } }, { history: [], queue: [] });
      await run;
    });

    it('should localize a missing provider raised while preparing the mode', async () => {
      scriptRender();
      mockCreateTuiConversation.mockImplementation(() => {
        throw new ProviderNotConfiguredError();
      });

      await expect(startRun()).rejects.toThrow(
        getLabel('tui.errors.providerNotConfigured', 'en'),
      );
      expect(mockRender).not.toHaveBeenCalled();
    });

    it('should keep an unrelated setup failure unchanged', async () => {
      const failure = new Error('workflow file is broken');
      scriptRender();
      mockCreateTuiConversation.mockImplementation(() => {
        throw failure;
      });

      await expect(startRun()).rejects.toThrow(failure.message);
    });
  });

  describe('teardown', () => {
    /** Ink calls that fail at a chosen stage, so each teardown step can be exercised. */
    function scriptFailingRender(failing: {
      readonly render?: Error;
      readonly waitUntilRenderFlush?: Error;
      readonly unmount?: Error;
      readonly waitUntilExit?: Error;
    }): {
      waitForMount(): Promise<void>;
      exit(): void;
      fail(error: Error): void;
      readonly unmount: ReturnType<typeof vi.fn>;
    } {
      let rendered: ConversationViewProps | undefined;
      let resolveExit!: () => void;
      // Stays pending until the tree is unmounted, so the mount does not read as
      // an early exit while the test is still driving it.
      const exited = new Promise<void>((resolve) => {
        resolveExit = resolve;
      });
      const unmount = vi.fn(() => {
        resolveExit();
        if (failing.unmount) {
          throw failing.unmount;
        }
      });
      // Ink hands out the same promise on every call; a fresh rejected one per
      // call would report a rejection nobody could have handled.
      const exitFailure = failing.waitUntilExit
        ? Promise.reject(failing.waitUntilExit)
        : undefined;
      exitFailure?.catch(() => undefined);
      mockRender.mockImplementation((element: { props: ConversationViewProps }) => {
        if (failing.render) {
          throw failing.render;
        }
        rendered = element.props;
        return {
          unmount,
          clear: () => undefined,
          waitUntilRenderFlush: () => failing.waitUntilRenderFlush === undefined
            ? Promise.resolve()
            : Promise.reject(failing.waitUntilRenderFlush),
          waitUntilExit: () => exitFailure ?? exited,
        };
      });
      const requireRendered = (): ConversationViewProps => {
        if (!rendered) {
          throw new Error('no Ink tree is mounted');
        }
        return rendered;
      };
      return {
        unmount,
        waitForMount: async () => {
          for (let attempt = 0; attempt < 200; attempt += 1) {
            if (rendered) {
              return;
            }
            await new Promise((resolve) => setTimeout(resolve, 5));
          }
          throw new Error('the run never mounted');
        },
        exit: () => requireRendered()
          .onExit({ kind: 'result', result: { action: 'execute', task: 'go' } }, { history: [], queue: [] }),
        fail: (error: Error) => requireRendered().onExit({ kind: 'failed', error }, { history: [], queue: [] }),
      };
    }

    it('should restore the terminal when render itself throws', async () => {
      const failure = new Error('render exploded');
      scriptFailingRender({ render: failure });

      await expect(startRun()).rejects.toThrow(failure.message);
      expectTerminalReleased();
    });

    it('should keep the primary failure when unmount also fails', async () => {
      const primary = new Error('conversation exploded');
      const tree = scriptFailingRender({ unmount: new Error('unmount exploded') });
      const run = startRun();
      await tree.waitForMount();
      tree.fail(primary);

      await expect(run).rejects.toThrow(primary.message);
      expectTerminalReleased();
    });

    it('should surface a teardown failure when the run itself succeeded', async () => {
      const teardownFailure = new Error('unmount exploded');
      const tree = scriptFailingRender({ unmount: teardownFailure });
      const run = startRun();
      await tree.waitForMount();
      tree.exit();

      await expect(run).rejects.toThrow(teardownFailure.message);
      expectTerminalReleased();
    });

    it('should surface a render flush failure and still release the terminal', async () => {
      const flushFailure = new Error('render flush exploded');
      const tree = scriptFailingRender({ waitUntilRenderFlush: flushFailure });
      const run = startRun();
      await tree.waitForMount();
      tree.exit();

      await expect(run).rejects.toThrow(flushFailure.message);
      expect(tree.unmount).toHaveBeenCalledOnce();
      expectTerminalReleased();
    });

    it('should surface a rejected waitUntilExit when nothing else failed', async () => {
      const exitFailure = new Error('exit exploded');
      scriptFailingRender({ waitUntilExit: exitFailure });

      // The rejection ends the mount on its own, so the run is awaited straight
      // away rather than driven through the view.
      await expect(startRun()).rejects.toThrow(exitFailure.message);
      expectTerminalReleased();
    });

    it('should rethrow a failure reported by the conversation', async () => {
      const tree = scriptRender();
      const failure = new Error('provider crashed');
      const run = startRun();
      await waitForMount(tree, 1);

      tree.conversationProps().onExit({ kind: 'failed', error: failure }, { history: [], queue: [] });

      await expect(run).rejects.toThrow(failure.message);
      expect(tree.unmount).toHaveBeenCalled();
      expectTerminalReleased();
    });

    it('should fail instead of hanging when Ink exits before the view settles', async () => {
      const tree = scriptRender();
      const run = startRun();
      await waitForMount(tree, 1);

      tree.exitInk();

      await expect(run).rejects.toThrow('The TUI exited before the task conversation finished.');
    });
  });
});
