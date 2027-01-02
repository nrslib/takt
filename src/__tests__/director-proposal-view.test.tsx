import { createElement } from 'react';
import { cleanup, render } from 'ink-testing-library';
import { afterEach, expect, it, vi } from 'vitest';
import { DirectorView } from '../features/director/DirectorView.js';
import type { PendingSummary } from '../infra/conversations/schema.js';
import type { ConversationState, Submission } from '../features/manager/conversationPort.js';
import { conversationId } from '../infra/conversations/identity.js';
import { proposalOperationError } from '../features/manager/conversationProposals.js';
import { getLabel } from '../shared/i18n/index.js';
import { stripAnsi } from '../shared/utils/text.js';
import { deferred } from './helpers/daemon-turn.js';
import { DOWN, ENTER, ESC, UP, ManagerClientDouble } from './helpers/manager-tui-fixtures.js';

afterEach(cleanup);
const PROPOSAL_MENU = '\x10';
const startedAt = Date.parse('2026-11-01T00:00:00Z');

function fixture(lang: 'ja' | 'en' = 'en') {
  const repositoryDirectory = '/blog';
  const managerId = conversationId({ kind: 'repository', repositoryDirectory });
  const a: PendingSummary = {
    proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 2, managerId, repositoryDirectory,
    summary: { objective: 'Article list', outOfScope: ['Editing articles'], acceptanceCriteria: ['List published articles'], constraints: [] },
  };
  const b: PendingSummary = {
    proposalId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', revision: 7, managerId, repositoryDirectory,
    summary: { objective: 'CSV export', outOfScope: ['JSON export'], acceptanceCriteria: ['Download visible columns'],
      constraints: ['Keep column order'], startBranch: 'release', integrationBranch: 'main',
      specifications: { gherkin: 'Feature: CSV export\n  Scenario: Download columns\n    Then all visible columns are exported' } },
  };
  const state: ConversationState = { conversationId: conversationId({ kind: 'daemon' }), assignment: { kind: 'daemon' },
    revision: 31, proposals: [a, b], approvals: [], running: null, interrupted: false };
  const client = new ManagerClientDouble({ state,
    items: [{ kind: 'assignment', assignment: { kind: 'daemon', repositoryDirectories: [] } }] });
  const app = render(createElement(DirectorView, { client, lang, startedAt, onExit: vi.fn() }));
  const frame = () => stripAnsi(app.lastFrame()!).replace(/\s+/gu, ' ');
  return { client, app, a, b, state, frame };
}
type Context = ReturnType<typeof fixture>;

async function openList(context: Context): Promise<void> {
  await vi.waitFor(() => expect(context.app.lastFrame()).toBeTruthy());
  context.app.stdin.write(PROPOSAL_MENU);
  await vi.waitFor(() => {
    expect(context.frame()).toContain(context.a.proposalId);
    expect(context.frame()).toContain(context.b.proposalId);
  });
}

async function inspectSecond(context: Context): Promise<void> {
  await openList(context);
  context.app.stdin.write(DOWN);
  context.app.stdin.write(ENTER);
  await vi.waitFor(() => expect(context.frame()).toContain('Download visible columns'));
}

async function submitSecond(context: Context, kind: 'approve_summary' | 'dismiss_summary'): Promise<void> {
  await inspectSecond(context);
  context.app.stdin.write(kind === 'approve_summary' ? UP : DOWN);
  context.app.stdin.write(ENTER);
  if (kind === 'approve_summary') context.app.stdin.write(ENTER);
  await vi.waitFor(() => expect(context.client.commands()).toEqual([{
    kind, conversationId: context.state.conversationId, proposalId: context.b.proposalId, revision: context.b.revision,
  }]));
}

it.each(['ja', 'en'] as const)('opens all daemon proposals with ID and revision using the advertised dedicated shortcut (%s)', async (lang) => {
  const context = fixture(lang);
  await vi.waitFor(() => expect(context.frame()).toMatch(/(?:Ctrl\+P|\^P)/u));
  context.app.stdin.write(PROPOSAL_MENU);
  await vi.waitFor(() => {
    for (const proposal of [context.a, context.b]) {
      expect(context.frame()).toContain(proposal.proposalId);
      expect(context.frame()).toContain(`v${proposal.revision}`);
      expect(context.frame()).toContain(proposal.summary.objective);
    }
  });
  expect(context.client.commands()).toEqual([]);
});

it.each(['ja', 'en'] as const)('shows arrow-selection guidance while inspecting a goal revision (%s)', async (lang) => {
  const context = fixture(lang);
  const revision = { ...context.b, goalRevision: { goalId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', baseVersion: 1,
    previous: { objective: 'Previous objective', outOfScope: [], acceptanceCriteria: ['Previous criterion'], constraints: [] },
    reason: 'The agreement changed' } };
  context.client.change({ state: { ...context.state, proposals: [context.a, revision] } });

  await inspectSecond(context);

  expect(context.frame()).toContain(getLabel('director.proposals.detailHint', lang).replace(/\s+/gu, ' '));
});

it.each(['ja', 'en'] as const)('reserves rows for the wrapped proposal shortcuts in a narrow terminal (%s)', async (lang) => {
  const context = fixture(lang);
  Object.defineProperties(context.app.stdout, {
    columns: { configurable: true, value: 42 }, rows: { configurable: true, value: 12 },
  });
  context.app.stdout.emit('resize');
  await vi.waitFor(() => expect(context.app.lastFrame()).toBeTruthy());
  context.app.stdin.write(PROPOSAL_MENU);
  const hint = getLabel('director.proposals.listHint', lang).split('  ');
  await vi.waitFor(() => {
    expect(context.frame()).toContain(context.a.proposalId);
    expect(context.frame()).not.toContain(context.b.proposalId);
    for (const item of hint) expect(context.frame()).toContain(item);
    expect(stripAnsi(context.app.lastFrame()!).split('\n').length).toBeLessThanOrEqual(12);
  });
  context.app.stdin.write('\x1b[6~');
  await vi.waitFor(() => expect(context.frame()).toContain(context.b.proposalId));
});

it('inspects the second proposal including its manager, repository, conditions, specifications and branches', async () => {
  const context = fixture();
  await inspectSecond(context);
  const expected = [context.b.managerId!, context.b.repositoryDirectory, context.b.summary.objective,
    ...context.b.summary.outOfScope, ...context.b.summary.acceptanceCriteria, ...context.b.summary.constraints,
    'Feature: CSV export', 'all visible columns are exported', 'release', 'main'];
  let observed = context.frame();
  for (let page = 0; page < 8; page++) {
    context.app.stdin.write('\x1b[6~');
    await new Promise<void>((resolve) => setImmediate(resolve));
    observed += context.frame();
  }
  for (const text of expected) expect(observed.replace(/\s/gu, '')).toContain(text.replace(/\s/gu, ''));
  expect(context.client.commands()).toEqual([]);
});

it.each(['approve_summary', 'dismiss_summary'] as const)('shows a goal revision comparison and submits only its selected %s operation', async (kind) => {
  const context = fixture();
  const previous = { objective: 'Previous export scope', outOfScope: ['Previous exclusion'],
    acceptanceCriteria: ['Previous export criterion'], constraints: ['Previous export constraint'],
    specifications: { gherkin: 'Feature: Previous export', alloy: 'sig RemovedExportSpecification {}' } };
  const b = { ...context.b, goalRevision: { goalId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', baseVersion: 1,
    previous, reason: 'The approved export agreement changed' } };
  Object.defineProperty(context.app.stdout, 'rows', { configurable: true, value: 100 });
  context.app.stdout.emit('resize');
  context.client.change({ state: { ...context.state, proposals: [context.a, b] } });
  await inspectSecond(context);
  let observed = context.frame();
  for (let page = 0; page < 12; page++) {
    context.app.stdin.write('\x1b[6~');
    await new Promise<void>((resolve) => setImmediate(resolve));
    observed += context.frame();
  }
  for (const text of [b.goalRevision.goalId, b.goalRevision.reason, previous.objective, ...previous.outOfScope,
    ...previous.acceptanceCriteria, ...previous.constraints, ...Object.values(previous.specifications),
    b.summary.objective, ...b.summary.acceptanceCriteria, ...b.summary.specifications!.gherkin!.split('\n')]) {
    expect(observed.replace(/\s/gu, '')).toContain(text.replace(/\s/gu, ''));
  }
  const sections = (frame: string) => {
    const after = frame.indexOf(getLabel('director.revisionAfter', 'en'));
    const before = frame.indexOf(getLabel('director.revisionBefore', 'en'));
    expect(after).toBeGreaterThanOrEqual(0);
    expect(before).toBeGreaterThan(after);
    return { after: frame.slice(after, before), before: frame.slice(before) };
  };
  const compared = sections(context.frame());
  for (const value of [b.summary.objective, ...b.summary.outOfScope, ...b.summary.acceptanceCriteria, ...b.summary.constraints]) expect(compared.after).toContain(value);
  for (const value of [previous.objective, ...previous.outOfScope, ...previous.acceptanceCriteria, ...previous.constraints]) expect(compared.before).toContain(value);
  for (const value of Object.values(b.summary.specifications!).flatMap(text => text.split('\n'))) expect(compared.after.replace(/\s/gu, '')).toContain(value.replace(/\s/gu, ''));
  for (const value of Object.values(previous.specifications).flatMap(text => text.split('\n'))) expect(compared.before.replace(/\s/gu, '')).toContain(value.replace(/\s/gu, ''));
  expect(compared.after).not.toContain(previous.objective);
  expect(compared.before).not.toContain(b.summary.objective);
  const changed = { ...b, summary: { ...b.summary, objective: 'Only proposed objective changes' } };
  context.client.change({ state: { ...context.state, proposals: [context.a, changed] } });
  await vi.waitFor(() => expect(sections(context.frame()).after).toContain(changed.summary.objective));
  expect(sections(context.frame()).before).toBe(compared.before);
  expect(context.client.commands()).toEqual([]);
  context.app.stdin.write(kind === 'approve_summary' ? UP : DOWN);
  context.app.stdin.write(ENTER);
  await vi.waitFor(() => expect(context.client.commands()).toEqual([{
    kind, conversationId: context.state.conversationId, proposalId: b.proposalId, revision: b.revision,
  }]));
});

it('shows an empty daemon list and receives a newly saved proposal on the same screen', async () => {
  const context = fixture();
  context.client.change({ state: { ...context.state, proposals: [] } });
  await vi.waitFor(() => expect(context.app.lastFrame()).toBeTruthy());
  context.app.stdin.write(PROPOSAL_MENU);
  await vi.waitFor(() => expect(context.frame()).toContain(getLabel('director.proposals.empty', 'en')));
  context.app.stdin.write(ENTER);
  expect(context.client.commands()).toEqual([]);
  context.client.change({ state: { ...context.state, proposals: [context.a] } });
  await vi.waitFor(() => {
    expect(context.frame()).toContain(context.a.proposalId);
    expect(context.frame()).not.toContain(getLabel('director.proposals.empty', 'en'));
  });
  context.app.stdin.write(ENTER);
  await vi.waitFor(() => expect(context.frame()).toContain('List published articles'));
  expect(context.client.commands()).toEqual([]);
});

it.each(['ja', 'en'] as const)('shows an unread snapshot becoming incomplete and then complete on the same proposal screen (%s)', async (lang) => {
  const context = fixture(lang);
  const title = getLabel('director.proposals.title', lang);
  const empty = getLabel('director.proposals.empty', lang);
  context.client.change({ state: null, readStatus: 'reading' });
  await vi.waitFor(() => expect(context.app.lastFrame()).toBeTruthy());
  context.app.stdin.write(PROPOSAL_MENU);
  await vi.waitFor(() => {
    expect(context.frame()).toContain(getLabel('director.inventory.reading', lang));
    expect(context.frame()).not.toContain(empty);
    expect(context.frame()).not.toContain(`${title} · 0`);
  });
  context.client.change({ readStatus: 'incomplete' });
  await vi.waitFor(() => {
    expect(context.frame()).toContain(getLabel('director.inventory.incomplete', lang));
    expect(context.frame()).not.toContain(getLabel('director.inventory.reading', lang));
    expect(context.frame()).not.toContain(empty);
    expect(context.frame()).not.toContain(`${title} · 0`);
  });
  context.client.change({ state: context.state, readStatus: 'complete' });
  await vi.waitFor(() => {
    expect(context.frame()).toContain(`${title} · 2`);
    for (const proposal of [context.a, context.b]) {
      expect(context.frame()).toContain(proposal.proposalId);
      expect(context.frame()).toContain(`v${proposal.revision}`);
    }
    expect(context.frame()).not.toContain(empty);
    expect(context.frame()).not.toContain(getLabel('director.inventory.incomplete', lang));
  });
  expect(context.client.commands()).toEqual([]);
});

it.each([
  ['ja', 'reading'], ['ja', 'incomplete'], ['en', 'reading'], ['en', 'incomplete'],
] as const)('shows an empty list only after its read completes (%s, %s)', async (lang, readStatus) => {
  const context = fixture(lang);
  const title = getLabel('director.proposals.title', lang);
  const empty = getLabel('director.proposals.empty', lang);
  context.client.change({ state: { ...context.state, proposals: [] }, readStatus });
  await vi.waitFor(() => expect(context.app.lastFrame()).toBeTruthy());
  context.app.stdin.write(PROPOSAL_MENU);
  await vi.waitFor(() => {
    expect(context.frame()).toContain(getLabel(`director.inventory.${readStatus}`, lang));
    expect(context.frame()).not.toContain(empty);
    expect(context.frame()).not.toContain(`${title} · 0`);
  });
  context.client.change({ readStatus: 'complete' });
  await vi.waitFor(() => {
    expect(context.frame()).toContain(`${title} · 0`);
    expect(context.frame()).toContain(empty);
    expect(context.frame()).not.toContain(getLabel(`director.inventory.${readStatus}`, lang));
  });
  expect(context.client.commands()).toEqual([]);
});

it.each(['reading', 'incomplete'] as const)('keeps saved proposals visible and decisions disabled until the read completes (%s)', async (readStatus) => {
  const context = fixture();
  const message = getLabel(`director.inventory.${readStatus}`, 'en');
  await openList(context);
  context.app.stdin.write(DOWN);
  context.client.change({ readStatus });
  await vi.waitFor(() => {
    expect(context.frame()).toContain(message);
    for (const proposal of [context.a, context.b]) {
      expect(context.frame()).toContain(proposal.proposalId);
      expect(context.frame()).toContain(`v${proposal.revision}`);
    }
  });
  context.app.stdin.write(ENTER);
  await vi.waitFor(() => {
    expect(context.frame()).toContain('Download visible columns');
    expect(context.frame()).toContain(message);
    expect(stripAnsi(context.app.lastFrame()!)).toContain(getLabel('director.proposals.readOnlyHint', 'en'));
  });
  context.app.stdin.write(UP);
  context.app.stdin.write(ENTER);
  context.app.stdin.write(DOWN);
  context.app.stdin.write(ENTER);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(context.client.commands()).toEqual([]);
  context.client.change({ readStatus: 'complete' });
  await vi.waitFor(() => {
    expect(context.frame()).not.toContain(message);
    expect(stripAnsi(context.app.lastFrame()!)).toContain(getLabel('director.proposals.detailHint', 'en'));
  });
  context.app.stdin.write(UP);
  context.app.stdin.write(ENTER);
  context.app.stdin.write(ENTER);
  await vi.waitFor(() => expect(context.client.commands()).toEqual([{
    kind: 'approve_summary', conversationId: context.state.conversationId,
    proposalId: context.b.proposalId, revision: context.b.revision,
  }]));
});

it('pages through a proposal list and submits the last proposal rather than the first visible one', async () => {
  const context = fixture();
  Object.defineProperty(context.app.stdout, 'rows', { configurable: true, value: 60 });
  context.app.stdout.emit('resize');
  const extra = Array.from({ length: 12 }, (_, index): PendingSummary => ({ ...context.a,
    proposalId: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    summary: { ...context.a.summary, objective: `Extra proposal ${index + 1}` },
  }));
  const last = extra.at(-1)!;
  context.client.change({ state: { ...context.state, proposals: [context.a, context.b, ...extra] } });
  await openList(context);
  expect(context.frame()).not.toContain(last.proposalId);
  context.app.stdin.write('\x1b[6~');
  context.app.stdin.write(DOWN);
  await vi.waitFor(() => expect(context.frame()).toContain(last.proposalId));
  context.app.stdin.write(ENTER);
  await vi.waitFor(() => expect(context.frame()).toContain(last.summary.objective));
  context.app.stdin.write(UP);
  context.app.stdin.write(ENTER);
  context.app.stdin.write(ENTER);
  await vi.waitFor(() => expect(context.client.commands()).toEqual([{ kind: 'approve_summary',
    conversationId: context.state.conversationId, proposalId: last.proposalId, revision: last.revision }]));
});

it('keeps the selected ID across reordering and follows revision and removal on the same screen', async () => {
  const context = fixture();
  await openList(context);
  context.app.stdin.write(DOWN);
  const revised = { ...context.b, revision: 8, summary: { ...context.b.summary, objective: 'Updated CSV export' } };
  context.client.change({ state: { ...context.state, proposals: [revised, context.a] } });
  await vi.waitFor(() => expect(context.frame()).toContain(revised.summary.objective));
  context.app.stdin.write(ENTER);
  await vi.waitFor(() => {
    expect(context.frame()).toContain(revised.proposalId);
    expect(context.frame()).toContain('v8');
    expect(context.frame()).toContain('Download visible columns');
  });
  context.app.stdin.write(ESC);
  await vi.waitFor(() => expect(context.frame()).toContain(context.a.proposalId));
  context.client.change({ state: { ...context.state, proposals: [context.a] } });
  await vi.waitFor(() => {
    expect(context.frame()).toContain(context.a.proposalId);
    expect(context.frame()).not.toContain(context.b.proposalId);
  });
  expect(context.client.commands()).toEqual([]);
});

it('distinguishes proposals with the same objective by ID when inspecting and approving', async () => {
  const context = fixture();
  const b = { ...context.b, summary: { ...context.b.summary, objective: context.a.summary.objective } };
  context.client.change({ state: { ...context.state, proposals: [context.a, b] } });
  await submitSecond(context, 'approve_summary');
  expect(context.client.commands()[0]).toMatchObject({ proposalId: b.proposalId, revision: b.revision });
});

it('scrolls a long proposal specification to its last line without submitting an operation', async () => {
  const context = fixture();
  const lines = Array.from({ length: 80 }, (_, index) => `Specification line ${index + 1}`);
  const b = { ...context.b, summary: { ...context.b.summary, specifications: { gherkin: lines.join('\n') } } };
  context.client.change({ state: { ...context.state, proposals: [context.a, b] } });
  Object.defineProperty(context.app.stdout, 'rows', { configurable: true, value: 24 });
  context.app.stdout.emit('resize');
  await inspectSecond(context);
  expect(context.frame()).not.toContain(lines.at(-1));
  for (let page = 0; page < 20 && !context.frame().includes(lines.at(-1)!); page++) {
    const before = context.app.frames.length;
    context.app.stdin.write('\x1b[6~');
    await vi.waitFor(() => expect(context.app.frames.length).toBeGreaterThan(before));
  }
  expect(context.frame()).toContain(lines.at(-1));
  expect(context.client.commands()).toEqual([]);
});

it('pages from the visible end of a proposal after its verification hint frees a line', async () => {
  const context = fixture();
  const b = { ...context.b, summary: { ...context.b.summary, specifications: undefined } };
  context.client.change({ state: { ...context.state, proposals: [context.a, b] } });
  Object.defineProperties(context.app.stdout, {
    columns: { configurable: true, value: 42 }, rows: { configurable: true, value: 14 },
  });
  context.app.stdout.emit('resize');
  await vi.waitFor(() => expect(context.app.lastFrame()).toBeTruthy());
  context.app.stdin.write(PROPOSAL_MENU);
  await vi.waitFor(() => expect(context.frame()).toContain(context.a.proposalId));
  context.app.stdin.write(DOWN);
  await vi.waitFor(() => expect(context.frame()).toContain(b.proposalId));
  context.app.stdin.write(ENTER);
  await vi.waitFor(() => expect(context.frame()).toContain(getLabel('manager.summary.title', 'en')));
  const start = getLabel('manager.summary.startBranch', 'en') + ': release';
  const integration = getLabel('manager.summary.integrationBranch', 'en') + ': main';
  for (let count = 0; count < 30 && !context.frame().includes(integration); count++) {
    const before = context.app.frames.length;
    context.app.stdin.write('\x1b[6~');
    await vi.waitFor(() => expect(context.app.frames.length).toBeGreaterThan(before));
  }
  expect(context.frame()).toContain(integration);
  expect(context.frame()).not.toContain(start);

  context.client.change({ state: { ...context.state, proposals: [context.a, b], running: {
    kind: 'verify_summary_quint', operationId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', generation: 1,
    verification: { proposalId: b.proposalId, revision: b.revision },
  } } });
  await vi.waitFor(() => {
    expect(context.frame()).toContain(getLabel('manager.verifyProposalInterruptHint', 'en'));
    expect(context.frame()).toContain(start);
    expect(context.frame()).toContain(integration);
  });
  context.app.stdin.write('\x1b[5~');
  await vi.waitFor(() => {
    expect(context.frame()).toContain(getLabel('manager.summary.constraints', 'en'));
    expect(context.frame()).toContain('Keep column order');
    expect(context.frame()).not.toContain(start);
  });
});

it.each(['approve_summary', 'dismiss_summary'] as const)('submits only the inspected proposal for %s and waits for the daemon snapshot to remove it', async (kind) => {
  const context = fixture();
  await submitSecond(context, kind);
  const operationId = await context.client.operation();
  context.app.stdin.write(ESC);
  await vi.waitFor(() => {
    expect(context.frame()).toContain(context.a.summary.objective);
    expect(context.frame()).toContain(context.b.summary.objective);
  });
  context.client.output({ kind: 'result', operationId, result: { kind: 'notice', message: 'Daemon operation completed' } });
  context.client.change({ state: { ...context.state, proposals: [context.a] } });
  await vi.waitFor(() => {
    expect(context.frame()).toContain(context.a.proposalId);
    expect(context.frame()).not.toContain(context.b.proposalId);
    expect(context.frame()).toContain('Daemon operation completed');
  });
  expect(context.client.commands()).toHaveLength(1);
});

it.each([false, true])('attaches the displayed proposal to one Director message, with Esc detachment=%s', async (detach) => {
  const context = fixture();
  await inspectSecond(context);
  context.app.stdin.write(DOWN);
  context.app.stdin.write(UP);
  context.app.stdin.write(ENTER);
  const idAndRevision = context.b.proposalId.slice(0, 8) + ' v' + context.b.revision;
  await vi.waitFor(() => expect(context.frame()).toContain(idAndRevision));
  expect(context.client.commands()).toEqual([]);
  if (detach) {
    context.client.change({ state: { ...context.state, running: { operationId: 'unrelated', generation: 1, kind: 'turn' } } });
    context.app.stdin.write(ESC);
    await vi.waitFor(() => expect(context.frame()).not.toContain(idAndRevision));
    expect(context.client.commands()).toEqual([]);
    context.client.change({ state: context.state });
  } else {
    context.app.stdin.write('/skill:bad:anything');
    context.app.stdin.write(ENTER);
    await vi.waitFor(() => expect(context.frame()).toContain(getLabel('tui.skills.tool', 'en', { tools: 'claude, codex, opencode' })));
    expect(context.frame()).toContain(idAndRevision);
    expect(context.client.commands()).toEqual([]);
  }
  for (const text of ['Discuss constraints', 'Next message']) {
    context.app.stdin.write(text);
    context.app.stdin.write(ENTER);
  }
  await vi.waitFor(() => expect(context.client.commands()).toEqual([
    { kind: 'message', text: 'Discuss constraints',
      ...(detach ? {} : { proposalReference: { proposalId: context.b.proposalId, revision: context.b.revision } }) },
    { kind: 'message', text: 'Next message' },
  ]));
});

it.each([
  { text: '/make-goals', request: { mode: 'batch' } },
  { text: '/make-goals 1 Issue に1案', request: { mode: 'batch', comment: '1 Issue に1案' } },
  { text: '/make-goal Revise the columns', request: { mode: 'single', comment: 'Revise the columns' } },
] as const)('sends $text with a saved Director proposal attached', async ({ text, request }) => {
  const context = fixture();
  await inspectSecond(context);
  context.app.stdin.write(DOWN);
  context.app.stdin.write(UP);
  context.app.stdin.write(ENTER);
  const { proposalId, revision } = context.b;
  await vi.waitFor(() => expect(context.frame()).toContain(`${proposalId.slice(0, 8)} v${revision}`));

  context.app.stdin.write(`\x1b[200~${text}\x1b[201~`);
  context.app.stdin.write(ENTER);
  await vi.waitFor(() => expect(context.client.commands()).toHaveLength(1));
  const [command] = context.client.commands();
  expect(command).toMatchObject({ kind: 'message', requestProposal: true });
  if (command?.kind !== 'message') throw new Error('Expected a Director message');
  expect(command.goalProposalRequest).toStrictEqual(request);
  expect(command.requestProposalBatch).toBe(request.mode === 'batch' ? true : undefined);
  expect(command.proposalReference).toEqual(request.mode === 'batch' ? undefined : { proposalId, revision });
  if (request.mode === 'batch') {
    context.app.stdin.write('表示項目を確認したい');
    context.app.stdin.write(ENTER);
    await vi.waitFor(() => expect(context.client.commands()).toStrictEqual([
      command,
      { kind: 'message', text: '表示項目を確認したい' },
    ]));
  }
});

it('verifies the inspected proposal without approving it and interrupts Quint from its detail', async () => {
  const context = fixture();
  await inspectSecond(context);
  await vi.waitFor(() => expect(context.frame()).toContain(getLabel('manager.verifyProposalQuintAction', 'en')));
  context.app.stdin.write(UP);
  context.app.stdin.write(DOWN);
  context.app.stdin.write(ENTER);
  await vi.waitFor(() => expect(context.client.commands()).toEqual([{
    kind: 'verify_summary_quint', conversationId: context.state.conversationId,
    proposalId: context.b.proposalId, revision: context.b.revision,
  }]));
  const operationId = await context.client.operation();
  context.client.change({ state: { ...context.state, running: { kind: 'verify_summary_quint', operationId, generation: 1,
    verification: { proposalId: context.b.proposalId, revision: context.b.revision } } } });
  await vi.waitFor(() => expect(context.frame()).toContain(getLabel('manager.verifyProposalInterruptHint', 'en')));
  context.app.stdin.write(ESC);
  await vi.waitFor(() => expect(context.client.commands().at(-1)).toEqual({ kind: 'abort_turn', operationId, generation: 1 }));
  expect(context.client.getSnapshot().state?.proposals).toEqual([context.a, context.b]);
});

it('returns to the list when the inspected proposal has a newer revision than the running check', async () => {
  const context = fixture();
  await inspectSecond(context);
  context.client.change({ state: { ...context.state, running: { kind: 'verify_summary_quint',
    operationId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', generation: 1,
    verification: { proposalId: context.b.proposalId, revision: context.b.revision - 1 } } } });
  await vi.waitFor(() => expect(stripAnsi(context.app.lastFrame()!)).toContain(getLabel('director.proposals.readOnlyHint', 'en')));
  expect(context.frame()).not.toContain(getLabel('manager.verifyProposalInterruptHint', 'en'));

  context.app.stdin.write(ESC);

  await vi.waitFor(() => expect(stripAnsi(context.app.lastFrame()!)).toContain(getLabel('director.proposals.listHint', 'en')));
  expect(context.client.commands()).toEqual([]);
});

it('shows and interrupts a Quint verification started from another client during Issue confirmation', async () => {
  const context = fixture();
  await inspectSecond(context);
  context.app.stdin.write(UP);
  context.app.stdin.write(ENTER);
  const issueQuestion = getLabel('manager.summary.issueQuestion', 'en');
  await vi.waitFor(() => expect(context.frame()).toContain(issueQuestion));
  const operationId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  context.client.change({ state: { ...context.state, running: { kind: 'verify_summary_quint', operationId, generation: 1,
    verification: { proposalId: context.b.proposalId, revision: context.b.revision } } } });
  await vi.waitFor(() => {
    expect(context.frame()).toContain(getLabel('manager.verifyProposalInterruptHint', 'en'));
    expect(context.frame()).not.toContain(issueQuestion);
  });
  context.app.stdin.write(ESC);
  await vi.waitFor(() => expect(context.client.commands()).toEqual([{ kind: 'abort_turn', operationId, generation: 1 }]));
});

it('suppresses repeated decisions while submission and its accepted operation are pending', async () => {
  const context = fixture();
  const submission = deferred<Submission>();
  context.client.submit.mockImplementation((_command, onAccepted) => {
    onAccepted?.('pending-proposal-operation');
    return submission.promise;
  });
  await submitSecond(context, 'approve_summary');
  context.app.stdin.write(ENTER);
  context.app.stdin.write(UP);
  context.app.stdin.write(ENTER);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(context.client.commands()).toHaveLength(1);
  submission.resolve({ kind: 'accepted', operationId: 'pending-proposal-operation' });
  await submission.promise;
  context.app.stdin.write(UP);
  context.app.stdin.write(ENTER);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(context.client.commands()).toHaveLength(1);
});

it('retains a late proposal result after releasing the decision from an idle reconnect snapshot', async () => {
  const context = fixture();
  let submissions = 0;
  context.client.submit.mockImplementation((_command, onAccepted) => {
    const operationId = `proposal-operation-${++submissions}`;
    onAccepted?.(operationId);
    return Promise.resolve({ kind: 'accepted', operationId });
  });
  await inspectSecond(context);
  context.app.stdin.write(UP);
  context.app.stdin.write(ENTER);
  context.app.stdin.write(ENTER);
  await vi.waitFor(() => {
    expect(context.client.commands()).toHaveLength(1);
    expect(context.frame()).toContain(getLabel('director.proposals.waiting', 'en'));
  });
  const operationId = await context.client.operation();

  context.client.change({ connection: 'disconnected', readStatus: 'incomplete' });
  await vi.waitFor(() => expect(context.frame()).toContain(getLabel('director.proposals.waiting', 'en')));
  context.client.change({ connection: 'connected', readStatus: 'incomplete' });
  await vi.waitFor(() => expect(context.frame()).toContain(getLabel('director.proposals.waiting', 'en')));
  context.client.change({ readStatus: 'complete',
    state: { ...context.state, running: null, queuedMessageCount: 0 } });
  await vi.waitFor(() => expect(context.frame()).not.toContain(getLabel('director.proposals.waiting', 'en')));
  context.client.change({ items: [...context.client.getSnapshot().items, { kind: 'turn_result', operationId, acceptedSequence: 1,
    result: { kind: 'error', code: 'registration_failed', message: 'Registration failed' } }] });
  await vi.waitFor(() => expect(context.frame()).toContain('Registration failed'));
  context.app.stdin.write(DOWN);
  context.app.stdin.write(ENTER);
  await vi.waitFor(() => expect(context.client.commands()).toHaveLength(2));
});

it('returns from detail and list without dismissing a proposal and preserves the conversation draft', async () => {
  const context = fixture();
  await vi.waitFor(() => expect(context.frame()).toContain(getLabel('director.placeholder', 'en')));
  context.app.stdin.write('Conversation draft');
  await inspectSecond(context);
  context.app.stdin.write('Ignored modal input');
  context.app.stdin.write('\x1b[200~Ignored modal paste\x1b[201~');
  context.app.stdin.write(ESC);
  await vi.waitFor(() => expect(context.frame()).toContain(context.a.proposalId));
  context.app.stdin.write(ESC);
  await vi.waitFor(() => expect(context.frame()).toContain('Conversation draft'));
  expect(context.client.commands()).toEqual([]);
  context.app.stdin.write(ENTER);
  await vi.waitFor(() => expect(context.client.commands()).toEqual([{ kind: 'message', text: 'Conversation draft' }]));
});

it('returns from Issue confirmation to the same Director proposal and carries only the explicit create choice', async () => {
  const context = fixture();
  await inspectSecond(context);
  context.app.stdin.write(UP);
  context.app.stdin.write(ENTER);
  await vi.waitFor(() => expect(context.frame()).toContain('Create an issue for this goal?'));
  context.app.stdin.write(UP);
  context.app.stdin.write(ESC);
  await vi.waitFor(() => expect(context.frame()).toContain('Download visible columns'));
  expect(context.client.commands()).toEqual([]);
  context.app.stdin.write(ENTER);
  await vi.waitFor(() => expect(context.frame()).toContain('Create an issue for this goal?'));
  context.app.stdin.write(UP);
  context.app.stdin.write(ENTER);
  await vi.waitFor(() => expect(context.client.commands()).toEqual([{ kind: 'approve_summary', createIssue: true,
    conversationId: context.state.conversationId, proposalId: context.b.proposalId, revision: context.b.revision }]));
});

it.each(['revision', 'removal'] as const)('does not carry a chosen approval to a different proposal state after %s', async (change) => {
  const context = fixture();
  await inspectSecond(context);
  context.app.stdin.write(UP);
  const proposals = change === 'revision'
    ? [context.a, { ...context.b, revision: 8, summary: { ...context.b.summary, objective: 'Revised CSV' } }]
    : [context.a];
  context.client.change({ state: { ...context.state, proposals } });
  await vi.waitFor(() => {
    if (change === 'revision') expect(context.frame()).toContain('Revised CSV');
    else expect(context.frame()).not.toContain(context.b.proposalId);
  });
  context.app.stdin.write(ENTER);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(context.client.commands()).toEqual([]);
});

it.each(['stale', 'handed_off', 'dismissed'] as const)('shows the common %s rejection returned at submission without changing the list', async (terminal) => {
  const context = fixture();
  const source = terminal === 'stale'
    ? { proposals: [{ ...context.b, revision: 8 }], approvals: [] }
    : { proposals: [], approvals: terminal === 'handed_off'
      ? [{ proposalId: context.b.proposalId, revision: 7, state: 'handed_off' as const, managerId: context.b.managerId!,
        repositoryDirectory: context.b.repositoryDirectory, operationId: 'handoff-operation' }]
      : [{ proposalId: context.b.proposalId, revision: 7, state: 'dismissed' as const, repositoryDirectory: context.b.repositoryDirectory }] };
  const message = proposalOperationError(source, context.b.proposalId, 7, 'en');
  context.client.submit.mockResolvedValue({ kind: 'error', code: 'stale_summary', message });
  await submitSecond(context, 'approve_summary');
  await vi.waitFor(() => expect(context.frame()).toContain(message));
  context.app.stdin.write(ESC);
  await vi.waitFor(() => expect(context.frame()).toContain(context.a.proposalId));
  context.app.stdin.write(ESC);
  await vi.waitFor(() => expect(context.frame()).toContain(getLabel('director.placeholder', 'en')));
  context.app.stdin.write(PROPOSAL_MENU);
  await vi.waitFor(() => {
    for (const proposal of [context.a, context.b]) {
      expect(context.frame()).toContain(proposal.proposalId);
      expect(context.frame()).toContain(`v${proposal.revision}`);
    }
  });
});

it.each(['approve_summary', 'dismiss_summary'] as const)('shows an execution-time stale rejection once for %s', async (kind) => {
  const context = fixture();
  await submitSecond(context, kind);
  const operationId = await context.client.operation();
  const message = proposalOperationError({ proposals: [{ ...context.b, revision: 8 }], approvals: [] }, context.b.proposalId, 7, 'en');
  context.client.output({ kind: 'result', operationId, result: { kind: 'error', code: 'stale_summary', message } });
  await vi.waitFor(() => {
    expect(context.frame()).toContain(message);
    expect(context.frame().split(message)).toHaveLength(2);
  });
  expect(context.client.commands()).toHaveLength(1);
});

it.each(['disconnected', 'reading', 'incomplete', 'running'] as const)('does not submit proposal decisions while %s', async (status) => {
  const context = fixture();
  await inspectSecond(context);
  context.client.change(status === 'disconnected' ? { connection: 'disconnected' }
    : status === 'reading' || status === 'incomplete' ? { readStatus: status }
      : { state: { ...context.state, running: { operationId: 'director-turn', generation: 1, kind: 'turn' } } });
  await vi.waitFor(() => {
    expect(context.frame()).toContain(context.b.proposalId);
    if (status !== 'running') {
      expect(context.frame()).toContain(getLabel(`director.inventory.${status === 'reading' ? 'reading' : 'incomplete'}`, 'en'));
    }
  });
  context.app.stdin.write(UP);
  context.app.stdin.write(ENTER);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(context.client.commands()).toEqual([]);
});

it('keeps question, goal, manager and history shortcuts available alongside pending proposals', async () => {
  const context = fixture();
  Object.defineProperty(context.app.stdout, 'rows', { configurable: true, value: 60 });
  context.app.stdout.emit('resize');
  context.client.change({ items: [{ kind: 'inquiry', inquiry: { objective: 'Choose format',
    target: { goalId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', repositoryDirectory: '/blog' },
    question: { id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', kind: 'question', status: 'pending', recipient: 'human', body: 'Which format?', options: ['CSV'] },
  } }, { kind: 'tool_history', history: { operationId: 'history-operation', generation: 1, finished: true, history: { entries: [{
    key: 'history', toolId: 'history', tool: 'takt_list_managers', status: 'success', association: 'matched',
    context: { operationId: 'history-operation', generation: 1, callId: 'history-call' },
    input: {}, output: '', result: 'Saved manager history',
  }] } } }] });
  await vi.waitFor(() => expect(context.frame()).toContain('Q&A(1)'));
  context.app.stdin.write('\x12');
  await vi.waitFor(() => expect(context.frame()).toContain('Choose format'));
  context.app.stdin.write(ESC);
  context.app.stdin.write('\x07');
  await vi.waitFor(() => expect(context.frame()).toContain(getLabel('director.inventory.noGoals', 'en')));
  context.app.stdin.write(ESC);
  context.app.stdin.write('\x0c');
  await vi.waitFor(() => expect(context.frame()).toContain(getLabel('director.inventory.noManagers', 'en')));
  context.app.stdin.write(ESC);
  await vi.waitFor(() => expect(context.frame()).not.toContain(getLabel('director.inventory.noManagers', 'en')));
  context.app.stdin.write('\x0f');
  await vi.waitFor(() => expect(context.frame()).toContain('Saved manager history'));
  expect(context.client.commands()).toEqual([]);
});

it.each(['ja', 'en'] as const)('advertises the proposal shortcut after the terminal narrows (%s)', async (lang) => {
  const context = fixture(lang);
  Object.defineProperty(context.app.stdout, 'columns', { configurable: true, value: 48 });
  context.app.stdout.emit('resize');
  await vi.waitFor(() => expect(context.frame()).toMatch(/(?:Ctrl\+P|\^P)/u));
});

it('shows a redisplay notice from the shared conversation once without opening the list', async () => {
  const context = fixture();
  const message = [context.a, context.b].map((proposal) => `${proposal.proposalId} (v${proposal.revision}): ${proposal.summary.objective}`).join('\n');
  const event = { id: 'proposal-redisplay', message };
  context.client.output({ kind: 'notice', ...event });
  context.client.change({ items: [{ kind: 'display_event', event, directorNotificationRecordedAt: new Date(startedAt + 1000).toISOString() }] });
  await vi.waitFor(() => {
    for (const proposal of [context.a, context.b]) {
      expect(context.frame().split(proposal.proposalId)).toHaveLength(2);
      expect(context.frame()).toContain(`v${proposal.revision}`);
    }
  });
  expect(context.client.commands()).toEqual([]);
});
