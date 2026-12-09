import type { WebOperation } from '../../core/daemon/webOperation.js';
import type { Socket } from 'node:net';
import type { AssistantCliOverrides } from '../../core/config/provider-resolution.js';
import type { ConversationAssignment } from '../../infra/conversations/schema.js';
import { conversationId } from '../../infra/conversations/identity.js';
import { ConversationStateStore } from '../../infra/daemon/conversationStateStore.js';
import { resolveDaemonConfigDirectory } from '../../infra/daemon/ipcEndpoint.js';
import { connectOrStartIndependentDaemon } from '../daemon/lifecycle.js';
import { ConversationIpcClient, type ConversationClientSnapshot } from '../manager/conversationIpcClient.js';
import type { ConversationCommand, ConversationState, Submission } from '../manager/conversationPort.js';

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

type ClientEntry = { client: ConversationIpcClient; users: number; timeout?: NodeJS.Timeout; read?: Promise<ConversationClientSnapshot> };

export class DirectorConversations {
  private readonly clients = new Map<string, ClientEntry>();
  private closed = false;

  constructor(private readonly configDirectory: string) {}

  read(assignment: ConversationAssignment, freshness: 'shared' | 'fresh' = 'shared'): Promise<ConversationClientSnapshot> {
    return this.use(assignment, async (entry) => {
      const snapshot = freshness === 'fresh' ? await this.readAfterPending(entry) : await this.readEntry(entry);
      this.confirmAssignment(snapshot, conversationId(assignment));
      return snapshot;
    });
  }

  supportsWebOperationIds(assignment: ConversationAssignment): boolean {
    return this.clients.get(conversationId(assignment))?.client.features?.webOperationIds === true;
  }

  submit(assignment: ConversationAssignment, command: ConversationCommand, webOperation?: WebOperation) {
    const id = conversationId(assignment);
    const send = (client: ConversationIpcClient) => client.submit(command.kind === 'message' && client.features?.inheritAgentOverrides === true
      ? { ...command, inheritAgentOverrides: true } : command, undefined, webOperation);
    return this.use(assignment, async (entry) => {
      const { client } = entry;
      if (webOperation !== undefined && client.features?.webOperationIds !== true) {
        return { kind: 'error', code: 'unsupported_web_operation', message: 'この daemon では送信の受付を照会できません。' } satisfies Submission;
      }
      if (command.kind !== 'message' || client.features?.inheritAgentOverrides === true) {
        this.confirmAssignment(await this.waitForRead(client, client.getSnapshot(), false), id);
        return send(client);
      }

      // Older daemons only receive provider/model overrides through the open request.
      const snapshot = await this.readAfterPending(entry);
      if (snapshot.readStatus !== 'complete') throw new Error('送信前に会話の状態を取得できませんでした。');
      if (hasPendingTurn(this.confirmAssignment(snapshot, id))) return LEGACY_BUSY;
      const directory = await resolveDaemonConfigDirectory(this.configDirectory);
      const overrides = (await new ConversationStateStore(directory).read(id))?.state.session.agentOverrides;
      if (overrides === undefined) return send(client);
      return this.use(assignment, async ({ client: legacyClient }) => {
        const state = this.confirmAssignment(await this.waitForRead(legacyClient, legacyClient.getSnapshot(), false), id);
        if (legacyClient.features?.inheritAgentOverrides !== true && hasPendingTurn(state)) return LEGACY_BUSY;
        return send(legacyClient);
      }, JSON.stringify(['legacy-message', id, overrides]), overrides);
    });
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
    overrides?: AssistantCliOverrides): Promise<T> {
    const entry = this.acquire(assignment, id, overrides);
    try {
      await entry.client.connect();
      return await run(entry);
    } catch (error) {
      if (error instanceof DirectorDaemonConnectionError || entry.client.getSnapshot().connection !== 'disconnected') throw error;
      throw new DirectorDaemonConnectionError(CONNECTION_FAILED, { cause: error });
    } finally {
      entry.users--;
      if (entry.users === 0 && this.clients.get(id) === entry) {
        entry.timeout = setTimeout(() => this.remove(id, entry), IDLE_MS);
        entry.timeout.unref();
      }
    }
  }

  private acquire(assignment: ConversationAssignment, id: string, overrides?: AssistantCliOverrides): ClientEntry {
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
        const previous = client.getSnapshot();
        await client.refresh();
        if (client.snapshotInProgress) await this.waitForRead(client, previous, true);
      }
    }
    return this.readEntry(entry);
  }

  private async readLatest(client: ConversationIpcClient): Promise<ConversationClientSnapshot> {
    const previous = client.getSnapshot();
    if (previous.readStatus !== 'reading') await client.refresh();
    return this.waitForRead(client, previous, previous.readStatus !== 'reading');
  }

  private confirmAssignment(snapshot: ConversationClientSnapshot, id: string): ConversationState {
    if (snapshot.state?.conversationId !== id) throw new Error('Conversation assignment changed');
    return snapshot.state;
  }

  private waitForRead(client: ConversationIpcClient, previous: ConversationClientSnapshot, refreshed: boolean): Promise<ConversationClientSnapshot> {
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
        else if (next.readStatus !== 'reading' && (!refreshed || next.items !== previous.items)) finish(next);
      };
      const unsubscribe = client.subscribe(observe);
      const timeout = setTimeout(() => finish(new Error('Director dashboard read timed out')), READ_TIMEOUT_MS);
      observe();
    });
  }
}
