import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { cleanup, render } from 'ink-testing-library';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DirectorView } from '../features/director/DirectorView.js';
import { readClipboardImage } from '../features/interactive/clipboardImage.js';
import { conversationId } from '../infra/conversations/identity.js';
import { getGlobalConfigDir } from '../infra/config/paths.js';
import { createInquiry } from '../infra/goals/inquiry.js';
import { getLabel } from '../shared/i18n/index.js';
import type { ManagerImageAttachmentReference } from '../shared/types/image-attachments.js';
import { deferred } from './helpers/daemon-turn.js';
import { ENTER, ESC, ManagerClientDouble, UP, waitFor } from './helpers/manager-tui-fixtures.js';

vi.mock('../features/interactive/clipboardImage.js', () => ({ readClipboardImage: vi.fn() }));

const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const image = { id: '11111111-1111-4111-8111-111111111111', placeholder: '[Image #1]', path: '/private/director/image-1.png' };

beforeEach(() => vi.mocked(readClipboardImage).mockReset().mockResolvedValue({ mimeType: 'image/png', data: png }));
afterEach(cleanup);

function mount() {
  const root = join(getGlobalConfigDir(), 'director');
  mkdirSync(root, { recursive: true });
  const client = new ManagerClientDouble({ state: { conversationId: conversationId({ kind: 'daemon' }),
    assignment: { kind: 'daemon' }, revision: 0, proposals: [], approvals: [], running: null, interrupted: false },
  items: [{ kind: 'assignment', assignment: { kind: 'daemon', repositoryDirectories: [] } }] });
  client.getImageDirectory.mockResolvedValue(root);
  client.prepareImage.mockResolvedValue(image);
  const onExit = vi.fn();
  const app = render(createElement(DirectorView, { client, lang: 'en', startedAt: 0, onExit }));
  const prompt = () => app.lastFrame()!.slice(app.lastFrame()!.lastIndexOf('╭'));
  return { app, client, onExit, root, prompt };
}

function payload(): string {
  return `1337;File=inline=1;size=${png.length}:${png.toString('base64')}`;
}

async function draft(context: ReturnType<typeof mount>, text: string): Promise<void> {
  context.app.stdin.write('\x1b[200~' + text + '\x1b[201~');
  await waitFor(() => expect(context.prompt()).toContain(text.split('\n').at(-1)!));
}

it('prepares clipboard bytes and waits for preparation before sending the image draft once', async () => {
  const c = mount();
  const preparing = deferred<ManagerImageAttachmentReference>();
  c.client.prepareImage.mockReturnValueOnce(preparing.promise);
  await draft(c, '前\n後');
  c.app.stdin.write('\x01');
  try {
    c.app.stdin.write('\x16');
    await waitFor(() => expect(c.client.prepareImage).toHaveBeenCalledOnce());
    expect(readFileSync(c.client.prepareImage.mock.calls[0]![0])).toEqual(png);
    c.app.stdin.write(ENTER);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(c.client.submit).not.toHaveBeenCalled();
    preparing.resolve(image);
    await waitFor(() => expect(c.client.commands()).toEqual([
      { kind: 'message', text: '前\n[Image #1]後', imageAttachmentIds: [image.id] },
    ]));
    expect(readClipboardImage).toHaveBeenCalledOnce();
  } finally { preparing.resolve(image); }
});

it.each(['\x07', '\x1b\\'])('sends a split OSC image ending in %j with its trailing text', async (terminator) => {
  const c = mount();
  await draft(c, '前\n後');
  c.app.stdin.write('\x01');
  const encoded = payload();
  c.app.stdin.write('\x1b]');
  c.app.stdin.write(encoded.slice(0, 20));
  c.app.stdin.write(encoded.slice(20));
  if (terminator.startsWith('\x1b')) c.app.stdin.write('\x1b');
  c.app.stdin.write(terminator.slice(-1) + '末尾');
  await waitFor(() => expect(c.prompt()).toContain('[Image #1]末尾後'));
  c.app.stdin.write(ENTER);
  await waitFor(() => expect(c.client.commands()).toEqual([
    { kind: 'message', text: '前\n[Image #1]末尾後', imageAttachmentIds: [image.id] },
  ]));
  expect(readClipboardImage).not.toHaveBeenCalled();
});

it.each([
  ']1337;File=inline=1;size=8:iVBORw0KGgo=\\末尾',
  '> ]1337;File=inline=1:AAAA',
  '`]1337;File=inline=1:AAAA`',
  '```\n]1337;File=inline=1:AAAA\n```',
  '```\n]1337;File=inline=1:AAAA',
  '~~~\n]1337;File=inline=1:AAAA\n~~~',
  '~~~\n]1337;File=inline=1:AAAA',
  '> ~~~\n> `]1337;File=inline=1:AAAA`\n> ~~~',
  '~~~\n```\n]1337;File=inline=1:AAAA\n```\n~~~',
])('keeps OSC-like ordinary pasted text literal without preparing an image: %j', async (text) => {
  const c = mount();
  await draft(c, text);
  c.app.stdin.write(ENTER);
  await waitFor(() => expect(c.client.commands()).toEqual([{ kind: 'message', text }]));
  expect(c.client.prepareImage).not.toHaveBeenCalled();
  expect(c.client.getImageDirectory).not.toHaveBeenCalled();
});

it('keeps consecutive image numbers and sends only the image referenced by each message', async () => {
  const c = mount();
  const second = { id: randomUUID(), placeholder: '[Image #2]', path: '/private/director/image-2.png' };
  c.client.prepareImage.mockResolvedValueOnce(image).mockResolvedValueOnce(second);
  for (const [index, attachment] of [image, second].entries()) {
    c.app.stdin.write('\x16');
    await waitFor(() => expect(c.prompt()).toContain(attachment.placeholder));
    c.app.stdin.write(ENTER);
    await waitFor(() => expect(c.client.submit).toHaveBeenCalledTimes(index + 1));
  }
  expect(c.client.commands()).toEqual([
    { kind: 'message', text: image.placeholder, imageAttachmentIds: [image.id] },
    { kind: 'message', text: second.placeholder, imageAttachmentIds: [second.id] },
  ]);
});

it('keeps a text-only director message independent of image storage', async () => {
  const c = mount();
  await draft(c, 'Discuss this goal');
  c.app.stdin.write(ENTER);
  await waitFor(() => expect(c.client.commands()).toEqual([{ kind: 'message', text: 'Discuss this goal' }]));
  expect(c.client.getImageDirectory).not.toHaveBeenCalled();
  expect(c.client.prepareImage).not.toHaveBeenCalled();
});

it('reports an image preparation failure while preserving the text draft', async () => {
  const c = mount();
  c.client.prepareImage.mockRejectedValueOnce(new Error('Image preparation unavailable'));
  await draft(c, 'Existing draft');
  c.app.stdin.write('\x16');
  await waitFor(() => expect(c.app.lastFrame()).toContain(getLabel('tui.errors.imagePasteFailed', 'en')));
  c.app.stdin.write(ENTER);
  await waitFor(() => expect(c.client.commands()).toEqual([{ kind: 'message', text: 'Existing draft' }]));
});

it('attaches images to a question discussion while keeping direct answers and selection image-free', async () => {
  const c = mount();
  const question = { id: randomUUID(), kind: 'question' as const, recipient: 'human' as const, status: 'pending' as const,
    body: 'Which output format?', options: ['CSV', 'JSON'] };
  c.client.change({ items: [{ kind: 'inquiry', inquiry: {
    target: { goalId: randomUUID(), repositoryDirectory: '/assigned' }, objective: 'Export goal', question,
  } }] });
  await waitFor(() => expect(c.app.lastFrame()).toContain('Q&A(1)'));
  c.app.stdin.write('\x12');
  await waitFor(() => expect(c.app.lastFrame()).toContain('Export goal'));
  c.app.stdin.write('\x16');
  c.app.stdin.write(ENTER);
  await waitFor(() => expect(c.app.lastFrame()).toContain(question.body));
  c.app.stdin.write('\x16');
  c.app.stdin.write('\t');
  await waitFor(() => expect(c.app.lastFrame()).toContain('› Discuss this question'));
  expect(c.client.prepareImage).not.toHaveBeenCalled();
  expect(readClipboardImage).not.toHaveBeenCalled();
  c.app.stdin.write(ENTER);
  await waitFor(() => expect(c.app.lastFrame()).toContain('Discussing question'));
  c.app.stdin.write('\x16');
  await waitFor(() => expect(c.prompt()).toContain(image.placeholder));
  c.app.stdin.write(ENTER);
  await waitFor(() => expect(c.client.commands()).toEqual([{
    kind: 'message', text: expect.stringContaining(question.id), imageAttachmentIds: [image.id],
  }]));
  expect(c.client.commands()[0]).toMatchObject({ text: expect.stringContaining(image.placeholder) });
});

it('routes deferred navigation and Enter to the latest director screen', async () => {
  const c = mount();
  const preparing = deferred<ManagerImageAttachmentReference>();
  c.client.prepareImage.mockReturnValueOnce(preparing.promise);
  await draft(c, 'Unsent draft');
  try {
    c.app.stdin.write('\x16');
    await waitFor(() => expect(c.client.prepareImage).toHaveBeenCalledOnce());
    c.app.stdin.write('\x07');
    c.app.stdin.write(ENTER);
    preparing.resolve(image);
    await waitFor(() => expect(c.app.lastFrame()).toContain(getLabel('director.inventory.goals', 'en')));
    expect(c.client.submit).not.toHaveBeenCalled();
    c.app.stdin.write(ESC);
    await waitFor(() => expect(c.prompt()).toContain('Unsent draft[Image #1]'));
  } finally { preparing.resolve(image); }
});

it.each(['\x04', 'unmount'])('stops image preparation on %j and removes temporary bytes after late completion', async (exit) => {
  const c = mount();
  const preparing = deferred<ManagerImageAttachmentReference>();
  c.client.prepareImage.mockReturnValueOnce(preparing.promise);
  await draft(c, 'Unsent draft');
  try {
    c.app.stdin.write('\x16');
    await waitFor(() => expect(c.client.prepareImage).toHaveBeenCalledOnce());
    const source = c.client.prepareImage.mock.calls[0]![0];
    expect(existsSync(source)).toBe(true);
    if (exit === 'unmount') c.app.unmount();
    else {
      c.app.stdin.write(exit);
      await waitFor(() => expect(c.onExit).toHaveBeenCalledOnce());
      c.app.unmount();
    }
    preparing.resolve(image);
    await waitFor(() => expect(existsSync(source)).toBe(false));
    expect(c.client.submit).not.toHaveBeenCalled();
    expect(c.client.close).toHaveBeenCalledOnce();
    const temporary = join(c.root, '.takt', 'tmp', 'images');
    expect(readdirSync(temporary)).toEqual([]);
  } finally {
    preparing.resolve(image);
    c.app.unmount();
    rmSync(c.root, { recursive: true, force: true });
  }
});

it('clears a Director draft on Ctrl+C while preparing an image, discards the late placeholder, and sends no attachment', async () => {
  const c = mount();
  const preparing = deferred<ManagerImageAttachmentReference>();
  c.client.prepareImage.mockReturnValueOnce(preparing.promise);
  await draft(c, 'Unsent draft');
  try {
    c.app.stdin.write('\x16');
    await waitFor(() => expect(c.client.prepareImage).toHaveBeenCalledOnce());

    c.app.stdin.write('\x03');
    await waitFor(() => {
      expect(c.prompt()).toContain(getLabel('director.placeholder', 'en'));
      expect(c.prompt()).not.toContain('Unsent draft');
    });
    expect(c.onExit).not.toHaveBeenCalled();
    expect(c.client.submit).not.toHaveBeenCalled();

    preparing.resolve(image);
    await waitFor(() => {
      expect(c.prompt()).toContain(getLabel('director.placeholder', 'en'));
      expect(c.prompt()).not.toContain(image.placeholder);
    });
    expect(c.onExit).not.toHaveBeenCalled();

    await draft(c, 'Next message');
    c.app.stdin.write(ENTER);
    await waitFor(() => expect(c.client.commands()).toEqual([{ kind: 'message', text: 'Next message' }]));
    expect(c.onExit).not.toHaveBeenCalled();
  } finally {
    preparing.resolve(image);
    c.app.unmount();
    rmSync(c.root, { recursive: true, force: true });
  }
});

it('clears a pasted Director image placeholder on Ctrl+C and sends the next message without an attachment', async () => {
  const c = mount();
  try {
    c.app.stdin.write('\x16');
    await waitFor(() => expect(c.prompt()).toContain(image.placeholder));
    expect(c.onExit).not.toHaveBeenCalled();

    c.app.stdin.write('\x03');
    await waitFor(() => {
      expect(c.prompt()).toContain(getLabel('director.placeholder', 'en'));
      expect(c.prompt()).not.toContain(image.placeholder);
    });
    expect(c.onExit).not.toHaveBeenCalled();
    expect(c.client.submit).not.toHaveBeenCalled();

    await draft(c, 'Next message');
    c.app.stdin.write(ENTER);
    await waitFor(() => expect(c.client.commands()).toEqual([{ kind: 'message', text: 'Next message' }]));
  } finally {
    c.app.unmount();
    rmSync(c.root, { recursive: true, force: true });
  }
});

it('discards deferred keys and pastes queued before Ctrl+C clears the Director draft and replays only later input', async () => {
  const c = mount();
  const preparing = deferred<ManagerImageAttachmentReference>();
  c.client.prepareImage.mockReturnValueOnce(preparing.promise);
  await draft(c, 'before');
  const tick = (): Promise<void> => new Promise<void>((resolve) => { setTimeout(resolve, 20); });
  try {
    c.app.stdin.write('\x16');
    await waitFor(() => expect(c.client.prepareImage).toHaveBeenCalledOnce());

    c.app.stdin.write('key');
    await tick();
    c.app.stdin.write('\x1b[200~pasted\x1b[201~');
    await tick();
    c.app.stdin.write(ENTER);
    await tick();

    c.app.stdin.write('\x03');
    await waitFor(() => {
      expect(c.prompt()).toContain(getLabel('director.placeholder', 'en'));
      expect(c.prompt()).not.toContain('before');
    });
    expect(c.onExit).not.toHaveBeenCalled();

    c.app.stdin.write('post');
    await tick();
    preparing.resolve(image);
    await waitFor(() => {
      expect(c.prompt()).toContain('post');
      expect(c.prompt()).not.toContain('key');
      expect(c.prompt()).not.toContain('pasted');
      expect(c.prompt()).not.toContain(image.placeholder);
    });
    expect(c.client.commands()).toEqual([]);
    expect(c.onExit).not.toHaveBeenCalled();

    c.app.stdin.write(ENTER);
    await waitFor(() => expect(c.client.commands()).toEqual([{ kind: 'message', text: 'post' }]));
  } finally {
    preparing.resolve(image);
    c.app.unmount();
    rmSync(c.root, { recursive: true, force: true });
  }
});

it.each(['\x07', '\\'])('discards an interrupted image continuation after Ctrl+C and sends only later input (terminator %j)', async (terminator) => {
  const c = mount();
  const tick = (): Promise<void> => new Promise<void>((resolve) => { setTimeout(resolve, 20); });
  try {
    await draft(c, 'Unsent draft');
    c.app.stdin.write('\x1b]');
    c.app.stdin.write('1337;File=inline=1;name=shot.png;size=4:');
    await tick();
    c.app.stdin.write('\x03');
    await waitFor(() => {
      expect(c.prompt()).toContain(getLabel('director.placeholder', 'en'));
      expect(c.prompt()).not.toContain('Unsent draft');
    });
    expect(c.onExit).not.toHaveBeenCalled();

    c.app.stdin.write('iVBOR');
    await tick();
    c.app.stdin.write('w0KGgo=' + terminator);
    await tick();

    expect(c.prompt()).not.toContain('iVBOR');
    expect(c.prompt()).not.toContain('w0KGgo');
    expect(c.prompt()).not.toContain(image.placeholder);
    expect(c.client.prepareImage).not.toHaveBeenCalled();
    expect(c.client.submit).not.toHaveBeenCalled();
    c.app.stdin.write(ENTER);
    await tick();
    expect(c.client.commands()).toEqual([]);

    await draft(c, 'Next message');
    c.app.stdin.write(ENTER);
    await waitFor(() => expect(c.client.commands()).toEqual([{ kind: 'message', text: 'Next message' }]));
    expect(c.client.prepareImage).not.toHaveBeenCalled();
  } finally {
    c.app.unmount();
    rmSync(c.root, { recursive: true, force: true });
  }
});

it('discards a split image header continuation after Ctrl+C and sends only later input', async () => {
  const c = mount();
  const tick = (): Promise<void> => new Promise<void>((resolve) => { setTimeout(resolve, 20); });
  try {
    await draft(c, 'Unsent draft');
    c.app.stdin.write('\x1b]');
    c.app.stdin.write('1337;File=inline=1;');
    await tick();
    c.app.stdin.write('\x03');
    await waitFor(() => {
      expect(c.prompt()).toContain(getLabel('director.placeholder', 'en'));
      expect(c.prompt()).not.toContain('Unsent draft');
    });
    expect(c.onExit).not.toHaveBeenCalled();

    for (const fragment of ['name=shot (1', ').png:iVBO', 'Rw0KGgo\x07']) {
      c.app.stdin.write(fragment);
      await tick();
    }

    const prompt = c.prompt();
    expect(prompt).not.toContain('name=shot');
    expect(prompt).not.toContain('shot (1');
    expect(prompt).not.toContain(').png');
    expect(prompt).not.toContain('iVBO');
    expect(prompt).not.toContain('Rw0KGgo');
    expect(prompt).not.toContain(image.placeholder);
    expect(c.client.prepareImage).not.toHaveBeenCalled();
    expect(c.client.submit).not.toHaveBeenCalled();
    c.app.stdin.write(ENTER);
    await tick();
    expect(c.client.commands()).toEqual([]);

    await draft(c, 'Next message');
    c.app.stdin.write(ENTER);
    await waitFor(() => expect(c.client.commands()).toEqual([{ kind: 'message', text: 'Next message' }]));
    expect(c.client.prepareImage).not.toHaveBeenCalled();
  } finally {
    c.app.unmount();
    rmSync(c.root, { recursive: true, force: true });
  }
});

it('lets a later message name the image a waiting message holds after a draft naming it was cleared', async () => {
  const c = mount();
  const resumed = { id: '33333333-3333-4333-8333-333333333333', placeholder: '[Image #1]', path: '/private/director/image-1.png' };
  const resuming = deferred<typeof resumed>();
  c.app.stdin.write('\x16');
  await waitFor(() => expect(c.prompt()).toContain('[Image #1]'));
  c.client.change({ connection: 'disconnected' });
  c.client.change({ connection: 'connected', readStatus: 'complete' });
  c.client.prepareImage.mockReturnValueOnce(resuming.promise);
  try {
    c.app.stdin.write(ENTER);
    await waitFor(() => expect(c.client.prepareImage).toHaveBeenCalledTimes(2));
    await draft(c, 'draft [Image #1]');
    c.app.stdin.write('\x03');
    await waitFor(() => expect(c.prompt()).toContain(getLabel('director.placeholder', 'en')));
    await draft(c, 'again [Image #1]');
    c.app.stdin.write(ENTER);
    await waitFor(() => expect(c.prompt()).toContain(getLabel('director.placeholder', 'en')));
    expect(c.client.submit).not.toHaveBeenCalled();

    resuming.resolve(resumed);
    await waitFor(() => expect(c.client.commands()).toEqual([
      { kind: 'message', text: '[Image #1]', imageAttachmentIds: [resumed.id] },
      { kind: 'message', text: 'again [Image #1]', imageAttachmentIds: [resumed.id] },
    ]));
  } finally {
    resuming.resolve(resumed);
    c.app.unmount();
    rmSync(c.root, { recursive: true, force: true });
  }
});

it.each([
  { name: 'text naming a number that had no image yet', sent: 'See [Image #2]', later: '[Image #2]',
    queued: { kind: 'message', text: 'See [Image #2]' } },
  { name: 'text naming an image whose number a later image reuses', sent: 'See [Image #1]', later: '[Image #1]',
    queued: { kind: 'message', text: 'See [Image #3]', imageAttachmentIds: ['33333333-3333-4333-8333-333333333333'] } },
])('keeps the images chosen at Enter for queued $name', async ({ sent, later, queued }) => {
  const c = mount();
  const resumed = { id: '33333333-3333-4333-8333-333333333333', placeholder: '[Image #3]', path: '/private/director/image-3.png' };
  const resuming = deferred<typeof resumed>();
  c.app.stdin.write('\x16');
  await waitFor(() => expect(c.prompt()).toContain('[Image #1]'));
  c.client.change({ connection: 'disconnected' });
  c.client.change({ connection: 'connected', readStatus: 'complete' });
  c.client.prepareImage.mockReturnValueOnce(resuming.promise);
  try {
    c.app.stdin.write(ENTER);
    await waitFor(() => expect(c.client.prepareImage).toHaveBeenCalledTimes(2));
    await draft(c, sent);
    c.app.stdin.write(ENTER);
    await waitFor(() => expect(c.prompt()).toContain(getLabel('director.placeholder', 'en')));

    c.client.prepareImage.mockResolvedValueOnce({ id: '99999999-9999-4999-8999-999999999999', placeholder: later, path: '/private/director/later.png' });
    c.app.stdin.write('\x16');
    await waitFor(() => expect(c.prompt()).toContain(later));
    c.app.stdin.write('\x03');
    await waitFor(() => expect(c.prompt()).toContain(getLabel('director.placeholder', 'en')));
    expect(c.client.submit).not.toHaveBeenCalled();

    resuming.resolve(resumed);
    await waitFor(() => expect(c.client.commands()).toEqual([
      { kind: 'message', text: '[Image #3]', imageAttachmentIds: [resumed.id] }, queued,
    ]));
  } finally {
    resuming.resolve(resumed);
    c.app.unmount();
    rmSync(c.root, { recursive: true, force: true });
  }
});

it('exits on Ctrl+C with an empty Director input while preparing an image and cleans up', async () => {
  const c = mount();
  const preparing = deferred<ManagerImageAttachmentReference>();
  c.client.prepareImage.mockReturnValueOnce(preparing.promise);
  try {
    c.app.stdin.write('\x16');
    await waitFor(() => expect(c.client.prepareImage).toHaveBeenCalledOnce());
    const source = c.client.prepareImage.mock.calls[0]![0];
    expect(existsSync(source)).toBe(true);
    c.app.stdin.write('\x03');
    await waitFor(() => expect(c.onExit).toHaveBeenCalledOnce());
    c.app.unmount();
    preparing.resolve(image);
    await waitFor(() => expect(existsSync(source)).toBe(false));
    expect(c.client.submit).not.toHaveBeenCalled();
    expect(c.client.close).toHaveBeenCalledOnce();
    expect(readdirSync(join(c.root, '.takt', 'tmp', 'images'))).toEqual([]);
  } finally {
    preparing.resolve(image);
    c.app.unmount();
    rmSync(c.root, { recursive: true, force: true });
  }
});

it('clears a Director draft while preparing an image and sends the next message without waiting for it', async () => {
  const c = mount();
  const preparing = deferred<ManagerImageAttachmentReference>();
  c.client.prepareImage.mockReturnValueOnce(preparing.promise);
  await draft(c, 'Unsent draft');
  try {
    c.app.stdin.write('\x16');
    await waitFor(() => expect(c.client.prepareImage).toHaveBeenCalledOnce());
    c.app.stdin.write('\x03');
    await waitFor(() => {
      expect(c.prompt()).toContain(getLabel('director.placeholder', 'en'));
      expect(c.prompt()).not.toContain('Unsent draft');
    });

    c.app.stdin.write('post');
    await waitFor(() => expect(c.prompt()).toContain('post'));
    c.app.stdin.write(ENTER);
    await waitFor(() => expect(c.client.commands()).toEqual([{ kind: 'message', text: 'post' }]));

    preparing.resolve(image);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(c.prompt()).not.toContain(image.placeholder);

    await draft(c, `use ${image.placeholder}`);
    c.app.stdin.write(ENTER);
    await waitFor(() => expect(c.client.commands()).toEqual([
      { kind: 'message', text: 'post' },
      { kind: 'message', text: `use ${image.placeholder}` },
    ]));
  } finally {
    preparing.resolve(image);
    c.app.unmount();
    rmSync(c.root, { recursive: true, force: true });
  }
});

it('sends a cleared Director image number without attaching the image', async () => {
  const c = mount();
  try {
    c.app.stdin.write('\x16');
    await waitFor(() => expect(c.prompt()).toContain(image.placeholder));
    c.app.stdin.write('\x03');
    await waitFor(() => {
      expect(c.prompt()).toContain(getLabel('director.placeholder', 'en'));
      expect(c.prompt()).not.toContain(image.placeholder);
    });

    await draft(c, `use ${image.placeholder}`);
    c.app.stdin.write(ENTER);
    await waitFor(() => expect(c.client.commands()).toEqual([
      { kind: 'message', text: `use ${image.placeholder}` },
    ]));
  } finally {
    c.app.unmount();
    rmSync(c.root, { recursive: true, force: true });
  }
});

it('keeps a sent Director image attachable after a draft naming its number is cleared', async () => {
  const c = mount();
  try {
    c.app.stdin.write('\x16');
    await waitFor(() => expect(c.prompt()).toContain(image.placeholder));
    c.app.stdin.write(ENTER);
    await waitFor(() => expect(c.client.commands()).toEqual([
      { kind: 'message', text: image.placeholder, imageAttachmentIds: [image.id] },
    ]));

    await draft(c, image.placeholder);
    c.app.stdin.write('\x03');
    await waitFor(() => expect(c.prompt()).not.toContain(image.placeholder));

    await draft(c, `again ${image.placeholder}`);
    c.app.stdin.write(ENTER);
    await waitFor(() => expect(c.client.commands()).toEqual([
      { kind: 'message', text: image.placeholder, imageAttachmentIds: [image.id] },
      { kind: 'message', text: `again ${image.placeholder}`, imageAttachmentIds: [image.id] },
    ]));
  } finally {
    c.app.unmount();
    rmSync(c.root, { recursive: true, force: true });
  }
});

it.each(['\x07', '\x1b\\'])('keeps discarding a cleared Director image payload after Ctrl+O until its %j terminator and sends only the next input', async (terminator) => {
  const c = mount();
  const payloadText = payload();
  try {
    await draft(c, 'draft');
    c.app.stdin.write('\x1b]');
    c.app.stdin.write(payloadText.slice(0, 30));
    await new Promise<void>((resolve) => setImmediate(resolve));
    c.app.stdin.write('\x03');
    await waitFor(() => {
      expect(c.prompt()).toContain(getLabel('director.placeholder', 'en'));
      expect(c.prompt()).not.toContain('draft');
    });

    c.app.stdin.write('\x0f');
    await new Promise<void>((resolve) => setImmediate(resolve));
    c.app.stdin.write(payloadText.slice(30) + terminator);
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(c.prompt()).toContain(getLabel('director.placeholder', 'en'));
    expect(c.prompt()).not.toContain('Rw0KGgo');
    expect(c.client.prepareImage).not.toHaveBeenCalled();
    expect(c.client.submit).not.toHaveBeenCalled();

    await draft(c, 'next');
    c.app.stdin.write(ENTER);
    await waitFor(() => expect(c.client.commands()).toEqual([{ kind: 'message', text: 'next' }]));
  } finally {
    c.app.unmount();
    rmSync(c.root, { recursive: true, force: true });
  }
});

it('keeps a Director conversation draft image when a cleared discussion draft names the same number', async () => {
  const c = mount();
  const question = { id: randomUUID(), kind: 'question' as const, recipient: 'human' as const, status: 'pending' as const,
    body: 'Which output format?', options: ['CSV', 'JSON'] };
  c.client.change({ items: [{ kind: 'inquiry', inquiry: {
    target: { goalId: randomUUID(), repositoryDirectory: '/assigned' }, objective: 'Export goal', question,
  } }] });
  try {
    await waitFor(() => expect(c.app.lastFrame()).toContain('Q&A(1)'));

    c.app.stdin.write('\x16');
    await waitFor(() => expect(c.prompt()).toContain(image.placeholder));
    expect(c.client.prepareImage).toHaveBeenCalledOnce();

    c.app.stdin.write('\x12');
    await waitFor(() => expect(c.app.lastFrame()).toContain('Export goal'));
    c.app.stdin.write(ENTER);
    await waitFor(() => expect(c.app.lastFrame()).toContain(question.body));

    c.app.stdin.write('\t');
    await waitFor(() => expect(c.app.lastFrame()).toContain('› Discuss this question'));
    c.app.stdin.write(ENTER);
    await waitFor(() => expect(c.app.lastFrame()).toContain('Discussing question'));

    await draft(c, `use ${image.placeholder}`);
    c.app.stdin.write('\x03');
    await waitFor(() => expect(c.prompt()).not.toContain(image.placeholder));

    c.app.stdin.write(ESC);
    await waitFor(() => expect(c.prompt()).toContain(getLabel('manager.answerPrompt', 'en')));
    c.app.stdin.write(ESC);
    await waitFor(() => expect(c.app.lastFrame()).toContain(getLabel('manager.selectionTitles.answer', 'en')));
    c.app.stdin.write(ESC);
    await waitFor(() => expect(c.prompt()).toContain(image.placeholder));

    c.app.stdin.write(ENTER);
    await waitFor(() => expect(c.client.commands()).toEqual([
      { kind: 'message', text: image.placeholder, imageAttachmentIds: [image.id] },
    ]));
  } finally {
    c.app.unmount();
    rmSync(c.root, { recursive: true, force: true });
  }
});

it('withdraws a cleared Director draft image stashed behind history browsing', async () => {
  const c = mount();
  try {
    await draft(c, 'Earlier message');
    c.app.stdin.write(ENTER);
    await waitFor(() => expect(c.client.commands()).toEqual([
      { kind: 'message', text: 'Earlier message' },
    ]));

    c.app.stdin.write('\x16');
    await waitFor(() => expect(c.prompt()).toContain(image.placeholder));

    c.app.stdin.write(UP);
    await waitFor(() => expect(c.prompt()).toContain('Earlier message'));
    c.app.stdin.write('\x03');
    await waitFor(() => expect(c.prompt()).toContain(getLabel('director.placeholder', 'en')));

    await draft(c, `use ${image.placeholder}`);
    c.app.stdin.write(ENTER);
    await waitFor(() => expect(c.client.commands()).toEqual([
      { kind: 'message', text: 'Earlier message' },
      { kind: 'message', text: `use ${image.placeholder}` },
    ]));
  } finally {
    c.app.unmount();
    rmSync(c.root, { recursive: true, force: true });
  }
});

it('withdraws a Director discussion draft image recalled from history when Ctrl+C clears it', async () => {
  const c = mount();
  const baseItems = c.client.getSnapshot().items;
  const question = { id: randomUUID(), kind: 'question' as const, recipient: 'human' as const, status: 'pending' as const,
    body: 'Which output format?', options: ['CSV', 'JSON'] };
  c.client.change({ items: [...baseItems, { kind: 'inquiry', inquiry: {
    target: { goalId: randomUUID(), repositoryDirectory: '/assigned' }, objective: 'Export goal', question,
  } }] });
  try {
    await waitFor(() => expect(c.app.lastFrame()).toContain('Q&A(1)'));

    c.app.stdin.write('\x12');
    await waitFor(() => expect(c.app.lastFrame()).toContain('Export goal'));
    c.app.stdin.write(ENTER);
    await waitFor(() => expect(c.app.lastFrame()).toContain(question.body));

    c.app.stdin.write('\t');
    await waitFor(() => expect(c.app.lastFrame()).toContain('› Discuss this question'));
    c.app.stdin.write(ENTER);
    await waitFor(() => expect(c.app.lastFrame()).toContain('Discussing question'));

    c.app.stdin.write('\x16');
    await waitFor(() => expect(c.prompt()).toContain(image.placeholder));

    c.client.change({ items: baseItems });
    await waitFor(() => expect(c.app.lastFrame()).toContain(getLabel('manager.discussionDraftSaved', 'en')));

    c.app.stdin.write(UP);
    await waitFor(() => expect(c.prompt()).toContain(image.placeholder));
    c.app.stdin.write('\x03');
    await waitFor(() => expect(c.prompt()).not.toContain(image.placeholder));
    c.app.stdin.write(UP);
    await waitFor(() => expect(c.prompt()).toContain(image.placeholder));
    c.app.stdin.write(ENTER);
    await waitFor(() => expect(c.client.commands()).toEqual([
      { kind: 'message', text: image.placeholder },
    ]));
  } finally {
    c.app.unmount();
    rmSync(c.root, { recursive: true, force: true });
  }
});

it.each([
  { label: 'a single character', input: 'a', typed: 'a' },
  { label: 'a bracketed paste', input: '\x1b[200~pasted\x1b[201~', typed: 'pasted' },
  { label: 'Enter', input: ENTER, typed: '' },
  { label: 'a closing bracket and a letter', input: ']x', typed: ']x' },
])('keeps discarding a cleared Director image payload after $label', async ({ input, typed }) => {
  const c = mount();
  const payloadText = payload();
  try {
    await draft(c, 'draft');
    c.app.stdin.write('\x1b]');
    c.app.stdin.write(payloadText.slice(0, 30));
    await new Promise<void>((resolve) => setImmediate(resolve));
    c.app.stdin.write('\x03');
    await waitFor(() => {
      expect(c.prompt()).toContain(getLabel('director.placeholder', 'en'));
      expect(c.prompt()).not.toContain('draft');
    });

    for (const character of input.startsWith('\x1b') ? [input] : input) c.app.stdin.write(character);
    await new Promise<void>((resolve) => setImmediate(resolve));
    c.app.stdin.write(payloadText.slice(30) + '\x07');
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(c.prompt()).not.toContain('Rw0KGgo');
    expect(c.client.prepareImage).not.toHaveBeenCalled();

    c.app.stdin.write('next');
    await waitFor(() => expect(c.prompt()).toContain(`${typed}next`));
    c.app.stdin.write(ENTER);
    await waitFor(() => expect(c.client.commands()).toEqual([
      { kind: 'message', text: `${typed}next` },
    ]));
  } finally {
    c.app.unmount();
    rmSync(c.root, { recursive: true, force: true });
  }
});

it('keeps discarding a cleared Director image payload after typed text with an ST terminator', async () => {
  const c = mount();
  const data = Buffer.concat([png, Buffer.alloc(240, 0x41)]);
  const payloadText = `1337;File=inline=1;size=${data.length}:${data.toString('base64')}`;
  try {
    await draft(c, 'draft');
    c.app.stdin.write('\x1b]');
    c.app.stdin.write(payloadText.slice(0, 30));
    await new Promise<void>((resolve) => setImmediate(resolve));
    c.app.stdin.write('\x03');
    await waitFor(() => {
      expect(c.prompt()).toContain(getLabel('director.placeholder', 'en'));
      expect(c.prompt()).not.toContain('draft');
    });

    c.app.stdin.write('a');
    await new Promise<void>((resolve) => setImmediate(resolve));
    c.app.stdin.write(payloadText.slice(30) + '\x1b\\');
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(c.prompt()).toContain('a');
    expect(c.prompt()).not.toContain('QUFB');
    expect(c.client.prepareImage).not.toHaveBeenCalled();

    c.app.stdin.write('next');
    await waitFor(() => expect(c.prompt()).toContain('anext'));
    c.app.stdin.write(ENTER);
    await waitFor(() => expect(c.client.commands()).toEqual([
      { kind: 'message', text: 'anext' },
    ]));
  } finally {
    c.app.unmount();
    rmSync(c.root, { recursive: true, force: true });
  }
});

async function addDirectorQuestion(
  c: ReturnType<typeof mount>,
  question: ReturnType<typeof createInquiry>,
): Promise<void> {
  const baseItems = c.client.getSnapshot().items;
  c.client.change({ items: [...baseItems, { kind: 'inquiry', inquiry: {
    target: { goalId: randomUUID(), repositoryDirectory: '/assigned' }, objective: 'Export goal', question,
  } }] });
  await waitFor(() => expect(c.app.lastFrame()).toContain('Q&A(1)'));
}

async function openDirectorAnswer(c: ReturnType<typeof mount>): Promise<void> {
  c.app.stdin.write('\x12');
  await waitFor(() => expect(c.app.lastFrame()).toContain(getLabel('manager.selectionTitles.answer', 'en')));
  c.app.stdin.write(ENTER);
  await waitFor(() => expect(c.prompt()).toContain(getLabel('manager.answerPrompt', 'en')));
}

it('discards the rest of a Director image started while another image preparation is pending', async () => {
  const c = mount();
  const preparation = deferred<ManagerImageAttachmentReference>();
  c.client.prepareImage.mockReturnValueOnce(preparation.promise);
  try {
    await draft(c, 'draft');
    c.app.stdin.write('\x16');
    await waitFor(() => expect(c.client.prepareImage).toHaveBeenCalledOnce());

    c.app.stdin.write('\x1b]');
    c.app.stdin.write('1337;File=inline=1;size=8:iVB');
    await new Promise<void>((resolve) => setImmediate(resolve));
    c.app.stdin.write('\x03');
    await waitFor(() => {
      expect(c.prompt()).toContain(getLabel('director.placeholder', 'en'));
      expect(c.prompt()).not.toContain('draft');
    });

    c.app.stdin.write('ORw0KGgo=\x07');
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(c.prompt()).not.toContain('ORw0KGgo');
    expect(c.prompt()).not.toContain('Rw0KGgo');

    preparation.resolve(image);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(c.prompt()).not.toContain(image.placeholder);

    await draft(c, 'next');
    c.app.stdin.write(ENTER);
    await waitFor(() => expect(c.client.commands()).toEqual([{ kind: 'message', text: 'next' }]));
    expect(c.client.prepareImage).toHaveBeenCalledOnce();
  } finally {
    preparation.resolve(image);
    c.app.unmount();
    rmSync(c.root, { recursive: true, force: true });
  }
});

it('discards a cleared Director image rest after returning from discussion to the selected answer', async () => {
  const c = mount();
  try {
    await addDirectorQuestion(c, createInquiry({ body: 'Which output format?', options: ['CSV', 'JSON'] }));
    await openDirectorAnswer(c);
    c.app.stdin.write('\t');
    await waitFor(() => expect(c.app.lastFrame()).toContain('› Discuss this question'));
    c.app.stdin.write(ENTER);
    await waitFor(() => expect(c.app.lastFrame()).toContain('Discussing question'));
    await draft(c, 'draft');
    c.app.stdin.write('\x1b]');
    c.app.stdin.write('1337;File=inline=1;size=8:iVB');
    await new Promise<void>((resolve) => setImmediate(resolve));
    c.app.stdin.write('\x03');
    await waitFor(() => expect(c.prompt()).toContain(getLabel('manager.discussionPlaceholder', 'en')));

    c.app.stdin.write(ESC);
    await waitFor(() => expect(c.prompt()).toContain(getLabel('manager.answerPrompt', 'en')));
    c.app.stdin.write('ORw0KGgo=\x07');
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(c.prompt()).toContain(getLabel('manager.answerPrompt', 'en'));
    expect(c.prompt()).not.toContain('Rw0KGgo');
    c.app.stdin.write('ok');
    await waitFor(() => expect(c.prompt()).toContain('ok'));
  } finally {
    c.app.unmount();
    rmSync(c.root, { recursive: true, force: true });
  }
});

it('discards a cleared Director image rest in a free-text answer', async () => {
  const c = mount();
  try {
    await addDirectorQuestion(c, createInquiry({ body: 'Which branch?' }));
    await draft(c, 'draft');
    c.app.stdin.write('\x1b]');
    c.app.stdin.write('1337;File=inline=1;size=8:iVB');
    await new Promise<void>((resolve) => setImmediate(resolve));
    c.app.stdin.write('\x03');
    await waitFor(() => expect(c.prompt()).toContain(getLabel('director.placeholder', 'en')));

    await openDirectorAnswer(c);
    c.app.stdin.write('ORw0KGgo=\x07');
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(c.prompt()).toContain(getLabel('manager.answerPrompt', 'en'));
    expect(c.prompt()).not.toContain('Rw0KGgo');
    c.app.stdin.write('ok');
    await waitFor(() => expect(c.prompt()).toContain('ok'));
  } finally {
    c.app.unmount();
    rmSync(c.root, { recursive: true, force: true });
  }
});

it('ends a cleared Director image wait on a terminator arriving in the selection list', async () => {
  const c = mount();
  try {
    await addDirectorQuestion(c, createInquiry({ body: 'Which branch?' }));
    await draft(c, 'draft');
    c.app.stdin.write('\x1b]');
    c.app.stdin.write('1337;File=inline=1;size=8:iVB');
    await new Promise<void>((resolve) => setImmediate(resolve));
    c.app.stdin.write('\x03');
    await waitFor(() => expect(c.prompt()).toContain(getLabel('director.placeholder', 'en')));

    c.app.stdin.write('\x12');
    await waitFor(() => expect(c.app.lastFrame()).toContain(getLabel('manager.selectionTitles.answer', 'en')));
    c.app.stdin.write('ORw0KGgo=\x07');
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(c.app.lastFrame()).not.toContain('Rw0KGgo');

    c.app.stdin.write(ESC);
    await waitFor(() => expect(c.prompt()).toContain(getLabel('director.placeholder', 'en')));
    c.app.stdin.write('next');
    await waitFor(() => expect(c.prompt()).toContain('next'));
    c.app.stdin.write(ENTER);
    await waitFor(() => expect(c.client.commands()).toEqual([{ kind: 'message', text: 'next' }]));
  } finally {
    c.app.unmount();
    rmSync(c.root, { recursive: true, force: true });
  }
});

it('does not attach a cleared Director image when its number was sent before the image existed', async () => {
  const c = mount();
  try {
    await draft(c, '[Image #1]');
    c.app.stdin.write(ENTER);
    await waitFor(() => expect(c.client.commands()).toEqual([{ kind: 'message', text: '[Image #1]' }]));
    c.app.stdin.write('\x16');
    await waitFor(() => expect(c.prompt()).toContain('[Image #1]'));
    c.app.stdin.write('\x03');
    await waitFor(() => expect(c.prompt()).toContain(getLabel('director.placeholder', 'en')));

    await draft(c, 'use [Image #1]');
    c.app.stdin.write(ENTER);
    await waitFor(() => expect(c.client.commands()).toEqual([
      { kind: 'message', text: '[Image #1]' },
      { kind: 'message', text: 'use [Image #1]' },
    ]));
  } finally {
    c.app.unmount();
    rmSync(c.root, { recursive: true, force: true });
  }
});

it('does not attach a cleared Director image when its earlier history line is sent again', async () => {
  const c = mount();
  try {
    await draft(c, '[Image #1]');
    c.app.stdin.write(ENTER);
    await waitFor(() => expect(c.client.commands()).toEqual([{ kind: 'message', text: '[Image #1]' }]));
    c.app.stdin.write('\x16');
    await waitFor(() => expect(c.prompt()).toContain('[Image #1]'));
    c.app.stdin.write('\x03');
    await waitFor(() => expect(c.prompt()).toContain(getLabel('director.placeholder', 'en')));

    c.app.stdin.write(UP);
    await waitFor(() => expect(c.prompt()).toContain('[Image #1]'));
    c.app.stdin.write(ENTER);
    await waitFor(() => expect(c.client.commands()).toEqual([
      { kind: 'message', text: '[Image #1]' },
      { kind: 'message', text: '[Image #1]' },
    ]));
  } finally {
    c.app.unmount();
    rmSync(c.root, { recursive: true, force: true });
  }
});

it('keeps a Director answer free of a cleared image ST terminator with an answer choice selected', async () => {
  const c = mount();
  const data = Buffer.concat([png, Buffer.alloc(240, 0x41)]);
  const encoded = data.toString('base64');
  try {
    await addDirectorQuestion(c, createInquiry({ body: 'Which output format?', options: ['CSV', 'JSON'] }));
    await draft(c, 'draft');
    c.app.stdin.write('\x1b]');
    c.app.stdin.write(`1337;File=inline=1;size=${data.length}:${encoded.slice(0, 20)}`);
    await new Promise<void>((resolve) => setImmediate(resolve));
    c.app.stdin.write('\x03');
    await waitFor(() => expect(c.prompt()).toContain(getLabel('director.placeholder', 'en')));
    await openDirectorAnswer(c);

    c.app.stdin.write(`${encoded.slice(20)}\x1b\\`);
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(c.prompt()).toContain(getLabel('manager.answerPrompt', 'en'));
    expect(c.prompt()).not.toContain('QUFB');
    expect(c.prompt()).not.toContain('\\');
    c.app.stdin.write('\\');
    await waitFor(() => expect(c.prompt()).toContain('\\'));
  } finally {
    c.app.unmount();
    rmSync(c.root, { recursive: true, force: true });
  }
});

it('keeps a Director answer free of a cleared image ST terminator after one typed character', async () => {
  const c = mount();
  const data = Buffer.concat([png, Buffer.alloc(240, 0x41)]);
  const encoded = data.toString('base64');
  try {
    await addDirectorQuestion(c, createInquiry({ body: 'Which output format?', options: ['CSV', 'JSON'] }));
    await draft(c, 'draft');
    c.app.stdin.write('\x1b]');
    c.app.stdin.write(`1337;File=inline=1;size=${data.length}:${encoded.slice(0, 20)}`);
    await new Promise<void>((resolve) => setImmediate(resolve));
    c.app.stdin.write('\x03');
    await waitFor(() => expect(c.prompt()).toContain(getLabel('director.placeholder', 'en')));
    await openDirectorAnswer(c);
    c.app.stdin.write('a');
    await waitFor(() => expect(c.prompt()).toContain('a'));

    c.app.stdin.write(`${encoded.slice(20)}\x1b\\`);
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(c.prompt()).toContain('a');
    expect(c.prompt()).not.toContain('QUFB');
    expect(c.prompt()).not.toContain('\\');
    c.app.stdin.write('\\');
    await waitFor(() => expect(c.prompt()).toContain('a\\'));
  } finally {
    c.app.unmount();
    rmSync(c.root, { recursive: true, force: true });
  }
});

it.each([
  { label: 'the daemon rejects it', failure: 'rejected' },
  { label: 'its skill cannot be read', failure: 'skill' },
  { label: 'its image cannot be re-prepared after a reconnect', failure: 'reprepare' },
] as const)('does not attach a cleared Director image to a later message when $label', async ({ failure }) => {
  const c = mount();
  try {
    let submits = 0;
    if (failure === 'rejected') {
      const message = getLabel('manager.conversation.queue_full', 'en');
      c.app.stdin.write('\x16');
      await waitFor(() => expect(c.prompt()).toContain(image.placeholder));
      c.client.submit.mockResolvedValueOnce({ kind: 'error', code: 'queue_full', message });
      c.app.stdin.write(ENTER);
      await waitFor(() => expect(c.app.lastFrame()!.replace(/\s+/gu, '')).toContain(message.replace(/\s+/gu, '')));
      submits = 1;
    } else if (failure === 'skill') {
      await draft(c, '/skill:claude:no-such-skill-for-image');
      c.app.stdin.write(' ');
      c.app.stdin.write('\x16');
      await waitFor(() => expect(c.prompt()).toContain(image.placeholder));
      c.app.stdin.write(ENTER);
      await waitFor(() => expect(c.app.lastFrame()!.replace(/\s+/gu, '')).toContain('no-such-skill-for-image'));
    } else {
      c.app.stdin.write('\x16');
      await waitFor(() => expect(c.prompt()).toContain(image.placeholder));
      c.client.change({ connection: 'disconnected' });
      c.client.change({ connection: 'connected', readStatus: 'complete' });
      c.client.prepareImage.mockRejectedValueOnce(new Error('Image preparation unavailable'));
      c.app.stdin.write(ENTER);
      await waitFor(() => expect(c.app.lastFrame()!.replace(/\s+/gu, '')).toContain('Imagepreparationunavailable'));
    }
    expect(c.client.submit).toHaveBeenCalledTimes(submits);

    await draft(c, `draft ${image.placeholder}`);
    c.app.stdin.write('\x03');
    await waitFor(() => expect(c.prompt()).toContain(getLabel('director.placeholder', 'en')));

    await draft(c, `use ${image.placeholder}`);
    c.app.stdin.write(ENTER);
    await waitFor(() => expect(c.client.submit).toHaveBeenCalledTimes(submits + 1));
    expect(c.client.commands().at(-1)).toEqual({ kind: 'message', text: `use ${image.placeholder}` });
    if (failure === 'reprepare') expect(c.client.prepareImage).toHaveBeenCalledTimes(2);
  } finally {
    c.app.unmount();
    rmSync(c.root, { recursive: true, force: true });
  }
});
