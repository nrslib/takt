import { useEffect, useState } from 'react';
import type { ConversationPage } from '../../../src/features/web-ui/director-api.js';
import { getDirectorState } from '../../public/api.js';
import { DIRECTOR } from '../shared/director-target.js';
import { pollWhileVisible } from '../shared/poll-while-visible.js';

export function useDirectorProposalPage(active: boolean, refreshVersion: number) {
  const [result, setResult] = useState<{ page: ConversationPage | null; error?: string }>();
  if (!active && result !== undefined) setResult(undefined);
  useEffect(() => {
    if (!active) return;
    return pollWhileVisible(async (signal) => {
      try {
        const { conversation } = await getDirectorState(DIRECTOR, null, signal);
        if (!signal.aborted) setResult({ page: conversation ?? null });
      } catch (error) {
        if (!signal.aborted) setResult({ page: null, error: error instanceof Error ? error.message : String(error) });
      }
    });
  }, [active, refreshVersion]);
  return active ? result : undefined;
}
