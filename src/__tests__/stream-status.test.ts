import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StreamStatus } from '../shared/ui/StreamStatus.js';
import { Spinner } from '../shared/ui/Spinner.js';
import { statusLine } from '../shared/ui/StatusLine.js';
import { ToolActivityDisplay } from '../shared/ui/ToolActivityDisplay.js';
import type { ToolActivityEntry } from '../shared/tool-activity/types.js';

vi.mock('../shared/ui/StatusLine.js', () => ({ statusLine: { registerActivity: vi.fn() } }));

const entry = (overrides: Partial<ToolActivityEntry> = {}): ToolActivityEntry => ({
  key: 'call-1', tool: 'Read', input: { file_path: 'file.ts' }, output: '',
  status: 'running', association: 'matched', ...overrides,
});

function activityWith(entries: ToolActivityEntry[]): ToolActivityDisplay {
  const activity = new ToolActivityDisplay('compact', false, vi.fn(), false);
  vi.spyOn(activity.history, 'entries').mockReturnValue(entries);
  vi.spyOn(activity, 'toolLabel').mockReturnValue('masked-tool');
  return activity;
}

describe('StreamStatus', () => {
  const update = vi.fn();
  const dispose = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(statusLine.registerActivity).mockReturnValue({ update, dispose });
  });
  afterEach(() => vi.restoreAllMocks());

  it('updates one thinking activity and registers a fresh one after clear', () => {
    const status = new StreamStatus('compact', false);
    status.thinking();
    status.thinking();
    expect(statusLine.registerActivity).toHaveBeenCalledOnce();
    expect(statusLine.registerActivity).toHaveBeenCalledWith(expect.stringMatching(/thinking/iu));
    expect(update).toHaveBeenCalledOnce();
    status.clear();
    status.clear();
    expect(dispose).toHaveBeenCalledOnce();
    status.thinking();
    expect(statusLine.registerActivity).toHaveBeenCalledTimes(2);
  });

  it('uses the display label and input of a running tool instead of a completed tool', () => {
    const activity = activityWith([entry(), entry({ key: 'call-2', tool: 'Bash', status: 'success' })]);
    const status = new StreamStatus('compact', false);
    status.tools(activity);
    expect(activity.toolLabel).toHaveBeenCalledWith(expect.objectContaining({ key: 'call-1' }));
    expect(statusLine.registerActivity).toHaveBeenCalledWith('masked-tool file.ts');
  });

  it.each([
    { entries: [] },
    { entries: [entry({ status: 'failure' })] },
    { entries: [entry({ tool: 'AskUserQuestion' })] },
  ])('clears progress when no displayable tool is running: %j', ({ entries }) => {
    const status = new StreamStatus('compact', false);
    status.thinking();
    status.tools(activityWith(entries));
    expect(dispose).toHaveBeenCalledOnce();
    expect(update).not.toHaveBeenCalled();
  });

  it.each([
    { mode: 'silent' as const, quiet: false },
    { mode: 'compact' as const, quiet: true },
    { mode: 'expanded' as const, quiet: true },
  ])('keeps suppressed progress silent in $mode mode (quiet=$quiet)', ({ mode, quiet }) => {
    const status = new StreamStatus(mode, quiet);
    status.thinking();
    status.tools(activityWith([entry()]));
    status.clear();
    expect(statusLine.registerActivity).not.toHaveBeenCalled();
  });

  it('updates expanded tool progress on the thinking activity and clears it when the tool completes', () => {
    const status = new StreamStatus('expanded', false);
    const activity = activityWith([entry()]);
    status.thinking();
    expect(statusLine.registerActivity).toHaveBeenCalledOnce();
    expect(statusLine.registerActivity).toHaveBeenCalledWith(expect.stringMatching(/thinking/iu));
    status.tools(activity);
    expect(statusLine.registerActivity).toHaveBeenCalledOnce();
    expect(update).toHaveBeenCalledWith('masked-tool file.ts');
    vi.mocked(activity.history.entries).mockReturnValue([entry({ status: 'success' })]);
    status.tools(activity);
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('does not revive unfinished tool history after a display is flushed and reused', () => {
    const activity = activityWith([entry()]);
    const status = new StreamStatus('compact', false);
    status.tools(activity);
    status.flush();
    vi.mocked(activity.history.entries).mockReturnValue([
      entry(), entry({ key: 'call-2', tool: 'Bash', status: 'success' }),
    ]);
    status.tools(activity);
    expect(statusLine.registerActivity).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledOnce();
  });
});

describe('Spinner', () => {
  it('delegates start, update and stop to its own status handle', () => {
    const handle = { update: vi.fn(), dispose: vi.fn() };
    vi.mocked(statusLine.registerActivity).mockReset().mockReturnValue(handle);
    const spinner = new Spinner('Preparing...');
    spinner.update('Ready to start');
    spinner.start();
    spinner.update('Working...');
    spinner.start();
    spinner.stop();
    spinner.stop();
    expect(statusLine.registerActivity).toHaveBeenCalledOnce();
    expect(statusLine.registerActivity).toHaveBeenCalledWith('Ready to start');
    expect(handle.update.mock.calls).toEqual([['Working...'], ['Working...']]);
    expect(handle.dispose).toHaveBeenCalledOnce();
  });
});
