import { createHash } from 'node:crypto';
import { DaemonEpicFiles } from '../../infra/daemon/epicFiles.js';
import { join } from 'node:path';
import { z } from 'zod/v4';
import { conversationId } from '../../infra/conversations/identity.js';
import type { InquiryNotice } from '../../core/daemon/messages.js';
import { readPrivateFile } from '../../infra/daemon/privateFile.js';
import { AsyncProcess } from '../../infra/daemon/process.js';
import type { DaemonWatchSource } from './watchers/index.js';
import type { RunWatchTarget, LaunchWatchTarget } from './watchers/checks.js';
import type { PullRequestWatchTarget } from './watchers/pullRequests.js';
import type { DirectoryWatchTarget } from './watchers/directories.js';
import type { WatchObservations } from './watchers/observations.js';
import { listWatchEntries } from './watchers/files.js';
import { readWatchGoal, readWatchGoals, readWatchInquiries, readWatchTasks, type WatchTask } from './watchers/state.js';
import { DaemonConversations } from './conversationState.js';
import type { DaemonProjectRoute } from './projects.js';
import { projectKey, routeAssignment } from './routing.js';
import { globalDaemonConfiguration, readDaemonConfiguration } from './configuration.js';
import { DaemonPersistedFiles, type DaemonInquiryOwner } from '../../infra/daemon/persistedFiles.js';
import type { ManagerPatrolTarget } from './patrols.js';
import { WatchGoalReader } from './watchers/goalReader.js';
import type { GoalQuestion } from '../../infra/goals/schema.js';
import { publishPendingGoalAnswers, publishPendingInquiryAnswers, type PendingGoalAnswer } from './pendingInquiryAnswers.js';
import type { DirectorInquiryReminders } from './directorInquiryReminders.js';
import { isGoalFinished, isGoalPatrolCandidate } from '../../infra/goals/activity.js';
import type { DaemonIngress } from '../../core/daemon/ports.js';
import { publishGoalRevisions } from '../director/goalRevision.js';

const digest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** 保存ファイルから観測対象を組み立てる。 */
export class FileDaemonWatchSource implements DaemonWatchSource {
  async close(): Promise<void> { await this.goalReader.close(); }
  private readonly inquiriesSeen = new Map<string, string>();
  private readonly epicFiles: DaemonEpicFiles;
  private inquiriesInitialized = false;
  constructor(private readonly conversations: DaemonConversations,
    private readonly publish: (notice: InquiryNotice) => Promise<void>, private readonly onError: (error: unknown) => void,
    private readonly stateChanges?: WatchObservations,
    private readonly publishAnswer?: (owner: DaemonInquiryOwner, question: GoalQuestion) => Promise<void>,
    private readonly goalReader: WatchGoalReader = new WatchGoalReader(),
    private readonly revisionIngress?: Pick<DaemonIngress, 'accept'>,
    private readonly inquiryReminders?: DirectorInquiryReminders) {
    this.epicFiles = new DaemonEpicFiles(conversations.routing.directory);
  }

  private async *projects(routes?: readonly DaemonProjectRoute[]) {
    for (const route of routes ?? await this.conversations.routing.routes()) {
      const assignment = routeAssignment(route);
      await this.conversations.ensure(assignment);
      yield { ...route, conversationId: conversationId(assignment) };
    }
  }

  async hasWork(files: DaemonPersistedFiles): Promise<boolean> {
    for await (const project of this.projects()) {
      let goalReadFailed = false;
      for await (const goal of readWatchGoals(project.repositoryDirectory, (error) => {
        goalReadFailed = true;
        this.onError(error);
      }, this.goalReader)) {
        if (goal.revisionPublicationPending === true || !isGoalFinished(goal)) return true;
      }
      // 読取失敗ではゴールの終了を確認できないため、daemon を維持する。
      if (goalReadFailed) return true;
      if ((await listWatchEntries(await files.inboxDirectory(project.repositoryDirectory))).some((entry) => entry.isFile() && entry.name.endsWith('.json'))) return true;
      try {
        if ((await readWatchTasks(project.repositoryDirectory)).some((task) => task.status === 'pending' || task.status === 'running')) return true;
      } catch (error) { this.onError(error); }
    }
    for (const assignment of await this.conversations.routing.assignments()) {
      if (assignment.kind === 'daemon') continue;
      if (assignment.kind === 'workspace') {
        try {
          if ((await this.epicFiles.activeIds(assignment.workspaceId)).length > 0) return true;
        } catch (error) { this.onError(error); return true; }
      }
      const owner: DaemonInquiryOwner = assignment.kind === 'workspace'
        ? { kind: 'workspace', workspaceId: assignment.workspaceId }
        : { kind: 'repository', repositoryDirectory: assignment.repositoryDirectory };
      if ((await files.listPendingInquiryAnswerPublications(owner)).length > 0) return true;
    }
    return false;
  }

  async runs(): Promise<readonly RunWatchTarget[]> {
    const targets: RunWatchTarget[] = [];
    for await (const project of this.projects()) {
      try {
        for (const task of await readWatchTasks(project.repositoryDirectory)) {
          if (task.status !== 'running' || task.goal_id === undefined || task.remote_assignment !== undefined) continue;
          targets.push({ targetId: digest([project.repositoryDirectory, task.name]),
            generation: digest([task.run_slug, task.execution_id, task.owner_pid, task.owner_start_time]), conversationId: project.conversationId,
            task: { repositoryDirectory: project.repositoryDirectory, goalId: task.goal_id, taskName: task.name,
              ...(task.run_slug === undefined ? {} : { runSlug: task.run_slug }),
              ...(task.execution_id === undefined ? {} : { executionId: task.execution_id }) },
            owner: task.owner_pid == null ? null : { pid: task.owner_pid, startTime: task.owner_start_time ?? null },
            running: true });
        }
      } catch (error) { this.onError(error); }
    }
    return targets;
  }

  async run(targetId: string): Promise<RunWatchTarget | undefined> { return (await this.runs()).find((target) => target.targetId === targetId); }

  async patrols(): Promise<readonly ManagerPatrolTarget[]> {
    const global = await globalDaemonConfiguration(this.conversations.routing.directory);
    const targets: ManagerPatrolTarget[] = [];
    for (const assignment of await this.conversations.routing.assignments()) {
      if (assignment.kind !== 'workspace') continue;
      try {
        const epicIds = await this.epicFiles.activeIds(assignment.workspaceId);
        if (epicIds.length === 0) continue;
        await this.conversations.ensure(assignment);
        targets.push({ conversationId: conversationId(assignment), workspaceId: assignment.workspaceId, epicIds,
          intervalSeconds: global.manager?.patrol_interval ?? 1800 });
      } catch (error) { this.onError(error); }
    }
    for await (const project of this.projects()) {
      try {
        const config = await readDaemonConfiguration(join(project.repositoryDirectory, '.takt', 'config.yaml'));
        targets.push({ conversationId: project.conversationId, repositoryDirectory: project.repositoryDirectory,
          intervalSeconds: config.manager?.patrol_interval ?? global.manager?.patrol_interval ?? 1800 });
      } catch (error) { this.onError(error); }
    }
    return targets;
  }

  async patrolGoalIds(repositoryDirectory: string): Promise<readonly string[]> {
    const ids: string[] = [];
    // 仕上げタスクを確認できない場合は、従来どおり人のマージ待ちとして扱う。
    let tasks: readonly WatchTask[] = [];
    try { tasks = await readWatchTasks(repositoryDirectory); }
    catch (error) { this.onError(error); }
    for await (const goal of readWatchGoals(repositoryDirectory, this.onError, this.goalReader)) {
      if (isGoalPatrolCandidate(goal, tasks)) ids.push(goal.id);
    }
    return ids;
  }

  async pullRequests(): Promise<readonly PullRequestWatchTarget[]> {
    const targets: PullRequestWatchTarget[] = [];
    for await (const project of this.projects()) {
      try {
        for await (const goal of readWatchGoals(project.repositoryDirectory, this.onError, this.goalReader)) {
          const pending = goal.pullRequest === undefined && goal.status === 'awaiting_merge' ? goal.pendingPullRequestBody : undefined;
          const pullRequest = goal.pullRequest ?? pending;
          if (pullRequest === undefined) continue;
          const { number, url } = pullRequest;
          targets.push({ targetId: digest([project.repositoryDirectory, goal.id]), generation: digest({ number, url }), conversationId: project.conversationId,
            repositoryDirectory: project.repositoryDirectory, goalId: goal.id,
            awaitingMerge: goal.status === 'awaiting_merge', pendingHead: pending?.head,
            paused: goal.executionStatus === 'paused', goalFinished: isGoalFinished(goal),
            number, url, headBranch: goal.branch, baseBranch: goal.integrationBranch });
        }
      } catch (error) { this.onError(error); }
    }
    return targets;
  }

  async inquiries(): Promise<void> {
    const present = new Set<string>();
    const pendingGoalAnswers: PendingGoalAnswer[] = [];
    for await (const notice of this.inquiryNotices()) {
      if (notice.target.goalId !== null && notice.question.answerPublicationPending === true) {
        pendingGoalAnswers.push({ repositoryDirectory: notice.target.repositoryDirectory, goalId: notice.target.goalId, question: notice.question });
      }
      const key = JSON.stringify([notice.conversationId, notice.target, notice.question.id]);
      present.add(key);
      const version = digest(notice.question);
      if (this.inquiriesSeen.get(key) !== version) {
        if (this.inquiriesInitialized) {
          if (notice.target.goalId === null) await this.conversations.ensure(notice.target.owner);
          await this.publish(notice);
        }
        if (notice.target.goalId !== null && (this.inquiriesInitialized || notice.question.status === 'pending')) {
          await this.publish({ ...notice, conversationId: conversationId({ kind: 'daemon' }) });
        }
        this.inquiriesSeen.set(key, version);
      }
      try { await this.inquiryReminders?.observe(notice); }
      catch (error) { this.onError(error); }
    }
    this.inquiriesInitialized = true;
    for (const key of this.inquiriesSeen.keys()) if (!present.has(key)) this.inquiriesSeen.delete(key);
    await this.publishPendingAnswers();
    await publishPendingGoalAnswers(this.conversations.routing.directory, pendingGoalAnswers, this.onError);
  }

  private async publishPendingAnswers(): Promise<void> {
    if (this.publishAnswer === undefined) return;
    const owners = (await this.conversations.routing.assignments()).flatMap((assignment): DaemonInquiryOwner[] => assignment.kind === 'daemon'
      ? [] : [assignment.kind === 'workspace' ? { kind: 'workspace', workspaceId: assignment.workspaceId }
        : { kind: 'repository', repositoryDirectory: assignment.repositoryDirectory }]);
    await publishPendingInquiryAnswers(this.conversations.routing.directory, owners, this.publishAnswer, this.onError);
  }

  private async *inquiryNotices(): AsyncGenerator<InquiryNotice> {
    const { routing } = this.conversations;
    const routes = await routing.routes();
    const routedManagers = new Set<string>();
    for await (const project of this.projects(routes)) {
      routedManagers.add(project.conversationId);
      try {
        for await (const goal of readWatchGoals(project.repositoryDirectory, this.onError, this.goalReader)) {
          if (goal.revisionPublicationPending === true && this.revisionIngress !== undefined) {
            try {
              const saved = await new DaemonPersistedFiles(this.conversations.routing.directory).readGoal(project.repositoryDirectory, goal.id);
              if (saved !== undefined) await publishGoalRevisions(this.conversations.routing.directory, project.repositoryDirectory, saved, this.revisionIngress);
            } catch (error) { this.onError(error); }
          }
          await this.directorChanged(project.conversationId, project.repositoryDirectory, goal.id, { status: goal.status, executionStatus: goal.executionStatus,
            questionRoute: goal.questionRoute,
            blockedNotifications: goal.blockedNotifications,
            pendingQuestions: (goal.questions ?? []).filter((question) => question.status === 'pending').map(({ id, recipient, questionType }) => ({ id, recipient, questionType })),
            pendingInquiries: (goal.questions ?? []).filter((question) => question.status === 'pending' && question.recipient === 'human').map((question) => question.id).sort() },
          isGoalFinished(goal));
          for (const question of goal.questions ?? []) {
            yield { conversationId: project.conversationId, target: { goalId: goal.id, repositoryDirectory: project.repositoryDirectory }, question };
          }
        }
      } catch (error) { this.onError(error); }
    }
    for (const assignment of await routing.assignments(routes)) {
      if (assignment.kind === 'daemon') continue;
      const id = conversationId(assignment);
      const directory = assignment.kind === 'workspace'
        ? join(routing.directory, 'workspaces', assignment.workspaceId, 'inquiries')
        : join(routing.directory, 'projects', projectKey(assignment.repositoryDirectory), 'inquiries');
      const pendingInquiries: string[] = [];
      try {
        for await (const question of readWatchInquiries(directory)) {
          if (question.status === 'pending' && question.recipient === 'human') pendingInquiries.push(question.id);
          yield { conversationId: id, target: { goalId: null, owner: assignment }, question };
        }
      } catch (error) { this.onError(error); }
      if (pendingInquiries.length === 0 || !routedManagers.has(id)) continue;
      const repositories = await routing.display(assignment);
      const repository = repositories.repositoryDirectories[0];
      if (repository !== undefined) await this.directorChanged(id, repository, null, { pendingInquiries: pendingInquiries.sort() });
    }
  }

  private async directorChanged(managerConversationId: string, repositoryDirectory: string, goalId: string | null, state: unknown, settled = false): Promise<void> {
    if (this.stateChanges === undefined) return;
    const scope = goalId === null ? [managerConversationId] : [managerConversationId, repositoryDirectory, goalId];
    const target = { conversationId: conversationId({ kind: 'daemon' }), targetId: digest(scope), generation: digest(state) };
    await this.stateChanges.changed(target, { ...this.stateChanges.evidence(target), kind: 'director_state_changed',
      managerConversationId, repositoryDirectory, goalId, state: JSON.stringify(state) }, settled);
  }

  async launches(): Promise<readonly LaunchWatchTarget[]> {
    const targets: LaunchWatchTarget[] = [];
    const global = await globalDaemonConfiguration(this.conversations.routing.directory);
    for await (const project of this.projects()) {
      try {
        const tasks = await readWatchTasks(project.repositoryDirectory);
        const pending = [];
        for (const task of tasks) {
          if (task.status !== 'pending' || task.goal_id === undefined) continue;
          try {
            const goal = await readWatchGoal(project.repositoryDirectory, task.goal_id, this.goalReader);
            if ((goal.status === 'created' || task.merge_task === true && goal.status === 'awaiting_merge') && goal.executionStatus === 'active') pending.push(task);
          } catch (error) { this.onError(error); }
        }
        if (pending.length === 0) continue;
        const projectConfig = await readDaemonConfiguration(join(project.repositoryDirectory, '.takt', 'config.yaml'));
        const owners = (await listWatchEntries(join(project.repositoryDirectory, '.takt', 'execution.lock'))).filter((entry) => entry.name.startsWith('owner-') && entry.name.endsWith('.json'));
        let owner: LaunchWatchTarget['owner'] = 'absent';
        let launching: boolean | null = false;
        for (const entry of owners) {
          const bytes = await readPrivateFile(join(project.repositoryDirectory, '.takt', 'execution.lock', entry.name), 16 * 1024);
          if (bytes === undefined) { owner = 'unknown'; launching = null; continue; }
          const saved = z.object({ pid: z.number().int().positive(), processIdentity: z.object({ startTime: z.string().min(1) }), state: z.enum(['starting', 'running', 'stopping']) }).parse(JSON.parse(bytes.toString('utf8')) as unknown);
          const observed = await new AsyncProcess().inspect({ pid: saved.pid, startTime: saved.processIdentity.startTime }, { signal: new AbortController().signal, timeoutMs: 5000 });
          owner = observed.kind === 'alive' ? 'present' : observed.kind === 'dead' ? owner : 'unknown';
          launching = observed.kind === 'unknown' ? null : observed.kind === 'alive' && saved.state === 'starting';
        }
        targets.push({ targetId: projectKey(project.repositoryDirectory), generation: digest(pending.map((task) => [task.name, task.created_at])),
          conversationId: project.conversationId, repositoryDirectory: project.repositoryDirectory,
          autoRun: projectConfig.manager?.auto_run ?? global.manager?.auto_run ?? true,
          runnablePending: global.daemon?.builtin_worker?.concurrency !== 0 && pending.some((task) => task.waiting_reason === undefined), owner, launching,
          pendingSince: pending.map((task) => task.created_at).sort()[0]! });
      } catch (error) { this.onError(error); }
    }
    return targets;
  }

  async directories(): Promise<readonly DirectoryWatchTarget[]> {
    const directory = this.conversations.routing.directory;
    const targets: DirectoryWatchTarget[] = [
      { targetId: 'projects', generation: 'registry', conversationId: conversationId({ kind: 'daemon' }), kind: 'projects', directory: join(directory, 'projects') },
      { targetId: 'workspaces', generation: 'registry', conversationId: conversationId({ kind: 'daemon' }), kind: 'workspaces', directory: join(directory, 'workspaces') },
    ];
    for await (const project of this.projects()) {
      targets.push({ targetId: project.repositoryDirectory, generation: 'inbox', conversationId: project.conversationId, kind: 'inbox',
        directory: join(directory, 'manager-inbox', projectKey(project.repositoryDirectory)) });
    }
    return targets;
  }
}
