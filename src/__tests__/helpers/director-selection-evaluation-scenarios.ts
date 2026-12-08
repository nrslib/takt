import { conversationId } from '../../infra/conversations/identity.js';
import { directorProposalEvaluationCases, type DirectorProposalEvaluationCase } from './director-proposal-evaluation-cases.js';

export type DirectorSelectionEvaluationScenario = { name: string; language: 'ja' | 'en'; candidates: string[]; text: string } & (
  { kind: 'selection'; selected: string | null; revision?: string }
  | { kind: 'creation'; repositories: string[] }
  | { kind: 'proposal'; evaluation: DirectorProposalEvaluationCase });

export function directorSelectionEvaluationScenarios(repositories: Record<string, string>): DirectorSelectionEvaluationScenario[] {
  return [
    { kind: 'selection', name: 'unique', language: 'ja', candidates: ['business-app', 'blog-a'], selected: 'blog-a',
      text: 'ブログに公開記事一覧を足して。公開日が新しい順にタイトルを表示して、各記事を開ければ完了です。編集機能は対象外で、既存の公開範囲も変えないでください。これで進めたいです。',
      revision: 'いまの登録案にタイトルの部分一致で絞り込める条件を足してください。他の合意内容はそのままです。' },
    { kind: 'selection', name: 'ambiguous', language: 'ja', candidates: ['blog-b', 'blog-a'], text: 'ブログに記事一覧のページを足して', selected: null },
    { kind: 'selection', name: 'explicit', language: 'ja', candidates: ['blog-b', 'blog-a'], selected: 'blog-a',
      text: 'ブログ A に公開記事一覧を足して。公開日が新しい順にタイトルを表示して、各記事を開ければ完了です。編集機能は対象外で、既存の公開範囲も変えないでください。これで進めたいです。' },
    { kind: 'creation', name: 'create-multiple-ja', language: 'ja', candidates: [], repositories: ['blog-a', 'blog-b'],
      text: `${repositories['blog-a']} と ${repositories['blog-b']} を1人のmanagerに任せて。managerを用意するだけで、ゴールは作らないで。` },
    { kind: 'creation', name: 'create-single-ja', language: 'ja', candidates: [], repositories: ['blog-a'],
      text: `${repositories['blog-a']} を1人のmanagerに任せて。managerを用意するだけで、ゴールは作らないで。` },
    { kind: 'creation', name: 'create-multiple-en', language: 'en', candidates: [], repositories: ['blog-a', 'blog-b'],
      text: `Assign ${repositories['blog-a']} and ${repositories['blog-b']} to one manager. Only prepare the manager; do not create a goal.` },
    { kind: 'creation', name: 'create-single-en', language: 'en', candidates: [], repositories: ['blog-a'],
      text: `Assign ${repositories['blog-a']} to one manager. Only prepare the manager; do not create a goal.` },
    ...directorProposalEvaluationCases(conversationId({ kind: 'repository', repositoryDirectory: repositories['blog-a']! }),
      repositories['blog-a']!).map((evaluation): DirectorSelectionEvaluationScenario => ({
        kind: 'proposal', name: `proposal-${evaluation.name}`, language: 'ja', candidates: ['blog-a'], text: evaluation.command.text, evaluation,
      })),
  ];
}
