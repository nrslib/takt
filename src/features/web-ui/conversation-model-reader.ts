import type { ConversationModel } from '../../shared/types/conversation-model.js';
import { MessageChannel, Worker } from 'node:worker_threads';
import type { ConversationDisplayAssignment, ConversationModelOverrides } from '../manager/conversationPort.js';

export interface ConversationModelInput {
  assignment: ConversationDisplayAssignment;
  configDirectory: string;
  overrides: ConversationModelOverrides;
}

// Configuration resolution uses synchronous file reads. Keep them off the Web server event loop.
export class ConversationModelReader {
  private worker?: Worker;
  private ready = false;
  private retryAfter = 0;
  private closed = false;
  private pending = 0;

  async read(input: ConversationModelInput): Promise<ConversationModel | 'loading'> {
    if (this.closed || Date.now() < this.retryAfter || this.pending >= 32) return null;
    if (!this.worker) {
      try {
        const worker = new Worker(new URL('./conversation-model-worker.js', import.meta.url), {
          execArgv: import.meta.url.endsWith('.ts') ? ['--import', 'tsx'] : [],
          env: { ...process.env, TAKT_CONFIG_DIR: input.configDirectory, TAKT_SLACK_APP_TOKEN: undefined, TAKT_SLACK_BOT_TOKEN: undefined },
        });
        this.ready = false;
        worker.once('message', () => { if (this.worker === worker) this.ready = true; });
        const reset = () => {
          if (this.worker !== worker) return;
          this.worker = undefined;
          this.retryAfter = Date.now() + 30_000;
        };
        worker.once('error', reset);
        worker.once('exit', reset);
        worker.unref();
        this.worker = worker;
      } catch {
        return null;
      }
    }
    // The normal dashboard refresh will ask again without delaying the first response.
    if (!this.ready) return 'loading';
    const { port1, port2 } = new MessageChannel();
    try {
      this.worker.postMessage({ input, port: port2 }, [port2]);
      this.pending++;
      return new Promise<ConversationModel>((resolve) => {
        // A slow read still counts toward capacity until the worker closes its port.
        const timer = setTimeout(() => { port1.unref(); resolve(null); }, 500);
        port1.once('message', resolve);
        port1.once('close', () => {
          this.pending--;
          clearTimeout(timer);
          resolve(null);
        });
      });
    } catch {
      port1.close();
      port2.close();
      return null;
    }
  }

  close(): void {
    this.closed = true;
    void this.worker?.terminate();
  }
}
