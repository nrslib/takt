/**
 * UI utilities for terminal output — re-export hub.
 *
 * All implementations have been split into dedicated files:
 * - LogManager.ts: Log level management and formatted output
 * - Spinner.ts: Animated terminal spinner
 * - StreamDisplay.ts: Real-time stream display for Claude/Codex output
 */

import { error as logError } from './LogManager.js';
import { withTaktVersion } from '../utils/taktVersionNote.js';

export {
  LogManager,
  type LogLevel,
  setLogLevel,
  blankLine,
  debug,
  info,
  warn,
  success,
  header,
  section,
  status,
  progressBar,
  list,
  divider,
  truncate,
} from './LogManager.js';

/**
 * Prints a user-facing error that names the running takt. It lives here, not in
 * LogManager, because daemon code imports LogManager and may not load the
 * package metadata synchronously.
 */
export function error(message: string): void {
  logError(withTaktVersion(message));
}

export { Spinner } from './Spinner.js';

export { StreamDisplay, type ProgressInfo } from './StreamDisplay.js';

export { TaskPrefixWriter } from './TaskPrefixWriter.js';

export { withProgress, type ProgressCompletionMessage } from './Progress.js';

export { statusLine } from './StatusLine.js';
