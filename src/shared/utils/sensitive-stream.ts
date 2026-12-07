import {
  collectEmbeddedSensitiveValues, maskSensitiveRanges, sensitiveTextRanges, substringSensitiveRanges, REDACTED_VALUE,
  type SensitiveRange,
} from './sensitive-text.js';
import { createBoundedSensitiveValues, type BoundedSensitiveValues } from './sensitive-value.js';
import { sliceUtf8 } from './utf8.js';

const PEM_BEGIN = /-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY)-----/u;
const SENSITIVE_PREVIEW_BYTES = 8 * 1024;
const MAX_PENDING_SENSITIVE_LINE_LENGTH = 10_000;

function maskingRanges(text: string, values: BoundedSensitiveValues): SensitiveRange[] {
  const found = new Set<string>();
  collectEmbeddedSensitiveValues(text, found);
  values.collect({ token: [...found] });
  return sensitiveTextRanges(text, values.values);
}

export interface SensitiveTextStreamRedactor {
  /** 渡された秘密値と、出力の中で見つかった秘密値。 */
  readonly sensitiveValues: BoundedSensitiveValues;
  write(text: string, source: unknown, substringValues?: readonly string[]): string;
  flush(source: unknown, substringValues?: readonly string[]): string;
  /** まだ確定していない末尾を、マスクして返す。 */
  preview(source: unknown, substringValues?: readonly string[]): string;
}

export interface SensitiveTextCommit {
  readonly text: string;
  readonly ranges: readonly SensitiveRange[];
}

function pendingSensitiveValueRanges(text: string): SensitiveRange[] {
  // ストリーム用にキーや区切りの検出規則を複製しない。'@' は、まだ '@' が届いていない URL の認証情報を保留するため。
  return ['', '"', "'", '\\"', '@'].flatMap((quote) =>
    sensitiveTextRanges(text + 'x' + quote, new Set())
      .filter((range) => range.end > text.length)
      .map((range) => ({ start: range.start, end: text.length })));
}

function knownValuePrefixSuffixRanges(text: string, values: ReadonlySet<string>): SensitiveRange[] {
  const ranges: SensitiveRange[] = [];
  for (const value of values) {
    const length = longestValuePrefixAtEnd(text, value);
    if (length > 0) ranges.push({ start: text.length - length, end: text.length });
  }
  return ranges;
}

// text の末尾と一致する、value の真の接頭辞のうち最も長いものの長さ。
// 接頭辞を長い順に endsWith で試すと、長い値（パスワード全体など）で値の長さの2乗になるので、
// KMP の失敗関数で value の先頭と text の末尾を1回ずつ読む。
function longestValuePrefixAtEnd(text: string, value: string): number {
  const limit = Math.min(value.length - 1, text.length);
  if (limit <= 0) return 0;
  const failure = new Int32Array(limit);
  for (let i = 1, k = 0; i < limit; i++) {
    while (k > 0 && value[i] !== value[k]) k = failure[k - 1]!;
    if (value[i] === value[k]) k++;
    failure[i] = k;
  }
  let matched = 0;
  for (let i = text.length - limit; i < text.length; i++) {
    while (matched > 0 && text[i] !== value[matched]) matched = failure[matched - 1]!;
    if (text[i] === value[matched]) matched++;
  }
  return matched;
}

/** Complete value-bearing lines and closed PEM blocks become append-only output. */
export class SensitiveTextStreamBuffer {
  readonly sensitiveValues = createBoundedSensitiveValues();
  private pending = '';
  private pemLabel: string | undefined;
  private tokenContinuation: 'github' | 'openai' | 'slack' | undefined;

  write(text: string, source: unknown, substringValues: readonly string[] = []): SensitiveTextCommit {
    this.sensitiveValues.collect(source);
    let committed = '';
    const ranges: SensitiveRange[] = [];
    if (this.tokenContinuation !== undefined) {
      const kind = this.tokenContinuation;
      let offset = 0;
      while (offset < text.length && isTokenContinuationCharacter(kind, text[offset]!)) offset++;
      if (offset === text.length) return { text: '', ranges: [] };
      this.tokenContinuation = undefined;
      text = text.slice(offset);
    }
    this.pending += text;
    const take = (end: number): void => {
      const unit = this.take(end, substringValues);
      for (const range of unit.ranges) ranges.push({ start: committed.length + range.start, end: committed.length + range.end });
      committed += unit.text;
    };
    while (this.pending !== '') {
      if (this.pemLabel !== undefined) {
        const closing = `-----END ${this.pemLabel}-----`;
        const end = this.pending.indexOf(closing);
        if (end < 0) break;
        take(end + closing.length);
        continue;
      }
      let newline = this.pending.indexOf('\n');
      while (newline >= 0 && pendingSensitiveValueRanges(this.pending.slice(0, newline + 1)).length > 0) {
        newline = this.pending.indexOf('\n', newline + 1);
      }
      const line = newline < 0 ? this.pending : this.pending.slice(0, newline + 1);
      const begin = PEM_BEGIN.exec(line);
      if (begin !== null) {
        this.pemLabel = begin[1]!;
        continue;
      }
      if (newline >= 0) { take(newline + 1); continue; }
      if (this.pending.length > MAX_PENDING_SENSITIVE_LINE_LENGTH) {
        const longestKnownValue = Math.max(0, ...[...this.sensitiveValues.values, ...substringValues].map((value) => value.length));
        let commitEnd = this.pending.length - Math.max(0, longestKnownValue - 1);
        const sensitiveRanges = sensitiveTextRanges(this.pending, this.sensitiveValues.values);
        const substringRanges = substringSensitiveRanges(this.pending, substringValues);
        let changed = true;
        while (changed && commitEnd > 0) {
          changed = false;
          for (const range of [...sensitiveRanges, ...substringRanges]) {
            if (range.start < commitEnd && range.end > commitEnd) {
              commitEnd = range.contextStart ?? range.start;
              changed = true;
            }
          }
        }
        if (commitEnd > 0) {
          take(commitEnd);
          if (this.pending !== '') continue;
        } else {
          const openToken = sensitiveRanges.find((range) => range.tokenKind !== undefined && range.end === this.pending.length);
          if (openToken?.tokenKind !== undefined) {
            const unit = this.take(this.pending.length, substringValues);
            for (const range of unit.ranges) ranges.push({ start: committed.length + range.start, end: committed.length + range.end });
            committed += unit.text;
            this.tokenContinuation = openToken.tokenKind;
          }
        }
      }
      break;
    }
    return { text: committed, ranges };
  }

  flush(source: unknown, substringValues: readonly string[] = []): SensitiveTextCommit {
    this.sensitiveValues.collect(source);
    this.tokenContinuation = undefined;
    return this.take(this.pending.length, substringValues);
  }

  preview(source: unknown, substringValues: readonly string[] = []): string {
    if (this.tokenContinuation !== undefined) return '';
    if (this.pending === '') return '';
    this.sensitiveValues.collect(source);
    if (this.pemLabel !== undefined && this.pending.length > MAX_PENDING_SENSITIVE_LINE_LENGTH) return REDACTED_VALUE;
    const text = this.pending;
    // 左端で切れた秘密値も漏らさないため、保留中の文字列全体をマスクしてから切る。
    // previewだけの発見を、確定済みの候補へ持ち越さない。
    const values = createBoundedSensitiveValues();
    values.collect(this.sensitiveValues);
    const ranges = [
      ...maskingRanges(text, values),
      ...substringSensitiveRanges(text, substringValues),
      ...pendingSensitiveValueRanges(text),
      ...knownValuePrefixSuffixRanges(text, values.values),
    ];
    return sliceUtf8(maskSensitiveRanges(text, ranges), 0, SENSITIVE_PREVIEW_BYTES, true).content;
  }

  private take(end: number, substringValues: readonly string[]): SensitiveTextCommit {
    const text = this.pending.slice(0, end);
    this.pending = this.pending.slice(end);
    this.pemLabel = undefined;
    return {
      text,
      ranges: [
        ...maskingRanges(text, this.sensitiveValues),
        ...substringSensitiveRanges(text, substringValues),
        ...knownValuePrefixSuffixRanges(text, this.sensitiveValues.values),
      ],
    };
  }
}

function isTokenContinuationCharacter(kind: 'github' | 'openai' | 'slack', character: string): boolean {
  if (kind === 'github') return /[A-Za-z0-9_]/u.test(character);
  if (kind === 'openai') return /[A-Za-z0-9_-]/u.test(character);
  return /[A-Za-z0-9-]/u.test(character);
}

export function sanitizeSensitiveTextStreamPreview(text: string, source: unknown, substringValues: readonly string[] = []): string {
  const buffer = new SensitiveTextStreamBuffer();
  const commit = buffer.write(text, source, substringValues);
  return maskSensitiveRanges(commit.text, commit.ranges) + buffer.preview(source, substringValues);
}

/** Preserve text/thinking ownership without moving text across provider channels. */
export function maskSensitiveTextChunks<T extends { text: string }>(commit: SensitiveTextCommit, chunks: T[]): {
  committed: T[]; pending: T[];
} {
  if (commit.text === '') return { committed: [], pending: chunks };
  const sensitive = new Uint8Array(commit.text.length);
  for (const range of commit.ranges) sensitive.fill(1, range.start, range.end);
  const committed: T[] = [];
  const pending: T[] = [];
  let offset = 0;
  for (const chunk of chunks) {
    const consumed = Math.min(chunk.text.length, Math.max(0, commit.text.length - offset));
    const ranges: SensitiveRange[] = [];
    for (let index = 0; index < consumed;) {
      if (sensitive[offset + index] !== 1) { index++; continue; }
      const start = index++;
      while (index < consumed && sensitive[offset + index] === 1) index++;
      ranges.push({ start, end: index });
    }
    if (consumed > 0) {
      const masked = maskSensitiveRanges(chunk.text.slice(0, consumed), ranges);
      const continues = sensitive[offset] === 1 && offset > 0 && sensitive[offset - 1] === 1;
      committed.push({ ...chunk, text: continues ? masked.slice(REDACTED_VALUE.length) : masked });
    }
    if (consumed < chunk.text.length) pending.push({ ...chunk, text: chunk.text.slice(consumed) });
    offset += chunk.text.length;
  }
  return { committed, pending };
}

export function createSensitiveTextStreamRedactor(): SensitiveTextStreamRedactor {
  const buffer = new SensitiveTextStreamBuffer();
  const mask = (commit: SensitiveTextCommit): string => maskSensitiveRanges(commit.text, commit.ranges);
  return {
    sensitiveValues: buffer.sensitiveValues,
    write: (text, source, substringValues) => mask(buffer.write(text, source, substringValues)),
    flush: (source, substringValues) => mask(buffer.flush(source, substringValues)),
    preview: (source, substringValues) => buffer.preview(source, substringValues),
  };
}
