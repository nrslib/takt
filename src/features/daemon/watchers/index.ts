import { MAX_WATCH_ENTRIES } from './files.js';
import type { CommandPort, ProcessPort } from '../../../core/daemon/io.js';
import type { DaemonIngress, DaemonResources } from '../../../core/daemon/ports.js';
import type { ProjectSummaryRefresh } from '../../../core/worker-pool/projectProtocol.js';
import { WatchChecks, type LaunchWatchTarget, type RunWatchTarget } from './checks.js';
import { startDirectoryWatcher, type DirectoryWatchTarget, type WatchFileChange } from './directories.js';
import { startWatchLoop, WATCH_INTERVALS, type WatchLoop } from './loop.js';
import { WatchObservations, type WatchRecordStore, type WatchTarget } from './observations.js';
import { observePullRequest, type PullRequestWatchTarget } from './pullRequests.js';

/** 観測対象を取得する。1回の観測件数はループ側で区切る。 */
export interface DaemonWatchSource {
  runs(): Promise<readonly RunWatchTarget[]>;
  run(targetId: string): Promise<RunWatchTarget | undefined>;
  pullRequests(): Promise<readonly PullRequestWatchTarget[]>;
  inquiries(): Promise<void>;
  launches(): Promise<readonly LaunchWatchTarget[]>;
  directories(): Promise<readonly DirectoryWatchTarget[]>;
}

type RefreshPrSummary = (repositoryDirectory: string, observation: ProjectSummaryRefresh, signal: AbortSignal) => Promise<void>;

function createPrSummaryQueue(refresh: RefreshPrSummary, onError: (target: WatchTarget, error: unknown) => void) {
  const controller = new AbortController();
  const pending = new Map<string, { target: PullRequestWatchTarget; observation: ProjectSummaryRefresh; version: string }>();
  let refreshing: { targetId: string; version: string } | undefined;
  let running: Promise<void> | undefined;

  async function run(): Promise<void> {
    try {
      for (const [targetId, { target, observation, version }] of pending) {
        if (controller.signal.aborted) break;
        pending.delete(targetId);
        refreshing = { targetId, version };
        try { await refresh(target.repositoryDirectory, observation, controller.signal); }
        catch (error) { if (!controller.signal.aborted) onError(target, error); }
      }
    } finally {
      refreshing = undefined;
      running = undefined;
    }
  }

  return {
    observe(target: PullRequestWatchTarget, head: string | undefined): void {
      if (controller.signal.aborted) return;
      if (head === undefined) {
        pending.delete(target.targetId);
        return;
      }
      const { targetId, conversationId: managerId, goalId, number, url, headBranch, baseBranch } = target;
      const version = JSON.stringify([managerId, number, url, headBranch, baseBranch, head]);
      if (refreshing?.targetId === targetId && refreshing.version === version) {
        pending.delete(targetId);
        return;
      }
      pending.set(targetId, { target, observation: { managerId, goalId, number, url, headBranch, baseBranch, head }, version });
      running ??= Promise.resolve().then(run);
    },
    async drain() { await running; },
    async close() {
      controller.abort();
      pending.clear();
      await running;
    },
  };
}

export interface DaemonWatchers extends DaemonResources {
  changed(): void;
  drain(): Promise<void>;
}

/** runDaemon の最終組立から開始し、DaemonResources.close で全観測・受付の完了を待つ。 */
export function startDaemonWatchers(dependencies: {
  configDirectory: string;
  source: DaemonWatchSource;
  processes: Pick<ProcessPort, 'inspect'>;
  commands: CommandPort;
  records: WatchRecordStore;
  ingress: Pick<DaemonIngress, 'accept'>;
  refreshPrSummary: RefreshPrSummary;
  filesChanged(change: WatchFileChange): Promise<void>;
  now(): number;
  onError(target: WatchTarget | null, error: unknown): void;
}): DaemonWatchers {
  const observations = new WatchObservations(dependencies.records, dependencies.ingress, dependencies.now);
  const loops: WatchLoop[] = [];
  const summaries = createPrSummaryQueue(dependencies.refreshPrSummary, dependencies.onError);
  const register = <T extends WatchTarget>(scope: 'process' | 'pr' | 'launch', interval: number, read: () => Promise<readonly T[]>,
    observe: (checks: WatchChecks, target: T, signal: AbortSignal) => Promise<void>): void => {
    const checks = new WatchChecks(observations, dependencies.now, dependencies.onError, scope);
    let offset = 0;
    loops.push(startWatchLoop(interval, async (signal) => {
      const targets = await read();
      checks.retain(targets);
      if (offset >= targets.length) offset = 0;
      const page = targets.slice(offset, offset + MAX_WATCH_ENTRIES);
      offset += page.length;
      for (const target of page) {
        signal.throwIfAborted();
        await observe(checks, target, signal);
      }
    }, (error) => dependencies.onError(null, error)));
  };
  register('process', WATCH_INTERVALS.process, () => dependencies.source.runs(), (checks, target, signal) =>
    checks.check(target, () => checks.process(target, dependencies.processes,
      { signal, timeoutMs: WATCH_INTERVALS.process }, () => dependencies.source.run(target.targetId))));
  // Keep history observation from occupying the notification loop's polling slots.
  const awaitsMergeNotification = (target: PullRequestWatchTarget) => target.awaitingMerge && !target.paused && !target.goalFinished;
  const observePr = (checks: WatchChecks, target: PullRequestWatchTarget, signal: AbortSignal) => checks.check(target, async () => {
    const head = await observePullRequest(target, dependencies.commands, observations,
      { signal, timeoutMs: WATCH_INTERVALS.long }, dependencies.configDirectory);
    if (!signal.aborted) summaries.observe(target, head);
  }, !target.paused && !target.goalFinished);
  let prTargets: Promise<readonly PullRequestWatchTarget[]> | undefined;
  const readPrTargets = () => prTargets ??= dependencies.source.pullRequests().finally(() => { prTargets = undefined; });
  for (const notify of [true, false]) {
    register('pr', WATCH_INTERVALS.long, async () =>
      (await readPrTargets()).filter((target) => awaitsMergeNotification(target) === notify), observePr);
  }
  loops.push(startWatchLoop(WATCH_INTERVALS.files, () => dependencies.source.inquiries(),
    (error) => dependencies.onError(null, error)));
  register('launch', WATCH_INTERVALS.launch, () => dependencies.source.launches(), (checks, target) =>
    checks.check(target, () => checks.launch(target)));
  loops.push(startDirectoryWatcher({ targets: () => dependencies.source.directories(), changed: dependencies.filesChanged,
    onError: (error) => dependencies.onError(null, error) }));
  return {
    changed() { for (const loop of loops) loop.wake(); },
    async drain() {
      await Promise.all(loops.map((loop) => loop.drain()));
      await summaries.drain();
    },
    async close() {
      const results = await Promise.allSettled([summaries.close(), ...loops.map((loop) => loop.close())]);
      const errors = results.flatMap((result) => result.status === 'rejected' ? [result.reason as unknown] : []);
      if (errors.length > 0) throw new AggregateError(errors, 'Cannot close daemon watchers');
    },
  };
}
