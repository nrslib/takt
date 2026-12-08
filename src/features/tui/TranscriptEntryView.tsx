import { Box, Static, Text, useStdout } from 'ink';
import { Fragment, memo, type ReactElement } from 'react';
import type { UserMessageColors } from './terminalColors.js';
import { ASSISTANT_MARKER, QUEUE_RECEIPT_MARKER, THINKING_MARKER, TOOL_MARKER, USER_MARKER, MARKER_WIDTH, TRANSCRIPT_SEPARATOR,
  formatTranscriptEntryOutput, formatTranscriptSeparatorOutput, transcriptEntryText } from './transcriptOutput.js';

/** `thinking` and `tool` are the finished work of a turn, committed once ahead of its reply. */
type TranscriptRole = 'system' | 'user' | 'assistant' | 'thinking' | 'tool' | 'queue_receipt';

export interface TranscriptEntry {
  readonly role: TranscriptRole;
  readonly content: string;
  readonly isSpeech?: boolean;
  /** A failure of this run: drawn with the running takt version under it, never stored with it. */
  readonly isError?: true;
}

export interface TranscriptEntryViewProps {
  readonly entry: TranscriptEntry;
  readonly userMessageColors: UserMessageColors;
}

export interface TranscriptViewProps {
  readonly entries: readonly TranscriptEntry[];
  readonly userMessageColors: UserMessageColors;
}

/**
 * Every entry is one marker plus its text, with no speaker heading: the marker
 * column is what tells the two apart, and the text box that follows it starts at
 * the same column on every row, so a wrapped or multi-line message stays aligned
 * under its own marker.
 */
export function TranscriptEntryView({ entry, userMessageColors }: TranscriptEntryViewProps): ReactElement {
  if (entry.role === 'system') {
    return (
      <Box marginBottom={1} paddingLeft={MARKER_WIDTH}>
        <Text dimColor>{transcriptEntryText(entry)}</Text>
      </Box>
    );
  }

  if (entry.role === 'thinking' || entry.role === 'tool') {
    return (
      <Box marginBottom={1}>
        <Text dimColor>{entry.role === 'thinking' ? THINKING_MARKER : TOOL_MARKER}</Text>
        <Text dimColor>{entry.content}</Text>
      </Box>
    );
  }

  if (entry.role === 'user') {
    return (
      <Box
        width="100%"
        paddingY={1}
        marginBottom={1}
        backgroundColor={userMessageColors.background}
      >
        <Text color={userMessageColors.foreground}>{USER_MARKER}</Text>
        <Text color={userMessageColors.foreground}>{entry.content}</Text>
      </Box>
    );
  }

  const isQueueReceipt = entry.role === 'queue_receipt';
  return (
    <Box marginBottom={1}>
      <Text color={isQueueReceipt ? 'gray' : 'white'}>{isQueueReceipt ? QUEUE_RECEIPT_MARKER : ASSISTANT_MARKER}</Text>
      <Text color={isQueueReceipt ? 'gray' : undefined}>{entry.content}</Text>
    </Box>
  );
}

/** Commits each entry once, using native TTY wrapping and children-based fallback output. */
function TranscriptViewComponent({ entries, userMessageColors }: TranscriptViewProps): ReactElement {
  const { stdout } = useStdout();
  const hasSeparatorBefore = (entry: TranscriptEntry, index: number): boolean =>
    entry.isSpeech === true && entries[index - 1]?.isSpeech === true;
  return (
    <Static
      items={[...entries]}
      style={{ width: '100%' }}
      renderOutput={stdout.isTTY ? (entry, index) =>
        (hasSeparatorBefore(entry, index) ? formatTranscriptSeparatorOutput(stdout.columns) : '')
        + formatTranscriptEntryOutput(entry, userMessageColors) : undefined}
    >
      {(entry, index) => (
        <Fragment key={index}>
          {hasSeparatorBefore(entry, index) && <Box height={1} overflow="hidden">
            <Text color="gray" wrap="hard">{TRANSCRIPT_SEPARATOR}</Text>
          </Box>}
          <TranscriptEntryView entry={entry} userMessageColors={userMessageColors} />
        </Fragment>
      )}
    </Static>
  );
}

export const TranscriptView = memo(TranscriptViewComponent);
TranscriptView.displayName = 'TranscriptView';
