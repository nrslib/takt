import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  approveTaktGoalProposal,
  createTaktGoalProposal,
  getTaktGoalProposal,
  listTaktGoalProposals,
  rejectTaktGoalProposal,
} from '../features/mcp/goalProposalOperations.js';
import { getGoalProposalInputSchema, listGoalProposalsInputSchema } from '../features/mcp/schemas.js';
import type { ConversationCommand, PortOutput } from '../features/manager/conversationPort.js';
import { conversationId } from '../infra/conversations/identity.js';
import { ConversationRecordSchema } from '../infra/conversations/schema.js';
import type { ManagerGoalSummary } from '../infra/goals/schema.js';
import { MCP_RESPONSE_MAX_BYTES } from '../features/mcp/response.js';
import { goalRecord } from './helpers/goal-fixtures.js';
import { firstTextContent } from './helpers/mcp-content.js';

const doubles = vi.hoisted(() => ({
  allowed: vi.fn(), withinRoot: vi.fn(), configDir: vi.fn(), daemonDir: vi.fn(), assignment: vi.fn(),
  constructStore: vi.fn(), read: vi.fn(),
  constructClient: vi.fn(), connect: vi.fn(), submit: vi.fn(), output: vi.fn(), close: vi.fn(),
  repositoryDirectory: vi.fn(),
}));
vi.mock('../features/mcp/operations.js', async (original) => ({
  ...await original<typeof import('../features/mcp/operations.js')>(), assertCwdAllowedByMcpRoot: doubles.allowed,
  isPathAllowedByMcpRoot: doubles.withinRoot,
}));
vi.mock('../infra/config/paths.js', async (original) => ({
  ...await original<typeof import('../infra/config/paths.js')>(), getGlobalConfigDir: doubles.configDir,
}));
vi.mock('../infra/daemon/ipcEndpoint.js', async (original) => ({
  ...await original<typeof import('../infra/daemon/ipcEndpoint.js')>(), resolveDaemonConfigDirectory: doubles.daemonDir,
}));
vi.mock('../features/manager/assignment.js', async (original) => ({
  ...await original<typeof import('../features/manager/assignment.js')>(), resolveCurrentManagerAssignment: doubles.assignment,
}));
vi.mock('../infra/task/repositoryDirectory.js', async (original) => ({
  ...await original<typeof import('../infra/task/repositoryDirectory.js')>(), resolveGitRepositoryDirectory: doubles.repositoryDirectory,
}));
vi.mock('../infra/daemon/conversationStateStore.js', () => ({ ConversationStateStore: class {
  constructor(directory: string) { doubles.constructStore(directory); }
  read = doubles.read;
} }));
vi.mock('../features/manager/conversationIpcClient.js', () => ({ ConversationIpcClient: class {
  constructor(...args: unknown[]) { doubles.constructClient(...args); }
  connect = doubles.connect;
  submit = doubles.submit;
  onOutput = doubles.output;
  close = doubles.close;
} }));

const cwd = '/project';
const revision = 3;
const proposalId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const operationId = '750e8400-e29b-41d4-a716-446655440077';
const signal = new AbortController().signal;
const repositoryAssignment = { kind: 'repository' as const, repositoryDirectory: cwd };
const ownerConversationId = conversationId(repositoryAssignment);
const summary: ManagerGoalSummary = {
  objective: 'MCP からゴール登録を承認できる',
  outOfScope: ['takt-dash の実装'],
  acceptanceCriteria: ['承認した登録案がゴールとして登録される'],
  constraints: [],
};

function recordFixture(
  assignment: { kind: 'repository'; repositoryDirectory: string } | { kind: 'workspace'; workspaceId: string },
  pending: { revision: number; repositoryDirectory: string; summary: ManagerGoalSummary } | null,
) {
  return ConversationRecordSchema.parse({
    schemaVersion: 2, id: conversationId(assignment), agent: 'manager', assignment,
    counterpart: { namespace: 'local', id: 'operator' }, lastSpeaker: null,
    provider: 'mock', model: null, sessionId: null, bindings: [],
    revision, proposals: pending === null ? [] : [{ proposalId, ...pending }], approvals: [], running: null,
  });
}

function pendingProposalBatch() {
  const record = recordFixture(repositoryAssignment, { revision, repositoryDirectory: cwd, summary });
  const [first] = record.proposals;
  if (first === undefined) throw new Error('Missing first proposal in fixture');
  const second = { ...first, proposalId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', revision: first.revision + 1,
    summary: { ...summary, objective: 'Search archived reports' } };
  doubles.read.mockResolvedValue({ record: { ...record, revision: second.revision, proposals: [first, second] } });
  return { first, second };
}

let emit: ((output: PortOutput) => void) | undefined;

beforeEach(() => {
  vi.resetAllMocks();
  emit = undefined;
  doubles.withinRoot.mockReturnValue(true);
  doubles.configDir.mockReturnValue('/global-config');
  doubles.daemonDir.mockResolvedValue('/daemon-config');
  doubles.repositoryDirectory.mockImplementation(async (directory: string) => directory);
  doubles.assignment.mockResolvedValue({ ...repositoryAssignment, repositoryDirectories: [cwd] });
  doubles.read.mockResolvedValue({ record: recordFixture(repositoryAssignment, { revision, repositoryDirectory: cwd, summary }) });
  doubles.connect.mockResolvedValue(undefined);
  doubles.output.mockImplementation((listener: (output: PortOutput) => void) => {
    emit = listener;
    return () => { emit = undefined; };
  });
});

function acceptSubmission(): void {
  doubles.submit.mockImplementation(async (_command: ConversationCommand, onAccepted?: (operationId: string) => void) => {
    onAccepted?.(operationId);
    return { kind: 'accepted' as const, operationId };
  });
}

it('lists the pending goal proposal of the current repository conversation', async () => {
  const record = recordFixture(repositoryAssignment, { revision, repositoryDirectory: cwd, summary });
  doubles.read.mockResolvedValue({ record });

  const result = await listTaktGoalProposals({ cwd }, {});

  expect(result.isError, firstTextContent(result.content)).toBeUndefined();
  expect(doubles.assignment).toHaveBeenCalledWith({ kind: 'repository', repositoryDirectory: cwd }, '/global-config');
  expect(doubles.constructStore).toHaveBeenCalledWith('/daemon-config');
  expect(doubles.read).toHaveBeenCalledWith(ownerConversationId);
  expect(doubles.constructClient).not.toHaveBeenCalled();
  const listed = JSON.parse(firstTextContent(result.content));
  expect(listed.proposals).toEqual([{
    revision, conversationId: ownerConversationId, repositoryDirectory: cwd,
    fields: [
      { path: 'summary.objective', totalBytes: Buffer.byteLength(summary.objective) },
      { path: 'summary.outOfScope', totalCount: 1, totalBytes: Buffer.byteLength(summary.outOfScope[0]!) },
      { path: 'summary.acceptanceCriteria', totalCount: 1, totalBytes: Buffer.byteLength(summary.acceptanceCriteria[0]!) },
      { path: 'summary.constraints', totalCount: 0, totalBytes: 0 },
    ],
  }]);
  expect(listed.retrieval).toContain('takt_get_goal_proposal');
  for (const text of [summary.objective, ...summary.outOfScope, ...summary.acceptanceCriteria]) {
    expect(firstTextContent(result.content)).not.toContain(text);
  }
});

it('lists both pending revisions so the Manager MCP client can select a proposal', async () => {
  const { first, second } = pendingProposalBatch();

  const result = await listTaktGoalProposals({ cwd }, {});

  expect(result.isError, firstTextContent(result.content)).toBeUndefined();
  const { proposals } = JSON.parse(firstTextContent(result.content));
  expect(proposals).toHaveLength(2);
  expect(proposals).toEqual(expect.arrayContaining([first, second].map((proposal) =>
    expect.objectContaining({ revision: proposal.revision, conversationId: ownerConversationId, repositoryDirectory: cwd }))));
});

it('pages through every pending goal proposal', async () => {
  const record = recordFixture(repositoryAssignment, { revision, repositoryDirectory: cwd, summary });
  const first = record.proposals[0]!;
  const proposals = Array.from({ length: 55 }, (_, index) => ({ ...first, proposalId: randomUUID(), revision: index + 1,
    summary: { ...summary, objective: `Proposal ${index + 1}` } }));
  doubles.read.mockResolvedValue({ record: { ...record, revision: proposals.length, proposals } });
  const firstPageInput = listGoalProposalsInputSchema.parse({ cwd, limit: 50 });

  const firstPageResult = await listTaktGoalProposals(firstPageInput, {});
  expect(firstPageResult.isError, firstTextContent(firstPageResult.content)).toBeUndefined();
  const firstPage = JSON.parse(firstTextContent(firstPageResult.content));
  expect(firstPage).toMatchObject({ totalCount: 55, returnedCount: 50, offset: 0, nextOffset: 50, truncated: true });
  expect(firstPage.proposals.map(({ revision: itemRevision }: { revision: number }) => itemRevision))
    .toEqual(proposals.slice(0, 50).map(({ revision: itemRevision }) => itemRevision));

  const nextPageInput = listGoalProposalsInputSchema.parse({ cwd, offset: firstPage.nextOffset, limit: 10 });
  const result = await listTaktGoalProposals(nextPageInput, {});

  expect(result.isError, firstTextContent(result.content)).toBeUndefined();
  expect(JSON.parse(firstTextContent(result.content))).toMatchObject({
    proposals: proposals.slice(50).map((proposal) => expect.objectContaining({ revision: proposal.revision })),
    collection: 'proposals', totalCount: 55, returnedCount: 5, omittedCount: 50, offset: 50, nextOffset: null, truncated: true,
  });
});

it('reads the repository conversation from the normalized git root when the cwd is a subdirectory', async () => {
  const record = recordFixture(repositoryAssignment, { revision, repositoryDirectory: cwd, summary });
  doubles.read.mockResolvedValue({ record });
  doubles.repositoryDirectory.mockResolvedValue(cwd);
  doubles.assignment.mockImplementation(async (identity: { kind: 'repository'; repositoryDirectory: string }) =>
    ({ ...identity, repositoryDirectories: [identity.repositoryDirectory] }));

  const result = await listTaktGoalProposals({ cwd: '/project/packages/app' }, {});

  expect(result.isError, firstTextContent(result.content)).toBeUndefined();
  expect(doubles.repositoryDirectory).toHaveBeenCalledWith('/project/packages/app');
  expect(doubles.assignment).toHaveBeenCalledWith({ kind: 'repository', repositoryDirectory: cwd }, '/global-config');
  expect(doubles.read).toHaveBeenCalledWith(ownerConversationId);
  expect(JSON.parse(firstTextContent(result.content))).toMatchObject({
    proposals: [{ revision, conversationId: ownerConversationId, repositoryDirectory: cwd }],
  });
});

it('returns an empty list when no goal proposal is pending', async () => {
  doubles.read.mockResolvedValue({ record: recordFixture(repositoryAssignment, null) });

  const result = await listTaktGoalProposals({ cwd }, {});

  expect(result.isError, firstTextContent(result.content)).toBeUndefined();
  expect(JSON.parse(firstTextContent(result.content))).toMatchObject({ proposals: [] });
});

it('returns an empty list when the conversation has never been stored', async () => {
  doubles.read.mockResolvedValue(undefined);

  const result = await listTaktGoalProposals({ cwd }, {});

  expect(result.isError, firstTextContent(result.content)).toBeUndefined();
  expect(JSON.parse(firstTextContent(result.content))).toMatchObject({ proposals: [] });
});

it('reads the resolved workspace conversation when the repository belongs to one', async () => {
  const workspaceAssignment = { kind: 'workspace' as const, workspaceId: '750e8400-e29b-41d4-a716-446655440001' };
  doubles.assignment.mockResolvedValue({ ...workspaceAssignment, name: 'Workspace', repositoryDirectories: [cwd] });
  const record = recordFixture(workspaceAssignment, { revision, repositoryDirectory: cwd, summary });
  doubles.read.mockResolvedValue({ record });

  const result = await listTaktGoalProposals({ cwd }, {});

  expect(result.isError, firstTextContent(result.content)).toBeUndefined();
  expect(doubles.read).toHaveBeenCalledWith(conversationId(workspaceAssignment));
  expect(JSON.parse(firstTextContent(result.content))).toMatchObject({
    proposals: [{ revision, conversationId: conversationId(workspaceAssignment), repositoryDirectory: cwd }],
  });
});

it('rejects a root outside the MCP scope before reading conversations', async () => {
  doubles.allowed.mockImplementation(() => { throw new Error('outside root'); });

  const result = await listTaktGoalProposals({ cwd }, {});

  expect(result.isError).toBe(true);
  expect(doubles.read).not.toHaveBeenCalled();
});

it('approves the pending proposal only while that revision is still pending', async () => {
  acceptSubmission();
  const registered = goalRecord();

  const pending = approveTaktGoalProposal({ cwd, revision, conversationId: ownerConversationId }, {}, signal);
  await vi.waitFor(() => expect(emit).toBeDefined());
  emit!({ kind: 'result', operationId, result: { kind: 'goal_registered', goal: registered } });
  const result = await pending;

  expect(result.isError, firstTextContent(result.content)).toBeUndefined();
  expect(doubles.assignment).toHaveBeenCalledWith({ kind: 'repository', repositoryDirectory: cwd }, '/global-config');
  expect(doubles.constructClient.mock.calls[0]![0]).toEqual(repositoryAssignment);
  expect(doubles.connect).toHaveBeenCalledOnce();
  const command = doubles.submit.mock.calls[0]![0] as ConversationCommand;
  expect(command).toEqual({ kind: 'approve_summary', proposalId, revision, conversationId: ownerConversationId, requirePending: true });
  expect(JSON.parse(firstTextContent(result.content))).toMatchObject({
    goal: expect.objectContaining({ id: registered.id }),
  });
  expect(doubles.close).toHaveBeenCalledOnce();
});

it('rejects the pending proposal through a dismissal without a reason field', async () => {
  acceptSubmission();

  const pending = rejectTaktGoalProposal({ cwd, revision, conversationId: ownerConversationId }, {}, signal);
  await vi.waitFor(() => expect(emit).toBeDefined());
  emit!({ kind: 'result', operationId, result: { kind: 'notice', message: '登録案を取り下げました' } });
  const result = await pending;

  expect(result.isError, firstTextContent(result.content)).toBeUndefined();
  expect(doubles.constructClient.mock.calls[0]![0]).toEqual(repositoryAssignment);
  const command = doubles.submit.mock.calls[0]![0] as ConversationCommand;
  expect(command).toEqual({ kind: 'dismiss_summary', proposalId, revision, conversationId: ownerConversationId });
  expect(command).not.toHaveProperty('reason');
  expect(JSON.parse(firstTextContent(result.content))).toMatchObject({ revision });
  expect(doubles.close).toHaveBeenCalledOnce();
});

it.each(['approve', 'reject'] as const)(
  'fails a %s whose conversationId differs from the resolved assignment before connecting or submitting',
  async (operation) => {
    const input = { cwd, revision, conversationId: conversationId({ kind: 'repository', repositoryDirectory: '/other' }) };
    const result = operation === 'approve'
      ? await approveTaktGoalProposal(input, {}, signal)
      : await rejectTaktGoalProposal(input, {}, signal);

    expect(result.isError).toBe(true);
    expect(doubles.assignment).toHaveBeenCalledWith({ kind: 'repository', repositoryDirectory: cwd }, '/global-config');
    expect(doubles.constructClient).not.toHaveBeenCalled();
    expect(doubles.connect).not.toHaveBeenCalled();
    expect(doubles.submit).not.toHaveBeenCalled();
  },
);

it('reports a stale approval like the manager screen when the daemon rejects the submission', async () => {
  doubles.submit.mockResolvedValue({ kind: 'error', code: 'stale_summary', message: 'The displayed proposal has changed' });

  const result = await approveTaktGoalProposal({ cwd, revision, conversationId: ownerConversationId }, {}, signal);

  expect(result.isError).toBe(true);
  expect(firstTextContent(result.content)).toMatch(/stale/iu);
  expect(doubles.output).not.toHaveBeenCalled();
  expect(doubles.close).toHaveBeenCalledOnce();
});

it('reports a stale rejection delivered as the turn result', async () => {
  acceptSubmission();

  const pending = rejectTaktGoalProposal({ cwd, revision, conversationId: ownerConversationId }, {}, signal);
  await vi.waitFor(() => expect(emit).toBeDefined());
  emit!({ kind: 'result', operationId, result: { kind: 'error', code: 'stale_summary', message: 'The displayed proposal has changed' } });
  const result = await pending;

  expect(result.isError).toBe(true);
  expect(firstTextContent(result.content)).toMatch(/stale/iu);
  expect(doubles.close).toHaveBeenCalledOnce();
});

it('ignores results of other operations while waiting for the approval result', async () => {
  acceptSubmission();
  const registered = goalRecord();

  const pending = approveTaktGoalProposal({ cwd, revision, conversationId: ownerConversationId }, {}, signal);
  await vi.waitFor(() => expect(emit).toBeDefined());
  emit!({ kind: 'result', operationId: '750e8400-e29b-41d4-a716-446655440088',
    result: { kind: 'error', code: 'stale_summary', message: '別の操作の結果' } });
  emit!({ kind: 'result', operationId, result: { kind: 'goal_registered', goal: registered } });
  const result = await pending;

  expect(result.isError, firstTextContent(result.content)).toBeUndefined();
  expect(JSON.parse(firstTextContent(result.content))).toMatchObject({
    goal: expect.objectContaining({ id: registered.id }),
  });
});

it('reports an accepted approval whose result never arrives within the bounded wait', async () => {
  vi.useFakeTimers();
  try {
    acceptSubmission();

    const resultPromise = approveTaktGoalProposal({ cwd, revision, conversationId: ownerConversationId }, {}, signal);
    await vi.advanceTimersByTimeAsync(120_000);
    const result = await resultPromise;

    expect(result.isError).toBe(true);
    expect(firstTextContent(result.content)).toMatch(/accepted/iu);
    expect(firstTextContent(result.content)).toMatch(/result|observ/iu);
    expect(doubles.close).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it.each(['approve', 'reject'] as const)(
  'does not submit a %s command when the connection wait is aborted before it opens',
  async (operation) => {
    const controller = new AbortController();
    let openConnection!: () => void;
    doubles.connect.mockImplementationOnce(() => new Promise<void>((resolve) => { openConnection = resolve; }));
    const input = { cwd, revision, conversationId: ownerConversationId };

    const pending = operation === 'approve'
      ? approveTaktGoalProposal(input, {}, controller.signal)
      : rejectTaktGoalProposal(input, {}, controller.signal);
    await vi.waitFor(() => expect(doubles.connect).toHaveBeenCalledOnce());
    controller.abort();
    openConnection();
    const result = await pending;

    expect(result.isError).toBe(true);
    expect(doubles.submit).not.toHaveBeenCalled();
  },
);

describe('takt_get_goal_proposal', () => {
  const owned = { cwd, conversationId: ownerConversationId };
  function pending(proposal: ManagerGoalSummary): void {
    doubles.read.mockResolvedValue({ record: recordFixture(repositoryAssignment, { revision, repositoryDirectory: cwd, summary: proposal }) });
  }
  async function read(input: { path?: string; textOffset?: number; maxBytes?: number; offset?: number; limit?: number } = {}) {
    const result = await getTaktGoalProposal({ ...owned, ...input }, {});
    expect(result.isError, firstTextContent(result.content)).toBeUndefined();
    expect(Buffer.byteLength(firstTextContent(result.content))).toBeLessThanOrEqual(MCP_RESPONSE_MAX_BYTES);
    return JSON.parse(firstTextContent(result.content));
  }
  async function readText(path: string): Promise<string> {
    let text = '';
    for (let textOffset: number | null = 0; textOffset !== null;) {
      const page = await read({ path, textOffset, maxBytes: 4096 });
      expect(page).toMatchObject({ revision, conversationId: ownerConversationId, path });
      text += page.content;
      textOffset = page.nextOffset;
    }
    return text;
  }

  it('lets a proposal larger than one response be read in full before approval', async () => {
    const large: ManagerGoalSummary = {
      objective: '登録案の目的。'.repeat(5000),
      outOfScope: ['対象外'],
      acceptanceCriteria: [0, 1, 2].map((index) => `受け入れ条件 ${index} `.repeat(2500)),
      constraints: ['制約'.repeat(20000)],
      specifications: { gherkin: 'Scenario: 登録\n'.repeat(3000) },
    };
    pending(large);

    const listed = await listTaktGoalProposals({ cwd }, {});
    expect(listed.isError).toBeUndefined();
    const fields = JSON.parse(firstTextContent(listed.content)).proposals[0].fields as { path: string; totalBytes: number; totalCount?: number }[];
    const whole = await read();
    expect(whole.truncated).toBe(true);
    expect(whole.proposal).toMatchObject({ revision, conversationId: ownerConversationId, repositoryDirectory: cwd });

    const restored: Record<string, unknown> = {};
    for (const field of fields) {
      const key = field.path.replace(/^summary\./u, '');
      if (field.totalCount === undefined) {
        const text = await readText(field.path);
        expect(Buffer.byteLength(text)).toBe(field.totalBytes);
        restored[key] = text;
        continue;
      }
      const items = await read({ path: field.path });
      expect(items).toMatchObject({ revision, path: field.path, totalCount: field.totalCount });
      const values = [];
      for (let index = 0; index < field.totalCount; index++) values.push(await readText(`${field.path}.${index}`));
      restored[key] = values;
    }
    const { 'specifications.gherkin': gherkin, ...rest } = restored;
    expect({ ...rest, specifications: { gherkin } }).toEqual(large);
  });

  it('pages a selected list with offset and limit', async () => {
    pending({ ...summary, acceptanceCriteria: ['一', '二', '三'] });

    expect(await read({ path: 'summary.acceptanceCriteria', offset: 1, limit: 1 })).toMatchObject({
      revision, path: 'summary.acceptanceCriteria', items: ['二'], totalCount: 3, offset: 1, nextOffset: 2,
    });
  });

  it('reads the second pending proposal by its listed revision', async () => {
    const { second } = pendingProposalBatch();
    const selection = getGoalProposalInputSchema.parse({ ...owned, revision: second.revision, path: 'summary.objective' });

    const result = await getTaktGoalProposal(selection, {});

    expect(result.isError, firstTextContent(result.content)).toBeUndefined();
    expect(JSON.parse(firstTextContent(result.content))).toMatchObject({
      revision: second.revision, conversationId: ownerConversationId, content: second.summary.objective,
    });
  });

  it('fails when no proposal is pending', async () => {
    doubles.read.mockResolvedValue({ record: recordFixture(repositoryAssignment, null) });

    const result = await getTaktGoalProposal(owned, {});

    expect(result.isError).toBe(true);
    expect(firstTextContent(result.content)).toContain('No goal proposal is pending');
  });

  it('fails a conversationId that does not own the proposal before reading it', async () => {
    const result = await getTaktGoalProposal(
      { cwd, conversationId: conversationId({ kind: 'repository', repositoryDirectory: '/other' }) }, {});

    expect(result.isError).toBe(true);
    expect(firstTextContent(result.content)).toContain('does not own the pending goal proposal');
    expect(doubles.read).not.toHaveBeenCalled();
  });
});

describe('when the MCP server is limited to a project root', () => {
  const root = '/allowed';
  const outside = '/elsewhere/repository';
  const workspaceAssignment = { kind: 'workspace' as const, workspaceId: '750e8400-e29b-41d4-a716-446655440002' };
  const workspaceConversationId = conversationId(workspaceAssignment);
  const workspaceInput = { cwd, revision, conversationId: workspaceConversationId };

  beforeEach(() => {
    doubles.assignment.mockResolvedValue({ ...workspaceAssignment, name: 'Workspace', repositoryDirectories: [cwd, outside] });
  });
  function pendingIn(repositoryDirectory: string | null): void {
    doubles.read.mockResolvedValue({ record: recordFixture(workspaceAssignment,
      repositoryDirectory === null ? null : { revision, repositoryDirectory, summary }) });
  }
  function outsideRoot(): void {
    doubles.withinRoot.mockImplementation((target: string) => target !== outside);
  }

  it('reads the first listed proposal by default even when an out-of-scope proposal was saved first', async () => {
    const repositoryDirectory = '/allowed/repo-b';
    const outsideDirectory = '/elsewhere/repo-a';
    const allowedSummary = { ...summary, objective: 'Read the pending proposal for repository B' };
    const record = recordFixture(workspaceAssignment, { revision, repositoryDirectory: outsideDirectory, summary });
    const allowedRevision = revision + 1;
    doubles.assignment.mockResolvedValue({ ...workspaceAssignment, name: 'Workspace', repositoryDirectories: [outsideDirectory, repositoryDirectory] });
    doubles.read.mockResolvedValue({ record: ConversationRecordSchema.parse({
      ...record, revision: allowedRevision, proposals: [...record.proposals, {
        proposalId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', revision: allowedRevision, repositoryDirectory, summary: allowedSummary,
      }],
    }) });
    doubles.withinRoot.mockImplementation((target: string, allowedRoot: string) => target === allowedRoot);
    const deps = { allowedProjectRoot: repositoryDirectory };
    const listInput = listGoalProposalsInputSchema.parse({ cwd: repositoryDirectory });
    const readInput = { cwd: repositoryDirectory, conversationId: workspaceConversationId, path: 'summary.objective' };
    const allowedIdentity = { revision: allowedRevision, conversationId: workspaceConversationId, repositoryDirectory };

    const listed = await listTaktGoalProposals(listInput, deps);
    expect(listed.isError, firstTextContent(listed.content)).toBeUndefined();
    expect(JSON.parse(firstTextContent(listed.content))).toMatchObject({ proposals: [allowedIdentity] });

    const selected = await getTaktGoalProposal(getGoalProposalInputSchema.parse(readInput), deps);
    expect(selected.isError, firstTextContent(selected.content)).toBeUndefined();
    expect(JSON.parse(firstTextContent(selected.content))).toMatchObject({
      ...allowedIdentity, content: allowedSummary.objective,
    });

    const explicit = await getTaktGoalProposal(getGoalProposalInputSchema.parse({
      cwd: repositoryDirectory, conversationId: workspaceConversationId, revision: allowedRevision,
    }), deps);
    expect(explicit.isError, firstTextContent(explicit.content)).toBeUndefined();
    expect(JSON.parse(firstTextContent(explicit.content))).toMatchObject({
      proposal: { ...allowedIdentity, summary: allowedSummary },
    });

    const refused = await getTaktGoalProposal(getGoalProposalInputSchema.parse({ ...readInput, revision }), deps);
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent).toBeUndefined();
    expect(refused.content).toEqual([{ type: 'text', text: expect.stringContaining('outside the allowed project root') }]);
    expect(firstTextContent(refused.content)).not.toContain(summary.objective);
    expect(firstTextContent(refused.content)).not.toContain(allowedSummary.objective);
  });

  it('fails the list without exposing a workspace proposal whose repository is outside the root', async () => {
    pendingIn(outside);
    outsideRoot();

    const result = await listTaktGoalProposals({ cwd }, { allowedProjectRoot: root });

    expect(result.isError).toBe(true);
    expect(doubles.withinRoot).toHaveBeenCalledWith(outside, root);
    expect(firstTextContent(result.content)).toContain('outside the allowed project root');
    expect(firstTextContent(result.content)).not.toContain(summary.objective);
  });

  it('fails a read of a workspace proposal whose repository is outside the root', async () => {
    pendingIn(outside);
    outsideRoot();

    const result = await getTaktGoalProposal({ cwd, conversationId: workspaceConversationId, path: 'summary.objective' }, { allowedProjectRoot: root });

    expect(result.isError).toBe(true);
    expect(doubles.withinRoot).toHaveBeenCalledWith(outside, root);
    expect(firstTextContent(result.content)).toContain('outside the allowed project root');
    expect(firstTextContent(result.content)).not.toContain(summary.objective);
  });

  it.each(['approve', 'reject'] as const)('does not submit a %s of a proposal whose repository is outside the root', async (operation) => {
    pendingIn(outside);
    outsideRoot();

    const result = operation === 'approve'
      ? await approveTaktGoalProposal(workspaceInput, { allowedProjectRoot: root }, signal)
      : await rejectTaktGoalProposal(workspaceInput, { allowedProjectRoot: root }, signal);

    expect(result.isError).toBe(true);
    expect(firstTextContent(result.content)).toContain('outside the allowed project root');
    expect(doubles.read).toHaveBeenCalledWith(workspaceConversationId);
    expect(doubles.withinRoot).toHaveBeenCalledWith(outside, root);
    expect(doubles.constructClient).not.toHaveBeenCalled();
    expect(doubles.submit).not.toHaveBeenCalled();
  });

  it.each(['approve', 'reject'] as const)('submits a %s of the inspected revision whose repository is inside the root', async (operation) => {
    pendingIn(`${root}/repository`);
    outsideRoot();
    acceptSubmission();

    const pending = operation === 'approve'
      ? approveTaktGoalProposal(workspaceInput, { allowedProjectRoot: root }, signal)
      : rejectTaktGoalProposal(workspaceInput, { allowedProjectRoot: root }, signal);
    await vi.waitFor(() => expect(emit).toBeDefined());
    emit!({ kind: 'result', operationId, result: operation === 'approve'
      ? { kind: 'goal_registered', goal: goalRecord() } : { kind: 'notice', message: '登録案を取り下げました' } });
    const result = await pending;

    expect(result.isError, firstTextContent(result.content)).toBeUndefined();
    expect(doubles.submit).toHaveBeenCalledOnce();
    expect(doubles.submit.mock.calls[0]![0]).toMatchObject({ revision, conversationId: workspaceConversationId });
  });

  it.each([
    ['approve', 'no proposal is pending'], ['reject', 'no proposal is pending'],
    ['approve', 'the request names an older revision'], ['reject', 'the request names an older revision'],
  ] as const)('refuses a %s as stale without submitting when %s', async (operation, condition) => {
    pendingIn(condition === 'no proposal is pending' ? null : `${root}/repository`);
    outsideRoot();
    const input = { ...workspaceInput, revision: condition === 'no proposal is pending' ? revision : revision - 1 };

    const result = operation === 'approve'
      ? await approveTaktGoalProposal(input, { allowedProjectRoot: root }, signal)
      : await rejectTaktGoalProposal(input, { allowedProjectRoot: root }, signal);

    expect(result.isError).toBe(true);
    expect(firstTextContent(result.content)).toContain('stale_summary: The displayed proposal has changed');
    expect(doubles.constructClient).not.toHaveBeenCalled();
    expect(doubles.submit).not.toHaveBeenCalled();
  });

  it.each(['approve', 'reject'] as const)('resolves the saved proposal ID before a %s when no root is configured', async (operation) => {
    pendingIn(cwd);
    doubles.submit.mockResolvedValue({ kind: 'error', code: 'stale_summary', message: 'The displayed proposal has changed' });

    if (operation === 'approve') await approveTaktGoalProposal(workspaceInput, {}, signal);
    else await rejectTaktGoalProposal(workspaceInput, {}, signal);

    expect(doubles.read).toHaveBeenCalledWith(workspaceConversationId);
    expect(doubles.submit).toHaveBeenCalledOnce();
    expect(doubles.submit.mock.calls[0]![0]).toMatchObject({ proposalId, revision });
  });
});

it('creates a pending goal proposal through a propose_summary command', async () => {
  acceptSubmission();
  doubles.read.mockResolvedValue({ record: recordFixture(repositoryAssignment, { revision, repositoryDirectory: cwd, summary }) });

  const pending = createTaktGoalProposal({ cwd, summary }, {}, signal);
  await vi.waitFor(() => expect(emit).toBeDefined());
  emit!({ kind: 'result', operationId, result: { kind: 'proposal_created',
    proposal: { revision: revision + 100, repositoryDirectory: cwd }, message: 'Goal proposal created.' } });
  const result = await pending;

  expect(result.isError, firstTextContent(result.content)).toBeUndefined();
  expect(doubles.constructClient.mock.calls[0]![0]).toEqual(repositoryAssignment);
  const command = doubles.submit.mock.calls[0]![0] as ConversationCommand;
  expect(command).toEqual({ kind: 'propose_summary', conversationId: ownerConversationId, repositoryDirectory: cwd, summary });
  expect(JSON.parse(firstTextContent(result.content))).toMatchObject({
    proposal: { revision: revision + 100, conversationId: ownerConversationId, repositoryDirectory: cwd },
  });
});

it('returns the conversation error when a goal proposal is already pending', async () => {
  acceptSubmission();

  const pending = createTaktGoalProposal({ cwd, summary }, {}, signal);
  await vi.waitFor(() => expect(emit).toBeDefined());
  emit!({ kind: 'result', operationId, result: { kind: 'error', code: 'proposal_pending', message: 'A goal proposal is already pending.' } });
  const result = await pending;

  expect(result.isError).toBe(true);
  expect(firstTextContent(result.content)).toContain('proposal_pending');
});

it('refuses to create a goal proposal for a repository outside the MCP scope', async () => {
  doubles.withinRoot.mockReturnValue(false);

  const result = await createTaktGoalProposal({ cwd, summary }, {}, signal);

  expect(result.isError).toBe(true);
  expect(doubles.submit).not.toHaveBeenCalled();
});
