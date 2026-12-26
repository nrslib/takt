import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createElement } from 'react';
import { render } from 'ink-testing-library';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ManagerView } from '../../features/manager/ManagerView.js';
import { readClipboardImage } from '../../features/interactive/clipboardImage.js';
import { MAX_INLINE_IMAGE_BYTES } from '../../features/interactive/inlineImagePaste.js';
import { createInquiry } from '../../infra/goals/inquiry.js';
import { getLabel } from '../../shared/i18n/index.js';
import { deferred } from './daemon-turn.js';
import { ManagerClientDouble, ENTER, ESC, QUESTION_MENU, UP, promptFrame, waitFor } from './manager-tui-fixtures.js';

const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const imageId = '11111111-1111-4111-8111-111111111111';
const roots = new Set<string>();

class ImageClientDouble extends ManagerClientDouble {
  override prepareImage = vi.fn(async (_source: string) => ({
    id: imageId, placeholder: '[Image #1]', path: '/private/manager-images/image-1.png',
  }));
}

function mountImages() {
  const cwd = mkdtempSync(join(tmpdir(), 'takt-manager-image-input-'));
  roots.add(cwd);
  const client = new ImageClientDouble();
  client.getImageDirectory.mockResolvedValue(cwd);
  const onExit = vi.fn();
  const app = render(createElement(ManagerView, { cwd, lang: 'en', client,
    assignment: { kind: 'repository', repositoryDirectory: cwd, repositoryDirectories: [cwd] },
    initialDiagnostics: [], onExit }));
  return { app, client, onExit, cwd };
}

function listDirectoryEntries(root: string): string[] {
  const entries: string[] = [];
  const visit = (directory: string, parent: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const relativePath = parent === '' ? entry.name : join(parent, entry.name);
      entries.push(relativePath);
      if (entry.isDirectory()) visit(join(directory, entry.name), relativePath);
    }
  };
  visit(root, '');
  return entries.sort();
}

function osc(data: Buffer, declaredSize = data.length): string {
  return `1337;File=inline=1;size=${declaredSize}:${data.toString('base64')}\x07`;
}

async function typeMultilineDraft(context: ReturnType<typeof mountImages>): Promise<void> {
  context.app.stdin.write('\x1b[200~前\n後\x1b[201~');
  await waitFor(() => expect(promptFrame(context)).toContain('後'));
  context.app.stdin.write('\x01');
}

beforeEach(() => { vi.mocked(readClipboardImage).mockReset().mockResolvedValue({ mimeType: 'image/png', data: png }); });
afterEach(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  roots.clear();
});

it.each(['\x07', '\x1b\\'])('inserts one split OSC image ending in %j at the multiline draft caret and keeps trailing text', async (terminator) => {
  const context = mountImages();
  await typeMultilineDraft(context);
  const payload = osc(png).slice(0, -1);

  context.app.stdin.write('\x1b]');
  context.app.stdin.write(payload.slice(0, 30));
  context.app.stdin.write(payload.slice(30));
  if (terminator.startsWith('\x1b')) context.app.stdin.write('\x1b');
  context.app.stdin.write(terminator.slice(-1) + '末尾');
  await waitFor(() => expect(promptFrame(context)).toContain('[Image #1]末尾後'));
  context.app.stdin.write(ENTER);

  await waitFor(() => expect(context.client.commands()).toEqual([
    { kind: 'message', text: '前\n[Image #1]末尾後', imageAttachmentIds: [imageId] },
  ]));
  expect(context.client.prepareImage).toHaveBeenCalledOnce();
  expect(readClipboardImage).not.toHaveBeenCalled();
});

it('waits for clipboard image preparation before submitting the same draft exactly once', async () => {
  const context = mountImages();
  const preparation = deferred<{ id: string; placeholder: string; path: string }>();
  context.client.prepareImage.mockReturnValueOnce(preparation.promise);
  await typeMultilineDraft(context);

  try {
    context.app.stdin.write('\x16');
    await waitFor(() => expect(context.client.prepareImage).toHaveBeenCalledOnce());
    context.app.stdin.write(ENTER);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(context.client.submit).not.toHaveBeenCalled();
    preparation.resolve({ id: imageId, placeholder: '[Image #1]', path: '/private/manager-images/image-1.png' });

    await waitFor(() => expect(context.client.commands()).toEqual([
      { kind: 'message', text: '前\n[Image #1]後', imageAttachmentIds: [imageId] },
    ]));
    expect(readClipboardImage).toHaveBeenCalledOnce();
  } finally {
    preparation.resolve({ id: imageId, placeholder: '[Image #1]', path: '/private/manager-images/image-1.png' });
  }
});

it('routes deferred Ctrl+T then Enter to the epic screen before a rerender', async () => {
  const context = mountImages();
  const preparation = deferred<{ id: string; placeholder: string; path: string }>();
  context.client.prepareImage.mockReturnValueOnce(preparation.promise);
  try {
    context.app.stdin.write('Draft');
    await waitFor(() => expect(promptFrame(context)).toContain('Draft'));
    context.app.stdin.write('\x16');
    await waitFor(() => expect(context.client.prepareImage).toHaveBeenCalledOnce());
    context.app.stdin.write('\x14');
    context.app.stdin.write(ENTER);
    preparation.resolve({ id: imageId, placeholder: '[Image #1]', path: '/private/manager-images/image-1.png' });
    await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.epics.workspaceRequired', 'en')));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(context.client.submit).not.toHaveBeenCalled();
  } finally {
    preparation.resolve({ id: imageId, placeholder: '[Image #1]', path: '/private/manager-images/image-1.png' });
  }
});

it('keeps a prepared image draft on the same mounted screen across disconnect and reconnect', async () => {
  const context = mountImages();
  const resumedId = '22222222-2222-4222-8222-222222222222';
  context.client.prepareImage.mockResolvedValueOnce({ id: imageId, placeholder: '[Image #1]', path: '/private/manager-images/image-1.png' });
  context.client.prepareImage.mockResolvedValueOnce({ id: resumedId, placeholder: '[Image #2]', path: '/private/manager-images/image-2.png' });
  context.app.stdin.write('Inspect ');
  await waitFor(() => expect(promptFrame(context)).toContain('Inspect '));
  context.app.stdin.write('\x16');
  await waitFor(() => expect(promptFrame(context)).toContain('Inspect [Image #1]'));

  context.client.change({ connection: 'disconnected' });
  await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.conversation.disconnected', 'en')));
  expect(promptFrame(context)).toContain('Inspect [Image #1]');
  context.client.change({ connection: 'connected', readStatus: 'complete' });
  context.app.stdin.write(ENTER);

  await waitFor(() => expect(context.client.commands()).toEqual([
    { kind: 'message', text: 'Inspect [Image #2]', imageAttachmentIds: [resumedId] },
  ]));
  expect(context.client.prepareImage).toHaveBeenCalledTimes(2);
  expect(context.client.prepareImage.mock.calls[1]![0]).toBe(context.client.prepareImage.mock.calls[0]![0]);
});

it.each([false, true])('preserves message order while an image is re-prepared after reconnect (failure: %s)', async (failure) => {
  const context = mountImages();
  const preparation = deferred<{ id: string; placeholder: string; path: string }>();
  context.app.stdin.write('\x16');
  await waitFor(() => expect(promptFrame(context)).toContain('[Image #1]'));
  context.client.change({ connection: 'disconnected' });
  context.client.change({ connection: 'connected', readStatus: 'complete' });
  context.client.prepareImage.mockReturnValueOnce(preparation.promise);

  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.client.prepareImage).toHaveBeenCalledTimes(2));
  context.app.stdin.write('Second message');
  await waitFor(() => expect(promptFrame(context)).toContain('Second message'));
  context.app.stdin.write(ENTER);
  expect(context.client.submit).not.toHaveBeenCalled();

  if (failure) preparation.reject(new Error('Image unavailable'));
  else preparation.resolve({ id: imageId, placeholder: '[Image #1]', path: '/private/manager-images/image-1.png' });
  await waitFor(() => expect(context.client.commands()).toEqual(failure
    ? [{ kind: 'message', text: 'Second message' }]
    : [{ kind: 'message', text: '[Image #1]', imageAttachmentIds: [imageId] }, { kind: 'message', text: 'Second message' }]));
});

it('keeps consecutive prepared image numbers and associates only referenced images with each submitted message', async () => {
  const context = mountImages();
  const secondId = '22222222-2222-4222-8222-222222222222';
  context.client.prepareImage.mockResolvedValueOnce({ id: imageId, placeholder: '[Image #1]', path: '/private/manager-images/image-1.png' });
  context.client.prepareImage.mockResolvedValueOnce({ id: secondId, placeholder: '[Image #2]', path: '/private/manager-images/image-2.png' });

  for (const placeholder of ['[Image #1]', '[Image #2]']) {
    context.app.stdin.write('\x16');
    await waitFor(() => expect(promptFrame(context)).toContain(placeholder));
    context.app.stdin.write(ENTER);
    await waitFor(() => expect(context.client.submit).toHaveBeenCalledTimes(placeholder === '[Image #1]' ? 1 : 2));
  }

  expect(context.client.commands()).toEqual([
    { kind: 'message', text: '[Image #1]', imageAttachmentIds: [imageId] },
    { kind: 'message', text: '[Image #2]', imageAttachmentIds: [secondId] },
  ]);
  expect(context.client.prepareImage).toHaveBeenCalledTimes(2);
});

it.each([
  ']1337;File=inline=1;size=4:iVBORw==\\末尾',
  ']1337;File=inline=1:AAAA',
  '> ]1337;File=inline=1:AAAA',
  '`]1337;File=inline=1:AAAA`',
  '~~~\n]1337;File=inline=1:AAAA\n~~~',
  '~~~\n]1337;File=inline=1:AAAA',
  '```\n]1337;File=inline=1:AAAA\n```',
  '```\n]1337;File=inline=1:AAAA',
])('keeps OSC-like literal text unchanged without preparing images: %j', async (text) => {
  const context = mountImages();
  await typeMultilineDraft(context);
  context.app.stdin.write('\x1b[200~' + text + '\x1b[201~');
  await waitFor(() => expect(promptFrame(context)).toContain(']1337;File='));
  context.app.stdin.write(ENTER);

  await waitFor(() => expect(context.client.commands()).toEqual([{ kind: 'message', text: '前\n' + text + '後' }]));
  expect(context.client.prepareImage).not.toHaveBeenCalled();
  expect(readClipboardImage).not.toHaveBeenCalled();
});

it.each([
  ['unsupported format', osc(Buffer.from('not an image'))],
  ['oversized declaration', osc(png, MAX_INLINE_IMAGE_BYTES + 1)],
])('shows an error for %s without putting image payload or references into the draft', async (_reason, payload) => {
  const context = mountImages();
  context.app.stdin.write('本文');
  await waitFor(() => expect(promptFrame(context)).toContain('本文'));

  context.app.stdin.write('\x1b]');
  context.app.stdin.write(payload);
  await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('tui.errors.imagePasteFailed', 'en')));
  expect(promptFrame(context)).toContain('本文');
  context.app.stdin.write(ENTER);

  await waitFor(() => expect(context.client.commands()).toEqual([{ kind: 'message', text: '本文' }]));
  expect(context.client.prepareImage).not.toHaveBeenCalled();
});

it('preserves the existing draft after a clipboard read failure without submitting a broken image reference', async () => {
  const context = mountImages();
  vi.mocked(readClipboardImage).mockRejectedValueOnce(new Error('Clipboard read failed'));
  context.app.stdin.write('本文');
  await waitFor(() => expect(promptFrame(context)).toContain('本文'));

  context.app.stdin.write('\x16');
  await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('tui.errors.imagePasteFailed', 'en')));
  expect(promptFrame(context)).toContain('本文');
  context.app.stdin.write(ENTER);

  await waitFor(() => expect(context.client.commands()).toEqual([{ kind: 'message', text: '本文' }]));
  expect(context.client.prepareImage).not.toHaveBeenCalled();
});

it.each(['clipboard', 'split OSC'] as const)('rejects symlinked temporary image ancestors before writing via %s and keeps the draft', async (gesture) => {
  for (const component of ['.takt', 'tmp', 'images']) {
    const context = mountImages();
    const target = component === '.takt' ? context.cwd : join(context.cwd, 'redirected');
    if (component !== '.takt') mkdirSync(target);
    const parent = component === '.takt' ? context.cwd : join(context.cwd, '.takt', ...(component === 'images' ? ['tmp'] : []));
    mkdirSync(parent, { recursive: true });
    symlinkSync(component === '.takt' ? '.' : target, join(parent, component), 'dir');
    const before = listDirectoryEntries(target);
    context.app.stdin.write('確認');
    await waitFor(() => expect(promptFrame(context)).toContain('確認'));

    if (gesture === 'clipboard') context.app.stdin.write('\x16');
    else {
      const payload = osc(png);
      context.app.stdin.write('\x1b]'); context.app.stdin.write(payload.slice(0, 20)); context.app.stdin.write(payload.slice(20) + '末尾');
    }
    await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('tui.errors.imagePasteFailed', 'en')));
    expect(promptFrame(context)).toContain(gesture === 'clipboard' ? '確認' : '確認末尾');
    expect(listDirectoryEntries(target)).toEqual(before);
    expect(context.client.prepareImage).not.toHaveBeenCalled();
    context.app.stdin.write(ENTER);
    await waitFor(() => expect(context.client.commands()).toEqual([{ kind: 'message', text: gesture === 'clipboard' ? '確認' : '確認末尾' }]));
    context.app.unmount();
  }
});

it('stores clipboard bytes with private directory and file permissions before preparing the image', async () => {
  const context = mountImages();
  context.app.stdin.write('\x16');
  await waitFor(() => expect(context.client.prepareImage).toHaveBeenCalledOnce());
  const source = context.client.prepareImage.mock.calls[0]![0];
  expect(statSync(source).mode & 0o777).toBe(0o600);
  for (const path of [join(context.cwd, '.takt'), join(context.cwd, '.takt', 'tmp'), join(context.cwd, '.takt', 'tmp', 'images')]) {
    expect(statSync(path).mode & 0o777).toBe(0o700);
  }
});

it('clears the draft on Ctrl+C while preparing an image, discards the late placeholder, and sends no attachment', async () => {
  const context = mountImages();
  const preparation = deferred<{ id: string; placeholder: string; path: string }>();
  context.client.prepareImage.mockReturnValueOnce(preparation.promise);
  context.app.stdin.write('Unsent draft');
  await waitFor(() => expect(promptFrame(context)).toContain('Unsent draft'));
  try {
    context.app.stdin.write('\x16');
    await waitFor(() => expect(context.client.prepareImage).toHaveBeenCalledOnce());

    context.app.stdin.write('\x03');
    await waitFor(() => {
      expect(promptFrame(context)).toContain('Discuss your goal');
      expect(promptFrame(context)).not.toContain('Unsent draft');
    });
    expect(context.onExit).not.toHaveBeenCalled();
    expect(context.client.submit).not.toHaveBeenCalled();

    preparation.resolve({ id: imageId, placeholder: '[Image #1]', path: '/private/manager-images/image-1.png' });
    await waitFor(() => {
      expect(promptFrame(context)).toContain('Discuss your goal');
      expect(promptFrame(context)).not.toContain('[Image #1]');
    });
    expect(context.onExit).not.toHaveBeenCalled();

    context.app.stdin.write('Next message');
    await waitFor(() => expect(promptFrame(context)).toContain('Next message'));
    context.app.stdin.write(ENTER);
    await waitFor(() => expect(context.client.commands()).toEqual([{ kind: 'message', text: 'Next message' }]));
    expect(context.client.prepareImage).toHaveBeenCalledOnce();
    expect(context.onExit).not.toHaveBeenCalled();

    context.app.unmount();
    expect(context.client.close).toHaveBeenCalledOnce();
  } finally {
    preparation.resolve({ id: imageId, placeholder: '[Image #1]', path: '/private/manager-images/image-1.png' });
  }
});

it('clears a pasted image placeholder on Ctrl+C and sends the next message without an attachment', async () => {
  const context = mountImages();
  context.app.stdin.write('\x16');
  await waitFor(() => expect(promptFrame(context)).toContain('[Image #1]'));
  expect(context.onExit).not.toHaveBeenCalled();

  context.app.stdin.write('\x03');
  await waitFor(() => {
    expect(promptFrame(context)).toContain('Discuss your goal');
    expect(promptFrame(context)).not.toContain('[Image #1]');
  });
  expect(context.onExit).not.toHaveBeenCalled();
  expect(context.client.submit).not.toHaveBeenCalled();

  context.app.stdin.write('Next message');
  await waitFor(() => expect(promptFrame(context)).toContain('Next message'));
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.client.commands()).toEqual([{ kind: 'message', text: 'Next message' }]));
});

it('discards deferred keys and pastes queued before Ctrl+C clears the draft and replays only later input', async () => {
  const context = mountImages();
  const preparation = deferred<{ id: string; placeholder: string; path: string }>();
  context.client.prepareImage.mockReturnValueOnce(preparation.promise);
  context.app.stdin.write('before');
  await waitFor(() => expect(promptFrame(context)).toContain('before'));
  const tick = (): Promise<void> => new Promise<void>((resolve) => { setTimeout(resolve, 20); });
  try {
    context.app.stdin.write('\x16');
    await waitFor(() => expect(context.client.prepareImage).toHaveBeenCalledOnce());

    context.app.stdin.write('key');
    await tick();
    context.app.stdin.write('\x1b[200~pasted\x1b[201~');
    await tick();
    context.app.stdin.write(ENTER);
    await tick();

    context.app.stdin.write('\x03');
    await waitFor(() => {
      expect(promptFrame(context)).toContain('Discuss your goal');
      expect(promptFrame(context)).not.toContain('before');
    });
    expect(context.onExit).not.toHaveBeenCalled();

    context.app.stdin.write('post');
    await tick();
    preparation.resolve({ id: imageId, placeholder: '[Image #1]', path: '/private/manager-images/image-1.png' });
    await waitFor(() => {
      expect(promptFrame(context)).toContain('post');
      expect(promptFrame(context)).not.toContain('key');
      expect(promptFrame(context)).not.toContain('pasted');
      expect(promptFrame(context)).not.toContain('[Image #1]');
    });
    expect(context.client.commands()).toEqual([]);
    expect(context.onExit).not.toHaveBeenCalled();

    context.app.stdin.write(ENTER);
    await waitFor(() => expect(context.client.commands()).toEqual([{ kind: 'message', text: 'post' }]));
  } finally {
    preparation.resolve({ id: imageId, placeholder: '[Image #1]', path: '/private/manager-images/image-1.png' });
  }
});

it.each(['\x07', '\\'])('discards an interrupted image continuation after Ctrl+C and sends only later input (terminator %j)', async (terminator) => {
  const context = mountImages();
  const tick = (): Promise<void> => new Promise<void>((resolve) => { setTimeout(resolve, 20); });
  context.app.stdin.write('draft');
  await waitFor(() => expect(promptFrame(context)).toContain('draft'));

  context.app.stdin.write('\x1b]');
  context.app.stdin.write('1337;File=inline=1;name=shot.png;size=4:');
  await tick();
  context.app.stdin.write('\x03');
  await waitFor(() => {
    expect(promptFrame(context)).toContain('Discuss your goal');
    expect(promptFrame(context)).not.toContain('draft');
  });
  expect(context.onExit).not.toHaveBeenCalled();

  context.app.stdin.write('iVBOR');
  await tick();
  context.app.stdin.write('w0KGgo=' + terminator);
  await tick();

  expect(promptFrame(context)).not.toContain('iVBOR');
  expect(promptFrame(context)).not.toContain('w0KGgo');
  expect(promptFrame(context)).not.toContain('[Image #1]');
  expect(context.client.prepareImage).not.toHaveBeenCalled();
  expect(readClipboardImage).not.toHaveBeenCalled();
  context.app.stdin.write(ENTER);
  await tick();
  expect(context.client.commands()).toEqual([]);

  context.app.stdin.write('Next message');
  await waitFor(() => expect(promptFrame(context)).toContain('Next message'));
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.client.commands()).toEqual([{ kind: 'message', text: 'Next message' }]));
});

it('discards a split image header continuation after Ctrl+C and sends only later input', async () => {
  const context = mountImages();
  const tick = (): Promise<void> => new Promise<void>((resolve) => { setTimeout(resolve, 20); });
  context.app.stdin.write('draft');
  await waitFor(() => expect(promptFrame(context)).toContain('draft'));

  context.app.stdin.write('\x1b]');
  context.app.stdin.write('1337;File=inline=1;');
  await tick();
  context.app.stdin.write('\x03');
  await waitFor(() => {
    expect(promptFrame(context)).toContain('Discuss your goal');
    expect(promptFrame(context)).not.toContain('draft');
  });
  expect(context.onExit).not.toHaveBeenCalled();

  for (const fragment of ['name=shot (1', ').png:iVBO', 'Rw0KGgo\x07']) {
    context.app.stdin.write(fragment);
    await tick();
  }

  const frame = promptFrame(context);
  expect(frame).not.toContain('name=shot');
  expect(frame).not.toContain('shot (1');
  expect(frame).not.toContain(').png');
  expect(frame).not.toContain('iVBO');
  expect(frame).not.toContain('Rw0KGgo');
  expect(frame).not.toContain('[Image #1]');
  expect(context.client.prepareImage).not.toHaveBeenCalled();
  expect(readClipboardImage).not.toHaveBeenCalled();
  context.app.stdin.write(ENTER);
  await tick();
  expect(context.client.commands()).toEqual([]);

  context.app.stdin.write('Next message');
  await waitFor(() => expect(promptFrame(context)).toContain('Next message'));
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.client.commands()).toEqual([{ kind: 'message', text: 'Next message' }]));
});

it.each([
  { name: 'text naming a number that had no image yet', sent: 'See [Image #2]', later: '[Image #2]',
    queued: { kind: 'message', text: 'See [Image #2]' } },
  { name: 'text naming an image whose number a later image reuses', sent: 'See [Image #1]', later: '[Image #1]',
    queued: { kind: 'message', text: 'See [Image #3]', imageAttachmentIds: ['33333333-3333-4333-8333-333333333333'] } },
])('keeps the images chosen at Enter for queued $name', async ({ sent, later, queued }) => {
  const context = mountImages();
  const resumed = { id: '33333333-3333-4333-8333-333333333333', placeholder: '[Image #3]', path: '/private/manager-images/image-3.png' };
  const resuming = deferred<typeof resumed>();
  context.app.stdin.write('\x16');
  await waitFor(() => expect(promptFrame(context)).toContain('[Image #1]'));
  context.client.change({ connection: 'disconnected' });
  context.client.change({ connection: 'connected', readStatus: 'complete' });
  context.client.prepareImage.mockReturnValueOnce(resuming.promise);
  try {
    context.app.stdin.write(ENTER);
    await waitFor(() => expect(context.client.prepareImage).toHaveBeenCalledTimes(2));
    context.app.stdin.write(sent);
    await waitFor(() => expect(promptFrame(context)).toContain(sent));
    context.app.stdin.write(ENTER);
    await waitFor(() => expect(promptFrame(context)).toContain('Discuss your goal'));

    context.client.prepareImage.mockResolvedValueOnce({ id: '99999999-9999-4999-8999-999999999999', placeholder: later, path: '/private/manager-images/later.png' });
    context.app.stdin.write('\x16');
    await waitFor(() => expect(promptFrame(context)).toContain(later));
    context.app.stdin.write('\x03');
    await waitFor(() => expect(promptFrame(context)).toContain('Discuss your goal'));
    expect(context.client.submit).not.toHaveBeenCalled();

    resuming.resolve(resumed);
    await waitFor(() => expect(context.client.commands()).toEqual([
      { kind: 'message', text: '[Image #3]', imageAttachmentIds: [resumed.id] }, queued,
    ]));
  } finally { resuming.resolve(resumed); }
});

it('lets a later message name the image a waiting message holds after a draft naming it was cleared', async () => {
  const context = mountImages();
  const resumed = { id: '33333333-3333-4333-8333-333333333333', placeholder: '[Image #1]', path: '/private/manager-images/image-1.png' };
  const resuming = deferred<typeof resumed>();
  context.app.stdin.write('\x16');
  await waitFor(() => expect(promptFrame(context)).toContain('[Image #1]'));
  context.client.change({ connection: 'disconnected' });
  context.client.change({ connection: 'connected', readStatus: 'complete' });
  context.client.prepareImage.mockReturnValueOnce(resuming.promise);
  try {
    context.app.stdin.write(ENTER);
    await waitFor(() => expect(context.client.prepareImage).toHaveBeenCalledTimes(2));
    context.app.stdin.write('draft [Image #1]');
    await waitFor(() => expect(promptFrame(context)).toContain('draft [Image #1]'));
    context.app.stdin.write('\x03');
    await waitFor(() => expect(promptFrame(context)).toContain('Discuss your goal'));
    context.app.stdin.write('again [Image #1]');
    await waitFor(() => expect(promptFrame(context)).toContain('again [Image #1]'));
    context.app.stdin.write(ENTER);
    await waitFor(() => expect(promptFrame(context)).toContain('Discuss your goal'));
    expect(context.client.submit).not.toHaveBeenCalled();

    resuming.resolve(resumed);
    await waitFor(() => expect(context.client.commands()).toEqual([
      { kind: 'message', text: '[Image #1]', imageAttachmentIds: [resumed.id] },
      { kind: 'message', text: 'again [Image #1]', imageAttachmentIds: [resumed.id] },
    ]));
  } finally { resuming.resolve(resumed); }
});

it('exits on Ctrl+C with an empty input while preparing an image and cleans up without submitting', async () => {
  const context = mountImages();
  const preparation = deferred<{ id: string; placeholder: string; path: string }>();
  context.client.prepareImage.mockReturnValueOnce(preparation.promise);
  try {
    context.app.stdin.write('\x16');
    await waitFor(() => expect(context.client.prepareImage).toHaveBeenCalledOnce());
    context.app.stdin.write('\x03');
    preparation.resolve({ id: imageId, placeholder: '[Image #1]', path: '/private/manager-images/image-1.png' });
    await waitFor(() => expect(context.onExit).toHaveBeenCalledOnce());
    context.app.unmount();

    expect(context.client.close).toHaveBeenCalledOnce();
    expect(context.client.submit).not.toHaveBeenCalled();
  } finally {
    preparation.resolve({ id: imageId, placeholder: '[Image #1]', path: '/private/manager-images/image-1.png' });
  }
});

it('clears a manager draft while preparing an image and sends the next message without waiting for it', async () => {
  const context = mountImages();
  const preparation = deferred<{ id: string; placeholder: string; path: string }>();
  context.client.prepareImage.mockReturnValueOnce(preparation.promise);
  context.app.stdin.write('Unsent draft');
  await waitFor(() => expect(promptFrame(context)).toContain('Unsent draft'));
  try {
    context.app.stdin.write('\x16');
    await waitFor(() => expect(context.client.prepareImage).toHaveBeenCalledOnce());
    context.app.stdin.write('\x03');
    await waitFor(() => {
      expect(promptFrame(context)).toContain('Discuss your goal');
      expect(promptFrame(context)).not.toContain('Unsent draft');
    });

    context.app.stdin.write('post');
    await waitFor(() => expect(promptFrame(context)).toContain('post'));
    context.app.stdin.write(ENTER);
    await waitFor(() => expect(context.client.commands()).toEqual([{ kind: 'message', text: 'post' }]));

    preparation.resolve({ id: imageId, placeholder: '[Image #1]', path: '/private/manager-images/image-1.png' });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(promptFrame(context)).not.toContain('[Image #1]');

    context.app.stdin.write('use [Image #1]');
    await waitFor(() => expect(promptFrame(context)).toContain('use [Image #1]'));
    context.app.stdin.write(ENTER);
    await waitFor(() => expect(context.client.commands()).toEqual([
      { kind: 'message', text: 'post' },
      { kind: 'message', text: 'use [Image #1]' },
    ]));
  } finally {
    preparation.resolve({ id: imageId, placeholder: '[Image #1]', path: '/private/manager-images/image-1.png' });
  }
});

it('sends a cleared manager image number without attaching the image', async () => {
  const context = mountImages();
  context.app.stdin.write('\x16');
  await waitFor(() => expect(promptFrame(context)).toContain('[Image #1]'));
  context.app.stdin.write('\x03');
  await waitFor(() => {
    expect(promptFrame(context)).toContain('Discuss your goal');
    expect(promptFrame(context)).not.toContain('[Image #1]');
  });

  context.app.stdin.write('use [Image #1]');
  await waitFor(() => expect(promptFrame(context)).toContain('use [Image #1]'));
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.client.commands()).toEqual([
    { kind: 'message', text: 'use [Image #1]' },
  ]));
});

it('keeps a sent manager image attachable after a draft naming its number is cleared', async () => {
  const context = mountImages();
  context.app.stdin.write('\x16');
  await waitFor(() => expect(promptFrame(context)).toContain('[Image #1]'));
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.client.commands()).toEqual([
    { kind: 'message', text: '[Image #1]', imageAttachmentIds: [imageId] },
  ]));

  context.app.stdin.write('[Image #1]');
  await waitFor(() => expect(promptFrame(context)).toContain('[Image #1]'));
  context.app.stdin.write('\x03');
  await waitFor(() => expect(promptFrame(context)).toContain('Discuss your goal'));

  context.app.stdin.write('again [Image #1]');
  await waitFor(() => expect(promptFrame(context)).toContain('again [Image #1]'));
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.client.commands()).toEqual([
    { kind: 'message', text: '[Image #1]', imageAttachmentIds: [imageId] },
    { kind: 'message', text: 'again [Image #1]', imageAttachmentIds: [imageId] },
  ]));
});

it.each([
  { label: 'the daemon rejected its message', reject: true },
  { label: 'its skill could not be read after a reconnect', reject: false },
])('decides whether a cleared manager image stays usable by what was accepted when $label', async ({ reject }) => {
  const context = mountImages();
  const send = async (text: string): Promise<void> => {
    if (text !== '') context.app.stdin.write(text);
    await waitFor(() => expect(promptFrame(context)).toContain('[Image #1]'));
    context.app.stdin.write(ENTER);
    await waitFor(() => expect(promptFrame(context)).toContain('Discuss your goal'));
  };
  if (reject) context.client.submit.mockResolvedValueOnce({ kind: 'error', code: 'queue_full', message: getLabel('manager.conversation.queue_full', 'en') });
  context.app.stdin.write('\x16');
  await send('');
  await waitFor(() => expect(context.client.submit).toHaveBeenCalledTimes(1));
  context.app.stdin.write('draft [Image #1]');
  await waitFor(() => expect(promptFrame(context)).toContain('draft [Image #1]'));
  context.app.stdin.write('\x03');
  await waitFor(() => expect(promptFrame(context)).toContain('Discuss your goal'));
  if (!reject) {
    context.client.change({ connection: 'disconnected' });
    context.client.change({ connection: 'connected', readStatus: 'complete' });
    context.client.prepareImage.mockResolvedValue({
      id: '22222222-2222-4222-8222-222222222222', placeholder: '[Image #1]', path: '/private/manager-images/image-1.png',
    });
    await send('/skill:claude:no-such-skill-for-image [Image #1]');
    await waitFor(() => expect(context.client.prepareImage).toHaveBeenCalledTimes(2));
  }

  await send('use [Image #1]');
  await waitFor(() => expect(context.client.submit).toHaveBeenCalledTimes(2));
  expect(context.client.commands()[1]).toEqual({ kind: 'message', text: 'use [Image #1]',
    ...(reject ? {} : { imageAttachmentIds: ['22222222-2222-4222-8222-222222222222'] }) });
});

it('does not attach an image cleared from a discussion when the conversation draft wrote its number first', async () => {
  const context = mountImages();
  const assignment = context.client.getSnapshot().items[0]!;
  const question = createInquiry({ body: 'Which output format?' });
  const target = { goalId: null, owner: { kind: 'repository' as const, repositoryDirectory: context.cwd } };
  context.client.change({ items: [assignment, { kind: 'inquiry', inquiry: { target, question } }] });
  await waitFor(() => expect(context.app.lastFrame()).toContain('Pending 1'));
  context.app.stdin.write('[Image #1]');
  await waitFor(() => expect(promptFrame(context)).toContain('[Image #1]'));

  context.app.stdin.write(QUESTION_MENU);
  await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.selectionTitles.answer', 'en')));
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(promptFrame(context)).toContain(getLabel('manager.answerPrompt', 'en')));
  context.app.stdin.write('\t');
  await waitFor(() => expect(context.app.lastFrame()).toContain('› Discuss this question'));
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.app.lastFrame()).toContain('Discussing question'));
  context.app.stdin.write('\x16');
  await waitFor(() => expect(promptFrame(context)).toContain('[Image #1]'));
  context.app.stdin.write('\x03');
  await waitFor(() => expect(promptFrame(context)).not.toContain('[Image #1]'));

  context.app.stdin.write(ESC);
  await waitFor(() => expect(promptFrame(context)).toContain(getLabel('manager.answerPrompt', 'en')));
  context.app.stdin.write(ESC);
  await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.selectionTitles.answer', 'en')));
  context.app.stdin.write(ESC);
  await waitFor(() => expect(promptFrame(context)).toContain('[Image #1]'));
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.client.commands()).toEqual([{ kind: 'message', text: '[Image #1]' }]));
});

it.each(['\x07', '\x1b\\'])('keeps discarding a cleared manager image payload after Ctrl+O until its %j terminator and sends only the next input', async (terminator) => {
  const context = mountImages();
  const encoded = osc(png).slice(0, -1);
  context.app.stdin.write('draft');
  await waitFor(() => expect(promptFrame(context)).toContain('draft'));
  context.app.stdin.write('\x1b]');
  context.app.stdin.write(encoded.slice(0, 30));
  await new Promise<void>((resolve) => setImmediate(resolve));
  context.app.stdin.write('\x03');
  await waitFor(() => {
    expect(promptFrame(context)).toContain('Discuss your goal');
    expect(promptFrame(context)).not.toContain('draft');
  });

  context.app.stdin.write('\x0f');
  await new Promise<void>((resolve) => setImmediate(resolve));
  context.app.stdin.write(encoded.slice(30) + terminator);
  await new Promise<void>((resolve) => setImmediate(resolve));

  expect(promptFrame(context)).toContain('Discuss your goal');
  expect(promptFrame(context)).not.toContain('Rw0KGgo');
  expect(context.client.prepareImage).not.toHaveBeenCalled();
  expect(context.client.submit).not.toHaveBeenCalled();

  context.app.stdin.write('next');
  await waitFor(() => expect(promptFrame(context)).toContain('next'));
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.client.commands()).toEqual([{ kind: 'message', text: 'next' }]));
});

it('keeps a manager conversation draft image when a cleared discussion draft names the same number', async () => {
  const context = mountImages();
  const assignment = context.client.getSnapshot().items[0]!;
  const question = createInquiry({ body: 'Which output format?' });
  const target = { goalId: null, owner: { kind: 'repository' as const, repositoryDirectory: context.cwd } };
  context.client.change({ items: [assignment, { kind: 'inquiry', inquiry: { target, question } }] });
  await waitFor(() => expect(context.app.lastFrame()).toContain('Pending 1'));

  context.app.stdin.write('\x16');
  await waitFor(() => expect(promptFrame(context)).toContain('[Image #1]'));

  context.app.stdin.write(QUESTION_MENU);
  await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.selectionTitles.answer', 'en')));
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(promptFrame(context)).toContain(getLabel('manager.answerPrompt', 'en')));

  context.app.stdin.write('\t');
  await waitFor(() => expect(context.app.lastFrame()).toContain('› Discuss this question'));
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.app.lastFrame()).toContain('Discussing question'));

  context.app.stdin.write('use [Image #1]');
  await waitFor(() => expect(promptFrame(context)).toContain('use [Image #1]'));
  context.app.stdin.write('\x03');
  await waitFor(() => expect(promptFrame(context)).not.toContain('[Image #1]'));

  context.app.stdin.write(ESC);
  await waitFor(() => expect(promptFrame(context)).toContain(getLabel('manager.answerPrompt', 'en')));
  context.app.stdin.write(ESC);
  await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.selectionTitles.answer', 'en')));
  context.app.stdin.write(ESC);
  await waitFor(() => expect(promptFrame(context)).toContain('[Image #1]'));

  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.client.commands()).toEqual([
    { kind: 'message', text: '[Image #1]', imageAttachmentIds: [imageId] },
  ]));
});

it('runs the Ctrl+G goal operation and reads later input after a lone BEL during a cleared image wait', async () => {
  const context = mountImages();
  context.app.stdin.write('draft');
  await waitFor(() => expect(promptFrame(context)).toContain('draft'));
  context.app.stdin.write('\x1b]');
  context.app.stdin.write('1337;File=inline=1;size=8:');
  await waitFor(() => expect(promptFrame(context)).toContain('draft'));
  context.app.stdin.write('\x03');
  await waitFor(() => expect(promptFrame(context)).toContain('Discuss your goal'));

  context.app.stdin.write('\x07');
  await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.selectionEmpty.goal', 'en')));

  context.app.stdin.write('next');
  await waitFor(() => expect(promptFrame(context)).toContain('next'));
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.client.commands()).toEqual([{ kind: 'message', text: 'next' }]));
});

it('withdraws a cleared manager draft image stashed behind history browsing', async () => {
  const context = mountImages();
  context.app.stdin.write('Earlier message');
  await waitFor(() => expect(promptFrame(context)).toContain('Earlier message'));
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.client.commands()).toEqual([
    { kind: 'message', text: 'Earlier message' },
  ]));

  context.app.stdin.write('\x16');
  await waitFor(() => expect(promptFrame(context)).toContain('[Image #1]'));

  context.app.stdin.write(UP);
  await waitFor(() => expect(promptFrame(context)).toContain('Earlier message'));
  context.app.stdin.write('\x03');
  await waitFor(() => {
    expect(promptFrame(context)).toContain('Discuss your goal');
    expect(promptFrame(context)).not.toContain('[Image #1]');
  });

  context.app.stdin.write('use [Image #1]');
  await waitFor(() => expect(promptFrame(context)).toContain('use [Image #1]'));
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.client.commands()).toEqual([
    { kind: 'message', text: 'Earlier message' },
    { kind: 'message', text: 'use [Image #1]' },
  ]));
});

it('withdraws a manager discussion draft image recalled from history when Ctrl+C clears it', async () => {
  const context = mountImages();
  const assignment = context.client.getSnapshot().items[0]!;
  const question = createInquiry({ body: 'Which output format?' });
  const target = { goalId: null, owner: { kind: 'repository' as const, repositoryDirectory: context.cwd } };
  context.client.change({ items: [assignment, { kind: 'inquiry', inquiry: { target, question } }] });
  await waitFor(() => expect(context.app.lastFrame()).toContain('Pending 1'));

  context.app.stdin.write(QUESTION_MENU);
  await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.selectionTitles.answer', 'en')));
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(promptFrame(context)).toContain(getLabel('manager.answerPrompt', 'en')));
  context.app.stdin.write('\t');
  await waitFor(() => expect(context.app.lastFrame()).toContain('› Discuss this question'));
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.app.lastFrame()).toContain('Discussing question'));

  context.app.stdin.write('\x16');
  await waitFor(() => expect(promptFrame(context)).toContain('[Image #1]'));
  context.client.change({ items: [assignment] });
  await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.discussionDraftSaved', 'en')));

  context.app.stdin.write(UP);
  await waitFor(() => expect(promptFrame(context)).toContain('[Image #1]'));
  context.app.stdin.write('\x03');
  await waitFor(() => expect(promptFrame(context)).not.toContain('[Image #1]'));
  context.app.stdin.write(UP);
  await waitFor(() => expect(promptFrame(context)).toContain('[Image #1]'));
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.client.commands()).toEqual([
    { kind: 'message', text: '[Image #1]' },
  ]));
});

it('withdraws a manager image whose line failed before it was sent when Ctrl+C clears the recalled line', async () => {
  const context = mountImages();
  context.app.stdin.write('/skill:claude:no-such-skill-for-image ');
  context.app.stdin.write('\x16');
  await waitFor(() => expect(promptFrame(context)).toContain('[Image #1]'));
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.app.lastFrame()).toContain('no-such-skill-for-image'));
  await waitFor(() => expect(promptFrame(context)).not.toContain('[Image #1]'));
  context.app.stdin.write(UP);
  await waitFor(() => expect(promptFrame(context)).toContain('[Image #1]'));
  context.app.stdin.write('\x03');
  await waitFor(() => expect(promptFrame(context)).not.toContain('[Image #1]'));

  context.app.stdin.write('use [Image #1]');
  await waitFor(() => expect(promptFrame(context)).toContain('use [Image #1]'));
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.client.commands()).toEqual([{ kind: 'message', text: 'use [Image #1]' }]));
});

it.each([
  { label: 'a single character', input: 'a', typed: 'a' },
  { label: 'Ctrl+G', input: '\x07', typed: '' },
  { label: 'a closing bracket and a letter', input: ']x', typed: ']x' },
  { label: 'a bracketed paste', input: '\x1b[200~pasted\x1b[201~', typed: 'pasted' },
  { label: 'Enter', input: ENTER, typed: '' },
])('keeps discarding a cleared manager image payload after $label', async ({ input, typed }) => {
  const context = mountImages();
  const encoded = osc(png).slice(0, -1);
  context.app.stdin.write('draft');
  await waitFor(() => expect(promptFrame(context)).toContain('draft'));
  context.app.stdin.write('\x1b]');
  context.app.stdin.write(encoded.slice(0, 30));
  await new Promise<void>((resolve) => setImmediate(resolve));
  context.app.stdin.write('\x03');
  await waitFor(() => {
    expect(promptFrame(context)).toContain('Discuss your goal');
    expect(promptFrame(context)).not.toContain('draft');
  });

  for (const character of input.startsWith('\x1b') ? [input] : input) context.app.stdin.write(character);
  await new Promise<void>((resolve) => setImmediate(resolve));
  context.app.stdin.write(encoded.slice(30) + '\x07');
  await new Promise<void>((resolve) => setImmediate(resolve));

  expect(promptFrame(context)).not.toContain('Rw0KGgo');
  expect(context.client.prepareImage).not.toHaveBeenCalled();

  context.app.stdin.write('next');
  await waitFor(() => expect(promptFrame(context)).toContain(`${typed}next`));
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.client.commands()).toEqual([
    { kind: 'message', text: `${typed}next` },
  ]));
});

it('keeps discarding a cleared manager image payload after typed text with an ST terminator', async () => {
  const context = mountImages();
  const encoded = osc(Buffer.concat([png, Buffer.alloc(240, 0x41)])).slice(0, -1);
  context.app.stdin.write('draft');
  await waitFor(() => expect(promptFrame(context)).toContain('draft'));
  context.app.stdin.write('\x1b]');
  context.app.stdin.write(encoded.slice(0, 30));
  await new Promise<void>((resolve) => setImmediate(resolve));
  context.app.stdin.write('\x03');
  await waitFor(() => {
    expect(promptFrame(context)).toContain('Discuss your goal');
    expect(promptFrame(context)).not.toContain('draft');
  });

  context.app.stdin.write('a');
  await new Promise<void>((resolve) => setImmediate(resolve));
  context.app.stdin.write(encoded.slice(30) + '\x1b\\');
  await new Promise<void>((resolve) => setImmediate(resolve));

  expect(promptFrame(context)).toContain('a');
  expect(promptFrame(context)).not.toContain('QUFB');
  expect(context.client.prepareImage).not.toHaveBeenCalled();

  context.app.stdin.write('next');
  await waitFor(() => expect(promptFrame(context)).toContain('anext'));
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.client.commands()).toEqual([
    { kind: 'message', text: 'anext' },
  ]));
});

async function addManagerQuestion(
  context: ReturnType<typeof mountImages>,
  question: ReturnType<typeof createInquiry>,
): Promise<void> {
  const assignment = context.client.getSnapshot().items[0]!;
  const target = { goalId: null, owner: { kind: 'repository' as const, repositoryDirectory: context.cwd } };
  context.client.change({ items: [assignment, { kind: 'inquiry', inquiry: { target, question } }] });
  await waitFor(() => expect(context.app.lastFrame()).toContain('Pending 1'));
}

async function openManagerAnswer(context: ReturnType<typeof mountImages>): Promise<void> {
  context.app.stdin.write(QUESTION_MENU);
  await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.selectionTitles.answer', 'en')));
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(promptFrame(context)).toContain(getLabel('manager.answerPrompt', 'en')));
}

it('discards the rest of a manager image started while another image preparation is pending', async () => {
  const context = mountImages();
  const preparation = deferred<{ id: string; placeholder: string; path: string }>();
  context.client.prepareImage.mockReturnValueOnce(preparation.promise);
  context.app.stdin.write('draft');
  await waitFor(() => expect(promptFrame(context)).toContain('draft'));
  context.app.stdin.write('\x16');
  await waitFor(() => expect(context.client.prepareImage).toHaveBeenCalledOnce());

  context.app.stdin.write('\x1b]');
  context.app.stdin.write('1337;File=inline=1;size=8:iVB');
  await new Promise<void>((resolve) => setImmediate(resolve));
  context.app.stdin.write('\x03');
  await waitFor(() => {
    expect(promptFrame(context)).toContain('Discuss your goal');
    expect(promptFrame(context)).not.toContain('draft');
  });

  context.app.stdin.write('ORw0KGgo=\x07');
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(promptFrame(context)).not.toContain('ORw0KGgo');
  expect(promptFrame(context)).not.toContain('Rw0KGgo');

  preparation.resolve({ id: imageId, placeholder: '[Image #1]', path: '/private/manager-images/image-1.png' });
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(promptFrame(context)).not.toContain('[Image #1]');

  context.app.stdin.write('next');
  await waitFor(() => expect(promptFrame(context)).toContain('next'));
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.client.commands()).toEqual([{ kind: 'message', text: 'next' }]));
  expect(context.client.prepareImage).toHaveBeenCalledOnce();
});

it('discards a cleared manager image rest after returning from discussion to the selected answer', async () => {
  const context = mountImages();
  await addManagerQuestion(context, createInquiry({ body: 'Which output format?', options: ['CSV', 'JSON'] }));
  await openManagerAnswer(context);
  context.app.stdin.write('\t');
  await waitFor(() => expect(context.app.lastFrame()).toContain('› Discuss this question'));
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.app.lastFrame()).toContain('Discussing question'));
  context.app.stdin.write('draft');
  await waitFor(() => expect(promptFrame(context)).toContain('draft'));
  context.app.stdin.write('\x1b]');
  context.app.stdin.write('1337;File=inline=1;size=8:iVB');
  await new Promise<void>((resolve) => setImmediate(resolve));
  context.app.stdin.write('\x03');
  await waitFor(() => expect(promptFrame(context)).toContain(getLabel('manager.discussionPlaceholder', 'en')));

  context.app.stdin.write(ESC);
  await waitFor(() => expect(promptFrame(context)).toContain(getLabel('manager.answerPrompt', 'en')));
  context.app.stdin.write('ORw0KGgo=\x07');
  await new Promise<void>((resolve) => setImmediate(resolve));

  expect(promptFrame(context)).toContain(getLabel('manager.answerPrompt', 'en'));
  expect(promptFrame(context)).not.toContain('Rw0KGgo');
  context.app.stdin.write('ok');
  await waitFor(() => expect(promptFrame(context)).toContain('ok'));
});

it('discards a cleared manager image rest in a free-text answer', async () => {
  const context = mountImages();
  await addManagerQuestion(context, createInquiry({ body: 'Which branch?' }));
  context.app.stdin.write('draft');
  await waitFor(() => expect(promptFrame(context)).toContain('draft'));
  context.app.stdin.write('\x1b]');
  context.app.stdin.write('1337;File=inline=1;size=8:iVB');
  await new Promise<void>((resolve) => setImmediate(resolve));
  context.app.stdin.write('\x03');
  await waitFor(() => expect(promptFrame(context)).toContain('Discuss your goal'));

  await openManagerAnswer(context);
  context.app.stdin.write('ORw0KGgo=\x07');
  await new Promise<void>((resolve) => setImmediate(resolve));

  expect(promptFrame(context)).toContain(getLabel('manager.answerPrompt', 'en'));
  expect(promptFrame(context)).not.toContain('Rw0KGgo');
  context.app.stdin.write('ok');
  await waitFor(() => expect(promptFrame(context)).toContain('ok'));
});

it('ends a cleared manager image wait on a terminator arriving in the selection list', async () => {
  const context = mountImages();
  await addManagerQuestion(context, createInquiry({ body: 'Which branch?' }));
  context.app.stdin.write('draft');
  await waitFor(() => expect(promptFrame(context)).toContain('draft'));
  context.app.stdin.write('\x1b]');
  context.app.stdin.write('1337;File=inline=1;size=8:iVB');
  await new Promise<void>((resolve) => setImmediate(resolve));
  context.app.stdin.write('\x03');
  await waitFor(() => expect(promptFrame(context)).toContain('Discuss your goal'));

  context.app.stdin.write(QUESTION_MENU);
  await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.selectionTitles.answer', 'en')));
  context.app.stdin.write('ORw0KGgo=\x07');
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(context.app.lastFrame()).not.toContain('Rw0KGgo');

  context.app.stdin.write(ESC);
  await waitFor(() => expect(promptFrame(context)).toContain('Discuss your goal'));
  context.app.stdin.write('next');
  await waitFor(() => expect(promptFrame(context)).toContain('next'));
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.client.commands()).toEqual([{ kind: 'message', text: 'next' }]));
});

it('does not attach a cleared manager image when its number was sent before the image existed', async () => {
  const context = mountImages();
  context.app.stdin.write('[Image #1]');
  await waitFor(() => expect(promptFrame(context)).toContain('[Image #1]'));
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.client.commands()).toEqual([{ kind: 'message', text: '[Image #1]' }]));
  context.app.stdin.write('\x16');
  await waitFor(() => expect(promptFrame(context)).toContain('[Image #1]'));
  context.app.stdin.write('\x03');
  await waitFor(() => expect(promptFrame(context)).toContain('Discuss your goal'));

  context.app.stdin.write('use [Image #1]');
  await waitFor(() => expect(promptFrame(context)).toContain('use [Image #1]'));
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.client.commands()).toEqual([
    { kind: 'message', text: '[Image #1]' },
    { kind: 'message', text: 'use [Image #1]' },
  ]));
});

it('does not attach a cleared manager image when its earlier history line is sent again', async () => {
  const context = mountImages();
  context.app.stdin.write('[Image #1]');
  await waitFor(() => expect(promptFrame(context)).toContain('[Image #1]'));
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.client.commands()).toEqual([{ kind: 'message', text: '[Image #1]' }]));
  context.app.stdin.write('\x16');
  await waitFor(() => expect(promptFrame(context)).toContain('[Image #1]'));
  context.app.stdin.write('\x03');
  await waitFor(() => expect(promptFrame(context)).toContain('Discuss your goal'));

  context.app.stdin.write(UP);
  await waitFor(() => expect(promptFrame(context)).toContain('[Image #1]'));
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.client.commands()).toEqual([
    { kind: 'message', text: '[Image #1]' },
    { kind: 'message', text: '[Image #1]' },
  ]));
});

it('keeps a manager answer free of a cleared image ST terminator with an answer choice selected', async () => {
  const context = mountImages();
  const data = Buffer.concat([png, Buffer.alloc(240, 0x41)]);
  const encoded = data.toString('base64');
  await addManagerQuestion(context, createInquiry({ body: 'Which output format?', options: ['CSV', 'JSON'] }));
  context.app.stdin.write('draft');
  await waitFor(() => expect(promptFrame(context)).toContain('draft'));
  context.app.stdin.write('\x1b]');
  context.app.stdin.write(`1337;File=inline=1;size=${data.length}:${encoded.slice(0, 20)}`);
  await new Promise<void>((resolve) => setImmediate(resolve));
  context.app.stdin.write('\x03');
  await waitFor(() => expect(promptFrame(context)).toContain('Discuss your goal'));
  await openManagerAnswer(context);

  context.app.stdin.write(`${encoded.slice(20)}\x1b\\`);
  await new Promise<void>((resolve) => setImmediate(resolve));

  expect(promptFrame(context)).toContain(getLabel('manager.answerPrompt', 'en'));
  expect(promptFrame(context)).not.toContain('QUFB');
  expect(promptFrame(context)).not.toContain('\\');
  context.app.stdin.write('\\');
  await waitFor(() => expect(promptFrame(context)).toContain('\\'));
});

it('keeps a manager answer free of a cleared image ST terminator after one typed character', async () => {
  const context = mountImages();
  const data = Buffer.concat([png, Buffer.alloc(240, 0x41)]);
  const encoded = data.toString('base64');
  await addManagerQuestion(context, createInquiry({ body: 'Which output format?', options: ['CSV', 'JSON'] }));
  context.app.stdin.write('draft');
  await waitFor(() => expect(promptFrame(context)).toContain('draft'));
  context.app.stdin.write('\x1b]');
  context.app.stdin.write(`1337;File=inline=1;size=${data.length}:${encoded.slice(0, 20)}`);
  await new Promise<void>((resolve) => setImmediate(resolve));
  context.app.stdin.write('\x03');
  await waitFor(() => expect(promptFrame(context)).toContain('Discuss your goal'));
  await openManagerAnswer(context);
  context.app.stdin.write('a');
  await waitFor(() => expect(promptFrame(context)).toContain('a'));

  context.app.stdin.write(`${encoded.slice(20)}\x1b\\`);
  await new Promise<void>((resolve) => setImmediate(resolve));

  expect(promptFrame(context)).toContain('a');
  expect(promptFrame(context)).not.toContain('QUFB');
  expect(promptFrame(context)).not.toContain('\\');
  context.app.stdin.write('\\');
  await waitFor(() => expect(promptFrame(context)).toContain('a\\'));
});

it('withdraws a manager image whose re-preparation failed after a reconnect when Ctrl+C clears the draft naming it', async () => {
  const context = mountImages();
  context.app.stdin.write('\x16');
  await waitFor(() => expect(promptFrame(context)).toContain('[Image #1]'));
  context.client.change({ connection: 'disconnected' });
  context.client.change({ connection: 'connected', readStatus: 'complete' });
  context.client.prepareImage.mockRejectedValueOnce(new Error('Image preparation unavailable'));

  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.app.lastFrame()).toContain('Image preparation unavailable'));
  expect(context.client.submit).not.toHaveBeenCalled();

  context.app.stdin.write('draft [Image #1]');
  await waitFor(() => expect(promptFrame(context)).toContain('draft [Image #1]'));
  context.app.stdin.write('\x03');
  await waitFor(() => expect(promptFrame(context)).toContain('Discuss your goal'));

  context.app.stdin.write('use [Image #1]');
  await waitFor(() => expect(promptFrame(context)).toContain('use [Image #1]'));
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.client.commands()).toEqual([{ kind: 'message', text: 'use [Image #1]' }]));
  expect(context.client.prepareImage).toHaveBeenCalledTimes(2);
});
