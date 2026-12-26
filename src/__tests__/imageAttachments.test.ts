import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildInteractiveResultWithAttachments,
  cleanupInteractiveResultAttachments,
  createImageAttachmentStore,
  createImagePasteHandler,
  createSentImageAttachments,
  createSessionImageAttachmentStore,
  resolvePromptImageAttachments,
  selectNamedImages,
  type InteractiveImageAttachment,
} from '../features/interactive/imageAttachments.js';

const tempRoots = new Set<string>();

afterEach(() => {
  for (const root of tempRoots) {
    fs.rmSync(root, { recursive: true, force: true });
  }
  tempRoots.clear();
});

function createTempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-image-attachments-test-'));
  tempRoots.add(root);
  return root;
}

function createTempImage(root: string, fileName: string): string {
  const filePath = path.join(root, fileName);
  fs.writeFileSync(filePath, Buffer.from('image-data'));
  return filePath;
}

describe('createImageAttachmentStore', () => {
  it('should save pasted images under the session tmp attachment directory', async () => {
    const tmpRoot = createTempRoot();
    const store = createImageAttachmentStore({
      tmpRoot,
      sessionId: 'session-abc',
    });
    const imageData = Buffer.from('png-data');

    const attachment = await store.saveImage(imageData, 'image/png');

    expect(attachment).toEqual({
      placeholder: '[Image #1]',
      tempPath: path.join(tmpRoot, 'session-abc', 'attachments', 'image-1.png'),
      fileName: 'image-1.png',
    });
    expect(fs.readFileSync(attachment.tempPath)).toEqual(imageData);
  });

  it('should assign stable placeholders and relative paths in paste order', async () => {
    const tmpRoot = createTempRoot();
    const store = createImageAttachmentStore({
      tmpRoot,
      sessionId: 'session-abc',
    });

    const first = await store.saveImage(Buffer.from('first'), 'image/png');
    const second = await store.saveImage(Buffer.from('second'), 'image/png');

    expect(first.placeholder).toBe('[Image #1]');
    expect(first.fileName).toBe('image-1.png');
    expect(second.placeholder).toBe('[Image #2]');
    expect(second.fileName).toBe('image-2.png');
    expect(store.listAttachments()).toEqual([first, second]);
  });

  it('continues numbering from restored attachment metadata without replacing the saved image', async () => {
    const tmpRoot = createTempRoot();
    const firstStore = createImageAttachmentStore({ tmpRoot, sessionId: 'restored-conversation' });
    const originalBytes = Buffer.from('first screenshot');
    const first = await firstStore.saveImage(originalBytes, 'image/png');
    const metadataPath = path.join(tmpRoot, 'attachments.json');
    fs.writeFileSync(metadataPath, JSON.stringify(firstStore.listAttachments()));
    firstStore.seal();
    const restored = createImageAttachmentStore({ tmpRoot, sessionId: 'restored-conversation',
      initialAttachments: JSON.parse(fs.readFileSync(metadataPath, 'utf8')) });

    const secondBytes = Buffer.from('second screenshot');
    const second = await restored.saveImage(secondBytes, 'image/png');

    expect(first.placeholder).toBe('[Image #1]');
    expect(second.placeholder).toBe('[Image #2]');
    expect(second.tempPath).not.toBe(first.tempPath);
    expect(fs.readFileSync(first.tempPath)).toEqual(originalBytes);
    expect(fs.readFileSync(second.tempPath)).toEqual(secondBytes);
    expect(restored.listAttachments()).toEqual([first, second]);
  });

  it('should start after the highest existing file name index', async () => {
    const tmpRoot = createTempRoot();
    const store = createImageAttachmentStore({
      tmpRoot,
      sessionId: 'session-existing-index',
      initialAttachments: [{
        placeholder: '[Image #3]',
        tempPath: path.join(tmpRoot, 'existing-image.png'),
        fileName: 'image-10.png',
      }],
    });

    const attachment = await store.saveImage(Buffer.from('new'), 'image/png');

    expect(attachment.placeholder).toBe('[Image #11]');
    expect(attachment.fileName).toBe('image-11.png');
  });

  it('should start after an explicit index even when initial attachments are lower', async () => {
    const tmpRoot = createTempRoot();
    const store = createImageAttachmentStore({
      tmpRoot,
      sessionId: 'session-explicit-index',
      initialAttachmentIndex: 20,
    });

    const attachment = await store.saveImage(Buffer.from('new'), 'image/png');

    expect(attachment.placeholder).toBe('[Image #21]');
    expect(attachment.fileName).toBe('image-21.png');
  });

  it('should create session attachment directories and pasted files with private permissions', async () => {
    const tmpRoot = createTempRoot();
    const store = createImageAttachmentStore({
      tmpRoot,
      sessionId: 'session-private',
    });

    const attachment = await store.saveImage(Buffer.from('private'), 'image/png');

    const sessionDir = path.join(tmpRoot, 'session-private');
    const attachmentDir = path.join(sessionDir, 'attachments');
    expect(fs.statSync(sessionDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(attachmentDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(attachment.tempPath).mode & 0o777).toBe(0o600);
  });

  it('should reject an existing attachment path without changing its content', async () => {
    const tmpRoot = createTempRoot();
    const attachmentDir = path.join(tmpRoot, 'session-collision', 'attachments');
    const existingPath = path.join(attachmentDir, 'image-1.png');
    fs.mkdirSync(attachmentDir, { recursive: true });
    fs.writeFileSync(existingPath, 'existing');
    const store = createImageAttachmentStore({
      tmpRoot,
      sessionId: 'session-collision',
    });

    await expect(store.saveImage(Buffer.from('replacement'), 'image/png')).rejects.toThrow(/already exists/);

    expect(fs.readFileSync(existingPath, 'utf-8')).toBe('existing');
  });

  it('should remove the session image attachment directory on cleanup', async () => {
    const tmpRoot = createTempRoot();
    const store = createImageAttachmentStore({
      tmpRoot,
      sessionId: 'session-cleanup',
    });
    const attachment = await store.saveImage(Buffer.from('cleanup'), 'image/png');
    const sessionDir = path.join(tmpRoot, 'session-cleanup');

    expect(fs.existsSync(attachment.tempPath)).toBe(true);

    store.cleanup();

    expect(fs.existsSync(sessionDir)).toBe(false);
  });

  it('should reject unsafe session ids before cleanup can target the tmp root', () => {
    const tmpRoot = createTempRoot();
    const sentinelPath = path.join(tmpRoot, 'sentinel.txt');
    fs.writeFileSync(sentinelPath, 'keep');

    for (const sessionId of ['.', '..', 'nested/session', 'nested\\session', '/absolute', 'C:\\absolute']) {
      expect(() => createImageAttachmentStore({
        tmpRoot,
        sessionId,
      })).toThrow('Image attachment sessionId must be a single path segment.');
      expect(fs.existsSync(tmpRoot)).toBe(true);
      expect(fs.existsSync(sentinelPath)).toBe(true);
    }
  });

  it('should keep a process session store inside the project', async () => {
    // A provider that sandboxes file access can read the project it was pointed
    // at and nothing else, so a pasted image has to live there.
    const projectDir = createTempRoot();
    const store = createSessionImageAttachmentStore(projectDir);

    const attachment = await store.saveImage(Buffer.from('session'), 'image/png');

    expect(attachment.placeholder).toBe('[Image #1]');
    expect(attachment.fileName).toBe('image-1.png');
    expect(attachment.tempPath.startsWith(path.join(projectDir, '.takt', 'tmp', 'images') + path.sep))
      .toBe(true);
    expect(fs.readFileSync(attachment.tempPath)).toEqual(Buffer.from('session'));

    store.cleanup();
    expect(fs.existsSync(attachment.tempPath)).toBe(false);
  });

  it('should create a paste handler that stores images and returns placeholders', async () => {
    const tmpRoot = createTempRoot();
    const store = createImageAttachmentStore({
      tmpRoot,
      sessionId: 'session-paste',
    });
    const onImagePaste = createImagePasteHandler(store);

    const placeholder = await onImagePaste({
      data: Buffer.from('paste'),
      mimeType: 'image/png',
    });

    expect(placeholder).toBe('[Image #1]');
    const [attachment] = store.listAttachments();
    expect(attachment?.tempPath).toBe(path.join(tmpRoot, 'session-paste', 'attachments', 'image-1.png'));
    expect(fs.readFileSync(attachment!.tempPath)).toEqual(Buffer.from('paste'));
  });
});

describe('selectNamedImages', () => {
  function createStore(attachments: readonly InteractiveImageAttachment[]) {
    return createImageAttachmentStore({
      tmpRoot: createTempRoot(),
      sessionId: 'select-named',
      initialAttachments: attachments,
    });
  }

  const image = {
    placeholder: '[Image #1]',
    tempPath: '/tmp/s/attachments/image-1.png',
    fileName: 'image-1.png',
  };

  it.each([
    '見て /tmp/s/attachments/image-1.png',
    '見て /tmp/s/attachments/image-1.pngを見て',
    'file:///tmp/s/attachments/image-1.png',
    'path=/tmp/s/attachments/image-1.png.',
  ])('should select a temp path that stands on its own in %j', (text) => {
    const store = createStore([image]);

    expect(selectNamedImages(store, text)).toEqual(['[Image #1]']);
  });

  it('should select the slash-separated form of a stored temp path', () => {
    const store = createStore([{
      placeholder: '[Image #1]',
      tempPath: 'C:\\tmp\\image-1.png',
      fileName: 'image-1.png',
    }]);

    expect(selectNamedImages(store, 'see C:/tmp/image-1.png')).toEqual(['[Image #1]']);
  });

  it.each([
    '/tmp/s/attachments/image-1.png.bak',
    '/tmp/s/attachments/image-1.png-old',
    '/tmp/s/attachments/image-1.png2',
    '/tmp/s/attachments/image-1.png_old',
    '/tmp/s/attachments/image-1.png.旧',
    '/tmp/s/attachments/image-1.png/other',
    '/tmp/s/attachments/image-1.png\\other',
    '/mnt/backup/tmp/s/attachments/image-1.png',
    './tmp/s/attachments/image-1.png',
    '../tmp/s/attachments/image-1.png',
    '~/tmp/s/attachments/image-1.png',
  ])('should not select a temp path whose boundary is part of a longer token in %j', (text) => {
    const store = createStore([image]);

    expect(selectNamedImages(store, text)).toEqual([]);
  });

  it('should keep matching placeholders and return them in store order without duplicates', () => {
    const first = image;
    const second = {
      placeholder: '[Image #2]',
      tempPath: '/tmp/s/attachments/image-2.png',
      fileName: 'image-2.png',
    };
    const store = createStore([first, second]);

    expect(selectNamedImages(store, '/tmp/s/attachments/image-2.png and [Image #1] and [Image #1]'))
      .toEqual(['[Image #1]', '[Image #2]']);
    expect(selectNamedImages(store, 'no image named here')).toEqual([]);
  });
});

describe('createSentImageAttachments', () => {
  function createStore(attachments: readonly InteractiveImageAttachment[]) {
    return createImageAttachmentStore({
      tmpRoot: createTempRoot(),
      sessionId: 'sent-images',
      initialAttachments: attachments,
    });
  }

  const attachments: readonly InteractiveImageAttachment[] = [
    { placeholder: '[Image #1]', tempPath: '/tmp/sent/image-1.png', fileName: 'image-1.png' },
    { placeholder: '[Image #2]', tempPath: '/tmp/sent/image-2.png', fileName: 'image-2.png' },
    { placeholder: '[Image #3]', tempPath: '/tmp/sent/image-3.png', fileName: 'image-3.png' },
  ];

  it('should list only the recorded placeholders in store order', () => {
    const sent = createSentImageAttachments(createStore(attachments));

    sent.record(['[Image #3]', '[Image #1]']);

    expect(sent.list()).toEqual([attachments[0], attachments[2]]);
  });

  it('should keep earlier records and ignore unknown placeholders', () => {
    const sent = createSentImageAttachments(createStore(attachments));

    sent.record(['[Image #2]']);
    sent.record(['[Image #999]']);
    sent.record([]);

    expect(sent.list()).toEqual([attachments[1]]);
  });

  it('should withdraw images a cleared draft names by placeholder or temp path', () => {
    const sent = createSentImageAttachments(createStore(attachments));

    sent.withdraw('use [Image #1] and /tmp/sent/image-2.png', []);

    expect(sent.select('use [Image #1]')).toEqual([]);
    expect(sent.select('see /tmp/sent/image-1.png')).toEqual([]);
    expect(sent.select('use [Image #2]')).toEqual([]);
    expect(sent.select('see /tmp/sent/image-2.png')).toEqual([]);
    expect(sent.select('use [Image #3]')).toEqual(['[Image #3]']);
  });

  it('should keep the images a queued line holds when a cleared draft names them', () => {
    const sent = createSentImageAttachments(createStore(attachments));

    sent.withdraw('use [Image #1] and [Image #2]', ['[Image #1]']);

    expect(sent.select('use [Image #1] and [Image #2]')).toEqual(['[Image #1]']);
  });

  it('should keep sent images selectable and withdraw entered but unsent ones', () => {
    const sent = createSentImageAttachments(createStore(attachments));

    sent.record(sent.select('use [Image #1]'));
    const queued = sent.select('use [Image #2]');
    sent.withdraw('use [Image #1] and [Image #2]', []);

    expect(sent.select('use [Image #1] and [Image #2] and [Image #3]'))
      .toEqual(['[Image #1]', '[Image #3]']);

    sent.record(queued);
    expect(sent.select('use [Image #2]')).toEqual(['[Image #2]']);
  });
});

describe('resolvePromptImageAttachments', () => {
  it('should return only attachments referenced by placeholders in the prompt', () => {
    const tmpRoot = createTempRoot();
    const first = {
      placeholder: '[Image #1]',
      tempPath: createTempImage(tmpRoot, 'image-1.png'),
      fileName: 'image-1.png',
    };
    const second = {
      placeholder: '[Image #2]',
      tempPath: createTempImage(tmpRoot, 'image-2.png'),
      fileName: 'image-2.png',
    };

    const result = resolvePromptImageAttachments('Please inspect [Image #2].', [first, second]);

    expect(result).toEqual([
      { placeholder: '[Image #2]', path: second.tempPath },
    ]);
  });

  it('should not match a prefix placeholder when only a later image is referenced', () => {
    const tmpRoot = createTempRoot();
    const first = {
      placeholder: '[Image #1]',
      tempPath: createTempImage(tmpRoot, 'image-1.png'),
      fileName: 'image-1.png',
    };
    const tenth = {
      placeholder: '[Image #10]',
      tempPath: createTempImage(tmpRoot, 'image-10.png'),
      fileName: 'image-10.png',
    };

    const result = resolvePromptImageAttachments('Please inspect [Image #10].', [first, tenth]);

    expect(result).toEqual([
      { placeholder: '[Image #10]', path: tenth.tempPath },
    ]);
  });

  it('should leave unknown image placeholder text unresolved', () => {
    const result = resolvePromptImageAttachments('Please inspect [Image #1].', []);

    expect(result).toEqual([]);
  });

  it('should reject referenced images whose tempPath is not a regular file', () => {
    const tmpRoot = createTempRoot();
    const directoryPath = path.join(tmpRoot, 'not-a-file.png');
    fs.mkdirSync(directoryPath);

    expect(() => resolvePromptImageAttachments('Please inspect [Image #1].', [{
      placeholder: '[Image #1]',
      tempPath: directoryPath,
      fileName: 'image-1.png',
    }])).toThrow(`Image attachment source must be a regular file: ${directoryPath}`);
  });
});

describe('buildInteractiveResultWithAttachments', () => {
  it('should not add attachments when no images were pasted', () => {
    const tmpRoot = createTempRoot();
    const store = createImageAttachmentStore({
      tmpRoot,
      sessionId: 'session-empty-result',
    });

    const result = buildInteractiveResultWithAttachments({ action: 'cancel', task: '' }, store);

    expect(result).toEqual({ action: 'cancel', task: '' });
  });

  it('should include pasted image attachments on the interactive result', async () => {
    const tmpRoot = createTempRoot();
    const store = createImageAttachmentStore({
      tmpRoot,
      sessionId: 'session-result',
    });
    const attachment = await store.saveImage(Buffer.from('result-image'), 'image/png');

    const result = buildInteractiveResultWithAttachments({ action: 'execute', task: 'Use [Image #1].' }, store);

    expect(result).toEqual({
      action: 'execute',
      task: 'Use [Image #1].',
      attachments: [attachment],
      cleanupAttachments: expect.any(Function),
    });
    expect(result.cleanupAttachments).toEqual(expect.any(Function));
    expect(Object.keys(result)).toEqual(['action', 'task', 'attachments', 'cleanupAttachments']);
  });

  it('should cleanup pasted image attachments from the interactive result owner', async () => {
    const tmpRoot = createTempRoot();
    const store = createImageAttachmentStore({
      tmpRoot,
      sessionId: 'session-result-cleanup',
    });
    const attachment = await store.saveImage(Buffer.from('result-cleanup-image'), 'image/png');
    const sessionDir = path.join(tmpRoot, 'session-result-cleanup');
    const result = buildInteractiveResultWithAttachments({ action: 'execute', task: 'Use [Image #1].' }, store);

    expect(fs.existsSync(attachment.tempPath)).toBe(true);

    cleanupInteractiveResultAttachments(result);
    cleanupInteractiveResultAttachments(result);

    expect(fs.existsSync(sessionDir)).toBe(false);
  });
});
