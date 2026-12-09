import { createHash } from 'node:crypto';

export const QUINT_TRACE_MAX_BYTES = 128 * 1024;
export const QUINT_TRACE_SEED = '0x5eed';
export const QUINT_MODEL_FILE = 'quint.qnt';
export const QUINT_TRACE_FILE = 'quint.itf.json';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function quintArtifactSha256(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

function parseQuintItf(content: string) {
  const trace: unknown = JSON.parse(content);
  if (!isRecord(trace) || !isRecord(trace['#meta']) || trace['#meta'].format !== 'ITF' || trace['#meta'].status !== 'ok'
    || !Array.isArray(trace.vars) || !Array.isArray(trace.states) || trace.states.length === 0
    || !trace.states.every(state => isRecord(state) && typeof state['mbt::actionTaken'] === 'string' && isRecord(state['mbt::nondetPicks']))) {
    throw new Error('Quint did not produce a successful ITF trace with action metadata.');
  }
  return { metadata: trace['#meta'], vars: trace.vars, states: trace.states };
}

export function buildQuintReplayTrace(content: string, source: Buffer): string {
  const { vars, states } = parseQuintItf(content);
  const output = JSON.stringify({
    '#meta': { format: 'ITF', status: 'ok', source: QUINT_MODEL_FILE, sourceSha256: quintArtifactSha256(source), seed: QUINT_TRACE_SEED },
    vars, states,
  });
  if (Buffer.byteLength(output) > QUINT_TRACE_MAX_BYTES) throw new Error('Quint trace exceeds the size limit.');
  return output;
}

export function verifyQuintReplaySource(trace: string, source: string): void {
  const { metadata } = parseQuintItf(trace);
  if (metadata.sourceSha256 !== quintArtifactSha256(source)) {
    throw new Error('Approved Quint replay trace does not match its specification.');
  }
}
