import { plainConversationMessage } from '../../shared/conversations/message-attachment.js';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, opendir, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { z } from 'zod/v4';
import { webOperationEventIdFromRequest } from '../../core/daemon/webOperation.js';
import type { Admission } from '../../core/daemon/events.js';
import type { DaemonIngress, TrackSlackPost } from '../../core/daemon/ports.js';
import type { ConversationSnapshot } from '../../core/daemon/messages.js';
import { conversationId } from '../../infra/conversations/identity.js';
import type { ConversationAssignment } from '../../infra/conversations/schema.js';
import { ConversationError } from './conversationErrors.js';
import { ConversationCommandSchema } from './conversationCommands.js';
import type { ConversationDelivery, ConversationIpcInput, ConversationOpen, OutputVersion, PortOutput, SnapshotRead } from './conversationPort.js';
import { SnapshotChanges } from './snapshotChanges.js';
import { requireProposal, proposalOperationError } from './conversationProposals.js';
import { managerImageDirectory, type ManagerImageAttachments } from './imageAttachments.js';
import { ensureImageDirectory } from '../../infra/conversations/imageAttachments.js';
import { hasCode } from '../../infra/daemon/privateFile.js';

interface ConversationHistoryRetention {
  retain(conversationId: string): () => void;
}

const IMAGE_INPUTS_DIRECTORY = 'conversation-image-inputs';
const attachmentIdSchema = z.uuidv4();

async function removeImageInputDirectory(directory: string): Promise<void> {
  const options = { recursive: true, force: true };
  try { await rm(directory, options); }
  catch (error) {
    if (!hasCode(error, 'EIO')) throw error;
    await rm(directory, options);
  }
}

async function* scanImageInputDirectories(root: string): AsyncGenerator<string, void> {
  const info = await lstat(root).catch((error: unknown) => {
    if (hasCode(error, 'ENOENT')) return undefined;
    throw error;
  });
  if (info === undefined || !info.isDirectory()) return;

  for await (const entry of await opendir(root)) {
    if (entry.isDirectory() && attachmentIdSchema.safeParse(entry.name).success) {
      yield join(root, entry.name);
    }
  }
}

/** Run before publishing IPC, while no attachment can be using a staging directory. */
export async function reclaimConversationImageInputs(configDirectory: string): Promise<void> {
  const root = join(configDirectory, IMAGE_INPUTS_DIRECTORY);
  for (let attempt = 0; ; attempt++) {
    const directories = scanImageInputDirectories(root);
    try {
      for (;;) {
        let entry;
        try { entry = await directories.next(); }
        catch (error) {
          if (attempt !== 0 || !hasCode(error, 'EIO')) throw error;
          break;
        }
        if (entry.done) return;
        await removeImageInputDirectory(entry.value);
      }
    } finally {
      await directories.return();
    }
  }
}

/** 配送先の解決は登録済みの routing 情報で行い、業務 Store を読まない。 */
export function createDaemonConversationInput(options: {
  ingress: DaemonIngress;
  configDirectory: string;
  language: 'ja' | 'en';
  images: ManagerImageAttachments;
  historyRetention: ConversationHistoryRetention;
  onImageCleanupError(error: unknown): void;
  resolveAssignment(selected: ConversationAssignment): Promise<ConversationAssignment>;
}) {
  const attachments = new Map<string, {
    input: ConversationOpen; delivery: ConversationDelivery; changes: SnapshotChanges; startedAt: number; validation: Promise<void>;
    releaseHistory: (() => void) | undefined; imageInputDirectory?: Promise<string>; hasImages?: boolean; activitySequence?: number;
  }>();
  const pendingHistoryReleases = new Set<() => void>();
  const activities = new Map<string, { output: Extract<PortOutput, { kind: 'activity' }>; version: OutputVersion }>();
  const cleanup = new Set<Promise<void>>();
  const cleanupErrors: unknown[] = [];
  const detach = (id: string): void => {
    const attachment = attachments.get(id);
    attachments.delete(id);
    attachment?.releaseHistory?.();
    if (attachment === undefined || !attachment.hasImages && attachment.imageInputDirectory === undefined) return;
    const completion = (async () => {
      await attachment.validation;
      try {
        if (attachment.hasImages) {
          const cwd = await managerImageDirectory(attachment.input.assignment, options.configDirectory);
          await options.images.release(cwd, attachment.input.conversationId, id);
        }
      } finally {
        // An IPC disconnect can overtake directory creation or an admitted image request.
        const directory = await attachment.imageInputDirectory?.catch(() => undefined);
        if (directory !== undefined) await removeImageInputDirectory(directory);
      }
    })();
    cleanup.add(completion);
    void completion.catch((error: unknown) => { cleanupErrors.push(error); options.onImageCleanupError(error); })
      .finally(() => cleanup.delete(completion));
  };
  let accepting = true;
  let attachmentGeneration = 0;
  const attached = (id: string) => {
    const attachment = attachments.get(id);
    if (attachment === undefined) throw new ConversationError('unavailable_attachment');
    return attachment;
  };
  const project = (snapshot: ConversationSnapshot,
    attachment: { input: ConversationOpen; changes: SnapshotChanges; startedAt: number }): SnapshotRead => {
    return attachment.changes.read(snapshot, (async function* () {
        for await (const item of snapshot.items) {
          if (item.kind === 'remove') throw new Error('Conversation owner must provide a complete projection');
          if (item.kind === 'tool_history' && attachment.input.binding.port !== 'tui') continue;
          if (item.kind === 'display_event') {
            const { recordedAt, ...display } = item;
            if (attachment.input.assignment.kind !== 'daemon' && recordedAt !== undefined && Date.parse(recordedAt) < attachment.startedAt) continue;
            yield recordedAt === undefined ? display : { ...display, directorNotificationRecordedAt: recordedAt };
          } else if (item.kind === 'assignment' && attachment.input.conversationModel === true) {
            yield { ...item, modelOverrides: {
              agent: snapshot.turnState.session.agentOverrides,
              provider: process.env.TAKT_PROVIDER,
              model: process.env.TAKT_MODEL,
            } };
          } else if (item.kind === 'state') yield { ...item, state: { ...item.state, queuedMessageCount: snapshot.queuedMessageCount } };
          else yield item;
        }
      })());
  };
  const read = async (id: string, attachment: { input: ConversationOpen; changes: SnapshotChanges; startedAt: number },
    capture?: (read: SnapshotRead, snapshot: ConversationSnapshot) => void): Promise<SnapshotRead> => {
    let projected: SnapshotRead | undefined;
    const { binding, webHistory } = attachment.input;
    await options.ingress.snapshot(id, { toolHistory: binding.port === 'tui' && webHistory === undefined, webHistory, capture(snapshot) {
      if (snapshot.conversationId !== id) { snapshot.cancel(); throw new ConversationError('invalid_assignment'); }
      projected = project(snapshot, attachment);
      capture?.(projected, snapshot);
    } });
    if (projected === undefined) throw new Error('Conversation snapshot was not captured');
    return projected;
  };
  // main と同じく、途中接続・再接続した画面へ、読取を送り終えた時点の現在の activity を、同じ接続の FIFO で一度だけ送る。
  const replayActivityAfterRead = (attachmentId: string, attachment: { input: ConversationOpen; delivery: ConversationDelivery; activitySequence?: number },
    snapshot: Pick<ConversationSnapshot, 'operationId' | 'generation'>, read: SnapshotRead): SnapshotRead => {
    let cancelled = false;
    return { ...read, cancel() { cancelled = true; read.cancel(); }, complete() {
      read.complete();
      const activity = activities.get(attachment.input.conversationId);
      if (cancelled || attachment.input.binding.port !== 'tui' || attachments.get(attachmentId) !== attachment || activity === undefined
        || activity.output.operationId !== snapshot.operationId || activity.output.generation !== snapshot.generation
        || attachment.activitySequence === activity.version.stateSequence) return;
      attachment.activitySequence = activity.version.stateSequence;
      void attachment.delivery.deliver(attachment.input.conversationId, activity.output, activity.version)
        .catch(() => { detach(attachmentId); });
    } };
  };
  const input: ConversationIpcInput = {
    async open(request, delivery, enqueueSnapshot) {
      if (!accepting) throw new ConversationError('shutting_down');
      request = structuredClone(request);
      if (!['tui', 'slack', 'slack-inquiry'].includes(request.binding.port)) throw new ConversationError('invalid_input');
      const assignment = await options.resolveAssignment(request.assignment);
      if (conversationId(assignment) !== request.conversationId) throw new ConversationError('invalid_assignment');
      if (!accepting) throw new ConversationError('shutting_down');
      const releaseHistory = assignment.kind !== 'daemon' && request.binding.port === 'tui' && request.webHistory === undefined
        ? options.historyRetention.retain(request.conversationId) : undefined;
      if (releaseHistory !== undefined) pendingHistoryReleases.add(releaseHistory);
      const attachment = { input: { ...request, assignment }, delivery, changes: new SnapshotChanges(), startedAt: Date.now(), validation: Promise.resolve(), releaseHistory };
      const attachmentId = randomUUID();
      try {
        const snapshot = await read(request.conversationId, attachment, (snapshot, captured) => {
          if (!accepting) { snapshot.cancel(); throw new ConversationError('shutting_down'); }
          enqueueSnapshot?.(replayActivityAfterRead(attachmentId, attachment, captured, snapshot), attachmentId);
          if (!accepting) { snapshot.cancel(); throw new ConversationError('shutting_down'); }
          attachments.set(attachmentId, attachment);
          if (releaseHistory !== undefined) pendingHistoryReleases.delete(releaseHistory);
          attachmentGeneration++;
        });
        if (!accepting) { snapshot.cancel(); throw new ConversationError('shutting_down'); }
        return { attachmentId, read: snapshot };
      } catch (error) {
        detach(attachmentId);
        if (releaseHistory !== undefined && pendingHistoryReleases.delete(releaseHistory)) releaseHistory();
        throw error;
      }
    },
    async openImageInputDirectory(attachmentId) {
      const attachment = attached(attachmentId);
      if (!accepting || attachment.input.binding.port !== 'tui') throw new ConversationError('invalid_input');
      if (attachment.imageInputDirectory !== undefined) return attachment.imageInputDirectory;
      const creation = (async () => {
        const root = await ensureImageDirectory(options.configDirectory, [IMAGE_INPUTS_DIRECTORY]);
        const directory = join(root, attachmentId);
        await mkdir(directory, { mode: 0o700 });
        return directory;
      })();
      attachment.imageInputDirectory = creation;
      try { return await creation; }
      catch (error) {
        if (attachment.imageInputDirectory === creation) delete attachment.imageInputDirectory;
        throw error;
      }
    },
    async prepareImage(request) {
      const attachment = attached(request.attachmentId);
      if (!accepting || attachment.input.binding.port !== 'tui') throw new ConversationError('invalid_input');
      attachment.hasImages = true;
      const previous = attachment.validation;
      let finish!: () => void;
      attachment.validation = new Promise<void>((resolve) => { finish = resolve; });
      await previous;
      let handedOff: string | undefined;
      try {
        if (!accepting || attachments.get(request.attachmentId) !== attachment) throw new ConversationError('unavailable_attachment');
        let source: [] | [{ configDirectory: string; directory: string }] = [];
        if (request.handedOff === true) {
          const directory = await attachment.imageInputDirectory;
          if (directory === undefined || request.sourcePath !== join(directory, basename(request.sourcePath))
            || request.sourcePath === directory) throw new ConversationError('invalid_input');
          handedOff = request.sourcePath;
          source = [{ configDirectory: options.configDirectory, directory }];
        }
        const assignment = await options.resolveAssignment(attachment.input.assignment);
        if (conversationId(assignment) !== attachment.input.conversationId) throw new ConversationError('invalid_assignment');
        const cwd = await managerImageDirectory(assignment, options.configDirectory);
        return await options.images.prepare(cwd, attachment.input.conversationId, request.attachmentId, request.sourcePath, ...source);
      } finally {
        try {
          if (handedOff !== undefined) await rm(handedOff, { force: true });
        } catch (error) { options.onImageCleanupError(error); }
        finally { finish(); }
      }
    },
    async submit(request) {
      if (!accepting) return { kind: 'error', code: 'shutting_down', message: 'Daemon is stopping' };
      const attachment = attached(request.attachmentId);
      if (request.speaker.namespace !== attachment.input.speaker.namespace || request.speaker.id !== attachment.input.speaker.id) {
        throw new ConversationError('invalid_input');
      }
      const parsed = ConversationCommandSchema.parse(request.command);
      const command = parsed.kind === 'message' && request.directorWeb !== true
        ? { ...parsed, text: plainConversationMessage(parsed.text) } : parsed;
      const id = attachment.input.conversationId;
      let finishValidation = (): void => {};
      if (command.kind !== 'abort_turn') {
        const previous = attachment.validation;
        attachment.validation = new Promise<void>((resolve) => { finishValidation = resolve; });
        await previous;
      }
      try {
        if (conversationId(await options.resolveAssignment(attachment.input.assignment)) !== attachment.input.conversationId) {
          return { kind: 'error', code: 'invalid_assignment', message: 'Conversation assignment changed' };
        }
        if (!accepting) return { kind: 'error', code: 'shutting_down', message: 'Daemon is stopping' };
        const stateSnapshot = () => options.ingress.snapshot(id, request.directorWeb === true
          ? { toolHistory: false, webHistory: { kind: 'state' } } : undefined);
        if (command.kind === 'abort_turn') {
          const snapshot = await stateSnapshot();
          try {
            if (command.generation === undefined || snapshot.operationId !== command.operationId || snapshot.generation !== command.generation) {
              throw new ConversationError('invalid_input');
            }
            await options.ingress.control({ kind: 'interrupt', conversationId: id, operationId: command.operationId, generation: command.generation });
            return { kind: 'accepted', operationId: command.operationId };
          } finally { snapshot.cancel(); }
        }
        if (command.kind === 'message' && command.requestProposal === true
          && (attachment.input.speaker.namespace === 'agent' || attachment.input.assignment.kind !== 'daemon'
            && command.requestProposalBatch === true && command.goalProposalRequest === undefined)) {
          throw new ConversationError('invalid_input');
        }
        if (command.kind === 'delete_director_goal') {
          if (attachment.input.assignment.kind !== 'daemon' || attachment.input.binding.port !== 'tui'
            || attachment.input.speaker.namespace === 'agent') throw new ConversationError('invalid_input');
        } else if (command.kind === 'delete_goal' && command.repositoryDirectory !== undefined) {
          if (attachment.input.assignment.kind === 'daemon' || attachment.input.binding.port !== 'tui'
            || attachment.input.speaker.namespace === 'agent') throw new ConversationError('invalid_input');
        } else if (attachment.input.assignment.kind === 'daemon' && !['message', 'answer_question', 'approve_summary', 'dismiss_summary', 'verify_summary_quint'].includes(command.kind)) {
          throw new ConversationError('invalid_input');
        }
        if ((command.kind === 'approve_summary' || command.kind === 'dismiss_summary' || command.kind === 'verify_summary_quint')
          && command.conversationId !== id) {
          return { kind: 'error', code: 'invalid_assignment', message: 'Conversation assignment changed' };
        }
        if (command.kind === 'approve_summary' || command.kind === 'dismiss_summary' || command.kind === 'verify_summary_quint') {
          const snapshot = await stateSnapshot();
          try {
            const state = snapshot.turnState;
            const registered = state.assignment.kind !== 'daemon' && command.kind === 'approve_summary' && !command.requirePending
              && state.approvals.some((value) => value.proposalId === command.proposalId && value.revision === command.revision && value.state === 'registered');
            if (!registered) {
              try { requireProposal(state, command.proposalId, command.revision); }
              catch (error) {
                if (!(error instanceof ConversationError)) throw error;
                return { kind: 'error', code: error.code, message: proposalOperationError(state, command.proposalId, command.revision, options.language) };
              }
            }
          } finally { snapshot.cancel(); }
        }
        const accept = (imageReferences?: string[]): Promise<Admission> => {
          if (!accepting) return Promise.resolve({ kind: 'rejected', reason: 'stopping' });
          const proposalImages = command.kind === 'message' && command.goalProposalRequest !== undefined ? imageReferences : undefined;
          return options.ingress.accept({ eventId: webOperationEventIdFromRequest(request.requestId) ?? randomUUID(),
            requestId: request.requestId, conversationId: id,
            source: attachment.input.binding.port === 'tui' ? 'tui' : 'slack', occurredAt: new Date().toISOString(),
            ...(proposalImages === undefined ? {} : { proposalImages }),
            event: command.kind === 'answer_question' ? { kind: 'inquiry_answer', command }
              : { kind: 'human_command', command, speaker: attachment.input.speaker,
                ...(attachment.input.agentOverrides === undefined ? {} : { agentOverrides: attachment.input.agentOverrides }) } });
        };
        const ids = command.kind === 'message' ? command.imageAttachmentIds ?? [] : [];
        let admission;
        if (ids.length > 0 && command.kind === 'message') {
          if (attachment.input.binding.port !== 'tui') throw new ConversationError('invalid_input');
          const cwd = await managerImageDirectory(attachment.input.assignment, options.configDirectory);
          admission = await options.images.accept(cwd, id, request.attachmentId, command.text, ids, accept);
        } else {
          // 同じ画面の入力順を保つ。保存の完了待ちは、次のテキスト入力の検証を止めない。
          const accepted = accept();
          finishValidation();
          admission = await accepted;
        }
        if (admission.kind === 'accepted') return admission;
        if (admission.reason === 'conversation_busy') return { kind: 'error', code: admission.reason,
          message: options.language === 'ja' ? '応答が終わってからクリアしてください。' : 'Wait for the response to finish before clearing context.' };
        if (admission.reason === 'verification_pending') throw new ConversationError(admission.reason);
        const codes = { capacity: 'queue_full', storage: 'storage_error', stopping: 'shutting_down', request_conflict: 'request_conflict' } as const;
        return { kind: 'error', code: codes[admission.reason], message: `Event rejected: ${admission.reason}` };
      } finally { finishValidation(); }
    },
    async snapshot(attachmentId, request) {
      const attachment = attached(attachmentId);
      if (conversationId(await options.resolveAssignment(attachment.input.assignment)) !== attachment.input.conversationId) throw new ConversationError('invalid_assignment');
      return read(attachment.input.conversationId, attachment, (snapshot, captured) => {
        request?.enqueueSnapshot?.(replayActivityAfterRead(attachmentId, attachment, captured, snapshot));
      });
    },
    detach,
  };
  return { ...input,
    get attachmentCount() { return attachments.size; },
    get attachmentGeneration() { return attachmentGeneration; },
    connectedImageOwners(id: string): string[] {
      return [...attachments].filter(([, attachment]) => attachment.input.conversationId === id).map(([owner]) => owner);
    },
    connectedPorts(id: string): string[] {
      return [...new Set([...attachments.values()].filter(({ input }) => input.conversationId === id).map(({ input }) => input.binding.port))];
    },
    async deliver(id: string, output: PortOutput, version: OutputVersion, signal?: AbortSignal, trackSlackPost?: TrackSlackPost): Promise<void> {
      if (signal?.aborted) return;
      if (output.kind === 'inquiry' && (output.question.status !== 'pending' || output.question.recipient !== 'human')) return;
      if (output.kind === 'activity') {
        const previous = activities.get(id);
        if (previous !== undefined && previous.version.stateSequence > version.stateSequence) return;
        activities.set(id, { output, version });
      }
      else if (output.kind === 'running' || output.kind === 'pending') {
        const activity = activities.get(id)?.output;
        if (output.state.running === null || output.state.running.operationId !== activity?.operationId
          || output.state.running.generation !== activity?.generation) activities.delete(id);
      } else if (output.kind === 'result' && activities.get(id)?.output.operationId === output.operationId) activities.delete(id);
      const recipients = [...attachments.values()].filter(({ input }) => input.conversationId === id);
      if (output.kind === 'snapshot') {
        // main と同じく、受け手ごとに dispatcher を通して読み直す。待ち件数は dispatcher だけが知っている。
        output.read.cancel();
        await Promise.all(recipients.map(async (attachment) => {
          let delivered: Promise<unknown> = Promise.resolve();
          await read(id, attachment, (projected) => {
            delivered = attachment.delivery.deliver(id, { kind: 'snapshot', read: projected }, version);
          });
          await delivered;
        }));
        return;
      }
      const value = output;
      await Promise.all(recipients.map(async (attachment) => {
        if (signal?.aborted) return;
        if ((value.kind === 'tool_started' || value.kind === 'tool_output' || value.kind === 'tool_completed')
          && (attachment.input.binding.port !== 'tui' || attachment.input.webHistory !== undefined)) return;
        if (value.kind === 'turn_text') {
          if (attachment.input.binding.port === 'tui') await attachment.delivery.deliver(id, value, version, signal);
          return;
        }
        if (value.kind === 'activity') {
          if (attachment.input.binding.port !== 'tui') return;
          attachment.activitySequence = version.stateSequence;
        }
        const options: [signal?: AbortSignal, trackSlackPost?: TrackSlackPost] = trackSlackPost !== undefined && attachment.input.binding.port === 'slack'
          ? [undefined, trackSlackPost] : [];
        await attachment.delivery.deliver(id, value, version, ...options);
      }));
    },
    stopAccepting() { accepting = false; },
    async close() {
      accepting = false;
      for (const release of pendingHistoryReleases) { pendingHistoryReleases.delete(release); release(); }
      for (const id of [...attachments.keys()]) detach(id);
      await Promise.allSettled([...cleanup]);
      activities.clear();
      if (cleanupErrors.length > 0) throw new AggregateError(cleanupErrors, 'Image cleanup failed');
    },
  };
}
