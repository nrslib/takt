import chalk from 'chalk';
import { Terminal } from '@xterm/headless';
import { renderToString } from 'ink';
import { createElement } from 'react';
import { describe, expect, it } from 'vitest';
import { TranscriptEntryView, type TranscriptEntry } from '../features/tui/TranscriptEntryView.js';
import { formatTranscriptEntryOutput } from '../features/tui/transcriptOutput.js';
import { toDisplayText } from '../features/tui/displayText.js';
import { FALLBACK_USER_MESSAGE_COLORS } from '../features/tui/terminalColors.js';

/** Forces true-color output for an assertion and restores Chalk even on failure. */
function withColors<T>(test: () => T): T {
  const level = chalk.level;
  chalk.level = 3;
  try {
    return test();
  } finally {
    chalk.level = level;
  }
}

describe('formatTranscriptEntryOutput', () => {
  it('should emit dim system notices without a marker and preserve normal assistant output', () => {
    withColors(() => {
      const content = 'first\nsecond';
      const notice = formatTranscriptEntryOutput({ role: 'system', content }, FALLBACK_USER_MESSAGE_COLORS);
      const reply = formatTranscriptEntryOutput({ role: 'assistant', content }, FALLBACK_USER_MESSAGE_COLORS);
      expect(notice).toContain('\x1b[2m');
      expect(notice).not.toContain('●');
      expect(toDisplayText(notice)).toBe('  first\n  second\n\n');
      expect(reply).not.toContain('\x1b[2m');
      expect(reply).toContain('\x1b[37m● ');
      expect(toDisplayText(reply)).toBe('● first\n  second\n\n');
    });
  });

  it.each(['user', 'assistant', 'system'] as const)('should not hard-wrap a long %s paragraph', (role) => {
    const content = 'a long paragraph with spaces 日本語 '.repeat(100);
    const output = formatTranscriptEntryOutput({ role, content }, FALLBACK_USER_MESSAGE_COLORS);
    expect(toDisplayText(output)).toContain(content);
    expect(output).not.toMatch(/\x1b\[(?:2|3)J/);
  });

  it.each([
    { role: 'user', expected: '\n❯ first\n  second\n\n\n' },
    { role: 'assistant', expected: '● first\n  second\n\n' },
    { role: 'system', expected: '  first\n  second\n\n' },
  ] as const)('should preserve explicit source line breaks for $role', ({ role, expected }) => {
    const output = formatTranscriptEntryOutput({ role, content: 'first\nsecond' }, FALLBACK_USER_MESSAGE_COLORS);
    expect(toDisplayText(output)).toBe(expected);
  });

  it.each(['user', 'assistant', 'system'] as const)('should sanitize controls before emitting native %s output', (role) => {
    const entry: TranscriptEntry = {
      role,
      content: 'first\x1b[3Jsecond\n\x1b]0;untrusted title\x07tail\x9b?25ldone\r',
    };
    const output = formatTranscriptEntryOutput(entry, FALLBACK_USER_MESSAGE_COLORS);
    expect(toDisplayText(output)).toContain('firstsecond\n  taildone');
    expect(output).not.toContain('untrusted title');
    expect(output).not.toMatch(/\x1b\[3J|\x1b\]|\x9b|\r/);
  });

  it('should paint the user band without inserting width-dependent spaces', () => {
    withColors(() => {
      const output = formatTranscriptEntryOutput({ role: 'user', content: 'hello' }, FALLBACK_USER_MESSAGE_COLORS);
      expect(output).toContain('\x1b[48;2;66;69;75m');
      expect(output).toContain('\x1b[38;2;255;255;255m');
      expect(output.split('\x1b[K')).toHaveLength(4);
      expect(toDisplayText(output)).toBe('\n❯ hello\n\n\n');
    });
  });

  it('should keep the terminal-default foreground when the resolved colors omit it', () => {
    withColors(() => {
      const output = formatTranscriptEntryOutput({ role: 'user', content: 'hello' }, { background: '#d7d7d7' });
      expect(output).toContain('\x1b[48;2;215;215;215m');
      expect(output).not.toMatch(/\x1b\[(?:38;|39m)/);
    });
  });
});

describe('queued receipt rendering', () => {
  it.each(['native TTY', 'Ink fallback'] as const)('uses gray text and aligned continuation rows in %s', async (renderer) => {
    const columns = 8;
    const entry: TranscriptEntry = { role: 'queue_receipt', content: 'queued\nsecond' };
    const output = withColors(() => renderer === 'native TTY'
      ? formatTranscriptEntryOutput(entry, FALLBACK_USER_MESSAGE_COLORS)
      : renderToString(createElement(TranscriptEntryView, { entry, userMessageColors: FALLBACK_USER_MESSAGE_COLORS }), { columns }));
    const terminal = new Terminal({ cols: columns, rows: 8, convertEol: true, allowProposedApi: true });
    try {
      await new Promise<void>((resolve) => terminal.write(output, resolve));

      const first = terminal.buffer.active.getLine(0);
      const continuation = terminal.buffer.active.getLine(1);
      expect(first?.translateToString(true)).toBe('· queued');
      expect(continuation?.translateToString(true)).toBe('  second');
      expect(first?.getCell(0)?.getFgColor()).toBe(8);
      expect(first?.getCell(2)?.getFgColor()).toBe(8);
      expect(continuation?.getCell(7)?.getFgColor()).toBe(8);
    } finally {
      terminal.dispose();
    }
  });
});
