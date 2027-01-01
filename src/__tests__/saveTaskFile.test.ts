import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { parse as parseYaml } from 'yaml';
import type { EnqueuedTaskPublicationScope } from '../infra/task/enqueueService.js';

const {
  mockCreateIssue,
  mockCommentOnIssue,
  mockConfirmWithCancel,
  mockPromptInputWithCancel,
} = vi.hoisted(() => ({
  mockCreateIssue: vi.fn(),
  mockCommentOnIssue: vi.fn(),
  mockConfirmWithCancel: vi.fn(),
  mockPromptInputWithCancel: vi.fn(),
}));

vi.mock('../infra/task/summarize.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  summarizeTaskName: vi.fn().mockImplementation((content: string) => {
    const slug = content.split('\n')[0]!
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 30)
      .replace(/-+$/, '');
    return Promise.resolve(slug || 'task');
  }),
}));

vi.mock('../infra/managed-providers/loader.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../infra/managed-providers/loader.js')>()),
  inspectProviderInstallation: vi.fn(async () => ({ state: 'ready', directory: '/test/managed' })),
}));

vi.mock('../shared/ui/index.js', () => ({
  success: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  blankLine: vi.fn(),
}));

vi.mock('../shared/prompt/index.js', () => ({
  confirm: vi.fn(),
  promptInput: vi.fn(),
  confirmWithCancel: (...args: unknown[]) => mockConfirmWithCancel(...args),
  promptInputWithCancel: (...args: unknown[]) => mockPromptInputWithCancel(...args),
}));

vi.mock('../shared/utils/index.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createLogger: () => ({
    info: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
  }),
}));

vi.mock('../infra/task/index.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getCurrentBranch: vi.fn().mockReturnValue('main'),
  branchExists: vi.fn().mockReturnValue(true),
}));

vi.mock('../infra/git/index.js', () => ({
  getGitProvider: () => ({
    createIssue: (...args: unknown[]) => mockCreateIssue(...args),
    commentOnIssue: (...args: unknown[]) => mockCommentOnIssue(...args),
  }),
}));

import { success, info, warn, error } from '../shared/ui/index.js';
import { confirm, promptInput } from '../shared/prompt/index.js';
import { createIssueAndSaveTask, saveTaskFile, saveTaskFromInteractive } from '../features/tasks/add/index.js';
import { getCurrentBranch, branchExists } from '../infra/task/index.js';
import { summarizeTaskName } from '../infra/task/summarize.js';
import { TaskRunner } from '../infra/task/runner.js';
import { ActiveTaskTargetConflictError } from '../infra/task/activeTaskTarget.js';
import { cleanupTaskSpecDirectory, prepareTaskSpecDirectory } from '../infra/task/enqueueService.js';
import { hasTaskDirectory } from '../infra/task/taskStateReader.js';

const mockSuccess = vi.mocked(success);
const mockInfo = vi.mocked(info);
const mockWarn = vi.mocked(warn);
const mockError = vi.mocked(error);
const mockConfirm = vi.mocked(confirm);
const mockPromptInput = vi.mocked(promptInput);
const mockGetCurrentBranch = vi.mocked(getCurrentBranch);
const mockBranchExists = vi.mocked(branchExists);
const mockSummarizeTaskName = vi.mocked(summarizeTaskName);

const cancelledPrompt = { kind: 'cancelled' } as const;
const promptValue = <T>(value: T) => ({ kind: 'value', value });

let testDir: string;

function loadTasks(testDir: string): { tasks: Array<Record<string, unknown>> } {
  const raw = fs.readFileSync(path.join(testDir, '.takt', 'tasks.yaml'), 'utf-8');
  return parseYaml(raw) as { tasks: Array<Record<string, unknown>> };
}

function expectNoTaskArtifacts(testDir: string): void {
  expect(fs.existsSync(path.join(testDir, '.takt', 'tasks.yaml'))).toBe(false);
  expect(fs.existsSync(path.join(testDir, '.takt', 'tasks'))).toBe(false);
}

interface TestTaskAttachment {
  placeholder: string;
  tempPath: string;
  fileName: string;
}

function createTempAttachment(root: string, fileName: string, content: string): TestTaskAttachment {
  const sourceDir = path.join(root, 'tmp-attachments');
  fs.mkdirSync(sourceDir, { recursive: true });
  const tempPath = path.join(sourceDir, fileName);
  fs.writeFileSync(tempPath, content, 'utf-8');
  return {
    placeholder: '[Image #1]',
    tempPath,
    fileName,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockConfirmWithCancel.mockReset();
  mockPromptInputWithCancel.mockReset();
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-02-10T04:40:00.000Z'));
  testDir = fs.mkdtempSync(path.join(tmpdir(), 'takt-test-save-'));
  mockGetCurrentBranch.mockReturnValue('main');
  mockBranchExists.mockReturnValue(true);
  mockCreateIssue.mockReturnValue({
    success: true,
    issueNumber: 42,
    url: 'https://github.com/owner/repo/issues/42',
  });
  mockCommentOnIssue.mockReturnValue({ success: true });
});

afterEach(() => {
  vi.useRealTimers();
  if (testDir && fs.existsSync(testDir)) {
    fs.rmSync(testDir, { recursive: true });
  }
});

describe('saveTaskFile', () => {
  it.each([false, true])('prepares before entering the publication scope and respects pre-publication abort (%s)', async (aborted) => {
    const controller = new AbortController();
    const scope = vi.fn<EnqueuedTaskPublicationScope>(async (publish) => {
      expect(mockSummarizeTaskName).toHaveBeenCalledOnce();
      expectNoTaskArtifacts(testDir);
      const prepared = prepareTaskSpecDirectory(testDir, 'Scoped task');
      try {
        if (aborted) controller.abort();
        return await publish(prepared);
      } finally {
        if (!await hasTaskDirectory(testDir, prepared.taskDir)) {
          cleanupTaskSpecDirectory(prepared.taskDir);
        }
      }
    });
    const saving = saveTaskFile(testDir, 'Scoped task', undefined, undefined, controller.signal, scope);
    if (aborted) {
      await expect(saving).rejects.toThrow();
      expectNoTaskArtifacts(testDir);
    } else {
      const saved = await saving;
      expect(loadTasks(testDir).tasks[0]!.name).toBe(saved.taskName);
    }
    expect(scope).toHaveBeenCalledOnce();
  });

  it.each([
    { target: 'Issue', options: { issue: 1465 }, running: false },
    { target: 'Issue', options: { issue: 1465 }, running: true },
    { target: 'PR', options: { prNumber: 456, worktree: true, branch: 'feature/review' }, running: false },
    { target: 'PR', options: { prNumber: 456, worktree: true, branch: 'feature/review' }, running: true },
    { target: 'branch', options: { worktree: true, branch: 'feature/shared' }, running: false },
    { target: 'branch', options: { worktree: true, branch: 'feature/shared' }, running: true },
  ])('allows a human to save another $target task with running=$running', async ({ options, running }) => {
    const first = await saveTaskFile(testDir, 'First task', options);
    if (running) new TaskRunner(testDir).claimNextTasks(1);
    const before = loadTasks(testDir).tasks[0];

    const second = await saveTaskFile(testDir, 'Second task', options);

    const tasks = loadTasks(testDir).tasks;
    expect(tasks).toHaveLength(2);
    expect(tasks[0]).toEqual(before);
    expect(tasks[1]).toMatchObject({ status: 'pending' });
    expect(second.taskName).not.toBe(first.taskName);
    expect(tasks[1]?.issue).toBe(tasks[0]?.issue);
    expect(tasks[1]?.pr_number).toBe(tasks[0]?.pr_number);
    expect(tasks[1]?.branch).toBe(tasks[0]?.branch);
    expect(fs.readFileSync(path.join(testDir, String(tasks[1]?.task_dir), 'order.md'), 'utf-8')).toBe('Second task');
    expect(mockWarn).not.toHaveBeenCalled();
    expect(mockError).not.toHaveBeenCalled();
    expect(mockConfirm).not.toHaveBeenCalled();
    expect(mockPromptInput).not.toHaveBeenCalled();
  });

  it('allows interactive saving for an Issue with a running task without extra prompts', async () => {
    await saveTaskFile(testDir, 'First task', { issue: 1465 });
    new TaskRunner(testDir).claimNextTasks(1);

    await saveTaskFromInteractive(testDir, '# Fix login\n\nIssue: #1465\n\nFix the timeout.', 'default', {
      issue: 1465,
      presetSettings: { worktree: true, autoPr: false, draftPr: false },
    });

    expect(loadTasks(testDir).tasks.map((task) => [task.status, task.issue])).toEqual([
      ['running', 1465], ['pending', 1465],
    ]);
    expect(mockSuccess).toHaveBeenCalledOnce();
    expect(mockWarn).not.toHaveBeenCalled();
    expect(mockError).not.toHaveBeenCalled();
    expect(mockConfirm).not.toHaveBeenCalled();
    expect(mockPromptInput).not.toHaveBeenCalled();
  });

  it.each([
    { target: 'Issue', options: { issue: 1465 }, running: false },
    { target: 'Issue', options: { issue: 1465 }, running: true },
    { target: 'PR', options: { prNumber: 456, worktree: true, branch: 'feature/review' }, running: false },
    { target: 'PR', options: { prNumber: 456, worktree: true, branch: 'feature/review' }, running: true },
    { target: 'branch', options: { worktree: true, branch: 'feature/shared' }, running: false },
    { target: 'branch', options: { worktree: true, branch: 'feature/shared' }, running: true },
  ])('rejects automatic saving of another $target task with running=$running and cleans its spec', async ({ options, running }) => {
    await saveTaskFile(testDir, 'First task', options);
    if (running) new TaskRunner(testDir).claimNextTasks(1);
    const before = loadTasks(testDir);
    const directories = fs.readdirSync(path.join(testDir, '.takt', 'tasks'));

    await expect(saveTaskFile(testDir, 'Automatic task', {
      ...options, deduplicateActiveTargets: true,
    })).rejects.toThrow(ActiveTaskTargetConflictError);

    expect(loadTasks(testDir)).toEqual(before);
    expect(fs.readdirSync(path.join(testDir, '.takt', 'tasks'))).toEqual(directories);
  });

  it('does not persist the automatic registration policy in task records', async () => {
    await saveTaskFile(testDir, 'Automatic task', { issue: 1465, deduplicateActiveTargets: true });

    const task = loadTasks(testDir).tasks[0]!;
    expect(task).toMatchObject({ issue: 1465, status: 'pending' });
    expect(task).not.toHaveProperty('deduplicateActiveTargets');
  });

  it('should append task to tasks.yaml', async () => {
    const created = await saveTaskFile(testDir, 'Implement feature X\nDetails here');

    expect(created.taskName).toContain('implement-feature-x');
    expect(created.tasksFile).toBe(path.join(testDir, '.takt', 'tasks.yaml'));
    expect(fs.existsSync(created.tasksFile)).toBe(true);

    const tasks = loadTasks(testDir).tasks;
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.content).toBeUndefined();
    expect(tasks[0]?.task_dir).toBeTypeOf('string');
    expect(tasks[0]?.slug).toBeTypeOf('string');
    expect(tasks[0]?.summary).toBe('Implement feature X');
    const taskDir = path.join(testDir, String(tasks[0]?.task_dir));
    expect(fs.existsSync(path.join(taskDir, 'order.md'))).toBe(true);
    expect(fs.readFileSync(path.join(taskDir, 'order.md'), 'utf-8')).toContain('Implement feature X');
  });

  it('should include optional fields', async () => {
    await saveTaskFile(testDir, 'Task', {
      workflow: 'review',
      issue: 42,
      worktree: true,
      branch: 'feat/my-branch',
      autoPr: false,
    });

    const task = loadTasks(testDir).tasks[0]!;
    expect(task.workflow).toBe('review');
    expect(task.issue).toBe(42);
    expect(task.worktree).toBe(true);
    expect(task.branch).toBe('feat/my-branch');
    expect(task.auto_pr).toBe(false);
    expect(task.task_dir).toBeTypeOf('string');
  });

  it('should persist workflow key', async () => {
    await saveTaskFile(testDir, 'Task', {
      workflow: 'review',
    });

    const task = loadTasks(testDir).tasks[0]!;
    expect(task.workflow).toBe('review');
  });

  it('should persist runtime_assignment when runtimeAssignment is provided', async () => {
    fs.mkdirSync(path.join(testDir, '.takt'), { recursive: true });
    fs.writeFileSync(path.join(testDir, '.takt', 'runtime.yaml'), [
      'version: 1',
      'companion:',
      '  enabled: false',
      'provider:',
      '  defaults:',
      '    profile: base',
      '  profiles:',
      '    base:',
      '      provider: mock',
      '      model: base-model',
      '  assignments:',
      '    slow:',
      '      defaults:',
      '        profile: base',
      '',
    ].join('\n'));
    await saveTaskFile(testDir, 'Task', {
      workflow: 'review',
      runtimeAssignment: 'slow',
    });

    const task = loadTasks(testDir).tasks[0]!;
    expect(task.runtime_assignment).toBe('slow');
  });

  it('should not write runtime_assignment when runtimeAssignment is omitted', async () => {
    await saveTaskFile(testDir, 'Task', {
      workflow: 'review',
    });

    const task = loadTasks(testDir).tasks[0]!;
    expect(task).not.toHaveProperty('runtime_assignment');
  });

  it('should persist base_branch when it is provided', async () => {
    await saveTaskFile(testDir, 'Task', {
      workflow: 'review',
      issue: 42,
      worktree: true,
      branch: 'feature/bugfix',
      baseBranch: 'release/main',
    });

    const task = loadTasks(testDir).tasks[0]!;
    expect(task.base_branch).toBe('release/main');
  });

  it('should persist draft_pr when draftPr is true', async () => {
    await saveTaskFile(testDir, 'Draft task', {
      autoPr: true,
      draftPr: true,
    });

    const task = loadTasks(testDir).tasks[0]!;
    expect(task.auto_pr).toBe(true);
    expect(task.draft_pr).toBe(true);
  });

  it('should persist managed_pr when managedPr is true', async () => {
    const options = {
      worktree: true,
      autoPr: true,
      managedPr: true,
    };

    await saveTaskFile(testDir, 'Managed PR task', options);

    const task = loadTasks(testDir).tasks[0]!;
    expect(task.auto_pr).toBe(true);
    expect(task.managed_pr).toBe(true);
  });

  it('should reject managed_pr when autoPr is false', async () => {
    await expect(saveTaskFile(testDir, 'Managed PR task', {
      worktree: true,
      managedPr: true,
    })).rejects.toThrow('managed_pr requires auto_pr to be true');
    expect(mockSummarizeTaskName).not.toHaveBeenCalled();
    expectNoTaskArtifacts(testDir);
  });

  it('should reject managed_pr when worktree is disabled', async () => {
    await expect(saveTaskFile(testDir, 'Managed PR task', {
      autoPr: true,
      managedPr: true,
    })).rejects.toThrow('managed_pr requires worktree to be enabled');
    expect(mockSummarizeTaskName).not.toHaveBeenCalled();
    expectNoTaskArtifacts(testDir);
  });

  it('should remove created task dir when runner.addTask fails after writing order.md', async () => {
    fs.mkdirSync(path.join(testDir, '.takt'), { recursive: true });
    fs.writeFileSync(path.join(testDir, '.takt', 'tasks.yaml'), 'tasks: [broken', 'utf-8');

    await expect(saveTaskFile(testDir, 'Broken task config')).rejects.toThrow('Invalid tasks.yaml');

    expect(fs.readFileSync(path.join(testDir, '.takt', 'tasks.yaml'), 'utf-8')).toBe('tasks: [broken');
    expect(fs.existsSync(path.join(testDir, '.takt', 'tasks'))).toBe(false);
  });

  it('should persist should_publish_branch_to_origin when shouldPublishBranchToOrigin is true', async () => {
    await saveTaskFile(testDir, 'PR fix task', {
      worktree: true,
      branch: 'takt/1/fix',
      autoPr: false,
      shouldPublishBranchToOrigin: true,
    });

    const task = loadTasks(testDir).tasks[0]!;
    expect(task.should_publish_branch_to_origin).toBe(true);
    expect(task.worktree).toBe(true);
    expect(task.branch).toBe('takt/1/fix');
    expect(task.auto_pr).toBe(false);
  });

  it('should generate unique names on duplicates', async () => {
    const first = await saveTaskFile(testDir, 'Same title');
    const second = await saveTaskFile(testDir, 'Same title');

    expect(first.taskName).not.toBe(second.taskName);

    const tasks = loadTasks(testDir).tasks;
    expect(tasks).toHaveLength(2);
    expect(tasks[0]?.task_dir).toBe('.takt/tasks/20260210-044000-same-title');
    expect(tasks[1]?.task_dir).toBe('.takt/tasks/20260210-044000-same-title-2');
    expect(fs.readFileSync(path.join(testDir, String(tasks[0]?.task_dir), 'order.md'), 'utf-8')).toContain('Same title');
    expect(fs.readFileSync(path.join(testDir, String(tasks[1]?.task_dir), 'order.md'), 'utf-8')).toContain('Same title');
  });

  it('should reserve the next task directory without overwriting an existing order.md on slug collision', async () => {
    const existingDir = path.join(testDir, '.takt', 'tasks', '20260210-044000-same-title-new-task-body');
    fs.mkdirSync(existingDir, { recursive: true });
    fs.writeFileSync(path.join(existingDir, 'order.md'), 'Existing task body', 'utf-8');

    await saveTaskFile(testDir, 'Same title\nNew task body');

    const task = loadTasks(testDir).tasks[0]!;
    expect(task.task_dir).toBe('.takt/tasks/20260210-044000-same-title-new-task-body-2');
    expect(fs.readFileSync(path.join(existingDir, 'order.md'), 'utf-8')).toBe('Existing task body');
    expect(fs.readFileSync(path.join(testDir, String(task.task_dir), 'order.md'), 'utf-8')).toBe(
      'Same title\nNew task body',
    );
  });

  it('should promote image attachments and append relative paths to order.md', async () => {
    const attachment = createTempAttachment(testDir, 'image-1.png', 'png-data');

    await saveTaskFile(testDir, 'Use [Image #1] as the visual reference.', {
      attachments: [attachment],
    });

    const task = loadTasks(testDir).tasks[0]!;
    const taskDir = path.join(testDir, String(task.task_dir));
    const orderContent = fs.readFileSync(path.join(taskDir, 'order.md'), 'utf-8');

    expect(orderContent).toContain('Use [Image #1] as the visual reference.');
    expect(orderContent).toContain('- [Image #1]: `attachments/image-1.png`');
    expect(fs.readFileSync(path.join(taskDir, 'attachments', 'image-1.png'), 'utf-8')).toBe('png-data');
  });

  it('should reserve the next attachment task directory without overwriting an existing order.md', async () => {
    const existingDir = path.join(testDir, '.takt', 'tasks', '20260210-044000-use-image-1');
    fs.mkdirSync(existingDir, { recursive: true });
    fs.writeFileSync(path.join(existingDir, 'order.md'), 'Existing attachment task body', 'utf-8');
    const attachment = createTempAttachment(testDir, 'image-1.png', 'png-data');

    await saveTaskFile(testDir, 'Use [Image #1].', {
      attachments: [attachment],
    });

    const task = loadTasks(testDir).tasks[0]!;
    const taskDir = path.join(testDir, String(task.task_dir));
    expect(task.task_dir).toBe('.takt/tasks/20260210-044000-use-image-1-2');
    expect(fs.readFileSync(path.join(existingDir, 'order.md'), 'utf-8')).toBe('Existing attachment task body');
    expect(fs.readFileSync(path.join(taskDir, 'order.md'), 'utf-8')).toContain('Use [Image #1].');
    expect(fs.readFileSync(path.join(taskDir, 'attachments', 'image-1.png'), 'utf-8')).toBe('png-data');
  });

  it('should share task directory reservation between plain and attachment tasks', async () => {
    const first = await saveTaskFile(testDir, 'Shared task directory');
    const attachment = createTempAttachment(testDir, 'image-1.png', 'png-data');

    const second = await saveTaskFile(testDir, 'Shared task directory', {
      attachments: [attachment],
    });

    const tasks = loadTasks(testDir).tasks;
    expect(first.taskName).not.toBe(second.taskName);
    expect(tasks[0]?.task_dir).toBe('.takt/tasks/20260210-044000-shared-task-directory');
    expect(tasks[1]?.task_dir).toBe('.takt/tasks/20260210-044000-shared-task-directory-2');
    expect(fs.readFileSync(path.join(testDir, String(tasks[0]?.task_dir), 'order.md'), 'utf-8')).toBe(
      'Shared task directory',
    );
    expect(fs.readFileSync(path.join(testDir, String(tasks[1]?.task_dir), 'order.md'), 'utf-8')).toContain(
      "attachments/image-1.png",
    );
  });

  it('should replace pasted image temp paths in generated task content with task attachment paths', async () => {
    const attachment = createTempAttachment(testDir, 'image-1.png', 'png-data');

    await saveTaskFile(testDir, `Use [Image #1] (\`${attachment.tempPath}\`) as the visual reference.`, {
      attachments: [attachment],
    });

    const task = loadTasks(testDir).tasks[0]!;
    const taskDir = path.join(testDir, String(task.task_dir));
    const orderContent = fs.readFileSync(path.join(taskDir, 'order.md'), 'utf-8');

    expect(orderContent).toContain('Use [Image #1] (`attachments/image-1.png`) as the visual reference.');
    expect(orderContent).not.toContain(attachment.tempPath);
    expect(orderContent).toContain('- [Image #1]: `attachments/image-1.png`');
  });

  it('should wrap bare pasted image temp paths when normalizing generated task content', async () => {
    const attachment = createTempAttachment(testDir, 'image-1.png', 'png-data');

    await saveTaskFile(testDir, `Use the visual reference at ${attachment.tempPath}.`, {
      attachments: [attachment],
    });

    const task = loadTasks(testDir).tasks[0]!;
    const taskDir = path.join(testDir, String(task.task_dir));
    const orderContent = fs.readFileSync(path.join(taskDir, 'order.md'), 'utf-8');

    expect(orderContent).toContain('Use the visual reference at `attachments/image-1.png`.');
    expect(orderContent).not.toContain(attachment.tempPath);
  });

  it('should not create task artifacts when attachment promotion fails', async () => {
    const attachment: TestTaskAttachment = {
      placeholder: '[Image #1]',
      tempPath: path.join(testDir, 'missing-image-1.png'),
      fileName: 'image-1.png',
    };

    await expect(saveTaskFile(testDir, 'Use [Image #1].', {
      attachments: [attachment],
    })).rejects.toThrow();

    expectNoTaskArtifacts(testDir);
  });

  it('should reject symlink attachment tempPath and clean up task artifacts', async () => {
    const sourcePath = path.join(testDir, 'source-image.png');
    const symlinkPath = path.join(testDir, 'linked-image.png');
    fs.writeFileSync(sourcePath, 'png-data', 'utf-8');
    fs.symlinkSync(sourcePath, symlinkPath);

    await expect(saveTaskFile(testDir, 'Use [Image #1].', {
      attachments: [{
        placeholder: '[Image #1]',
        tempPath: symlinkPath,
        fileName: 'image-1.png',
      }],
    })).rejects.toThrow(`Task attachment source must be a regular file: ${symlinkPath}`);

    expectNoTaskArtifacts(testDir);
  });

  it('should reject directory attachment tempPath and clean up task artifacts', async () => {
    const directoryPath = path.join(testDir, 'image-directory');
    fs.mkdirSync(directoryPath);

    await expect(saveTaskFile(testDir, 'Use [Image #1].', {
      attachments: [{
        placeholder: '[Image #1]',
        tempPath: directoryPath,
        fileName: 'image-1.png',
      }],
    })).rejects.toThrow(`Task attachment source must be a regular file: ${directoryPath}`);

    expectNoTaskArtifacts(testDir);
  });
});

describe('saveTaskFromInteractive', () => {
  it('should always save task with worktree settings', async () => {
    mockPromptInput.mockResolvedValueOnce('');
    mockPromptInput.mockResolvedValueOnce('');
    mockConfirm.mockResolvedValueOnce(true);  // auto-create PR?
    mockConfirm.mockResolvedValueOnce(true);  // create as draft?

    await saveTaskFromInteractive(testDir, 'Task content');

    expect(mockSuccess).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('Task created:'));
    const tasks = loadTasks(testDir).tasks;
    expect(tasks).toHaveLength(1);
    const task = tasks[0]!;
    expect(task.worktree).toBe(true);
    expect(task.auto_pr).toBe(true);
    expect(task.draft_pr).toBe(true);
  });

  it('should not create task artifacts or show a creation result when settings are cancelled', async () => {
    mockPromptInputWithCancel.mockResolvedValueOnce(cancelledPrompt);

    await expect(saveTaskFromInteractive(testDir, 'Task content', 'default', {
      allowCancel: true,
    })).resolves.toEqual(cancelledPrompt);

    expectNoTaskArtifacts(testDir);
    expect(mockSuccess).not.toHaveBeenCalled();
    expect(mockInfo).not.toHaveBeenCalled();
  });

  it('starts settings from the first prompt again after a cancelled save attempt', async () => {
    mockPromptInputWithCancel
      .mockResolvedValueOnce(promptValue('/tmp/first-worktree'))
      .mockResolvedValueOnce(promptValue('first-branch'))
      .mockResolvedValueOnce(promptValue(null))
      .mockResolvedValueOnce(promptValue(null));
    mockConfirmWithCancel
      .mockResolvedValueOnce(promptValue(true))
      .mockResolvedValueOnce(cancelledPrompt)
      .mockResolvedValueOnce(promptValue(false));

    await expect(saveTaskFromInteractive(testDir, 'Task content', 'default', {
      allowCancel: true,
    })).resolves.toEqual(cancelledPrompt);
    expectNoTaskArtifacts(testDir);

    await saveTaskFromInteractive(testDir, 'Task content', 'default', { allowCancel: true });

    expect(mockPromptInputWithCancel.mock.calls.map(([message]) => message)).toEqual([
      'Worktree path (Enter for auto)',
      'Branch name (Enter for auto)',
      'Worktree path (Enter for auto)',
      'Branch name (Enter for auto)',
    ]);
    const task = loadTasks(testDir).tasks[0]!;
    expect(task.worktree).toBe(true);
    expect(task.branch).toBeUndefined();
    expect(task.auto_pr).toBe(false);
    expect(mockSuccess).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('Task created:'));
  });

  it('should keep worktree enabled even when auto-pr is declined', async () => {
    mockPromptInput.mockResolvedValueOnce('');
    mockPromptInput.mockResolvedValueOnce('');
    mockConfirm.mockResolvedValueOnce(false);

    await saveTaskFromInteractive(testDir, 'Task content');

    const task = loadTasks(testDir).tasks[0]!;
    expect(task.worktree).toBe(true);
    expect(task.branch).toBeUndefined();
    expect(task.auto_pr).toBe(false);
  });

  it('should display workflow info when specified', async () => {
    mockPromptInput.mockResolvedValueOnce('');
    mockPromptInput.mockResolvedValueOnce('');
    mockConfirm.mockResolvedValueOnce(false);

    await saveTaskFromInteractive(testDir, 'Task content', 'review');

    expect(mockInfo).toHaveBeenCalledWith(expect.stringContaining('review'));
  });

  it('should record issue number in tasks.yaml when issue option is provided', async () => {
    mockPromptInput.mockResolvedValueOnce('');
    mockPromptInput.mockResolvedValueOnce('');
    mockConfirm.mockResolvedValueOnce(false);

    await saveTaskFromInteractive(testDir, 'Fix login bug', 'default', { issue: 42 });

    const task = loadTasks(testDir).tasks[0]!;
    expect(task.issue).toBe(42);
    expect(mockCommentOnIssue).not.toHaveBeenCalled();
  });

  it('should record PR review metadata and the resolved PR head branch in tasks.yaml', async () => {
    await saveTaskFromInteractive(testDir, 'Fix PR review comments', 'default', {
      prNumber: 456,
      allowCancel: true,
      presetSettings: {
        worktree: true,
        branch: 'feature/fix-pr-review',
        autoPr: false,
        draftPr: false,
      },
    });

    const task = loadTasks(testDir).tasks[0]!;
    expect(task.source).toBe('pr_review');
    expect(task.pr_number).toBe(456);
    expect(task.branch).toBe('feature/fix-pr-review');
    expect(mockPromptInputWithCancel).not.toHaveBeenCalled();
    expect(mockConfirmWithCancel).not.toHaveBeenCalled();
  });

  it('should record PR context without PR review metadata when contextPrNumber option is provided', async () => {
    await saveTaskFile(testDir, 'Fix context-linked task', {
      workflow: 'default',
      contextPrNumber: 456,
    });

    const task = loadTasks(testDir).tasks[0]!;
    expect(task.context_pr_number).toBe(456);
    expect(task).not.toHaveProperty('source');
    expect(task).not.toHaveProperty('pr_number');
  });

  it('should persist image attachments when saving an interactive task with preset settings', async () => {
    const attachment = createTempAttachment(testDir, 'image-1.png', 'interactive-image');

    await saveTaskFromInteractive(testDir, 'Review [Image #1].', 'default', {
      presetSettings: { worktree: true, autoPr: false, draftPr: false },
      attachments: [attachment],
    });

    const task = loadTasks(testDir).tasks[0]!;
    const taskDir = path.join(testDir, String(task.task_dir));
    const orderContent = fs.readFileSync(path.join(taskDir, 'order.md'), 'utf-8');
    expect(task.workflow).toBe('default');
    expect(task.worktree).toBe(true);
    expect(orderContent).toContain('Review [Image #1].');
    expect(orderContent).toContain('- [Image #1]: `attachments/image-1.png`');
    expect(fs.readFileSync(path.join(taskDir, 'attachments', 'image-1.png'), 'utf-8')).toBe('interactive-image');
  });

  it('should keep task content unchanged when attachments are empty', async () => {
    const taskContent = 'Review the login flow.';

    await saveTaskFromInteractive(testDir, taskContent, 'default', {
      presetSettings: { worktree: true, autoPr: false, draftPr: false },
      attachments: [],
    });

    const task = loadTasks(testDir).tasks[0]!;
    const taskDir = path.join(testDir, String(task.task_dir));
    const orderContent = fs.readFileSync(path.join(taskDir, 'order.md'), 'utf-8');
    expect(orderContent).toBe(taskContent);
  });

  it('should save base_branch when current branch is not main/master and user confirms', async () => {
    mockGetCurrentBranch.mockReturnValue('feature/custom-base');
    mockConfirm.mockResolvedValueOnce(true);
    mockPromptInput.mockResolvedValueOnce('');
    mockPromptInput.mockResolvedValueOnce('');
    mockConfirm.mockResolvedValueOnce(false);

    await saveTaskFromInteractive(testDir, 'Task content');

    const task = loadTasks(testDir).tasks[0]!;
    expect(task.base_branch).toBe('feature/custom-base');
  });
});

describe('createIssueAndSaveTask', () => {
  it('should persist issue task attachments through interactive save', async () => {
    const attachment = createTempAttachment(testDir, 'image-1.png', 'issue-image');
    mockPromptInput.mockResolvedValueOnce('');
    mockPromptInput.mockResolvedValueOnce('');
    mockConfirm.mockResolvedValueOnce(false);

    const result = await createIssueAndSaveTask(testDir, 'Review [Image #1].', 'default', {
      attachments: [attachment],
    });

    expect(mockCreateIssue).toHaveBeenCalledWith(
      { title: 'Review [Image #1].', body: 'Review [Image #1].', labels: undefined },
      testDir,
    );
    const task = loadTasks(testDir).tasks[0]!;
    const taskDir = path.join(testDir, String(task.task_dir));
    const orderContent = fs.readFileSync(path.join(taskDir, 'order.md'), 'utf-8');
    expect(task.issue).toBe(42);
    expect(task.workflow).toBe('default');
    expect(result).toMatchObject({ success: true, created: { issueNumber: 42, workflow: 'default' } });
    expect(result).toMatchObject({ created: { taskName: expect.any(String) } });
    expect(orderContent).toContain('Review [Image #1].');
    expect(orderContent).toContain('- [Image #1]: `attachments/image-1.png`');
    expect(fs.readFileSync(path.join(taskDir, 'attachments', 'image-1.png'), 'utf-8')).toBe('issue-image');
    expect(mockCommentOnIssue).not.toHaveBeenCalled();
  });

  it('saves the bound source Issue while commenting the newly created Issue link', async () => {
    mockPromptInput.mockResolvedValueOnce('');
    mockPromptInput.mockResolvedValueOnce('');
    mockConfirm.mockResolvedValueOnce(false);

    await createIssueAndSaveTask(testDir, '# Create execution issue\n\nIssue: #7\n\nImplement the source Issue.', 'default', {
      sourceIssue: { number: 7, language: 'ja' },
    });

    expect(mockCommentOnIssue).toHaveBeenCalledWith(
      7,
      expect.stringContaining('#42 (https://github.com/owner/repo/issues/42)'),
      testDir,
    );
    expect(loadTasks(testDir).tasks[0]?.issue).toBe(7);
  });

  it('should warn and preserve the issue and task when source issue commenting fails', async () => {
    mockCommentOnIssue.mockReturnValue({ success: false, error: 'permission denied' });
    mockPromptInput.mockResolvedValueOnce('');
    mockPromptInput.mockResolvedValueOnce('');
    mockConfirm.mockResolvedValueOnce(false);

    await createIssueAndSaveTask(testDir, '# Create execution issue\n\nIssue: #7\n\nImplement the source Issue.', 'default', {
      sourceIssue: { number: 7, language: 'en' },
    });

    expect(mockWarn).toHaveBeenCalledWith(expect.stringContaining('source Issue #7'));
    expect(mockWarn).toHaveBeenCalledWith(expect.stringContaining('permission denied'));
    expect(loadTasks(testDir).tasks[0]?.issue).toBe(7);
    expect(mockCreateIssue).toHaveBeenCalled();
  });

  it('should not comment when interactive task saving fails', async () => {
    const directoryAttachment = path.join(testDir, 'attachment-dir');
    fs.mkdirSync(directoryAttachment);
    mockPromptInput.mockResolvedValueOnce('');
    mockPromptInput.mockResolvedValueOnce('');
    mockConfirm.mockResolvedValueOnce(false);

    const result = await createIssueAndSaveTask(testDir, 'Review [Image #1].', 'default', {
      attachments: [{
        placeholder: '[Image #1]',
        tempPath: directoryAttachment,
        fileName: 'image-1.png',
      }],
    });

    expect(mockCommentOnIssue).not.toHaveBeenCalled();
    expect(mockError).toHaveBeenCalledWith(expect.stringContaining(
      "#42",
    ));
    expectNoTaskArtifacts(testDir);
    expect(result).toMatchObject({
      success: false,
      failure: { issueCreated: true, issueNumber: 42, taskEnqueued: false, stage: 'task_saving' },
    });
    expect(mockCreateIssue).toHaveBeenCalledTimes(1);
  });

  it('should return the issue creation failure without saving or inventing an issue number', async () => {
    mockCreateIssue.mockReturnValue({ success: false, error: 'permission denied' });

    const result = await createIssueAndSaveTask(testDir, 'Create execution issue', 'default');

    expect(result).toEqual({
      success: false,
      failure: { issueCreated: false, taskEnqueued: false, stage: 'issue_creation', error: 'permission denied' },
    });
    expectNoTaskArtifacts(testDir);
    expect(mockPromptInput).not.toHaveBeenCalled();
    expect(mockCreateIssue).toHaveBeenCalledTimes(1);
  });

  it('should return a created issue with an unknown number without saving a task', async () => {
    mockCreateIssue.mockReturnValue({ success: true, issueNumber: 0, url: 'https://github.com/owner/repo/issues/unknown' });

    const result = await createIssueAndSaveTask(testDir, 'Create execution issue', 'default');

    expect(result).toMatchObject({
      success: false,
      failure: { issueCreated: true, taskEnqueued: false, stage: 'issue_number_parsing', error: expect.any(String) },
    });
    expect(result).toHaveProperty('failure');
    expect(result).not.toHaveProperty('failure.issueNumber');
    expectNoTaskArtifacts(testDir);
    expect(mockCreateIssue).toHaveBeenCalledTimes(1);
  });
});
