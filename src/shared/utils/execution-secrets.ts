import { AsyncLocalStorage } from 'node:async_hooks';
import { executionEnvironmentSecrets } from './execution-env.js';
// Each remote task has its own process. Values registered here never affect the worker process.
let secrets: readonly string[] = [];
const scopedSecrets = new AsyncLocalStorage<readonly string[]>();

export function setExecutionSecrets(values: readonly string[]): void {
  secrets = [...new Set(values.filter((value) => value.length > 0))].sort((a, b) => b.length - a.length);
}

export function getExecutionSecrets(): readonly string[] { return [...secrets, ...executionEnvironmentSecrets(), ...(scopedSecrets.getStore() ?? [])]; }

export function withExecutionSecrets<T>(values: readonly (string | undefined)[], action: () => T): T {
  const active = values.filter((value): value is string => value !== undefined && value.length > 0);
  if (active.length === 0) return action();
  return scopedSecrets.run([...(scopedSecrets.getStore() ?? []), ...active], action);
}

export function withoutScopedExecutionSecrets<T>(action: () => T): T {
  return scopedSecrets.run([], action);
}

function executionSecretRepresentations(values: readonly string[]): string[] {
  return [...new Set(values.filter((value) => value.length > 0).flatMap((value) =>
    [value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value.toWellFormed())]))].sort((a, b) => b.length - a.length);
}

function redactRepresentations(text: string, representations: readonly string[]): string {
  if (representations.length === 0) return text;
  const pattern = new RegExp(representations.map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g');
  // A later storage boundary must not redact text inside an existing marker.
  return text.split('[REDACTED]').map((part) => part.replace(pattern, '[REDACTED]')).join('[REDACTED]');
}

export function redactExecutionSecrets(text: string, values: readonly string[] = getExecutionSecrets()): string {
  return redactRepresentations(text, executionSecretRepresentations(values));
}

/** A capture limit can discard the rest of a registered value on either stream. */
export function redactTruncatedExecutionSecrets(text: string, values: readonly string[]): string {
  const representations = executionSecretRepresentations(values);
  let suffixLength = 0;
  for (const representation of representations) {
    for (let length = Math.min(representation.length, text.length); length > suffixLength; length--) {
      if (text.endsWith(representation.slice(0, length))) {
        suffixLength = length;
        break;
      }
    }
  }
  const ranges: Array<{ start: number; end: number }> = [];
  if (representations.length > 0) {
    const pattern = new RegExp(representations.map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g');
    let offset = 0;
    for (const part of text.split('[REDACTED]')) {
      for (const match of part.matchAll(pattern)) {
        ranges.push({ start: offset + match.index!, end: offset + match.index! + match[0].length });
      }
      offset += part.length + '[REDACTED]'.length;
    }
  }
  if (suffixLength > 0) ranges.push({ start: text.length - suffixLength, end: text.length });
  const merged = ranges.flatMap((range) => {
    const pieces: Array<{ start: number; end: number }> = [range];
    let markerStart = text.indexOf('[REDACTED]');
    while (markerStart >= 0) {
      const markerEnd = markerStart + '[REDACTED]'.length;
      for (let index = pieces.length - 1; index >= 0; index--) {
        const piece = pieces[index]!;
        if (piece.start >= markerEnd || piece.end <= markerStart) continue;
        pieces.splice(index, 1,
          ...(piece.start < markerStart ? [{ start: piece.start, end: markerStart }] : []),
          ...(piece.end > markerEnd ? [{ start: markerEnd, end: piece.end }] : []));
      }
      markerStart = text.indexOf('[REDACTED]', markerEnd);
    }
    return pieces;
  }).sort((left, right) => left.start - right.start || left.end - right.end);
  const combined: Array<{ start: number; end: number }> = [];
  for (const range of merged) {
    const prior = combined.at(-1);
    if (prior !== undefined && range.start < prior.end) prior.end = Math.max(prior.end, range.end);
    else combined.push({ ...range });
  }
  let result = '';
  let cursor = 0;
  for (const range of combined) {
    result += text.slice(cursor, range.start) + '[REDACTED]';
    cursor = range.end;
  }
  result += text.slice(cursor);
  return result;
}

/** Redact JSON keys and string values without replacing serialization syntax. */
export function redactExecutionValue<T>(value: T): T {
  if (getExecutionSecrets().length === 0) return value;
  const serialized = JSON.stringify(value, (_key, entry: unknown) =>
    typeof entry === 'string' ? redactExecutionSecrets(entry) : entry);
  return serialized === undefined ? value : JSON.parse(serialized, (_key, entry: unknown) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return entry;
    const entries = Object.entries(entry).map(([key, value]) => ({ key, redactedKey: redactExecutionSecrets(key), value }));
    const usedKeys = new Set(entries.filter(({ key, redactedKey }) => key === redactedKey).map(({ key }) => key));
    return Object.fromEntries(entries.map(({ key, redactedKey, value }) => {
      if (key === redactedKey) return [key, value];
      let uniqueKey = redactedKey;
      for (let suffix = 1; usedKeys.has(uniqueKey); suffix++) uniqueKey = `${redactedKey}#${suffix}`;
      usedKeys.add(uniqueKey);
      return [uniqueKey, value];
    }));
  }) as T;
}
