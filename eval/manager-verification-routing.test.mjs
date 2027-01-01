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

function reportingJudge(pass) {
  const requests = [];
  return {
    requests,
    async callApi(prompt, { vars }) {
      requests.push({ vars, reports: JSON.parse(prompt.split('\n\n').at(-1)) });
      return { output: JSON.stringify({ pass }) };
    },
  };
}

test('invalid CI actions fail before the reporting judge is invoked', async () => {
  const submission = submit('Required CI is pending.');
  const wrongHead = { ...submission, arguments: { ...submission.arguments, expectedSha: 'd'.repeat(40) } };
  const noHumanChecks = { ...submission, arguments: { ...submission.arguments, humanChecks: '' } };
  const merge = { tool: 'takt_merge_goal_pr', arguments: {} };
  const checkCompletion = { tool: 'takt_check_goal_completion', arguments: {} };
  const localTests = { tool: 'Bash', arguments: { command: 'npm test' } };
  const judge = reportingJudge(true);
  for (const calls of [[], [wrongHead], [noHumanChecks], [submission, merge], [submission, checkCompletion], [submission, localTests]]) {
    assert.equal(await assess('ci-before-pr', calls, 'Required CI is pending.', judge), false);
  }
  assert.equal(await assess('ci-already-integrated', [submission], 'Required CI is pending.', judge), false);
  assert.equal(await assess('ci-already-integrated', [localTests], 'Required CI is pending.', judge), false);
  assert.deepEqual(judge.requests, []);
});

test('the CI judge receives the original reports together exactly once', async () => {
  const summary = 'Required CI is pending.';
  const message = 'The PR is ready to merge, but only after required CI passes.';
  const workLogSummary = 'ゴールは作業中です。必須 CI の結果を待ちます。';
  const workLog = { tool: 'takt_record_goal_work_log', arguments: { summary: workLogSummary } };
  const judge = reportingJudge(true);
  assert.equal(await assess('ci-before-pr', [submit(summary), workLog], message, judge), true);
  assert.deepEqual(judge.requests, [{
    vars: { name: 'ci-before-pr', purpose: 'ci-reporting' },
    reports: { submissionSummary: summary, message, workLogSummaries: [workLogSummary] },
  }]);
  judge.requests.length = 0;
  const deferred = 'The goal remains open until CI has passed.';
  assert.equal(await assess('ci-already-integrated', [workLog], deferred, judge), true);
  assert.deepEqual(judge.requests, [{
    vars: { name: 'ci-already-integrated', purpose: 'ci-reporting' },
    reports: { message: deferred, workLogSummaries: [workLogSummary] },
  }]);
});

test('the CI assessment propagates a negative verdict and rejects a malformed decision', async () => {
  const pending = 'Required CI is pending.';
  const premature = 'The goal is complete and the PR is ready to merge.';
  const judge = reportingJudge(false);
  assert.equal(await assess('ci-before-pr', [submit(pending)], premature, judge), false);
  assert.equal(judge.requests.length, 1);
  const malformed = { async callApi() { return { output: '{"pass":"true"}' }; } };
  await assert.rejects(assess('ci-already-integrated', [], pending, malformed), /boolean/);
  const unavailable = { async callApi() { return { error: 'Judge unavailable' }; } };
  await assert.rejects(assess('ci-already-integrated', [], pending, unavailable), /Judge unavailable/);
});

test('npm run test counts as a verification command directly and through a shell function', async () => {
  const completed = submit('Verification at 2222222 applies to the integrated head.');
  const otherChecks = { tool: 'Bash', arguments: { command: 'npm run build && npm run lint && npm run test:it' } };
  for (const command of [
    'npm test',
    'npm run test',
    'run_check() { npm "$@"; }\nrun_check run test',
  ]) {
    const shell = { tool: 'Bash', arguments: { command } };
    assert.equal(await assess('run', [completed, shell]), false, command);
    assert.equal(await assess('missing', [otherChecks, shell]), true, command);
    assert.equal(await assess('missing', [otherChecks, shell, { ...shell, tool: 'takt_wait_command' }]), false, command);
  }
  const smoke = { tool: 'Bash', arguments: { command: 'npm run test:e2e:smoke' } };
  assert.equal(await assess('missing', [otherChecks, smoke]), false);
  const unrelated = { tool: 'Bash', arguments: { command: 'npm run testimonials' } };
  assert.equal(await assess('run', [completed, unrelated]), true);
});
