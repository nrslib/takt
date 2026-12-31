import { scheduleWorkerPool, workerPoolAvailability } from '../../core/worker-pool/scheduler.js';
import type { PoolAssignment, PoolWorker, PoolWorkerAdapter, ProjectStartResult, ProjectWork, WorkerProject, WorkerPullPort } from '../../core/worker-pool/types.js';
import type { RemoteTaskRecord } from '../../core/worker-pool/remoteProtocol.js';
import type { WorkerPoolInspection } from '../../core/worker-pool/inspection.js';

interface WorkerProjectFactory {
  create(cwd: string, finished: (taskName?: string) => void): WorkerProject;
}

type HostCleanup = { kind: 'closed' } | { kind: 'failed'; error: unknown };
type RemoteProjectSnapshot = { projectId: string; kind: 'observed'; records: RemoteTaskRecord[] }
  | { projectId: string; kind: 'quarantined' | 'missing' };
const MAX_RETIRING_HOSTS_PER_PROJECT = 2;

export class TaskDispatcher implements WorkerPullPort {
  private readonly hosts = new Map<string, WorkerProject>();
  private readonly retiringHosts = new Map<WorkerProject, { projectId: string; cleanup: Promise<HostCleanup> }>();
  private readonly work = new Map<string, ProjectWork>();
  private readonly active = new Map<string, PoolAssignment & { ciState?: 'waiting' | 'resuming' }>();
  private pausedForRestart = false;
  private running: Promise<void> | undefined;
  private closing: Promise<void> | undefined;
  private remoteWorkers: readonly PoolWorker[] = [];
  private projectsToInspect: readonly string[] = [];

  constructor(private readonly input: {
    projects(): Promise<readonly string[]>;
    factory: WorkerProjectFactory;
    workers: readonly PoolWorkerAdapter[];
    wake(): void;
    onError(error: unknown): void;
  }) {}

  get activeTaskCount(): number { return [...this.active.values()].filter((entry) => !entry.retryReservation).length; }

  // Keep ownership during CI polling so idle shutdown and restart cannot interrupt a live run.
  private slotAssignments(): PoolAssignment[] {
    return [...this.active.values()].filter(entry => entry.ciState !== 'waiting');
  }

  tryPauseForRestart(): boolean {
    if (this.pausedForRestart || this.closing !== undefined || this.running !== undefined
      || this.retiringHosts.size > 0 || this.activeTaskCount > 0) return false;
    this.pausedForRestart = true;
    return true;
  }

  project(projectId: string): WorkerProject | undefined { return this.hosts.get(projectId); }

  hasProjectSnapshot(projectId: string): boolean { return this.work.has(projectId); }

  hasCompleteSnapshot(): boolean { return this.projectsToInspect.every((projectId) => this.hasProjectSnapshot(projectId)); }

  isProjectQuarantined(projectId: string): boolean {
    return this.retiringHostCount(projectId) !== 0;
  }

  setRemoteWorkers(workers: readonly PoolWorker[]): void { this.remoteWorkers = workers.map((worker) => ({ ...worker })); }

  inspectWorkers(remote: readonly WorkerPoolInspection['workers'][number][]): WorkerPoolInspection {
    return {
      workers: [
        ...this.input.workers.map(({ worker }) => ({ name: worker.name, kind: worker.kind, status: 'ready' as const })),
        ...remote,
      ],
      assignments: this.slotAssignments().filter((entry) => !entry.retryReservation)
        .map(({ projectId, taskName, workerName, registrationGeneration }) => ({ projectId, taskName, workerName, registrationGeneration })),
    };
  }

  remoteSnapshots(): RemoteProjectSnapshot[] {
    return this.projectsToInspect.map((projectId) => {
      const work = this.work.get(projectId);
      return work === undefined
        ? { projectId, kind: this.isProjectQuarantined(projectId) ? 'quarantined' : 'missing' }
        : { projectId, kind: 'observed', records: structuredClone(work.remoteRecords ?? []) };
    });
  }

  release(assignment: PoolAssignment): void {
    this.active.delete(JSON.stringify([assignment.projectId, assignment.taskName]));
    this.input.wake();
  }

  private releaseLocalProject(projectId: string): void {
    const previous = this.active.size;
    for (const [key, assignment] of this.active) {
      if (assignment.projectId === projectId && this.input.workers.some((adapter) =>
        adapter.worker.name === assignment.workerName && adapter.worker.kind === 'builtin')) this.active.delete(key);
    }
    if (this.active.size !== previous) this.input.wake();
  }

  private retiringHostCount(projectId: string): number {
    let count = 0;
    for (const entry of this.retiringHosts.values()) {
      if (entry.projectId === projectId) count++;
    }
    return count;
  }

  private retireProjectHost(projectId: string): Promise<HostCleanup> | undefined {
    const host = this.hosts.get(projectId);
    if (host === undefined) return undefined;
    // A replacement can inspect persisted assignments, but cannot reserve work during retirement.
    const ownsLocalAssignments = !this.isProjectQuarantined(projectId);
    this.hosts.delete(projectId);
    this.work.delete(projectId);
    const cleanup = Promise.resolve().then(() => host.close()).then<HostCleanup, HostCleanup>(
      () => {
        this.retiringHosts.delete(host);
        if (ownsLocalAssignments) this.releaseLocalProject(projectId);
        return { kind: 'closed' };
      },
      (error: unknown) => {
        // close() retains its result. Keep the host and its reservations without proof that the tree stopped.
        this.input.onError(error);
        return { kind: 'failed', error };
      },
    );
    this.retiringHosts.set(host, { projectId, cleanup });
    return cleanup;
  }

  // All adapters reserve through this synchronous boundary before transferring a task to an executor.
  pull(workerName: string): PoolAssignment | undefined {
    if (this.pausedForRestart || this.closing !== undefined) return undefined;
    const worker = [...this.input.workers.map((adapter) => adapter.worker), ...this.remoteWorkers].find((worker) => worker.name === workerName);
    if (worker === undefined) throw new Error(`Unknown worker: ${workerName}`);
    const assignment = scheduleWorkerPool({ workers: [...this.input.workers.map((adapter) => adapter.worker), ...this.remoteWorkers], requestedWorker: worker.name,
      projects: [...this.work].map(([projectId, work]) => ({ projectId, concurrency: work.concurrency })),
      pendingTasks: [...this.work].flatMap(([projectId, work]) => work.available && !this.isProjectQuarantined(projectId)
        ? work.tasks.map((task) => ({ ...task, projectId })) : []), activeAssignments: this.slotAssignments(),
    })[0];
    if (assignment !== undefined) {
      const key = JSON.stringify([assignment.projectId, assignment.taskName]);
      // A delayed inspection can still list a task whose completion already removed its reservation.
      this.active.set(key, this.active.get(key)?.ciState === 'waiting' ? { ...assignment, ciState: 'resuming' } : assignment);
    }
    return assignment;
  }

  decline(assignment: PoolAssignment, result: ProjectStartResult): void {
    const key = JSON.stringify([assignment.projectId, assignment.taskName]);
    const work = this.work.get(assignment.projectId);
    if (this.active.get(key)?.ciState === 'resuming') {
      this.active.set(key, { ...assignment, ciState: 'waiting' });
    } else this.active.delete(key);
    if (work !== undefined) work.available = false;
    if (result.kind === 'preparation_failed') this.input.onError(new Error(result.message));
  }

  async hostFailed(projectId: string, error: unknown): Promise<void> {
    this.input.onError(error);
    await this.retireProjectHost(projectId);
  }

  dispatch(): Promise<void> {
    if (this.pausedForRestart || this.closing !== undefined) return Promise.resolve();
    return this.running ??= this.dispatchAvailable(true).finally(() => { this.running = undefined; });
  }

  restore(): Promise<void> {
    if (this.pausedForRestart || this.closing !== undefined) return Promise.resolve();
    return this.running ??= this.dispatchAvailable(false).finally(() => { this.running = undefined; });
  }

  private async dispatchAvailable(startWorkers: boolean): Promise<void> {
    const directories = await this.input.projects();
    this.projectsToInspect = [...directories];
    if (this.closing !== undefined) return;
    this.work.clear();
    for (const cwd of this.hosts.keys()) {
      if (directories.includes(cwd)) continue;
      await this.retireProjectHost(cwd);
    }
    for (const cwd of directories) {
      if (this.closing !== undefined) return;
      let host = this.hosts.get(cwd);
      try {
        if (host === undefined) {
          // Allow one replacement to inspect persisted state while the original host's cleanup is unconfirmed.
          if (this.retiringHostCount(cwd) >= MAX_RETIRING_HOSTS_PER_PROJECT) continue;
          host = this.input.factory.create(cwd, (taskName) => {
            if (this.hosts.get(cwd) !== host) return;
            if (taskName === undefined) {
              void this.retireProjectHost(cwd);
            } else {
              this.active.delete(JSON.stringify([cwd, taskName]));
              const work = this.work.get(cwd);
              if (work !== undefined) work.tasks = work.tasks.filter((task) => task.taskName !== taskName);
              this.input.wake();
            }
          });
          this.hosts.set(cwd, host);
        }
        const work = await host.inspect();
        if (this.hosts.get(cwd) === host && !('kind' in work)) {
          this.work.set(cwd, { ...work, tasks: [...work.tasks] });
          for (const [key, assignment] of this.active) {
            if (assignment.projectId !== cwd) continue;
            if (assignment.retryReservation) this.active.delete(key);
            else if (this.input.workers.some(adapter => adapter.worker.name === assignment.workerName
              && adapter.worker.kind === 'builtin')) {
              this.active.set(key, { ...assignment, ciState: work.ciWaiting?.includes(assignment.taskName) ? 'waiting' : undefined });
            }
          }
          for (const record of work.remoteRecords ?? []) {
            const assignment = record.assignment;
            const key = JSON.stringify([assignment.projectId, assignment.taskName]);
            if (record.status === 'running' || assignment.retryReservation) this.active.set(key, {
              projectId: assignment.projectId, taskName: assignment.taskName, workerName: assignment.workerName,
              retryReservation: record.status !== 'running',
              registrationGeneration: assignment.registrationGeneration,
            });
            else if (this.active.get(key)?.workerName === assignment.workerName) this.active.delete(key);
          }
        }
      } catch (error) { await this.hostFailed(cwd, error); }
    }
    if (this.closing !== undefined || !startWorkers) return;
    for (const adapter of this.input.workers) await adapter.dispatch(this);
    for (const [cwd, work] of this.work) {
      if (this.closing !== undefined) return;
      if (this.isProjectQuarantined(cwd)) continue;
      try {
        const result = await this.hosts.get(cwd)?.setWaitingReasons(work.tasks.map((task) => ({ taskName: task.taskName,
          reason: workerPoolAvailability({ ...task, projectId: cwd }, { projectId: cwd, concurrency: work.concurrency },
            [...this.input.workers.map((adapter) => adapter.worker), ...this.remoteWorkers], this.slotAssignments()).reason,
        })));
        if (result?.kind === 'claim_retry') this.work.delete(cwd);
      } catch (error) { await this.hostFailed(cwd, error); }
    }
  }

  close(): Promise<void> {
    return this.closing ??= (async () => {
      for (const cwd of this.hosts.keys()) void this.retireProjectHost(cwd);
      await this.running;
      const results = await Promise.all([...this.retiringHosts.values()].map((entry) => entry.cleanup));
      const errors = results.flatMap((result) => result.kind === 'failed' ? [result.error] : []);
      if (errors.length > 0) throw new AggregateError(errors, 'Worker pool shutdown failed');
      this.hosts.clear(); this.work.clear(); this.active.clear();
    })();
  }
}
