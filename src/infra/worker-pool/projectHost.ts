import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { getErrorMessage } from '../../shared/utils/error.js';
import { spawnManagedProcess } from '../../shared/utils/spawn.js';
import { PROJECT_REQUEST_TIMEOUT_MS, PROJECT_SUMMARY_REFRESH_TIMEOUT_MS, ProjectReplySchema,
  type ProjectReply, type ProjectRequest, type ProjectSummaryRefresh } from '../../core/worker-pool/projectProtocol.js';
import type { PendingTaskReason, ProjectClaimRetry, ProjectStartResult, ProjectWaitingResult, ProjectWork, WorkerProject } from '../../core/worker-pool/types.js';
import { reportDaemonError } from '../daemon/diagnostics.js';
import type { RemoteProjectRequest, RemoteProjectReply } from '../../core/worker-pool/remoteProtocol.js';

interface PendingRequest {
  kind: string;
  sentAt: number;
  resolve(reply: ProjectReply): void;
  reject(error: unknown): void;
}

export class BuiltinProjectHost implements WorkerProject {
  private readonly managed;
  private readonly exited: Promise<void>;
  private readonly pending = new Map<string, PendingRequest>();
  private closing: Promise<void> | undefined;
  private failure: { reason: unknown } | undefined;
  private ended = false;
  private stderr = '';
  private readonly stderrDecoder = new StringDecoder('utf8');
  private stderrDecoderEnded = false;

  constructor(private readonly cwd: string, configDirectory: string, private readonly finished: (taskName?: string) => void, remoteEnabled = false) {
    // Source execution uses the repository's installed tsx ESM loader; packaged execution needs no loader.
    const sourceLoader = import.meta.url.endsWith('.ts')
      ? ` --import ${JSON.stringify(new URL('../../../node_modules/tsx/dist/esm/index.mjs', import.meta.url).href)}` : '';
    this.managed = spawnManagedProcess(process.execPath, [fileURLToPath(new URL('../../app/worker-pool-project/index.js', import.meta.url))], {
      cwd, shell: false, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: { ...process.env, TAKT_CONFIG_DIR: configDirectory,
        TAKT_REMOTE_WORKER_POOL: remoteEnabled ? '1' : undefined,
        NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''}${sourceLoader}`,
        TAKT_SLACK_APP_TOKEN: undefined, TAKT_SLACK_BOT_TOKEN: undefined },
    }, undefined);
    this.managed.child.stderr?.on('data', (chunk: Buffer | string) => {
      this.appendStderr(typeof chunk === 'string' ? chunk : this.stderrDecoder.write(chunk));
    });
    this.managed.child.stderr?.once('end', () => this.finishStderr());
    // `waitForExit()` resolves on the leader's `exit`; stderr can still receive
    // bytes after that, so finalize the decoder on EOF/`close` instead.
    this.managed.child.once('close', () => this.finishStderr());
    this.exited = this.managed.waitForExit().then(async (exit) => {
      const describeExit = () => new Error(`Builtin worker process exited (code=${exit.code}, signal=${exit.signal}): ${this.stderr}`);
      if (exit.code !== 0 || this.closing === undefined) this.recordFailure(describeExit());
      try { await this.managed.terminate(); }
      finally {
        const failure = describeExit();
        if (exit.code !== 0) this.report(failure);
        this.end(failure);
      }
    }, async (error: unknown) => {
      this.recordFailure(error);
      try { if (this.managed.child.pid !== undefined) await this.managed.terminate(); }
      finally { this.end(error); }
    });
    void this.exited.catch((error: unknown) => {
      if (this.closing === undefined) this.reportCleanupFailure(error);
    });
    this.managed.child.on('message', (value: unknown) => {
      if (this.failure !== undefined || this.ended) return;
      try {
        const reply = ProjectReplySchema.parse(value);
        if (reply.kind === 'finished') { this.finished(reply.taskName); return; }
        const request = this.pending.get(reply.id);
        if (request === undefined) return;
        this.pending.delete(reply.id);
        if (reply.kind === 'error') request.reject(new Error(reply.message));
        else request.resolve(reply);
      } catch (error) { this.closeAfterFailure(error); }
    });
    this.managed.child.on('disconnect', () => {
      if (this.closing === undefined) this.closeAfterFailure(new Error('Builtin worker IPC disconnected'));
    });
  }

  private appendStderr(text: string): void {
    this.stderr = (this.stderr + text).slice(-8_192);
  }

  private finishStderr(): void {
    if (this.stderrDecoderEnded) return;
    this.stderrDecoderEnded = true;
    this.appendStderr(this.stderrDecoder.end());
  }

  private report(error: unknown): void {
    reportDaemonError(error);
  }

  private get workerDescription(): string {
    return `cwd=${JSON.stringify(this.cwd)}, pid=${this.managed.child.pid}`;
  }

  private reportCleanupFailure(error: unknown): void {
    this.report(new Error(`Builtin worker cleanup failed (${this.workerDescription}): ${getErrorMessage(error)}`));
  }

  private recordFailure(reason: unknown): void {
    if (this.failure !== undefined || this.ended) return;
    this.failure = { reason };
    if (this.pending.size === 0) this.report(new Error(`Builtin worker failed (${this.workerDescription}): ${getErrorMessage(reason)}`));
    const failedAt = performance.now();
    for (const request of this.pending.values()) {
      const elapsedMs = Math.round(failedAt - request.sentAt);
      this.report(new Error(`Builtin worker ${request.kind} request failed (${this.workerDescription}, elapsedMs=${elapsedMs}): ${getErrorMessage(reason)}`));
    }
  }

  private closeAfterFailure(reason: unknown): void {
    this.recordFailure(reason);
    void this.close();
  }

  private end(error: unknown): void {
    if (this.ended) return;
    this.ended = true;
    const reason = this.failure === undefined ? error : this.failure.reason;
    for (const request of this.pending.values()) request.reject(reason);
    this.pending.clear();
    this.finished();
  }

  private async request(request: ProjectRequest): Promise<ProjectReply> {
    if (this.closing !== undefined || this.failure !== undefined || this.ended) throw new Error('Builtin worker process is closed');
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<ProjectReply>((resolve, reject) => {
        const failRequest = (error: unknown): void => {
          if (this.pending.has(request.id)) this.closeAfterFailure(error);
        };
        const kind = request.kind === 'remote' ? `remote/${request.request.kind}` : request.kind;
        this.pending.set(request.id, { kind, sentAt: performance.now(), resolve, reject });
        const timeout = 'deadlineAt' in request ? Math.max(0, request.deadlineAt - Date.now()) : PROJECT_REQUEST_TIMEOUT_MS;
        timer = setTimeout(() => failRequest(new Error('Builtin worker request timed out')), timeout);
        try {
          this.managed.child.send(request, (error: Error | null) => {
            if (error !== null) failRequest(error);
          });
        } catch (error) { failRequest(error); }
      });
    } finally { clearTimeout(timer); this.pending.delete(request.id); }
  }

  async inspect(): Promise<ProjectWork | ProjectClaimRetry> {
    const reply = await this.request({ kind: 'inspect', id: randomUUID() });
    if (reply.kind === 'claim_retry') return { kind: reply.kind, retryAt: reply.retryAt };
    if (reply.kind !== 'snapshot') throw new Error('Unexpected builtin worker inspection reply');
    return reply.work;
  }

  async setWaitingReasons(reasons: readonly PendingTaskReason[]): Promise<ProjectWaitingResult> {
    const reply = await this.request({ kind: 'waiting', id: randomUUID(), reasons: [...reasons] });
    if (reply.kind === 'claim_retry') return { kind: reply.kind, retryAt: reply.retryAt };
    if (reply.kind !== 'updated') throw new Error('Unexpected builtin worker waiting reply');
    return { kind: 'updated' };
  }

  async start(taskName: string, workerName: string): Promise<ProjectStartResult> {
    const reply = await this.request({ kind: 'start', id: randomUUID(), deadlineAt: Date.now() + PROJECT_REQUEST_TIMEOUT_MS, taskName, workerName });
    if (reply.kind !== 'started') throw new Error('Unexpected builtin worker start reply');
    return reply.result;
  }

  async remote(request: RemoteProjectRequest): Promise<RemoteProjectReply> {
    const reply = await this.request({ kind: 'remote', id: randomUUID(), deadlineAt: Date.now() + PROJECT_REQUEST_TIMEOUT_MS, request });
    if (reply.kind !== 'remote') throw new Error('Unexpected remote worker project reply');
    return reply.result;
  }

  async refreshPrSummary(observation: ProjectSummaryRefresh): Promise<void> {
    const reply = await this.request({ kind: 'refresh_pr_summary', id: randomUUID(),
      deadlineAt: Date.now() + PROJECT_SUMMARY_REFRESH_TIMEOUT_MS, observation });
    if (reply.kind !== 'pr_summary_processed') throw new Error('Unexpected PR summary reply');
  }

  close(): Promise<void> {
    if (this.closing !== undefined) return this.closing;
    this.closing = Promise.resolve().then(async () => {
      if (!this.ended && this.managed.child.connected) this.managed.child.send({ kind: 'shutdown', id: randomUUID() }, () => {});
      let timer: ReturnType<typeof setTimeout> | undefined;
      try { await Promise.race([this.exited, new Promise<void>((resolve) => { timer = setTimeout(resolve, 5_000); })]); }
      finally { clearTimeout(timer); }
      if (this.managed.child.pid !== undefined) await this.managed.terminate();
      await this.exited;
    }).catch((error: unknown) => {
      this.end(error);
      throw error;
    });
    void this.closing.catch((error: unknown) => this.reportCleanupFailure(error));
    return this.closing;
  }
}
