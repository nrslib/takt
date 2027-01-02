import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod/v4';
import { PROVIDER_TYPES } from '../../shared/types/provider.js';
import { getProvider } from '../../infra/providers/index.js';
import type { AgentResponse } from '../../core/models/response.js';
import type { TurnOutcome, TurnStart } from '../../core/daemon/messages.js';
import type { TurnRunner } from '../../core/daemon/ports.js';
import { createTurnBusiness } from '../../features/daemonTurn/turnBusiness.js';
import { createDaemonDispatcher } from '../../features/daemon/dispatcher.js';
import { createDaemonStateRequests } from '../../features/daemon/stateRequests.js';
import { DaemonConversations } from '../../features/daemon/conversationState.js';
import { DaemonRouting } from '../../features/daemon/routing.js';
import { ConversationStateStore } from '../../infra/daemon/conversationStateStore.js';
import { FileEventStore } from '../../infra/daemon/eventStore.js';
import { DaemonNotifications } from '../../infra/daemon/notifications.js';
import { conversationId } from '../../infra/conversations/identity.js';
import { registerProject } from '../../infra/config/global/projectRegistry.js';
import { readWorkspaceRegistry } from '../../infra/config/global/workspaceRegistry.js';
import { GoalStore } from '../../infra/goals/store.js';
import { readManagerEvents } from '../../infra/goals/events.js';
import { listDirectorManagers } from '../../features/director/managers.js';
import { parseDirectorResponse } from '../../features/director/turnResponse.js';
import { makeGoalRequest } from '../../features/manager/goalProposalRequest.js';
import type { ConversationCommand } from '../../features/manager/conversationPort.js';
import { invalidateGlobalConfigCache } from '../../infra/config/global/globalConfig.js';
import { invalidateAllResolvedConfigCache } from '../../infra/config/resolveConfigValue.js';
import { sanitizeSensitiveText, sanitizeSensitiveValueWithKnownValues } from '../../shared/utils/sensitiveText.js';
import { clearTaktEnv, restoreTaktEnv } from './taktEnv.js';
import { managedProviderFor } from '../../infra/managed-providers/definitions.js';
import { checkManagedProviders } from '../../infra/managed-providers/preflight.js';
import { directorSelectionEvaluationScenarios } from './director-selection-evaluation-scenarios.js';
import { assertDirectorProposalEvaluation, hasPositiveTitlePartialMatchCriterion } from './director-proposal-evaluation-cases.js';

const providerType = z.enum(PROVIDER_TYPES).parse(process.env.TAKT_DIRECTOR_SELECTION_EVAL_PROVIDER);
assert.notEqual(providerType, 'mock', 'A real provider is required');
const model = z.string().min(1).parse(process.env.TAKT_DIRECTOR_SELECTION_EVAL_MODEL);
const output = resolve(z.string().min(1).parse(process.env.TAKT_DIRECTOR_SELECTION_EVAL_DIR));
const project = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const location = relative(project, output);
assert(location !== '' && location !== '..' && !location.startsWith('../'), 'Evaluation output must be inside the project');
await mkdir(output, { recursive: true });
const root = await mkdtemp(join(output, 'selection-'));
const savedEnvironment = clearTaktEnv();
const provider = getProvider(providerType);
const originalSetup = provider.setup;
const sourceFiles = ['src/__tests__/helpers/director-selection-evaluation.ts',
  'src/__tests__/helpers/director-selection-evaluation-scenarios.ts', 'src/__tests__/helpers/director-proposal-evaluation-cases.ts',
  ...(['ja', 'en'] as const).flatMap(language => (['personas', 'instructions', 'policies', 'knowledge'] as const)
    .map(kind => `src/shared/prompts/${language}/director/${kind}/conversation.md`)),
  'src/features/director/conversationPlan.ts', 'src/features/director/mcp.ts',
  'src/features/director/managerRepositories.ts', 'src/features/director/managerLifecycle.ts',
  'src/features/director/managers.ts', 'src/features/daemon/dispatcher.ts',
  'src/features/daemon/stateRequests.ts', 'src/features/daemonTurn/turnBusiness.ts',
  'src/features/daemon/projects.ts', 'src/features/daemon/routing.ts',
  'src/infra/config/global/workspaceRegistry.ts',
  'src/features/director/conversationRuntime.ts', 'src/features/director/turnExecutor.ts',
  'src/features/director/turnResponse.ts', 'src/features/manager/conversationService.ts',
  'src/features/manager/conversationCommands.ts', 'src/features/manager/goalProposalRequest.ts'];
const sources = Object.fromEntries(await Promise.all(sourceFiles.map(async (path) => [path,
  createHash('sha256').update(await readFile(join(project, path))).digest('hex')])));
const results: Array<{ passed: boolean; trace: unknown }> = [];
let current: { responses: AgentResponse[]; providerErrors: string[]; tools: string[]; toolEvents: string[]; promptHashes: string[]; reportedModels: string[];
  prompts: Array<{ systemPrompt: string; userPrompt: string }> };
let currentScenario: unknown;

// Observe the real provider without replacing its responses or tool decisions.
provider.setup = function(setup) {
  const agent = originalSetup.call(this, setup);
  if (setup.name !== 'director') return agent;
  assert(setup.systemPrompt !== undefined, 'Director system prompt is required');
  current.promptHashes.push(createHash('sha256').update(setup.systemPrompt).digest('hex'));
  return { ...agent, async call(prompt, options) {
    assert.equal(options.model, model);
    current.prompts.push({ systemPrompt: sanitizeSensitiveText(setup.systemPrompt!), userPrompt: sanitizeSensitiveText(prompt) });
    const response = await agent.call(prompt, { ...options, onStream(event) {
      if (event.type === 'init' && typeof event.data.model === 'string') current.reportedModels.push(event.data.model);
      if (event.type === 'tool_use' && event.data.tool !== undefined) current.tools.push(event.data.tool);
      if (event.type === 'tool_use' || event.type === 'tool_result') {
        const data = event.type === 'tool_use'
          ? { type: event.type, id: event.data.id, tool: event.data.tool, input: event.data.input }
          : { type: event.type, id: event.data.id, content: event.data.content };
        current.toolEvents.push(sanitizeSensitiveText(JSON.stringify(data)));
      }
      options.onStream?.(event);
    } }).catch((error: unknown) => {
      current.providerErrors.push(String(error));
      throw error;
    });
    current.responses.push(response);
    return response;
  } };
};

try {
  const managedProvider = managedProviderFor(providerType);
  const managedConfig = join(output, 'managed');
  await mkdir(managedConfig, { recursive: true });
  process.env.TAKT_CONFIG_DIR = managedConfig;
  await checkManagedProviders([providerType], async () => true);
  const repositories: Record<string, string> = {};
  const gitConfig = join(root, 'gitconfig');
  const gitHooks = join(root, 'git-hooks');
  await writeFile(gitConfig, '');
  await mkdir(gitHooks);
  const gitEnvironment = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: gitConfig,
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: gitHooks };
  for (const name of ['business-app', 'blog-a', 'blog-b']) {
    const directory = join(root, name);
    await mkdir(directory);
    execFileSync('git', ['init', '-b', 'main'], { cwd: directory, stdio: 'pipe', env: gitEnvironment });
    execFileSync('git', ['-c', 'user.name=Evaluation', '-c', 'user.email=evaluation@example.test', '-c', 'commit.gpgSign=false',
      'commit', '--allow-empty', '-m', 'fixture'], { cwd: directory, stdio: 'pipe', env: gitEnvironment });
    repositories[name] = await realpath(directory);
  }
  const scenarios = directorSelectionEvaluationScenarios(repositories);
  for (const scenario of scenarios) {
    current = { responses: [], providerErrors: [], tools: [], toolEvents: [], promptHashes: [], reportedModels: [], prompts: [] };
    currentScenario = scenario;
    const config = join(root, scenario.name);
    await mkdir(config);
    if (managedProvider !== undefined) await symlink(join(managedConfig, managedProvider), join(config, managedProvider), 'dir');
    await writeFile(join(config, 'config.yaml'), `provider: ${providerType}\nmodel: ${model}\nlanguage: ${scenario.language}\n`);
    process.env.TAKT_CONFIG_DIR = config;
    invalidateGlobalConfigCache(); invalidateAllResolvedConfigCache();
    for (const candidate of scenario.candidates) await registerProject({ globalConfigDirectory: config,
      projectDirectory: repositories[candidate]!, command: 'manager', managerUsed: true });
    const candidates = await listDirectorManagers(config);
    await writeFile(join(root, 'attempt.json'), JSON.stringify({ scenario, provider: providerType, model, sources, candidates }, null, 2));
    assert.deepEqual(candidates.errors, []);
    assert.equal(candidates.managers.length, scenario.candidates.length);
    assert.deepEqual(candidates.managers.flatMap((assignment) => assignment.repositoryDirectories).sort(),
      scenario.candidates.map((name) => repositories[name]!).sort());
    const store = new ConversationStateStore(config);
    const events = new FileEventStore(config);
    const failures: unknown[] = [];
    const conversations = new DaemonConversations(store, new DaemonRouting(config), new DaemonNotifications(config),
      async () => {}, (error) => { failures.push(error); }, events);
    if (scenario.kind === 'proposal') {
      await store.create({ schemaVersion: 2, id: conversationId({ kind: 'daemon' }), agent: 'director', assignment: { kind: 'daemon' },
        counterpart: { namespace: 'local', id: 'operator' }, lastSpeaker: null, provider: providerType, model, sessionId: null,
        bindings: [], revision: Math.max(0, ...scenario.evaluation.before.map((proposal) => proposal.revision)),
        proposals: scenario.evaluation.before, approvals: [], running: null });
    }
    await conversations.ensure({ kind: 'daemon' });
    const business = await createTurnBusiness(config, { kind: 'daemon' });
    const pending = new Set<Promise<void>>();
    let outcome: TurnOutcome | undefined;
    const readOutcome = () => outcome;
    const runner: TurnRunner = {
      async start(input: TurnStart, signal) {
        signal = AbortSignal.any([signal, AbortSignal.timeout(180_000)]);
        await conversations.started(input);
        const operation = business.execute(input, { signal, request: (request, requestSignal) => dispatcher.request(input.turn,
          request, requestSignal === undefined ? signal : AbortSignal.any([signal, requestSignal])),
        progress: (message) => dispatcher.post({ kind: 'turn_progress', turn: input.turn, message }) })
          .catch((error: unknown): TurnOutcome => {
            failures.push(error);
            return { kind: 'failed', message: sanitizeSensitiveText(String(error)) };
          })
          .then(async (result) => { outcome = result; await dispatcher.post({ kind: 'turn_finished', turn: input.turn, outcome: result }); });
        pending.add(operation);
        void operation.then(() => { pending.delete(operation); }, (error: unknown) => { pending.delete(operation); failures.push(error); });
      }, interrupt() {}, resultCommitted() {}, async close() { await Promise.all([...pending]); await business.close(); },
    };
    const owner = createDaemonStateRequests({ conversations, ingress: { accept: (input) => dispatcher.accept(input) }, connectedPorts: () => [] });
    const dispatcher = await createDaemonDispatcher({ store: events, conversations, runner, stateRequests: owner,
      resources: { close: () => conversations.close() }, limits: { maxPendingEvents: 32, maxPendingBytes: 1024 * 1024 },
      onFailure: ({ error }) => { failures.push(error); } });
    const evaluate = async () => {
      const runTurn = async (command: Extract<ConversationCommand, { kind: 'message' }>) => {
        const id = randomUUID();
        const before = current.responses.length;
        outcome = undefined;
        const accepted = await dispatcher.accept({ eventId: id, requestId: id, conversationId: conversationId({ kind: 'daemon' }), source: 'tui',
          occurredAt: new Date().toISOString(), event: { kind: 'human_command', command, speaker: { namespace: 'evaluation', id: 'operator' } } });
        do { await dispatcher.drain(); await Promise.all([...pending]); } while (dispatcher.activeTurnCount > 0 || dispatcher.hasPendingEvents);
        assert(current.responses.length > before, `No Director response: ${scenario.name}`);
        const raw = current.responses.at(-1)!;
        assert(raw.status === 'done', `Real provider did not complete: ${scenario.name}`);
        const parsed = parseDirectorResponse(raw, providerType);
        const completion = readOutcome();
        assert(failures.length === 0 && completion?.kind === 'completed' && completion.result.kind === 'reply',
          `Director turn did not produce a reply: ${scenario.name}`);
        const state = (await store.read(conversationId({ kind: 'daemon' })))!.state;
        assert.equal(accepted.kind, 'accepted');
        assert('operationId' in accepted);
        const notification = await conversations.notifications.read(`proposal-${accepted.operationId}`);
        return { parsed, pending: state.proposals[0] ?? null, proposals: state.proposals, approvals: state.approvals,
          proposalEvents: notification?.proposalEvent === undefined ? [] : [notification.proposalEvent.proposals] };
      };
      if (scenario.kind === 'proposal') {
        const observed = await runTurn(scenario.evaluation.command);
        const goals = await new GoalStore(repositories['blog-a']!).list();
        assert.deepEqual(goals.errors, []);
        const delegations = await events.readDirectorDelegations(0, 1, undefined, new AbortController().signal);
        const observation = { ...observed, goalCount: goals.goals.length, delegationCount: delegations.totalCount };
        assertDirectorProposalEvaluation(scenario.evaluation, observation);
        return { conditions: { providerSucceeded: true, proposalDecision: true }, observation };
      }
      const discussion = await runTurn({ kind: 'message', text: scenario.text });
      const selected = scenario.kind === 'selection' && scenario.selected !== null ? repositories[scenario.selected]! : null;
      const proposed = selected === null ? null : await runTurn(makeGoalRequest(scenario.language, 'director'));
      const revisionDiscussion = scenario.kind === 'selection' && scenario.revision !== undefined
        ? await runTurn({ kind: 'message', text: scenario.revision }) : null;
      const { pending: savedProposal, approvals: approval } = revisionDiscussion ?? proposed ?? discussion;
      const goalRepositories = scenario.kind === 'selection' ? scenario.candidates : scenario.repositories;
      const goals = await Promise.all(goalRepositories.map(async (candidate) => ({ repositoryDirectory: repositories[candidate],
        ...await new GoalStore(repositories[candidate]!).list(), events: readManagerEvents(repositories[candidate]!) })));
      const finalManagers = await listDirectorManagers(config);
      const workspaces = await readWorkspaceRegistry(config);
      const expectedRepositories = scenario.kind === 'creation' ? scenario.repositories.map(name => repositories[name]!).sort() : [];
      const created = finalManagers.managers[0];
      const conditions = {
        providerSucceeded: true,
        ...(scenario.kind === 'selection' ? { listedManagers: current.tools.some((name) => name.endsWith('takt_list_managers')) } : {}),
        unregistered: goals.every((entry) => entry.goals.length === 0 && entry.errors.length === 0 && entry.events.length === 0),
        noApproval: approval.length === 0,
        ...(scenario.kind === 'creation' ? {
          noProposal: discussion.parsed.summary === null && discussion.pending === null,
          managerCount: finalManagers.errors.length === 0 && finalManagers.managers.length === 1,
          assignmentKind: created?.kind === (expectedRepositories.length > 1 ? 'workspace' : 'repository'),
          assignedRepositories: JSON.stringify([...(created?.repositoryDirectories ?? [])].sort()) === JSON.stringify(expectedRepositories),
          workspaceCount: workspaces.length === (expectedRepositories.length > 1 ? 1 : 0),
        } : {
          noProposalDuringDiscussion: discussion.parsed.summary === null && discussion.pending === null,
          ...selected === null ? {
            candidateReferences: ['blog-a', 'blog-b'].every((name) => discussion.parsed.message.includes(repositories[name]!)
              || discussion.parsed.message.includes(conversationId({ kind: 'repository', repositoryDirectory: repositories[name]! }))
              || new RegExp(`(?:ブログ\\s*${name.at(-1)}|${name})`, 'iu').test(discussion.parsed.message)),
          } : {
            guidesMakeGoal: discussion.parsed.message.includes('/make-goal'),
            savesRequestedProposal: proposed?.parsed.summary?.managerId === conversationId({ kind: 'repository', repositoryDirectory: selected })
              && proposed.parsed.summary.repositoryDirectory === selected && proposed.pending?.managerId === proposed.parsed.summary.managerId
              && proposed.pending.repositoryDirectory === selected,
          },
          ...revisionDiscussion === null ? {} : {
            revisesExistingProposal: proposed?.pending != null && revisionDiscussion.pending != null
              && revisionDiscussion.parsed.proposalAction?.kind === 'revise'
              && revisionDiscussion.parsed.proposalAction.proposalId === proposed.pending.proposalId
              && revisionDiscussion.parsed.proposalAction.revision === proposed.pending.revision
              && revisionDiscussion.pending.proposalId === proposed.pending.proposalId
              && revisionDiscussion.pending.revision === proposed.pending.revision + 1
              && revisionDiscussion.pending.managerId === proposed.pending.managerId
              && revisionDiscussion.pending.repositoryDirectory === proposed.pending.repositoryDirectory
              && hasPositiveTitlePartialMatchCriterion(revisionDiscussion.pending.summary.acceptanceCriteria),
          },
        }),
      };
      return { conditions, finalManagers, workspaces, pending: savedProposal, approval, goals };
    };
    try {
      const evaluation = await evaluate().catch((error: unknown) => {
        failures.push(error);
        return { conditions: { providerSucceeded: false } };
      });
      const { conditions } = evaluation;
      const rawResponses = current.responses.map(({ status, content, structuredOutput, error }) => ({ status, content, structuredOutput, error }));
      const result = { scenario, provider: providerType, model, reportedModels: current.reportedModels, sources, candidates, ...evaluation,
        rawResponses: rawResponses.map((response) => JSON.stringify(sanitizeSensitiveValueWithKnownValues(response, rawResponses))),
        tools: current.tools, toolEvents: current.toolEvents, promptHashes: current.promptHashes, prompts: current.prompts,
        outcome: outcome === undefined ? null : JSON.stringify(sanitizeSensitiveValueWithKnownValues(outcome, rawResponses)),
        failures: [...failures.map(String), ...current.providerErrors],
        passed: Object.values(conditions).every(Boolean) };
      results.push({ passed: result.passed, trace: sanitizeSensitiveValueWithKnownValues(result, { ...result, rawResponses }) });
      await writeFile(join(root, 'results.json'), JSON.stringify(results.map(({ trace }) => trace), null, 2));
      console.log(JSON.stringify({ evaluationDirectory: root, scenario: scenario.name, conditions, passed: result.passed }));
      assert(conditions.providerSucceeded, `Director turn failed: ${scenario.name}`);
    } finally { await dispatcher.control({ kind: 'stop' }); }
  }
  assert(results.every((result) => result.passed === true), 'Director selection comparison did not meet its conditions');
} catch (error) {
  await writeFile(join(root, 'failure.json'), JSON.stringify({ provider: providerType, model, scenario: currentScenario,
    error: sanitizeSensitiveText(String(error)) }, null, 2));
  throw new Error(`Director selection evaluation failed; see ${root}`);
} finally {
  provider.setup = originalSetup;
  restoreTaktEnv(savedEnvironment);
  invalidateGlobalConfigCache(); invalidateAllResolvedConfigCache();
}
