import { packageVersion } from '../package-info.js';

/** The running build, so a pasted error report always says which takt produced it. */
export function taktVersionNote(version: string = packageVersion): string {
  return `[takt ${version}]`;
}

/** Ends a user-facing failure with the running version: after a space, or on its own line under a multi-line message. */
export function withTaktVersion(message: string, version: string = packageVersion): string {
  const note = taktVersionNote(version);
  if (message === '') return note;
  return message.includes('\n') ? `${message}\n${note}` : `${message} ${note}`;
}

/** Bytes a one-line message grows by in withTaktVersion, for outputs with a fixed byte budget. */
export const TAKT_VERSION_SUFFIX_BYTES = Buffer.byteLength(` ${taktVersionNote()}`, 'utf8');
