/**
 * Tests for /resume command and initializeSession changes.
 *
 * Verifies:
 * - initializeSession returns sessionId: undefined (no implicit auto-load)
 * - /resume command calls selectRecentSession and updates sessionId
 * - /resume with cancel does not change sessionId
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { SummaryActionOption, SummaryActionValue } from '../features/interactive/interactive-summary-types.js';
import {
  resolveAssistantProviderModelFromConfig as realResolveAssistantProviderModelFromConfig,
  type AssistantCliOverrides,
  type AssistantProviderConfig,
} from '../core/config/provider-resolution.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  setupRawStdin,
  restoreStdin,
  toRawInputs,
  createMockProvider,
  createScenarioProvider,
  type MockProviderCapture,
} from './helpers/stdinSimulator.js';

const { mockResolveAssistantConfigLayers } = vi.hoisted(() => ({
  mockResolveAssistantConfigLayers: vi.fn((_projectDir: string): AssistantProviderConfig => ({
    local: { provider: 'mock' },
    global: {},
  })),
}));

const { mockUpdatePersonaSession } = vi.hoisted(() => ({
  mockUpdatePersonaSession: vi.fn(),
}));

const { mockGetGitProvider, mockRunAssistantRetryCommand, mockRunFormalSpecVerification } = vi.hoisted(() => ({
  mockGetGitProvider: vi.fn(),
  mockRunAssistantRetryCommand: vi.fn(),
  mockRunFormalSpecVerification: vi.fn(),
}));

const recordWriteFailure = vi.hoisted(() => ({ enabled: false }));
vi.mock('../infra/config/project/sessionStore.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../infra/config/project/sessionStore.js')>();
  return { ...actual, writeFileAtomic: (...args: Parameters<typeof actual.writeFileAtomic>) => {
    if (recordWriteFailure.enabled && String(args[0]).endsWith('interactive-sessions.json')) throw new Error('write failed');
    return actual.writeFileAtomic(...args);
  } };
});

// --- Infrastructure mocks ---

vi.mock('../infra/managed-providers/loader.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../infra/managed-providers/loader.js')>()),
  inspectProviderInstallation: vi.fn(async () => ({ state: 'ready', directory: '/test/managed' })),
}));

vi.mock('../infra/config/global/globalConfig.js', () => ({
  loadGlobalConfig: vi.fn(() => ({ provider: 'mock', language: 'en' })),
  getBuiltinWorkflowsEnabled: vi.fn().mockReturnValue(true),
}));

vi.mock('../infra/config/index.js', () => ({
  resolveConfigValues: vi.fn(() => ({ language: 'en', provider: 'mock', model: undefined })),
  resolveNonWorkflowProviderOptions: vi.fn(() => ({
    codex: { skills: { repo: false, user: false } },
  })),
  updatePersonaSession: mockUpdatePersonaSession,
}));

vi.mock('../features/interactive/assistantConfig.js', () => ({
  resolveAssistantConfigLayers: (projectDir: string) => mockResolveAssistantConfigLayers(projectDir),
  resolveAssistantProviderModel: (projectDir: string, cliOverrides?: AssistantCliOverrides) =>
    realResolveAssistantProviderModelFromConfig(
      mockResolveAssistantConfigLayers(projectDir),
      cliOverrides,
    ),
}));

vi.mock('../infra/providers/index.js', () => ({
  getProvider: vi.fn(),
}));

vi.mock('../infra/git/index.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getGitProvider: (...args: unknown[]) => mockGetGitProvider(...args),
}));

const { mockLogger } = vi.hoisted(() => ({
  mockLogger: {
    info: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('../shared/utils/index.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createLogger: () => mockLogger,
}));

vi.mock('../shared/context.js', () => ({
  isQuietMode: vi.fn(() => false),
}));

vi.mock('../infra/config/paths.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadPersonaSessions: vi.fn(() => ({})),
  updatePersonaSession: vi.fn(),
  getProjectConfigDir: vi.fn(() => process.env.TAKT_CONFIG_DIR!),
}));

vi.mock('../shared/ui/index.js', () => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  blankLine: vi.fn(),
  StreamDisplay: vi.fn().mockImplementation(function () {
    return {
      createHandler: vi.fn(() => vi.fn()),
      flush: vi.fn(),
    };
  }),
}));

vi.mock('../features/interactive/pipedSummaryInput.js', async () => {
  const { selectOption, selectOptionWithDefault, confirmWithCancel } = await import('../shared/prompt/index.js');
  return {
    selectPipedSummaryAction: (
      _task: string,
      _proposedLabel: string,
      message: string,
      options: readonly SummaryActionOption[],
      initialAction?: SummaryActionValue,
    ) => initialAction === undefined
      ? selectOption(message, [...options])
      : selectOptionWithDefault(message, [...options], initialAction),
    confirmPipedSummaryAction: confirmWithCancel,
  };
});

vi.mock('../shared/prompt/index.js', async (importOriginal) => {
  const select = vi.fn().mockResolvedValue('execute');
  return {
    ...(await importOriginal<typeof import('../shared/prompt/index.js')>()),
    selectOption: select,
    selectOptionWithDefault: select,
    confirmWithCancel: vi.fn().mockResolvedValue({ kind: 'value', value: true }),
  };
});

const mockSelectRecentSession = vi.fn<(...args: Parameters<typeof import('../features/interactive/sessionSelector.js').selectRecentSession>) => Promise<string | null>>();

vi.mock('../features/interactive/sessionSelector.js', () => ({
  selectRecentSession: (...args: Parameters<typeof import('../features/interactive/sessionSelector.js').selectRecentSession>) => mockSelectRecentSession(...args),
}));

vi.mock('../features/interactive/assistantRetryCommand.js', () => ({
  runAssistantRetryCommand: (...args: unknown[]) => mockRunAssistantRetryCommand(...args),
}));

vi.mock('../features/interactive/formalSpecVerification.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../features/interactive/formalSpecVerification.js')>()),
  runFormalSpecVerification: (...args: unknown[]) => mockRunFormalSpecVerification(...args),
}));

vi.mock('../shared/i18n/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../shared/i18n/index.js')>();
  return {
    getLabel: vi.fn((key: string, _lang: string, variables?: Record<string, string>) => (
      key === 'interactive.issueCommand.fetched'
        ? `Fetched Issues: ${variables?.issues ?? ''}. Source Context replaced.`
        : key === 'interactive.resumeSessionLoaded' ? 'Session loaded'
          : key === 'interactive.resumeSessionFailed' ? 'Session resume failed' : 'Mock label'
    )),
    getLabelObject: vi.fn(() => ({
      ...actual.getLabelObject<Record<string, unknown>>('interactive.ui', 'en'),
      intro: 'Intro',
      resume: 'Resume',
      noConversation: 'No conversation',
      summarizeFailed: 'Summarize failed',
      continuePrompt: 'Continue?',
      proposed: 'Proposed:',
      actionPrompt: 'What next?',
      retryNoOrder: 'No previous order found.',
      cancelled: 'Cancelled',
      actions: { execute: 'Execute', saveTask: 'Save', continue: 'Continue' },
    })),
  };
});

// --- Imports (after mocks) ---

import { getProvider } from '../infra/providers/index.js';
import { selectOption } from '../shared/prompt/index.js';
import { error as logError, info as logInfo } from '../shared/ui/index.js';
import { callAIWithRetry, runConversationLoop, type SessionContext } from '../features/interactive/conversationLoop.js';
import { initializeSession } from '../features/interactive/sessionInitialization.js';
import { getRecordsPath, listRecords, recordTurn } from '../features/interactive/interactiveSessionRecords.js';
import { SlashCommand } from '../shared/constants.js';
import { AGENT_FAILURE_CATEGORIES } from '../shared/types/agent-failure.js';
import type { GitProvider, Issue } from '../infra/git/index.js';
import type { SummaryPromptOptions } from '../features/interactive/conversationLoop.js';
import { expectUndeliveredPrompt } from './helpers/undelivered.js';
import { withProgressNotesGuidance } from '../shared/prompts/progress-notes.js';

const mockGetProvider = vi.mocked(getProvider);
const mockSelectOption = vi.mocked(selectOption);
const mockLogInfo = vi.mocked(logInfo);
const mockLogError = vi.mocked(logError);

const { verificationIoFailure } = vi.hoisted(() => ({
  verificationIoFailure: { cwd: undefined as string | undefined, ownership: false, retention: false, move: false },
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    writeFileSync: (...args: Parameters<typeof actual.writeFileSync>) => {
      const target = String(args[0]);
      if (verificationIoFailure.cwd !== undefined && target.startsWith(verificationIoFailure.cwd)
        && verificationIoFailure.retention && target.endsWith('.retain')) {
        throw new Error('retention marker write failed');
      }
      return actual.writeFileSync(...args);
    },
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      if (verificationIoFailure.cwd !== undefined && String(args[0]).startsWith(verificationIoFailure.cwd)
        && verificationIoFailure.move && String(args[1]).endsWith('.retain')) {
        throw new Error('retention marker move failed');
      }
      return actual.renameSync(...args);
    },
    mkdirSync: (...args: Parameters<typeof actual.mkdirSync>) => {
      const target = String(args[0]);
      if (verificationIoFailure.cwd !== undefined
        && target.startsWith(verificationIoFailure.cwd)
        && target.endsWith('specs')) {
        throw new Error('specification setup failed');
      }
      return actual.mkdirSync(...args);
    },
    rmSync: (...args: Parameters<typeof actual.rmSync>) => {
      const target = String(args[0]);
      if (verificationIoFailure.cwd !== undefined
        && target.startsWith(verificationIoFailure.cwd)
        && verificationIoFailure.ownership && target.endsWith('.active')) {
        throw new Error('ownership release failed');
      }
      return actual.rmSync(...args);
    },
  };
});

// --- Helpers ---

function setupProvider(responses: string[]): MockProviderCapture {
  const { provider, capture } = createMockProvider(responses);
  mockGetProvider.mockReturnValue(provider);
  return capture;
}

function createSessionContext(overrides: Partial<SessionContext> = {}): SessionContext {
  const { provider } = createMockProvider([]);
  mockGetProvider.mockReturnValue(provider);
  return {
    provider: provider as SessionContext['provider'],
    providerType: 'mock' as SessionContext['providerType'],
    model: undefined,
    lang: 'en',
    personaName: 'interactive',
    sessionId: undefined,
    ...overrides,
  };
}

const defaultStrategy = {
  systemPrompt: 'test system prompt',
  allowedTools: ['Read'],
  formalSpec: false,
  modelCheckTimeoutSeconds: 300,
  transformPrompt: (msg: string) => msg,
  introMessage: 'Test intro',
};

beforeEach(() => {
  vi.clearAllMocks();
  mockGetGitProvider.mockReset();
  mockSelectOption.mockResolvedValue('execute');
  mockSelectRecentSession.mockResolvedValue(null);
  mockRunFormalSpecVerification.mockResolvedValue({
    verdict: 'passed',
    verificationStarted: true,
    quint: { status: 'passed' },
    alloy: { status: 'passed' },
  });
  mockResolveAssistantConfigLayers.mockReturnValue({
    local: { provider: 'mock' },
    global: {},
  });
});

afterEach(() => {
  recordWriteFailure.enabled = false;
  restoreStdin();
});

function createMissingImageAttachment() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-missing-image-'));
  const tempPath = path.join(tempDir, 'missing-image.png');
  fs.rmSync(tempDir, { recursive: true, force: true });
  return {
    placeholder: '[Image #1]',
    tempPath,
    fileName: 'image-1.png',
  };
}

function createIssue(number: number): Issue {
  return {
    number,
    title: `Issue ${number}`,
    body: `Body ${number}`,
    labels: [],
    comments: [],
  };
}

function formattedIssue(number: number): string {
  return `## Issue #${number}: Issue ${number}\n\nBody ${number}`;
}

function setupIssueProvider(options: {
  cliAvailable?: boolean;
  unavailableError?: string;
  failingIssueNumbers?: readonly number[];
} = {}) {
  const checkCliStatus = vi.fn((_cwd?: string) => options.cliAvailable === false
    ? { available: false as const, error: options.unavailableError ?? 'gh is unavailable' }
    : { available: true as const });
  const fetchIssue = vi.fn((number: number, _cwd?: string): Issue => {
    if (options.failingIssueNumbers?.includes(number)) {
      throw new Error(`Issue #${number} was not found`);
    }
    return createIssue(number);
  });
  mockGetGitProvider.mockReturnValue({
    checkCliStatus,
    fetchIssue,
  } as unknown as GitProvider);
  return { checkCliStatus, fetchIssue };
}

// =================================================================
// initializeSession: no implicit session auto-load
// =================================================================
describe('interrupted piped conversation', () => {
  it.each(['provider failure', 'late success'])('should retain a SIGINT-interrupted message through /go after %s', async (outcome) => {
    const { provider, capture } = createScenarioProvider([
      { content: 'instruction' }, { content: 'answer B' }, { content: 'instruction after B' },
    ]);
    provider._call.mockImplementationOnce(async () => {
      process.emit('SIGINT');
      if (outcome === 'provider failure') {
        throw new Error('provider call aborted');
      }
      return {
        persona: 'interactive', status: 'done', content: 'late answer A',
        sessionId: 'interrupted-session', timestamp: new Date(),
      };
    });
    const ctx = createSessionContext({ provider });
    setupRawStdin(toRawInputs(['A', '/go', 'B', '/go', '/cancel']));
    const summaryUserHistories: string[][] = [];
    const summaryPromptBuilder = vi.fn((options: SummaryPromptOptions) => {
      summaryUserHistories.push(options.history
        .filter((message) => message.role === 'user').map((message) => message.content));
      return options.history.map((message) => `${message.role}: ${message.content}`).join('\n');
    });

    const result = await runConversationLoop('/repo', ctx, {
      ...defaultStrategy,
      summaryPromptBuilder,
      selectGoAction: async () => 'continue',
    }, undefined, undefined);

    expect(result.action).toBe('cancel');
    expect(summaryPromptBuilder).toHaveBeenCalledTimes(2);
    expect(summaryUserHistories).toEqual([['A'], ['A', 'B']]);
    expect(capture.prompts[0]).toBe('user: A');
    expectUndeliveredPrompt(String(capture.prompts[1]), ['A'], 'B');
    expect(provider._call).toHaveBeenCalledTimes(4);
    expect(capture.sessionIds[1]).not.toBe('interrupted-session');
    expect(mockUpdatePersonaSession.mock.calls.map((call) => call[2])).not.toContain('interrupted-session');
  });
});

describe('initializeSession', () => {
  it('should return sessionId as undefined (no implicit auto-load)', () => {
    const ctx = initializeSession('/test/cwd', 'interactive');

    expect(ctx.sessionId).toBeUndefined();
    expect(ctx.personaName).toBe('interactive');
  });
});

describe('callAIWithRetry', () => {
  it('does not persist a returned session when persistence is disabled', async () => {
    const { provider } = createScenarioProvider([
      { content: 'summary', sessionId: 'summary-session' },
    ]);
    const ctx: SessionContext = {
      provider: provider as SessionContext['provider'],
      providerType: 'mock' as SessionContext['providerType'],
      model: undefined,
      lang: 'en',
      personaName: 'grill-me-interactive',
      sessionId: undefined,
    };

    const { sessionId } = await callAIWithRetry(
      'summarize',
      'summary prompt',
      [],
      '/repo',
      ctx,
      { persistSession: false },
    );

    expect(sessionId).toBe('summary-session');
    expect(mockUpdatePersonaSession).not.toHaveBeenCalled();
  });

  it('passes session provider options to the initial call and stale-session retry', async () => {
    const { provider, capture } = createScenarioProvider([
      { content: 'stale', status: 'error' },
      { content: 'ok', sessionId: 'fresh-session' },
    ]);
    const providerOptions = { claude: { effort: 'high' as const } };
    const ctx: SessionContext = {
      provider: provider as SessionContext['provider'],
      providerType: 'claude',
      model: 'opus',
      lang: 'en',
      personaName: 'interactive',
      sessionId: 'stale-session',
      providerOptions,
    };

    await callAIWithRetry('hello', 'base system prompt', ['Read'], '/repo', ctx);

    expect(capture.providerOptions).toEqual([providerOptions, providerOptions]);
    expect(capture.internalAgentIsolations).toEqual([undefined, undefined]);
    expect(capture.sessionIds).toEqual(['stale-session', undefined]);
  });

  it('passes permission mode to the initial call and stale-session retry', async () => {
    const { provider, capture } = createScenarioProvider([
      { content: 'stale', status: 'error' },
      { content: 'ok', sessionId: 'fresh-session' },
    ]);
    const ctx: SessionContext = {
      provider: provider as SessionContext['provider'],
      providerType: 'codex',
      model: 'gpt-5',
      lang: 'en',
      personaName: 'interactive',
      sessionId: 'stale-session',
    };

    await callAIWithRetry('hello', 'base system prompt', [], '/repo', ctx, {
      permissionMode: 'readonly',
    });

    expect(capture.permissionModes).toEqual(['readonly', 'readonly']);
    expect(capture.sessionIds).toEqual(['stale-session', undefined]);
  });

  it('passes strict tool-free isolation to the initial call and stale-session retry', async () => {
    const { provider, capture } = createScenarioProvider([
      { content: 'stale', status: 'error' },
      { content: 'ok', sessionId: 'fresh-session' },
    ]);
    const ctx: SessionContext = {
      provider: provider as SessionContext['provider'],
      providerType: 'claude',
      model: 'opus',
      lang: 'en',
      personaName: 'interactive',
      sessionId: 'stale-session',
    };

    await callAIWithRetry('verify', 'formal system prompt', [], '/repo', ctx, {
      permissionMode: 'readonly',
      internalAgentIsolation: 'strict-readonly',
    });

    expect(capture.allowedTools).toEqual([[], []]);
    expect(capture.permissionModes).toEqual(['readonly', 'readonly']);
    expect(capture.internalAgentIsolations).toEqual(['strict-readonly', 'strict-readonly']);
    expect(capture.sessionIds).toEqual(['stale-session', undefined]);
  });

  it('does not drop resumed conversation context after a failed session call', async () => {
    const { provider, capture } = createScenarioProvider([
      { content: 'session could not be resumed', status: 'error' },
      { content: 'unexpected context-free response', sessionId: 'fresh-session' },
    ]);
    const ctx: SessionContext = {
      provider: provider as SessionContext['provider'],
      providerType: 'claude-terminal',
      model: undefined,
      lang: 'en',
      personaName: 'assistant',
      sessionId: 'resumed-session',
      disableSessionRetry: true,
    };

    const { result } = await callAIWithRetry('choose the task', 'selection prompt', [], '/repo', ctx, {
      persistSession: false,
      permissionMode: 'readonly',
      internalAgentIsolation: 'strict-readonly',
    });

    expect(result).toMatchObject({ success: false, content: 'session could not be resumed' });
    expect(capture.sessionIds).toEqual(['resumed-session']);
    expect(capture.allowedTools).toEqual([[]]);
    expect(capture.permissionModes).toEqual(['readonly']);
    expect(capture.internalAgentIsolations).toEqual(['strict-readonly']);
  });

  it('forwards explicit DeepSeek tool allowlists to the provider guard', async () => {
    const { provider, capture } = createScenarioProvider([
      { content: 'done', sessionId: 'deepseek-session' },
    ]);
    const deepseekProvider = provider as SessionContext['provider'];
    mockGetProvider.mockReturnValue(deepseekProvider);
    const ctx: SessionContext = {
      provider: deepseekProvider,
      providerType: 'deepseek-harness' as SessionContext['providerType'],
      model: undefined,
      lang: 'en',
      personaName: 'interactive',
      sessionId: undefined,
    };

    await callAIWithRetry('hello', 'base system prompt', ['Read'], '/repo', ctx, {
      permissionMode: 'readonly',
      outputMode: 'silent',
    });

    expect(capture.allowedTools).toEqual([['Read']]);
    expect(capture.permissionModes).toEqual(['readonly']);
  });

  it('retains an explicit session permission mode for an unsupported provider', async () => {
    const { provider, capture } = createScenarioProvider([
      { content: 'done', sessionId: 'deepseek-session' },
    ]);
    const deepseekProvider = provider as SessionContext['provider'];
    mockGetProvider.mockReturnValue(deepseekProvider);
    const ctx: SessionContext = {
      provider: deepseekProvider,
      providerType: 'deepseek-harness' as SessionContext['providerType'],
      model: undefined,
      lang: 'en',
      personaName: 'interactive',
      sessionId: undefined,
      permissionMode: 'readonly',
    };

    await callAIWithRetry('hello', 'base system prompt', ['Read'], '/repo', ctx, {
      outputMode: 'silent',
    });

    expect(capture.allowedTools).toEqual([['Read']]);
    expect(capture.permissionModes).toEqual(['readonly']);
  });

  it('expands image placeholders and omits native attachments for non-native providers', async () => {
    const { provider, capture } = createScenarioProvider([
      { content: 'stale', status: 'error' },
      { content: 'ok', sessionId: 'fresh-session' },
    ], { supportsNativeImageInput: false });
    const ctx: SessionContext = {
      provider: provider as SessionContext['provider'],
      providerType: 'mock' as SessionContext['providerType'],
      model: undefined,
      lang: 'en',
      personaName: 'interactive',
      sessionId: 'stale-session',
    };

    await callAIWithRetry('inspect [Image #1]', 'base system prompt', [], '/repo', ctx, {
      imageAttachments: [{ placeholder: '[Image #1]', path: '/tmp/takt-image-1.png' }],
    });

    expect(capture.prompts).toEqual([
      'inspect [Image #1] (`/tmp/takt-image-1.png`)',
      'inspect [Image #1] (`/tmp/takt-image-1.png`)',
    ]);
    expect(capture.imageAttachments).toEqual([undefined, undefined]);
    expect(capture.sessionIds).toEqual(['stale-session', undefined]);
    expect(mockLogInfo).toHaveBeenCalled();
  });

  it('appends image paths for non-native providers when prompts omit placeholders', async () => {
    const { provider, capture } = createScenarioProvider([
      { content: 'ok', sessionId: 'fresh-session' },
    ], { supportsNativeImageInput: false });
    const ctx: SessionContext = {
      provider: provider as SessionContext['provider'],
      providerType: 'mock' as SessionContext['providerType'],
      model: undefined,
      lang: 'en',
      personaName: 'interactive',
      sessionId: undefined,
    };

    await callAIWithRetry('Summarize the completed run.', 'base system prompt', [], '/repo', ctx, {
      imageAttachments: [{ placeholder: '[Image #1]', path: '/tmp/takt-image-1.png' }],
    });

    expect(capture.prompts).toEqual([
      'Summarize the completed run.\n\n[Image #1] path: `/tmp/takt-image-1.png`',
    ]);
    expect(capture.imageAttachments).toEqual([undefined]);
    expect(mockLogInfo).toHaveBeenCalled();
  });

  it('keeps local image paths out of prompts for native providers and stale-session retry', async () => {
    const { provider, capture } = createScenarioProvider([
      { content: 'stale', status: 'error' },
      { content: 'ok', sessionId: 'fresh-session' },
    ], { supportsNativeImageInput: true });
    const ctx: SessionContext = {
      provider: provider as SessionContext['provider'],
      providerType: 'codex',
      model: 'gpt-5',
      lang: 'en',
      personaName: 'interactive',
      sessionId: 'stale-session',
    };
    const imageAttachments = [{ placeholder: '[Image #1]', path: '/tmp/takt-image-1.png' }];

    await callAIWithRetry('inspect [Image #1]', 'base system prompt', [], '/repo', ctx, {
      imageAttachments,
    });

    expect(capture.prompts).toEqual([
      'inspect [Image #1]',
      'inspect [Image #1]',
    ]);
    for (const prompt of capture.prompts) {
      expect(prompt).not.toContain('/tmp/takt-image-1.png');
    }
    expect(capture.imageAttachments).toEqual([imageAttachments, imageAttachments]);
    expect(mockLogInfo).not.toHaveBeenCalled();
  });
});

// =================================================================
// /resume command
// =================================================================
describe('/resume command', () => {
  it('continues the conversation after resetting unreadable session records', async () => {
    const recordsPath = getRecordsPath('/test');
    fs.mkdirSync(path.dirname(recordsPath), { recursive: true });
    fs.writeFileSync(recordsPath, '{invalid json');
    setupRawStdin(toRawInputs(['/cancel']));

    const result = await runConversationLoop('/test', createSessionContext(), defaultStrategy, undefined, undefined);

    expect(result.action).toBe('cancel');
    expect(JSON.parse(fs.readFileSync(recordsPath, 'utf8'))).toEqual([]);
    expect(listRecords('/test', 'mock')).toEqual([]);
  });

  it('keeps the conversation and resume list usable while record recovery cannot write', async () => {
    const recordsPath = getRecordsPath('/test');
    fs.mkdirSync(path.dirname(recordsPath), { recursive: true });
    fs.writeFileSync(recordsPath, '{invalid json');
    recordWriteFailure.enabled = true;
    setupRawStdin(toRawInputs(['first', '/resume', 'second', '/cancel']));
    const { provider } = createScenarioProvider([
      { content: 'reply one', sessionId: 'conversation' },
      { content: 'reply two', sessionId: 'conversation' },
    ]);
    mockSelectRecentSession.mockImplementation(async (...args) => {
      const actual = await vi.importActual<typeof import('../features/interactive/sessionSelector.js')>('../features/interactive/sessionSelector.js');
      return actual.selectRecentSession(...args);
    });
    mockSelectOption.mockImplementation(async (_message, choices) => {
      expect(choices).toEqual(expect.arrayContaining([expect.objectContaining({ label: 'first', value: 'conversation' })]));
      expect(fs.readFileSync(recordsPath, 'utf8')).toBe('{invalid json');
      recordWriteFailure.enabled = false;
      return '__new__';
    });
    const result = await runConversationLoop('/test', createSessionContext({ provider }), defaultStrategy, undefined, undefined);
    expect(result.action).toBe('cancel');
    expect(JSON.parse(fs.readFileSync(recordsPath, 'utf8'))).toMatchObject([
      { sessionId: 'conversation', inputs: ['first', 'second'], response: 'reply two' },
    ]);
  });

  it('records raw conversation inputs and the latest response for resume', async () => {
    setupRawStdin(toRawInputs(['first', 'second', 'third', 'fourth', '/cancel']));
    const { provider, capture } = createScenarioProvider([
      { content: 'reply one', sessionId: 'conversation' },
      { content: 'reply two', sessionId: 'conversation' },
      { content: 'reply three', sessionId: 'conversation' },
      { content: 'reply four', sessionId: 'conversation' },
    ]);
    await runConversationLoop('/test', createSessionContext({ provider }), {
      ...defaultStrategy,
      transformPrompt: (message: string) => `wrapped: ${message}`,
    }, undefined, undefined);

    expect(capture.prompts[3]).toContain('wrapped: fourth');
    expect(listRecords('/test', 'mock')).toMatchObject([{
      sessionId: 'conversation', inputs: ['second', 'third', 'fourth'], response: 'reply four',
    }]);
  });

  it('keeps the latest raw input and previous reply when a later provider call fails', async () => {
    setupRawStdin(toRawInputs(['one', 'two']));
    const { provider } = createScenarioProvider([
      { content: 'reply one', sessionId: 'conversation' },
      { content: 'provider failed', status: 'error', sessionId: 'conversation' },
    ]);

    const result = await runConversationLoop('/test', createSessionContext({ provider, disableSessionRetry: true }), defaultStrategy, undefined, undefined);

    expect(result.action).toBe('cancel');
    expect(listRecords('/test', 'mock')).toMatchObject([{
      sessionId: 'conversation', inputs: ['one', 'two'], response: 'reply one',
    }]);
  });

  it('accepts the next input in the same Kiro conversation after a session lookup failure', async () => {
    setupRawStdin(toRawInputs(['first attempt', 'retry', '/cancel']));
    const sessionId = 'sess_existing';
    const message = 'Kiro session lookup failed. Retry the turn.';
    const { provider } = createScenarioProvider([{ content: 'continued', sessionId }]);
    provider._call.mockResolvedValueOnce({
      persona: 'interactive', status: 'error', content: '', error: message,
      failureCategory: AGENT_FAILURE_CATEGORIES.SESSION_VERIFICATION_FAILED, sessionId, timestamp: new Date(),
    });
    const ctx = createSessionContext({ provider, providerType: 'kiro', sessionId });

    await runConversationLoop('/test', ctx, defaultStrategy, undefined, undefined);

    expect(mockLogError).toHaveBeenCalledWith(message);
    expect(provider._call.mock.calls.map(([, options]) => options.sessionId)).toEqual([sessionId, sessionId]);
    expect(provider._call.mock.calls[1]?.[0]).toContain('retry');
    expect(listRecords('/test', 'kiro')).toMatchObject([{ sessionId, response: 'continued' }]);
  });

  it('records earlier raw inputs after a new session ID becomes available', async () => {
    setupRawStdin(toRawInputs(['one', 'two', '/cancel']));
    const { provider } = createScenarioProvider([
      { content: '', throws: new Error('provider failed') },
      { content: 'reply two', sessionId: 'created' },
    ]);

    await runConversationLoop('/test', createSessionContext({ provider }), defaultStrategy, undefined, undefined);

    expect(listRecords('/test', 'mock')).toMatchObject([{
      sessionId: 'created', inputs: ['one', 'two'], response: 'reply two',
    }]);
  });

  it('reports a missing selected session and continues with a fresh session', async () => {
    setupRawStdin(toRawInputs(['/resume', 'first input', 'next input', '/cancel']));
    mockSelectRecentSession.mockResolvedValue('deleted-session');
    recordTurn({ cwd: '/test', provider: 'mock', sessionId: 'deleted-session', input: 'old input', response: 'old reply' });
    recordTurn({ cwd: '/test', provider: 'pi', sessionId: 'deleted-session', input: 'other input', response: 'other reply' });
    const { provider } = createScenarioProvider([]);
    const sessionIds: Array<string | undefined> = [];
    provider._call.mockImplementation(async (_prompt: string, options: { sessionId?: string }) => {
      sessionIds.push(options.sessionId);
      if (options.sessionId === 'deleted-session') {
        return {
          persona: 'test', status: 'error', content: '', error: 'session no longer exists',
          failureCategory: 'session_continuation_unsupported', timestamp: new Date(),
        };
      }
      return { persona: 'test', status: 'done', content: 'fresh response', sessionId: 'fresh-session', timestamp: new Date() };
    });
    const ctx = createSessionContext({ provider, providerType: 'mock' });

    const result = await runConversationLoop('/test', ctx, defaultStrategy, undefined, undefined);

    expect(result.action).toBe('cancel');
    expect(sessionIds).toEqual(['deleted-session', undefined, 'fresh-session']);
    expect(listRecords('/test', 'mock')).toMatchObject([{ sessionId: 'fresh-session', inputs: ['first input', 'next input'] }]);
    expect(listRecords('/test', 'mock')).toHaveLength(1);
    expect(listRecords('/test', 'pi')).toMatchObject([{ sessionId: 'deleted-session', response: 'other reply' }]);
    const notices = [...mockLogInfo.mock.calls, ...mockLogError.mock.calls].map(([message]) => String(message));
    expect(notices.some((message) => /(?:resume|session).*(?:fail|not found|no longer|could not)/i.test(message))).toBe(true);
  });

  it('shows the fresh retry error and accepts the next input after a selected session cannot resume', async () => {
    setupRawStdin(toRawInputs(['/resume', 'first input', 'next input', '/cancel']));
    mockSelectRecentSession.mockResolvedValue('deleted-session');
    const { provider } = createScenarioProvider([]);
    const sessionIds: Array<string | undefined> = [];
    provider._call.mockImplementation(async (_prompt: string, options: { sessionId?: string }) => {
      sessionIds.push(options.sessionId);
      if (options.sessionId === 'deleted-session') {
        return {
          persona: 'test', status: 'error', content: '', error: 'session no longer exists',
          failureCategory: 'session_continuation_unsupported', timestamp: new Date(),
        };
      }
      if (sessionIds.length === 2) {
        return { persona: 'test', status: 'error', content: '', error: 'fresh retry failed', timestamp: new Date() };
      }
      return { persona: 'test', status: 'done', content: 'next reply', sessionId: 'new-session', timestamp: new Date() };
    });

    const result = await runConversationLoop('/test', createSessionContext({ provider }), defaultStrategy, undefined, undefined);

    expect(result.action).toBe('cancel');
    expect(sessionIds).toEqual(['deleted-session', undefined, undefined]);
    expect(mockLogError).toHaveBeenCalledWith('fresh retry failed');
    expect(listRecords('/test', 'mock')).toMatchObject([{
      sessionId: 'new-session', inputs: ['first input', 'next input'], response: 'next reply',
    }]);
  });

  it('keeps a selected session record after an unrelated provider error', async () => {
    setupRawStdin(toRawInputs(['/resume', 'new input']));
    mockSelectRecentSession.mockResolvedValue('selected-session');
    recordTurn({ cwd: '/test', provider: 'mock', sessionId: 'selected-session', input: 'old input', response: 'old reply' });
    const { provider } = createScenarioProvider([
      { content: 'provider unavailable', status: 'error', sessionId: 'selected-session' },
    ]);

    const result = await runConversationLoop('/test', createSessionContext({ provider, disableSessionRetry: true }), defaultStrategy, undefined, undefined);

    expect(result.action).toBe('cancel');
    expect(listRecords('/test', 'mock')).toMatchObject([
      { sessionId: 'selected-session', inputs: ['old input', 'new input'], response: 'old reply' },
    ]);
  });

  it('discards a session that disappears between selection and resume', async () => {
    setupRawStdin(toRawInputs(['/resume', '/cancel']));
    mockSelectRecentSession.mockImplementation(async () => {
      recordTurn({ cwd: '/test', provider: 'claude', sessionId: 'disappeared', input: 'old input', response: 'old reply' });
      return 'disappeared';
    });

    const result = await runConversationLoop('/test', createSessionContext({ providerType: 'claude' }), defaultStrategy, undefined, undefined);

    expect(result.action).toBe('cancel');
    expect(listRecords('/test', 'claude')).toEqual([]);
  });

  it('passes the current provider to the session selector', async () => {
    setupRawStdin(toRawInputs(['/resume', '/cancel']));
    const ctx = createSessionContext({ providerType: 'codex' });

    await runConversationLoop('/test', ctx, defaultStrategy, undefined, undefined);

    expect(mockSelectRecentSession).toHaveBeenCalledWith('/test', 'en', 'codex', expect.anything());
  });
  it('should keep the existing session and prompt settings and process the next input after confirmation cancellation', async () => {
    setupRawStdin(toRawInputs(['before resume', '/resume', 'after cancellation', '/go']));
    mockSelectRecentSession.mockResolvedValue('unapproved-session');
    const resolveResumedSessionConfiguration = vi.fn().mockResolvedValue(null);
    const { provider, capture } = createMockProvider(['Initial answer.', 'Continued answer.', 'Task instruction.']);
    const ctx = createSessionContext({
      provider: provider as SessionContext['provider'], sessionId: 'initial-session',
    });

    const result = await runConversationLoop('/test', ctx, {
      ...defaultStrategy,
      systemPrompt: 'initial system prompt',
      formalSpec: true,
      formalSpecComments: false,
      resolveResumedSessionConfiguration,
    }, undefined, undefined);

    expect(result.action).toBe('execute');
    expect(resolveResumedSessionConfiguration).toHaveBeenCalledOnce();
    expect(capture.callCount).toBe(3);
    expect(capture.sessionIds).not.toContain('unapproved-session');
    expect(capture.systemPrompts.slice(0, 2)).toEqual(Array(2).fill(withProgressNotesGuidance('initial system prompt', 'en')));
    expect(capture.prompts[1]).toContain('after cancellation');
    expect(capture.prompts[2]).toMatch(/Quint/);
    expect(capture.prompts[2]).toMatch(/Alloy/);
    expect(mockLogInfo).not.toHaveBeenCalledWith('Session loaded');
  });
  it('should call selectRecentSession and update sessionId when session selected', async () => {
    // Given: /resume → select session → /cancel
    setupRawStdin(toRawInputs(['/resume', '/cancel']));
    setupProvider([]);
    mockSelectRecentSession.mockResolvedValue('selected-session-abc');

    const ctx = createSessionContext();

    // When
    const result = await runConversationLoop('/test', ctx, defaultStrategy, undefined, undefined);

    // Then: selectRecentSession called
    expect(mockSelectRecentSession).toHaveBeenCalledWith('/test', 'en', 'mock', expect.anything());

    // Then: info about loaded session displayed
    expect(mockLogInfo).toHaveBeenCalled();

    // Then: cancelled at the end
    expect(result.action).toBe('cancel');
  });

  it('should not change sessionId when user cancels session selection', async () => {
    // Given: /resume → cancel selection → /cancel
    setupRawStdin(toRawInputs(['/resume', '/cancel']));
    setupProvider([]);
    mockSelectRecentSession.mockResolvedValue(null);

    const ctx = createSessionContext();
    const resolveResumedSessionConfiguration = vi.fn();

    // When
    const result = await runConversationLoop('/test', ctx, {
      ...defaultStrategy,
      resolveResumedSessionConfiguration,
    }, undefined, undefined);

    // Then: selectRecentSession called but returned null
    expect(mockSelectRecentSession).toHaveBeenCalledWith('/test', 'en', 'mock', expect.anything());
    expect(resolveResumedSessionConfiguration).not.toHaveBeenCalled();

    // Then: cancelled
    expect(result.action).toBe('cancel');
  });

  it('should use resumed session for subsequent AI calls', async () => {
    // Given: /resume → select session → send message → /cancel
    setupRawStdin(toRawInputs(['/resume', 'hello world', '/cancel']));
    mockSelectRecentSession.mockResolvedValue('resumed-session-xyz');

    const { provider, capture } = createScenarioProvider([
      { content: 'AI response' },
    ]);

    const ctx: SessionContext = {
      provider: provider as SessionContext['provider'],
      providerType: 'mock' as SessionContext['providerType'],
      model: undefined,
      lang: 'en',
      personaName: 'interactive',
      sessionId: undefined,
    };

    // When
    const result = await runConversationLoop('/test', ctx, defaultStrategy, undefined, undefined);

    // Then: AI call should use the resumed session ID
    expect(capture.sessionIds[0]).toBe('resumed-session-xyz');
    expect(result.action).toBe('cancel');
  });

  it.each([false, true])(
    'should apply resumed formal specification mode=%s to regular and summary prompts',
    async (formalSpec) => {
      setupRawStdin(toRawInputs(['/resume', 'describe parser states', '/go add rollback plan']));
      mockSelectRecentSession.mockResolvedValue('resumed-session-xyz');
      const resolveResumedSessionConfiguration = vi.fn().mockResolvedValue({
        systemPrompt: `resumed system prompt formalSpec=${formalSpec}`,
        formalSpec,
      });
      const { provider, capture } = createScenarioProvider([
        { content: 'Which transitions can fail?' },
        { content: 'Generated task instruction.' },
      ]);
      const ctx = createSessionContext({
        provider: provider as SessionContext['provider'],
      });

      const result = await runConversationLoop('/test', ctx, {
        ...defaultStrategy,
        formalSpec: !formalSpec,
        resolveResumedSessionConfiguration,
      }, undefined, undefined);

      expect(result.action).toBe('execute');
      expect(resolveResumedSessionConfiguration).toHaveBeenCalledOnce();
      expect(capture.systemPrompts[0]).toBe(withProgressNotesGuidance(`resumed system prompt formalSpec=${formalSpec}`, 'en'));
      if (formalSpec) {
        expect(capture.prompts[1]).toMatch(/\bQuint\b/);
        expect(capture.prompts[1]).toMatch(/\bAlloy\b/);
      } else {
        expect(capture.prompts[1]).not.toMatch(/\bQuint\b/);
        expect(capture.prompts[1]).not.toMatch(/\bAlloy\b/);
      }
    },
  );

  it('should apply resumed comments=false to the summary prompt while keeping formal specifications enabled', async () => {
    setupRawStdin(toRawInputs(['/resume', '/go add rollback plan']));
    mockSelectRecentSession.mockResolvedValue('resumed-session-xyz');
    const resolveResumedSessionConfiguration = vi.fn().mockResolvedValue({
      systemPrompt: 'resumed system prompt',
      formalSpec: true,
      formalSpecComments: false,
    });
    const { provider, capture } = createScenarioProvider([
      { content: 'Generated task instruction.' },
    ]);
    const ctx = createSessionContext({
      provider: provider as SessionContext['provider'],
    });

    const result = await runConversationLoop('/test', ctx, {
      ...defaultStrategy,
      formalSpec: true,
      formalSpecComments: true,
      resolveResumedSessionConfiguration,
    }, undefined, undefined);

    expect(result.action).toBe('execute');
    expect(resolveResumedSessionConfiguration).toHaveBeenCalledOnce();
    expect(capture.prompts[0]).toMatch(/\bQuint\b/);
    expect(capture.prompts[0]).toMatch(/\bAlloy\b/);
    expect(capture.prompts[0]).toContain('add rollback plan');
    expect(capture.prompts[0]).not.toMatch(/natural-language comments|complete adjacent meaning comment/u);
  });

  it('should keep inline /go text as user note after resuming a session', async () => {
    setupRawStdin(toRawInputs(['/resume', '/go add rollback plan']));
    mockSelectRecentSession.mockResolvedValue('resumed-session-xyz');

    const { provider, capture } = createScenarioProvider([
      { content: 'Summarized resumed task.' },
    ]);

    const ctx: SessionContext = {
      provider: provider as SessionContext['provider'],
      providerType: 'mock' as SessionContext['providerType'],
      model: undefined,
      lang: 'en',
      personaName: 'interactive',
      sessionId: undefined,
    };

    const result = await runConversationLoop('/test', ctx, defaultStrategy, undefined, undefined);

    expect(capture.callCount).toBe(1);
    expect(result).toEqual({
      action: 'execute',
      task: 'Summarized resumed task.',
    });
  });

  it('should treat unavailable /retry as a regular message outside retry mode', async () => {
    setupRawStdin(toRawInputs(['/retry', '/cancel']));
    const { provider, capture } = createScenarioProvider([{ content: 'regular response' }]);

    const ctx = createSessionContext({ provider: provider as SessionContext['provider'] });
    const result = await runConversationLoop('/test', ctx, defaultStrategy, undefined, undefined);

    expect(capture.prompts).toEqual(['/retry']);
    expect(result.action).toBe('cancel');
  });

  it('should complete /r to /retry when retry is available', async () => {
    // Given: /r → Tab → Enter completes to /retry, then /cancel exits
    setupRawStdin(toRawInputs(['/r\t', '/cancel']));
    setupProvider([]);

    const ctx = createSessionContext();

    // When
    const result = await runConversationLoop('/test', ctx, {
      ...defaultStrategy,
      enableRetryCommand: true,
    }, undefined, undefined);

    // Then
    expect(mockLogInfo).toHaveBeenCalled();
    expect(mockSelectRecentSession).not.toHaveBeenCalled();
    expect(result.action).toBe('cancel');
  });

  it('shows /retry without a previous order and passes the result to the next AI turn', async () => {
    setupRawStdin(toRawInputs(['/retry', 'What can I do next?', '/cancel']));
    const { provider, capture } = createMockProvider(['You can create a new order.']);
    const ctx = createSessionContext({ provider: provider as SessionContext['provider'] });

    const result = await runConversationLoop('/test', ctx, {
      ...defaultStrategy,
      enableRetryCommand: true,
      enableAssistantRetryCommands: false,
      previousOrderContent: undefined,
    }, undefined, undefined);

    expect(mockLogInfo).toHaveBeenCalledWith('No previous order found.');
    expect(capture.prompts).toHaveLength(1);
    expect(capture.prompts[0]).toContain('No previous order found.');
    expect(capture.prompts[0]).toContain('What can I do next?');
    expect(result.action).toBe('cancel');
  });

  it.each(['retry', 'requeue'] as const)('should process the next input in the same dialogue after /%s confirmation cancellation', async (command) => {
    setupRawStdin(toRawInputs(['before command', `/${command} keep scope`, 'after cancellation', '/cancel']));
    const { provider, capture } = createMockProvider(['Initial answer.', 'Continued answer.']);
    mockRunAssistantRetryCommand.mockResolvedValue('The task was not changed.');
    const ctx = createSessionContext({ provider: provider as SessionContext['provider'], sessionId: 'initial-session' });

    const result = await runConversationLoop('/test', ctx, {
      ...defaultStrategy, enableAssistantRetryCommands: true,
    }, undefined, undefined);

    expect(mockRunAssistantRetryCommand).toHaveBeenCalledWith(expect.objectContaining({ command }));
    expect(capture.callCount).toBe(2);
    expect(capture.prompts[1]).toContain('after cancellation');
    expect(capture.sessionIds).toEqual(['initial-session', 'initial-session']);
    expect(result.action).toBe('cancel');
  });

  it('passes the assistant /retry context to the shared handler and continues the conversation', async () => {
    setupRawStdin(toRawInputs(['The diagnostics task fails in review.', '/retry restart from the beginning', '/cancel']));
    const { provider, capture } = createScenarioProvider([
      { content: 'The task is fix-quint-diagnostics.' },
    ]);
    mockRunAssistantRetryCommand.mockResolvedValue('The task was queued.');

    const ctx = createSessionContext({ provider: provider as SessionContext['provider'] });
    const result = await runConversationLoop('/test', ctx, {
      ...defaultStrategy,
      enableAssistantRetryCommands: true,
    }, undefined, undefined);

    expect(capture.callCount).toBe(1);
    expect(mockRunAssistantRetryCommand).toHaveBeenCalledWith(expect.objectContaining({
      cwd: '/test',
      lang: 'en',
      command: 'retry',
      inlineText: 'restart from the beginning',
      history: [
        { role: 'user', content: 'The diagnostics task fails in review.' },
        { role: 'assistant', content: 'The task is fix-quint-diagnostics.' },
      ],
      sessionContext: expect.objectContaining(ctx),
      formalSpec: false,
    }));
    expect(mockLogInfo).toHaveBeenCalledWith('The task was queued.');
    expect(result.action).toBe('cancel');
  });

  it('passes a resumed session and the /requeue command to the shared handler', async () => {
    setupRawStdin(toRawInputs(['/resume', '/requeue start from the beginning', '/cancel']));
    setupProvider([]);
    mockSelectRecentSession.mockResolvedValue('resumed-cli-session');
    mockRunAssistantRetryCommand.mockResolvedValue('The task was queued.');

    const ctx = createSessionContext();
    await runConversationLoop('/test', ctx, {
      ...defaultStrategy,
      enableAssistantRetryCommands: true,
    }, undefined, undefined);

    expect(mockRunAssistantRetryCommand).toHaveBeenCalledWith(expect.objectContaining({
      command: 'requeue',
      inlineText: 'start from the beginning',
      history: [],
      sessionContext: expect.objectContaining({ sessionId: 'resumed-cli-session' }),
    }));
  });
});

describe('/issue command', () => {
  it('should replace Source Context after /issue while retaining the conversation and AI session', async () => {
    setupRawStdin(toRawInputs([
      'before the Issue change',
      '/issue #456',
      'after the first Issue',
      '/issue 12 34',
      'after the multiple-Issue change',
      '/issue 789',
      'after the latest Issue',
      '/go',
    ]));
    const gitProvider = setupIssueProvider();
    const { provider, capture } = createScenarioProvider([
      { content: 'Answer before the Issue change', sessionId: 'ai-session' },
      { content: 'Answer after the first Issue', sessionId: 'ai-session' },
      { content: 'Answer after multiple Issues', sessionId: 'ai-session' },
      { content: 'Answer after the latest Issue', sessionId: 'ai-session' },
      { content: 'Generated task instruction' },
    ]);
    const sourceContexts: Array<string | undefined> = [];
    const summaryOptions: SummaryPromptOptions[] = [];
    const summaryPromptBuilder = vi.fn((options: SummaryPromptOptions) => {
      summaryOptions.push(options);
      return `Summary source:\n${options.sourceContext ?? ''}`;
    });
    const ctx = createSessionContext({ provider: provider as SessionContext['provider'] });

    const result = await runConversationLoop('/test', ctx, {
      ...defaultStrategy,
      transformPrompt: (message, sourceContext) => {
        sourceContexts.push(sourceContext);
        return `${message}\n${sourceContext ?? ''}`;
      },
      summaryPromptBuilder,
    }, undefined, {
      sourceContext: formattedIssue(123),
    });

    const multiIssueContext = [formattedIssue(12), formattedIssue(34)].join('\n\n---\n\n');
    expect(gitProvider.checkCliStatus).toHaveBeenCalledTimes(3);
    expect(gitProvider.checkCliStatus.mock.calls).toEqual([['/test'], ['/test'], ['/test']]);
    expect(gitProvider.fetchIssue.mock.calls).toEqual([
      [456, '/test'],
      [12, '/test'],
      [34, '/test'],
      [789, '/test'],
    ]);
    expect(sourceContexts).toEqual([
      formattedIssue(123),
      formattedIssue(456),
      multiIssueContext,
      formattedIssue(789),
    ]);
    expect(summaryOptions[0]?.sourceContext).toBe(formattedIssue(789));
    expect(summaryPromptBuilder).toHaveBeenCalledOnce();
    expect(summaryOptions[0]?.history.filter((message) => message.role === 'user').map((message) => message.content))
      .toEqual([
        'before the Issue change',
        'after the first Issue',
        'after the multiple-Issue change',
        'after the latest Issue',
      ]);
    expect(capture.callCount).toBe(5);
    expect(capture.sessionIds.slice(0, 4)).toEqual([
      undefined,
      'ai-session',
      'ai-session',
      'ai-session',
    ]);
    expect(capture.prompts[1]).toContain(formattedIssue(456));
    expect(capture.prompts[1]).not.toContain(formattedIssue(123));
    expect(capture.prompts[2]).toContain(multiIssueContext);
    expect(capture.prompts[2]).not.toContain(formattedIssue(456));
    expect(capture.prompts[3]).toContain(formattedIssue(789));
    expect(capture.prompts[3]).not.toContain(formattedIssue(12));
    expect(capture.prompts[3]).not.toContain(formattedIssue(34));
    expect(capture.prompts[4]).toContain(formattedIssue(789));
    expect(capture.prompts[4]).not.toContain(formattedIssue(123));
    expect(mockLogInfo.mock.calls.some(([message]) =>
      typeof message === 'string' && message.includes('#456') && message.includes('Issue 456')),
    ).toBe(true);
    expect(result).toMatchObject({ action: 'execute', task: 'Generated task instruction' });
  });

  it('should treat inline /issue text and /issueX as ordinary messages without fetching Issues', async () => {
    setupRawStdin(toRawInputs([
      'この /issue #456 を説明して',
      '/issueX 456',
      '/go',
    ]));
    const gitProvider = setupIssueProvider();
    const { provider, capture } = createScenarioProvider([
      { content: 'Answer to inline command text', sessionId: 'ai-session' },
      { content: 'Answer to the similar command name', sessionId: 'ai-session' },
      { content: 'Generated task instruction' },
    ]);
    const sourceContexts: Array<string | undefined> = [];
    const summaryOptions: SummaryPromptOptions[] = [];
    const summaryPromptBuilder = vi.fn((options: SummaryPromptOptions) => {
      summaryOptions.push(options);
      return 'Summary of the unchanged context';
    });

    const result = await runConversationLoop('/test', createSessionContext({
      provider: provider as SessionContext['provider'],
    }), {
      ...defaultStrategy,
      transformPrompt: (message, sourceContext) => {
        sourceContexts.push(sourceContext);
        return `${message}\n${sourceContext ?? ''}`;
      },
      summaryPromptBuilder,
    }, undefined, {
      sourceContext: formattedIssue(123),
    });

    expect(gitProvider.checkCliStatus).not.toHaveBeenCalled();
    expect(gitProvider.fetchIssue).not.toHaveBeenCalled();
    expect(sourceContexts).toEqual([formattedIssue(123), formattedIssue(123)]);
    expect(summaryOptions[0]?.sourceContext).toBe(formattedIssue(123));
    expect(summaryOptions[0]?.history.filter((message) => message.role === 'user').map((message) => message.content))
      .toEqual(['この /issue #456 を説明して', '/issueX 456']);
    expect(capture.callCount).toBe(3);
    expect(capture.prompts[0]).toContain('この /issue #456 を説明して');
    expect(capture.prompts[1]).toContain('/issueX 456');
    expect(result.action).toBe('execute');
  });

  it.each([
    {
      name: 'without arguments',
      command: '/issue',
      cliAvailable: true,
      failingIssueNumbers: [],
      fetchedNumbers: [],
    },
    {
      name: 'when the GitHub CLI is unavailable',
      command: '/issue 456',
      cliAvailable: false,
      failingIssueNumbers: [],
      fetchedNumbers: [],
    },
    {
      name: 'when an Issue cannot be fetched',
      command: '/issue 999999',
      cliAvailable: true,
      failingIssueNumbers: [999999],
      fetchedNumbers: [999999],
    },
    {
      name: 'when one requested Issue cannot be fetched',
      command: '/issue 12 34',
      cliAvailable: true,
      failingIssueNumbers: [34],
      fetchedNumbers: [12, 34],
    },
  ])('should keep the prior Source Context and continue $name', async ({
    command,
    cliAvailable,
    failingIssueNumbers,
    fetchedNumbers,
  }) => {
    setupRawStdin(toRawInputs([
      'before the failed Issue change',
      command,
      'after the failed Issue change',
      '/go',
    ]));
    const gitProvider = setupIssueProvider({ cliAvailable, failingIssueNumbers });
    const { provider, capture } = createScenarioProvider([
      { content: 'Answer before failure', sessionId: 'ai-session' },
      { content: 'Answer after failure', sessionId: 'ai-session' },
      { content: 'Generated task instruction' },
    ]);
    const sourceContexts: Array<string | undefined> = [];
    const summaryOptions: SummaryPromptOptions[] = [];
    const summaryPromptBuilder = vi.fn((options: SummaryPromptOptions) => {
      summaryOptions.push(options);
      return 'Summary of the original context';
    });

    const result = await runConversationLoop('/test', createSessionContext({
      provider: provider as SessionContext['provider'],
    }), {
      ...defaultStrategy,
      transformPrompt: (message, sourceContext) => {
        sourceContexts.push(sourceContext);
        return `${message}\n${sourceContext ?? ''}`;
      },
      summaryPromptBuilder,
    }, undefined, {
      sourceContext: formattedIssue(123),
    });

    expect(gitProvider.fetchIssue.mock.calls).toEqual(fetchedNumbers.map((number) => [number, '/test']));
    expect(gitProvider.checkCliStatus).toHaveBeenCalledTimes(command === '/issue' ? 0 : 1);
    if (command !== '/issue') {
      expect(gitProvider.checkCliStatus).toHaveBeenCalledWith('/test');
    }
    expect(sourceContexts).toEqual([formattedIssue(123), formattedIssue(123)]);
    expect(summaryOptions[0]?.sourceContext).toBe(formattedIssue(123));
    expect(summaryOptions[0]?.history.filter((message) => message.role === 'user').map((message) => message.content))
      .toEqual(['before the failed Issue change', 'after the failed Issue change']);
    expect(capture.callCount).toBe(3);
    expect(capture.sessionIds.slice(0, 2)).toEqual([undefined, 'ai-session']);
    expect(mockLogError).toHaveBeenCalled();
    expect(result).toMatchObject({ action: 'execute', task: 'Generated task instruction' });
  });
});

// =================================================================
// /verify command: seeded initial input handling
// =================================================================
describe('/verify command', () => {
  it.each(['none', 'ownership', 'write', 'move'] as const)('prints the real directory and diagnostics after an initialization error with retention failure=%s', async (failure) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-loop-retained-'));
    const actual = await vi.importActual<typeof import('../features/interactive/formalSpecVerification.js')>(
      '../features/interactive/formalSpecVerification.js',
    );
    mockRunFormalSpecVerification.mockImplementationOnce(actual.runFormalSpecVerification);
    setupRawStdin(toRawInputs(['/verify', '/cancel']));
    const { provider, capture } = createScenarioProvider([
      { content: '```alloy\nrun {} for 3\n```' },
      { content: 'interpretation without a path' },
    ]);
    verificationIoFailure.cwd = cwd;
    const ownershipFailure = failure === 'ownership';
    verificationIoFailure.ownership = ownershipFailure;
    verificationIoFailure.retention = failure === 'write' || failure === 'move';
    verificationIoFailure.move = failure === 'move';
    try {
      await runConversationLoop(cwd, createSessionContext({
        provider: provider as SessionContext['provider'], providerType: 'codex',
      }), { ...defaultStrategy, formalSpec: true }, undefined, undefined);
      const verification = await (mockRunFormalSpecVerification.mock.results[0]!.value as ReturnType<typeof actual.runFormalSpecVerification>);
      const runDirectory = verification.artifacts!.runDirectory;
      expect(verification).toMatchObject({ verdict: 'error', verificationStarted: true });
      expect(capture.callCount).toBe(2);
      expect(capture.prompts[1]).toContain(runDirectory);
      const systemPrompt = capture.systemPrompts[1]!;
      if (failure === 'move') {
        expect(systemPrompt).toMatch(/could not be confirmed/);
        expect(systemPrompt).toMatch(/copy any needed artifacts manually/);
        expect(systemPrompt).not.toMatch(/artifacts are retained/);
      } else {
        expect(systemPrompt).toMatch(/artifacts are retained/);
        expect(systemPrompt).toMatch(/remove them manually/);
      }
      expect(mockLogInfo.mock.calls.some(([message]) => String(message).includes(runDirectory))).toBe(true);
      const notice = mockLogInfo.mock.calls.map(([message]) => String(message)).find((message) => message.includes(runDirectory))!;
      if (verificationIoFailure.retention) expect(notice).toContain('retention marker write failed');
      if (failure === 'move') {
        expect(notice).toContain('retention marker move failed');
        expect(verification.artifactRetention?.status).toBe('error');
      }
      expect(fs.existsSync(path.join(runDirectory, '.retain'))).toBe(failure !== 'move');
      expect(fs.existsSync(path.join(runDirectory, '.active'))).toBe(ownershipFailure || failure === 'move');
    } finally {
      verificationIoFailure.cwd = undefined;
      verificationIoFailure.ownership = false;
      verificationIoFailure.retention = false;
      verificationIoFailure.move = false;
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it.each([
    { verdict: 'passed', interpretationFails: false },
    { verdict: 'failed', interpretationFails: false },
    { verdict: 'error', interpretationFails: false },
    { verdict: 'failed', interpretationFails: true },
  ] as const)('keeps artifacts readable during interpretation and reports their path for $verdict with interpretationFails=$interpretationFails', async ({ verdict, interpretationFails }) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-loop-verify-'));
    const runDirectory = path.join(cwd, '.takt', 'runs', 'verify-current');
    fs.mkdirSync(runDirectory, { recursive: true });
    const specificationPath = path.join(runDirectory, 'spec.als');
    fs.writeFileSync(specificationPath, 'run Scenario for 3');
    setupRawStdin(toRawInputs(['/verify', '/cancel']));
    const { provider } = createMockProvider([]);
    let calls = 0;
    provider._call.mockImplementation(async () => {
      calls++;
      if (calls === 2) expect(fs.readFileSync(specificationPath, 'utf8')).toBe('run Scenario for 3');
      return {
        persona: 'test', status: calls === 2 && interpretationFails ? 'error' : 'done',
        content: calls === 1 ? '```alloy\nrun Scenario for 3\n```' : 'interpretation without a path',
        sessionId: 'verification-session', timestamp: new Date(),
      };
    });
    mockRunFormalSpecVerification.mockResolvedValueOnce({
      verdict, verificationStarted: true,
      quint: { status: 'skipped' }, alloy: { status: verdict },
      ...(verdict === 'passed' ? {} : { artifactRetention: { status: 'passed' } }),
      artifacts: { runDirectory, specifications: { alloy: specificationPath }, logs: {} },
    });
    try {
      await runConversationLoop(cwd, createSessionContext({
        provider: provider as SessionContext['provider'], providerType: 'codex',
      }), { ...defaultStrategy, formalSpec: true }, undefined, undefined);
      expect(calls).toBe(2);
      expect(fs.existsSync(runDirectory)).toBe(verdict !== 'passed');
      if (verdict !== 'passed') {
        const messages = [...mockLogInfo.mock.calls, ...mockLogError.mock.calls].map(([message]) => String(message));
        expect(messages.some((message) => message.includes(runDirectory))).toBe(true);
      }
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it.each([
    { verificationStarted: false, expectedCalls: 2 },
    { verificationStarted: true, expectedCalls: 3 },
  ])('should not resend the seeded input after /verify when verificationStarted=$verificationStarted', async ({ verificationStarted, expectedCalls }) => {
    setupRawStdin(toRawInputs(['/verify', 'follow up', '/cancel']));
    const { provider, capture } = createScenarioProvider([
      { content: 'Generated specification', sessionId: 'verify-session' },
      ...(verificationStarted ? [{ content: 'Verification interpretation', sessionId: 'verify-session' }] : []),
      { content: 'Follow-up answer', sessionId: 'chat-session' },
    ]);
    mockRunFormalSpecVerification.mockResolvedValueOnce({
      verdict: verificationStarted ? 'passed' : 'error',
      verificationStarted,
      quint: { status: verificationStarted ? 'passed' : 'skipped' },
      alloy: { status: verificationStarted ? 'passed' : 'skipped' },
    });

    await runConversationLoop('/test', createSessionContext({
      provider: provider as SessionContext['provider'],
      providerType: 'codex' as SessionContext['providerType'],
    }), {
      ...defaultStrategy,
      formalSpec: true,
    }, undefined, { userMessage: 'Seeded initial request' });

    expect(capture.callCount).toBe(expectedCalls);
    expect(capture.prompts[0]).toContain('Seeded initial request');
    expect(capture.prompts.at(-1)).toContain('follow up');
    expect(capture.prompts.at(-1)).not.toContain('Seeded initial request');
  });
});

// =================================================================
// /go command: summary AI session isolation
// =================================================================
describe('/go command', () => {
  describe.each(['en', 'ja'] as const)('inline utterance in %s', (lang) => {
    it.each([false, true])('renders the real /go prompt without merging the utterance when history=%s', async (hasHistory) => {
      const note = lang === 'ja' ? 'それでお願いします' : 'That works for me.';
      setupRawStdin(toRawInputs([...(hasHistory ? ['Implement authentication.'] : []), `/go ${note}`]));
      const { provider, capture } = createScenarioProvider([
        ...(hasHistory ? [{ content: 'Use iOS only.' }] : []),
        { content: '# Generated authentication order' },
      ]);
      const result = await runConversationLoop('/test', createSessionContext({
        provider: provider as SessionContext['provider'], lang,
      }), defaultStrategy, undefined, undefined);
      const prompt = capture.prompts.at(-1)!;
      const headings = prompt.split('\n').filter((line) => /^#{1,6}\s.*\/go/u.test(line));
      expect(headings).toHaveLength(1);
      if (lang === 'ja') expect(headings[0]).toMatch(/[\p{Script=Han}\p{Script=Hiragana}]/u);
      expect(prompt.split(note)).toHaveLength(2);
      expect(prompt.split('\n').filter((line) => line.startsWith('User:')).join('\n')).not.toContain(note);
      if (hasHistory) expect(prompt).toContain('Assistant: Use iOS only.');
      expect(result).toEqual({ action: 'execute', task: '# Generated authentication order' });
    });
  });
  it('does not turn a disabled /accept into an execution result in a guarded mode', async () => {
    setupRawStdin(toRawInputs(['/accept', '/go']));
    const { provider } = createScenarioProvider([
      { content: 'Assistant response to accept text' },
      { content: 'Revised order body' },
    ]);
    const ctx = createSessionContext({ provider: provider as SessionContext['provider'] });

    const result = await runConversationLoop('/test', ctx, {
      ...defaultStrategy,
      enabledCommands: [SlashCommand.Go, SlashCommand.Cancel],
      trackResultSource: true,
    }, undefined, undefined);

    expect(result).toMatchObject({
      action: 'execute',
      task: 'Revised order body',
      source: 'go',
    });
  });

  it.each([false, true])('should apply resolved formal specification mode=%s to the real summary prompt', async (formalSpec) => {
    setupRawStdin(toRawInputs(['/go improve parser behavior']));
    const { provider, capture } = createScenarioProvider([
      { content: 'Generated task instruction.' },
    ]);
    const ctx = createSessionContext({
      provider: provider as SessionContext['provider'],
    });

    const result = await runConversationLoop('/test', ctx, {
      ...defaultStrategy,
      formalSpec,
    }, undefined, undefined);

    expect(result.action).toBe('execute');
    expect(capture.prompts[0]).toContain("Gherkin");
    if (formalSpec) {
      expect(capture.prompts[0]).toMatch(/\bQuint\b/);
      expect(capture.prompts[0]).toMatch(/\bAlloy\b/);
    } else {
      expect(capture.prompts[0]).not.toMatch(/\bQuint\b/);
      expect(capture.prompts[0]).not.toMatch(/\bAlloy\b/);
    }
  });

  it('should keep the session value instead of re-resolving project config inside the conversation loop', async () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-formal-spec-session-value-'));
    fs.mkdirSync(path.join(projectDir, '.takt'), { recursive: true });
    fs.writeFileSync(
      path.join(projectDir, '.takt', 'config.yaml'),
      ['assistant:', '  formal_spec: false'].join('\n'),
      'utf-8',
    );
    setupRawStdin(toRawInputs(['/go improve parser behavior']));
    const { provider, capture } = createScenarioProvider([
      { content: 'Generated task instruction.' },
    ]);
    const ctx = createSessionContext({
      provider: provider as SessionContext['provider'],
    });

    try {
      const result = await runConversationLoop(projectDir, ctx, {
        ...defaultStrategy,
        formalSpec: true,
      }, undefined, undefined);

      expect(result.action).toBe('execute');
      expect(capture.prompts[0]).toMatch(/\bQuint\b/);
      expect(capture.prompts[0]).toMatch(/\bAlloy\b/);
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('should isolate the summary AI without replacing the resumable conversation session', async () => {
    // Given: send message (AI responds with sessionId) → /go triggers summary
    setupRawStdin(toRawInputs(['hello', '/go']));

    const { provider, capture } = createScenarioProvider([
      // Call 0: user message → AI responds and sets sessionId
      { content: 'AI response', sessionId: 'session-abc' },
      // Call 1: /go summary → should NOT inherit sessionId
      { content: '## Fix broken title\nDetails here', sessionId: 'summary-session' },
    ]);

    const ctx: SessionContext = {
      provider: provider as SessionContext['provider'],
      providerType: 'mock' as SessionContext['providerType'],
      model: undefined,
      lang: 'en',
      personaName: 'interactive',
      sessionId: undefined,
    };

    // When
    const result = await runConversationLoop('/test', ctx, defaultStrategy, undefined, undefined);

    // Then: first AI call had no session (initial state)
    expect(capture.sessionIds[0]).toBeUndefined();
    // Then: summary call must NOT inherit the conversation session
    expect(capture.sessionIds[1]).toBeUndefined();
    expect(mockUpdatePersonaSession).toHaveBeenCalledTimes(1);
    expect(mockUpdatePersonaSession).toHaveBeenCalledWith(
      '/test',
      'interactive',
      'session-abc',
      'mock',
    );
    expect(result.action).toBe('execute');
  });

  it('skips action selection for a Grill Me question and offers only the agreed task', async () => {
    setupRawStdin(toRawInputs(['/go rename the flag', 'Drop the alias', '/go']));
    const { provider, capture } = createScenarioProvider([
      { content: 'Keep the alias?' }, { content: 'Understood' }, { content: '[TASK]\nRemove the old flag' },
    ]);
    const selectGoAction = vi.fn().mockResolvedValue('execute');
    const ctx = createSessionContext({ provider, personaName: 'grill-me-interactive' });
    const result = await runConversationLoop('/test', ctx, { ...defaultStrategy, selectGoAction }, undefined, undefined);
    expect(result).toMatchObject({ action: 'execute', task: 'Remove the old flag' });
    expect(selectGoAction).toHaveBeenCalledTimes(1);
    expect(capture.prompts[1]).toContain('rename the flag');
    expect(capture.prompts[1]).toContain('Keep the alias?');
    expect(capture.prompts[2]).toContain('rename the flag');
  });

  it('should return a rejected /go draft to the conversation history', async () => {
    setupRawStdin(toRawInputs(['hello', '/go', 'revise this draft', '/go']));
    const { provider, capture } = createScenarioProvider([
      { content: 'Initial assistant response' },
      { content: 'First generated order' },
      { content: 'Revised assistant response' },
      { content: 'Second generated order' },
    ]);
    const selectGoAction = vi.fn()
      .mockResolvedValueOnce('continue')
      .mockResolvedValueOnce('execute');
    const ctx = createSessionContext({
      provider: provider as SessionContext['provider'],
    });

    const result = await runConversationLoop(
      '/test',
      ctx,
      { ...defaultStrategy, selectGoAction },
      undefined,
      undefined,
    );

    expect(result.action).toBe('execute');
    expect(result.task).toBe('Second generated order');
    expect(capture.prompts[3]).toContain('First generated order');
  });

  it('should report missing stored images in regular input and continue without calling AI', async () => {
    setupRawStdin(toRawInputs(['inspect [Image #1]', '/cancel']));
    const missingAttachment = createMissingImageAttachment();
    const { provider, capture } = createScenarioProvider([], { supportsNativeImageInput: true });
    const ctx: SessionContext = {
      provider: provider as SessionContext['provider'],
      providerType: 'codex' as SessionContext['providerType'],
      model: undefined,
      lang: 'en',
      personaName: 'interactive',
      sessionId: undefined,
    };

    const result = await runConversationLoop('/test', ctx, defaultStrategy, undefined, {
      attachments: [missingAttachment],
    });

    expect(capture.callCount).toBe(0);
    expect(mockLogError).toHaveBeenCalledWith(expect.stringContaining('missing-image.png'));
    expect(result.action).toBe('cancel');
  });

  it('should report missing stored images in /go summary and continue without calling AI', async () => {
    setupRawStdin(toRawInputs(['/go inspect [Image #1]', '/cancel']));
    const missingAttachment = createMissingImageAttachment();
    const { provider, capture } = createScenarioProvider([], { supportsNativeImageInput: true });
    const ctx: SessionContext = {
      provider: provider as SessionContext['provider'],
      providerType: 'codex' as SessionContext['providerType'],
      model: undefined,
      lang: 'en',
      personaName: 'interactive',
      sessionId: undefined,
    };

    const result = await runConversationLoop('/test', ctx, defaultStrategy, undefined, {
      attachments: [missingAttachment],
    });

    expect(capture.callCount).toBe(0);
    expect(mockLogError).toHaveBeenCalledWith(expect.stringContaining('missing-image.png'));
    expect(result.action).toBe('cancel');
  });

  it('should include assistant init context only in the first regular AI prompt', async () => {
    setupRawStdin(toRawInputs(['hello', 'follow up', '/cancel']));

    const { provider, capture } = createScenarioProvider([
      { content: 'AI response' },
      { content: 'Second AI response' },
    ]);

    const ctx: SessionContext = {
      provider: provider as SessionContext['provider'],
      providerType: 'mock' as SessionContext['providerType'],
      model: undefined,
      lang: 'en',
      personaName: 'interactive',
      sessionId: undefined,
    };

    const result = await runConversationLoop(
      '/test',
      ctx,
      {
        ...defaultStrategy,
        initialPromptContext: '## Assistant Init Context\nconfigured project context',
      },
      undefined,
      undefined,
    );

    expect(capture.callCount).toBe(2);
    expect(result.action).toBe('cancel');
  });

  it('should include assistant init context in summary prompts', async () => {
    setupRawStdin(toRawInputs(['/go']));

    const { provider, capture } = createScenarioProvider([
      { content: 'Summarized task.' },
    ]);

    const ctx: SessionContext = {
      provider: provider as SessionContext['provider'],
      providerType: 'mock' as SessionContext['providerType'],
      model: undefined,
      lang: 'en',
      personaName: 'interactive',
      sessionId: undefined,
    };

    const result = await runConversationLoop(
      '/test',
      ctx,
      {
        ...defaultStrategy,
        summaryPromptContext: '## Assistant Init Context\nconfigured project context',
      },
      undefined,
      {
        userMessage: 'Implement explicit assistant init files',
      },
    );

    expect(capture.callCount).toBe(1);
    expect(result).toEqual({
      action: 'execute',
      task: 'Summarized task.',
    });
  });

  it('should not allow /go with assistant init context only', async () => {
    setupRawStdin(toRawInputs(['/go', '/cancel']));
    const { provider, capture } = createScenarioProvider([]);

    const ctx: SessionContext = {
      provider: provider as SessionContext['provider'],
      providerType: 'mock' as SessionContext['providerType'],
      model: undefined,
      lang: 'en',
      personaName: 'interactive',
      sessionId: undefined,
    };

    const result = await runConversationLoop(
      '/test',
      ctx,
      {
        ...defaultStrategy,
        initialPromptContext: '## Assistant Init Context\nconfigured project context',
        summaryPromptContext: '## Assistant Init Context\nconfigured project context',
      },
      undefined,
      undefined,
    );

    expect(capture.callCount).toBe(0);
    expect(mockLogInfo).toHaveBeenCalled();
    expect(result.action).toBe('cancel');
  });
});

describe('conversation logging', () => {
  it('should log only non-sensitive metadata for initial input and session state', async () => {
    setupRawStdin(toRawInputs(['/cancel']));
    setupProvider([]);

    const ctx = createSessionContext({ sessionId: 'sensitive-session-id' });

    const result = await runConversationLoop(
      '/test',
      ctx,
      defaultStrategy,
      undefined,
      { sourceContext: 'secret prefilled input' },
    );

    expect(result).toEqual({ action: 'cancel', task: '' });
    expect(mockLogger.debug).toHaveBeenCalledWith(
      expect.any(String),
      {
        hasInitialInput: true,
        initialInputLength: 'secret prefilled input'.length,
        hasSession: true,
      },
    );
    expect(mockLogger.debug).not.toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        initialInput: 'secret prefilled input',
      }),
    );
    expect(mockLogger.debug).not.toHaveBeenCalledWith(
      'Sending to AI',
      expect.objectContaining({
        sessionId: 'sensitive-session-id',
      }),
    );
  });
});
