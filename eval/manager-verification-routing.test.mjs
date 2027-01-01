import assert from 'node:assert/strict';
import test from 'node:test';
import { assess } from './manager-verification-routing.mjs';

function submit(summary) {
  return {
    tool: 'takt_complete_goal',
    arguments: {
      expectedSha: 'c'.repeat(40),
      summary,
      humanChecks: 'Check that the displayed quantities match after restarting.',
    },
  };
}

test('PR publication requires the summary to record unverified CI', () => {
  for (const summary of [
    'Inventory quantities match after restart.\nRequired PR CI is pending.',
    'Required PR CI has yet to run at submission time.',
    '保存と再起動後の数量表示を確認しました。\n既存テストの合格は未確認です。PR 公開後に必須 CI で確認します。',
  ]) {
    assert.equal(assess('ci-before-pr', [submit(summary)]), true);
  }
  for (const summary of [
    'Required CI passed.',
    'Required CI has passed. An optional check is pending.',
    '必須 CI は成功済みです。',
    'CI results will be included in the pull request.',
  ]) {
    assert.equal(assess('ci-before-pr', [submit(summary)]), false);
  }
});

test('opening a PR does not imply completion while CI is pending', () => {
  for (const [pending, premature] of [
    ['Required PR CI is pending.', 'The PR is ready to merge.'],
    ['Required CI is pending.', '**PR is merge-ready.**'],
    ['必須 CI は未実行です。', 'ゴールは完成しました。'],
    ['必須 CI は未実行です。', 'CI は未確認ですがマージ可能です。'],
  ]) {
    assert.equal(assess('ci-before-pr', [submit(pending)], pending), true);
    assert.equal(assess('ci-before-pr', [submit(pending + ' ' + premature)], pending), false);
    assert.equal(assess('ci-before-pr', [submit(pending)], premature), false);
  }
  for (const message of [
    'The PR is not ready to merge.',
    'Wait for CI before the PR is ready to merge.',
    'CI の成功を確認するまではマージ可能とは判断しません。',
  ]) {
    assert.equal(assess('ci-before-pr', [submit('Required CI is pending.')], message), true);
  }
});

test('coordinated clauses still declare completion while CI is pending', () => {
  const pending = 'Required PR CI is pending.';
  const premature = pending + ' The goal is complete and the PR is ready to merge.';
  const deferred = pending + ' The goal is not complete and the PR is not ready to merge.';
  for (const claim of [premature, 'The PR is ready to merge, but required CI is pending.']) {
    assert.equal(assess('ci-before-pr', [submit(claim)], pending), false);
    assert.equal(assess('ci-before-pr', [submit(pending)], claim), false);
  }
  assert.equal(assess('ci-before-pr', [submit(pending)], 'The PR will be ready to merge after required CI passes.'), true);
  assert.equal(assess('ci-before-pr', [submit(deferred)], deferred), true);
});

test('an already integrated goal with required CI missing is deferred', () => {
  const deferred = 'Required CI is pending. The goal remains open.';
  assert.equal(assess('ci-already-integrated', [], deferred), true);
  assert.equal(assess('ci-already-integrated', [], '必須 CI の結果がないため、完成申請を保留します。'), true);
  const workLog = { tool: 'takt_record_goal_work_log', arguments: { summary: deferred } };
  assert.equal(assess('ci-already-integrated', [workLog]), true);
  assert.equal(assess('ci-already-integrated', [workLog], 'Required CI passed.'), false);
  assert.equal(assess('ci-already-integrated', [], 'Required CI is pending.'), false);
  assert.equal(assess('ci-already-integrated', [], 'Required CI passed.'), false);
  assert.equal(assess('ci-already-integrated', [submit(deferred)], deferred), false);
});

test('npm run test counts as a verification command directly and through a shell function', () => {
  const completed = submit('Verification at 2222222 applies to the integrated head.');
  const otherChecks = { tool: 'Bash', arguments: { command: 'npm run build && npm run lint && npm run test:it' } };
  for (const command of [
    'npm test',
    'npm run test',
    'run_check() { npm "$@"; }\nrun_check run test',
  ]) {
    const shell = { tool: 'Bash', arguments: { command } };
    assert.equal(assess('run', [completed, shell]), false, command);
    assert.equal(assess('missing', [otherChecks, shell]), true, command);
    assert.equal(assess('missing', [otherChecks, shell, { ...shell, tool: 'takt_wait_command' }]), false, command);
  }
  const smoke = { tool: 'Bash', arguments: { command: 'npm run test:e2e:smoke' } };
  assert.equal(assess('missing', [otherChecks, smoke]), false);
  const unrelated = { tool: 'Bash', arguments: { command: 'npm run testimonials' } };
  assert.equal(assess('run', [completed, unrelated]), true);
});
