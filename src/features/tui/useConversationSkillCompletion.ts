import { useCallback, useRef } from 'react';
import type { Key } from 'ink';
import type { SlashCompletion } from './slashCompletion.js';
import { useSkillCompletion } from './useSkillCompletion.js';
import { useSlashCompletion } from './useSlashCompletion.js';

export function useConversationSkillCompletion(draft: string, enabled: boolean, fallback: readonly SlashCompletion[]) {
  const skill = useSkillCompletion(draft, enabled);
  const slash = useSlashCompletion(enabled ? skill.active ? skill.candidates : fallback : []);
  const tabReady = useRef(false);
  const reset = useCallback((): void => { tabReady.current = false; slash.reset(); }, [slash.reset]);
  const handleInput = (key: Key, complete: (text: string) => void): boolean => {
    if (skill.active && key.tab) {
      if (slash.completions.length === 1 || tabReady.current) {
        const selected = slash.completions[slash.completionIndex];
        if (selected !== undefined) complete(selected.command);
      } else if (slash.completions.length > 1) tabReady.current = true;
      return true;
    }
    if (skill.active && slash.completions.length > 0 && (key.upArrow || key.downArrow)) tabReady.current = true;
    return slash.handleInput(key, complete);
  };
  return { ...slash, active: skill.active, reset, handleInput };
}
