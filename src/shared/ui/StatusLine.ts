/**
 * Persistent status line spinner.
 *
 * Shows an animated spinner on the last line of the terminal.
 * Regular output scrolls above it. Intercepts both stdout and stderr
 * writes to clear and redraw the spinner around each write.
 */

import chalk from 'chalk';
import { fstatSync } from 'node:fs';
import { stripVTControlCharacters } from 'node:util';
import { toDisplayText } from '../utils/displayText.js';
import { measureWidth, segmentGraphemes } from '../utils/grapheme.js';

const FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

type RawWrite = (str: string) => boolean;

interface StatusLineOptions {
  readonly renderImmediately?: boolean;
  readonly dim?: boolean;
  readonly intervalMs?: number;
}

export interface StatusLineHandle {
  update(message: string): void;
  dispose(): void;
}

function measureStatusGrapheme(grapheme: string): number {
  const width = measureWidth(grapheme);
  if (!grapheme.includes('\u200D')) return width;
  // Some terminals display the component emoji as separate characters.
  return Math.max(width, measureWidth(grapheme.replaceAll('\u200D', '')));
}

function truncateStatusLine(line: string, columns: number): string {
  let width = 0;
  let prefix = '';
  for (const grapheme of segmentGraphemes(line)) {
    width += measureStatusGrapheme(grapheme);
    if (width > columns) return `${prefix}…`;
    if (width < columns) prefix += grapheme;
  }
  return line;
}

function visibleStatusText(message: string): string {
  return toDisplayText(message).replace(/[\n\t]+/gu, ' ').toWellFormed();
}

function formatStatusLine(frame: string, base: string | undefined, activity: string | undefined, columns: number): string {
  if (columns === 1) return frame;
  const framePrefix = `${frame} `;
  if (base === undefined || activity === undefined) {
    return truncateStatusLine(`${framePrefix}${visibleStatusText(base ?? activity ?? '')}`, columns);
  }

  const basePrefix = `${framePrefix}${visibleStatusText(base)} | `;
  const activityText = visibleStatusText(activity);
  const combined = truncateStatusLine(`${basePrefix}${activityText}`, columns);
  const label = activityText.match(/^\s*\S+/u)?.[0];
  if (label === undefined || combined.startsWith(`${basePrefix}${label}`)) return combined;

  // Compact output relies on the spinner to show the running tool.
  return truncateStatusLine(`${framePrefix}${activityText}`, columns);
}

/** Terminal housekeeping is not body text and must not silence progress feedback. */
function hasVisibleContent(text: string): boolean {
  return stripVTControlCharacters(text).replace(/\p{Cc}/gu, '').length > 0;
}

/**
 * TTY flags alone cannot establish that two streams have the same destination.
 * Terminal identity is a display concern, not a reason to abort the user's task.
 */
function sharesOutputTerminal(stdoutFd: number, stderrFd: number): boolean {
  try {
    const stdoutStats = fstatSync(stdoutFd);
    const stderrStats = fstatSync(stderrFd);
    return stdoutStats.dev === stderrStats.dev
      && stdoutStats.ino === stderrStats.ino
      && stdoutStats.rdev === stderrStats.rdev;
  } catch {
    return false;
  }
}

class StatusLineImpl {
  private active = false;
  private frame = 0;
  private intervalId?: ReturnType<typeof setInterval>;
  private rawStdoutWrite?: RawWrite;
  private savedStdoutWrite?: typeof process.stdout.write;
  private savedStderrWrite?: typeof process.stderr.write;
  private rendering = false;
  private spinnerRendered = false;
  private outputLineOpen = false;
  private options: StatusLineOptions = {};
  private baseStatus?: { message: string; options: StatusLineOptions };
  private readonly activities = new Map<symbol, string>();
  private suspendDepth = 0;

  /** Progress feedback must not corrupt streamed text or leak into redirected output. */
  start(message: string, options: StatusLineOptions = {}): void {
    if (!process.stdout.isTTY) return;
    this.baseStatus = {
      message,
      options: this.active && this.baseStatus !== undefined ? this.baseStatus.options : options,
    };
    this.startRendering();
  }

  registerActivity(message: string): StatusLineHandle {
    const key = Symbol();
    if (process.stdout.isTTY) {
      this.activities.set(key, message);
      this.startRendering();
    }
    return {
      update: (nextMessage) => {
        // 全体stopで無効になった表示元は、次のrunへ状態を持ち込まない。
        if (!this.activities.has(key)) return;
        this.activities.set(key, nextMessage);
      },
      dispose: () => {
        if (!this.activities.delete(key)) return;
        if (this.activities.size === 0 && this.baseStatus === undefined) this.stopRendering();
      },
    };
  }

  private startRendering(): void {
    if (this.active || this.suspendDepth > 0 || !process.stdout.isTTY) return;

    const stderrSharesOutputTerminal = process.stderr.isTTY === true
      && sharesOutputTerminal(process.stdout.fd, process.stderr.fd);

    this.active = true;
    this.options = this.baseStatus?.options ?? {};
    this.frame = 0;
    this.outputLineOpen = false;

    this.savedStdoutWrite = process.stdout.write;
    this.savedStderrWrite = process.stderr.write;
    this.rawStdoutWrite = process.stdout.write.bind(process.stdout) as RawWrite;
    const rawStderrWrite = process.stderr.write.bind(process.stderr) as RawWrite;
    const raw = this.rawStdoutWrite;

    /** stderr may be redirected or attached to a different terminal than stdout. */
    const wrapWrite = (origRaw: RawWrite, sharesOutputTerminal: boolean) =>
      /** A stream chunk need not be a complete line; earlier chunks still belong to the user. */
      (chunk: unknown): boolean => {
        const output = String(chunk);
        if (this.rendering) return origRaw(output);
        if (sharesOutputTerminal) this.clearSpinner();
        const result = origRaw(output);
        if (!sharesOutputTerminal) return result;
        if (output.includes('\n')) {
          const lastNewline = output.lastIndexOf('\n');
          this.outputLineOpen = hasVisibleContent(output.slice(lastNewline + 1));
          // 即時の基底表示を保ち、活動状態はイベント処理後のタイマーで描く。
          if (this.options.renderImmediately === true && this.activities.size === 0) this.render();
        } else if (hasVisibleContent(output)) {
          this.outputLineOpen = true;
        }
        return result;
      };

    process.stdout.write = wrapWrite(raw, true);
    process.stderr.write = wrapWrite(rawStderrWrite, stderrSharesOutputTerminal);

    if (this.options.renderImmediately === true) this.render();
    this.intervalId = setInterval(() => this.render(), this.options.intervalMs ?? 80);
  }

  update(message: string): void {
    if (this.baseStatus !== undefined || this.suspendDepth > 0) {
      this.baseStatus = { message, options: this.baseStatus?.options ?? this.options };
    }
  }

  /** Readline can erase an unfinished body when its prompt begins on that body's line. */
  suspend(): void {
    if (this.suspendDepth > 0) {
      this.suspendDepth++;
      return;
    }
    if (!this.active) {
      this.suspendDepth = 1;
      return;
    }

    if (this.outputLineOpen) {
      this.rawStdoutWrite?.('\n');
      this.outputLineOpen = false;
    }
    this.stopRendering();
    this.suspendDepth = 1;
  }

  /** Nested prompt helpers may still own the terminal when an inner helper finishes. */
  resume(): void {
    if (this.suspendDepth === 0) return;
    this.suspendDepth--;
    if (this.suspendDepth > 0) return;

    if (this.baseStatus !== undefined || this.activities.size > 0) this.startRendering();
  }

  /** Later tasks must not inherit terminal ownership or pending progress from an earlier task. */
  stop(): void {
    this.suspendDepth = 0;
    this.baseStatus = undefined;
    this.activities.clear();
    this.stopRendering();
  }

  private stopRendering(): void {
    this.options = {};
    if (!this.active) return;
    this.active = false;
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = undefined;
    }
    this.clearSpinner();
    if (this.savedStdoutWrite) {
      process.stdout.write = this.savedStdoutWrite;
      this.savedStdoutWrite = undefined;
    }
    if (this.savedStderrWrite) {
      process.stderr.write = this.savedStderrWrite;
      this.savedStderrWrite = undefined;
    }
    this.rawStdoutWrite = undefined;
  }

  /** Timer ticks can occur between text chunks, where a carriage return would overwrite user text. */
  private render(): void {
    if (!this.rawStdoutWrite || !this.active || this.outputLineOpen) return;
    this.clearSpinner();
    const columns = process.stdout.columns ?? 80;
    if (columns <= 0) return;
    this.rendering = true;
    try {
      const frame = FRAMES[this.frame++ % FRAMES.length]!;
      const activity = [...this.activities.values()].at(-1);
      const line = formatStatusLine(frame, this.baseStatus?.message, activity, columns);
      this.rawStdoutWrite(`\r${this.options.dim ? chalk.dim(line) : `${chalk.cyan(line.charAt(0))}${line.slice(1)}`}`);
      this.spinnerRendered = true;
    } finally {
      this.rendering = false;
    }
  }

  /** A newline-free body may occupy the final line even after task completion. */
  private clearSpinner(): void {
    if (!this.rawStdoutWrite || !this.spinnerRendered) return;
    this.rawStdoutWrite('\r\x1b[K');
    this.spinnerRendered = false;
  }
}

export const statusLine = new StatusLineImpl();
