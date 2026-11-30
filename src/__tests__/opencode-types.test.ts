/**
 * Tests for OpenCode type definitions and permission mapping
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import * as fileSystem from 'node:fs';
import { afterEach, describe, it, expect, vi } from 'vitest';
vi.mock('node:fs', async (load) => {
  const actual = await load<typeof import('node:fs')>();
  return { ...actual, realpathSync: vi.fn(actual.realpathSync) };
});
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import {
  buildOpenCodePermissionRuleset,
  buildOpenCodePromptTools,
  buildOpenCodeSessionPermission,
  mapToOpenCodePermissionReply,
  OPEN_CODE_MANAGED_TOOL_IDS,
  resolveOpenCodePermissionReply,
} from '../infra/opencode/types.js';
import { toOpenCodeMcpServerPermission, toOpenCodeMcpToolName } from '../infra/opencode/allowedTools.js';
import { toV2Tools } from '../infra/opencode/v2-contract.js';
import {
  buildOpenCodeV1ExternalDirectoryPermissions,
  buildOpenCodeV2ExternalDirectoryRules,
  normalizeOpenCodeExternalDirectories,
  normalizeOpenCodeWorkspaceDirectories,
  isOpenCodeExternalDirectoryRequestAllowed,
  isOpenCodePathWithinDirectories,
} from '../infra/opencode/external-directories.js';

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories) {
    rmSync(directory, { recursive: true, force: true });
  }
  temporaryDirectories.length = 0;
});

function createExternalContextDirectories() {
  const root = mkdtempSync(join(tmpdir(), 'takt-opencode-permissions-'));
  temporaryDirectories.push(root);
  const realRunDirectory = join(root, 'real-run');
  const linkedRunDirectory = join(root, 'run-link');
  mkdirSync(join(realRunDirectory, 'context'), { recursive: true });
  symlinkSync(realRunDirectory, linkedRunDirectory, 'dir');
  return {
    contextDirectory: join(linkedRunDirectory, 'context'),
    canonicalContextDirectory: realpathSync(join(realRunDirectory, 'context')),
  };
}

describe('mapToOpenCodePermissionReply', () => {
  it('should map readonly to reject', () => {
    expect(mapToOpenCodePermissionReply('readonly')).toBe('reject');
  });

  it('should map edit to once', () => {
    expect(mapToOpenCodePermissionReply('edit')).toBe('once');
  });

  it('should map full to always', () => {
    expect(mapToOpenCodePermissionReply('full')).toBe('always');
  });
});

describe('resolveOpenCodePermissionReply', () => {
  it('should keep readonly tool permissions rejected', () => {
    expect(resolveOpenCodePermissionReply('readonly', 'bash')).toBe('reject');
  });

  it('should allow OpenCode doom loop continuation once even in readonly mode', () => {
    expect(resolveOpenCodePermissionReply('readonly', 'doom_loop')).toBe('once');
  });

  it('should allow OpenCode doom loop continuation once in edit mode', () => {
    expect(resolveOpenCodePermissionReply('edit', 'doom_loop')).toBe('once');
  });

  it('should allow OpenCode doom loop continuation once in full mode', () => {
    expect(resolveOpenCodePermissionReply('full', 'doom_loop')).toBe('once');
  });

  it('should allow OpenCode doom loop continuation before applying allowed tools ruleset', () => {
    expect(resolveOpenCodePermissionReply('readonly', 'doom_loop', [
      { permission: 'read', pattern: '**', action: 'deny' },
    ])).toBe('once');
  });

  it('should default to once when permission mode is not configured', () => {
    expect(resolveOpenCodePermissionReply(undefined, 'bash')).toBe('once');
  });

  it('should reject unknown permissions in edit mode', () => {
    expect(resolveOpenCodePermissionReply('edit', 'mcp__github__search')).toBe('reject');
  });

  it('should reject unknown permissions in full mode', () => {
    expect(resolveOpenCodePermissionReply('full', 'mcp__github__search')).toBe('reject');
  });

  it('should allow trusted normalized task-state MCP permissions when supplied separately', () => {
    const allowedMcpTools = ['takt_takt_list_tasks', 'takt_takt_get_run'];
    const ruleset = buildOpenCodePermissionRuleset(undefined, undefined, ['Read'], allowedMcpTools);

    expect(resolveOpenCodePermissionReply(undefined, 'takt_takt_get_run', ruleset)).toBe('once');
    expect(resolveOpenCodePermissionReply(undefined, 'mcp__github__search', ruleset)).toBe('reject');
    expect(buildOpenCodePromptTools(undefined, undefined, ['Read'], allowedMcpTools)).toMatchObject({
      takt_takt_list_tasks: true,
      takt_takt_get_run: true,
    });
  });

  it('should keep known full mode permissions always allowed', () => {
    expect(resolveOpenCodePermissionReply('full', 'bash')).toBe('always');
  });
});

describe('OpenCode permissions', () => {
  it.each(['backlog', 'takt-full', 'backlog__main', 'queue_'])(
    'allows every tool of the assigned server %s while denying other MCP tools', (server) => {
      const permission = toOpenCodeMcpServerPermission(server);
      expect(permission).toBe(`${server}_*`);
      const rules = buildOpenCodePermissionRuleset(undefined, undefined, ['Read'], [permission]);
      for (const name of ['get_issue', 'add_issue', 'takt_enqueue_goal_task']) {
        expect(resolveOpenCodePermissionReply(undefined, `${server}_${name}`, rules)).toBe('once');
      }
      for (const name of ['other_get_issue', 'takt_takt_enqueue_goal_task', `${server}x_get_issue`, `${server}-other_get_issue`, server]) {
        expect(resolveOpenCodePermissionReply(undefined, name, rules)).toBe('reject');
      }
      const tools = buildOpenCodePromptTools(undefined, undefined, ['Read'], [permission]);
      expect(tools[permission]).toBe(true);
      expect(toV2Tools(tools)[permission]).toBe(true);
    },
  );
  it.each([
    { assigned: 'backlog__main', unassignedTool: 'backlog_get_issue' },
    { assigned: 'queue_', unassignedTool: 'queue_get_issue' },
  ])('does not let the server-wide permission of $assigned cover the tool $unassignedTool of a similarly named server', ({ assigned, unassignedTool }) => {
    const rules = buildOpenCodePermissionRuleset(undefined, undefined, ['Read'], [toOpenCodeMcpServerPermission(assigned)]);
    expect(resolveOpenCodePermissionReply(undefined, unassignedTool, rules)).toBe('reject');
  });
  it('normalizes characters OpenCode does not keep in a server name the same way as in MCP tool names', () => {
    expect(toOpenCodeMcpServerPermission('github.com')).toBe('github_com_*');
  });
  it('limits strict session, prompt and permission replies to read and the named MCP tools', () => {
    const mcpTools = ['takt_create_goal', 'takt_list_goals', 'takt_get_goal', 'takt_list_tasks', 'takt_get_run'].map((name) => `takt_${name}`);
    const strictTools = ['Read', ...mcpTools];
    const tools = buildOpenCodePromptTools('readonly', false, ['Read'], mcpTools, strictTools);
    expect(Object.keys(tools).filter((name) => tools[name]).sort()).toEqual(['read', ...mcpTools].sort());
    expect(tools['*']).toBe(false);
    const rules = buildOpenCodeSessionPermission('readonly', false, ['Read'], mcpTools, strictTools);
    for (const permission of ['read', ...mcpTools]) expect(resolveOpenCodePermissionReply('readonly', permission, rules)).toBe('once');
    for (const permission of ['write', 'edit', 'patch', 'bash', 'shell', 'websearch', 'webfetch', 'skill', 'list', 'takt_extra']) {
      expect(resolveOpenCodePermissionReply('readonly', permission, rules)).toBe('reject');
    }
    for (const removed of mcpTools) {
      const remaining = mcpTools.filter((name) => name !== removed);
      expect(buildOpenCodePromptTools('readonly', false, ['Read'], remaining, strictTools)[removed]).toBeUndefined();
      expect(resolveOpenCodePermissionReply('readonly', removed, buildOpenCodeSessionPermission('readonly', false, ['Read'], remaining, strictTools))).toBe('reject');
    }
  });
  it('should normalize common MCP task-state tool names for OpenCode', () => {
    expect(toOpenCodeMcpToolName('mcp__takt__takt_get_run')).toBe('takt_takt_get_run');
    expect(toOpenCodeMcpToolName('mcp__takt__takt_list_tasks')).toBe('takt_takt_list_tasks');
    expect(toOpenCodeMcpToolName('mcp__github__search')).toBe('github_search');
    expect(toOpenCodeMcpToolName('takt_takt_get_run')).toBeUndefined();
  });

  it.each([
    ['mcp__takt_mgr_session__takt_get_run', 'takt_mgr_session_takt_get_run'],
    ['mcp__takt-mgr_session__get-run', 'takt-mgr_session_get-run'],
    ['mcp__github.com__search', 'github_com_search'],
  ])('should preserve underscores and hyphens and normalize the server in %s', (input, expected) => {
    expect(toOpenCodeMcpToolName(input)).toBe(expected);
  });

  it.each([
    'mcp__takt__mgr__get_run',
    'mcp__takt__get__run',
    'mcp__takt___get_run',
    'mcp____get_run',
    'mcp__takt__',
    'mcp__takt__*',
  ])('should reject ambiguous or invalid MCP names: %s', (tool) => {
    expect(toOpenCodeMcpToolName(tool)).toBeUndefined();
  });

  it('should build ruleset for edit mode', () => {
    const ruleset = buildOpenCodePermissionRuleset('edit');
    expect(ruleset.length).toBeGreaterThan(0);
    expect(ruleset.find((rule) => rule.permission === 'edit')).toEqual({
      permission: 'edit',
      pattern: '**',
      action: 'allow',
    });
    expect(ruleset.find((rule) => rule.permission === 'question')).toEqual({
      permission: 'question',
      pattern: '**',
      action: 'deny',
    });
  });

  it('should build ruleset for readonly mode with read-only tools allowed', () => {
    const ruleset = buildOpenCodePermissionRuleset('readonly');
    expect(ruleset.find((rule) => rule.permission === 'read')).toEqual({
      permission: 'read',
      pattern: '**',
      action: 'allow',
    });
    expect(ruleset.find((rule) => rule.permission === 'glob')?.action).toBe('allow');
    expect(ruleset.find((rule) => rule.permission === 'grep')?.action).toBe('allow');
    expect(ruleset.find((rule) => rule.permission === 'edit')?.action).toBe('deny');
    expect(ruleset.find((rule) => rule.permission === 'write')?.action).toBe('deny');
    expect(ruleset.find((rule) => rule.permission === 'bash')?.action).toBe('deny');
    expect(ruleset.find((rule) => rule.permission === 'task')?.action).toBe('deny');
    expect(ruleset.find((rule) => rule.permission === 'todowrite')?.action).toBe('deny');
    expect(ruleset.find((rule) => rule.permission === 'question')?.action).toBe('deny');
  });

  it('should build todowrite permissions for each permission mode', () => {
    expect(buildOpenCodePermissionRuleset('readonly')
      .find((rule) => rule.permission === 'todowrite')?.action).toBe('deny');
    expect(buildOpenCodePermissionRuleset('edit')
      .find((rule) => rule.permission === 'todowrite')?.action).toBe('allow');
    expect(buildOpenCodePermissionRuleset(undefined)
      .find((rule) => rule.permission === 'todowrite')?.action).toBe('ask');
  });

  it('should keep full mode without tool or network overrides as allow all', () => {
    expect(buildOpenCodePermissionRuleset('full')).toEqual([
      { permission: '*', pattern: '*', action: 'allow' },
    ]);
  });

  it('should force allow web tools when networkAccess=true', () => {
    const ruleset = buildOpenCodePermissionRuleset('readonly', true);
    expect(ruleset.find((rule) => rule.permission === 'webfetch')?.action).toBe('allow');
    expect(ruleset.find((rule) => rule.permission === 'websearch')?.action).toBe('allow');
    expect(ruleset.find((rule) => rule.permission === 'read')?.action).toBe('allow');
    expect(ruleset.find((rule) => rule.permission === 'edit')?.action).toBe('deny');
  });

  it('should force deny web tools when networkAccess=false', () => {
    const ruleset = buildOpenCodePermissionRuleset('full', false);
    expect(ruleset.find((rule) => rule.permission === 'webfetch')?.action).toBe('deny');
    expect(ruleset.find((rule) => rule.permission === 'websearch')?.action).toBe('deny');
  });

  it('should build an explicit whitelist ruleset when allowed tools are provided', () => {
    const ruleset = buildOpenCodePermissionRuleset('full', true, [
      'Read',
      'Write',
      'apply_patch',
      'TodoWrite',
      'todo_write',
      'todowrite',
      'Bash',
      'mcp__github__search',
    ]);

    expect(ruleset).toEqual([
      { permission: '*', pattern: '*', action: 'deny' },
      { permission: 'read', pattern: '*', action: 'allow' },
      { permission: 'edit', pattern: '*', action: 'allow' },
      { permission: 'todowrite', pattern: '*', action: 'allow' },
      { permission: 'bash', pattern: '*', action: 'allow' },
    ]);
  });

  it('should default-deny unknown allowed tools in edit mode', () => {
    const ruleset = buildOpenCodePermissionRuleset('edit', undefined, [
      'Read',
      'mcp__github__search',
    ]);

    expect(ruleset).toEqual([
      { permission: '*', pattern: '*', action: 'deny' },
      { permission: 'read', pattern: '*', action: 'allow' },
    ]);
  });

  it('should keep readonly mode from widening to explicitly whitelisted edit tools but allow bash', () => {
    const ruleset = buildOpenCodePermissionRuleset('readonly', undefined, [
      'Read',
      'Bash',
      'Edit',
    ]);

    expect(ruleset).toEqual([
      { permission: '*', pattern: '*', action: 'deny' },
      { permission: 'read', pattern: '*', action: 'allow' },
      { permission: 'bash', pattern: '*', action: 'allow' },
    ]);
  });

  it('should allow whitelisted tools when permission mode is not set', () => {
    const ruleset = buildOpenCodePermissionRuleset(undefined, undefined, [
      'Read',
      'Bash',
    ]);

    expect(ruleset).toEqual([
      { permission: '*', pattern: '*', action: 'deny' },
      { permission: 'read', pattern: '*', action: 'allow' },
      { permission: 'bash', pattern: '*', action: 'allow' },
    ]);
  });

  it('should reject wildcard allowed tools', () => {
    expect(() => buildOpenCodePermissionRuleset('full', false, ['*']))
      .toThrow('OpenCode allowedTools does not accept wildcard permission: *');
  });

  it('should keep readonly mode from widening to custom allowed permissions', () => {
    const ruleset = buildOpenCodePermissionRuleset('readonly', undefined, [
      'Read',
      'mcp__github__search',
    ]);

    expect(ruleset).toEqual([
      { permission: '*', pattern: '*', action: 'deny' },
      { permission: 'read', pattern: '*', action: 'allow' },
    ]);
  });

  it('should treat an explicit empty allowed tools list as wildcard deny', () => {
    const ruleset = buildOpenCodePermissionRuleset('edit', undefined, []);

    expect(ruleset).toEqual([
      { permission: '*', pattern: '*', action: 'deny' },
    ]);
  });

  it('should not widen a whitelist when network access is enabled', () => {
    const ruleset = buildOpenCodePermissionRuleset('readonly', true, ['Read']);

    expect(ruleset).toEqual([
      { permission: '*', pattern: '*', action: 'deny' },
      { permission: 'read', pattern: '*', action: 'allow' },
    ]);
  });

  it('should remove web tools from a whitelist when network access is disabled', () => {
    const ruleset = buildOpenCodePermissionRuleset('full', false, [
      'Read',
      'WebSearch',
      'WebFetch',
    ]);

    expect(ruleset).toEqual([
      { permission: '*', pattern: '*', action: 'deny' },
      { permission: 'read', pattern: '*', action: 'allow' },
    ]);
  });
});

describe('buildOpenCodeSessionPermission', () => {
  it('relaxes edit/write denies so later phases can write on the shared session', () => {
    const rules = buildOpenCodeSessionPermission('readonly');
    const byPermission = new Map(rules.map((r) => [r.permission, r.action]));
    expect(byPermission.get('edit')).toBe('allow');
    expect(byPermission.get('write')).toBe('allow');
    expect(byPermission.get('read')).toBe('allow');
    expect(byPermission.get('bash')).toBe('deny');
  });

  it('appends edit/write allows to an allowlist ruleset that lacks them', () => {
    const rules = buildOpenCodeSessionPermission('full', undefined, ['Read', 'Bash']);
    expect(rules).toContainEqual({ permission: 'edit', pattern: '*', action: 'allow' });
    expect(rules).toContainEqual({ permission: 'write', pattern: '*', action: 'allow' });
    expect(rules).toContainEqual({ permission: '*', pattern: '*', action: 'deny' });
  });

  it('keeps non-edit rules untouched', () => {
    const rules = buildOpenCodeSessionPermission('edit');
    const byPermission = new Map(rules.map((r) => [r.permission, r.action]));
    expect(byPermission.get('question')).toBe('deny');
    expect(byPermission.get('bash')).toBe('allow');
  });

  it('preserves ask rules so the per-phase auto-reply keeps deciding them', () => {
    const rules = buildOpenCodeSessionPermission(undefined);
    const byPermission = new Map(rules.map((r) => [r.permission, r.action]));
    expect(byPermission.get('edit')).toBe('ask');
    expect(byPermission.get('read')).toBe('ask');
  });

  it('denies external directory access at session scope', () => {
    for (const rules of [
      buildOpenCodeSessionPermission('readonly'),
      buildOpenCodeSessionPermission('full', undefined, ['Read', 'Write']),
    ]) {
      expect(rules).toContainEqual({ permission: 'external_directory', pattern: '*', action: 'deny' });
    }
  });

  it('allows only the selected external context without denying edits in v1 session rules', () => {
    const { contextDirectory, canonicalContextDirectory } = createExternalContextDirectories();
    const rules = buildOpenCodeSessionPermission(
      'edit', undefined, undefined, undefined, undefined, [contextDirectory],
    );

    expect(rules.slice(-2)).toEqual([
      { permission: 'external_directory', pattern: '*', action: 'deny' },
      { permission: 'external_directory', pattern: join(canonicalContextDirectory, '*'), action: 'allow' },
    ]);
    expect(rules.some((rule) => rule.permission === 'edit' && rule.action === 'deny')).toBe(false);
  });
});

describe('OpenCode external directory rules', () => {
  it.each(['clone*', 'clone?'])('checks literal read-only paths and symlink escapes (%s)', (name) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'takt-clone-path-')));
    temporaryDirectories.push(root);
    const clone = join(root, name);
    const outside = join(root, 'outside');
    mkdirSync(clone); mkdirSync(outside);
    symlinkSync(outside, join(clone, 'escape'), 'dir');
    expect(isOpenCodePathWithinDirectories(join(clone, 'new', 'report.md'), [clone])).toBe(true);
    expect(isOpenCodePathWithinDirectories(join(outside, 'report.md'), [clone])).toBe(false);
    expect(isOpenCodePathWithinDirectories(join(clone, 'escape', 'report.md'), [clone])).toBe(false);
  });

  it('retains filesystem roots for workspace access while rejecting them for context access', () => {
    const root = realpathSync(parse(tmpdir()).root);
    expect(normalizeOpenCodeWorkspaceDirectories([root, root])).toEqual([root]);
    expect(() => normalizeOpenCodeExternalDirectories([root])).toThrow();
  });

  it('authorizes descendants of a registered filesystem root while rejecting them outside other roots', () => {
    const { canonicalContextDirectory } = createExternalContextDirectories();
    const root = parse(canonicalContextDirectory).root;
    const resources = [join(canonicalContextDirectory, '*'), join(canonicalContextDirectory, 'new', 'nested', '*')];
    const other = join(canonicalContextDirectory, 'other');
    mkdirSync(other);
    expect(isOpenCodeExternalDirectoryRequestAllowed(resources, [root])).toBe(true);
    expect(isOpenCodeExternalDirectoryRequestAllowed(resources, [other])).toBe(false);
  });

  it('interprets a root directory request without losing its path separator', () => {
    const { canonicalContextDirectory } = createExternalContextDirectories();
    const root = parse(canonicalContextDirectory).root;
    const resources = [join(root, '*')];
    expect(isOpenCodeExternalDirectoryRequestAllowed(resources, [root])).toBe(true);
    expect(isOpenCodeExternalDirectoryRequestAllowed(resources, [canonicalContextDirectory])).toBe(false);
  });

  it('propagates unexpected filesystem errors during request authorization', () => {
    const error = Object.assign(new Error('I/O failed'), { code: 'EIO' });
    vi.mocked(fileSystem.realpathSync).mockImplementationOnce(() => { throw error; });
    expect(() => isOpenCodeExternalDirectoryRequestAllowed(['/registered/*'], ['/registered'])).toThrow(error);
  });
  it('rejects external directory requests below a regular file', () => {
    const root = mkdtempSync(join(tmpdir(), 'takt-workspace-not-directory-'));
    temporaryDirectories.push(root);
    const file = join(root, 'file.txt');
    writeFileSync(file, '');
    expect(isOpenCodeExternalDirectoryRequestAllowed([join(file, 'sub', '*')], [root])).toBe(false);
  });
  it.each(['api*', 'api?'])('authorizes literal workspace roots and new descendants while rejecting lookalikes (%s)', (name) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'takt-workspace-literal-')));
    temporaryDirectories.push(root);
    const registered = join(root, name);
    const outside = join(root, name === 'api*' ? 'api?' : 'apix');
    mkdirSync(registered); mkdirSync(outside);
    const alias = join(root, 'alias'); symlinkSync(registered, alias, 'dir');
    const roots = normalizeOpenCodeWorkspaceDirectories([registered, alias, registered]);
    expect(roots).toEqual([registered]);
    expect(() => normalizeOpenCodeExternalDirectories([registered])).toThrow();
    expect(isOpenCodeExternalDirectoryRequestAllowed([join(registered, '*')], roots)).toBe(true);
    expect(isOpenCodeExternalDirectoryRequestAllowed([join(registered, 'new', 'nested', '*')], roots)).toBe(true);
    expect(isOpenCodeExternalDirectoryRequestAllowed([join(outside, '*')], roots)).toBe(false);
    expect(isOpenCodeExternalDirectoryRequestAllowed([join(registered, '*'), join(outside, '*')], roots)).toBe(false);
    symlinkSync(outside, join(registered, 'escape'), 'dir');
    expect(isOpenCodeExternalDirectoryRequestAllowed([join(registered, 'escape', '*')], roots)).toBe(false);
    expect(isOpenCodeExternalDirectoryRequestAllowed([join(registered, 'escape', 'new', '*')], roots)).toBe(false);
    expect(isOpenCodeExternalDirectoryRequestAllowed([], roots)).toBe(false);
    expect(isOpenCodeExternalDirectoryRequestAllowed(['**'], roots)).toBe(false);
    expect(isOpenCodeExternalDirectoryRequestAllowed([join(registered, '*')], [])).toBe(false);
  });

  it('routes even empty workspace policies to request evaluation while retaining context edits', () => {
    const { contextDirectory, canonicalContextDirectory } = createExternalContextDirectories();
    expect(buildOpenCodeV1ExternalDirectoryPermissions([contextDirectory], [])).toEqual({ external_directory: 'ask' });
    expect(buildOpenCodeV2ExternalDirectoryRules([contextDirectory], [])).toEqual([
      { action: 'external_directory', resource: '*', effect: 'ask' },
      { action: 'edit', resource: join(canonicalContextDirectory, '*'), effect: 'deny' },
    ]);
    expect(buildOpenCodeSessionPermission('full', undefined, undefined, undefined, undefined, [contextDirectory], [])
      .filter((rule) => rule.permission === 'external_directory')).toEqual([
      { permission: 'external_directory', pattern: '*', action: 'ask' },
    ]);
    expect(() => normalizeOpenCodeWorkspaceDirectories(['relative'])).toThrow();
  });

  it('builds v1 external permissions without an edit deny rule', () => {
    const { contextDirectory, canonicalContextDirectory } = createExternalContextDirectories();
    expect(buildOpenCodeV1ExternalDirectoryPermissions([contextDirectory])).toEqual({
      external_directory: {
        '*': 'deny',
        [join(canonicalContextDirectory, '*')]: 'allow',
      },
    });
  });

  it('builds ordered v2 external permissions with the exact directory exception', () => {
    const { contextDirectory, canonicalContextDirectory } = createExternalContextDirectories();
    expect(buildOpenCodeV2ExternalDirectoryRules([contextDirectory])).toEqual([
      { action: 'external_directory', resource: '*', effect: 'deny' },
      { action: 'external_directory', resource: join(canonicalContextDirectory, '*'), effect: 'allow' },
      { action: 'edit', resource: join(canonicalContextDirectory, '*'), effect: 'deny' },
    ]);
  });

  it('keeps configured reference directories read-only beside writable workspace directories', () => {
    const root = mkdtempSync(join(tmpdir(), 'takt-opencode-readonly-reference-'));
    temporaryDirectories.push(root);
    const workspaceDirectory = join(root, 'workspace');
    const contextDirectory = join(root, 'context');
    const readonlyDirectory = join(root, 'reference');
    mkdirSync(workspaceDirectory); mkdirSync(contextDirectory); mkdirSync(readonlyDirectory);

    expect(buildOpenCodeV1ExternalDirectoryPermissions(undefined, [workspaceDirectory], [readonlyDirectory]))
      .toEqual({ external_directory: 'ask' });
    expect(buildOpenCodeV1ExternalDirectoryPermissions(undefined, undefined, [readonlyDirectory])).toEqual({
      external_directory: { '*': 'deny', [join(readonlyDirectory, '*')]: 'allow' },
    });
    expect(buildOpenCodeSessionPermission(
      'full', undefined, undefined, undefined, undefined, undefined, [workspaceDirectory], [readonlyDirectory],
    )).toEqual(expect.arrayContaining([
      { permission: 'external_directory', pattern: '*', action: 'ask' },
      { permission: 'edit', pattern: join(readonlyDirectory, '*'), action: 'deny' },
      { permission: 'write', pattern: join(readonlyDirectory, '*'), action: 'deny' },
    ]));
    expect(buildOpenCodeV2ExternalDirectoryRules(
      [contextDirectory], [workspaceDirectory], [readonlyDirectory],
    )).toEqual([
      { action: 'external_directory', resource: '*', effect: 'ask' },
      { action: 'edit', resource: join(contextDirectory, '*'), effect: 'deny' },
      { action: 'edit', resource: join(readonlyDirectory, '*'), effect: 'deny' },
    ]);
    expect(buildOpenCodeV2ExternalDirectoryRules(undefined, undefined, [readonlyDirectory])).toEqual([
      { action: 'external_directory', resource: '*', effect: 'deny' },
      { action: 'external_directory', resource: join(readonlyDirectory, '*'), effect: 'allow' },
      { action: 'edit', resource: join(readonlyDirectory, '*'), effect: 'deny' },
    ]);
  });

  it('deduplicates and sorts directories and rejects broad or relative paths', () => {
    const root = mkdtempSync(join(tmpdir(), 'takt-opencode-directory-set-'));
    temporaryDirectories.push(root);
    const directoryA = join(root, 'a');
    const directoryB = join(root, 'b');
    const directoryBLink = join(root, 'b-link');
    mkdirSync(directoryA);
    mkdirSync(directoryB);
    symlinkSync(directoryB, directoryBLink, 'dir');
    expect(normalizeOpenCodeExternalDirectories([directoryB, directoryA, directoryB, directoryBLink]))
      .toEqual([realpathSync(directoryA), realpathSync(directoryB)]);
    expect(() => normalizeOpenCodeExternalDirectories([join(root, '*')])).toThrow(/wildcard/);
    expect(() => normalizeOpenCodeExternalDirectories(['relative/context'])).toThrow(/absolute/);
    expect(() => normalizeOpenCodeExternalDirectories([parse(root).root])).toThrow(/filesystem root/);
  });
});

describe('buildOpenCodePromptTools', () => {
  it('maps an explicit Write-only allowlist to edit-family tools only', () => {
    const tools = buildOpenCodePromptTools('edit', undefined, ['Write']);
    expect(tools).toMatchObject({
      edit: true,
      write: true,
      patch: true,
      read: false,
      glob: false,
      grep: false,
      bash: false,
      task: false,
    });
  });

  it('disables shell when read-only external directories are configured', () => {
    const tools = buildOpenCodePromptTools('full', undefined, undefined, undefined, undefined, ['/refs/api']);
    expect(tools.bash).toBe(false);
    expect(tools.read).toBe(true);
    expect(tools.write).toBe(true);
    expect(tools.edit).toBe(true);
  });

  it('disables everything for an empty allowlist', () => {
    const tools = buildOpenCodePromptTools('edit', undefined, []);
    expect(Object.values(tools).every((enabled) => enabled === false)).toBe(true);
  });

  it('mirrors the readonly permission map when no allowlist is given', () => {
    const tools = buildOpenCodePromptTools('readonly');
    expect(tools).toMatchObject({
      read: true,
      list: true,
      glob: true,
      grep: true,
      edit: false,
      write: false,
      bash: false,
      webfetch: false,
    });
  });

  it('enables the full toolset in full mode except task', () => {
    const tools = buildOpenCodePromptTools('full');
    expect(tools.task).toBe(false);
    expect(tools.edit).toBe(true);
    expect(tools.bash).toBe(true);
    expect(tools.webfetch).toBe(true);
  });

  it('applies the networkAccess override to web tools', () => {
    const tools = buildOpenCodePromptTools('full', false);
    expect(tools.webfetch).toBe(false);
    expect(tools.websearch).toBe(false);
    expect(tools.bash).toBe(true);
  });

  it('never enables the task tool even when listed', () => {
    const tools = buildOpenCodePromptTools('full', undefined, ['Task', 'Read']);
    expect(tools.task).toBe(false);
    expect(tools.read).toBe(true);
  });

  it.each([
    ['readonly mode', buildOpenCodePromptTools('readonly')],
    ['full mode', buildOpenCodePromptTools('full')],
    ['Write allowlist', buildOpenCodePromptTools('edit', undefined, ['Write'])],
    ['empty allowlist', buildOpenCodePromptTools('edit', undefined, [])],
  ])('always covers the exact managed tool id set (%s)', (_label, tools) => {
    // 固着リーク防止の契約: 毎プロンプト全キーを明示する。
    // キーが欠けると前フェーズの値がセッションに残る。
    expect(Object.keys(tools).sort()).toEqual([...OPEN_CODE_MANAGED_TOOL_IDS].sort());
  });
});
