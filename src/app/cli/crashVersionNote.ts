import { writeSync } from 'node:fs';
import { taktVersionNote } from '../../shared/utils/taktVersionNote.js';

// Imported first by the CLI entry so a crash anywhere after it still names the build.
process.on('uncaughtExceptionMonitor', () => {
  // A listener (the abort handler's EPIPE filter) decides whether this is a crash at all.
  if (process.listenerCount('uncaughtException') > 0) return;
  try {
    writeSync(2, `${taktVersionNote()}\n`);
  } catch {
    // Node's own crash report still follows.
  }
});
