import type { ConversationAssignment } from '../../infra/conversations/schema.js';
import { conversationId } from '../../infra/conversations/identity.js';
import { ConversationIpcClient, type ConversationClientSnapshot } from '../manager/conversationIpcClient.js';
import type { ConversationCommand, OperationResult } from '../manager/conversationPort.js';

const IDLE_MS = 60_000;
const READ_TIMEOUT_MS = 10_000;
const MAX_CLIENTS = 8;
const RESULT_WAIT_MS = 15_000;

type ClientEntry = { client: ConversationIpcClient; users: number; timeout?: NodeJS.Timeout; read?: Promise<ConversationClientSnapshot> };

export class DirectorConversations {
  private readonly clients = new Map<string, ClientEntry>();
  private closed = false;

  constructor(private readonly configDirectory: string) {}

  read(assignment: ConversationAssignment): Promise<ConversationClientSnapshot> {
    return this.use(assignment, async (entry) => {
      entry.read ??= this.readLatest(entry.client).finally(() => { entry.read = undefined; });
      const snapshot = await entry.read;
      if (snapshot.state?.conversationId !== conversationId(assignment)) throw new Error('Conversation assignment changed');
      return snapshot;
    });
  }

  submit(assignment: ConversationAssignment, command: ConversationCommand) {
    return this.use(assignment, async ({ client }) => {
      const snapshot = await this.waitForRead(client, client.getSnapshot(), false);
      if (snapshot.state?.conversationId !== conversationId(assignment)) throw new Error('Conversation assignment changed');
      if (command.kind === 'message') return { submission: await client.submit(command), result: undefined };
      return this.submitWithResult(client, command);
    });
  }

  private async submitWithResult(client: ConversationIpcClient, command: ConversationCommand) {
    let operationId: string | undefined;
    let finish: (result: OperationResult | undefined) => void = () => {};
    const completed = new Promise<OperationResult | undefined>((resolve) => { finish = resolve; });
    const unsubscribeOutput = client.onOutput((output) => {
      if (output.kind === 'result' && output.operationId === operationId) finish(output.result);
    });
    const unsubscribeConnection = client.subscribe(() => {
      if (client.getSnapshot().connection === 'disconnected') finish(undefined);
    });
    const timer = setTimeout(() => finish(undefined), RESULT_WAIT_MS);
    try {
      const submission = await client.submit(command, (id) => { operationId = id; });
      const result = submission.kind === 'accepted' ? await completed : undefined;
      return { submission, result };
    } finally {
      clearTimeout(timer);
      unsubscribeOutput();
      unsubscribeConnection();
    }
  }

  workers() {
    return this.use({ kind: 'daemon' }, ({ client }) => client.inspectWorkers());
  }

  close(): void {
    this.closed = true;
    for (const [id, entry] of this.clients) this.remove(id, entry);
  }

  private async use<T>(assignment: ConversationAssignment, run: (entry: ClientEntry) => Promise<T>): Promise<T> {
    const id = conversationId(assignment);
    const entry = this.acquire(assignment, id);
    try {
      await entry.client.connect();
      return await run(entry);
    } finally {
      entry.users--;
      if (entry.users === 0 && this.clients.get(id) === entry) {
        entry.timeout = setTimeout(() => this.remove(id, entry), IDLE_MS);
        entry.timeout.unref();
      }
    }
  }

  private acquire(assignment: ConversationAssignment, id: string): ClientEntry {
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
      client: new ConversationIpcClient(assignment, undefined, { globalConfigDirectory: this.configDirectory, reconnect: false }),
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

  private async readLatest(client: ConversationIpcClient): Promise<ConversationClientSnapshot> {
    const previous = client.getSnapshot();
    if (previous.readStatus !== 'reading') await client.refresh();
    return this.waitForRead(client, previous, previous.readStatus !== 'reading');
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
