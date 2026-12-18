import { describe, expect, it, vi, beforeEach } from 'vitest';
import { prepareCodexPermissionResume } from '../infra/codex/permission-resume.js';
import { readCodexCurrentPermission } from '../infra/codex/current-permission.js';
import { resolveCodexSdkCli } from '../infra/codex/cli-runtime.js';
import type { CodexCallOptions } from '../infra/codex/types.js';
vi.mock('../infra/codex/current-permission.js', () => ({ readCodexCurrentPermission: vi.fn() }));
vi.mock('../infra/codex/cli-runtime.js', () => ({ resolveCodexSdkCli: vi.fn() }));

describe('current Codex permission selection on resume', () => {
  const options: CodexCallOptions = { cwd: '/workspace', sessionId: 'same-session', executionPhase: 1, permissionControl: 'codex' };
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(resolveCodexSdkCli).mockReturnValue({ executablePath: '/managed/codex', pathDirs: ['/managed/path'] });
    vi.mocked(readCodexCurrentPermission).mockResolvedValue({ kind: 'profile', name: 'writer' });
  });

  it('resolves each call from current configuration using the SDK installation', async () => {
    const environment = { PATH: '/bin' };
    const first = await prepareCodexPermissionResume(options, environment, { model: 'test' }, ['features.plugins=false'], '/managed');
    vi.mocked(readCodexCurrentPermission).mockResolvedValue({ kind: 'profile', name: 'reader' });
    const next = await prepareCodexPermissionResume(options, environment, {}, [], '/managed');
    expect(first?.configOverrides).toEqual(['default_permissions="writer"']);
    expect(next?.configOverrides).toEqual(['default_permissions="reader"']);
    expect(resolveCodexSdkCli).toHaveBeenCalledWith(undefined, '/managed');
    expect(readCodexCurrentPermission).toHaveBeenCalledWith({
      executablePath: '/managed/codex', cwd: '/workspace', env: { PATH: '/managed/path:/bin' },
      abortSignal: undefined, configOverrides: ['model="test"', 'features.plugins=false'],
    });
  });

  it.each([
    { executionPhase: 2 }, { sessionId: undefined }, { configProfile: 'automation' },
    { permissionControl: 'takt' }, { aiReviewPermissions: true }, { mcpOnlySideEffects: true },
    { internalAgentIsolation: 'strict-readonly' },
  ] as const)('preserves the existing permission owner for %j', async (changes) => {
    expect(await prepareCodexPermissionResume({ ...options, ...changes }, {}, {}, [], undefined)).toBeUndefined();
    expect(readCodexCurrentPermission).not.toHaveBeenCalled();
  });

  it('propagates native resolution failure', async () => {
    vi.mocked(readCodexCurrentPermission).mockRejectedValue(new Error('failed'));
    await expect(prepareCodexPermissionResume(options, {}, {}, [], undefined)).rejects.toThrow();
  });

  it('passes workspace roots, network and temporary directory exclusions explicitly', async () => {
    vi.mocked(readCodexCurrentPermission).mockResolvedValue({ kind: 'sandbox', policy: {
      type: 'workspaceWrite', networkAccess: true, writableRoots: ['/extra'],
      excludeTmpdirEnvVar: true, excludeSlashTmp: true,
    } });
    expect(await prepareCodexPermissionResume(options, {}, {}, [], undefined)).toEqual({ threadOptions: { sandboxMode: 'workspace-write' }, configOverrides: [
      'sandbox_workspace_write.network_access=true', 'sandbox_workspace_write.writable_roots=["/extra"]',
      'sandbox_workspace_write.exclude_tmpdir_env_var=true', 'sandbox_workspace_write.exclude_slash_tmp=true',
    ] });
  });

  it.each([
    { type: 'readOnly' as const, networkAccess: false as const },
    { type: 'dangerFullAccess' as const },
  ])('explicitly uses the current $type sandbox', async (policy) => {
    vi.mocked(readCodexCurrentPermission).mockResolvedValue({ kind: 'sandbox', policy });
    expect((await prepareCodexPermissionResume(options, {}, {}, [], undefined))?.threadOptions.sandboxMode)
      .toBe(policy.type === 'readOnly' ? 'read-only' : 'danger-full-access');
  });
});
