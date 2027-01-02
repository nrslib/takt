import type { Language } from '../../core/models/types.js';
import { loadTemplate } from './index.js';
import type { Phase1RecoveryContext } from '../types/phase1-recovery.js';

export function withPhase1RecoveryInformation(
  instruction: string,
  recovery: Phase1RecoveryContext | undefined,
  notesPresent: boolean,
  language: Language,
): string {
  if (recovery === undefined) return instruction;
  const tools = recovery.tools.length === 0
    ? (language === 'ja' ? 'ツールイベントの観測なし。実行がなかったことは意味しない。' : 'No tool events observed. This does not establish that no tools ran.')
    : recovery.tools.map((entry) => [
        entry.tool ?? (language === 'ja' ? '名称不明' : 'Unknown tool'),
        `tool_use: ${entry.toolUse}, tool_output: ${entry.toolOutput}, tool_result: ${entry.toolResult}`,
      ].join(': ')).join('\n');
  return [instruction, loadTemplate('parts/progress_notes_recovery', language, {
    failureReason: recovery.failureReason,
    tools,
    notes: language === 'ja' ? (notesPresent ? 'あり' : 'なし') : (notesPresent ? 'present' : 'absent'),
  }).trim()].join('\n\n');
}

/**
 * Every AI call receives the same progress notes guidance. Whether a call is recorded is decided
 * separately: only runAgent names a notes location in the instruction when storage exists.
 */
export function withProgressNotesGuidance(systemPrompt: string, language: Language): string {
  return [loadTemplate('progress_notes', language), systemPrompt]
    .filter((part) => part.length > 0)
    .join('\n\n');
}
