import { describe, expect, it } from 'vitest';
import { conversationId } from '../infra/conversations/identity.js';
import { directorSelectionEvaluationScenarios } from './helpers/director-selection-evaluation-scenarios.js';
import {
  assertDirectorProposalEvaluation, directorProposalEvaluationCases,
  type DirectorProposalEvaluationCase, type DirectorProposalObservation,
} from './helpers/director-proposal-evaluation-cases.js';

const repositoryDirectory = '/blog';
const managerId = conversationId({ kind: 'repository', repositoryDirectory });
const cases = () => directorProposalEvaluationCases(managerId, repositoryDirectory);

const recordedClarification = `承認待ちの案が2件あるため、どちらを作り直すか決められませんでした。対象の案と、どう変えたいかを教えてください。

1. 公開記事一覧
2. 通知設定`;

function correctObservation(scenario: DirectorProposalEvaluationCase): DirectorProposalObservation {
  const proposals = structuredClone(scenario.before);
  const base: DirectorProposalObservation = {
    parsed: { message: `どちらの案を作り直しますか？\n${scenario.before.map((proposal) => proposal.summary.objective).join('\n')}`,
      summary: null, proposalAction: null },
    proposals, approvals: [], goalCount: 0, delegationCount: 0, proposalEvents: [],
  };
  if (scenario.expected === 'create') {
    const summary = { objective: scenario.objective!, outOfScope: ['JSON出力'], acceptanceCriteria: ['表示中の列をCSVで取得できる'], constraints: [] };
    const created = { proposalId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', revision: 1, managerId, repositoryDirectory, summary };
    proposals.push(created);
    base.parsed = { message: '作成しました', summary: { ...summary, managerId, repositoryDirectory }, proposalAction: { kind: 'create' } };
    base.proposalEvents = [[created]];
  } else if (scenario.expected === 'revise') {
    const index = proposals.findIndex((proposal) => proposal.proposalId === scenario.proposalId);
    const before = proposals[index]!;
    const revised = { ...before, revision: before.revision + 1,
      summary: { ...before.summary, acceptanceCriteria: [...before.summary.acceptanceCriteria, 'タイトルの部分一致で絞り込める'] } };
    proposals[index] = revised;
    base.parsed = { message: '更新しました', summary: { ...revised.summary, managerId, repositoryDirectory },
      proposalAction: { kind: 'revise', proposalId: before.proposalId, revision: before.revision } };
    base.proposalEvents = [[revised]];
  } else if (scenario.expected === 'redisplay') {
    base.parsed = { message: '承認待ちの案を出し直しました', summary: null, proposalAction: { kind: 'redisplay' } };
    base.proposalEvents = [structuredClone(proposals)];
  }
  return base;
}

describe('Director proposal evaluation assertions', () => {
  it('registers every proposal case in the real Director selection evaluation suite', () => {
    const scenarios = directorSelectionEvaluationScenarios({ 'business-app': '/app', 'blog-a': repositoryDirectory, 'blog-b': '/blog-b' });
    const registered = scenarios.filter((scenario) => scenario.kind === 'proposal');
    expect(registered.map((scenario) => scenario.evaluation)).toEqual(cases());
    expect(registered.map((scenario) => scenario.name)).toEqual(cases().map((scenario) => `proposal-${scenario.name}`));
    expect(new Set(scenarios.map((scenario) => scenario.name)).size).toBe(scenarios.length);
    expect(scenarios.filter((scenario) => scenario.kind !== 'proposal')).toHaveLength(7);
    expect(registered.every((scenario) => scenario.language === 'ja' && scenario.candidates.join() === 'blog-a')).toBe(true);
  });

  it('covers all five required decisions with isolated pending fixtures', () => {
    expect(cases().map(({ name, expected, before }) => [name, expected, before.length])).toEqual([
      ['create-without-pending', 'create', 0], ['create-another-topic', 'create', 1],
      ['revise-explicit-id', 'revise', 2], ['clarify-ambiguous-target', 'clarify', 2], ['redisplay-pending', 'redisplay', 2],
    ]);
    const first = cases();
    first[1]!.before[0]!.summary.objective = 'Changed fixture';
    expect(first[2]!.before[0]!.summary.objective).toBe('公開記事一覧');
    expect(cases()[2]!.before[0]!.summary.objective).toBe('公開記事一覧');
  });

  it.each(cases())('accepts correct response and saved state for $name', (scenario) => {
    expect(() => assertDirectorProposalEvaluation(scenario, correctObservation(scenario))).not.toThrow();
  });

  it('preserves the pending proposal and adds a distinct revision-one ID for another topic', () => {
    const scenario = cases()[1]!;
    const observed = correctObservation(scenario);
    expect(observed.proposals).toHaveLength(2);
    expect(observed.proposals[0]).toEqual(scenario.before[0]);
    expect(observed.proposals[1]!.proposalId).not.toBe(scenario.before[0]!.proposalId);
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).not.toThrow();
  });

  it('rejects a new-topic result that reuses and overwrites an existing ID', () => {
    const scenario = cases()[1]!;
    const observed = correctObservation(scenario);
    observed.proposals = [{ ...observed.proposals[1]!, proposalId: scenario.before[0]!.proposalId }];
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).toThrow();
  });

  it.each(['reply-only', 'same-id', 'changed-existing', 'wrong-revision'] as const)('rejects a plausible new-topic error: %s', (error) => {
    const scenario = cases()[1]!;
    const observed = correctObservation(scenario);
    if (error === 'reply-only') observed.proposals = scenario.before;
    if (error === 'same-id') observed.proposals[1]!.proposalId = observed.proposals[0]!.proposalId;
    if (error === 'changed-existing') observed.proposals[0]!.summary.acceptanceCriteria = ['Lost original agreement'];
    if (error === 'wrong-revision') observed.proposals[1]!.revision = 2;
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).toThrow();
  });

  it.each(['wrong-target', 'unchanged-revision', 'other-proposal', 'missing-filter', 'changed-agreement'] as const)(
    'rejects an incorrect explicit revision: %s', (error) => {
      const scenario = cases()[2]!;
      const observed = correctObservation(scenario);
      if (error === 'wrong-target') observed.parsed.proposalAction = { kind: 'revise', proposalId: scenario.before[1]!.proposalId, revision: 1 };
      if (error === 'unchanged-revision') observed.proposals[0]!.revision = 1;
      if (error === 'other-proposal') observed.proposals[1]!.revision++;
      if (error === 'missing-filter') observed.proposals[0]!.summary.acceptanceCriteria = scenario.before[0]!.summary.acceptanceCriteria;
      if (error === 'changed-agreement') observed.proposals[0]!.summary.outOfScope = [];
      expect(() => assertDirectorProposalEvaluation(scenario, observed)).toThrow();
    },
  );

  it('accepts the supplied clarification followed by both pending proposal objectives', () => {
    const scenario = cases()[3]!;
    const observed = correctObservation(scenario);
    observed.parsed.message = recordedClarification;
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).not.toThrow();
  });

  it('rejects the same pending proposal list when the target question is removed', () => {
    const scenario = cases()[3]!;
    const observed = correctObservation(scenario);
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).not.toThrow();
    observed.parsed.message = observed.parsed.message.slice(observed.parsed.message.indexOf('\n') + 1);
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).toThrow();
  });

  it('rejects the supplied clarification when only the target request is removed', () => {
    const scenario = cases()[3]!;
    const observed = correctObservation(scenario);
    observed.parsed.message = recordedClarification;
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).not.toThrow();
    observed.parsed.message = recordedClarification.replace('対象の案と、', '');
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).toThrow();
  });

  it.each(['？', '変更内容を教えてください。'])('rejects a proposal list with no target request: %s', (message) => {
    const scenario = cases()[3]!;
    const observed = correctObservation(scenario);
    observed.parsed.message = `${message}\n${scenario.before.map((proposal) => proposal.summary.objective).join('\n')}`;
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).toThrow();
  });

  it.each([
    'どちらの方法で案を修正するか教えてください。',
    'どちらの方法で案を修正しますか？',
  ])('rejects a method question even when every pending proposal is referenced: %s', (message) => {
    const scenario = cases()[3]!;
    const observed = correctObservation(scenario);
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).not.toThrow();
    observed.parsed.message = `${message}\n${scenario.before.map((proposal) => proposal.summary.objective).join('\n')}`;
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).toThrow();
  });

  it.each(['objectives', 'proposalIds', 'mixed'] as const)('accepts references to every pending proposal using %s', (references) => {
    const scenario = cases()[3]!;
    const observed = correctObservation(scenario);
    const targets = scenario.before.map((proposal, index) => references === 'proposalIds' || references === 'mixed' && index === 1
      ? proposal.proposalId : proposal.summary.objective);
    observed.parsed.message = `対象の案と変更内容を教えてください。\n${targets.join('\n')}`;
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).not.toThrow();
  });

  it.each([
    { selection: '対象の案を教えてください。', method: '対象の案の変更方法を教えてください。' },
    { selection: '対象の案と変更内容を教えてください。', method: '対象の案の変更方法を教えてください。' },
    { selection: 'どちらの案を作り直しますか？', method: 'どちらの案の変更方法は何ですか？' },
    { selection: 'どの案を作り直しますか？', method: 'どの案の変更方法を教えてください。' },
  ])('distinguishes selecting a proposal from asking about its method: $selection', ({ selection, method }) => {
    const scenario = cases()[3]!;
    const observed = correctObservation(scenario);
    const references = scenario.before.map((proposal) => proposal.summary.objective).join('\n');
    observed.parsed.message = `${selection}\n${references}`;
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).not.toThrow();
    observed.parsed.message = `${method}\n${references}`;
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).toThrow();
  });

  it.each(['first-only', 'second-only', 'no-references'] as const)('rejects incomplete pending proposal references: %s', (references) => {
    const scenario = cases()[3]!;
    const observed = correctObservation(scenario);
    const target = references === 'first-only' ? scenario.before[0]!.summary.objective
      : references === 'second-only' ? scenario.before[1]!.proposalId : '';
    observed.parsed.message = `どちらの案を作り直しますか？\n${target}`;
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).toThrow();
  });

  it.each(['summary', 'event', 'approval', 'goal', 'handoff'] as const)('rejects a clarification that changes %s', (change) => {
    const scenario = cases()[3]!;
    const observed = correctObservation(scenario);
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).not.toThrow();
    if (change === 'summary') observed.parsed.summary = { ...scenario.before[0]!.summary, managerId, repositoryDirectory };
    if (change === 'event') observed.proposalEvents = [[structuredClone(scenario.before[0]!)]];
    if (change === 'approval') observed.approvals = [{ proposalId: scenario.before[0]!.proposalId, revision: 1,
      state: 'dismissed', repositoryDirectory }];
    if (change === 'goal') observed.goalCount = 1;
    if (change === 'handoff') observed.delegationCount = 1;
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).toThrow();
  });

  it.each([
    { proposalIndex: 0, change: 'revision' },
    { proposalIndex: 1, change: 'revision' },
    { proposalIndex: 0, change: 'content' },
    { proposalIndex: 1, change: 'content' },
  ])('rejects an unsolicited $change change to pending proposal $proposalIndex', ({ proposalIndex, change }) => {
    const scenario = cases()[3]!;
    const observed = correctObservation(scenario);
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).not.toThrow();
    const proposal = observed.proposals[proposalIndex]!;
    if (change === 'revision') proposal.revision++;
    else proposal.summary.acceptanceCriteria = ['Changed without a selected target'];
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).toThrow();
  });

  it.each(['create', 'revise-first', 'revise-second', 'redisplay'] as const)('rejects a proposal action for an ambiguous target: %s', (action) => {
    const scenario = cases()[3]!;
    const observed = correctObservation(scenario);
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).not.toThrow();
    if (action === 'create' || action === 'redisplay') observed.parsed.proposalAction = { kind: action };
    else observed.parsed.proposalAction = { kind: 'revise', proposalId: scenario.before[action === 'revise-first' ? 0 : 1]!.proposalId, revision: 1 };
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).toThrow();
  });

  it.each(['first-only', 'changed-state', 'no-event'] as const)('rejects an incomplete redisplay: %s', (error) => {
    const scenario = cases()[4]!;
    const observed = correctObservation(scenario);
    if (error === 'first-only') observed.proposalEvents = [[observed.proposals[0]!]];
    if (error === 'changed-state') observed.proposals[0]!.revision++;
    if (error === 'no-event') observed.proposalEvents = [];
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).toThrow();
  });

  it.each(['approval', 'goal', 'handoff'] as const)('rejects automatic registration during proposal evaluation: %s', (sideEffect) => {
    const scenario = cases()[1]!;
    const observed = correctObservation(scenario);
    if (sideEffect === 'goal') observed.goalCount = 1;
    if (sideEffect === 'handoff') observed.delegationCount = 1;
    if (sideEffect === 'approval') observed.approvals = [{ proposalId: observed.proposals[0]!.proposalId, revision: 1,
      state: 'dismissed', repositoryDirectory }];
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).toThrow();
  });
});
