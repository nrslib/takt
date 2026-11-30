import type { ChildProcess } from 'node:child_process';
import { createReadStream, statSync } from 'node:fs';
import { findObservedCodexRollout, type CodexRolloutObservation } from './compaction.js';

const ROLLOUT_POLL_MS = 100;

interface RolloutRecord {
  type?: string;
  payload?: { type?: string; turn_id?: string; reason?: string; error?: unknown; replacement_history?: unknown };
}

/** Interrupts the native POSIX exec turn only after its replacement history is visible on disk. */
export function createCodexCompactionInterrupt(
  observation: CodexRolloutObservation,
  signal: AbortSignal,
) {
  let child: ChildProcess | undefined;
  let sessionId: string | undefined;
  let rolloutPath: string | undefined;
  let offset = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reading: Promise<void> | undefined;
  let stopped = false;
  let turnId: string | undefined;
  let pendingCompaction = false;
  let compactedTurn: string | undefined;
  let terminalTurn: string | undefined;
  let requestedTurn: string | undefined;
  let interruptedTurn: string | undefined;

  function observe({ type, payload }: RolloutRecord): void {
    if (type === 'event_msg' && payload?.type === 'task_started') {
      turnId = payload.turn_id;
      pendingCompaction = false;
      compactedTurn = undefined;
    } else if (type === 'compacted') {
      pendingCompaction = Array.isArray(payload?.replacement_history) && payload.replacement_history.length > 0;
    } else if (type === 'turn_context' && pendingCompaction) {
      // The paired turn context binds the committed replacement to its owning turn.
      if (typeof payload?.turn_id === 'string' && (turnId === undefined || turnId === payload.turn_id)) {
        compactedTurn = payload.turn_id;
      }
      pendingCompaction = false;
    } else if (type === 'event_msg' && (payload?.type === 'task_complete' || payload?.type === 'turn_aborted')) {
      terminalTurn = payload.turn_id;
      if (payload.type === 'turn_aborted' && payload.reason === 'interrupted' && payload.error == null) {
        interruptedTurn = payload.turn_id;
      }
    }
  }

  async function readAppendedRecords(): Promise<void> {
    if (sessionId === undefined) return;
    rolloutPath ??= findObservedCodexRollout(observation, sessionId);
    if (rolloutPath === undefined) return;
    const size = statSync(rolloutPath).size;
    if (size < offset) throw new Error('Codex rollout was truncated during the turn');
    if (size === offset) return;
    const input = createReadStream(rolloutPath, { start: offset, end: size - 1, encoding: 'utf8' });
    let parts: string[] = [];
    for await (const chunk of input as AsyncIterable<string>) {
      const lines = chunk.split('\n');
      const tail = lines.pop()!;
      for (const segment of lines) {
        const line = parts.length === 0 ? segment : [...parts, segment].join('');
        parts = [];
        if (line !== '') observe(JSON.parse(line) as RolloutRecord);
        offset += Buffer.byteLength(line) + 1;
      }
      if (tail !== '') parts.push(tail);
    }
    // Leave the offset at the start of any unfinished line; the writer can still append to it.
  }

  function stopWatching(): void {
    stopped = true;
    clearTimeout(timer);
  }

  function schedule(): void {
    if (stopped || signal.aborted) return;
    timer = setTimeout(() => {
      reading = readAppendedRecords().then(() => {
        if (!stopped && !signal.aborted && compactedTurn !== undefined && compactedTurn !== terminalTurn
          && child?.exitCode === null && child.signalCode === null && !child.killed && child.kill('SIGINT')) {
          // In native Codex exec 0.164, SIGINT invokes the in-process turn/interrupt RPC.
          requestedTurn = compactedTurn;
          stopWatching();
        } else {
          schedule();
        }
      }).catch(stopWatching);
    }, ROLLOUT_POLL_MS);
    timer.unref();
  }

  return {
    capture: (process: ChildProcess) => { child = process; },
    start: (id: string | undefined) => {
      if (child === undefined || id === undefined || sessionId !== undefined) return;
      sessionId = id;
      if (observation.initialSessionId === id) {
        // A resumed exec has acquired the thread before it emits turn.started.
        // Exclude any records written by a preceding owner while this exec was starting.
        rolloutPath = observation.rolloutPath;
        if (rolloutPath === undefined) return;
        try { offset = statSync(rolloutPath).size; } catch { return; }
      }
      schedule();
    },
    stopWatching,
    wasRequested: (): boolean => requestedTurn !== undefined,
    confirmStopped: async (): Promise<boolean> => {
      stopWatching();
      await reading;
      if (requestedTurn === undefined || child?.exitCode !== 1 || child.signalCode !== null || signal.aborted) return false;
      try {
        await readAppendedRecords();
        return requestedTurn === interruptedTurn;
      } catch {
        return false;
      }
    },
  };
}
