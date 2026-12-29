import { readFileSync } from 'node:fs';

export default function syncReview({ vars }) {
  const policy = new URL('../builtins/ja/facets/policies/merge-sync-review.md', import.meta.url);
  return [
    readFileSync(policy, 'utf8'),
    'あなたは同期レビューの裁定担当。提示資料だけを使い、各指摘の採否と根拠、修正計画に渡す対象を簡潔に報告してください。ツール使用は禁止です。',
    vars.evidence,
  ].join('\n\n');
}
