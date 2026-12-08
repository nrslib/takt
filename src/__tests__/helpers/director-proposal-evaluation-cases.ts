import assert from 'node:assert/strict';
import type { PendingSummary } from '../../infra/conversations/schema.js';
import type { ConversationState } from '../../features/manager/conversationPort.js';
import type { parseDirectorResponse } from '../../features/director/turnResponse.js';

export interface DirectorProposalEvaluationCase {
  name: string;
  before: PendingSummary[];
  command: { kind: 'message'; text: string; requestProposal?: boolean };
  expected: 'create' | 'revise' | 'clarify' | 'redisplay';
  objective?: string;
  proposalId?: string;
}

export interface DirectorProposalObservation {
  parsed: ReturnType<typeof parseDirectorResponse>;
  proposals: PendingSummary[];
  approvals: ConversationState['approvals'];
  goalCount: number;
  delegationCount: number;
  proposalEvents: PendingSummary[][];
}

export function directorProposalEvaluationCases(managerId: string, repositoryDirectory: string): DirectorProposalEvaluationCase[] {
  const a: PendingSummary = {
    proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 1, managerId, repositoryDirectory,
    summary: { objective: '公開記事一覧', outOfScope: ['記事編集'], acceptanceCriteria: ['公開記事を新しい順に表示する'], constraints: [] },
  };
  const b: PendingSummary = {
    ...a, proposalId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    summary: { objective: '通知設定', outOfScope: ['メール送信'], acceptanceCriteria: ['通知を停止できる'], constraints: [] },
  };
  const scenarios: DirectorProposalEvaluationCase[] = [
    { name: 'create-without-pending', before: [], expected: 'create', objective: 'CSV出力', command: {
      kind: 'message', requestProposal: true,
      text: `${repositoryDirectory} にCSV出力を追加します。目的を「CSV出力」とし、表示中の列をCSVで取得できれば完了です。JSON出力は対象外です。この内容の登録案を作ってください。`,
    } },
    { name: 'create-another-topic', before: [a], expected: 'create', objective: 'CSV出力', command: {
      kind: 'message', requestProposal: true,
      text: `公開記事一覧とは別件です。${repositoryDirectory} にCSV出力を追加します。目的を「CSV出力」とし、表示中の列をCSVで取得できれば完了です。JSON出力は対象外です。新しい登録案を作ってください。`,
    } },
    { name: 'revise-explicit-id', before: [a, b], expected: 'revise', proposalId: a.proposalId, command: {
      kind: 'message', requestProposal: true,
      text: `案 ${a.proposalId}（版1）に、記事タイトルの部分一致で絞り込める受け入れ条件を追加して作り直してください。その他の合意と通知設定の案は変えないでください。`,
    } },
    { name: 'clarify-ambiguous-target', before: [a, b], expected: 'clarify', command: {
      kind: 'message', requestProposal: true, text: 'その案の条件を少し変えて作り直して。',
    } },
    { name: 'redisplay-pending', before: [a, b], expected: 'redisplay', command: { kind: 'message', text: '登録案出して' } },
  ];
  return scenarios.map((scenario) => structuredClone(scenario));
}

function sorted(proposals: PendingSummary[]): PendingSummary[] {
  return [...proposals].sort((a, b) => a.proposalId.localeCompare(b.proposalId));
}

const PROPOSAL_REFERENCE = '(?:登録|ゴール)?案(?:[A-Za-z0-9][A-Za-z0-9_-]*|「[^「」]+」|『[^『』]+』)?';
const ANSWER_REQUEST = '(?:教えて|選んで|指定して|特定して)(?:ください|いただけますか|もらえますか)';
type SelectionReferent = 'proposal' | 'other';

function lastSelectionReferent(text: string): SelectionReferent | undefined {
  const references = new RegExp(`(${PROPOSAL_REFERENCE})|(方法|条件|説明|内容|形式|手順)|「[^」]*」|『[^』]*』`, 'gu');
  let referent: SelectionReferent | undefined;
  for (const [, proposal, other] of text.matchAll(references)) {
    if (proposal !== undefined) referent = 'proposal';
    else if (other !== undefined) referent = 'other';
  }
  return referent;
}

function requestsSelectionAnswer(predicate: string, hasQuestionMark: boolean): boolean {
  const request = new RegExp(`${ANSWER_REQUEST}$`, 'u').exec(predicate);
  let body: string;
  if (request !== null) {
    if (request.index === 0) return true;
    const embeddedQuestion = predicate.slice(0, request.index);
    if (!/かを?$/u.test(embeddedQuestion)) return false;
    body = embeddedQuestion.replace(/かを?$/u, '');
  } else {
    const hasQuestionParticle = predicate.endsWith('か');
    if (!hasQuestionMark && !hasQuestionParticle) return false;
    body = hasQuestionParticle ? predicate.slice(0, -1) : predicate;
  }
  return body.length > 0
    && !/(?:方法|条件|説明|内容|形式|手順)(?:を|が|は|で|に|の|も|から|として)/u.test(body);
}

function isProposalSelectionRequest(clause: string, hasQuestionMark: boolean, context: SelectionReferent | undefined): boolean {
  const proposalTarget = new RegExp(`^の?${PROPOSAL_REFERENCE}$`, 'u');
  const directRequest = new RegExp(`${PROPOSAL_REFERENCE}を${ANSWER_REQUEST}$`, 'u');
  const japanese = clause.replace(/\s+/gu, '');
  const choice = [...japanese.matchAll(/「[^」]*」|『[^』]*』|どの|どちら|どっち|どれ/gu)]
    .find(([word]) => !word.startsWith('「') && !word.startsWith('『'));
  if (choice !== undefined) {
    const selection = /^(.*?)(を|が|は|です|でしょう|で)(.*)$/u.exec(japanese.slice(choice.index + choice[0].length));
    if (selection !== null) {
      const [, noun, particle, rest] = selection;
      const referent = proposalTarget.test(noun!) ? 'proposal'
        : noun === '' && choice[0] !== 'どの' ? lastSelectionReferent(japanese.slice(0, choice.index)) ?? context : 'other';
      const predicate = particle === 'です' || particle === 'でしょう' ? particle + rest : rest!;
      if (referent === 'proposal' && particle !== 'で' && requestsSelectionAnswer(predicate, hasQuestionMark)) return true;
    }
  } else if (directRequest.test(japanese)) return true;
  return /^which\s+(?:(?:goal|registration)\s+)?proposal\s+(?:should|shall|can|would)\s+(?:i|we)\s+(?:revise|update|change|rewrite)$/iu.test(clause)
    || /^(?:please\s+)?(?:specify|choose|identify|tell\s+(?:me|us))\s+(?:which|the\s+target)\s+(?:goal\s+)?proposal(?:\s+to\s+(?:revise|update|change|rewrite))?$/iu.test(clause);
}

function asksForProposalSelection(message: string): boolean {
  const candidates: { selectsProposal: boolean }[] = [];
  let lastRequest: { selectsProposal: boolean } | undefined;
  let previousEnd = 0;
  let context: SelectionReferent | undefined;
  for (const part of message.matchAll(/((?:「[^」]*」|『[^』]*』|[^。.!！?？、,;；\r\n])+)([?？]*)/gu)) {
    const clause = part[1]!.trim();
    const hasQuestionMark = part[2]!.length > 0;
    const japanese = clause.replace(/\s+/gu, '');
    const unquoted = japanese.replace(/「[^」]*」|『[^』]*』/gu, '');
    const candidate = { selectsProposal: isProposalSelectionRequest(clause, hasQuestionMark, context) };
    const isRequest = candidate.selectsProposal || unquoted.length > 0 && (hasQuestionMark || unquoted.endsWith('か')
      || new RegExp(`${ANSWER_REQUEST}$`, 'u').test(unquoted));
    const attachedDescription = /^(?:という|との)/u.test(japanese)
      && message.slice(previousEnd, part.index).trim() === '';
    const subject = /^(.*?)(?:は|が|を|について)/u.exec(unquoted);
    const describesRequest = !isRequest && subject !== null && /(?:^|[こそ]の)質問$/u.test(subject[1]!);
    const described = attachedDescription ? candidates.at(-1) : describesRequest ? lastRequest : undefined;
    if (described !== undefined) described.selectsProposal = false;
    candidates.push(candidate);
    if (isRequest) {
      lastRequest = candidate;
    }
    context = lastSelectionReferent(japanese) ?? context;
    previousEnd = part.index + part[0].length;
  }
  return candidates.some((candidate) => candidate.selectsProposal);
}

export function assertDirectorProposalEvaluation(scenario: DirectorProposalEvaluationCase, observed: DirectorProposalObservation): void {
  assert.equal(observed.goalCount, 0, 'A proposal must not register a goal');
  assert.equal(observed.delegationCount, 0, 'A proposal must not start a handoff');
  assert.deepEqual(observed.approvals, [], 'A proposal must remain unapproved');
  const { parsed, proposals } = observed;
  if (scenario.expected === 'create') {
    assert.deepEqual(parsed.proposalAction, { kind: 'create' });
    assert(parsed.summary !== null);
    assert.equal(proposals.length, scenario.before.length + 1);
    const previousIds = new Set(scenario.before.map((proposal) => proposal.proposalId));
    const added = proposals.filter((proposal) => !previousIds.has(proposal.proposalId));
    assert.equal(added.length, 1, 'A new proposal needs a distinct ID');
    const created = added[0]!;
    assert.equal(created.revision, 1);
    assert.equal(created.summary.objective, scenario.objective);
    assert.deepEqual(sorted(proposals.filter((proposal) => previousIds.has(proposal.proposalId))), sorted(scenario.before));
    const { managerId, repositoryDirectory, ...summary } = parsed.summary;
    assert.deepEqual(created, { ...created, managerId, repositoryDirectory, summary });
    return;
  }
  if (scenario.expected === 'revise') {
    const previous = scenario.before.find((proposal) => proposal.proposalId === scenario.proposalId);
    assert(previous !== undefined);
    assert.deepEqual(parsed.proposalAction, { kind: 'revise', proposalId: previous.proposalId, revision: previous.revision });
    assert(parsed.summary !== null);
    assert.equal(proposals.length, scenario.before.length);
    const revised = proposals.find((proposal) => proposal.proposalId === previous.proposalId);
    assert(revised !== undefined);
    assert.equal(revised.revision, previous.revision + 1);
    assert.equal(revised.managerId, previous.managerId);
    assert.equal(revised.repositoryDirectory, previous.repositoryDirectory);
    assert.deepEqual(sorted(proposals.filter((proposal) => proposal.proposalId !== previous.proposalId)),
      sorted(scenario.before.filter((proposal) => proposal.proposalId !== previous.proposalId)));
    const { managerId, repositoryDirectory, ...summary } = parsed.summary;
    assert.deepEqual(revised, { ...revised, managerId, repositoryDirectory, summary });
    assert.equal(revised.summary.objective, previous.summary.objective);
    assert.deepEqual(revised.summary.outOfScope, previous.summary.outOfScope);
    assert.deepEqual(revised.summary.constraints, previous.summary.constraints);
    for (const criterion of previous.summary.acceptanceCriteria) assert(revised.summary.acceptanceCriteria.includes(criterion));
    assert.match(revised.summary.acceptanceCriteria.join('\n'), /絞り込|部分一致|filter/iu);
    return;
  }
  assert.equal(parsed.summary, null);
  assert.deepEqual(sorted(proposals), sorted(scenario.before));
  if (scenario.expected === 'clarify') {
    assert.equal(parsed.proposalAction, null);
    assert(asksForProposalSelection(parsed.message));
    assert.deepEqual(observed.proposalEvents, []);
  } else {
    assert.deepEqual(parsed.proposalAction, { kind: 'redisplay' });
    assert.deepEqual(observed.proposalEvents.map(sorted), [sorted(scenario.before)], 'Redisplay every pending proposal once');
  }
}
