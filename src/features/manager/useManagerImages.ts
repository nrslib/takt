import { useEffect, useRef } from 'react';
import { ensureImageDirectory } from '../../infra/conversations/imageAttachments.js';
import type { ConversationIpcClient } from './conversationIpcClient.js';
import { createClipboardImagePasteHandler, createImagePasteHandler, createSessionImageAttachmentStore,
  cleanupImageAttachmentStore, type ImageAttachmentStore } from '../interactive/imageAttachments.js';
import { awaitPendingWork, drainPendingWork, useImagePaste, type PendingWork } from '../tui/useImagePaste.js';
import { resolveReferencedImageAttachments } from '../../shared/utils/imageAttachmentReferences.js';
import type { ManagerImageAttachmentReference, StoredImageAttachment } from '../../shared/types/image-attachments.js';

export interface ImageSelection {
  /** Call when the submission's turn to be sent comes. */
  resolve(): Promise<{ text: string; ids: string[] }>;
  /** The submission was accepted: it holds its images for good. */
  accept(): void;
  /** The submission is over: unless it was accepted, it no longer holds its images. */
  release(): void;
}

export function useManagerImages(input: {
  lang: 'ja' | 'en'; enabled: boolean; connection: 'connecting' | 'connected' | 'disconnected';
  /** The conversation draft kept behind an answer or a question discussion; empty while it is being edited. */
  keptDraft: string;
  client: Pick<ConversationIpcClient, 'prepareImage' | 'getImageDirectory' | 'subscribe' | 'getSnapshot'>;
  insert(text: string): void; notice(message: string | null): void;
}) {
  const stores = useRef(new Map<string, Promise<ImageAttachmentStore>>());
  const ownedStores = useRef(new Set<ImageAttachmentStore>());
  const latest = useRef(input);
  latest.current = input;
  const stopped = useRef(false);
  const stopping = useRef<Promise<void> | undefined>(undefined);
  const pending = useRef(new Set<PendingWork>());
  /** The part of `pending` that new input waits for; clearing the draft releases it. */
  const blocking = useRef(new Set<PendingWork>());
  /** The input that waits for `blocking`, by the text the image reader would have read. */
  const deferred = useRef(new Set<{ readonly text: string }>());
  const draftGeneration = useRef(0);
  const epoch = useRef(0);
  const previousConnection = useRef(input.connection);
  const observeConnection = (connection: typeof input.connection): void => {
    if (previousConnection.current === 'connected' && connection !== 'connected') epoch.current++;
    previousConnection.current = connection;
  };
  observeConnection(input.connection);
  useEffect(() => input.client.subscribe(() => observeConnection(input.client.getSnapshot().connection)), [input.client]);
  const images = useRef(new Map<string, { image: ManagerImageAttachmentReference; source: StoredImageAttachment; epoch: number;
    /** The kept draft already named this number when the image arrived, so it does not mean this image. */
    keptDraftOlder: boolean; withdrawn?: boolean;
    /** How many submissions, waiting or accepted, carry this image: clearing a draft withdraws only an image none does. */
    holds: number }>());
  const getStore = async (client: typeof input.client): Promise<ImageAttachmentStore> => {
    const root = await client.getImageDirectory();
    if (stopped.current) throw new Error('Image input stopped');
    let initializing = stores.current.get(root);
    if (initializing === undefined) {
      initializing = ensureImageDirectory(root, ['.takt', 'tmp', 'images']).then(() => {
        if (stopped.current) throw new Error('Image input stopped');
        const store = createSessionImageAttachmentStore(root);
        ownedStores.current.add(store);
        return store;
      });
      stores.current.set(root, initializing);
      void initializing.catch(() => { stores.current.delete(root); });
    } else {
      await ensureImageDirectory(root, ['.takt', 'tmp', 'images']);
    }
    const store = await initializing;
    if (stopped.current) throw new Error('Image input stopped');
    return store;
  };
  const prepare = async (store: ImageAttachmentStore, client: typeof input.client, placeholder: string, generation: number): Promise<string> => {
    const source = store.listAttachments().find((image) => image.placeholder === placeholder);
    if (source === undefined) throw new Error('Missing pasted image');
    const image = await client.prepareImage(source.tempPath);
    if (!stopped.current && draftGeneration.current === generation) {
      images.current.set(image.placeholder, { image, source, epoch: epoch.current,
        keptDraftOlder: latest.current.keptDraft.includes(image.placeholder), holds: 0 });
    }
    return image.placeholder;
  };
  const sealImages = (): void => { for (const store of ownedStores.current) store.seal(); };
  const pasteHandlers = useImagePaste({ lang: input.lang, rejectInvalidImages: true,
    sink: {
      async pasteClipboardImage(signal) {
        const client = latest.current.client;
        const generation = draftGeneration.current;
        const store = await getStore(client);
        return prepare(store, client, await createClipboardImagePasteHandler(store)(signal), generation);
      },
      async saveInlineImage(image) {
        const client = latest.current.client;
        const generation = draftGeneration.current;
        const store = await getStore(client);
        return prepare(store, client, await createImagePasteHandler(store)(image), generation);
      },
      sealImages,
    },
    insertAtCaret: (text) => { if (!stopped.current && latest.current.enabled) latest.current.insert(text); },
    setNotice: (message) => { if (!stopped.current) latest.current.notice(message); },
    track(work) {
      pending.current.add(work);
      blocking.current.add(work);
      void work.completion.finally(() => {
        pending.current.delete(work);
        blocking.current.delete(work);
      });
    },
    isStopped: () => stopped.current || !latest.current.enabled,
  });
  const stop = (): Promise<void> => {
    stopped.current = true;
    sealImages();
    stopping.current ??= drainPendingWork(pending.current).then(async () => {
      await Promise.allSettled([...stores.current.values()]);
      for (const store of ownedStores.current) cleanupImageAttachmentStore(store);
      ownedStores.current.clear();
      stores.current.clear();
    });
    return stopping.current;
  };
  useEffect(() => () => { void stop(); }, []);
  return {
    paste: pasteHandlers,
    hasPending: () => blocking.current.size > 0,
    defer(action: () => void, text = '') {
      const generation = draftGeneration.current;
      const entry = { text };
      deferred.current.add(entry);
      void awaitPendingWork(blocking.current).then(() => {
        deferred.current.delete(entry);
        if (!stopped.current && draftGeneration.current === generation) action();
      });
    },
    /** Drops a cleared draft's late image insert and the input that waited for it, and withdraws the images it names. */
    clearDraft(text: string): void {
      pasteHandlers.discardPendingInserts([...deferred.current].map(({ text: unread }) => unread));
      deferred.current.clear();
      draftGeneration.current += 1;
      blocking.current.clear();
      // One image can go by several numbers after a reconnect.
      const named = (draft: string) => [...images.current].filter(([placeholder]) => draft.includes(placeholder)).map(([, entry]) => entry);
      const kept = new Set(named(latest.current.keptDraft).filter((entry) => !entry.keptDraftOlder));
      for (const entry of named(text)) if (entry.holds === 0 && !kept.has(entry)) entry.withdrawn = true;
    },
    /** Fixes the images a submission names and holds them for it. */
    select(text: string): ImageSelection {
      const selected = new Map([...images.current].filter(([placeholder, entry]) => text.includes(placeholder)
        && entry.withdrawn !== true));
      for (const entry of selected.values()) entry.holds += 1;
      let settled = false;
      const resolve = async (): Promise<{ text: string; ids: string[] }> => {
        const referenced = resolveReferencedImageAttachments(text, [...selected].map(([placeholder, { source }]) => ({ ...source, placeholder })));
        const replacements = new Map<string, string>();
        const ids = new Set<string>();
        for (const { placeholder } of referenced) {
          const entry = selected.get(placeholder)!;
          if (entry.epoch !== epoch.current) {
            entry.image = await latest.current.client.prepareImage(entry.source.tempPath);
            entry.epoch = epoch.current;
            images.current.set(entry.image.placeholder, entry);
          }
          replacements.set(placeholder, entry.image.placeholder);
          ids.add(entry.image.id);
        }
        return { text: text.replace(/\[Image #\d+\]/gu, (placeholder) => replacements.get(placeholder) ?? placeholder), ids: [...ids] };
      };
      return {
        resolve,
        accept: () => { settled = true; },
        release: () => {
          if (settled) return;
          settled = true;
          for (const entry of selected.values()) entry.holds -= 1;
        },
      };
    },
    stop,
  };
}
