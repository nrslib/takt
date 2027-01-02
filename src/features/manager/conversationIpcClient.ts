import type { WebConversationHistory } from '../../shared/conversations/history.js';
import { getGlobalConfigDir } from '../../infra/config/paths.js';
import { resolveGitRepositoryDirectory } from '../../infra/task/repositoryDirectory.js';
import { resolveCurrentManagerAssignment } from './assignment.js';
import { managerImageDirectory, readTemporaryManagerImage } from './imageAttachments.js';
import { writeNewPrivateFile } from '../../infra/daemon/privateFile.js';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Socket } from 'node:net';
import { DAEMON_SAVE_WAIT_MS } from '../../core/daemon/io.js';
import type { WebOperation } from '../../core/daemon/webOperation.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod/v4';
import { resolveDaemonConfigDirectory } from '../../infra/daemon/ipcEndpoint.js';
import type { ConversationAssignment } from '../../infra/conversations/schema.js';
import { ConversationFrameDecoder, encodeConversationFrame, MAX_CONVERSATION_FRAME_BYTES } from '../daemon/conversationFrames.js';
import { conversationFeatures } from '../daemon/conversationReadiness.js';
import { globalDaemonConfiguration } from '../daemon/configuration.js';
import { getLabel } from '../../shared/i18n/index.js';
import { UNSUPPORTED_GOAL_PROPOSAL_REQUEST } from '../../shared/conversations/goal-proposal-error.js';
import { ensureDaemon } from '../daemon/lifecycle.js';
import { createTuiConversationPort } from './tuiConversationPort.js';
import type { ConversationCommand, ConversationOpen, ConversationPort, ConversationState, PortOutput, Submission } from './conversationPort.js';
import { snapshotItemKey, orderSnapshotItems, type SnapshotDisplayItem } from './snapshotChanges.js';
import { ConversationReadMetadataSchema, ConversationTransferReceiver } from './conversationTransferReceiver.js';
import type { AssistantCliOverrides } from '../../core/config/provider-resolution.js';
import { WorkerPoolInspectionSchema, type WorkerPoolInspection } from '../../core/worker-pool/inspection.js';
import type { ManagerImageAttachmentReference } from '../../shared/types/image-attachments.js';

const responseSchema = z.object({ protocolVersion: z.literal(1), type: z.literal('response'), requestId: z.string(),
  result: z.unknown().optional(), error: z.object({ kind: z.literal('error'), code: z.string(), message: z.string() }).strict().optional() }).strict()
  .refine((response) => Object.hasOwn(response, 'result') !== (response.error !== undefined));
const submissionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('accepted'), operationId: z.uuid(), eventId: z.string().min(1).max(128).optional(), acceptedSequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(), queuedMessageCount: z.number().int().positive().optional(), terminalReplay: z.literal(true).optional() }).strict(),
  z.object({ kind: z.literal('error'), code: z.string(), message: z.string() }).strict(),
]);
const REQUEST_TIMEOUT_MS = 5_000;
// History preparation and the current event read can contend for the event lock separately.
const SNAPSHOT_TIMEOUT_MS = 2 * DAEMON_SAVE_WAIT_MS + REQUEST_TIMEOUT_MS;

function requestTimeoutMs(method: string): number | undefined {
  switch (method) {
    case 'open':
      // A new conversation must be saved before its first snapshot can be read.
      return DAEMON_SAVE_WAIT_MS + SNAPSHOT_TIMEOUT_MS;
    case 'snapshot':
      return SNAPSHOT_TIMEOUT_MS;
    case 'submit':
      // Image validation can acquire a lock before the event is admitted.
      return 2 * DAEMON_SAVE_WAIT_MS + REQUEST_TIMEOUT_MS;
    case 'image_input_directory':
    case 'prepare_image':
      // Image preparation waits for a response or disconnect.
      return undefined;
    default:
      return REQUEST_TIMEOUT_MS;
  }
}

export interface ConversationClientSnapshot {
  connection: 'connecting' | 'connected' | 'disconnected';
  readStatus: 'reading' | 'complete' | 'incomplete';
  state: ConversationState | null;
  items: readonly SnapshotDisplayItem[];
  error: string | null;
}
type Output = Exclude<PortOutput, { kind: 'snapshot' }>;
type Request = { resolve(value: unknown): void; reject(error: Error): void; timer?: ReturnType<typeof setTimeout> };
type ActiveRead = { transferId?: string; response?: Promise<void>; responsePending?: boolean };
type ConversationIpcClientOptions = {
  port?: ConversationPort<ConversationAssignment>;
  reconnect: boolean;
  globalConfigDirectory?: string;
  connectDaemon?: (configDirectory: string) => Promise<Socket>;
  acceptLegacyProposals?: true;
  allowLegacyImageInput?: true;
  webHistory?: WebConversationHistory;
};

export class ConversationIpcClient {
  private socket: Socket | undefined;
  private requests = new Map<string, Request>();
  private imagePreparations: Promise<void> | undefined;
  private imageSubmission: Promise<void> | undefined;
  private listeners = new Set<() => void>();
  private outputs = new Set<(output: Output) => void>();
  private activity: Extract<Output, { kind: 'activity' }> | undefined;
  private receiver: ConversationTransferReceiver | undefined;
  private resolved: ConversationOpen | undefined;
  private configDirectory: string | undefined;
  private attachmentId: string | undefined;
  private closed = false;
  private connecting: Promise<void> | undefined;
  private read: ActiveRead | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private committedItems = new Map<string, SnapshotDisplayItem>();
  private items = new Map<string, SnapshotDisplayItem>();
  private readItems = new Map<string, SnapshotDisplayItem>();
  private removed = new Set<string>();
  private view: ConversationClientSnapshot = { connection: 'connecting', readStatus: 'reading', state: null, items: [], error: null };

  constructor(private readonly assignment: ConversationAssignment, private readonly agentOverrides?: AssistantCliOverrides,
    private readonly options?: ConversationIpcClientOptions) {}

  getSnapshot = (): ConversationClientSnapshot => this.view;
  activityFor(snapshot: ConversationClientSnapshot) {
    const running = snapshot.state?.running;
    const { activity } = this;
    return this.view.connection === 'connected' && running !== undefined && running !== null
      && activity?.operationId === running.operationId && activity.generation === running.generation ? activity.activity : undefined;
  }
  get features() { return this.socket === undefined ? undefined : conversationFeatures(this.socket); }
  get snapshotInProgress(): boolean { return this.read !== undefined; }
  subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  onOutput(listener: (output: Output) => void): () => void {
    this.outputs.add(listener);
    if (this.view.connection === 'connected' && this.activity !== undefined) listener(this.activity);
    return () => { this.outputs.delete(listener); };
  }

  connect(): Promise<void> {
    if (this.closed) return Promise.reject(new Error('Conversation client is closed'));
    if (this.view.connection === 'connected') return Promise.resolve();
    if (this.connecting !== undefined) return this.connecting;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.connecting = this.open().catch((error: unknown) => {
      this.socket?.destroy();
      const failure = error instanceof Error ? error : new Error('Conversation connection failed');
      this.disconnect(failure);
      throw failure;
    }).finally(() => { this.connecting = undefined; });
    return this.connecting;
  }

  async getImageDirectory(): Promise<string> {
    if (this.view.connection !== 'connected' || this.resolved === undefined || this.configDirectory === undefined) throw new Error('Conversation is disconnected');
    return managerImageDirectory(this.resolved.assignment, this.configDirectory);
  }

  async prepareImage(sourcePath: string, signal?: AbortSignal): Promise<ManagerImageAttachmentReference> {
    const { socket, attachmentId } = this;
    if (this.view.connection !== 'connected' || socket === undefined || attachmentId === undefined) {
      throw new Error('Conversation is disconnected');
    }
    signal?.throwIfAborted();
    const handOff = this.options?.allowLegacyImageInput !== true || conversationFeatures(socket)?.imageInputHandoff === true;
    const checkWaiting = () => {
      signal?.throwIfAborted();
      if (this.socket !== socket || this.attachmentId !== attachmentId || socket.destroyed) {
        throw new Error('Conversation is disconnected');
      }
    };
    return new Promise((resolve, reject) => {
      const abortWaiting = () => {
        signal?.removeEventListener('abort', abortWaiting);
        reject(signal?.reason);
      };
      signal?.addEventListener('abort', abortWaiting, { once: true });
      const pending = (this.imagePreparations ?? Promise.resolve()).then(async () => {
        checkWaiting();
        let staged: string | undefined;
        if (handOff) {
          const directory = await this.request('image_input_directory', { attachmentId }, (value) =>
            z.object({ path: z.string().min(1) }).strict().parse(value).path);
          checkWaiting();
          const data = await readTemporaryManagerImage(await this.getImageDirectory(), sourcePath);
          checkWaiting();
          const input = join(directory, randomUUID());
          await writeNewPrivateFile(input, data, signal);
          staged = input;
        }
        let sent = false;
        try {
          checkWaiting();
          signal?.removeEventListener('abort', abortWaiting);
          return await this.request('prepare_image', { attachmentId, sourcePath: staged ?? sourcePath }, (value) => z.object({
            id: z.uuid(), placeholder: z.string().regex(/^\[Image #[1-9]\d*\]$/), path: z.string().min(1),
          }).strict().parse(value), () => { sent = true; });
        } finally {
          if (staged !== undefined && !sent) await rm(staged, { force: true });
        }
      });
      // Cancelling a caller must not let a later request overtake work already sent.
      const queued = pending.finally(() => signal?.removeEventListener('abort', abortWaiting)).then(resolve, reject);
      this.imagePreparations = queued;
      void queued.then(() => {
        if (this.imagePreparations === queued) this.imagePreparations = undefined;
      });
    });
  }

  submit(command: ConversationCommand, onAccepted?: (operationId: string, acceptedSequence?: number) => void,
    webOperation?: WebOperation): Promise<Submission> {
    const sending = this.sendSubmission(command, onAccepted, webOperation);
    if (command.kind === 'message' && (command.imageAttachmentIds?.length ?? 0) > 0) {
      // Image validation holds the daemon's submission slot until admission has finished.
      const image = sending.then(() => undefined, () => undefined);
      this.imageSubmission = image;
      void image.then(() => { if (this.imageSubmission === image) this.imageSubmission = undefined; });
    }
    return sending;
  }

  private async sendSubmission(command: ConversationCommand,
    onAccepted: ((operationId: string, acceptedSequence?: number) => void) | undefined, webOperation: WebOperation | undefined,
  ): Promise<Submission> {
    const { socket, attachmentId, resolved } = this;
    if (this.view.connection !== 'connected' || attachmentId === undefined || resolved === undefined) {
      return { kind: 'error', code: 'unavailable_attachment', message: 'Conversation is disconnected' };
    }
    const unsupported = this.unsupportedGoalProposal(command);
    if (unsupported !== undefined) return unsupported;
    const preparing = this.imagePreparations;
    const submittingImage = this.imageSubmission;
    if (command.kind !== 'abort_turn' && (preparing !== undefined || submittingImage !== undefined)) {
      await Promise.all([preparing, submittingImage]);
      if (this.socket !== socket || this.attachmentId !== attachmentId) {
        return { kind: 'error', code: 'unavailable_attachment', message: 'Conversation is disconnected' };
      }
    }
    const result = await this.request('submit', { attachmentId, speaker: resolved.speaker, command, ...(webOperation === undefined ? {} : { webOperation }) }, (value) => {
      const submission = submissionSchema.parse(value);
      // 後続の result が同じ socket chunk に入っていても、先に要求と対応付ける。
      if (submission.kind === 'accepted') onAccepted?.(submission.operationId, submission.acceptedSequence);
      return submission;
    });
    if (result.kind === 'error' && result.code === 'stale_summary') {
      this.update({ readStatus: 'reading' });
      void this.refresh().catch((error: Error) => this.update({ error: error.message }));
    }
    if (result.kind === 'error' && result.code === 'invalid_assignment') await this.reopen();
    return result;
  }

  unsupportedGoalProposal(command: ConversationCommand): Promise<Extract<Submission, { kind: 'error' }>> | undefined {
    if (command.kind !== 'message' || command.goalProposalRequest === undefined || this.configDirectory === undefined) return undefined;
    if (this.features?.goalProposalRequest === true
      && (command.goalRevisionTarget === undefined || this.features.goalRevisionTarget === true)) return undefined;
    return globalDaemonConfiguration(this.configDirectory).then(({ language = 'en' }) => ({
      kind: 'error', code: UNSUPPORTED_GOAL_PROPOSAL_REQUEST, message: getLabel('director.unsupportedGoalProposalRequest', language),
    }));
  }

  async inspectWorkers(): Promise<WorkerPoolInspection> {
    if (this.view.connection !== 'connected' || this.attachmentId === undefined) throw new Error('Conversation is disconnected');
    return this.request('worker_status', { attachmentId: this.attachmentId }, (value) => WorkerPoolInspectionSchema.parse(value));
  }

  async restartDaemon(): Promise<{ kind: 'accepted' | 'busy' }> {
    if (this.view.connection !== 'connected' || this.attachmentId === undefined) throw new Error('Conversation is disconnected');
    return this.request('restart_daemon', { attachmentId: this.attachmentId },
      (value) => z.object({ kind: z.enum(['accepted', 'busy']) }).strict().parse(value));
  }

  refresh(): Promise<void> {
    if (this.read !== undefined) return this.read.response ?? Promise.resolve();
    if (this.attachmentId === undefined || this.view.connection !== 'connected') return Promise.reject(new Error('Conversation is disconnected'));
    return this.requestRead('snapshot', { attachmentId: this.attachmentId }, (value) => {
      const result = z.object({ read: ConversationReadMetadataSchema }).strict().parse(value);
      this.receiver!.expectRead(result.read);
    });
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.reconnectTimer);
    this.socket?.destroy();
    this.disconnect(new Error('Conversation client closed'));
  }

  private async reopen(): Promise<void> {
    this.socket?.destroy();
    this.disconnect(new Error('Conversation assignment changed'));
    await this.connect();
  }

  private update(change: Partial<ConversationClientSnapshot>): void {
    const previousConnection = this.view.connection;
    this.view = { ...this.view, ...change };
    const running = this.view.state?.running;
    if (this.view.connection === 'disconnected' || running?.operationId !== this.activity?.operationId
      || running?.generation !== this.activity?.generation) this.activity = undefined;
    for (const listener of this.listeners) listener();
    if (previousConnection !== 'connected' && this.view.connection === 'connected' && this.activity !== undefined) {
      for (const listener of this.outputs) listener(this.activity);
    }
  }

  private async open(): Promise<void> {
    this.update({ connection: 'connecting', readStatus: 'reading' });
    const configDirectory = await resolveDaemonConfigDirectory(this.options?.globalConfigDirectory ?? getGlobalConfigDir());
    const port = this.options?.port ?? createTuiConversationPort(configDirectory, { deliver: async () => ({ kind: 'unavailable', reason: 'IPC delivery only' }) });
    const selected = this.options?.port !== undefined || this.assignment.kind === 'daemon' ? this.assignment
      : await resolveCurrentManagerAssignment(this.assignment.kind === 'repository'
        ? { kind: 'repository', repositoryDirectory: await resolveGitRepositoryDirectory(this.assignment.repositoryDirectory) }
        : this.assignment, configDirectory);
    const resolved = await port.resolve(selected);
    if (this.closed) return;
    if (this.resolved?.conversationId !== resolved.conversationId) {
      this.committedItems.clear();
      this.items.clear();
      this.update({ state: null, items: [] });
      this.receiver = new ConversationTransferReceiver(resolved.conversationId, {
        state: (next) => { this.update({ state: next }); },
        item: (item) => {
          const key = snapshotItemKey(item);
          this.readItems.set(key, item);
          this.items.set(key, item);
        },
        remove: (key) => { this.removed.add(key); },
        output: (output) => {
          if (output.kind === 'activity') {
            this.activity = output;
            if (this.view.connection !== 'connected') return;
          } else if (output.kind === 'result') {
            if (output.operationId === this.activity?.operationId) this.activity = undefined;
          }
          for (const listener of this.outputs) listener(output);
        },
        read: (readStatus, transferId, mode) => {
          if (readStatus === 'reading') {
            this.readItems.clear();
            this.removed.clear();
            this.items = new Map(this.committedItems);
            this.read ??= {};
            this.read.transferId = transferId;
          } else if (this.read?.transferId === transferId) {
            if (readStatus === 'complete') {
              const next = mode === 'initial' ? new Map<string, SnapshotDisplayItem>() : new Map(this.committedItems);
              for (const [key, item] of this.readItems) next.set(key, item);
              for (const key of this.removed) next.delete(key);
              this.committedItems = next;
              this.items = new Map(next);
            }
            this.read.transferId = undefined;
            if (!this.read.responsePending) this.read = undefined;
          }
          if (readStatus === 'reading' && this.view.readStatus === 'complete') return;
          this.update({
            readStatus,
            ...(readStatus === 'reading' ? {} : { items: orderSnapshotItems(this.items) }),
          });
        },
      }, this.options?.acceptLegacyProposals === true);
    }
    this.resolved = resolved;
    this.configDirectory = configDirectory;
    const connectDaemon = this.options?.connectDaemon;
    const socket = connectDaemon === undefined
      ? await ensureDaemon({ retainConnection: true, ...(this.options?.globalConfigDirectory === undefined ? {} : { configDirectory }) })
      : await connectDaemon(configDirectory);
    if (this.closed) { socket.destroy(); return; }
    this.socket = socket;
    if (socket.destroyed) throw new Error('Daemon disconnected before opening conversation');
    const decoder = new ConversationFrameDecoder();
    this.receiver!.authenticated();
    socket.on('data', (chunk: Buffer) => {
      if (this.socket !== socket || socket.destroyed) return;
      try {
        for (const value of decoder.decode(chunk)) {
          const response = responseSchema.safeParse(value);
          if (response.success) {
            const pending = this.requests.get(response.data.requestId);
            if (pending === undefined) throw new Error('Unknown IPC response');
            this.requests.delete(response.data.requestId);
            clearTimeout(pending.timer);
            if (response.data.error !== undefined) pending.reject(new Error(response.data.error.message, { cause: response.data.error.code }));
            else {
              try { pending.resolve(response.data.result); }
              catch (error) { pending.reject(error instanceof Error ? error : new Error('Invalid IPC response')); throw error; }
            }
          } else {
            this.receiver!.receive(value);
          }
        }
      } catch (error) { this.disconnect(error instanceof Error ? error : new Error('Invalid IPC response')); socket.destroy(); }
    });
    socket.on('error', (error) => { if (this.socket === socket) this.disconnect(error); });
    socket.once('close', () => { if (this.socket === socket) this.disconnect(new Error('Daemon disconnected')); });
    socket.resume();
    const features = this.features;
    await this.requestRead('open', { ...resolved,
      ...(this.agentOverrides === undefined ? {} : { agentOverrides: this.agentOverrides }),
      ...(features?.goalAgreementVersions === true && resolved.assignment.kind === 'daemon' ? { goalAgreementVersions: true } : {}),
      ...(features?.structuredGoalProposalEvents === true ? { structuredGoalProposalEvents: true } : {}),
      ...(features?.conversationModel === true ? { conversationModel: true } : {}),
      ...(features?.webHistoryPages === true && this.options?.webHistory !== undefined ? { webHistory: this.options.webHistory } : {}),
    }, (value) => {
      const result = z.object({ attachmentId: z.uuid(), read: ConversationReadMetadataSchema }).strict().parse(value);
      this.attachmentId = result.attachmentId;
      this.receiver!.expectRead(result.read);
    });
    if (this.closed) return;
    if (this.socket !== socket || socket.destroyed) throw new Error(this.view.error ?? 'Daemon disconnected while opening conversation');
    this.update({ connection: 'connected', error: null });
  }

  private requestRead(method: 'open' | 'snapshot', params: unknown, parse: (value: unknown) => void): Promise<void> {
    const read: ActiveRead = { responsePending: true };
    this.read = read;
    if (this.view.readStatus !== 'complete') this.update({ readStatus: 'reading' });
    read.response = this.request(method, params, (value) => {
      read.responsePending = false;
      parse(value);
    }).catch(async (error: unknown) => {
      if (this.read !== read) throw error;
      this.read = undefined;
      if (method === 'snapshot') {
        if (error instanceof Error && error.cause === 'invalid_assignment') {
          await this.reopen();
          return;
        }
        this.update({ readStatus: 'incomplete', error: error instanceof Error ? error.message : 'Read failed' });
      }
      throw error;
    }).finally(() => {
      read.response = undefined;
      if (this.read === read && read.transferId === undefined) this.read = undefined;
    });
    return read.response;
  }

  private request<T>(method: string, params: unknown, parse: (value: unknown) => T, onSent?: () => void): Promise<T> {
    const socket = this.socket;
    if (socket === undefined || socket.destroyed) return Promise.reject(new Error('Conversation is disconnected'));
    const requestId = randomUUID();
    const bytes = encodeConversationFrame({ protocolVersion: 1, type: 'request', requestId, method, params });
    if (socket.writableLength + bytes.length > MAX_CONVERSATION_FRAME_BYTES) return Promise.reject(new Error('IPC output capacity exceeded'));
    return new Promise((resolve, reject) => {
      const timeoutMs = requestTimeoutMs(method);
      const timer = timeoutMs === undefined ? undefined
        : setTimeout(() => this.disconnect(new Error('IPC request timed out')), timeoutMs);
      this.requests.set(requestId, { resolve: (value) => resolve(parse(value)), reject, timer });
      onSent?.();
      socket.write(bytes, (error) => { if (error && this.socket === socket) this.disconnect(error); });
    });
  }

  private disconnect(error: Error): void {
    const socket = this.socket;
    this.socket = undefined;
    socket?.destroy();
    for (const pending of this.requests.values()) { clearTimeout(pending.timer); pending.reject(error); }
    this.requests.clear();
    this.imagePreparations = undefined;
    this.imageSubmission = undefined;
    this.attachmentId = undefined;
    this.read = undefined;
    this.receiver?.disconnect();
    this.update({ connection: 'disconnected', readStatus: 'incomplete', error: error.message });
    if (!this.closed && this.options?.reconnect !== false && this.reconnectTimer === undefined) {
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = undefined;
        void this.connect().catch((next: Error) => this.disconnect(next));
      }, 500);
    }
  }
}
