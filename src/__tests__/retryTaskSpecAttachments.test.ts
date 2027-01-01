import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  cleanupPreparedRetryTaskSpec,
  prepareRetryTaskSpecWithAttachments,
} from '../features/tasks/retryTaskSpecAttachments.js';
import type { TaskAttachment } from '../features/tasks/attachments.js';

const tempRoots = new Set<string>();

afterEach(() => {
  for (const root of tempRoots) {
    fs.rmSync(root, { recursive: true, force: true });
  }
  tempRoots.clear();
});

function createTempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-retry-attachments-test-'));
  tempRoots.add(root);
  return root;
}

function createAttachment(root: string, content: string): TaskAttachment {
  const tempDir = path.join(root, 'tmp-attachments');
  fs.mkdirSync(tempDir, { recursive: true });
  const tempPath = path.join(tempDir, 'image-1.png');
  fs.writeFileSync(tempPath, content, 'utf-8');
  return {
    placeholder: '[Image #1]',
    tempPath,
    fileName: 'image-1.png',
  };
}

describe('prepareRetryTaskSpecWithAttachments', () => {
  it('should not give an attachment the number of an image the note names without attaching it', () => {
    const projectDir = createTempRoot();
    const attachment = { ...createAttachment(projectDir, 'new-image'), placeholder: '[Image #2]', fileName: 'image-2.png' };

    const prepared = prepareRetryTaskSpecWithAttachments(
      projectDir, 'Original task without images', 'Ignore [Image #1] and check [Image #2].', [attachment],
    );

    expect(prepared?.retryNote).toBe('Ignore [Image #1] and check [Image #2].');
    expect(fs.readdirSync(path.join(prepared!.taskDir, 'attachments'))).toEqual(['image-2.png']);
  });

  it.each([
    { label: 'the number the attachment would take', named: '[Image #1]', file: 'image-2.png' },
    { label: 'a number past the safe integer range', named: '[Image #9007199254740992]', file: 'image-1.png' },
  ])('should renumber an attachment around $label', ({ named, file }) => {
    const projectDir = createTempRoot();
    const attachment = { ...createAttachment(projectDir, 'new-image'), placeholder: '[Image #7]', fileName: 'image-7.png' };

    const prepared = prepareRetryTaskSpecWithAttachments(
      projectDir, 'Original task without images', `Ignore ${named} and check [Image #7].`, [attachment],
    );

    expect(prepared?.retryNote).toBe(`Ignore ${named} and check [Image #${file.match(/\d+/)![0]}].`);
    expect(fs.readdirSync(path.join(prepared!.taskDir, 'attachments'))).toEqual([file]);
  });

  it('should number attachments past a huge number the original task already uses', () => {
    const projectDir = createTempRoot();
    const attachments = [1, 2].map((index) => ({
      ...createAttachment(projectDir, `new-image-${index}`), placeholder: `[Image #${index}]`, fileName: `image-${index}.png`,
    }));

    const prepared = prepareRetryTaskSpecWithAttachments(
      projectDir, 'Original [Image #9007199254740992]', 'Keep [Image #9007199254740992], add [Image #1] and [Image #2].', attachments,
    );

    expect(prepared?.retryNote).toBe('Keep [Image #9007199254740992], add [Image #9007199254740993] and [Image #9007199254740994].');
  });

  it('should copy existing task_dir attachments and renumber newly pasted images', () => {
    const projectDir = createTempRoot();
    const sourceTaskDirRelative = '.takt/tasks/source-task';
    const sourceTaskDir = path.join(projectDir, sourceTaskDirRelative);
    fs.mkdirSync(path.join(sourceTaskDir, 'attachments'), { recursive: true });
    fs.writeFileSync(
      path.join(sourceTaskDir, 'order.md'),
      [
        'Original task with [Image #1].',
        '',
        '## 添付画像',
        '',
        '- [Image #1]: `attachments/image-1.png`',
      ].join('\n'),
      'utf-8',
    );
    fs.writeFileSync(path.join(sourceTaskDir, 'attachments', 'image-1.png'), 'old-image', 'utf-8');
    const attachment = createAttachment(projectDir, 'new-image');

    const prepared = prepareRetryTaskSpecWithAttachments(
      projectDir,
      'display-only content',
      'Use [Image #1].',
      [attachment],
      sourceTaskDirRelative,
    );

    expect(prepared).toBeDefined();
    if (!prepared) {
      throw new Error('Prepared retry task spec is required.');
    }
    const preparedTaskDir = prepared.taskDir;
    const orderContent = fs.readFileSync(path.join(preparedTaskDir, 'order.md'), 'utf-8');
    expect(prepared.retryNote).toBe('Use [Image #2].');
    expect(orderContent).toContain('Original task with [Image #1].');
    expect(orderContent).toContain('Use [Image #2].');
    expect(orderContent).toContain('- [Image #1]: `attachments/image-1.png`');
    expect(orderContent).toContain('- [Image #2]: `attachments/image-2.png`');
    expect(fs.readFileSync(path.join(preparedTaskDir, 'attachments', 'image-1.png'), 'utf-8')).toBe('old-image');
    expect(fs.readFileSync(path.join(preparedTaskDir, 'attachments', 'image-2.png'), 'utf-8')).toBe('new-image');

    cleanupPreparedRetryTaskSpec(prepared);
  });

  it('should renumber newly pasted images against existing content without task_dir', () => {
    const projectDir = createTempRoot();
    const attachment = createAttachment(projectDir, 'new-image');

    const prepared = prepareRetryTaskSpecWithAttachments(
      projectDir,
      [
        'Original task with [Image #1].',
        '',
        '## 添付画像',
        '',
        '- [Image #1]: `attachments/image-1.png`',
      ].join('\n'),
      'Use [Image #1].',
      [attachment],
    );

    expect(prepared).toBeDefined();
    if (!prepared) {
      throw new Error('Prepared retry task spec is required.');
    }
    const orderContent = fs.readFileSync(path.join(prepared.taskDir, 'order.md'), 'utf-8');
    expect(prepared.retryNote).toBe('Use [Image #2].');
    expect(orderContent).toContain('Original task with [Image #1].');
    expect(orderContent).toContain('Use [Image #2].');
    expect(orderContent).toContain('- [Image #2]: `attachments/image-2.png`');
    expect(fs.readFileSync(path.join(prepared.taskDir, 'attachments', 'image-2.png'), 'utf-8')).toBe('new-image');

    cleanupPreparedRetryTaskSpec(prepared);
  });

  it.each([
    { label: 'the original task already names [Image #7]', base: 'Original task with [Image #7].',
      file: 'image-8.png', retryNote: 'Ignore [Image #1] and check [Image #8].' },
    { label: 'the original task has no image', base: 'Original task without images',
      file: 'image-2.png', retryNote: 'Ignore [Image #1] and check [Image #2].' },
  ])('should number a new attachment after the original task and skip an unattached note number when $label', ({ base, file, retryNote }) => {
    const projectDir = createTempRoot();
    const attachment = { ...createAttachment(projectDir, 'new-image'), placeholder: '[Image #7]', fileName: 'image-7.png' };

    const prepared = prepareRetryTaskSpecWithAttachments(
      projectDir, base, 'Ignore [Image #1] and check [Image #7].', [attachment],
    );

    expect(prepared?.retryNote).toBe(retryNote);
    expect(fs.readdirSync(path.join(prepared!.taskDir, 'attachments'))).toEqual([file]);
  });

  it('should reject symlinked task_dir order.md before preparing retry attachments', () => {
    const projectDir = createTempRoot();
    const sourceTaskDirRelative = '.takt/tasks/source-task';
    const sourceTaskDir = path.join(projectDir, sourceTaskDirRelative);
    const linkedOrderPath = path.join(projectDir, 'linked-order.md');
    const attachment = createAttachment(projectDir, 'new-image');
    fs.mkdirSync(sourceTaskDir, { recursive: true });
    fs.writeFileSync(linkedOrderPath, 'External order', 'utf-8');
    fs.symlinkSync(linkedOrderPath, path.join(sourceTaskDir, 'order.md'));

    expect(() =>
      prepareRetryTaskSpecWithAttachments(
        projectDir,
        'display-only content',
        'Use [Image #1].',
        [attachment],
        sourceTaskDirRelative,
      )).toThrow(`Task spec file must be a regular file: ${path.join(sourceTaskDir, 'order.md')}`);
    expect(fs.readdirSync(path.join(projectDir, '.takt', 'tasks'))).toEqual(['source-task']);
  });
});
