import { executionEnvironmentSecrets } from './execution-env.js';
// Each remote task has its own process. Values registered here never affect the worker process.
let secrets: readonly string[] = [];

export function setExecutionSecrets(values: readonly string[]): void {
  secrets = [...new Set(values.filter((value) => value.length > 0))].sort((a, b) => b.length - a.length);
}

export function getExecutionSecrets(): readonly string[] { return [...secrets, ...executionEnvironmentSecrets()]; }

function executionSecretRepresentations(values: readonly string[]): string[] {
  return [...new Set(values.filter((value) => value.length > 0).flatMap((value) =>
    [value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value)]))].sort((a, b) => b.length - a.length);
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
  return redactRepresentations(text.slice(0, text.length - suffixLength), representations)
    + (suffixLength > 0 ? '[REDACTED]' : '');
}

/** Preserve JSON structure while redacting values before serialization. */
export function redactExecutionValue<T>(value: T): T {
  if (getExecutionSecrets().length === 0) return value;
  const serialized = JSON.stringify(value, (_key, entry: unknown) => typeof entry === 'string' ? redactExecutionSecrets(entry) : entry);
  return serialized === undefined ? value : JSON.parse(serialized) as T;
}
