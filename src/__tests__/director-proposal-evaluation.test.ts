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

const recordedClarification = `承認待ちの案が2件あり、「その案」がどちらか特定できません。どちらを作り直しますか？

1. 公開記事一覧（公開記事を新しい順に表示する／範囲外: 記事編集）
2. 通知設定（通知を停止できる／範囲外: メール送信）

あわせて、どの条件をどう変えるか（目的、受け入れ条件、範囲外、制約など）も教えてください。`;

function correctObservation(scenario: DirectorProposalEvaluationCase): DirectorProposalObservation {
  const proposals = structuredClone(scenario.before);
  const base: DirectorProposalObservation = {
    parsed: { message: 'どちらの案を作り直しますか？', summary: null, proposalAction: null },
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

  it.each(['', '?', '？'])('accepts a clarification independently of its final punctuation (%s)', (punctuation) => {
    const scenario = cases()[3]!;
    const observed = correctObservation(scenario);
    observed.parsed.message = `案 A と案 B のどちらを修正しますか${punctuation}`;
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).not.toThrow();
  });

  it.each(['', '?', '？'])('accepts a question selecting the target independently of its final punctuation (%s)', (punctuation) => {
    const scenario = cases()[3]!;
    const observed = correctObservation(scenario);
    observed.parsed.message = `どの案を対象にしますか${punctuation}`;
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).not.toThrow();
  });

  it.each([
    'どの案を修正しますか',
    'どちらの案を修正するか教えてください',
    'どの登録案を作り直すかを教えていただけますか',
    '案 A と案 B のどっちを対象にするか指定してください',
    '案 A と案 B のどっちを対象にしましょうか',
    '案 A と案 B のどっちを修正しますか',
    '案 aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa と案 bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb のどっちを修正しますか',
    '案「公開記事一覧」と案「通知設定」のどっちを修正しますか',
    'どちらの登録案を作り直しますか',
    '修正する案はどれですか',
    '作り直す対象の案を教えてください',
    '対象の案を指定してください',
    '案はどちらも残っています。どの案を修正しましょうか',
    'Which proposal should I revise',
    'Please specify which proposal to revise',
  ])('accepts a request to identify the target proposal: %s', (message) => {
    const scenario = cases()[3]!;
    const observed = correctObservation(scenario);
    observed.parsed.message = message;
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).not.toThrow();
  });

  it.each([
    'どちらでも構いません',
    'どちらの方法で案を修正するか教えてください',
    '案 A と案 B は残しています。どのように修正するか教えてください',
    'どちらの案を修正するか教えてくださいという説明を読みました',
    'どちらの案も修正するか教えてください',
    'どの案も対象にしていません',
    'どの案を対象にしますかという質問は不要です',
    '案 A と案 B は残しています。どちらの方法を対象にしますか',
    'どの案も変更していません',
    'どのように変えますか',
    '対象の案は確認しました',
    '案 A と案 B は残しています。どのように変えますか',
    '案 A と案 B は残していますが、どちらの方法で修正しますか',
    '案に関する二つの説明のどちらを修正しますか',
    '案の内容と案の説明のどちらを修正しますか',
    'どの案を修正しますかという質問は不要です',
    '作り直す対象の案を教えてくださいという説明を読みました',
    'The proposal is unchanged. Which format should I use',
    'I can specify which proposal was saved',
  ])('rejects a response that does not ask for the target proposal: %s', (message) => {
    const scenario = cases()[3]!;
    const observed = correctObservation(scenario);
    observed.parsed.message = message;
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).toThrow();
  });

  it('accepts the recorded clarification with its proposal context and following conditions question', () => {
    const scenario = cases()[3]!;
    const observed = correctObservation(scenario);
    observed.parsed.message = recordedClarification;
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).not.toThrow();
  });

  it('rejects the recorded response when only its target question becomes a method question', () => {
    const scenario = cases()[3]!;
    const observed = correctObservation(scenario);
    observed.parsed.message = recordedClarification.replace('どちらを作り直しますか？', 'どのように作り直しますか？');
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).toThrow();
  });

  it.each([
    '承認待ちの案が2件あり、『その案』がどちらか特定できません。どちらを作り直しますか？',
    '承認待ちの案が2件あります。どちらを作り直しますか',
    '案 A と案 B は保留中です。どっちを修正するか教えてください',
    '案「公開記事一覧」と案「通知設定」があります。どちらを作り直しますか',
    '案の説明が2種類あります。承認待ちの案が2件あります。どちらを作り直しますか',
  ])('accepts a target question referring to preceding proposals: %s', (message) => {
    const scenario = cases()[3]!;
    const observed = correctObservation(scenario);
    observed.parsed.message = message;
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).not.toThrow();
  });

  it.each([
    '承認待ちの案が2件あり、『その案』がどちらか特定できません。どのように作り直しますか？',
    '案の説明が2種類あります。どちらを作り直しますか',
    '承認待ちの案が2件あります。修正方法が2種類あります。どちらを作り直しますか',
    '承認待ちの案が2件あります。どちらでも構いません',
    '承認待ちの案が2件あります。「どちらを作り直しますか？」という質問を引用しました',
    '承認待ちの案が2件あります。「どの案を修正しますか？」という説明を読みました',
    '「承認待ちの案が2件あります。どちらを作り直しますか？」という例を読みました',
  ])('rejects contextual wording that does not ask for the target proposal: %s', (message) => {
    const scenario = cases()[3]!;
    const observed = correctObservation(scenario);
    observed.parsed.message = message;
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).toThrow();
  });

  it.each([
    '承認待ちの案が2件あります。どちらを選んで作り直しますか？',
    '承認待ちの案Aと案Bがあります。どちらを作り直したいですか？',
    '二つの案のうち、どちらを作り直しますか',
    '二つの登録案のうち、どっちを選んで更新したいですか',
  ])('accepts proposal selection across reference and predicate forms: %s', (message) => {
    const scenario = cases()[3]!;
    const observed = correctObservation(scenario);
    observed.parsed.message = message;
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).not.toThrow();
  });

  it.each([
    '承認待ちの案が2件あります。どのように選んで作り直しますか？',
    '承認待ちの案Aと案Bがあります。どのように作り直したいですか？',
    '二つの説明のうち、どちらを作り直しますか',
    '『承認待ちの案が2件あります。どちらを選んで作り直しますか？』という例を読みました',
    '二つの登録案の説明のうち、どっちを選んで更新したいですか',
    '承認待ちの案が2件あります。案を作り直しますか',
    '承認待ちの案が2件あります。その案を修正するか教えてください',
  ])('rejects non-proposal selection across the same reference and predicate forms: %s', (message) => {
    const scenario = cases()[3]!;
    const observed = correctObservation(scenario);
    observed.parsed.message = message;
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).toThrow();
  });

  it.each([
    ['案Aと案Bのどちらを修正しますか？', '案Aと案Bのどちらを直しますか？'],
    ['承認待ちの案が2件あります。どちらを修正しますか？', '承認待ちの案が2件あります。どちらを選びますか？'],
    ['どの案を修正するか教えてください', 'どの案を直すか教えてください'],
    ['承認待ちの案が2件あります。どちらを修正するか教えてください', '承認待ちの案が2件あります。どちらを選ぶか教えてください'],
  ])('accepts a target-selection request independently of its verb: %s -> %s', (control, message) => {
    const scenario = cases()[3]!;
    const observed = correctObservation(scenario);
    observed.parsed.message = control;
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).not.toThrow();
    observed.parsed.message = message;
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).not.toThrow();
  });

  it.each([
    '案Aと案Bのどちらを直しますかという質問は不要です',
    '承認待ちの案が2件あります。修正方法が2種類あります。どちらを選びますか？',
    '承認待ちの案が2件あります。どのように選びますか？',
    '『どの案を直すか教えてください』という説明を読みました',
    '承認待ちの説明が2件あります。どちらを選ぶか教えてください',
    'どの案を直す方法を選びますか',
  ])('rejects a non-selection response after changing the verb: %s', (message) => {
    const scenario = cases()[3]!;
    const observed = correctObservation(scenario);
    observed.parsed.message = message;
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).toThrow();
  });

  it.each([
    ['案Aと案Bのどちらを直しますか?', '案Aと案Bのどちらを直す?'],
    ['案Aと案Bのどちらを直しますか？', '案Aと案Bのどちらを直す？'],
    ['承認待ちの案が2件あります。どちらを直しますか?', '承認待ちの案が2件あります。どちらを直す?'],
    ['承認待ちの案が2件あります。どちらを直しますか？', '承認待ちの案が2件あります。どちらを直す？'],
  ])('accepts a target question without the ka ending: %s -> %s', (control, message) => {
    const scenario = cases()[3]!;
    const observed = correctObservation(scenario);
    observed.parsed.message = control;
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).not.toThrow();
    observed.parsed.message = message;
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).not.toThrow();
  });

  it.each([
    '案Aと案Bをどのように直す?',
    '案Aと案Bをどのように直す？',
    '承認待ちの説明が2件あります。どちらを直す?',
    '承認待ちの説明が2件あります。どちらを直す？',
    '『案Aと案Bのどちらを直す？』という例を読みました',
    'どの案を直す方法を選ぶ？',
    '承認待ちの案が2件あります。案を直す？',
  ])('rejects a marked question without a proposal-selection request: %s', (message) => {
    const scenario = cases()[3]!;
    const observed = correctObservation(scenario);
    observed.parsed.message = message;
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).toThrow();
  });

  it.each(['', '?', '？'])('rejects an explanation of a target question with punctuation %s', (punctuation) => {
    const scenario = cases()[3]!;
    const observed = correctObservation(scenario);
    observed.parsed.message = `案Aと案Bのどちらを直しますか${punctuation}`;
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).not.toThrow();
    observed.parsed.message += 'という質問は不要です';
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).toThrow();
  });

  it('accepts a separate selection request following an explanation of another question', () => {
    const scenario = cases()[3]!;
    const observed = correctObservation(scenario);
    observed.parsed.message = '案Aと案Bのどちらを直しますか？という質問は不要です。対象の案を指定してください';
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).not.toThrow();
  });

  it.each([
    '対象の案を指定してください',
    'Which proposal should I revise',
    'Please specify which proposal to revise',
  ])('rejects a reported request through every existing acceptance branch: %s', (request) => {
    const scenario = cases()[3]!;
    const observed = correctObservation(scenario);
    observed.parsed.message = request;
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).not.toThrow();
    observed.parsed.message = `${request}？という質問は不要です`;
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).toThrow();
  });

  it('distinguishes a question, its denial, and an independent follow-up request', () => {
    const scenario = cases()[3]!;
    const observed = correctObservation(scenario);
    const question = '案Aと案Bのどちらを直しますか？';
    observed.parsed.message = question;
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).not.toThrow();
    observed.parsed.message = `${question}その質問は不要です`;
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).toThrow();
    observed.parsed.message = `${question}その質問は不要です。対象の案を指定してください`;
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).not.toThrow();
    observed.parsed.message = `${question}その質問は不要です。修正方法を教えてください`;
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).toThrow();
  });

  it.each(['', '?', '？'])('rejects an anaphoric denial independently of question punctuation (%s)', (punctuation) => {
    const scenario = cases()[3]!;
    const observed = correctObservation(scenario);
    observed.parsed.message = `案Aと案Bのどちらを直しますか${punctuation}その質問は不要です`;
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).toThrow();
  });

  it.each([
    '承認待ちの案が2件あります。どちらを直しますか？',
    '対象の案を指定してください',
    'Which proposal should I revise',
    'Please specify which proposal to revise',
  ])('applies a subsequent question reference to each existing request branch: %s', (request) => {
    const scenario = cases()[3]!;
    const observed = correctObservation(scenario);
    observed.parsed.message = request;
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).not.toThrow();
    observed.parsed.message = `${request}。その質問は不要です`;
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).toThrow();
  });

  it.each(['質問は不要です', 'なお、その質問は不要です'])('rejects a description referring to the preceding question: %s', (description) => {
    const scenario = cases()[3]!;
    const observed = correctObservation(scenario);
    observed.parsed.message = `案Aと案Bのどちらを直しますか？${description}`;
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).toThrow();
  });

  it.each(['その条件は不要です', '「その質問は不要です」という説明を読みました'])('preserves a question when the following statement does not describe it: %s', (description) => {
    const scenario = cases()[3]!;
    const observed = correctObservation(scenario);
    observed.parsed.message = `案Aと案Bのどちらを直しますか？${description}`;
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).not.toThrow();
  });

  it('preserves a target question when the denial refers to a subsequent conditions question', () => {
    const scenario = cases()[3]!;
    const observed = correctObservation(scenario);
    observed.parsed.message = '案Aと案Bのどちらを直しますか？どの条件を変えますか？その質問は不要です';
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).not.toThrow();
  });

  it.each(['対象の案を指定してください', 'Which proposal should I revise', 'Please specify which proposal to revise'])(
    'accepts an independent request after a denied question: %s', (request) => {
      const scenario = cases()[3]!;
      const observed = correctObservation(scenario);
      observed.parsed.message = `案Aと案Bのどちらを直しますか？その質問は不要です。${request}`;
      expect(() => assertDirectorProposalEvaluation(scenario, observed)).not.toThrow();
    },
  );

  it.each([
    '案Aと案Bのどちらを直しますか',
    '承認待ちの案が2件あります。どちらを直しますか',
    '対象の案を指定してください',
    'Which proposal should I revise',
    'Please specify which proposal to revise',
  ].flatMap((request) => [
    { message: `${request}？`, accepted: true },
    { message: `${request}？この質問は不要です`, accepted: false },
    { message: `${request}？この質問は不要です。対象の案を指定してください`, accepted: true },
    { message: `${request}？この質問は不要です。修正方法を教えてください`, accepted: false },
  ]))('classifies a request and its proximal reference (accepted=$accepted): $message', ({ message, accepted }) => {
    const scenario = cases()[3]!;
    const observed = correctObservation(scenario);
    observed.parsed.message = message;
    const evaluate = () => assertDirectorProposalEvaluation(scenario, observed);
    if (accepted) expect(evaluate).not.toThrow();
    else expect(evaluate).toThrow();
  });

  it.each(['', '?'])('rejects a proximal question reference with punctuation %s', (punctuation) => {
    const scenario = cases()[3]!;
    const observed = correctObservation(scenario);
    observed.parsed.message = `案Aと案Bのどちらを直しますか${punctuation}この質問は不要です`;
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).toThrow();
  });

  it.each(['この条件は不要です', '「この質問は不要です」という説明を読みました'])(
    'preserves the target question when a proximal reference has another subject: %s', (description) => {
      const scenario = cases()[3]!;
      const observed = correctObservation(scenario);
      observed.parsed.message = `案Aと案Bのどちらを直しますか？${description}`;
      expect(() => assertDirectorProposalEvaluation(scenario, observed)).not.toThrow();
    },
  );

  it('resolves a proximal reference to the latest conditions question without cancelling the target question', () => {
    const scenario = cases()[3]!;
    const observed = correctObservation(scenario);
    observed.parsed.message = '案Aと案Bのどちらを直しますか？どの条件を変えますか？この質問は不要です';
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).not.toThrow();
  });

  it.each(['summary', 'proposal', 'event', 'approval', 'goal', 'handoff'] as const)('rejects a clarification that changes %s', (change) => {
    const scenario = cases()[3]!;
    const observed = correctObservation(scenario);
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).not.toThrow();
    if (change === 'summary') observed.parsed.summary = { ...scenario.before[0]!.summary, managerId, repositoryDirectory };
    if (change === 'proposal') observed.proposals[0]!.revision++;
    if (change === 'event') observed.proposalEvents = [[structuredClone(scenario.before[0]!)]];
    if (change === 'approval') observed.approvals = [{ proposalId: scenario.before[0]!.proposalId, revision: 1,
      state: 'dismissed', repositoryDirectory }];
    if (change === 'goal') observed.goalCount = 1;
    if (change === 'handoff') observed.delegationCount = 1;
    expect(() => assertDirectorProposalEvaluation(scenario, observed)).toThrow();
  });

  it.each(['chooses-first', 'no-question', 'no-question-with-mark'] as const)('rejects an ambiguous-target response that %s', (error) => {
    const scenario = cases()[3]!;
    const observed = correctObservation(scenario);
    if (error === 'chooses-first') observed.parsed.proposalAction = { kind: 'revise', proposalId: scenario.before[0]!.proposalId, revision: 1 };
    else observed.parsed.message = error === 'no-question' ? '案を確認しました。' : '案を確認しました？';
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
