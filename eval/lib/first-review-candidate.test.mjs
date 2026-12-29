import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { firstReviewCandidate } from './first-review-candidate.mjs';

const initial = readFileSync(new URL('../../builtins/ja/facets/partials/instructions/initial-coding-review.md', import.meta.url), 'utf8').trim();
const shared = readFileSync(new URL('../../builtins/ja/facets/partials/instructions/coding-review-counterexamples.md', import.meta.url), 'utf8').trim();
const analysis = '**共通の契約経路分析**';
const input = [
  '# 元の依頼',
  '- src/example.ts',
  '5. 副作用や状態変更では、変更契約に実在する経路を確認する',
  '',
  analysis,
  '既存の分析手順',
  '',
  '- スコープ欄が不足している場合の旧指示',
  '- 旧指示',
  '',
  '## 契約入口チェック',
  '旧指示',
  '',
  '| 入口・経路 | 元要件 |',
  '実行時のレポート',
].join('\n');

test('実行時の差分一覧とレポートを保ち、指示だけを一度差し替える', () => {
  const candidate = firstReviewCandidate(input);
  assert.ok(candidate.startsWith('# 元の依頼\n- src/example.ts\n'));
  assert.ok(candidate.endsWith('| 入口・経路 | 元要件 |\n実行時のレポート'));
  assert.doesNotMatch(candidate, /旧指示|\{review_scope\}/);
  assert.equal(candidate.split(initial).length, 2);
  assert.equal(candidate.split(shared).length, 2);
  assert.ok(candidate.includes([initial, shared].join('\n\n')));
  assert.ok(candidate.indexOf(initial) < candidate.indexOf(analysis));
  assert.ok(candidate.includes(analysis + '\n既存の分析手順'));
  assert.ok(!candidate.slice(candidate.indexOf('## 契約入口チェック')).includes(initial));
  assert.equal(firstReviewCandidate(candidate), candidate);
});

test('指示が欠けている入力や同じ欄を含む過去のレポートは誤って書き換えない', () => {
  for (const text of [
    input.replace(analysis, ''),
    input + '\n' + analysis,
    input.replace('## 契約入口チェック', ''),
    input.replace('- スコープ欄が', ''),
    input + '\n' + input,
  ]) {
    assert.throws(() => firstReviewCandidate(text), /一意に特定/);
  }
});

test('以前の初回手順は置き換え、未知の手順を挟む入力は拒否する', () => {
  const previous = input.replace(analysis, '**初回レビューでの反例の探し方**\n旧手順\n\n' + analysis);
  assert.equal(firstReviewCandidate(previous), firstReviewCandidate(input));
  const unknown = input.replace(analysis, '別の手順\n' + analysis);
  assert.throws(() => firstReviewCandidate(unknown), /挿入位置/);
  const extra = previous.replace(analysis, '**別の手順**\n' + analysis);
  assert.throws(() => firstReviewCandidate(extra), /挿入位置/);
});

test('調査手順が契約経路分析の前にあるときも展開済みの対象一覧を残す', () => {
  const partial = name => readFileSync(new URL(
    `../../builtins/ja/facets/partials/instructions/${name}.md`, import.meta.url,
  ), 'utf8').trim();
  const discipline = partial('review-investigation-discipline').replace(
    '{{include:instructions/review-target-scope}}',
    partial('review-target-scope').replace('{review_scope}', '- src/changed.ts'),
  );
  const recorded = input.replace('- スコープ欄が不足している場合の旧指示\n- 旧指示\n', '')
    .replace(analysis, [discipline, analysis].join('\n\n'));
  const candidate = firstReviewCandidate(recorded);
  assert.ok(candidate.includes([initial, shared, discipline, analysis].join('\n\n')));
  assert.equal(firstReviewCandidate(candidate), candidate);
});
