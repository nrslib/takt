/**
 * Terminal spinner for async operations.
 *
 * Displays an animated spinner with a message while background work is in progress.
 */

import { statusLine, type StatusLineHandle } from './StatusLine.js';

/** Spinner for async operations */
export class Spinner {
  private handle?: StatusLineHandle;
  private message: string;

  constructor(message: string) {
    this.message = message;
  }

  start(): void {
    if (this.handle === undefined) this.handle = statusLine.registerActivity(this.message);
    else this.handle.update(this.message);
  }

  stop(finalMessage?: string): void {
    this.handle?.dispose();
    this.handle = undefined;
    if (finalMessage) {
      console.log(finalMessage);
    }
  }

  update(message: string): void {
    this.message = message;
    this.handle?.update(message);
  }
}
