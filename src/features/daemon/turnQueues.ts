import type { AcceptedEvent } from '../../core/daemon/events.js';
import type { TurnQueues } from '../../core/daemon/ports.js';

interface Entry {
  event: AcceptedEvent;
  state: 'saving' | 'queued' | 'running' | 'deferred';
}

export function createTurnQueues(): TurnQueues {
  const human: Entry[] = [];
  const other: Entry[] = [];
  const entries = () => [...human, ...other];
  const get = (eventId: string): Entry => {
    const entry = entries().find(({ event }) => event.eventId === eventId);
    if (entry === undefined) throw new Error(`Unknown queued event: ${eventId}`);
    return entry;
  };
  return {
    add(event) {
      if (entries().some((entry) => entry.event.eventId === event.eventId)) throw new Error(`Duplicate queued event: ${event.eventId}`);
      const lane = event.lane === 'human' ? human : other;
      lane.push({ event, state: 'saving' });
      lane.sort((a, b) => a.event.acceptedSequence - b.event.acceptedSequence);
    },
    confirm(eventId) { get(eventId).state = 'queued'; },
    peekNext(conversationState) {
      // 受付保存中や通常の会話占有中は、下位のキューに追い越させない。
      // 結果保存の失敗が確定した会話は、別の会話を止めないよう選択時だけ除外する。
      const waitingHumans = human.filter(({ event, state }) => state !== 'running'
        && conversationState(event.conversationId) !== 'settlement_failed');
      const waitingOthers = other.filter(({ event, state }) => (state === 'saving' || state === 'queued')
        && conversationState(event.conversationId) !== 'settlement_failed');
      const waitingEvents = waitingOthers.filter(({ event }) => event.event.kind !== 'patrol');
      const lane = waitingHumans.length > 0 ? waitingHumans : waitingEvents.length > 0 ? waitingEvents : waitingOthers;
      const blocked = new Set<string>();
      for (const { event, state } of lane) {
        if (blocked.has(event.conversationId)) continue;
        blocked.add(event.conversationId);
        if (state === 'queued' && conversationState(event.conversationId) === 'ready') return event;
      }
      return undefined;
    },
    markStarted(eventId) { get(eventId).state = 'running'; },
    defer(eventId) { get(eventId).state = 'deferred'; },
    resumeGoal(target) {
      for (const entry of other) {
        const event = entry.event.event;
        if (entry.state === 'deferred' && (event.kind === 'task_completed' || event.kind === 'task_failed')
          && event.task.goalId === target.goalId && ('repositoryDirectory' in target
            ? event.task.repositoryDirectory === target.repositoryDirectory : entry.event.conversationId === target.conversationId)) entry.state = 'queued';
      }
    },
    remove(eventId) {
      const entry = get(eventId);
      const lane = entry.event.lane === 'human' ? human : other;
      lane.splice(lane.indexOf(entry), 1);
    },
    pending(conversationId) {
      return entries().filter(({ event, state }) => event.conversationId === conversationId && state !== 'deferred').map(({ event }) => event);
    },
  };
}
