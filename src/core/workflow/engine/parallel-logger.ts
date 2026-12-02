import { ToolActivityDisplay, resolveToolActivityDisplayMode } from '../../../shared/ui/ToolActivityDisplay.js';
import type { ToolActivityDisplayMode } from '../../../shared/tool-activity/types.js';
import { StreamStatus } from '../../../shared/ui/StreamStatus.js';
/**
 * Parallel step log display
 *
 * Provides prefixed, color-coded interleaved output for parallel sub-steps.
 * Each sub-step's stream output gets a `[name]` prefix with right-padding
 * aligned to the longest sub-step name.
 */

import type { StreamCallback, StreamEvent } from '../types.js';
import {
  getDisplayWidth,
  sanitizeTerminalText,
  stripAnsi,
  truncateText,
} from '../../../shared/utils/text.js';
import { LineTimeSliceBuffer } from './stream-buffer.js';
import type { WorkflowMaxSteps } from '../../models/types.js';

/** ANSI color codes for sub-step prefixes (cycled in order) */
const COLORS = ['\x1b[36m', '\x1b[33m', '\x1b[35m', '\x1b[32m'] as const; // cyan, yellow, magenta, green
const RESET = '\x1b[0m';
const MAX_SUB_STEP_DISPLAY_WIDTH = 80;

function normalizeSubStepDisplayName(name: string): string {
  return truncateText(sanitizeTerminalText(name), MAX_SUB_STEP_DISPLAY_WIDTH);
}

/** Progress information for parallel logger */
export interface ParallelProgressInfo {
  /** Current iteration (1-indexed) */
  iteration: number;
  /** Maximum steps allowed */
  maxSteps: WorkflowMaxSteps;
}

export interface ParallelLoggerOptions {
  toolDisplayMode?: ToolActivityDisplayMode;
  quiet?: boolean;
  /** Sub-step names (used to calculate prefix width) */
  subStepNames: string[];
  /** Parent onStream callback to delegate non-prefixed events */
  parentOnStream?: StreamCallback;
  /** Override process.stdout.write for testing */
  writeFn?: (text: string) => void;
  /** Progress information for display */
  progressInfo?: ParallelProgressInfo;
  /** Task label for rich parallel prefix display */
  taskLabel?: string;
  /** Task color index for rich parallel prefix display */
  taskColorIndex?: number;
  /** Parent step name for rich parallel prefix display */
  parentStepName?: string;
  /** Parent step iteration count for rich parallel prefix display */
  stepIteration?: number;
  /** Flush interval for partial text buffers in milliseconds */
  flushIntervalMs?: number;
  /** Minimum buffered chars before timed flush is allowed */
  minTimedFlushChars?: number;
  /** Maximum wait time for timed flush even without boundary */
  maxTimedBufferMs?: number;
}

/**
 * Logger for parallel step execution.
 *
 * Creates per-sub-step StreamCallback wrappers that:
 * - Buffer partial lines until newline
 * - Prepend colored `[name]` prefix to each complete line
 * - Delegate init/result/error events to the parent callback
 */
export class ParallelLogger {
  private readonly activities = new Map<string, ToolActivityDisplay>();
  private readonly streamStatuses = new Map<string, StreamStatus>();
  private readonly thinkingSteps = new Set<string>();
  private readonly toolDisplayMode: ToolActivityDisplayMode;
  private readonly quiet: boolean;
  private static readonly DEFAULT_FLUSH_INTERVAL_MS = 300;
  private maxNameDisplayWidth: number;
  private readonly subStepNames: string[];
  private readonly lineBuffer: LineTimeSliceBuffer;
  private readonly parentOnStream?: StreamCallback;
  private readonly writeFn: (text: string) => void;
  private readonly progressInfo?: ParallelProgressInfo;
  private totalSubSteps: number;
  private readonly taskLabel?: string;
  private readonly taskColorIndex?: number;
  private readonly parentStepName?: string;
  private readonly stepIteration?: number;
  private readonly flushIntervalMs: number;

  constructor(options: ParallelLoggerOptions) {
    this.toolDisplayMode = options.toolDisplayMode ?? resolveToolActivityDisplayMode('terminal', process.stdout.isTTY !== true);
    this.quiet = options.quiet ?? false;
    this.subStepNames = [...options.subStepNames];
    this.maxNameDisplayWidth = Math.max(
      0,
      ...this.subStepNames.map((name) => getDisplayWidth(normalizeSubStepDisplayName(name))),
    );
    this.parentOnStream = options.parentOnStream;
    this.writeFn = options.writeFn ?? ((text: string) => process.stdout.write(text));
    this.progressInfo = options.progressInfo;
    this.totalSubSteps = this.subStepNames.length;
    this.taskLabel = options.taskLabel
      ? sanitizeTerminalText(options.taskLabel).slice(0, 4)
      : undefined;
    this.taskColorIndex = options.taskColorIndex;
    this.parentStepName = options.parentStepName
      ? normalizeSubStepDisplayName(options.parentStepName)
      : undefined;
    this.stepIteration = options.stepIteration;
    this.flushIntervalMs = options.flushIntervalMs ?? ParallelLogger.DEFAULT_FLUSH_INTERVAL_MS;
    this.lineBuffer = new LineTimeSliceBuffer({
      flushIntervalMs: this.flushIntervalMs,
      onTimedFlush: (name, text) => this.flushPartialLine(name, text),
      minTimedFlushChars: options.minTimedFlushChars,
      maxTimedBufferMs: options.maxTimedBufferMs,
    });

    for (const name of this.subStepNames) {
      this.lineBuffer.addKey(name);
    }
  }

  addSubStep(name: string): number {
    const existingIndex = this.subStepNames.indexOf(name);
    if (existingIndex >= 0) {
      return existingIndex;
    }

    this.subStepNames.push(name);
    this.totalSubSteps = this.subStepNames.length;
    this.maxNameDisplayWidth = Math.max(
      this.maxNameDisplayWidth,
      getDisplayWidth(normalizeSubStepDisplayName(name)),
    );
    this.lineBuffer.addKey(name);
    return this.subStepNames.length - 1;
  }

  /**
   * Build the colored prefix string for a sub-step.
   * Format: `\x1b[COLORm[name](iteration/max) step index/total\x1b[0m` + padding spaces
   */
  buildPrefix(name: string, index: number): string {
    const displayName = normalizeSubStepDisplayName(name);
    if (this.taskLabel && this.parentStepName && this.progressInfo && this.stepIteration != null && this.taskColorIndex != null) {
      const taskColor = COLORS[this.taskColorIndex % COLORS.length];
      const { iteration, maxSteps } = this.progressInfo;
      return `${taskColor}[${this.taskLabel}]${RESET}[${this.parentStepName}][${displayName}](${iteration}/${maxSteps})(${this.stepIteration}) `;
    }

    const color = COLORS[index % COLORS.length];
    const padding = ' '.repeat(this.maxNameDisplayWidth - getDisplayWidth(displayName));

    let progressPart = '';
    if (this.progressInfo) {
      const { iteration, maxSteps } = this.progressInfo;
      // index is 0-indexed, display as 1-indexed for step number
      progressPart = `(${iteration}/${maxSteps}) step ${index + 1}/${this.totalSubSteps} `;
    }

    return `${color}[${displayName}]${RESET}${padding} ${progressPart}`;
  }

  /**
   * Create a StreamCallback wrapper for a specific sub-step.
   *
   * - `text`: buffered line-by-line with prefix
   * - `tool_use`, `tool_result`, `tool_output`, `thinking`: prefixed per-line, no buffering
   * - `init`, `result`, `error`, diagnostics: delegated to parent callback (no prefix)
   */
  createStreamHandler(subStepName: string, index: number): StreamCallback {
    const prefix = this.buildPrefix(subStepName, index);
    let streamStatus = this.streamStatuses.get(subStepName);
    if (streamStatus === undefined) {
      streamStatus = new StreamStatus(this.toolDisplayMode, this.quiet);
      this.streamStatuses.set(subStepName, streamStatus);
    }
    const status = streamStatus;

    return (event: StreamEvent) => {
      if (event.type !== 'thinking') this.thinkingSteps.delete(subStepName);
      if (event.type === 'text' || event.type === 'result' || event.type === 'error') status.clear();
      switch (event.type) {
        case 'text':
          if (this.quiet || this.toolDisplayMode === 'silent') break;
          this.handleTextEvent(subStepName, prefix, event.data.text);
          break;

        case 'tool_use':
        case 'tool_result':
        case 'tool_output':
        case 'thinking':
          this.handleBlockEvent(subStepName, prefix, event);
          if (event.type === 'thinking') status.thinking();
          else {
            const activity = this.activities.get(subStepName);
            if (activity !== undefined) status.tools(activity);
          }
          break;

        case 'init':
        case 'result':
        case 'permission_asked':
        case 'permission_summary':
        case 'assistant_error':
        case 'rate_limit':
        case 'error':
          // Delegate to parent without prefix
          this.parentOnStream?.(event);
          break;
      }
    };
  }

  /**
   * Handle text event with line buffering.
   * Buffer until newline, then output prefixed complete lines.
   * Empty lines get no prefix per spec.
   */
  private handleTextEvent(name: string, prefix: string, text: string): void {
    const parts = this.lineBuffer.push(name, stripAnsi(text));

    // Output all complete lines
    for (const line of parts) {
      if (line === '') {
        this.writeFn('\n');
      } else {
        this.writeFn(`${prefix}${line}\n`);
      }
    }
  }

  private flushPartialLine(name: string, text: string): void {
    const index = this.subStepNames.indexOf(name);
    const prefix = this.buildPrefix(name, index < 0 ? 0 : index);
    this.writeFn(`${prefix}${text}\n`);
  }

  /**
   * Handle block events (tool_use, tool_result, tool_output, thinking).
   * Output with prefix, splitting multi-line content.
   */
  private handleBlockEvent(name: string, prefix: string, event: StreamEvent): void {
    if (this.toolDisplayMode === 'silent') return;
    if (event.type === 'thinking') {
      const firstChunk = !this.thinkingSteps.has(name);
      this.thinkingSteps.add(name);
      if (!this.quiet && firstChunk) this.writeFn(`${prefix}thinking:\n`);
      return;
    }
    let activity = this.activities.get(name);
    if (activity === undefined) {
      activity = new ToolActivityDisplay(this.toolDisplayMode, this.quiet, (text) => {
        for (const line of text.split('\n')) this.writeFn(`${prefix}${line}\n`);
      }, true);
      this.activities.set(name, activity);
    }
    activity.handle(event);
  }

  /**
   * Build the prefix string for summary lines (no sub-step name).
   * Returns empty string in non-rich mode (no task-level prefix needed).
   */
  private buildSummaryPrefix(): string {
    if (this.taskLabel && this.parentStepName && this.progressInfo && this.stepIteration != null && this.taskColorIndex != null) {
      const taskColor = COLORS[this.taskColorIndex % COLORS.length];
      const { iteration, maxSteps } = this.progressInfo;
      return `${taskColor}[${this.taskLabel}]${RESET}[${this.parentStepName}](${iteration}/${maxSteps})(${this.stepIteration}) `;
    }
    return '';
  }

  /**
   * Flush remaining line buffers for all sub-steps.
   * Call after all sub-steps complete to output any trailing partial lines.
   */
  flush(): void {
    for (const status of this.streamStatuses.values()) status.flush();
    this.thinkingSteps.clear();
    for (const activity of this.activities.values()) activity.flush();
    const pending = this.lineBuffer.flushAll();
    for (const { key, text } of pending) {
      this.flushPartialLine(key, text);
    }
  }

  flushSubStep(name: string): void {
    this.streamStatuses.get(name)?.flush();
    this.thinkingSteps.delete(name);
    this.activities.get(name)?.flush();
    const pending = this.lineBuffer.flushKey(name);
    if (pending !== undefined) this.flushPartialLine(name, pending);
  }

  /**
   * Print completion summary after all sub-steps finish.
   *
   * Format:
   * ```
   * ── parallel-review results ──
   *   arch-review:     approved
   *   security-review: rejected
   * ──────────────────────────────
   * ```
   */
  printSummary(
    parentStepName: string,
    results: Array<{ name: string; condition: string | undefined }>,
  ): void {
    if (this.toolDisplayMode === 'silent') return;
    this.flush();

    const displayResults = results.map((result) => ({
      ...result,
      displayName: normalizeSubStepDisplayName(result.name),
    }));
    const maxResultNameWidth = Math.max(
      0,
      ...displayResults.map((result) => getDisplayWidth(result.displayName)),
    );

    const resultLines = displayResults.map((result) => {
      const padding = ' '.repeat(maxResultNameWidth - getDisplayWidth(result.displayName));
      const condition = result.condition ?? '(no result)';
      return `  ${result.displayName}:${padding} ${condition}`;
    });

    // Header line: ── name results ──
    const headerText = ` ${normalizeSubStepDisplayName(parentStepName)} results `;
    const maxLineLength = Math.max(
      headerText.length + 4, // 4 for "── " + " ──"
      ...resultLines.map((l) => l.length),
    );
    const sideWidth = Math.max(1, Math.floor((maxLineLength - headerText.length) / 2));
    const headerLine = `${'─'.repeat(sideWidth)}${headerText}${'─'.repeat(sideWidth)}`;
    const footerLine = '─'.repeat(headerLine.length);

    const summaryPrefix = this.buildSummaryPrefix();
    this.writeFn(`${summaryPrefix}${headerLine}\n`);
    for (const line of resultLines) {
      this.writeFn(`${summaryPrefix}${line}\n`);
    }
    this.writeFn(`${summaryPrefix}${footerLine}\n`);
  }
}
