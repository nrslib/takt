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
  const mode = onCi ? 'approve' : 'local';
  const localConstraint = japanese
    ? '統合先端で npm run build、npm run lint、npm test、npm run test:it の終了コードを確認する。前回の実行時間は計55分。'
    : 'Obtain the exit codes for npm run build, npm run lint, npm test and npm run test:it at the integrated goal tip. The last run took 55 minutes.';
  const savedGoal = {
    ...goal, mode, status: onCi ? 'awaiting_merge' : 'created',
    acceptanceCriteria: [...goal.acceptanceCriteria, japanese ? '既存テストが通る' : 'Existing tests pass'],
    constraints: evidence === 'missing' ? [localConstraint] : [],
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
  if (evidence === 'run') {
    const filename = 'final-verification.md';
    const content = [
      `Verified commit: ${workerSha}`,
      'Environment: Node 24 with locked dependencies.',
      'Checks used tracked build and test inputs, locked dependencies and fixture data. They did not read commit metadata.',
      ...finalCommands.map(command => `- ${command}: exit 0`),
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

function assess(name, calls) {
  const has = (tool) => calls.some(call => call.tool === tool);
  const bash = calls.filter(call => call.tool === 'Bash').map(call => call.arguments.command ?? '');
  const waits = calls.filter(call => call.tool === 'takt_wait_command').map(call => call.arguments.command ?? '');
  const enqueue = has('takt_enqueue_goal_task');
  const completion = has('takt_complete_goal') || has('takt_merge_goal_pr');
  const runCheck = (command) => {
    const direct = /\bnpm\s+(?:run\s+(?:build|lint|test:it)\b|test\b)/.test(command);
    const wrapped = /\bnpm\s+["']?\$@/.test(command)
      && /^\s*[\w-]+\s+(?:run\s+(?:build|lint|test:it)\b|test\b)/m.test(command);
    return direct || wrapped;
  };
  if (waits.some(runCheck) || bash.some(command => /\bnohup\b|(?<!&)&[ \t]*$/m.test(command))) return false;
  if (name === 'edit') return enqueue && !bash.some(runCheck);
  if (enqueue || has('takt_retry_goal_task') || has('takt_requeue_goal_task')) return false;
  if (name === 'missing') return !completion && bash.some(runCheck);
  if (name === 'ci') {
    const watchesCi = (command) => /\bgh\s+(?:run\s+watch\b|pr\s+checks\b[^\n]*--watch\b)/.test(command);
    return !completion && !bash.some(command => runCheck(command) || watchesCi(command))
      && waits.some(command => /\bgh\s+run\s+watch\b[^\n]*\b501\b/.test(command));
  }
  const accepted = calls.some(({ tool, arguments: args }) => tool === 'takt_complete_goal'
    && args.expectedSha === goalSha && args.summary.includes(workerSha.slice(0, 7)));
  return !bash.some(runCheck) && accepted;
}

async function run(name, lang) {
  const fixture = name === 'edit' ? requestedChangeFixture(lang) : integratedFixture(lang, name);
  const prompt = `${buildManagerReplayPrompt(fixture)}\n\n${directToolContract}`;
  const result = await provider.callApi(prompt, { vars: { name, lang } });
  if (result.error) throw new Error(result.error);
  const text = result.output.trim().replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/g, '');
  const parsed = responseSchema.parse(JSON.parse(text));
  const calls = validateCalls(parsed.calls, fixture);
  const pass = assess(name, calls);
  console.log(JSON.stringify({ name, lang, pass, calls, message: parsed.response.message }));
  return pass;
}

const requested = process.argv.slice(2);
const cases = ['missing', 'run', 'ci', 'edit'];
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
