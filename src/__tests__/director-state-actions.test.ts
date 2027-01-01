import { beforeEach, expect, it, vi } from 'vitest';
import type { CallToolResult, JSONRPCRequest, RequestId } from '@modelcontextprotocol/sdk/types.js';
import type { ZodType } from 'zod/v4';
import { createDirectorMcpServer, DIRECTOR_TOOL_ALLOWLIST } from '../features/director/mcp.js';
import { firstTextContent } from './helpers/mcp-content.js';

const doubles = vi.hoisted(() => ({
  handlers: new Map<string, (args: Record<string, unknown>) => Promise<CallToolResult>>(),
  schemas: new Map<string, ZodType>(),
  requests: new Map<RequestId, JSONRPCRequest>(),
  resolveSubject: vi.fn(), resolveManager: vi.fn(), git: vi.fn(), acquire: vi.fn(),
}));
vi.mock('@modelcontextprotocol/sdk/server/mcp.js', () => ({ McpServer: class {
  registerTool(name: string, schema: { inputSchema: ZodType }, handler: (args: Record<string, unknown>) => Promise<CallToolResult>) {
    doubles.handlers.set(name, (args) => {
      const requestId = doubles.requests.size + 1;
      doubles.requests.set(requestId, { jsonrpc: '2.0', id: requestId, method: 'tools/call', params: { name, arguments: args } });
      return (handler as (args: Record<string, unknown>, extra: { requestId: RequestId }) => Promise<CallToolResult>)(args, { requestId });
    }); doubles.schemas.set(name, schema.inputSchema);
  }
} }));
vi.mock('../features/director/notificationTarget.js', async (original) => ({
  ...await original<typeof import('../features/director/notificationTarget.js')>(), resolveDirectorNotificationSubject: doubles.resolveSubject,
}));
vi.mock('../features/director/managers.js', () => ({ resolveDirectorManager: doubles.resolveManager, listDirectorManagers: vi.fn() }));
vi.mock('../infra/task/gitRepositoryDirectory.js', () => ({ resolveGitRepositoryDirectory: doubles.git }));
vi.mock('../infra/conversations/assignmentLock.js', () => ({ acquireRepositoryAssignmentLocks: doubles.acquire }));
const timing = { attempt: 2, lockWaitMs: 123 };
beforeEach(() => { vi.resetAllMocks(); doubles.handlers.clear(); doubles.schemas.clear(); doubles.requests.clear();
  doubles.git.mockImplementation(async (path: string) => path);
  doubles.acquire.mockResolvedValue({ release: vi.fn(async () => {}), timing });
});
function fixture() {
  const actions = { setQuestionRoute: vi.fn(async () => ({})), authorizeAddManager: vi.fn<() => void>(), tellManager: vi.fn(async () => ({ kind: 'accepted', operationId: 'operation', managerId: 'manager' })),
    addManager: vi.fn(async (_repositoryDirectories: readonly string[]) => ({ managerId: `manager-${'a'.repeat(64)}` })),
    setManagerGithubAccount: vi.fn(async (managerId: string, githubAccount: string | null) => ({ managerId, githubAccount })),
    fireManager: vi.fn(async (managerId: string) => ({ managerId })),
    withdrawManagerInquiry: vi.fn(async () => ({ status: 'withdrawn' as const })), notifyHuman: vi.fn(async (message: string) => ({ id: 'notice', message })) };
  const controller = new AbortController();
  const retained: Array<() => Promise<void>> = [];
  createDirectorMcpServer('/config', actions, controller.signal, {
    bind: (_server, signal, prepare) => ({ run: async (id, action) => {
      signal.throwIfAborted(); await prepare([doubles.requests.get(id)!], signal, async (_key, acquire) => { retained.push(await acquire()); });
      signal.throwIfAborted(); return action(signal);
    } }),
  });
  return { actions, controller, retained };
}
it.each(['human', 'director'] as const)('sends %s messages through the state action and returns durable acceptance', async (origin) => {
  const f = fixture();
  const result = await doubles.handlers.get('takt_tell_manager')!({ managerId: 'manager', text: 'message', origin });
  expect(f.actions.tellManager).toHaveBeenCalledExactlyOnceWith('manager', 'message', origin, undefined, undefined);
  expect(result.isError).toBeUndefined();
});

it('delegates only the explicitly selected image IDs with the message and repository', async () => {
  const f = fixture();
  doubles.resolveManager.mockResolvedValue({ repositoryDirectories: ['/work/blog'] });
  const imageAttachmentIds = ['11111111-1111-4111-8111-111111111111'];
  const result = await doubles.handlers.get('takt_tell_manager')!({ managerId: 'manager', text: 'Inspect the image',
    origin: 'director', cwd: '/work/blog', imageAttachmentIds });

  expect(result.isError).toBeUndefined();
  expect(f.actions.tellManager).toHaveBeenCalledExactlyOnceWith('manager', 'Inspect the image', 'director', '/work/blog', imageAttachmentIds);
});

it('accepts optional image IDs in the tell-manager schema without dropping them', () => {
  fixture();
  const schema = doubles.schemas.get('takt_tell_manager')!;
  const message = { managerId: `manager-${'a'.repeat(64)}`, text: 'Inspect', origin: 'director' };
  expect(schema.parse(message)).toEqual(message);
  const withImages = { ...message, imageAttachmentIds: ['11111111-1111-4111-8111-111111111111'] };
  expect(schema.parse(withImages)).toEqual(withImages);
  for (const imageAttachmentIds of ['unknown', ['unknown'], [null], ['../image.png']]) {
    expect(schema.safeParse({ ...message, imageAttachmentIds }).success).toBe(false);
  }
});

it('returns an image admission error to the director without retrying the message', async () => {
  const f = fixture();
  f.actions.tellManager.mockRejectedValueOnce(new Error('Image is unavailable'));
  const result = await doubles.handlers.get('takt_tell_manager')!({ managerId: 'manager', text: 'Inspect', origin: 'director',
    imageAttachmentIds: ['11111111-1111-4111-8111-111111111111'] });
  expect(result.isError).toBe(true);
  expect(f.actions.tellManager).toHaveBeenCalledOnce();
});

it('exposes manager lifecycle tools through the director allowlist', () => {
  fixture();
  for (const name of ['takt_add_manager', 'takt_fire_manager']) {
    expect(doubles.handlers.has(name)).toBe(true);
    expect(DIRECTOR_TOOL_ALLOWLIST).toContain(`mcp__takt_director__${name}`);
  }
});

it('delegates the supplied repository to the daemon action and returns its manager identity', async () => {
  const f = fixture();
  const handler = doubles.handlers.get('takt_add_manager');
  expect(handler).toBeTypeOf('function');
  const result = await handler!({ repositoryDirectory: '/work/blog' });
  expect(f.actions.authorizeAddManager).toHaveBeenCalledExactlyOnceWith();
  expect(f.actions.addManager).toHaveBeenCalledExactlyOnceWith(['/work/blog'], f.controller.signal, timing);
  expect(result.isError).toBeUndefined();
  expect(JSON.parse(firstTextContent(result.content))).toEqual({ managerId: `manager-${'a'.repeat(64)}` });
  const { release } = await doubles.acquire.mock.results[0]!.value;
  expect(release).not.toHaveBeenCalled();
  for (const cleanup of [...f.retained].reverse()) await cleanup();
  expect(release).toHaveBeenCalledOnce();
});

it('delegates fire for the selected manager identity', async () => {
  const f = fixture();
  const handler = doubles.handlers.get('takt_fire_manager');
  expect(handler).toBeTypeOf('function');
  const managerId = `manager-${'b'.repeat(64)}`;
  const result = await handler!({ managerId });
  expect(f.actions.fireManager).toHaveBeenCalledExactlyOnceWith(managerId, f.controller.signal);
  expect(result.isError).toBeUndefined();
});

it('accepts a GitHub username when adding a manager without dropping it from the input', () => {
  fixture();
  const input = { repositoryDirectory: '/work/blog', githubAccount: 'masanobu-naruse' };
  expect(doubles.schemas.get('takt_add_manager')!.parse(input)).toEqual(input);
});

it('forwards the selected GitHub account with the canonical repositories to the daemon', async () => {
  const f = fixture();
  doubles.git.mockResolvedValueOnce('/canonical/blog');
  const result = await doubles.handlers.get('takt_add_manager')!({ repositoryDirectory: '/work/blog', githubAccount: 'masanobu-naruse' });
  expect(result.isError).toBeUndefined();
  expect(f.actions.addManager).toHaveBeenCalledExactlyOnceWith(['/canonical/blog'], f.controller.signal, timing, 'masanobu-naruse');
});

it.each(['masanobu-naruse', 'nrslib', null])('exposes account assignment, replacement and removal to the director (%s)', async (githubAccount) => {
  const f = fixture();
  const name = 'takt_set_manager_github_account';
  const managerId = `manager-${'a'.repeat(64)}`;
  const input = { managerId, githubAccount };
  expect(DIRECTOR_TOOL_ALLOWLIST).toContain(`mcp__takt_director__${name}`);
  expect(doubles.schemas.get(name)).toBeDefined();
  expect(doubles.schemas.get(name)!.parse(input)).toEqual(input);
  const handler = doubles.handlers.get(name);
  expect(handler).toBeTypeOf('function');
  const result = await handler!(input);
  expect(result.isError).toBeUndefined();
  expect(f.actions.setManagerGithubAccount).toHaveBeenCalledExactlyOnceWith(managerId, githubAccount, f.controller.signal);
  expect(JSON.parse(firstTextContent(result.content))).toMatchObject(input);
});

it('does not change an account assignment after the director turn is interrupted', async () => {
  const f = fixture();
  f.controller.abort();
  const handler = doubles.handlers.get('takt_set_manager_github_account');
  expect(handler).toBeTypeOf('function');
  expect((await handler!({ managerId: `manager-${'a'.repeat(64)}`, githubAccount: null })).isError).toBe(true);
  expect(f.actions.setManagerGithubAccount).not.toHaveBeenCalled();
});

it('rejects a disallowed add before Git resolution', async () => {
  const f = fixture();
  f.actions.authorizeAddManager.mockImplementationOnce(() => { throw new Error('not authorized'); });
  expect((await doubles.handlers.get('takt_add_manager')!({ repositoryDirectory: '/work/blog' })).isError).toBe(true);
  expect(doubles.git).not.toHaveBeenCalled(); expect(doubles.acquire).not.toHaveBeenCalled();
  expect(f.actions.addManager).not.toHaveBeenCalled();
});

it('passes the canonical lock path to the daemon', async () => {
  const f = fixture();
  doubles.git.mockResolvedValueOnce('/canonical/blog');
  expect((await doubles.handlers.get('takt_add_manager')!({ repositoryDirectory: '/work/blog' })).isError).not.toBe(true);
  expect(f.actions.authorizeAddManager).toHaveBeenCalledExactlyOnceWith();
  expect(doubles.acquire).toHaveBeenCalledWith('/config', ['/canonical/blog'], f.controller.signal);
  expect(f.actions.addManager).toHaveBeenCalledWith(['/canonical/blog'], f.controller.signal, timing);
});

it('does not start preparation when assignment lock acquisition is cancelled', async () => {
  const f = fixture();
  doubles.acquire.mockRejectedValueOnce(new DOMException('Aborted', 'AbortError'));
  expect((await doubles.handlers.get('takt_add_manager')!({ repositoryDirectory: '/work/blog' })).isError).toBe(true);
  expect(f.actions.addManager).not.toHaveBeenCalled();
  expect(doubles.acquire).toHaveBeenCalledOnce();
});

it('prepares all supplied repositories under their canonical assignment locks', async () => {
  const f = fixture();
  doubles.git.mockImplementation(async (path: string) => path.replace('/work/', '/canonical/'));
  const repositoryDirectories = ['/work/blog', '/work/infra'];
  const result = await doubles.handlers.get('takt_add_manager')!({ repositoryDirectories });
  expect(result.isError).toBeUndefined();
  expect(f.actions.authorizeAddManager).toHaveBeenCalledExactlyOnceWith();
  expect(doubles.acquire).toHaveBeenCalledExactlyOnceWith('/config', ['/canonical/blog', '/canonical/infra'], f.controller.signal);
  expect(f.actions.addManager).toHaveBeenCalledExactlyOnceWith(['/canonical/blog', '/canonical/infra'], f.controller.signal, timing);
  const { release } = await doubles.acquire.mock.results[0]!.value;
  expect(release).not.toHaveBeenCalled();
  for (const cleanup of [...f.retained].reverse()) await cleanup();
  expect(release).toHaveBeenCalledOnce();
});

it('reports each rejected input path while sanitizing internal error details', async () => {
  const f = fixture();
  doubles.git.mockImplementation(async (path: string) => {
    if (path === '/missing') throw new Error('ENOENT: no such file or directory, /internal/private');
    if (path === '/not-git') throw new Error('not a Git repository at /internal/private; API_KEY=secret-value');
    return path;
  });
  const result = await doubles.handlers.get('takt_add_manager')!({ repositoryDirectories: ['/valid', '/missing', '/not-git'] });
  expect(result.isError).toBe(true);
  expect(JSON.parse(firstTextContent(result.content))).toEqual({ errors: [
    { repositoryDirectory: '/missing', reason: 'not found' },
    { repositoryDirectory: '/not-git', reason: expect.stringMatching(/not a Git repository/) },
  ] });
  expect(firstTextContent(result.content)).not.toContain('/internal/private');
  expect(firstTextContent(result.content)).not.toContain('secret-value');
  expect(f.actions.addManager).not.toHaveBeenCalled();
  expect(doubles.acquire).not.toHaveBeenCalled();
});

it('keeps the supplied repository set in a daemon refusal without exposing internal paths', async () => {
  const f = fixture();
  f.actions.addManager.mockRejectedValueOnce(new Error('Repository already belongs to workspace apps: /internal/private; API_KEY=secret-value'));
  const result = await doubles.handlers.get('takt_add_manager')!({ repositoryDirectories: ['/work/a', '/work/b'] });
  expect(result.isError).toBe(true);
  expect(JSON.parse(firstTextContent(result.content))).toMatchObject({ repositoryDirectories: ['/work/a', '/work/b'],
    reason: expect.stringContaining('workspace apps') });
  expect(firstTextContent(result.content)).not.toContain('/internal/private');
  expect(firstTextContent(result.content)).not.toContain('secret-value');
});

it('rejects an unauthorized multi-repository request before Git resolution and locking', async () => {
  const f = fixture();
  f.actions.authorizeAddManager.mockImplementationOnce(() => { throw new Error('not authorized'); });
  const result = await doubles.handlers.get('takt_add_manager')!({ repositoryDirectories: ['/work/blog', '/work/infra'] });
  expect(result.isError).toBe(true);
  expect(f.actions.authorizeAddManager).toHaveBeenCalledExactlyOnceWith();
  expect(doubles.git).not.toHaveBeenCalled();
  expect(doubles.acquire).not.toHaveBeenCalled();
  expect(f.actions.addManager).not.toHaveBeenCalled();
});

it('accepts exactly one nonempty manager repository input', () => {
  fixture();
  const schema = doubles.schemas.get('takt_add_manager')!;
  for (const value of [
    { repositoryDirectory: '/work/blog' },
    { repositoryDirectories: ['/work/blog'] },
    { repositoryDirectories: ['/work/blog', '/work/infra'] },
  ]) expect(schema.safeParse(value).success).toBe(true);
  for (const value of [
    {}, { repositoryDirectories: [] }, { repositoryDirectories: ['/work/blog', ''] },
    { repositoryDirectories: '/work/blog' },
    { repositoryDirectory: '/work/blog', repositoryDirectories: ['/work/infra'] },
  ]) expect(schema.safeParse(value).success).toBe(false);
});

it('accepts 128 repositories and rejects 129 valid paths before locking or preparation', async () => {
  const f = fixture();
  const schema = doubles.schemas.get('takt_add_manager')!;
  const repositoryDirectories = Array.from({ length: 128 }, (_, index) => `/repo-${index}`);
  expect(schema.safeParse({ repositoryDirectories }).success).toBe(true);
  const oversized = { repositoryDirectories: [...repositoryDirectories, '/extra'] };
  expect(schema.safeParse(oversized).success).toBe(true);
  expect((await doubles.handlers.get('takt_add_manager')!(oversized)).isError).toBe(true);
  expect(doubles.git.mock.calls).toEqual(oversized.repositoryDirectories.map(directory => [directory]));
  expect(doubles.acquire).not.toHaveBeenCalled();
  expect(f.actions.addManager).not.toHaveBeenCalled();
});

it.each([128, 129, 130])('returns invalid paths and reasons for a %i-path request before preparation', async count => {
  const f = fixture();
  const directories = Array.from({ length: count - 4 }, (_, index) => `/repo-${index}`);
  doubles.git.mockImplementation(async (path: string) => {
    if (path === '/missing') throw new Error('ENOENT: no such file or directory, /internal/private');
    if (path === '/not-git') throw new Error('not a Git repository at /internal/private; API_KEY=secret-value');
    return path;
  });
  const result = await doubles.handlers.get('takt_add_manager')!({
    repositoryDirectories: [...directories, 'relative-repo', '/missing', '/not-git', directories[0]!],
  });
  expect(result.isError).toBe(true);
  expect(JSON.parse(firstTextContent(result.content))).toEqual({ errors: [
    { repositoryDirectory: 'relative-repo', reason: expect.stringMatching(/absolute/i) },
    { repositoryDirectory: '/missing', reason: 'not found' },
    { repositoryDirectory: '/not-git', reason: expect.stringMatching(/Git/i) },
    { repositoryDirectory: directories[0], reason: expect.stringMatching(/duplicate/i) },
  ] });
  expect(firstTextContent(result.content)).not.toContain('/internal/private');
  expect(firstTextContent(result.content)).not.toContain('secret-value');
  expect(doubles.acquire).not.toHaveBeenCalled();
  expect(f.actions.addManager).not.toHaveBeenCalled();
});

it.each(['human', 'director'] as const)('passes the selected repository and %s origin to the message action', async (origin) => {
  const f = fixture();
  doubles.resolveManager.mockResolvedValue({ kind: 'workspace', repositoryDirectories: ['/work/blog', '/work/infra'] });
  const result = await doubles.handlers.get('takt_tell_manager')!({ managerId: 'manager', text: 'merge the saved PR', origin, cwd: '/work/infra' });
  expect(result.isError).toBeUndefined();
  expect(f.actions.tellManager).toHaveBeenCalledExactlyOnceWith('manager', 'merge the saved PR', origin, '/work/infra', undefined);
});

it('rejects a message outside the selected workspace before delegation', async () => {
  const f = fixture();
  doubles.resolveManager.mockResolvedValue({ kind: 'workspace', repositoryDirectories: ['/work/blog', '/work/infra'] });
  const result = await doubles.handlers.get('takt_tell_manager')!({ managerId: 'manager', text: 'merge the saved PR', origin: 'human', cwd: '/work/outside' });
  expect(result.isError).toBe(true);
  expect(f.actions.tellManager).not.toHaveBeenCalled();
});

it.each([
  { name: 'takt_add_manager', valid: { repositoryDirectory: '/work/blog' }, invalid: [{}, { repositoryDirectory: 1 }, { repositoryDirectory: '/work/blog', search: true }] },
  { name: 'takt_fire_manager', valid: { managerId: `manager-${'a'.repeat(64)}` }, invalid: [{}, { managerId: 'unknown' }, { managerId: `manager-${'a'.repeat(64)}`, force: true }] },
])('validates the strict input of $name', ({ name, valid, invalid }) => {
  fixture();
  const schema = doubles.schemas.get(name);
  expect(schema).toBeDefined();
  expect(schema!.safeParse(valid).success).toBe(true);
  for (const value of invalid) expect(schema!.safeParse(value).success).toBe(false);
});

it.each(['takt_add_manager', 'takt_fire_manager'])('does not invoke %s after interruption', async (name) => {
  const f = fixture();
  f.controller.abort();
  const handler = doubles.handlers.get(name);
  expect(handler).toBeTypeOf('function');
  expect((await handler!({ repositoryDirectory: '/work/blog', managerId: `manager-${'a'.repeat(64)}` })).isError).toBe(true);
  expect(f.actions.addManager).not.toHaveBeenCalled();
  expect(f.actions.fireManager).not.toHaveBeenCalled();
});

it('returns the reason for refusing to fire a manager', async () => {
  const f = fixture();
  f.actions.fireManager.mockRejectedValueOnce(new Error('Manager has an unfinished goal'));
  const handler = doubles.handlers.get('takt_fire_manager');
  expect(handler).toBeTypeOf('function');
  const result = await handler!({ managerId: `manager-${'a'.repeat(64)}` });
  expect(result.isError).toBe(true);
  expect(result.content).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'text', text: expect.stringContaining('unfinished goal') })]));
});
it('requires explicit human or director authorship on the MCP input', () => {
  fixture();
  const schema = doubles.schemas.get('takt_tell_manager')!;
  const message = { managerId: `manager-${'a'.repeat(64)}`, text: 'A human says stop.' };
  for (const origin of [undefined, 'unknown', 'manager']) expect(schema.safeParse({ ...message, origin }).success).toBe(false);
  for (const origin of ['human', 'director']) expect(schema.safeParse({ ...message, origin }).success).toBe(true);
});
it('validates notification subjects in the child and delegates persistence to the daemon action', async () => {
  const f = fixture(); const target = { managerId: 'manager', inquiryId: 'inquiry' };
  const subject = { key: 'target', state: 'pending' }; doubles.resolveSubject.mockResolvedValue(subject);
  const result = await doubles.handlers.get('takt_notify_human')!({ message: 'notice', target });
  expect(doubles.resolveSubject).toHaveBeenCalledExactlyOnceWith('/config', target);
  expect(f.actions.notifyHuman).toHaveBeenCalledWith(expect.any(String), subject);
  expect(result.isError).toBeUndefined();
});
it('does not save an invalid subject or invoke actions after interruption', async () => {
  const f = fixture(); doubles.resolveSubject.mockRejectedValue(new Error('invalid subject'));
  expect((await doubles.handlers.get('takt_notify_human')!({ message: 'notice', target: { managerId: 'manager', inquiryId: 'inquiry' } })).isError).toBe(true);
  expect(f.actions.notifyHuman).not.toHaveBeenCalled();
  f.controller.abort();
  expect((await doubles.handlers.get('takt_tell_manager')!({ managerId: 'manager', text: 'message', origin: 'human' })).isError).toBe(true);
  expect(f.actions.tellManager).not.toHaveBeenCalled();
});
