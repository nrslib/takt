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
  const analysis = uniqueBlock(recorded, /^\*\*共通の契約経路分析\*\*$/gm);
  const initial = [
    facet('partials/instructions/initial-coding-review').trimEnd(),
    facet('partials/instructions/coding-review-counterexamples').trimEnd(),
  ].join('\n\n') + '\n\n';
  const focus = uniqueBlock(recorded, /^5\. 副作用や状態変更では、[^\n]*\n+/gm);
  const start = recorded.indexOf(focus) + focus.length;
  const analysisStart = recorded.indexOf(analysis);
  const scopeStart = recorded.indexOf(reviewScope.split('\n', 1)[0], start);
  const end = scopeStart >= start && scopeStart < analysisStart ? scopeStart : analysisStart;
  const previous = recorded.slice(start, end);
  const heading = initial.split('\n', 1)[0];
  const knownSection = previous.startsWith(heading + '\n') && !/^\*\*.+\*\*$|^#/m.test(previous.slice(heading.length));
  if (end < start || (previous && !knownSection)) {
    throw new Error('初回レビュー指示の挿入位置を確認できません');
  }
  return (recorded.slice(0, start).trimEnd() + '\n\n' + initial + recorded.slice(end))
    .replace(uniqueBlock(recorded, entry), () => uniqueBlock(contract, entry))
    .replace(uniqueBlock(recorded, scope), () => uniqueBlock(reviewScope, scope));
}
