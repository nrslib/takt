import wrapAnsi from 'wrap-ansi';

export { toDisplayText, toSingleLineText } from '../../shared/utils/displayText.js';

/** Measures the rows consumed by Ink's default Text wrapping. */
export function countWrappedTextRows(text: string, columns: number): number {
  return text === '' ? 0 : wrapAnsi(text, Math.max(1, columns), { hard: true, trim: false }).split('\n').length;
}
