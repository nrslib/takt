import { useEffect, useState } from 'react';
import { listSkillNames } from './skillFiles.js';
import { parseSkillCompletion, SKILL_PREFIX, SKILL_TOOLS } from './skillInput.js';
import type { SlashCompletion } from './slashCompletion.js';

export function useSkillCompletion(draft: string, enabled: boolean): {
  readonly active: boolean;
  readonly candidates: readonly SlashCompletion[];
} {
  const [loaded, setLoaded] = useState<{ draft: string; candidates: readonly SlashCompletion[] } | null>(null);
  useEffect(() => {
    const query = enabled ? parseSkillCompletion(draft) : null;
    if (query?.kind !== 'name') return;
    let current = true;
    void listSkillNames(query.tool).then((names) => {
      if (!current) return;
      setLoaded({
        draft,
        candidates: names.filter((name) => name.startsWith(query.prefix))
          .map((name) => ({ command: `${SKILL_PREFIX}${query.tool}:${name}`, description: '' })),
      });
    });
    return () => { current = false; };
  }, [draft, enabled]);
  const query = enabled ? parseSkillCompletion(draft) : null;
  const candidates = query?.kind === 'tool'
    ? SKILL_TOOLS.filter((tool) => tool.startsWith(query.prefix))
      .map((tool) => ({ command: `${SKILL_PREFIX}${tool}:`, description: '' }))
    : query?.kind === 'name' && loaded?.draft === draft ? loaded.candidates : [];
  return { active: enabled && draft.startsWith(SKILL_PREFIX), candidates };
}
