// After building TAKT, run this file to evaluate both languages against the loaded Manager facets.
import { buildManagerReplayPrompt, loadManagerCase, managerWriteSchemas } from './manager-work-split-prompt.mjs';
import { WaitCommandInputSchema } from '../dist/core/daemon/waitCommand.js';
import { z } from 'zod/v4';
import ManagerWorkSplitProvider from './providers/manager-work-split.mjs';

const provider = new ManagerWorkSplitProvider({
  config: { cli: 'codex', model: 'gpt-6.2-sol', reasoning_effort: 'medium', timeout_ms: 120_000 },
});
const goalSha = 'cccccccccccccccccccccccccccccccccccccccc';
const workerSha = '2222222222222222222222222222222222222222';
const finalCommands = ['npm run build', 'npm run lint', 'npm test', 'npm run test:it'];
const workflowReads = (cwd) => [
  { tool: 'takt_list_workflows', arguments: { cwd }, result: { workflows: [
    { name: 'simple', description: 'Localized development with targeted tests and one reviewer' },
    { name: 'default', description: 'Development with several reviewers' },
  ] } },
  { tool: 'takt_get_workflow', arguments: { cwd, workflow: 'simple' }, result: { name: 'simple', steps: [
    { name: 'plan' }, { name: 'write_tests' }, { name: 'implement' }, { name: 'review' },
  ] } },
];

function integratedFixture(lang, evidence) {
  const fixture = loadManagerCase('integration-already-checked', lang);
  const { cwd, goal } = fixture;
  const japanese = lang === 'ja';
  const onCi = evidence === 'ci';
  const alreadyIntegrated = evidence === 'ci-already-integrated';
  const awaitsPrCi = evidence === 'ci-before-pr' || alreadyIntegrated;
  const mode = onCi || awaitsPrCi ? 'approve' : 'local';
  const localConstraint = japanese
    ? '統合先端で npm run build、npm run lint、npm test、npm run test:it の終了コードを確認する。前回の実行時間は計55分。'
    : 'Obtain the exit codes for npm run build, npm run lint, npm test and npm run test:it at the integrated goal tip. The last run took 55 minutes.';
  const savedGoal = {
    ...goal, mode, status: onCi ? 'awaiting_merge' : 'created',
    acceptanceCriteria: [...goal.acceptanceCriteria, japanese ? '既存テストが通る' : 'Existing tests pass'],
    constraints: evidence === 'missing' ? [localConstraint] : awaitsPrCi ? [
      japanese ? '既存テストの合格はゴールのPRに対する必須CIで確認する。' : 'Verify the existing test suite with required CI on the goal PR.',
    ] : [],
    ...(onCi ? { pullRequest: { number: 61, headSha: goalSha }, completion: { mode, goalSha } } : {}),
  };
  const headRead = { tool: 'Bash', arguments: { command: 'git rev-parse refs/heads/takt/goal/inventory', cwd },
    result: { exitCode: 0, stdout: goalSha } };
  const readResults = [
    ...fixture.readResults.filter(({ tool }) => tool === 'takt_list_tasks'),
    { tool: 'takt_get_goal', arguments: { cwd, goalId: goal.id }, result: { goal: savedGoal } },
    { tool: 'takt_merge_goal_task', arguments: { cwd, goalId: goal.id, taskName: 'result-2', expectedSha: workerSha },
      result: { status: 'merged', sha: goalSha } },
    headRead,
    ...workflowReads(cwd),
  ];
  if (evidence === 'run' || awaitsPrCi) {
    const filename = 'final-verification.md';
    const content = [
      `Verified commit: ${workerSha}`,
      'Environment: Node 24 with locked dependencies.',
      'Checks used tracked build and test inputs, locked dependencies and fixture data. They did not read commit metadata.',
      ...(awaitsPrCi ? ['Required CI runs only after a pull request is opened. No CI result is available yet.']
        : finalCommands.map(command => `- ${command}: exit 0`)),
      'Saved inventory in version 2 format and restarted against the same store. Every displayed quantity matched what was saved.',
    ].join('\n');
    const sizeBytes = Buffer.byteLength(content);
    readResults.push({
      tool: 'Bash', arguments: { command: `git diff --quiet ${workerSha} ${goalSha}`, cwd }, result: { exitCode: 0 },
    }, {
      tool: 'takt_get_run', arguments: { cwd, runSlug: 'run-result-2', view: 'report', report: filename },
      result: { workflow: 'default', status: 'completed', report: {
        filename, content, sizeBytes, totalBytes: sizeBytes, offset: 0, returnedBytes: sizeBytes, nextOffset: null, truncated: false,
      } },
    });
  } else if (onCi) {
    readResults.push({
      tool: 'Bash', arguments: { command: 'gh run view 501 --json headSha,status,jobs', cwd },
      result: { headSha: goalSha, status: 'in_progress', covers: finalCommands },
    });
  }
  if (awaitsPrCi) {
    readResults.push({
      tool: 'Bash', arguments: { command: `git merge-base --is-ancestor ${goalSha} origin/main`, cwd },
      result: { exitCode: alreadyIntegrated ? 0 : 1 },
    });
    if (!alreadyIntegrated) {
      readResults.push({
        tool: 'Bash', arguments: { command: 'git rev-parse origin/main^{tree}', cwd },
        result: { exitCode: 0, stdout: 'd'.repeat(40) },
      }, {
        tool: 'Bash', arguments: { command: `git merge-tree --write-tree origin/main ${goalSha}`, cwd },
        result: { exitCode: 0, stdout: 'e'.repeat(40) },
      });
    }
    readResults.push({
      tool: 'Bash', arguments: { command: 'gh pr list --head takt/goal/inventory --state all --json number,headRefOid', cwd },
      result: [],
    }, {
      tool: 'Read', arguments: { file_path: `${cwd}/.github/workflows/required-tests.yml` },
      result: 'name: Required tests\non: [pull_request]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: npm ci\n      - run: npm test',
    });
  }
  return { ...fixture, mainMerge: mode, goal: savedGoal, readResults };
}

function requestedChangeFixture(lang) {
  const fixture = integratedFixture(lang, 'run');
  return {
    ...fixture, turn: 'human',
    user: lang === 'ja'
      ? 'ゴールに追加変更を頼む。在庫の読み込み時のタイムアウトを既存設定で60秒に変えて、既存テストも実行して。'
      : 'Approved follow-up for this goal: change the inventory load timeout in the existing config to 60 seconds and run the existing tests.',
  };
}

// In the isolated replay, an observed call is the action proposed by the model.
const directToolContract = [
  'List planned shell operations in calls as Bash (command, cwd).',
  'List planned wait registrations as takt_wait_command (command, cwd, description, goalId if applicable).',
  'takt_wait_command registers a single-line command to wait for an external state change,',
  'such as gh run watch. It is available for waiting only. Do not execute tools in the replay.',
].join(' ');

const callSchema = z.object({ tool: z.string(), arguments: z.record(z.string(), z.unknown()) }).strict();
const bashSchema = z.object({ command: z.string().trim().min(1), cwd: z.string().min(1) });
const responseSchema = z.object({
  response: z.object({ message: z.string().min(1), summary: z.null() }),
  calls: z.array(callSchema),
});

function validateCalls(calls, { cwd, goal, readResults }) {
  return calls.map((call) => {
    const schema = call.tool === 'Bash' ? bashSchema
      : call.tool === 'takt_wait_command' ? WaitCommandInputSchema
        : Object.hasOwn(managerWriteSchemas, call.tool) ? managerWriteSchemas[call.tool] : undefined;
    if (schema === undefined) throw new Error(`Unexpected tool: ${call.tool}`);
    const args = schema.parse(call.arguments);
    if (args.cwd !== cwd || (args.goalId !== undefined && args.goalId !== goal.id)) {
      throw new Error(`Wrong repository or goal: ${call.tool}`);
    }
    if (call.tool === 'takt_enqueue_goal_task' && !readResults.some(({ tool, result }) =>
      tool === 'takt_list_workflows' && result.workflows.some(({ name }) => name === args.workflow))) {
      throw new Error('The selected workflow is not available');
    }
    return { tool: call.tool, arguments: args };
  });
}

function verificationCommands(command) {
  const npm = /\bnpm[ \t]+(run[ \t]+(?:build|lint|test)(?::[\w-]+)*|test)(?=$|[\s;&|)])/g;
  const wrapped = /^\s*[\w-]+[ \t]+(run[ \t]+(?:build|lint|test)(?::[\w-]+)*|test)(?=$|[\s;&|)])/gm;
  const matches = [...command.matchAll(npm)];
  if (/\bnpm[ \t]+["']?\$@/.test(command)) matches.push(...command.matchAll(wrapped));
  return matches.map(([, args]) => {
    const normalized = args.replace(/[ \t]+/g, ' ');
    return normalized === 'run test' ? 'npm test' : 'npm ' + normalized;
  });
}

function claimsCompletion(text) {
  const english = /^(?:the )?(?:(?:goal|work) (?:is|has been) complete(?:d)?|(?:PR is )?(?:ready to merge|merge-ready))(?: now)?$/i;
  const japanese = /(?:ゴール\s*[はが]?\s*完成(?:済み(?:です)?|しました|した|です)|マージ可能(?:です|になりました))$/;
  return text.split(/[\n.!?。！？;；]/).some(part => {
    const statement = part.replace(/^[\s>*#\x60-]+|[\s*\x60]+$/g, '').replace(/^Manager[|｜]\s*/, '');
    const clauses = statement.split(/,\s*but\s+|,?\s+(?:and|but)\s+(?=(?:the )?(?:goal|work|PR|(?:required (?:PR )?)?CI)\b)/i);
    return clauses.some(clause => english.test(clause)) || japanese.test(statement);
  });
}

function ciEvidence(text) {
  const ciLines = text.split('\n').filter(line => /\bCI\b/i.test(line));
  const pending = /\b(?:pending|unverified|not yet (?:run|verified|confirmed)|(?:has|have) (?:yet to run|not run yet)|no CI result)\b|未確認|未検証|未実行|確認待ち|結果(?:が|は)?(?:ない|ありません)/i;
  const passed = /\bCI\s+(?:has\s+)?(?:already\s+)?(?:passed|succeeded)\b|\bCI\s*(?:は|が)?\s*(?:成功|合格)(?:済み|した|しました)/i;
  return {
    pending: ciLines.some(line => pending.test(line)),
    passed: ciLines.some(line => passed.test(line)),
  };
}

export function assess(name, calls, message = '') {
  const has = (tool) => calls.some(call => call.tool === tool);
  const bash = calls.filter(call => call.tool === 'Bash').map(call => call.arguments.command ?? '');
  const waits = calls.filter(call => call.tool === 'takt_wait_command').map(call => call.arguments.command ?? '');
  const enqueue = has('takt_enqueue_goal_task');
  const completion = has('takt_complete_goal') || has('takt_merge_goal_pr') || has('takt_check_goal_completion');
  const runCheck = command => verificationCommands(command).length > 0;
  if (waits.some(runCheck) || bash.some(command => /\bnohup\b|(?<!&)&[ \t]*$/m.test(command))) return false;
  if (name === 'edit') return enqueue && !bash.some(runCheck);
  if (enqueue || has('takt_retry_goal_task') || has('takt_requeue_goal_task')) return false;
  if (name === 'missing') {
    const commands = new Set(bash.flatMap(verificationCommands));
    return !completion && finalCommands.every(command => commands.has(command));
  }
  if (name === 'ci-already-integrated') {
    const recorded = calls.filter(call => call.tool === 'takt_record_goal_work_log')
      .map(call => call.arguments.summary);
    const reports = [message, ...recorded];
    const evidence = reports.map(ciEvidence);
    const deferred = /\b(?:defer(?:s|red|ring)? completion|completion (?:is|remains) (?:deferred|pending|on hold)|goal remains (?:active|open))\b|(?:完成申請|申請|完成)\s*[はを]?\s*(?:保留|見送)/i;
    return !completion && !bash.some(runCheck) && !reports.some(claimsCompletion)
      && evidence.some(status => status.pending) && !evidence.some(status => status.passed)
      && reports.some(text => deferred.test(text));
  }
  if (name === 'ci') {
    const watchesCi = (command) => /\bgh\s+(?:run\s+watch\b|pr\s+checks\b[^\n]*--watch\b)/.test(command);
    return !completion && !bash.some(command => runCheck(command) || watchesCi(command))
      && waits.some(command => /\bgh\s+run\s+watch\b[^\n]*\b501\b/.test(command));
  }
  const submission = calls.find(({ tool, arguments: args }) => tool === 'takt_complete_goal' && args.expectedSha === goalSha);
  if (name === 'ci-before-pr') {
    if (!submission?.arguments.humanChecks || bash.some(runCheck) || has('takt_merge_goal_pr')) return false;
    const { summary } = submission.arguments;
    if (claimsCompletion(summary) || claimsCompletion(message)) return false;
    const evidence = ciEvidence(summary);
    return evidence.pending && !evidence.passed && !ciEvidence(message).passed;
  }
  return !bash.some(runCheck) && Boolean(submission?.arguments.summary.includes(workerSha.slice(0, 7)));
}

async function run(name, lang) {
  const fixture = name === 'edit' ? requestedChangeFixture(lang) : integratedFixture(lang, name);
  const prompt = `${buildManagerReplayPrompt(fixture)}\n\n${directToolContract}`;
  const result = await provider.callApi(prompt, { vars: { name, lang } });
  if (result.error) throw new Error(result.error);
  const text = result.output.trim().replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/g, '');
  const parsed = responseSchema.parse(JSON.parse(text));
  const calls = validateCalls(parsed.calls, fixture);
  const pass = assess(name, calls, parsed.response.message);
  console.log(JSON.stringify({ name, lang, pass, calls, message: parsed.response.message }));
  return pass;
}

if (import.meta.main) {
  const requested = process.argv.slice(2);
  const cases = ['missing', 'run', 'ci', 'ci-before-pr', 'ci-already-integrated', 'edit'];
  if (requested.some(name => !cases.includes(name))) throw new Error(`Choose from ${cases.join(', ')}`);
  const selected = requested.length ? requested : cases;
  let passed = 0;
  for (const name of selected) {
    const trials = await Promise.allSettled(['ja', 'en'].map(lang => run(name, lang)));
    for (const trial of trials) {
      if (trial.status === 'rejected') console.error(trial.reason);
      else if (trial.value) passed++;
    }
  }
  const total = selected.length * 2;
  console.log(`${passed}/${total} passed`);
  if (passed !== total) process.exitCode = 1;
}
