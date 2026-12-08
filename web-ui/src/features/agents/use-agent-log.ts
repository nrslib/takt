import { useEffect, useState } from 'react';
import { getDirectorLog } from '../../../public/api.js';
import type { AgentLog, LogSubject } from '../../../../src/features/web-ui/director-api.js';
import { pollWhileVisible } from '../../shared/poll-while-visible.js';

export type DisplayLog = AgentLog | { status: 'loading' | 'unassigned'; events?: undefined; run?: undefined };
export type WorkerAvailability = 'loading' | 'available' | 'unavailable' | 'unsupported';

export function useAgentLog(subject: LogSubject | null, observing: boolean, availability: WorkerAvailability, refreshVersion: number): {
  log: DisplayLog;
  error?: string;
} {
  const [loaded, setLoaded] = useState<{ key: string; log: AgentLog; error?: string } | null>(null);
  const agent = subject !== null && 'agent' in subject ? subject.agent : undefined;
  const task = subject !== null && 'task' in subject ? subject.task : undefined;
  const key = JSON.stringify([agent, task]);
  const ready = agent !== undefined || availability === 'available';
  useEffect(() => {
    const lookup = agent !== undefined ? { agent } : task !== undefined ? { task } : null;
    if (!observing || !ready || lookup === null) {
      setLoaded(null);
      return;
    }
    return pollWhileVisible(async (signal) => {
      try {
        const log = await getDirectorLog(lookup, signal);
        if (!signal.aborted) setLoaded({ key, log });
      } catch (error) {
        if (!signal.aborted) {
          setLoaded({ key, log: { status: 'unavailable' }, error: error instanceof Error ? error.message : String(error) });
        }
      }
    });
  }, [agent, task, key, observing, ready, refreshVersion]);

  if (agent === undefined && (availability === 'unavailable' || availability === 'unsupported')) return { log: { status: 'unavailable' } };
  if (subject === null) return { log: { status: 'unassigned' } };
  return loaded?.key === key ? loaded : { log: { status: 'loading' } };
}
