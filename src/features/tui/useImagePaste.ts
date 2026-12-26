/**
 * Image-paste wiring shared by every editing view.
 *
 * Both gestures the readline editor offers have to work the same way wherever
 * the user types: Ctrl+V reads the clipboard, and a terminal that pastes a
 * screenshot writes an OSC 1337 sequence which arrives split across key events.
 * Each save is async and writes a temp file the caller deletes on teardown, so
 * every one of them joins the view's pending work.
 */

import { useStdin, type Key } from 'ink';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { getLabel } from '../../shared/i18n/index.js';
import type { PastedImage } from '../interactive/inlineImagePaste.js';
import { toSingleLineText } from './displayText.js';
import {
  carryImagePasteInput,
  consumeImagePasteInput,
  createImagePasteBuffer,
  discardImagePasteInput,
  resumeImagePasteInput,
  resumeImagePasteInputForView,
  type ImagePasteBuffer,
} from './imagePasteInput.js';

/** Async work a view must drain before it hands control back. */
export interface PendingWork {
  readonly controller: AbortController;
  readonly completion: Promise<void>;
}

/** Waits out the work the set holds right now and takes it off the set. */
async function settlePendingWork(pending: Set<PendingWork>): Promise<void> {
  const settling = [...pending];
  await Promise.all(settling.map((work) => work.completion));
  for (const work of settling) {
    pending.delete(work);
  }
}

/**
 * Waits for everything a view still has running, letting it finish.
 *
 * A capture that lands while the user is pressing Enter still belongs to the
 * text being submitted, so the exit that reads the draft waits rather than
 * cutting the capture short. Looping, because work that finishes can start more
 * of it — inserting a placeholder is itself a state change.
 */
export async function awaitPendingWork(pending: Set<PendingWork>): Promise<void> {
  while (pending.size > 0) {
    await settlePendingWork(pending);
  }
}

/**
 * Stops everything a view still has running and waits for it to settle.
 *
 * This is the exit that does not want what is in flight: an interrupt, or a
 * decision that ends the run. Each piece of work owns state the caller cleans up
 * afterwards, so leaving one running would resurrect a temp file or leave a
 * provider call talking to a view that is gone.
 */
export async function drainPendingWork(pending: Set<PendingWork>): Promise<void> {
  while (pending.size > 0) {
    for (const work of pending) {
      work.controller.abort();
    }
    await settlePendingWork(pending);
  }
}

export interface ImagePasteSink {
  pasteClipboardImage(abortSignal: AbortSignal): Promise<string>;
  saveInlineImage(image: PastedImage): Promise<string>;
  /** Refuse further images: the run ended and its temp files are being cleaned up. */
  sealImages(): void;
}

export interface ImagePasteInput {
  readonly sink: ImagePasteSink;
  readonly rejectInvalidImages?: boolean;
  readonly lang: 'en' | 'ja';
  readonly insertAtCaret: (text: string) => void;
  readonly setNotice: (message: string | null) => void;
  readonly track: (work: PendingWork) => void;
  /** True once the view stopped accepting state changes. */
  readonly isStopped: () => boolean;
  /** Told the placeholder of an image whose save finished after its draft was cleared. */
  readonly onClearedImageSaved?: (placeholder: string) => void;
}

export interface ImagePasteHandlers {
  /** True when the event belonged to a paste and needs no further key handling. */
  readonly routeInput: (input: string, key: Key) => boolean;
  /** Release an incomplete inline-image prefix before another text event. */
  readonly flushPending: () => void;
  /** Ctrl+V: read the clipboard image and insert its placeholder. */
  readonly captureClipboard: () => void;
  /** Drop delayed insertions and discard an interrupted image payload until it ends. */
  readonly discardPendingInserts: (unread?: readonly string[]) => void;
  /** `readClearedImageRest` for the times this view takes no images. */
  readonly discardClearedRest: (input: string, key: Key) => string | null;
}

/**
 * The images a terminal is still sending, by its input stream. A view can close
 * while the rest of an image it cleared is on its way, so the state belongs to
 * the terminal and every view that reads it shares it.
 */
const imagePasteBuffers = new WeakMap<object, { current: ImagePasteBuffer }>();

function useImagePasteBuffer(): { current: ImagePasteBuffer } {
  const { stdin } = useStdin();
  const known = imagePasteBuffers.get(stdin);
  const buffer = known ?? { current: createImagePasteBuffer() };
  if (known === undefined) imagePasteBuffers.set(stdin, buffer);
  useEffect(() => () => {
    buffer.current = carryImagePasteInput(buffer.current);
  }, [buffer]);
  return buffer;
}

/**
 * For input that takes no images: drops the rest of a cleared image and returns
 * the text after it, or null for any other event.
 */
function readClearedImageRest(bufferRef: { current: ImagePasteBuffer }, input: string, key: Key): string | null {
  const buffer = resumeImagePasteInputForView(bufferRef.current);
  // A lone opener starts no image here.
  if (buffer.resumed !== true) return null;
  if (input === ']' || (key.ctrl && input === 'g')) {
    bufferRef.current = resumeImagePasteInput(buffer);
    return null;
  }
  if (key.ctrl || key.meta || input === '') return null;
  const read = consumeImagePasteInput(buffer, input);
  bufferRef.current = read.buffer;
  if (read.outcome.kind === 'none') return null;
  return read.outcome.kind === 'passthrough' ? read.outcome.text : '';
}

/** `readClearedImageRest` for a screen that takes no images at all. */
export interface ClearedImageRest {
  readonly read: (input: string, key: Key) => string | null;
  /** Input that bypassed `read`, such as a paste: the last event is no longer image data. */
  readonly recordTypedInput: () => void;
}

export function useClearedImageRest(): ClearedImageRest {
  const bufferRef = useImagePasteBuffer();
  const read = useCallback((input: string, key: Key) => readClearedImageRest(bufferRef, input, key), [bufferRef]);
  const recordTypedInput = useCallback(() => {
    bufferRef.current = resumeImagePasteInput(bufferRef.current);
  }, [bufferRef]);
  return useMemo(() => ({ read, recordTypedInput }), [read, recordTypedInput]);
}

export function useImagePaste({
  sink,
  lang,
  insertAtCaret,
  setNotice,
  track,
  isStopped,
  onClearedImageSaved,
  rejectInvalidImages = false,
}: ImagePasteInput): ImagePasteHandlers {
  const bufferRef = useImagePasteBuffer();
  const discardClearedRest = useCallback(
    (input: string, key: Key) => readClearedImageRest(bufferRef, input, key),
    [bufferRef],
  );
  const insertGenerationRef = useRef(0);

  const reportFailure = useCallback((error: unknown): void => {
    const cause = error instanceof Error ? error.message : String(error);
    setNotice(toSingleLineText(`${getLabel('tui.errors.imagePasteFailed', lang)} ${cause}`));
  }, [lang, setNotice]);

  const savePlaceholder = useCallback((
    save: (abortSignal: AbortSignal) => Promise<string>,
    /** Bytes that followed the sequence inside the same event. */
    trailing: string,
  ): void => {
    const controller = new AbortController();
    const generation = insertGenerationRef.current;
    const completion = (async (): Promise<void> => {
      try {
        const placeholder = await save(controller.signal);
        if (insertGenerationRef.current !== generation) {
          onClearedImageSaved?.(placeholder);
          return;
        }
        if (isStopped()) {
          return;
        }
        setNotice(null);
        insertAtCaret(`${placeholder}${trailing}`);
      } catch (error) {
        // The run aborts its own captures on the way out, and the view can still
        // be taking state changes at that moment: a capture the user themselves
        // ended must not come back as a red failure line.
        if (isStopped() || controller.signal.aborted || insertGenerationRef.current !== generation) {
          return;
        }
        if (rejectInvalidImages && trailing !== '') insertAtCaret(trailing);
        reportFailure(error);
      }
    })();
    track({ controller, completion });
  }, [insertAtCaret, isStopped, onClearedImageSaved, reportFailure, setNotice, track, rejectInvalidImages]);

  const captureClipboard = useCallback((): void => {
    savePlaceholder((abortSignal) => sink.pasteClipboardImage(abortSignal), '');
  }, [savePlaceholder, sink]);

  const discardPendingInserts = useCallback((unread: readonly string[] = []): void => {
    insertGenerationRef.current += 1;
    for (const text of unread) {
      bufferRef.current = consumeImagePasteInput(bufferRef.current, text, rejectInvalidImages).buffer;
    }
    bufferRef.current = discardImagePasteInput(bufferRef.current);
  }, [rejectInvalidImages]);

  const flushPending = useCallback((): void => {
    const read = consumeImagePasteInput(bufferRef.current, '', rejectInvalidImages);
    bufferRef.current = read.buffer;
    if (read.outcome.kind === 'passthrough') {
      insertAtCaret(read.outcome.text);
    }
    bufferRef.current = resumeImagePasteInput(bufferRef.current);
  }, [insertAtCaret, rejectInvalidImages]);

  const routeInput = useCallback((input: string, key: Key): boolean => {
    // A control or meta chord reports a letter that was never typed, so the
    // buffer is fed nothing and releases whatever it holds before the chord runs.
    const text = key.ctrl || key.meta ? '' : input;
    const read = consumeImagePasteInput(bufferRef.current, text, rejectInvalidImages);
    // Ctrl+G and a terminating BEL on its own are the same event. Either way what
    // comes next is read as typed input, while a rest that still arrives is dropped.
    bufferRef.current = key.ctrl && input === 'g' ? resumeImagePasteInput(read.buffer) : read.buffer;

    switch (read.outcome.kind) {
      case 'none':
        return false;
      case 'pending':
        return true;
      case 'error':
        reportFailure(new Error('Invalid or oversized pasted image.'));
        if (read.outcome.rest !== '') insertAtCaret(read.outcome.rest);
        return read.outcome.consumed ?? true;
      case 'image': {
        const { image, rest } = read.outcome;
        savePlaceholder(() => sink.saveInlineImage(image), rest);
        return true;
      }
      case 'passthrough':
        insertAtCaret(read.outcome.text);
        // An event that only ended the hold still needs its own key handling.
        return read.outcome.consumed;
    }
  }, [insertAtCaret, savePlaceholder, sink, rejectInvalidImages, reportFailure]);

  return { routeInput, flushPending, captureClipboard, discardPendingInserts, discardClearedRest };
}
