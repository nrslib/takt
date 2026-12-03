import { randomUUID } from 'node:crypto';
import { open, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { ensurePrivateDirectory } from './privateFile.js';

const MAX_TIMING_LINES = 32;

export async function openIpcTimingLog(configDirectory: string) {
  const directory = join(configDirectory, 'logs');
  let file: FileHandle;
  try {
    await ensurePrivateDirectory(directory);
    file = await open(join(directory, `daemon-ipc-timing-${randomUUID()}.jsonl`), 'wx', 0o600);
  } catch {
    // Unavailable diagnostic storage must not prevent the daemon from starting.
    return undefined;
  }

  const lines: string[] = [];
  let accepting = true;
  let writing: Promise<void> | undefined;

  const flush = async (): Promise<void> => {
    try {
      while (lines.length > 0) {
        await file.writeFile(lines[0]!);
        lines.shift();
      }
    } catch {
      // A diagnostic write failure must not interrupt the IPC connection.
      accepting = false;
      lines.length = 0;
    } finally { writing = undefined; }
  };

  return {
    write(line: string): void {
      if (!accepting || lines.length >= MAX_TIMING_LINES) return;
      lines.push(line);
      writing ??= flush();
    },
    async close(): Promise<void> {
      accepting = false;
      await writing;
      // The daemon can shut down even if the diagnostic file failed.
      await file.close().catch(() => {});
    },
  };
}
