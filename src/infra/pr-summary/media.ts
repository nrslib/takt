import { z } from 'zod/v4';

const PNG_LIMIT = 2 * 1024 * 1024;
export const RECORDING_LIMIT = 1024 * 1024;
export const RECORDING_KINDS = ['cli', 'tui'] as const;
type RecordingKind = typeof RECORDING_KINDS[number];

export interface SummaryMedia {
  readonly screenshots: readonly string[];
  readonly recordings: Readonly<Partial<Record<RecordingKind, string>>>;
  readonly skipped: readonly string[];
}

const PNG_HEADER = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const PNG_END = Buffer.from('0000000049454e44ae426082', 'hex');

export function isSummaryPng(bytes: Buffer): boolean {
  if (bytes.length < 45 || bytes.length > PNG_LIMIT || !bytes.subarray(0, 16).equals(PNG_HEADER)
    || !bytes.subarray(-12).equals(PNG_END)) return false;
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  return width > 0 && width <= 1920 && height > 0 && height <= 1080;
}

const dimension = z.number().int().min(1).max(1000);
const castHeader = z.object({ version: z.literal(2), width: dimension, height: dimension });
const castEvent = z.tuple([z.number().min(0).max(3600), z.string().length(1), z.string()]);

export function normalizeSummaryRecording(source: string): string {
  if (Buffer.byteLength(source) > RECORDING_LIMIT) throw new Error('Recording exceeds the size limit');
  const [headerLine, ...eventLines] = source.trimEnd().split('\n');
  const header = castHeader.parse(JSON.parse(headerLine!));
  const lines = [JSON.stringify(header)];
  let time = 0;
  for (const line of eventLines) {
    const [seconds, type, data] = castEvent.parse(JSON.parse(line));
    if (seconds < time) throw new Error('Invalid recording event time');
    time = seconds;
    if (type === 'o' || type === 'r') lines.push(JSON.stringify([time, type, data]));
  }
  if (lines.length === 1) throw new Error('Recording has no output events');
  return lines.join('\n') + '\n';
}

function decodeBase64(value: string): Buffer | undefined {
  const bytes = Buffer.from(value, 'base64');
  return bytes.toString('base64') === value ? bytes : undefined;
}

const SCREENSHOT_TAG = /<img data-summary-screenshot src="data:image\/png;base64,([A-Za-z0-9+/=]+)" alt="Screenshot \d+">/gu;
const RECORDING_TAG = /<a download="(cli|tui)\.cast" href="data:application\/x-asciicast;base64,([A-Za-z0-9+/=]+)">[A-Z]+ recording<\/a>/gu;

export function readSummaryPresentation(page: Buffer) {
  const screenshots: string[] = [];
  const recordings: Partial<Record<RecordingKind, string>> = {};
  const html = page.toString('utf8')
    .replace(SCREENSHOT_TAG, (_tag, base64: string) => {
      const bytes = decodeBase64(base64);
      if (bytes !== undefined && isSummaryPng(bytes)) screenshots.push(base64);
      return '';
    })
    .replace(RECORDING_TAG, (_tag, kind: RecordingKind, base64: string) => {
      const bytes = decodeBase64(base64);
      if (bytes !== undefined) {
        try {
          recordings[kind] = normalizeSummaryRecording(bytes.toString('utf8'));
        } catch {
          // A damaged recording must not hide the report.
        }
      }
      return '';
    });
  return screenshots.length === 0 && Object.keys(recordings).length === 0
    ? { html }
    : { html, media: { screenshots, recordings } };
}
