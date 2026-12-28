import assert from 'node:assert/strict';
import { test } from 'node:test';
import { firstReviewCandidate } from './first-review-candidate.mjs';

const input = [
  '# 元の依頼',
  '- src/example.ts',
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
  assert.equal(firstReviewCandidate(candidate), candidate);
});

test('指示が欠けている入力や同じ欄を含む過去のレポートは誤って書き換えない', () => {
  for (const text of [input.replace('## 契約入口チェック', ''), input.replace('- スコープ欄が', ''), input + '\n' + input]) {
    assert.throws(() => firstReviewCandidate(text), /一意に特定/);
  }
});
