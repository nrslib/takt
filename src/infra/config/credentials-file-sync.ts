import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { CREDENTIALS_FILENAME, MAX_CREDENTIAL_BYTES, credentialFileValue, parseCredentialFile } from './credentials.js';

export class CredentialFileReadError extends Error {}

function readCredentialBytes(filename: string): Buffer | undefined {
  let fd: number;
  try {
    fd = openSync(filename, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_CREDENTIAL_BYTES) throw new Error(`Invalid or oversized credentials file: ${filename}`);
    const buffer = Buffer.allocUnsafe(MAX_CREDENTIAL_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const count = readSync(fd, buffer, offset, buffer.length - offset, null);
      if (count === 0) break;
      offset += count;
    }
    if (offset > MAX_CREDENTIAL_BYTES) throw new Error(`Oversized credentials file: ${filename}`);
    return buffer.subarray(0, offset);
  } finally {
    closeSync(fd);
  }
}

function readCredentials(filename: string): unknown {
  let bytes: Buffer | undefined;
  try {
    bytes = readCredentialBytes(filename);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    throw new CredentialFileReadError(error.message, { cause: error });
  }
  return bytes === undefined ? undefined : parseCredentialFile(bytes.toString('utf8'), filename);
}

/** Synchronous provider and MCP configuration entry points run outside the daemon. */
export function createCredentialFileResolver(globalDir: string, projectDir: string | undefined): (path: readonly string[]) => string | undefined {
  const sources = new Map<string, unknown>();
  const directories = new Set([projectDir, globalDir]);
  return (path) => {
    for (const directory of directories) {
      if (directory === undefined) continue;
      const filename = join(directory, CREDENTIALS_FILENAME);
      if (!sources.has(filename)) sources.set(filename, readCredentials(filename));
      const value = credentialFileValue(sources.get(filename), path, filename);
      if (value !== undefined) return value;
    }
    return undefined;
  };
}
