import type { ToolActivityDisplayMode } from '../tool-activity/types.js';
import type { ToolActivityDisplay } from './ToolActivityDisplay.js';
import { statusLine, type StatusLineHandle } from './StatusLine.js';
import { formatToolInput } from './toolInput.js';

export class StreamStatus {
  private handle?: StatusLineHandle;
  private activity?: ToolActivityDisplay;
  private firstToolIndex = 0;

  constructor(
    private readonly mode: ToolActivityDisplayMode,
    private readonly quiet: boolean,
  ) {}

  thinking(): void {
    if (this.quiet || this.mode === 'silent') return;
    this.update('thinking...');
  }

  tools(activity: ToolActivityDisplay): void {
    if (this.activity !== activity) {
      this.activity = activity;
      this.firstToolIndex = 0;
    }
    if (this.quiet || this.mode === 'silent') {
      this.clear();
      return;
    }
    const running = activity.history.entries().slice(this.firstToolIndex)
      .filter((entry) => entry.status === 'running').at(-1);
    if (running === undefined || running.tool === 'AskUserQuestion') {
      this.clear();
      return;
    }
    this.update(`${activity.toolLabel(running)} ${formatToolInput(running.tool, running.input)}`);
  }

  clear(): void {
    this.handle?.dispose();
    this.handle = undefined;
  }

  flush(): void {
    // ログの履歴は保持し、終了した表示期間のツールだけを次の状態選択から外す。
    this.firstToolIndex = this.activity?.history.entries().length ?? 0;
    this.clear();
  }

  private update(message: string): void {
    if (this.handle === undefined) this.handle = statusLine.registerActivity(message);
    else this.handle.update(message);
  }
}
