import { useEffect, useState } from 'react';
import type { ConversationPage } from '../../../src/features/web-ui/director-api.js';
import { getDirectorState } from '../../public/api.js';
import { pollWhileVisible } from '../shared/poll-while-visible.js';

export function useProposalPage(target: string | null, refreshVersion: number) {
  const [result, setResult] = useState<{ target: string; page: ConversationPage | null; error?: string }>();
  if (result !== undefined && result.target !== target) setResult(undefined);
  useEffect(() => {
    if (target === null) return;
    return pollWhileVisible(async (signal) => {
      try {
        const { conversation } = await getDirectorState(target, null, signal);
        if (!signal.aborted) setResult({ target, page: conversation ?? null });
      } catch (error) {
        if (!signal.aborted) setResult({ target, page: null, error: error instanceof Error ? error.message : String(error) });
      }
    });
  }, [target, refreshVersion]);
  return result?.target === target ? result : undefined;
}
