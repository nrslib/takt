import { expect, it } from 'vitest';
import { buildSlackGoalProposal, parseSlackGoalProposal, SLACK_GOAL_APPROVE, SLACK_GOAL_DISMISS, SLACK_GOAL_VERIFY_QUINT } from '../features/manager/slackGoalProposal.js';
import { getLabel } from '../shared/i18n/index.js';

const pending = { proposalId: '11111111-1111-4111-8111-111111111111', revision: 4, managerId: `manager-${'a'.repeat(64)}`, repositoryDirectory: '/blog',
  summary: { objective: 'Publish articles', outOfScope: ['Editing'], acceptanceCriteria: ['List articles'], constraints: [] } };

it('shows the assignment and required contents with three revision-bound buttons', () => {
  const messages = buildSlackGoalProposal('director-id', pending, 'en');
  expect(messages).toHaveLength(1);
  expect(messages[0]!.text).toContain('Compatibility: Unconfirmed');
  for (const text of [pending.managerId, '/blog', 'Publish articles', 'Editing', 'List articles']) expect(messages[0]!.text).toContain(text);
  const actions = messages[0]!.blocks.find((block) => block.type === 'actions');
  expect(actions?.type).toBe('actions');
  if (actions?.type !== 'actions') throw new Error('Missing proposal actions');
  expect(actions.elements.map((element) => 'action_id' in element && element.action_id)).toEqual([SLACK_GOAL_APPROVE, SLACK_GOAL_VERIFY_QUINT, SLACK_GOAL_DISMISS]);
  for (const element of actions.elements) {
    if (element.type !== 'button') throw new Error('Missing button');
    expect(parseSlackGoalProposal(element.value!)).toEqual({ conversationId: 'director-id', proposalId: pending.proposalId, revision: 4 });
  }
});

it('distinguishes two proposals at the same revision in every emitted button', () => {
  const other = { ...pending, proposalId: '22222222-2222-4222-8222-222222222222' };
  for (const proposal of [pending, other]) {
    const messages = buildSlackGoalProposal('director-id', proposal, 'en');
    const values = messages.flatMap(({ blocks }) => blocks.flatMap((block) => block.type === 'actions'
      ? block.elements.filter((element) => element.type === 'button').map((button) => button.value!) : []));
    expect(values).toHaveLength(3);
    for (const value of values) expect(parseSlackGoalProposal(value)).toEqual({
      conversationId: 'director-id', proposalId: proposal.proposalId, revision: 4,
    });
  }
});

it.each(['ja', 'en'] as const)('shows the previous and proposed agreement with revision-bound Slack decisions (%s)', (language) => {
  const previous = { objective: 'Previous objective', outOfScope: ['Previous exclusion'],
    acceptanceCriteria: ['Previous criterion'], constraints: ['Previous constraint'],
    specifications: { gherkin: 'Feature: Previous specification', alloy: 'sig RemovedSpecification {}' } };
  const proposal = { ...pending, summary: { objective: 'Revised objective', compatibility: 'Keep article URLs', outOfScope: ['Revised exclusion'],
    acceptanceCriteria: ['Revised criterion'], constraints: ['Revised constraint'],
    specifications: { gherkin: 'Feature: Revised specification', quint: 'module AddedSpecification {}' } },
    goalRevision: { goalId: '22222222-2222-4222-8222-222222222222', baseVersion: 1,
      previous, reason: 'The agreement changed after discussion' } };
  const messages = buildSlackGoalProposal('director-id', proposal, language);
  const text = messages.flatMap(({ blocks }) => blocks.flatMap((block) =>
    block.type === 'section' && block.text !== undefined ? [block.text.text] : [])).join('\n');
  for (const value of [proposal.managerId, proposal.repositoryDirectory, proposal.goalRevision.goalId, proposal.goalRevision.reason,
    previous.objective, ...previous.outOfScope, ...previous.acceptanceCriteria, ...previous.constraints,
    ...Object.values(previous.specifications), proposal.summary.objective, ...proposal.summary.outOfScope,
    ...proposal.summary.acceptanceCriteria, ...proposal.summary.constraints, ...Object.values(proposal.summary.specifications)]) {
    expect(text).toContain(value);
  }
  const afterHeading = getLabel('director.revisionAfter', language);
  const beforeHeading = getLabel('director.revisionBefore', language);
  const sections = (value: string) => {
    const after = value.indexOf(afterHeading);
    const before = value.indexOf(beforeHeading);
    expect(after).toBeGreaterThanOrEqual(0);
    expect(before).toBeGreaterThan(after);
    return { after: value.slice(after, before), before: value.slice(before) };
  };
  const compared = sections(text);
  for (const value of [proposal.summary.objective, ...proposal.summary.outOfScope, ...proposal.summary.acceptanceCriteria,
    ...proposal.summary.constraints, ...Object.values(proposal.summary.specifications)]) expect(compared.after).toContain(value);
  for (const value of [previous.objective, ...previous.outOfScope, ...previous.acceptanceCriteria,
    ...previous.constraints, ...Object.values(previous.specifications)]) expect(compared.before).toContain(value);
  expect(compared.after).toContain(proposal.summary.compatibility);
  expect(compared.after).not.toContain(previous.objective);
  expect(compared.before).not.toContain(proposal.summary.objective);
  const changed = { ...proposal, goalRevision: { ...proposal.goalRevision, previous: { ...previous, objective: 'Only previous objective changes' } } };
  const changedText = buildSlackGoalProposal('director-id', changed, language).flatMap(({ blocks }) => blocks.flatMap(block =>
    block.type === 'section' && block.text !== undefined ? [block.text.text] : [])).join('\n');
  expect(sections(changedText).before).toContain(changed.goalRevision.previous.objective);
  expect(sections(changedText).after).toBe(compared.after);
  const buttons = messages.flatMap(({ blocks }) => blocks.flatMap((block) => block.type === 'actions'
    ? block.elements.filter((element) => element.type === 'button') : []));
  expect(buttons).toHaveLength(3);
  for (const button of buttons) expect(parseSlackGoalProposal(button.value!)).toEqual({
    conversationId: 'director-id', proposalId: proposal.proposalId, revision: proposal.revision,
  });
});

it.each([
  { conversationId: 'director-id', revision: 4 },
  { conversationId: 'director-id', proposalId: '', revision: 4 },
  { conversationId: 'director-id', proposalId: pending.proposalId, revision: 0 },
  { conversationId: 'director-id', proposalId: pending.proposalId, revision: Number.MAX_SAFE_INTEGER + 1 },
])('rejects a button without a usable proposal identity and revision: %j', (value) => {
  expect(parseSlackGoalProposal(JSON.stringify(value))).toBeUndefined();
});

it('splits long content without splitting surrogate pairs and places buttons only on the final message', () => {
  const messages = buildSlackGoalProposal('director-id', { ...pending, summary: { ...pending.summary, objective: '😀'.repeat(20000) } }, 'ja');
  expect(messages.length).toBeGreaterThan(1);
  let actions = 0;
  for (const message of messages) {
    for (const block of message.blocks) {
      if (block.type === 'actions') { actions++; expect(message).toBe(messages.at(-1)); }
      if (block.type === 'section' && block.text !== undefined) {
        expect(block.text.text.length).toBeLessThanOrEqual(2900);
        expect(block.text.text.isWellFormed()).toBe(true);
      }
    }
  }
  expect(actions).toBe(1);
});

it.each(['invalid', 'null', '[]', '{"conversationId":"x","revision":-1}', '{"conversationId":"x","revision":1,"extra":true}', '{"conversationId":"x","revision":1.5}'])('ignores malformed button values: %s', (value) => {
  expect(parseSlackGoalProposal(value)).toBeUndefined();
});
