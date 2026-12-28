import { beforeEach, expect, it, vi } from 'vitest';
const doubles = vi.hoisted(() => ({ project: vi.fn(), global: vi.fn() }));
vi.mock('../infra/config/project/projectConfig.js', () => ({ loadProjectConfig: doubles.project }));
vi.mock('../infra/config/global/globalConfig.js', () => ({ loadGlobalConfig: doubles.global }));
import { resolveManagerConfig } from '../infra/config/managerConfig.js';
import { resolveDirectorConfig } from '../infra/config/directorConfig.js';
import { GlobalConfigSchema, ProjectConfigSchema } from '../core/models/config-schemas.js';

it.each([0, 1, 3])('accepts daemon builtin worker concurrency %s without changing its value', (concurrency) => {
  const input = { daemon: { builtin_worker: { concurrency } } };
  expect(GlobalConfigSchema.parse(input)).toMatchObject(input);
});

it.each([-1, 0.5, '3', null, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
  'rejects invalid daemon builtin worker concurrency %j', (concurrency) => {
    expect(GlobalConfigSchema.safeParse({ daemon: { builtin_worker: { concurrency } } }).success).toBe(false);
  },
);

it.each([{}, { daemon: {} }, { daemon: { builtin_worker: {} } }])(
  'keeps omitted builtin concurrency unspecified: %j', (input) => {
    const parsed = GlobalConfigSchema.parse(input);
    expect(parsed).not.toHaveProperty('daemon.builtin_worker.concurrency');
  },
);

it.each([0, 3])('serializes daemon builtin worker concurrency %s', async (concurrency) => {
  const { serializeGlobalConfig } = await import('../infra/config/global/globalConfigSerializer.js');
  const config = { language: 'en' as const, autoFetch: true, daemon: { builtinWorker: { concurrency } } };
  expect(serializeGlobalConfig(config)).toMatchObject({ daemon: { builtin_worker: { concurrency } } });
});

beforeEach(() => { vi.resetAllMocks(); doubles.project.mockReturnValue({}); doubles.global.mockReturnValue({}); });
it.each([
  { global: ['default', { simple: 'Small changes' }], project: undefined, expected: ['default', { simple: 'Small changes' }] },
  { global: ['default'], project: ['simple'], expected: ['simple'] },
  { global: 'all', project: [], expected: [] },
  { global: ['default'], project: 'all', expected: 'all' },
])('replaces the global manager workflow selection with the project value: %j', ({ global, project, expected }) => {
  doubles.global.mockReturnValue({ manager: { workflows: global } });
  doubles.project.mockReturnValue({ manager: { workflows: project } });
  expect(resolveManagerConfig('/project').workflows).toEqual(expected);
});
it.each(['all', [], ['default', { simple: 'Small changes' }, 'takt-default']])('accepts manager workflows %j at both scopes', (workflows) => {
  for (const schema of [ProjectConfigSchema, GlobalConfigSchema]) {
    expect(schema.parse({ manager: { workflows } }).manager?.workflows).toEqual(workflows);
  }
});
it.each(['default', null, 1, [''], [' '], [{}], [{ '': 'empty' }], [{ ' ': 'blank' }], [{ default: 'one', simple: 'two' }], [{ default: 1 }]])(
  'rejects malformed manager workflows %j at both scopes', (workflows) => {
    for (const schema of [ProjectConfigSchema, GlobalConfigSchema]) {
      expect(schema.safeParse({ manager: { workflows } }).success).toBe(false);
    }
  },
);
it.each([
  { global: ['slow'], project: ['fast'], expected: ['fast'] },
  { global: ['slow'], project: undefined, expected: ['slow'] },
  { global: undefined, project: undefined, expected: undefined },
])('replaces the global manager runtime assignment selection with the project value: %j', ({ global, project, expected }) => {
  doubles.global.mockReturnValue({ manager: { runtimeAssignments: global } });
  doubles.project.mockReturnValue({ manager: { runtimeAssignments: project } });
  expect(resolveManagerConfig('/project').runtimeAssignments).toEqual(expected);
});
it('accepts manager runtime assignments at both scopes', () => {
  const runtime_assignments = ['fast', { slow: 'Slow-path tasks' }];
  for (const schema of [ProjectConfigSchema, GlobalConfigSchema]) {
    expect(schema.parse({ manager: { runtime_assignments } }).manager?.runtime_assignments).toEqual(runtime_assignments);
  }
});
it.each(['all', [''], [' '], [{}], [{ '': 'empty' }], [{ ' ': 'blank' }], [{ fast: 'Fast', slow: 'Slow' }]])(
  'rejects malformed manager runtime assignments %j at both scopes', (runtime_assignments) => {
    for (const schema of [ProjectConfigSchema, GlobalConfigSchema]) {
      expect(schema.safeParse({ manager: { runtime_assignments } }).success).toBe(false);
    }
  },
);
it('tracks manager runtime assignments at both scopes', async () => {
  const { getGlobalTracedSchema, getProjectTracedSchema } = await import('../infra/config/traced/tracedConfigSchema.js');
  expect(Object.keys(getProjectTracedSchema())).toContain('manager.runtime_assignments');
  expect(Object.keys(getGlobalTracedSchema())).toContain('manager.runtime_assignments');
});
it('defaults to automatic execution, goal worktree cleanup, and approval for main merges', () => {
  expect(resolveManagerConfig('/project')).toMatchObject({ permission: 'auto', autoRun: true, preserveGoalWorktree: false, mainMerge: 'approve' });
});
it.each([true, false])('accepts preserve_goal_worktree=%s at both scopes', (preserve_goal_worktree) => {
  for (const schema of [ProjectConfigSchema, GlobalConfigSchema]) {
    expect(schema.parse({ manager: { preserve_goal_worktree } }).manager?.preserve_goal_worktree).toBe(preserve_goal_worktree);
  }
});
it.each([null, 'true', 1])('rejects invalid preserve_goal_worktree=%j at both scopes', (preserve_goal_worktree) => {
  for (const schema of [ProjectConfigSchema, GlobalConfigSchema]) {
    expect(schema.safeParse({ manager: { preserve_goal_worktree } }).success).toBe(false);
  }
});
it('resolves project goal worktree preservation before the global setting', () => {
  doubles.global.mockReturnValue({ manager: { preserveGoalWorktree: true } });
  expect(resolveManagerConfig('/project').preserveGoalWorktree).toBe(true);
  doubles.project.mockReturnValue({ manager: { preserveGoalWorktree: false } });
  expect(resolveManagerConfig('/project').preserveGoalWorktree).toBe(false);
});
it.each([
  { project: {}, global: {}, expected: 'auto' },
  { project: {}, global: { permission: 'full' }, expected: 'full' },
  { project: { permission: 'auto' }, global: { permission: 'full' }, expected: 'auto' },
  { project: { permission: 'full' }, global: { providerPermissions: { codex: 'auto' } }, expected: 'auto' },
  { project: { providerPermissions: { codex: 'full' } }, global: { providerPermissions: { codex: 'auto' } }, expected: 'full' },
  { project: { permission: 'full', providerPermissions: { claude: 'auto' } }, global: {}, expected: 'full' },
])('resolves manager permission from provider overrides before shared defaults: %j', ({ project, global, expected }) => {
  doubles.project.mockReturnValue({ manager: project });
  doubles.global.mockReturnValue({ manager: global });
  expect(resolveManagerConfig('/project', 'codex').permission).toBe(expected);
  expect(doubles.project).toHaveBeenCalledWith('/project');
});
it.each(['claude', 'claude-sdk'] as const)('treats both Claude permission keys as aliases for %s', (provider) => {
  const alias = provider === 'claude' ? 'claude-sdk' : 'claude';
  doubles.global.mockReturnValue({ manager: { permission: 'full', providerPermissions: { [alias]: 'auto' } } });
  expect(resolveManagerConfig('/project', provider).permission).toBe('auto');
  doubles.project.mockReturnValue({ manager: { providerPermissions: { [provider]: 'full' } } });
  expect(resolveManagerConfig('/project', provider).permission).toBe('full');
  doubles.project.mockReturnValue({ manager: { providerPermissions: { [alias]: 'full' } } });
  doubles.global.mockReturnValue({ manager: { providerPermissions: { [provider]: 'auto' } } });
  expect(resolveManagerConfig('/project', provider).permission).toBe('full');
  doubles.project.mockReturnValue({ manager: { providerPermissions: { [provider]: 'auto', [alias]: 'full' } } });
  expect(resolveManagerConfig('/project', provider).permission).toBe('auto');
});
it.each(['auto', 'full'])('accepts manager permission %s at both scopes', (permission) => {
  for (const schema of [ProjectConfigSchema, GlobalConfigSchema]) {
    expect(schema.parse({ manager: { permission, provider_permissions: { claude: permission, codex: permission } } }).manager)
      .toMatchObject({ permission, provider_permissions: { claude: permission, codex: permission } });
  }
});
it.each(['edit', 'readonly', 'AUTO', '', ' ', null, 1, true, {}])('rejects invalid manager permission %j at both scopes', (permission) => {
  for (const schema of [ProjectConfigSchema, GlobalConfigSchema]) {
    expect(schema.safeParse({ manager: { permission } }).success).toBe(false);
    expect(schema.safeParse({ manager: { provider_permissions: { codex: permission } } }).success).toBe(false);
  }
});
it.each([null, 'auto', ['auto']])('rejects invalid provider permissions map %j', (provider_permissions) => {
  for (const schema of [ProjectConfigSchema, GlobalConfigSchema]) {
    expect(schema.safeParse({ manager: { provider_permissions } }).success).toBe(false);
  }
});
it.each([1, 60, 900, 1800])('accepts manager patrol interval %s in seconds', (patrol_interval) => {
  expect(ProjectConfigSchema.safeParse({ manager: { patrol_interval } }).success).toBe(true);
  expect(GlobalConfigSchema.safeParse({ manager: { patrol_interval } }).success).toBe(true);
});
it.each([0, -1, 0.5, '1800', null, Number.POSITIVE_INFINITY])('rejects invalid manager patrol interval %s', (patrol_interval) => {
  expect(ProjectConfigSchema.safeParse({ manager: { patrol_interval } }).success).toBe(false);
  expect(GlobalConfigSchema.safeParse({ manager: { patrol_interval } }).success).toBe(false);
});
it.each([0, 600, 900, -1, 0.5, '600'])('ignores removed director patrol setting %s', (patrol_interval) => {
  expect(GlobalConfigSchema.safeParse({ director: { patrol_interval } }).success).toBe(true);
});
it('resolves project auto run before the global setting', () => {
  doubles.project.mockReturnValue({ manager: { autoRun: false } });
  doubles.global.mockReturnValue({ manager: { autoRun: true } });
  expect(resolveManagerConfig('/project')).toMatchObject({ autoRun: false, mainMerge: 'approve' });
  doubles.project.mockReturnValue({});
  expect(resolveManagerConfig('/project')).toMatchObject({ autoRun: true, mainMerge: 'approve' });
});
it.each(['auto', 'approve', 'branch', 'local'])('uses repository main merge mode %s', (mainMerge) => {
  doubles.project.mockReturnValue({ manager: { mainMerge } });
  expect(resolveManagerConfig('/project')).toMatchObject({ mainMerge });
});
it.each([
  { project: 'branch', global: 'local', expected: 'branch' },
  { project: undefined, global: 'local', expected: 'local' },
  { project: undefined, global: 'branch', expected: 'branch' },
  { project: undefined, global: 'auto', expected: 'auto' },
  { project: 'approve', global: 'branch', expected: 'approve' },
  { project: undefined, global: undefined, expected: 'approve' },
])('resolves main merge from project $project and global $global as $expected', ({ project, global, expected }) => {
  // 他の manager 項目だけがある設定でも、main_merge の指定なしとして扱う。
  doubles.project.mockReturnValue({ manager: { autoRun: false, ...(project === undefined ? {} : { mainMerge: project }) } });
  doubles.global.mockReturnValue({ manager: { autoRun: true, ...(global === undefined ? {} : { mainMerge: global }) } });
  expect(resolveManagerConfig('/project')).toMatchObject({ mainMerge: expected, autoRun: false });
});
it.each(['approve', 'auto', 'branch', 'local'])('accepts main_merge=%s at both scopes', (main_merge) => {
  for (const schema of [ProjectConfigSchema, GlobalConfigSchema]) {
    expect(schema.parse({ manager: { main_merge } }).manager).toMatchObject({ main_merge });
  }
});
it.each(['merge', 'Branch', '', null, true])('rejects invalid main_merge=%j at both scopes on the value itself', (main_merge) => {
  for (const schema of [ProjectConfigSchema, GlobalConfigSchema]) {
    const parsed = schema.safeParse({ manager: { main_merge } });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.map((issue) => issue.path)).toContainEqual(['manager', 'main_merge']);
  }
});

const notificationKinds = ['question', 'awaiting_merge', 'completed', 'progress', 'blocked', 'custom'] as const;

it('enables every manager notification kind when configuration is omitted', () => {
  expect(resolveManagerConfig('/project')).toMatchObject({
    notifications: Object.fromEntries(notificationKinds.map((kind) => [kind, true])),
  });
});

it.each(notificationKinds)('resolves %s independently without disabling other notification kinds', (kind) => {
  doubles.global.mockReturnValue({ manager: { notifications: { [kind]: false } } });
  expect(resolveManagerConfig('/project')).toMatchObject({
    notifications: Object.fromEntries(notificationKinds.map((candidate) => [candidate, candidate !== kind])),
  });

  doubles.project.mockReturnValue({ manager: { notifications: { [kind]: true } } });
  expect(resolveManagerConfig('/project')).toMatchObject({
    notifications: Object.fromEntries(notificationKinds.map((candidate) => [candidate, true])),
  });
});

it.each(notificationKinds)('prioritizes explicit project false over global true for %s only', (kind) => {
  const enabled = Object.fromEntries(notificationKinds.map((candidate) => [candidate, true]));
  doubles.global.mockReturnValue({ manager: { notifications: enabled } });
  doubles.project.mockReturnValue({ manager: { notifications: { [kind]: false } } });

  expect(resolveManagerConfig('/project').notifications).toEqual({ ...enabled, [kind]: false });

  doubles.project.mockReturnValue({ manager: { notifications: { [kind]: true } } });
  expect(resolveManagerConfig('/project').notifications).toEqual(enabled);
});

it.each([[], ['private'], null, 'private', [42]])('ignores deprecated sensitive_paths: %j', (sensitive_paths) => {
  expect(ProjectConfigSchema.safeParse({ manager: { sensitive_paths } }).success).toBe(true);
  expect(GlobalConfigSchema.safeParse({ manager: { sensitive_paths } }).success).toBe(true);
  doubles.global.mockReturnValue({ manager: { sensitivePaths: ['global'] } });
  doubles.project.mockReturnValue({ manager: { sensitivePaths: ['project'] } });
  expect(resolveManagerConfig('/project')).not.toHaveProperty('sensitivePaths');
});

it('accepts a repository Slack channel without an allowlist', () => {
  const slack = { channel_id: 'C0123' };

  expect(ProjectConfigSchema.parse({ manager: { slack } })).toMatchObject({ manager: { slack } });
});

it.each([
  { channel_id: 123, allowed_user_ids: ['U0AAA'] },
  { channel_id: 'C0123', allowed_user_ids: 'U0AAA' },
  { channel_id: 'C0123', allowed_user_ids: [123] },
  { channel_id: ' ' },
  { allowed_user_ids: ['U0AAA'] },
])('rejects invalid repository Slack settings: %j', (slack) => {
  expect(ProjectConfigSchema.safeParse({ manager: { slack } }).success).toBe(false);
});

it.each(['app_token', 'bot_token'])('rejects %s in repository Slack settings', (key) => {
  const slack = { channel_id: 'C0123', [key]: 'environment-only' };

  expect(ProjectConfigSchema.safeParse({ manager: { slack } }).success).toBe(false);
});

it('keeps the Manager Slack channel specific to repository configuration', () => {
  const slack = { channel_id: 'C0123', allowed_user_ids: ['U0AAA'] };

  expect(GlobalConfigSchema.safeParse({ manager: { slack } }).success).toBe(false);
});

it.each([{ allowed_user_ids: ['U_ALLOWED'] }, { allowed_user_ids: [] }])('rejects a repository allowlist %j with the global migration destination', ({ allowed_user_ids }) => {
  const parsed = ProjectConfigSchema.safeParse({ manager: { slack: { channel_id: 'C_REPO', allowed_user_ids } } });
  expect(parsed.success).toBe(false);
  if (parsed.success) throw new Error('Expected a repository configuration error');
  expect(parsed.error.message).toContain('~/.takt/config.yaml');
  expect(parsed.error.message).toContain('manager.slack.allowed_user_ids');
});

it.each([{ allowed_user_ids: ['U_ALLOWED'] }, { allowed_user_ids: [] }, {}])('accepts global Manager Slack authorization %j', (slack) => {
  expect(GlobalConfigSchema.parse({ manager: { slack } })).toMatchObject({ manager: { slack } });
});

it.each([{ allowed_user_ids: null }, { allowed_user_ids: 'U_ALLOWED' }, { allowed_user_ids: [123] }, { allowed_user_ids: [' '] }])('rejects an invalid global Manager allowlist %j', ({ allowed_user_ids }) => {
  expect(GlobalConfigSchema.safeParse({ manager: { slack: { allowed_user_ids } } }).success).toBe(false);
});

it.each(['channel_id', 'app_token', 'bot_token', 'unknown'])('rejects %s in global Manager Slack settings', (key) => {
  expect(GlobalConfigSchema.safeParse({ manager: { slack: { allowed_user_ids: ['U_ALLOWED'], [key]: 'value' } } }).success).toBe(false);
});

it.each([{ allowedUserIds: ['U0AAA', 'U0BBB'] }, { allowedUserIds: [] }])('accepts director Slack settings in global configuration with users $allowedUserIds', ({ allowedUserIds }) => {
  const slack = { channel_id: 'C0DIR', allowed_user_ids: allowedUserIds };
  const input = { director: { slack } };
  expect(GlobalConfigSchema.parse(input)).toMatchObject(input);
  expect(ProjectConfigSchema.safeParse(input).success).toBe(false);
});

it.each([
  null,
  { channel_id: 123, allowed_user_ids: ['U0AAA'] },
  { channel_id: 'C0DIR', allowed_user_ids: 'U0AAA' },
  { channel_id: 'C0DIR', allowed_user_ids: [123] },
  { channel_id: 'C0DIR' },
  { allowed_user_ids: ['U0AAA'] },
  { channel_id: ' ', allowed_user_ids: ['U0AAA'] },
  { channel_id: 'C0DIR', allowed_user_ids: [' '] },
])('rejects invalid director Slack settings %j', (slack) => {
  expect(GlobalConfigSchema.safeParse({ director: { slack } }).success).toBe(false);
});

it.each(['app_token', 'bot_token', 'unknown'])('rejects the unknown director Slack key %s', (key) => {
  const slack = { channel_id: 'C0DIR', allowed_user_ids: ['U0AAA'], [key]: 'environment-only' };
  expect(GlobalConfigSchema.safeParse({ director: { slack } }).success).toBe(false);
});

it('resolves director Slack from the already loaded global configuration', () => {
  const slack = { channelId: 'C0DIR', allowedUserIds: ['U0AAA'] };
  const config = { language: 'en' as const, autoFetch: true, director: { slack } };
  expect(resolveDirectorConfig(config)).toMatchObject({ slack });
  expect(resolveDirectorConfig({ language: 'en', autoFetch: true })).not.toHaveProperty('slack.channelId');
  expect(doubles.global).not.toHaveBeenCalled();
  expect(doubles.project).not.toHaveBeenCalled();
});

it('serializes manager patrol configuration while leaving director patrol disabled', async () => {
  const { serializeGlobalConfig } = await import('../infra/config/global/globalConfigSerializer.js');
  const slack = { channelId: 'C0DIR', allowedUserIds: ['U0AAA'] };
  const serialized = serializeGlobalConfig({ language: 'en', autoFetch: true, director: { slack }, manager: { autoRun: false, preserveGoalWorktree: true, patrolInterval: 1800 } });
  const parsed = GlobalConfigSchema.parse(serialized);
  expect(parsed.director).toEqual({ slack: { channel_id: 'C0DIR', allowed_user_ids: ['U0AAA'] } });
  expect(parsed.manager).toMatchObject({ auto_run: false, preserve_goal_worktree: true });
  expect(parsed.manager).toHaveProperty('patrol_interval', 1800);
  expect(parsed.director).not.toHaveProperty('patrol_interval');
});
it.each([2000, 1, 2147483647])('accepts refresh_interval_ms=%s at both scopes', (refresh_interval_ms) => {
  for (const schema of [ProjectConfigSchema, GlobalConfigSchema]) {
    expect(schema.parse({ manager: { refresh_interval_ms } }).manager?.refresh_interval_ms).toBe(refresh_interval_ms);
  }
});
it.each([0, -100, 1.5, 2147483648, '2000', null])('rejects invalid refresh_interval_ms=%j at both scopes', (refresh_interval_ms) => {
  for (const schema of [ProjectConfigSchema, GlobalConfigSchema]) {
    expect(schema.safeParse({ manager: { refresh_interval_ms } }).success).toBe(false);
  }
});
it('resolves the manager refresh interval with project before global and a 500ms default', () => {
  expect(resolveManagerConfig('/project').refreshIntervalMs).toBe(500);
  doubles.global.mockReturnValue({ manager: { refreshIntervalMs: 2000 } });
  expect(resolveManagerConfig('/project').refreshIntervalMs).toBe(2000);
  doubles.project.mockReturnValue({ manager: { refreshIntervalMs: 3000 } });
  expect(resolveManagerConfig('/project').refreshIntervalMs).toBe(3000);
});

it('enables final review only on opt-in and replaces the global review with project settings', () => {
  expect(resolveManagerConfig('/project').finalReview?.enabled).toBeFalsy();
  const finalReview = { enabled: true, persona: 'reviewer', instruction: 'check', policy: ['review'], knowledge: ['architecture'] };
  doubles.global.mockReturnValue({ manager: { finalReview } });
  expect(resolveManagerConfig('/project').finalReview).toEqual(finalReview);
  doubles.project.mockReturnValue({ manager: { finalReview: { enabled: false } } });
  expect(resolveManagerConfig('/project').finalReview).toEqual({ enabled: false });
});

it.each([{ enabled: 'false' }, { enabled: true, instruction: ' ' }, { enabled: true, policy: [''] },
  { enabled: true, model: 'wrong-layer' }])('rejects malformed manager final review %j at both scopes', (final_review) => {
  for (const schema of [ProjectConfigSchema, GlobalConfigSchema]) {
    expect(schema.safeParse({ manager: { final_review } }).success).toBe(false);
  }
});
