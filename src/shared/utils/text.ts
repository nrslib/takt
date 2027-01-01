/**
 * Text display width utilities
 *
 * Pure functions for calculating and truncating text based on
 * terminal display width, with full-width (CJK) character support.
 */

import stringWidth from 'string-width';
import { truncateUtf8 } from './utf8.js';
import { MAX_AGENT_FAILURE_MESSAGE_BYTES } from '../types/agent-failure.js';

export const MAX_TERMINAL_OUTPUT_BYTES = MAX_AGENT_FAILURE_MESSAGE_BYTES;

/** Check if a Unicode code point occupies 2 terminal columns. */
export function isFullWidth(code: number): boolean {
  return Number.isInteger(code) && code >= 0 && code <= 0x10ffff
    && stringWidth(String.fromCodePoint(code)) === 2;
}

/** Calculate the display width of a plain text string. */
export function getDisplayWidth(text: string): number {
  return stringWidth(text);
}

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

// CSI (Control Sequence Introducer): ESC [ ... final_byte
// OSC (Operating System Command): ESC ] ... (ST | BEL)
// Other escape: ESC followed by a single character
// eslint-disable-next-line no-control-regex
const ANSI_PATTERN = /\x1b\[[0-9;]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[^[\]]/g;

/**
 * Strip all ANSI escape sequences from a string.
 * Removes CSI sequences (colors, cursor motion, etc.),
 * OSC sequences, and other single-character escape codes.
 */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, '');
}

const ANSI_OR_WHITESPACE = new RegExp(`${ANSI_PATTERN.source}|\\s+`, 'y');

export function hasTextAfterAnsi(text: string, start = 0): boolean {
  let cursor = start;
  ANSI_OR_WHITESPACE.lastIndex = start;
  while (ANSI_OR_WHITESPACE.test(text)) cursor = ANSI_OR_WHITESPACE.lastIndex;
  return cursor < text.length;
}

/**
 * Sanitize terminal-bound text by removing ANSI escapes and visualizing control characters.
 */
export function sanitizeTerminalText(text: string): string {
  return sanitizeTerminalControls(text, false);
}

/** Sanitize streamed terminal text while preserving LF and TAB and removing CR. */
export function sanitizeTerminalStreamText(text: string): string {
  return sanitizeTerminalControls(text, true);
}

function sanitizeTerminalControls(text: string, preserveWhitespace: boolean): string {
  const stripped = stripAnsi(text);
  let sanitized = '';

  for (const char of stripped) {
    if (preserveWhitespace && char === '\r') continue;
    if (preserveWhitespace && (char === '\n' || char === '\t')) {
      sanitized += char;
      continue;
    }
    const code = char.codePointAt(0) ?? 0;
    // C0 controls, DEL, and C1 controls (0x80-0x9f: 8-bit CSI/OSC introducers)
    if ((code >= 0x00 && code <= 0x1f) || (code >= 0x7f && code <= 0x9f)) {
      switch (char) {
        case '\n':
          sanitized += '\\n';
          break;
        case '\r':
          sanitized += '\\r';
          break;
        case '\t':
          sanitized += '\\t';
          break;
        default:
          sanitized += `\\x${code.toString(16).padStart(2, '0')}`;
          break;
      }
      continue;
    }

    sanitized += char;
  }

  return sanitized;
}

const TRUNCATION_MARKER_PATTERN = /\[TRUNCATED: [^\]]+\]$/;

export function truncateUtf8WithMarker(
  text: string,
  maxBytes: number,
  createMarker: (omittedBytes: number) => string,
): string {
  const totalBytes = Buffer.byteLength(text, 'utf8');
  if (totalBytes <= maxBytes) {
    return text;
  }
  if (maxBytes <= 0) {
    return '';
  }

  let prefixBytes = maxBytes;
  while (true) {
    const prefix = truncateUtf8(text, prefixBytes);
    const marker = createMarker(totalBytes - prefix.bytes);
    const markerBytes = Buffer.byteLength(marker, 'utf8');
    if (markerBytes >= maxBytes) {
      return truncateUtf8(marker, maxBytes).value;
    }

    const nextPrefixBytes = maxBytes - markerBytes;
    if (nextPrefixBytes >= prefix.bytes) {
      return `${prefix.value}${marker}`;
    }
    prefixBytes = nextPrefixBytes;
  }
}

export function truncateUtf8PreservingMarker(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return text;
  }

  const marker = text.match(TRUNCATION_MARKER_PATTERN)?.[0];
  return truncateUtf8WithMarker(
    text,
    maxBytes,
    marker === undefined
      ? (omittedBytes) => `[TRUNCATED: ${omittedBytes} bytes]`
      : () => marker,
  );
}

export function sanitizeTerminalTextWithinBytes(
  text: string,
  maxBytes: number,
): string {
  const sanitized = sanitizeTerminalText(text);
  return truncateUtf8PreservingMarker(sanitized, maxBytes);
}

/**
 * Truncate plain text to fit within maxWidth display columns.
 * Appends '…' if truncated. The ellipsis itself counts as 1 column.
 */
export function truncateText(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return '';
  let width = 0;
  let i = 0;
  for (const { segment } of graphemeSegmenter.segment(text)) {
    const segmentWidth = stringWidth(segment);
    if (width + segmentWidth > maxWidth - 1) {
      // Not enough room; truncate and add ellipsis
      return text.slice(0, i) + '…';
    }
    width += segmentWidth;
    i += segment.length;
  }
  return text;
}
