import { isWebOperationRequestId, webOperationRequestId } from '../../core/daemon/webOperation.js';
import { type Socket } from 'node:net';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { DaemonOwner } from '../../infra/daemon/owner.js';
import { IpcRequestTiming, type IpcTimingOutput } from '../../shared/utils/ipc-request-timing.js';
import type { ConversationDelivery, ConversationIpcInput, ConversationOpen, SnapshotItem, SnapshotRead } from '../manager/conversationPort.js';
import { conversationErrorResult, ConversationError } from '../manager/conversationErrors.js';
import { createTuiConversationPort } from '../manager/tuiConversationPort.js';
import { ConversationRequestSchema } from './conversationRequests.js';
import { DIRECTOR_HELLO_ID } from './conversationReadiness.js';
import type { WorkerPoolInspector } from '../../core/worker-pool/inspection.js';
import { ConversationFrameDecoder, conversationTransferFrames, snapshotMetadata, writeConversationFrame } from './conversationFrames.js';
import { projectLegacyWebItem } from './conversationLegacyWebProjection.js';

const INPUT_BATCH_BYTES = 16 * 1024;
// Keep a short burst of notifications without retaining an unbounded backlog for a slow TUI.
const OUTPUT_QUEUE_CAPACITY = 16;

type Attachment = { kind: ConversationOpen['assignment']['kind']; goalAgreementVersions: boolean; legacyWeb: boolean };

async function* projectSnapshot(items: AsyncIterable<SnapshotItem>, attachment: Attachment) {
  for await (const item of items) {
    if (item.kind === 'director_goal' && !attachment.goalAgreementVersions) {
      const goal = { ...item.goal };
      delete goal.acceptanceCriteriaVersion;
      yield { ...item, goal };
    } else {
      yield attachment.legacyWeb ? projectLegacyWebItem(item) : item;
    }
  }
}

export interface DaemonRestartControl {
  generation(): string | undefined;
  prepare(): boolean;
  restart(): void;
}

export function attachConversationConnection(socket: Socket, service: ConversationIpcInput, configDirectory: string, capability: string, owner: DaemonOwner,
  onInitializingChange: (difference: number) => void, timingOutput: IpcTimingOutput | undefined, inspectWorkers?: WorkerPoolInspector, daemonRestart?: DaemonRestartControl) {
  const decoder = new ConversationFrameDecoder();
  const owned = new Map<string, Attachment>();
  let authenticated = false;
  let directorWeb = false;
  let awaitingOpen = false;
  const finishInitializing = (): void => {
    if (!awaitingOpen) return;
    awaitingOpen = false;
    onInitializingChange(-1);
  };
  let pumping = false;
  let pendingRequests = 0;
  let pendingRequestBytes = 0;
  type QueuedSend = { write(): Promise<void>; fail?(): void; read?: SnapshotRead; replaceable?: boolean };
  const queue: QueuedSend[] = [];
  const requestTimings = timingOutput === undefined ? undefined : new Set<IpcRequestTiming>();
  let current: QueuedSend | undefined;
  const fail = (): void => {
    finishInitializing();
    current?.fail?.();
    for (const pending of queue.splice(0)) pending.fail?.();
    if (requestTimings !== undefined) {
      for (const timing of requestTimings) timing.finish('request_disconnected');
    }
    for (const id of owned.keys()) service.detach(id);
    owned.clear();
    socket.destroy();
  };
  const pump = async (): Promise<void> => {
    if (pumping) return;
    pumping = true;
    try {
      while (!socket.destroyed && queue.length > 0) {
        current = queue.shift()!;
        await current.write();
        current = undefined;
      }
    } catch { fail(); }
    finally { pumping = false; }
  };
  const enqueue = (pending: QueuedSend): void => {
    if (socket.destroyed || queue.length >= OUTPUT_QUEUE_CAPACITY) {
      pending.fail?.();
      fail();
      return;
    }
    queue.push(pending);
    void pump();
  };
  const cancelRead = (): void => {
    current?.read?.cancel();
    for (const pending of queue) pending.read?.cancel();
  };
  const respond = (value: unknown, timing: IpcRequestTiming | undefined, transferFollows: boolean): void => {
    if (timing === undefined) {
      enqueue({ write: () => writeConversationFrame(socket, value) });
      return;
    }
    timing.mark('responseQueued');
    enqueue({
      fail() { timing.finish('response_dropped'); },
      async write() {
        timing.mark('responseWriteStarted');
        try {
          await writeConversationFrame(socket, value);
          timing.mark('responseWritten');
          if (!transferFollows) timing.finish('response_sent');
        } catch (error) {
          timing.finish('response_failed');
          throw error;
        }
      },
    });
  };
  const beginRead = (read: SnapshotRead, attachment: Attachment, replaceable: boolean, timing?: IpcRequestTiming): void => {
    // 応答で transferId を知らせた read は、クライアントが待つので捨てない。
    // deliver で積まれ、まだ送り始めていない read だけを捨てる。差分は送り始めた時点で計算するので、順に送れば基準はずれない。
    if (replaceable) {
      for (let index = queue.length - 1; index >= 0; index--) {
        const stale = queue[index]!;
        if (stale.replaceable !== true) continue;
        queue.splice(index, 1);
        stale.read!.cancel();
      }
    }
    timing?.mark('transferQueued');
    enqueue({ read, replaceable, fail() { timing?.finish('transfer_dropped'); read.cancel(); }, async write() {
      timing?.mark('transferWriteStarted');
      try {
        const items = projectSnapshot(read.items, attachment);
        for await (const fragment of conversationTransferFrames(read.conversationId, read, 'snapshot', items)) {
          await writeConversationFrame(socket, fragment.frame);
        }
        read.complete();
        timing?.finish('transfer_finished');
      } catch {
        timing?.finish('transfer_failed');
        read.cancel();
        await writeConversationFrame(socket, { protocolVersion: 1, type: 'event', conversationId: read.conversationId,
          output: { kind: 'transfer_error', transferId: read.transferId, code: 'read_failed' } });
      }
    } });
  };
  const deliveryFor = (attachment: Attachment): ConversationDelivery => ({
    deliver(conversationId, value, version, signal) {
      if (signal?.aborted) return Promise.resolve({ kind: 'unavailable', reason: 'interrupted' });
      if (socket.destroyed) return Promise.resolve({ kind: 'unavailable', reason: 'disconnected' });
      if (value.kind === 'snapshot') { beginRead(value.read, attachment, true); return Promise.resolve({ kind: 'delivered' }); }
      const transferId = randomUUID();
      enqueue({ async write() {
        let started = false;
        for await (const fragment of conversationTransferFrames(conversationId, { ...version, transferId },
          'output', (async function* () { yield attachment.legacyWeb ? projectLegacyWebItem(value) : value; })())) {
          if (signal?.aborted) {
            if (started) await writeConversationFrame(socket, { protocolVersion: 1, type: 'event', conversationId,
              output: { kind: 'transfer_error', transferId, code: 'interrupted' } });
            return;
          }
          await writeConversationFrame(socket, fragment.frame);
          started = true;
        }
      } });
      // 配送完了ではなく FIFO への受入で返す。遅い接続は既存の容量で切断する。
      return Promise.resolve(socket.destroyed ? { kind: 'unavailable', reason: 'disconnected' } : { kind: 'delivered' });
    },
  });
  type AuthenticatedRequest = Exclude<ReturnType<typeof ConversationRequestSchema.parse>, { method: 'hello' }>;
  const dispatchAuthenticated = async (request: AuthenticatedRequest, timing: IpcRequestTiming | undefined): Promise<void> => {
    const response = (result: unknown, snapshot?: { read: SnapshotRead; attachment: Attachment }): void => {
      respond({ protocolVersion: 1, type: 'response', requestId: request.requestId, result }, timing, snapshot !== undefined);
      if (snapshot !== undefined) beginRead(snapshot.read, snapshot.attachment, false, timing);
    };
    try {
      if (request.method === 'open') {
        onInitializingChange(1);
        try {
          const { goalAgreementVersions, structuredGoalProposalEvents, conversationModel, webHistory, ...params } = request.params;
          if (webHistory !== undefined && !directorWeb) throw new ConversationError('invalid_input');
          const input = { ...params, ...(directorWeb && conversationModel ? { conversationModel } : {}),
            ...(webHistory === undefined ? {} : { webHistory }) };
          if (input.binding.port !== 'tui') throw new ConversationError('invalid_input');
          const attachment: Attachment = { kind: input.assignment.kind,
            goalAgreementVersions: directorWeb && goalAgreementVersions === true && input.assignment.kind === 'daemon',
            legacyWeb: directorWeb && structuredGoalProposalEvents !== true };
          const port = createTuiConversationPort(configDirectory, deliveryFor(attachment));
          const resolved = await port.resolve(input.assignment);
          if (JSON.stringify(input.binding) !== JSON.stringify(resolved.binding)
            || JSON.stringify(input.speaker) !== JSON.stringify(resolved.speaker)) throw new ConversationError('invalid_input');
          // 応答は、それが知らせる read より先に届ける。
          const opened = await service.open(input, port.delivery, (read, attachmentId) => {
            owned.set(attachmentId, attachment);
            finishInitializing();
            response({ attachmentId, read: snapshotMetadata(read) }, { read, attachment });
          });
          if (socket.destroyed) { service.detach(opened.attachmentId); opened.read.cancel(); }
        } finally { onInitializingChange(-1); }
      } else {
        const attachment = owned.get(request.params.attachmentId);
        if (attachment === undefined) throw new ConversationError('unavailable_attachment');
        switch (request.method) {
          case 'image_input_directory': {
            response({ path: await service.openImageInputDirectory(request.params.attachmentId) });
            break;
          }
          case 'prepare_image': {
            response(await service.prepareImage({ ...request.params, handedOff: true }));
            break;
          }
          case 'submit': {
            const { webOperation, ...input } = request.params;
            if (isWebOperationRequestId(request.requestId) || webOperation !== undefined && (!directorWeb
              || !['message', 'approve_summary', 'dismiss_summary', 'verify_summary_quint', 'answer_question', 'pause_goal', 'resume_goal', 'delete_director_goal'].includes(input.command.kind))) {
              throw new ConversationError('invalid_input');
            }
            if (directorWeb && input.command.kind === 'delete_director_goal'
              && (webOperation === undefined || input.command.confirmation === undefined)) throw new ConversationError('invalid_input');
            const requestId = webOperation === undefined ? request.requestId : webOperationRequestId(webOperation);
            const result = await service.submit({ ...input, requestId, ...(directorWeb ? { directorWeb: true } : {}) });
            response(result);
            break;
          }
          case 'snapshot': {
            await service.snapshot(request.params.attachmentId, { enqueueSnapshot: (read) => {
              response({ read: snapshotMetadata(read) }, { read, attachment });
            } });
            break;
          }
          case 'worker_status':
            if (attachment.kind !== 'daemon') throw new ConversationError('invalid_assignment');
            if (inspectWorkers === undefined) throw new ConversationError('operation_failed');
            response(await inspectWorkers());
            break;
          case 'restart_daemon': {
            if (!directorWeb || attachment.kind !== 'daemon') throw new ConversationError('invalid_assignment');
            if (daemonRestart === undefined) throw new ConversationError('operation_failed');
            if (!daemonRestart.prepare()) { response({ kind: 'busy' }); break; }
            // After reservations are paused, finish the restart even if the requester disconnects.
            enqueue({ fail: daemonRestart.restart, async write() {
              try {
                await writeConversationFrame(socket, { protocolVersion: 1, type: 'response', requestId: request.requestId,
                  result: { kind: 'accepted' } });
              } finally { daemonRestart.restart(); }
            } });
            break;
          }
          case 'detach':
            service.detach(request.params.attachmentId); owned.delete(request.params.attachmentId); cancelRead();
            response({ detached: true });
        }
      }
    } catch (error) {
      timing?.mark('operationFailed');
      respond({ protocolVersion: 1, type: 'response', requestId: request.requestId, error: conversationErrorResult(error, 'en') }, timing, false);
    }
  };
  const dispatch = async (raw: unknown): Promise<void> => {
    const dispatchStartedAt = requestTimings === undefined ? undefined : performance.now();
    const request = ConversationRequestSchema.parse(raw);
    if (request.method === 'hello') {
      if (authenticated || !timingSafeEqual(Buffer.from(capability, 'hex'), Buffer.from(request.params.capability, 'hex'))) { fail(); return; }
      authenticated = true;
      // readiness と最初の attachment を、同じ接続の寿命で連続させる。
      awaitingOpen = true;
      onInitializingChange(1);
      const timing = startTiming(request, dispatchStartedAt);
      directorWeb = request.requestId === DIRECTOR_HELLO_ID;
      const restartGeneration = daemonRestart?.generation();
      const features = { goalProposalRequest: true, goalRevisionTarget: true, inheritAgentOverrides: directorWeb, workerStatus: directorWeb && inspectWorkers !== undefined,
        ...(directorWeb ? { webOperationIds: true, imageInputHandoff: true, quintProposalVerification: true, proposalIssueChoice: true, proposalDiscussion: true,
          directorGoalDeletion: true, directorProposalBatch: true, goalAgreementVersions: true, structuredGoalProposalEvents: true,
          conversationModel: true, webHistoryPages: true,
          ...(restartGeneration === undefined ? {} : { restartGeneration }) } : {}) };
      const result = { owner, features };
      respond({ protocolVersion: 1, type: 'response', requestId: request.requestId, result }, timing, false);
      return;
    }
    if (!authenticated) { fail(); return; }
    const timing = startTiming(request, dispatchStartedAt);
    if (timing !== undefined && (request.method === 'open' || request.method === 'snapshot')) {
      return timing.run(() => dispatchAuthenticated(request, timing));
    }
    return dispatchAuthenticated(request, timing);
  };
  function startTiming(request: Pick<ReturnType<typeof ConversationRequestSchema.parse>, 'method' | 'requestId'>,
    dispatchStartedAt: number | undefined): IpcRequestTiming | undefined {
    if (requestTimings === undefined || timingOutput === undefined || dispatchStartedAt === undefined) return undefined;
    const timing = IpcRequestTiming.start(request.method, request.requestId, dispatchStartedAt, timingOutput,
      (finished) => { requestTimings.delete(finished); });
    if (timing !== undefined) requestTimings.add(timing);
    return timing;
  }
  let reading = false;
  const receive = async (): Promise<void> => {
    if (reading) return;
    reading = true;
    try {
      while (!socket.destroyed && socket.readableLength > 0
        && (pendingRequestBytes < INPUT_BATCH_BYTES || pendingRequests === 1)) {
        const chunk = socket.read(Math.min(INPUT_BATCH_BYTES, socket.readableLength)) as Buffer | null;
        if (chunk === null) break;
        // Admit the whole bounded batch so competing mutations are never queued
        // for reevaluation. One large pending frame still leaves room for a
        // second request. Frame limits and the byte budget bound further input.
        for (const value of decoder.decode(chunk)) {
          const requestBytes = Buffer.byteLength(JSON.stringify(value)!) + 1;
          pendingRequests++;
          pendingRequestBytes += requestBytes;
          void dispatch(value).catch(fail).finally(() => {
            pendingRequests--;
            pendingRequestBytes -= requestBytes;
            void pump();
            void receive();
          });
        }
        await new Promise<void>((resolve) => { setImmediate(resolve); });
      }
    } catch { fail(); }
    finally { reading = false; }
  };
  socket.on('readable', () => { void receive(); });
  socket.once('close', fail);
  socket.on('error', fail);
  return fail;
}
