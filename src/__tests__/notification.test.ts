import { createRequire } from 'node:module';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockExecFile, mockPlatform } = vi.hoisted(() => ({
  mockExecFile: vi.fn(),
  mockPlatform: vi.fn(),
}));

vi.mock('node:child_process', () => ({
  execFile: mockExecFile,
}));

vi.mock('node:os', () => ({
  platform: mockPlatform,
}));

import { notifyError, notifySuccess, sendNotification } from '../shared/utils/notification.js';

const { version } = createRequire(import.meta.url)('../../package.json') as { version: string };

describe('sendNotification', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('macOS notifications invoke osascript without shell interpolation', () => {
    mockPlatform.mockReturnValue('darwin');

    sendNotification({
      title: 'build "done"',
      message: "step 'review' finished",
      subtitle: 'team "alpha"',
      sound: 'success',
    });

    expect(mockExecFile).toHaveBeenCalledWith(
      'osascript',
      [
        '-e',
        expect.stringContaining(`display notification "step 'review' finished"`),
      ],
      expect.any(Function),
    );
  });

  it('Linux notifications pass title and message as separate arguments', () => {
    mockPlatform.mockReturnValue('linux');

    sendNotification({
      title: "title'; rm -rf /",
      message: 'body $(whoami)',
      sound: 'error',
    });

    expect(mockExecFile).toHaveBeenCalledWith(
      'notify-send',
      ['-u', 'critical', "title'; rm -rf /", 'body $(whoami)'],
      expect.any(Function),
    );
  });
});

describe('failure notifications', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPlatform.mockReturnValue('linux');
  });

  it('put the running takt version on its own last line of an error notification', () => {
    notifyError('TAKT', 'Workflow failed: review rejected');

    expect(mockExecFile).toHaveBeenCalledWith(
      'notify-send',
      ['-u', 'critical', 'TAKT', `Workflow failed: review rejected\n[takt ${version}]`],
      expect.any(Function),
    );
  });

  it('leave a success notification without the version', () => {
    notifySuccess('TAKT', 'Workflow completed');

    expect(mockExecFile).toHaveBeenCalledWith(
      'notify-send', ['-u', 'low', 'TAKT', 'Workflow completed'], expect.any(Function),
    );
  });
});
