import { join } from 'node:path';
import { DaemonEpicFiles } from '../../infra/daemon/epicFiles.js';
import { epicVerificationRecovery } from '../../infra/epics/state.js';
import type { EpicSnapshot } from '../../infra/epics/projection.js';
import type { ConversationDisplayGoal, SnapshotItem } from '../manager/conversationPort.js';
import type { ConversationAssignment } from '../../infra/conversations/schema.js';
import { GoalIdSchema, StandaloneInquirySchema, type Goal } from '../../infra/goals/schema.js';
import { DaemonDisplayFiles, readDisplayFile } from '../../infra/daemon/displayFiles.js';
import { getErrorMessage } from '../../shared/utils/error.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitive-text.js';
import { isMissing, listWatchEntries, MAX_WATCH_ENTRIES } from './watchers/files.js';
import type { ManagerAssignment } from '../manager/startupResolution.js';
import type { DaemonProjectRoute } from './projects.js';
import { DaemonRouting, projectKey, routeAssignment } from './routing.js';
import { projectManagerDisplayEvents } from '../manager/savedEvents.js';
import { globalDaemonConfiguration, readDaemonConfiguration } from './configuration.js';
import { readWatchTasks, TASKS_FILE_NAME, type WatchTask } from './watchers/state.js';
import { isGoalAwaitingHumanMerge } from '../../infra/goals/activity.js';
import { conversationId } from '../../infra/conversations/identity.js';
import { DirectorManagerStateStore } from '../../infra/director/managerState.js';
import { watchGoalDirectory } from './watchers/goalPaths.js';
import { currentPreparedGoalPr, isPreparedGoalPrObsolete } from './preparedGoalPrNotice.js';

function readDiagnostic(path: string, error: unknown): SnapshotItem {
  return { kind: 'display_event', event: { id: JSON.stringify(['diagnostic', path]),
    message: `${path}: ${sanitizeSensitiveText(getErrorMessage(error))}` } };
}

function displayGoal(goal: Goal, directory: string, tasks: readonly WatchTask[]): ConversationDisplayGoal {
  return { id: goal.id, objective: goal.objective, status: goal.status, executionStatus: goal.executionStatus,
    repositoryDirectory: directory, awaitingHumanMerge: isGoalAwaitingHumanMerge(goal, tasks) };
}

function hasFailedWork(goal: Goal, tasks: readonly WatchTask[]): boolean {
  const related = tasks.filter((task) => task.goal_id === goal.id);
  if (related.some((task) => task.status === 'pending' || task.status === 'running')) return false;
  const status = related.at(-1)?.status;
  return status === 'failed' || status === 'exceeded' || status === 'pr_failed';
}

function* goalInquiries(goal: Goal, directory: string): Generator<SnapshotItem> {
  for (const question of goal.questions ?? []) {
    if (question.status === 'pending' && question.recipient === 'human') {
      yield { kind: 'inquiry', inquiry: { target: { goalId: goal.id, repositoryDirectory: directory }, question, objective: goal.objective } };
    }
  }
}

export async function* conversationProjection(routing: DaemonRouting, files: DaemonDisplayFiles,
  identity: Exclude<ConversationAssignment, { kind: 'daemon' }>): AsyncGenerator<SnapshotItem & { recordedAt?: string }> {
  let reading = routing.directory;
  try {
    const assignment = await routing.display(identity);
    const global = await globalDaemonConfiguration(routing.directory);
    yield { kind: 'assignment', assignment };
    if (identity.kind === 'workspace') {
      reading = join(routing.directory, 'workspaces', identity.workspaceId, 'epics');
      for await (const epic of new DaemonEpicFiles(routing.directory).list(identity.workspaceId)) {
        const memberProgress: EpicSnapshot['memberProgress'] = [];
        for (const member of epic.members) {
          if (!assignment.repositoryDirectories.includes(member.repositoryDirectory)) continue;
          const goal = await files.goal(join(member.repositoryDirectory, '.takt', 'goals', member.goalId, 'goal.json'));
          if (goal.id !== member.goalId) throw new Error('Epic member identity mismatch');
          memberProgress.push({ ...member, status: goal.status, executionStatus: goal.executionStatus });
        }
        yield { kind: 'epic', epic, memberProgress, recovery: epicVerificationRecovery(epic) };
      }
    }
    for (const directory of assignment.repositoryDirectories) {
      const configuration = await readDaemonConfiguration(join(directory, '.takt', 'config.yaml'));
      const policy = Object.fromEntries((['question', 'awaiting_merge', 'completed', 'progress', 'blocked', 'custom'] as const)
        .map((kind) => [kind, configuration.manager?.notifications?.[kind] ?? global.manager?.notifications?.[kind] ?? true])) as Record<'question' | 'awaiting_merge' | 'completed' | 'progress' | 'blocked' | 'custom', boolean>;
      const root = join(directory, '.takt', 'goals');
      reading = join(directory, '.takt', TASKS_FILE_NAME);
      // 仕上げタスクを確認できない場合は、従来どおり人のマージ待ちとして扱う。
      let tasks: readonly WatchTask[] = [];
      try { tasks = await readWatchTasks(directory); }
      catch (error) {
        yield readDiagnostic(reading, error);
      }
      reading = root;
      for (const entry of await listWatchEntries(root)) {
        if (!entry.isDirectory()) continue;
        reading = join(root, entry.name, 'goal.json');
        let goal;
        try { goal = await files.goal(reading); }
        catch (error) {
          // 列挙のあとに削除されたゴールは、読み取りの失敗ではなく無いものとして扱う。
          if (isMissing(error)) continue;
          throw error;
        }
        if (goal.id !== entry.name) throw new Error('Display goal identity mismatch');
        yield { kind: 'goal', goal: displayGoal(goal, directory, tasks) };
        yield* goalInquiries(goal, directory);
        const dates = new Map((goal.notifications ?? []).map((notice) => [JSON.stringify([directory, goal.id, 'notification', notice.id]), notice.recordedAt]));
        for (const event of projectManagerDisplayEvents(goal, directory, configuration.language ?? global.language ?? 'en', -Infinity, policy)) {
          yield { kind: 'display_event', event, recordedAt: dates.get(event.id) };
        }
      }
    }
    reading = standaloneInquiryDirectory(routing, identity);
    yield* standaloneInquiries(reading, identity);
  } catch (error) {
    yield readDiagnostic(reading, error);
    throw error;
  }
}

function standaloneInquiryDirectory(routing: DaemonRouting, owner: Exclude<ConversationAssignment, { kind: 'daemon' }>) {
  return owner.kind === 'workspace' ? join(routing.directory, 'workspaces', owner.workspaceId, 'inquiries')
    : join(routing.directory, 'projects', projectKey(owner.repositoryDirectory), 'inquiries');
}

async function* standaloneInquiries(root: string, owner: Exclude<ConversationAssignment, { kind: 'daemon' }>): AsyncGenerator<SnapshotItem> {
  for (const entry of await listWatchEntries(root)) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const question = StandaloneInquirySchema.parse(await readDisplayFile(join(root, entry.name)));
    if (`${question.id}.json` !== entry.name) throw new Error('Display inquiry identity mismatch');
    if (question.status === 'pending') yield { kind: 'inquiry', inquiry: { target: { goalId: null, owner }, question } };
  }
}

export async function* directorProjection(routing: DaemonRouting, files: DaemonDisplayFiles): AsyncGenerator<SnapshotItem> {
  const errors: unknown[] = [];
  let routes: readonly DaemonProjectRoute[];
  let assignments: Awaited<ReturnType<DaemonRouting['assignments']>>;
  try {
    routes = await routing.routes((error) => { errors.push(error); });
    assignments = await routing.assignments(routes);
  } catch (error) {
    yield readDiagnostic(routing.directory, error);
    throw error;
  }
  if (errors.length > 0) {
    yield readDiagnostic(routing.directory, new AggregateError(errors, errors.map(getErrorMessage).join('\n')));
  }
  const active = new Map<string, ManagerAssignment>();
  const states = new DirectorManagerStateStore(routing.directory);
  for (const identity of assignments) {
    const id = conversationId(identity);
    try {
      if (await states.isFired(id)) continue;
      if (active.size >= MAX_WATCH_ENTRIES) throw new Error('Director manager list exceeds the display limit');
      const manager = await routing.display(identity);
      if (manager.kind === 'daemon') throw new Error('Expected a manager assignment');
      active.set(id, manager);
      yield { kind: 'director_manager', manager };
    } catch (error) {
      errors.push(error);
      yield readDiagnostic(id, error);
    }
  }
  for (const route of routes) {
    const directory = route.repositoryDirectory;
    const managerId = conversationId(routeAssignment(route));
    const manager = active.get(managerId);
    if (manager === undefined) continue;
    try {
      if (!manager.repositoryDirectories.includes(directory)) throw new Error('Director project is outside the current manager assignment');
      let root: string;
      try { root = await watchGoalDirectory(directory); }
      catch (error) { if (isMissing(error)) continue; throw error; }
      let tasks: readonly WatchTask[] = [];
      try { tasks = await readWatchTasks(directory); }
      catch (error) { yield readDiagnostic(join(directory, '.takt', TASKS_FILE_NAME), error); }
      for (const entry of await listWatchEntries(root)) {
        if (!entry.isDirectory() || !GoalIdSchema.safeParse(entry.name).success) continue;
        const path = join(root, entry.name, 'goal.json');
        try {
          const goal = await files.goal(path);
          if (goal.id !== entry.name) throw new Error('Display goal identity mismatch');
          let preparedPr: Extract<SnapshotItem, { kind: 'director_goal' }>['preparedPr'];
          try {
            const prepared = currentPreparedGoalPr(goal, tasks);
            if (prepared !== undefined && !await isPreparedGoalPrObsolete(routing.directory, directory, goal.id, prepared)) {
              preparedPr = { number: prepared.pr.number, url: prepared.pr.url, head: prepared.head };
            }
          } catch (error) { yield readDiagnostic(path + ' (PR preparation)', error); }
          yield {
            kind: 'director_goal', goal: displayGoal(goal, directory, tasks), managerId,
            ...(hasFailedWork(goal, tasks) ? { needsAttention: true } : {}),
            ...(preparedPr === undefined ? {} : { preparedPr }),
          };
          yield* goalInquiries(goal, directory);
        } catch (error) {
          if (isMissing(error)) continue;
          errors.push(error);
          yield readDiagnostic(path, error);
        }
      }
    } catch (error) {
      errors.push(error);
      yield readDiagnostic(directory, error);
    }
  }
  for (const owner of assignments) {
    if (owner.kind === 'daemon' || !active.has(conversationId(owner))) continue;
    const root = standaloneInquiryDirectory(routing, owner);
    try { yield* standaloneInquiries(root, owner); }
    catch (error) {
      errors.push(error);
      yield readDiagnostic(root, error);
    }
  }
  if (errors.length > 0) throw new AggregateError(errors, 'Cannot read the complete director inventory');
}
