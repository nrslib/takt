import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import type { TurnBusiness } from '../../features/daemonTurn/processRuntime.js';

/**
 * プロバイダーの SDK が `spawnManagedProcess` を通らずに起こした子（`detached` なし）の代わり。
 * 子孫の PID は `descendants:<pid>,...` の進捗で知らせる。
 *
 * - TAKT_TEST_TURN_ABORT=ignore（既定）: execute は決して終わらない。子のハンドルがイベントループを生かし続ける。
 * - TAKT_TEST_TURN_ABORT=honor: 中断で `interrupted` を返すが、子は残す。
 * - TAKT_TEST_TURN_DROPS_SIGTERM_LISTENERS=1: SDK が SIGTERM のリスナーを外した状況を作る。
 * - TAKT_TEST_TURN_DELAYED_CHILD_SHUTDOWN=1: 直接の子が SIGTERM を受け取ってから時間をおいて終了する。
 */
export function createTurnBusiness(): TurnBusiness {
  return {
    execute: async (_input, io) => {
      const sleeper = 'setInterval(() => {}, 1000)';
      const withGrandchild = process.env.TAKT_TEST_TURN_SPAWNS_GRANDCHILD === '1';
      const delayedChildShutdown = process.env.TAKT_TEST_TURN_DELAYED_CHILD_SHUTDOWN === '1';
      const script = withGrandchild
        ? `const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(sleeper)}], { stdio: 'ignore' });
           console.log(child.pid);
           ${sleeper}`
        : delayedChildShutdown
          ? `process.on('SIGTERM', () => setTimeout(() => process.exit(), 100)); console.log('ready'); ${sleeper}`
          : sleeper;
      const descendant = spawn(process.execPath, ['-e', script], {
        stdio: ['ignore', withGrandchild || delayedChildShutdown ? 'pipe' : 'ignore', 'ignore'],
      });
      const pids = [descendant.pid];
      if (descendant.stdout !== null) {
        const lines = createInterface({ input: descendant.stdout });
        try {
          const [pid] = await once(lines, 'line');
          if (withGrandchild) pids.push(Number(pid));
        } finally { lines.close(); }
      }
      if (process.env.TAKT_TEST_TURN_DROPS_SIGTERM_LISTENERS === '1') process.removeAllListeners('SIGTERM');
      await io.progress(`descendants:${pids.join(',')}`);
      if (process.env.TAKT_TEST_TURN_ABORT !== 'honor') return new Promise<never>(() => {});
      await new Promise<void>((resolve) => {
        if (io.signal.aborted) resolve();
        else io.signal.addEventListener('abort', () => { resolve(); }, { once: true });
      });
      return { kind: 'interrupted' };
    },
    close: async () => {},
  };
}
