import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  mockResolveNonWorkflowProviderModel,
  mockResolveNonWorkflowProviderOptions,
  mockLoadTemplate,
  mockResolveConfigValues,
  mockGetProvider,
  mockAgentCall,
} = vi.hoisted(() => ({
  mockResolveNonWorkflowProviderModel: vi.fn(),
  mockResolveNonWorkflowProviderOptions: vi.fn(),
  mockLoadTemplate: vi.fn(),
  mockResolveConfigValues: vi.fn(),
  mockGetProvider: vi.fn(),
  mockAgentCall: vi.fn(),
}));

vi.mock('../shared/prompts/index.js', () => ({
  loadTemplate: (...args: unknown[]) => mockLoadTemplate(...args),
}));

vi.mock('../infra/config/index.js', () => ({
  getLanguage: vi.fn(() => 'ja'),
  resolveConfigValues: (...args: unknown[]) => mockResolveConfigValues(...args),
  resolveNonWorkflowProviderModel: (...args: unknown[]) =>
    mockResolveNonWorkflowProviderModel(...args),
  resolveNonWorkflowProviderOptions: (...args: unknown[]) =>
    mockResolveNonWorkflowProviderOptions(...args),
}));

vi.mock('../infra/providers/index.js', () => ({
  getProvider: (...args: unknown[]) => mockGetProvider(...args),
}));

import { runSyncConflictResolver } from '../infra/service/runSyncConflictResolver.js';

describe('runSyncConflictResolver', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockResolveNonWorkflowProviderModel.mockReturnValue({ provider: 'codex', model: 'gpt-5.4' });
    mockResolveNonWorkflowProviderOptions.mockReturnValue({
      codex: { skills: { repo: true, user: false } },
    });
    mockLoadTemplate.mockImplementation((name: string, _lang: string, vars?: Record<string, string>) => {
      if (name === 'sync_conflict_resolver_system_prompt') {
        return 'system-prompt';
      }
      if (name === 'sync_conflict_resolver_message') {
        return `message:${vars?.originalInstruction ?? ''}`;
      }
      if (name === 'progress_notes') {
        return 'progress-notes-guidance';
      }
      throw new Error(`Unexpected template: ${name}`);
    });
    mockResolveConfigValues.mockReturnValue({ syncConflictResolver: undefined });
    mockGetProvider.mockReturnValue({
      getRuntimeInstructions: vi.fn(() => null),
      setup: vi.fn(() => ({ call: mockAgentCall })),
    });
    mockAgentCall.mockResolvedValue({
      status: 'done',
      content: 'resolved',
      persona: 'conflict-resolver',
      timestamp: new Date(),
    });
  });

  it('resolves prompt and provider once, then calls the shared conflict-resolver agent', async () => {
    const onStream = vi.fn();

    await runSyncConflictResolver({
      projectCwd: '/repo',
      cwd: '/repo/worktree',
      originalInstruction: 'Resolve conflicts',
      onStream,
    });

    expect(mockResolveNonWorkflowProviderModel).toHaveBeenCalledWith('/repo');
    expect(mockResolveConfigValues).toHaveBeenCalledWith('/repo', ['syncConflictResolver']);
    expect(mockGetProvider).toHaveBeenCalledWith('codex');
    expect(mockAgentCall).toHaveBeenCalledWith('message:Resolve conflicts', {
      cwd: '/repo/worktree',
      projectCwd: '/repo',
      model: 'gpt-5.4',
      permissionMode: 'edit',
      providerOptions: { codex: { skills: { repo: true, user: false } } },
      onPermissionRequest: undefined,
      onStream,
    });
    expect(mockResolveNonWorkflowProviderOptions).toHaveBeenCalledWith('/repo', undefined, undefined, 'codex');
  });

  it('composes the progress notes guidance into the conflict-resolver system prompt', async () => {
    await runSyncConflictResolver({
      projectCwd: '/repo',
      cwd: '/repo/worktree',
      originalInstruction: 'Resolve conflicts',
    });

    const provider = mockGetProvider.mock.results[0]!.value as { setup: ReturnType<typeof vi.fn> };
    const [agentSetup] = provider.setup.mock.calls[0] as [{ name: string; systemPrompt: string }];
    expect(agentSetup.name).toBe('conflict-resolver');
    expect(agentSetup.systemPrompt.split('\n\n')).toEqual(['progress-notes-guidance', 'system-prompt']);
    expect(mockLoadTemplate).toHaveBeenCalledWith('progress_notes', 'ja');
  });

  it('passes the shared auto-approve handler only when sync_conflict_resolver enables it', async () => {
    mockResolveConfigValues.mockReturnValue({
      syncConflictResolver: { autoApproveTools: true },
    });

    await runSyncConflictResolver({
      projectCwd: '/repo',
      cwd: '/repo/worktree',
      originalInstruction: 'Resolve conflicts',
    });

    const [, callOptions] = mockAgentCall.mock.calls[0] as [string, { onPermissionRequest?: (request: { input: Record<string, unknown> }) => Promise<unknown> }];
    expect(callOptions.onPermissionRequest).toEqual(expect.any(Function));
    await expect(callOptions.onPermissionRequest?.({ input: { command: 'git status' } })).resolves.toEqual({
      behavior: 'allow',
      updatedInput: { command: 'git status' },
    });
  });

  it('propagates a non-workflow provider resolution failure without using assistant config', async () => {
    mockResolveNonWorkflowProviderModel.mockImplementation(() => {
      throw new Error('concrete provider resolution failed');
    });

    await expect(
      runSyncConflictResolver({
        projectCwd: '/repo',
        cwd: '/repo/worktree',
        originalInstruction: 'Resolve conflicts',
      }),
    ).rejects.toThrow('concrete provider resolution failed');
  });
});
