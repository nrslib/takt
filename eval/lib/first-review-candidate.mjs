import { readFileSync } from 'node:fs';

function facet(name) {
  return readFileSync(new URL('../../builtins/ja/facets/' + name + '.md', import.meta.url), 'utf8');
}

function uniqueBlock(text, pattern) {
  const matches = text.match(pattern);
  if (matches?.length !== 1) throw new Error('比較するレビュー指示を一意に特定できません');
  return matches[0];
}

// 実行時に展開した対象ファイル一覧や、他のレビュー指示はそのまま残す。
export function firstReviewCandidate(recorded) {
  const entry = /^## 契約入口チェック\n[\s\S]*?(?=^\| 入口・経路 \|)/gm;
  const scope = /^- スコープ欄が[^\n]*(?:\n- [^\n]*)*/gm;
  const contract = facet('output-contracts/coding-review');
  const reviewScope = facet('partials/instructions/review-target-scope');
  return recorded
    .replace(uniqueBlock(recorded, entry), () => uniqueBlock(contract, entry))
    .replace(uniqueBlock(recorded, scope), () => uniqueBlock(reviewScope, scope));
}
