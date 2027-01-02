import { randomUUID } from 'node:crypto';
import type { ConversationHistoryCursor, WebConversationHistory } from '../../shared/conversations/history.js';
import { messageWithAttachment } from '../../shared/conversations/message-attachment.js';
import { attachmentTitle, proposalHeader } from './director-view-data.js';
import type { WebOperation } from '../../core/daemon/webOperation.js';
import type { Socket } from 'node:net';
import type { AssistantCliOverrides } from '../../core/config/provider-resolution.js';
import type { ConversationActivity } from '../../shared/types/conversation-activity.js';
import type { ConversationAssignment } from '../../infra/conversations/schema.js';
import { conversationId } from '../../infra/conversations/identity.js';
import { ConversationStateStore } from '../../infra/daemon/conversationStateStore.js';
import { resolveDaemonConfigDirectory } from '../../infra/daemon/ipcEndpoint.js';
import { connectOrStartIndependentDaemon } from '../daemon/lifecycle.js';
import { ConversationIpcClient, type ConversationClientSnapshot } from '../manager/conversationIpcClient.js';
import type { ConversationCommand, ConversationState, Submission } from '../manager/conversationPort.js';
import { prepareDirectorImages, type DirectorImageDelivery } from './director-images.js';

const IDLE_MS = 60_000;
const READ_TIMEOUT_MS = 10_000;
const MAX_CLIENTS = 8;
const CONNECTION_FAILED = 'daemon に接続できません。daemon の稼働状況と Web UI との互換性を確認してから再試行してください。';
const LEGACY_BUSY = { kind: 'error', code: 'conversation_busy', message: '応答が終わってから送信してください。' } satisfies Submission;

function hasPendingTurn(state: ConversationState): boolean {
  return state.running !== null || (state.queuedMessageCount ?? 0) > 0;
}

class DirectorDaemonConnectionError extends Error {}

async function connectDirectorDaemon(configDirectory: string): Promise<Socket> {
  try { return await connectOrStartIndependentDaemon(configDirectory); }
  catch (error) { throw new DirectorDaemonConnectionError(CONNECTION_FAILED, { cause: error }); }
}

type DirectorSnapshot = ConversationClientSnapshot & { activity?: ConversationActivity; webOperationIds: boolean; quintProposalVerification: boolean; proposalIssueChoice: boolean; proposalDiscussion: boolean; directorGoalDeletion: boolean; webHistoryPages: boolean };

type ClientEntry = { client: ConversationIpcClient; users: number; timeout?: NodeJS.Timeout; read?: Promise<ConversationClientSnapshot> };

export class DirectorConversations {
  private readonly clients = new Map<string, ClientEntry>();
  private closed = false;

  constructor(private readonly configDirectory: string) {}

  read(assignment: ConversationAssignment, freshness: 'shared' | 'fresh' = 'shared'): Promise<DirectorSnapshot> {
    return this.use(assignment, (entry) => this.readDirectorSnapshot(entry, assignment, freshness));
  }

  readChat(assignment: ConversationAssignment, before: ConversationHistoryCursor | undefined): Promise<DirectorSnapshot> {
    const temporary = before !== undefined;
    const id = temporary ? randomUUID() : JSON.stringify(['chat', conversationId(assignment)]);
    return this.use(assignment, (entry) => this.readDirectorSnapshot(entry, assignment, 'shared'),
      id, undefined, temporary, { kind: 'page', before });
  }

  readLog(assignment: ConversationAssignment): Promise<DirectorSnapshot> {
    return this.use(assignment, (entry) => this.readDirectorSnapshot(entry, assignment, 'shared'),
      JSON.stringify(['log', conversationId(assignment)]), undefined, true, 'log');
  }

  private async readDirectorSnapshot(entry: ClientEntry, assignment: ConversationAssignment,
    freshness: 'shared' | 'fresh'): Promise<DirectorSnapshot> {
    const snapshot = freshness === 'fresh' ? await this.readAfterPending(entry) : await this.readEntry(entry);
    this.confirmAssignment(snapshot, conversationId(assignment));
    const { features } = entry.client;
    return { ...snapshot, activity: entry.client.activityFor(snapshot), webOperationIds: features?.webOperationIds === true,
      quintProposalVerification: features?.quintProposalVerification === true, proposalIssueChoice: features?.proposalIssueChoice === true,
      proposalDiscussion: features?.proposalDiscussion === true, directorGoalDeletion: features?.directorGoalDeletion === true,
      webHistoryPages: features?.webHistoryPages === true };
  }

  submit(assignment: ConversationAssignment, command: ConversationCommand, webOperation?: WebOperation, imageDelivery?: DirectorImageDelivery) {
    const id = conversationId(assignment);
    const temporaryConnection = imageDelivery?.kind === 'prepare';
    const send = async (client: ConversationIpcClient, request: ConversationCommand): Promise<Submission> => {
      if (imageDelivery?.kind === 'replay') return client.submit(imageDelivery.command, undefined, webOperation);
      if (request.kind === 'message' && imageDelivery?.kind === 'prepare') {
        try { request = await prepareDirectorImages(client, request, imageDelivery.images); }
        catch { return { kind: 'error', code: 'unavailable_attachment', message: '画像を準備できませんでした。' }; }
      }
      return client.submit(
        (request.kind === 'message' || request.kind === 'verify_summary_quint') && client.features?.inheritAgentOverrides === true
          ? { ...request, inheritAgentOverrides: true } : request, undefined, webOperation);
    };
    return this.use(assignment, async (entry) => {
      const { client } = entry;
      const unsupported = client.unsupportedGoalProposal(command);
      if (unsupported !== undefined) return unsupported;
      if (assignment.kind === 'daemon' && command.kind === 'message' && command.requestProposalBatch === true && client.features?.directorProposalBatch !== true) {
        return { kind: 'error', code: 'unsupported_proposal_batch',
          message: '接続中の daemon はゴール案の一括作成に対応していません。' } satisfies Submission;
      }
      if (webOperation !== undefined && client.features?.webOperationIds !== true) {
        return { kind: 'error', code: 'unsupported_web_operation', message: 'この daemon では送信の受付を照会できません。' } satisfies Submission;
      }
      if (command.kind === 'message' && command.proposalReference !== undefined && imageDelivery?.kind !== 'replay') {
        if (client.features?.proposalDiscussion !== true) {
          return { kind: 'error', code: 'unsupported_proposal_discussion',
            message: '接続中の daemon では登録案を指定して相談できません。' } satisfies Submission;
        }
        const snapshot = await this.readAfterPending(entry);
        if (snapshot.readStatus !== 'complete') throw new Error('送信前に会話の状態を取得できませんでした。');
        const { proposalId, revision } = command.proposalReference;
        const proposal = this.confirmAssignment(snapshot, id).proposals.find((entry) =>
          entry.proposalId === proposalId && entry.revision === revision);
        if (proposal === undefined) {
          return { kind: 'error', code: 'stale_summary', message: '登録案が変更されました。' } satisfies Submission;
        }
        const title = attachmentTitle(proposalHeader(proposal).title, '登録案');
        return send(client, { ...command, text: messageWithAttachment(command.text, { kind: 'proposal', id: proposalId, revision, title },
          { instruction: 'この登録案について相談します。' }) });
      }
      if (command.kind === 'delete_director_goal' && client.features?.directorGoalDeletion !== true) {
        return { kind: 'error', code: 'unsupported_goal_deletion',
          message: '接続中の daemon では Web からゴールを削除できません。' } satisfies Submission;
      }
      if (command.kind === 'verify_summary_quint' && client.features?.quintProposalVerification !== true) {
        return { kind: 'error', code: 'unsupported_proposal_verification',
          message: 'この daemon はゴール案のQuint検証に対応していません。' } satisfies Submission;
      }
      if (command.kind === 'approve_summary' && command.createIssue !== undefined && client.features?.proposalIssueChoice !== true) {
        return { kind: 'error', code: 'unsupported_proposal_issue_choice',
          message: 'この daemon は追跡用 Issue の作成選択に対応していません。' } satisfies Submission;
      }
      if (command.kind !== 'message' || client.features?.inheritAgentOverrides === true) {
        const state = this.confirmAssignment(await this.waitForRead(client, 'assignment'), id);
        if (state.legacyProposalProtocol && (command.kind === 'approve_summary' || command.kind === 'dismiss_summary'
          || command.kind === 'pause_goal' || command.kind === 'resume_goal')) {
          return { kind: 'error', code: 'unsupported_goal_operation',
            message: 'この daemon からは Web でゴールの状態を変更できません。' } satisfies Submission;
        }
        return send(client, command);
      }

      // Older daemons only receive provider/model overrides through the open request.
      const snapshot = await this.readAfterPending(entry);
      if (snapshot.readStatus !== 'complete') throw new Error('送信前に会話の状態を取得できませんでした。');
      if (hasPendingTurn(this.confirmAssignment(snapshot, id))) return LEGACY_BUSY;
      const directory = await resolveDaemonConfigDirectory(this.configDirectory);
      const overrides = (await new ConversationStateStore(directory).read(id))?.state.session.agentOverrides;
      if (overrides === undefined) return send(client, command);
      return this.use(assignment, async ({ client: legacyClient }) => {
        const state = this.confirmAssignment(await this.waitForRead(legacyClient, 'assignment'), id);
        if (legacyClient.features?.inheritAgentOverrides !== true && hasPendingTurn(state)) return LEGACY_BUSY;
        return send(legacyClient, command);
      }, temporaryConnection ? randomUUID() : JSON.stringify(['legacy-message', id, overrides]), overrides, temporaryConnection);
    }, temporaryConnection ? randomUUID() : undefined, undefined, temporaryConnection);
  }

  workers() {
    return this.use({ kind: 'daemon' }, async ({ client }) =>
      client.features?.workerStatus === true ? client.inspectWorkers() : undefined, 'worker-inspection');
  }

  close(): void {
    this.closed = true;
    for (const [id, entry] of this.clients) this.remove(id, entry);
  }

  private async use<T>(assignment: ConversationAssignment, run: (entry: ClientEntry) => Promise<T>, id = conversationId(assignment),
    overrides?: AssistantCliOverrides, closeAfterUse = false, profile: WebConversationHistory | 'log' = { kind: 'state' }): Promise<T> {
    const entry = this.acquire(assignment, id, overrides, profile);
    try {
      await entry.client.connect();
      return await run(entry);
    } catch (error) {
      if (error instanceof DirectorDaemonConnectionError || entry.client.getSnapshot().connection !== 'disconnected') throw error;
      throw new DirectorDaemonConnectionError(CONNECTION_FAILED, { cause: error });
    } finally {
      entry.users--;
      if (entry.users === 0 && this.clients.get(id) === entry) {
        if (closeAfterUse) this.remove(id, entry);
        else {
          entry.timeout = setTimeout(() => this.remove(id, entry), IDLE_MS);
          entry.timeout.unref();
        }
      }
    }
  }

  private acquire(assignment: ConversationAssignment, id: string, overrides: AssistantCliOverrides | undefined,
    profile: WebConversationHistory | 'log'): ClientEntry {
    if (this.closed) throw new Error('Director dashboard is closed');
    const cached = this.clients.get(id);
    if (cached !== undefined) {
      clearTimeout(cached.timeout);
      cached.users++;
      return cached;
    }
    if (this.clients.size >= MAX_CLIENTS) {
      const idle = [...this.clients].find(([, entry]) => entry.users === 0);
      if (idle === undefined) throw new Error('Director dashboard is busy');
      this.remove(...idle);
    }
    const entry = {
      client: new ConversationIpcClient(assignment, overrides, {
        globalConfigDirectory: this.configDirectory,
        reconnect: false,
        connectDaemon: connectDirectorDaemon,
        acceptLegacyProposals: true,
        allowLegacyImageInput: true,
        webHistory: profile === 'log' ? undefined : profile,
      }),
      users: 1,
    };
    this.clients.set(id, entry);
    return entry;
  }

  private remove(id: string, entry: ClientEntry): void {
    this.clients.delete(id);
    clearTimeout(entry.timeout);
    entry.client.close();
  }

  private readEntry(entry: ClientEntry): Promise<ConversationClientSnapshot> {
    entry.read ??= this.readLatest(entry.client).finally(() => { entry.read = undefined; });
    return entry.read;
  }

  private async readAfterPending(entry: ClientEntry): Promise<ConversationClientSnapshot> {
    const { client } = entry;
    const deadline = Date.now() + READ_TIMEOUT_MS;
    // A display request or the initial attachment may have captured an idle state before this send.
    while (entry.read !== undefined || client.snapshotInProgress) {
      if (Date.now() >= deadline) throw new Error('Director dashboard read timed out');
      if (entry.read !== undefined) await entry.read;
      else {
        await client.refresh();
        await this.waitForRead(client);
      }
    }
    return this.readEntry(entry);
  }

  private async readLatest(client: ConversationIpcClient): Promise<ConversationClientSnapshot> {
    await client.refresh();
    return this.waitForRead(client);
  }

  private confirmAssignment(snapshot: ConversationClientSnapshot, id: string): ConversationState {
    if (snapshot.state?.conversationId !== id) throw new Error('Conversation assignment changed');
    return snapshot.state;
  }

  private waitForRead(client: ConversationIpcClient, mode: 'snapshot' | 'assignment' = 'snapshot'): Promise<ConversationClientSnapshot> {
    return new Promise((resolve, reject) => {
      const finish = (result: ConversationClientSnapshot | Error) => {
        clearTimeout(timeout);
        unsubscribe();
        if (result instanceof Error) reject(result);
        else resolve(result);
      };
      const observe = () => {
        const next = client.getSnapshot();
        if (next.connection === 'disconnected') finish(new Error(next.error ?? 'Director dashboard disconnected'));
        else if (next.readStatus !== 'reading' && (mode === 'assignment' || !client.snapshotInProgress)) finish(next);
      };
      const unsubscribe = client.subscribe(observe);
      const timeout = setTimeout(() => finish(new Error('Director dashboard read timed out')), READ_TIMEOUT_MS);
      observe();
    });
  }
}
