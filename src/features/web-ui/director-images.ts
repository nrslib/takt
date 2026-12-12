import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { ensureImageDirectory } from '../../infra/conversations/imageAttachments.js';
import { writeNewPrivateFile } from '../../infra/daemon/privateFile.js';
import { MAX_INLINE_IMAGE_BYTES, validatePastedImage, type PastedImage } from '../interactive/inlineImagePaste.js';
import type { ConversationIpcClient } from '../manager/conversationIpcClient.js';
import type { ConversationCommand } from '../manager/conversationPort.js';

export type DirectorMessageCommand = Extract<ConversationCommand, { kind: 'message' }>;
export type DirectorImageDelivery = { kind: 'prepare'; images: readonly PastedImage[] }
  | { kind: 'replay'; command: DirectorMessageCommand };

export function decodeDirectorImages(encoded: readonly string[]): PastedImage[] {
  let size = 0;
  return encoded.map((value) => {
    const bytes = Buffer.from(value, 'base64');
    if (bytes.toString('base64') !== value) throw new Error('画像データを読み取れません。');
    size += bytes.byteLength;
    if (size > MAX_INLINE_IMAGE_BYTES) throw new Error('添付する画像は合計10 MiB以内にしてください。');
    try {
      return validatePastedImage(bytes);
    } catch {
      throw new Error('PNG、JPEG、GIF、WebPの画像を貼り付けてください。');
    }
  });
}

export async function prepareDirectorImages(client: ConversationIpcClient, command: DirectorMessageCommand,
  images: readonly PastedImage[]): Promise<DirectorMessageCommand> {
  const root = await client.getImageDirectory();
  const directory = await ensureImageDirectory(root, ['.takt', 'tmp', 'images']);
  const prepared = [];
  for (const { data } of images) {
    const path = join(directory, `web-${randomUUID()}`);
    await writeNewPrivateFile(path, data);
    try {
      prepared.push(await client.prepareImage(path));
    } finally {
      await rm(path, { force: true });
    }
  }
  const placeholders = prepared.map(({ placeholder }) => placeholder).join(' ');
  const separator = command.text === '' || command.text.endsWith('\n\n') ? '' : '\n\n';
  return { ...command, text: `${command.text}${separator}${placeholders}`,
    imageAttachmentIds: prepared.map(({ id }) => id) };
}
