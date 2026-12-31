import type { ChildProcess } from 'node:child_process';
import { EventEmitter, once } from 'node:events';

export function observeSummaryChild(child: ChildProcess) {
  const messages: unknown[] = [];
  const updates = new EventEmitter();
  let stopped: { code: number | null; signal: NodeJS.Signals | null } | Error | undefined;
  child.on('message', (message: unknown) => {
    messages.push(message);
    updates.emit('update');
  });
  child.once('exit', (code, signal) => {
    stopped = { code, signal };
    updates.emit('update');
  });
  child.once('error', (error) => {
    stopped = error;
    updates.emit('update');
  });

  async function waitFor<T>(read: () => T | undefined, label: string, timeout: number): Promise<T> {
    const signal = AbortSignal.timeout(timeout);
    for (;;) {
      const value = read();
      if (value !== undefined) return value;
      await once(updates, 'update', { signal }).catch((error: unknown) => {
        throw new Error('Timed out waiting for fixture ' + label, { cause: error });
      });
    }
  }

  return {
    message(timeout = 10_000) {
      return waitFor(() => {
        if (messages.length > 0) return { value: messages.shift() };
        if (stopped !== undefined) throw new Error('Fixture stopped before sending the expected message', { cause: stopped });
        return undefined;
      }, 'message', timeout).then(({ value }) => value);
    },
    exit(timeout = 10_000) {
      return waitFor(() => {
        if (stopped instanceof Error) throw stopped;
        return stopped;
      }, 'exit', timeout);
    },
    async stop() {
      if (stopped === undefined) child.kill('SIGKILL');
      if (child.pid !== undefined) await this.exit(5_000);
    },
  };
}
