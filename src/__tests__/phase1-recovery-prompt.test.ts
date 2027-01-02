import { beforeEach, describe, expect, it, vi } from 'vitest';
import { withPhase1RecoveryInformation } from '../shared/prompts/progress-notes.js';
import { loadTemplate } from '../shared/prompts/index.js';

vi.mock('../shared/prompts/index.js', () => ({ loadTemplate: vi.fn(() => 'rendered recovery') }));

describe('withPhase1RecoveryInformation', () => {
  beforeEach(() => vi.clearAllMocks());

  it('preserves the initial instruction without a recovery context', () => {
    expect(withPhase1RecoveryInformation('original', undefined, false, 'en')).toBe('original');
    expect(loadTemplate).not.toHaveBeenCalled();
  });

  it.each([
    { language: 'ja' as const, present: true, notes: 'あり', unknown: '名称不明' },
    { language: 'en' as const, present: false, notes: 'absent', unknown: 'Unknown tool' },
  ])('renders failure, separate counts and actual notes availability in $language', ({ language, present, notes, unknown }) => {
    expect(withPhase1RecoveryInformation('original', {
      failureReason: 'resume refused',
      tools: [{ tool: undefined, toolUse: 2, toolOutput: 3, toolResult: 1 }],
    }, present, language)).toBe('original\n\nrendered recovery');
    expect(loadTemplate).toHaveBeenCalledWith('parts/progress_notes_recovery', language, {
      failureReason: 'resume refused', notes,
      tools: `${unknown}: tool_use: 2, tool_output: 3, tool_result: 1`,
    });
  });

  it.each(['ja', 'en'] as const)('reports missing observations without inferring that no tools ran in %s', (language) => {
    withPhase1RecoveryInformation('original', { failureReason: 'empty', tools: [] }, false, language);
    expect(loadTemplate).toHaveBeenCalledWith('parts/progress_notes_recovery', language, expect.objectContaining({
      tools: expect.stringContaining(language === 'ja' ? '実行がなかったことは意味しない' : 'does not establish'),
    }));
  });
});
