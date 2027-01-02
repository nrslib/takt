import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentResponse } from '../core/models/index.js';
import type { AgentSetup, Provider, ProviderCallOptions } from '../infra/providers/types.js';
import { getLabel } from '../shared/i18n/index.js';

const {
  mockGetProvider,
  mockGetWorkflowDescription,
  mockResolveAssistantProviderModel,
  mockResolveConfigValues,
  mockResolveNonWorkflowProviderModel,
  mockResolveNonWorkflowProviderOptions,
} = vi.hoisted(() => ({
  mockGetProvider: vi.fn(),
  mockGetWorkflowDescription: vi.fn(),
  mockResolveAssistantProviderModel: vi.fn(),
  mockResolveConfigValues: vi.fn(),
  mockResolveNonWorkflowProviderModel: vi.fn(),
  mockResolveNonWorkflowProviderOptions: vi.fn(),
}));

vi.mock('../infra/config/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../infra/config/index.js')>()),
  getWorkflowDescription: (...args: unknown[]) => mockGetWorkflowDescription(...args),
  resolveConfigValues: (...args: unknown[]) => mockResolveConfigValues(...args),
  resolveNonWorkflowProviderModel: (...args: unknown[]) => mockResolveNonWorkflowProviderModel(...args),
  resolveNonWorkflowProviderOptions: (...args: unknown[]) => mockResolveNonWorkflowProviderOptions(...args),
}));

vi.mock('../features/interactive/assistantConfig.js', () => ({
  resolveAssistantProviderModel: (...args: unknown[]) => mockResolveAssistantProviderModel(...args),
}));

vi.mock('../infra/providers/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../infra/providers/index.js')>()),
  getProvider: (...args: unknown[]) => mockGetProvider(...args),
}));

vi.mock('../features/interactive/assistantInitFiles.js', () => ({
  loadAssistantInitContext: vi.fn(() => undefined),
}));

vi.mock('../features/interactive/taskInstructionFormat.js', () => ({
  resolveFormalSpecConfigurationWithoutPrompt: vi.fn(() => ({ mode: false, comments: true, modelCheckTimeoutSeconds: 300 })),
}));

import { createWebChatService } from '../features/web-ui/chat.js';

const projectDirectory = '/web-chat-test';

function createProvider(call: ProviderAgentCall): { provider: Provider; setup: ReturnType<typeof vi.fn> } {
  const setup = vi.fn((_config: AgentSetup) => ({ call }));
  return {
    provider: {
      supportsStructuredOutput: true,
      supportsNativeImageInput: false,
      supportedMcpTransports: new Set(),
      getRuntimeInstructions: vi.fn(() => null),
      keepsAllowedToolWithoutEdit: vi.fn(() => false),
      setup,
    },
    setup,
  };
}

type ProviderAgentCall = (prompt: string, options: ProviderCallOptions) => Promise<AgentResponse>;

function workflowDescription(includeFirstStep: boolean) {
  const description = {
    name: 'default',
    description: 'A test workflow',
    workflowStructure: '1. plan',
    stepPreviews: [],
  };
  return includeFirstStep
    ? {
        ...description,
        firstStep: {
          personaContent: 'Review the task.',
          personaDisplayName: 'Reviewer',
          allowedTools: ['Read'],
        },
      }
    : description;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGetWorkflowDescription.mockImplementation(() => workflowDescription(true));
  mockResolveAssistantProviderModel.mockReturnValue({
    runtimeManaged: false,
    provider: 'mock',
    model: 'web-test-model',
  });
  mockResolveConfigValues.mockReturnValue({ language: 'en' });
  mockResolveNonWorkflowProviderModel.mockReturnValue({
    runtimeManaged: false,
    provider: 'mock',
    model: 'web-test-model',
  });
  mockResolveNonWorkflowProviderOptions.mockReturnValue(undefined);
});

describe('Web UI chat tell capability', () => {
  it.each(['assistant', 'grill-me', 'persona'] as const)(
    'explains that /retry and /requeue are unavailable after sending them as regular messages in %s mode',
    async (mode) => {
      const providerCall = vi.fn<ProviderAgentCall>(async () => ({
        persona: 'web-chat-test',
        status: 'done',
        content: 'These commands require an interactive terminal. The Web UI did not change any task.',
        timestamp: new Date(),
      }));
      const { provider, setup } = createProvider(providerCall);
      mockGetProvider.mockReturnValue(provider);

      const service = createWebChatService();
      const created = service.create(projectDirectory, { workflow: 'default', mode });

      for (const command of ['/retry', '/requeue']) {
        await expect(service.send(created.id, command)).resolves.toEqual({
          kind: 'assistant_response',
          content: 'These commands require an interactive terminal. The Web UI did not change any task.',
        });
      }

      expect(created.intro).not.toContain('/retry');
      expect(created.intro).not.toContain('/requeue');
      expect(providerCall).toHaveBeenCalledTimes(2);
      const systemPrompt = setup.mock.calls[0]?.[0].systemPrompt ?? '';
      expect(systemPrompt).toContain(getLabel(
        'interactive.ui.assistantRetryUnavailableGuidance',
        'en',
      ));
      expect(systemPrompt).not.toContain('Web UI cannot change task state');
      expect(setup.mock.calls[0]?.[0].systemPrompt).toContain(
        'treat the input as regular conversation',
      );
      expect(providerCall.mock.calls.map(([prompt]) => prompt)).toEqual([
        expect.stringContaining('/retry'),
        expect.stringContaining('/requeue'),
      ]);
    },
  );

  it.each(['assistant', 'grill-me', 'persona'] as const)(
    'treats /tell as a regular message without changing /go in %s mode',
    async (mode) => {
      const instruction = mode === 'grill-me' ? '[TASK]\ngenerated instruction' : 'generated instruction';
      let callCount = 0;
      const providerCall = vi.fn<ProviderAgentCall>(async (_prompt) => ({
        persona: 'web-chat-test',
        status: 'done',
        content: ++callCount === 1 ? 'assistant response' : instruction,
        timestamp: new Date(),
      }));
      const { provider } = createProvider(providerCall);
      mockGetProvider.mockReturnValue(provider);

      const service = createWebChatService();
      const created = service.create(projectDirectory, { workflow: 'default', mode });

      expect(created.intro).not.toContain('/tell');
      await expect(service.send(created.id, '/tell keep this task in scope')).resolves.toEqual({
        kind: 'assistant_response',
        content: 'assistant response',
      });
      expect(providerCall).toHaveBeenCalledOnce();
      expect(providerCall.mock.calls[0]?.[0]).toContain('/tell keep this task in scope');

      await expect(service.send(created.id, '/go create a new task')).resolves.toEqual({
        kind: 'task_instruction',
        task: 'generated instruction',
      });
      expect(providerCall).toHaveBeenCalledTimes(2);
    },
  );

  it('keeps an unresolved Grill Me decision in chat until the user answers', async () => {
    const providerCall = vi.fn<ProviderAgentCall>()
      .mockResolvedValueOnce({ persona: 'web-chat-test', status: 'done', content: 'Keep the old flag?', timestamp: new Date() })
      .mockResolvedValueOnce({ persona: 'web-chat-test', status: 'done', content: '[TASK]\nRetire the old flag', timestamp: new Date() });
    mockGetProvider.mockReturnValue(createProvider(providerCall).provider);
    const service = createWebChatService();
    const created = service.create(projectDirectory, { workflow: 'default', mode: 'grill-me' });

    await expect(service.send(created.id, '/go rename the flag')).resolves.toEqual({
      kind: 'assistant_response', content: 'Keep the old flag?',
    });
    await expect(service.send(created.id, '/go drop it')).resolves.toEqual({
      kind: 'task_instruction', task: 'Retire the old flag',
    });
    expect(providerCall.mock.calls[1]?.[0]).toContain('Keep the old flag?');
  });

  it('uses the assistant plan when persona has no first step', async () => {
    mockGetWorkflowDescription.mockImplementation(() => workflowDescription(false));
    const providerCall = vi.fn<ProviderAgentCall>(async (_prompt) => ({
      persona: 'web-chat-test',
      status: 'done',
      content: 'assistant response',
      timestamp: new Date(),
    }));
    const { provider } = createProvider(providerCall);
    mockGetProvider.mockReturnValue(provider);

    const service = createWebChatService();
    const created = service.create(projectDirectory, { workflow: 'default', mode: 'persona' });

    expect(created.intro).not.toContain('/tell');
    await expect(service.send(created.id, '/tell keep this task in scope')).resolves.toEqual({
      kind: 'assistant_response',
      content: 'assistant response',
    });
    await expect(service.send(created.id, '/go create a new task')).resolves.toEqual({
      kind: 'task_instruction',
      task: 'assistant response',
    });
    expect(providerCall).toHaveBeenCalledTimes(2);
    expect(providerCall.mock.calls[0]?.[0]).toContain('/tell keep this task in scope');
  });

  it.each([
    ['assistant', 'persona'],
    ['persona', 'assistant'],
    ['assistant', 'grill-me'],
    ['grill-me', 'assistant'],
    ['grill-me', 'persona'],
    ['persona', 'grill-me'],
  ] as const)(
    'keeps /tell as a regular message through %s create, %s reconfigure, and restart',
    async (initialMode, reconfiguredMode) => {
      mockGetWorkflowDescription.mockImplementation(() => workflowDescription(true));
      const providerCall = vi.fn<ProviderAgentCall>(async () => ({
        persona: 'web-chat-test',
        status: 'done',
        content: 'assistant response',
        timestamp: new Date(),
      }));
      const { provider, setup } = createProvider(providerCall);
      mockGetProvider.mockReturnValue(provider);

      const service = createWebChatService();
      const created = service.create(projectDirectory, { workflow: 'default', mode: initialMode });
      await expect(service.send(created.id, '/tell during create')).resolves.toEqual({
        kind: 'assistant_response',
        content: 'assistant response',
      });

      const reconfigured = service.reconfigure(created.id, {
        workflow: 'changed',
        mode: reconfiguredMode,
      });
      await expect(service.send(reconfigured.id, '/tell during reconfigure')).resolves.toEqual({
        kind: 'assistant_response',
        content: 'assistant response',
      });

      const restarted = service.restart(created.id);
      await expect(service.send(restarted.id, '/tell during restart')).resolves.toEqual({
        kind: 'assistant_response',
        content: 'assistant response',
      });

      expect(created.intro).not.toContain('/tell');
      expect(reconfigured.intro).not.toContain('/tell');
      expect(restarted.intro).not.toContain('/tell');
      expect(created.intro.includes('[Reviewer]')).toBe(initialMode === 'persona');
      expect(reconfigured.intro.includes('[Reviewer]')).toBe(reconfiguredMode === 'persona');
      expect(restarted.intro.includes('[Reviewer]')).toBe(reconfiguredMode === 'persona');
      expect(created.mode).toBe(initialMode);
      expect(reconfigured.mode).toBe(reconfiguredMode);
      expect(restarted.mode).toBe(reconfiguredMode);
      expect(providerCall).toHaveBeenCalledTimes(3);
      expect(providerCall.mock.calls.map(([prompt]) => prompt)).toEqual([
        expect.stringContaining('/tell during create'),
        expect.stringContaining('/tell during reconfigure'),
        expect.stringContaining('/tell during restart'),
      ]);
      expect(setup).toHaveBeenCalledTimes(3);
    },
  );
});
