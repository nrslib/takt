/**
 * Inline-image paste reassembly for the Ink TUI.
 *
 * A terminal that pastes a screenshot writes an OSC 1337 sequence onto stdin.
 * Ink splits stdin at every ESC and drops the ESC from the event it resolves, so
 * a real sequence arrives as `"]"` on its own followed by `"1337;File=…"`, while
 * the same characters typed or pasted as literal text arrive as a single event
 * (measured on Ink 7.1.1). That event boundary is the only signal left once the
 * ESC is gone, so holding starts **only** at a lone `"]"` — literal text is never
 * mistaken for a paste and swallowed.
 *
 * The module stays free of React, Ink and IO so the rules can be pinned down
 * without a terminal attached, and every function returns fresh state.
 */

import {
  MAX_PENDING_INLINE_IMAGE_CHARS,
  OSC_IMAGE_PREFIX,
  parseInlineImageSequence,
  type PastedImage,
} from '../interactive/inlineImagePaste.js';

/** The lone event a stripped ESC leaves behind at the start of an OSC. */
const OSC_OPENER_EVENT = OSC_IMAGE_PREFIX.slice(1, 2);
/** `OSC_IMAGE_PREFIX` in the shape `useInput` reports it: Ink removed the ESC. */
const INLINE_IMAGE_MARKER = OSC_IMAGE_PREFIX.slice(1);
const STRIPPED_ESCAPE_LENGTH = OSC_IMAGE_PREFIX.length - INLINE_IMAGE_MARKER.length;

export type ImagePasteOutcome =
  /** Nothing image-related; the caller handles the event as a normal key. */
  | { readonly kind: 'none' }
  /** The held bytes may still become an image; the caller swallows the event. */
  | { readonly kind: 'pending' }
  /** A complete inline image, plus the bytes that followed it in the event. */
  | { readonly kind: 'image'; readonly image: PastedImage; readonly rest: string }
  | { readonly kind: 'error'; readonly rest: string; readonly consumed?: boolean }
  /**
   * Held bytes that are not an image after all; the caller types them.
   * `consumed` is false when the event that ended the hold was not part of the
   * released text — the caller must still run its own handling for that key.
   */
  | { readonly kind: 'passthrough'; readonly text: string; readonly consumed: boolean };

export interface ImagePasteBuffer {
  /** Bytes withheld from the editor because they may still open an image. */
  readonly held: string;
  /** Prefix of `held` that belonged to the draft Ctrl+C cleared. */
  readonly clearedPrefix?: number;
  /** Malformed image data is being discarded until its terminator. */
  readonly discarding?: boolean;
  /**
   * The cleared draft's interrupted image payload is being discarded until its
   * terminator. Unlike `discarding`, input outside the image data alphabet ends
   * this state so the user can type again.
   */
  readonly clearing?: boolean;
  /**
   * The clearing state started before the image header's `:` arrived, so the
   * continuation is recognized by its OSC 1337 parameters, and by a chunk that
   * completes the partial parameter kept in `clearingParam` into a header
   * reaching `:` with base64 data after it, even when it contains spaces or
   * parentheses. It ends once a discarded continuation carries `:`.
   */
  readonly clearingHeader?: boolean;
  /**
   * Header parameter already received before the next `;` or `:`. Once it
   * exceeds `MAX_PENDING_INLINE_IMAGE_CHARS`, the mid-header state is dropped
   * and only the plain clearing state remains.
   */
  readonly clearingParam?: string;
}

export interface ImagePasteResult {
  readonly buffer: ImagePasteBuffer;
  readonly outcome: ImagePasteOutcome;
}

export function createImagePasteBuffer(): ImagePasteBuffer {
  return { held: '' };
}

function headerParamAfter(text: string): string {
  return text.slice(text.lastIndexOf(';') + 1);
}

function clearingHeaderBuffer(param: string): ImagePasteBuffer {
  return param === ''
    ? { held: '', clearing: true, clearingHeader: true }
    : { held: '', clearing: true, clearingHeader: true, clearingParam: param };
}

/**
 * Drops the draft and discards an interrupted image payload until its
 * terminator. A hold that has only reached the image marker is remembered as a
 * mid-header discard, keeping the parameter being written after the last `;`
 * (up to `MAX_PENDING_INLINE_IMAGE_CHARS`), so its continuation is still
 * recognized; another Ctrl+C keeps that parameter and an existing malformed
 * image discard becomes resumable so Ctrl+C never traps input.
 */
export function discardImagePasteInput(buffer: ImagePasteBuffer): ImagePasteBuffer {
  if (buffer.clearingHeader === true) {
    return clearingHeaderBuffer(buffer.clearingParam ?? '');
  }
  if (buffer.discarding || buffer.clearing) {
    return { held: '', clearing: true };
  }
  if (buffer.held.startsWith(INLINE_IMAGE_MARKER)) {
    return buffer.held.includes(':')
      ? { held: '', clearing: true }
      : clearingHeaderBuffer(headerParamAfter(buffer.held.slice(INLINE_IMAGE_MARKER.length)));
  }
  if (buffer.held !== '' && isMarkerPrefix(buffer.held)) {
    return { held: buffer.held, clearedPrefix: buffer.held.length };
  }
  return createImagePasteBuffer();
}

function release(text: string, consumed: boolean): ImagePasteResult {
  return { buffer: createImagePasteBuffer(), outcome: { kind: 'passthrough', text, consumed } };
}

const BELL = '\u0007';

function imageTerminator(text: string, restoreStringTerminator: boolean): number {
  const bell = text.indexOf(BELL);
  const st = restoreStringTerminator ? text.indexOf('\\') : -1;
  return bell < 0 ? st : st < 0 ? bell : Math.min(bell, st);
}

/**
 * Any other control character ends the hold, because none of them can appear
 * inside the sequence — C0 (including Enter's `\r` and Ctrl+J's `\n`), DEL, and
 * the C1 range a terminal can send as single bytes. Their own key handling must
 * still run, which is why such an event is released as unconsumed instead of
 * being swallowed.
 */
function endsHold(text: string): boolean {
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    if (character === BELL) {
      continue;
    }
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

function isMarkerPrefix(text: string): boolean {
  return text.length < INLINE_IMAGE_MARKER.length && INLINE_IMAGE_MARKER.startsWith(text);
}

/**
 * Whether the text, which already carries the `:` separator, can still grow
 * into `key=value;key=value:base64`. Only `name` takes free text.
 */
function isHeaderPrefix(text: string): boolean {
  const separator = text.indexOf(':');
  if (!/^[A-Za-z0-9+/=]*$/u.test(text.slice(separator + 1))) return false;
  const params = text.slice(0, separator).split(';');
  return !endsHold(text) && params.every((param) => param.startsWith('name=')
    || /^[A-Za-z]+=[A-Za-z0-9%.+/=-]*$/u.test(param) || param === '');
}

function hasInlineImageParam(text: string): boolean {
  if (!text.startsWith(INLINE_IMAGE_MARKER)) return false;
  const payload = text.slice(INLINE_IMAGE_MARKER.length);
  const separator = payload.indexOf(':');
  const terminator = imageTerminator(payload, true);
  const headerEnd = separator < 0 ? terminator : terminator < 0 ? separator : Math.min(separator, terminator);
  return payload.slice(0, headerEnd < 0 ? undefined : headerEnd).split(';').includes('inline=1');
}

function continuesImageHeader(payload: string): boolean {
  const separator = payload.indexOf(':');
  const header = separator < 0 ? payload : payload.slice(0, separator);
  const data = separator < 0 ? '' : payload.slice(separator + 1);
  return !endsHold(payload)
    && /(?:^|;)(?:name|size|width|height|preserveAspectRatio|inline)=/u.test(header)
    && /^[A-Za-z0-9+/=]*$/u.test(data);
}

/**
 * Reads one key event against the buffer.
 *
 * `chunk` is the text the event carries; pass an empty string for an event that
 * carries none — a non-printable key or a control chord — because such an event
 * can never extend a held sequence and the held bytes belong back in the editor.
 * An event whose text carries a control character other than the sequence's own
 * terminator (Enter, Ctrl+J) is treated the same way and reported as unconsumed.
 * When the event completes a marker whose start Ctrl+C cleared, only the text up
 * to the image's terminator is checked for them; the text after it is returned.
 *
 * A clearing buffer drops chunks whose payload stays within the image data
 * alphabet (base64 plus `; : % . _ -`, where `%` carries OSC 1337 width and
 * height percentages) until a terminator. While the clear interrupted the image
 * header, chunks that carry an OSC 1337 parameter before `:` followed by base64
 * data (or no `:` yet) are dropped too, as are chunks that complete the partial
 * parameter kept after the last `;` into a header reaching `:` with base64 data
 * after it (at least one character after `:` when the chunk ends there),
 * keeping the header state until a `:` is discarded. The partial parameter is
 * updated while no `:` has arrived and dropped, ending the mid-header state,
 * once it would exceed `MAX_PENDING_INLINE_IMAGE_CHARS`. A chunk with BEL drops
 * through BEL and returns the rest. Any other event is re-evaluated against an
 * empty buffer, so a lone opener starts another image and ordinary input
 * returns to the caller.
 *
 * Never throws: by default malformed or oversized sequences pass through.
 * Manager callers opt into rejecting recognized image payloads instead.
 */
export function consumeImagePasteInput(
  buffer: ImagePasteBuffer,
  chunk: string,
  rejectInvalidImages = false,
): ImagePasteResult {
  const invalid = (text: string): ImagePasteResult => {
    const end = imageTerminator(text, rejectInvalidImages);
    return { buffer: end < 0 ? { held: '', discarding: true } : createImagePasteBuffer(),
      outcome: { kind: 'error', rest: end < 0 ? '' : text.slice(end + 1) } };
  };
  if (buffer.clearing) {
    const end = imageTerminator(chunk, rejectInvalidImages);
    const payload = end < 0 ? chunk : chunk.slice(0, end);
    const position = buffer.clearingParam ?? '';
    const continuesImage = chunk.includes(BELL)
      || (buffer.clearingHeader === true && continuesImageHeader(payload))
      || (buffer.clearingHeader === true && position !== '' && chunk.length > 1
        && (end < 0 ? payload.includes(':') : /:./u.test(payload))
        && isHeaderPrefix(position + payload))
      || (!/[^A-Za-z0-9+/=;:%._-]/u.test(payload) && (end >= 0 || chunk.length > 1));
    if (!continuesImage) {
      return consumeImagePasteInput(createImagePasteBuffer(), chunk, rejectInvalidImages);
    }
    if (end >= 0) return release(chunk.slice(end + 1), true);
    if (buffer.clearingHeader === true && !payload.includes(':')) {
      const param = headerParamAfter(position + payload);
      return {
        buffer: param.length > MAX_PENDING_INLINE_IMAGE_CHARS
          ? { held: '', clearing: true }
          : clearingHeaderBuffer(param),
        outcome: { kind: 'pending' },
      };
    }
    return { buffer: { held: '', clearing: true }, outcome: { kind: 'pending' } };
  }
  if (buffer.discarding) {
    const end = imageTerminator(chunk, rejectInvalidImages);
    if (end >= 0) return release(chunk.slice(end + 1), true);
    if (chunk === '') return { buffer: createImagePasteBuffer(), outcome: { kind: 'none' } };
    return { buffer, outcome: { kind: 'pending' } };
  }
  const clearedPrefix = buffer.clearedPrefix;
  if (clearedPrefix !== undefined) {
    const accumulated = buffer.held + chunk;
    const completesMarker = accumulated.startsWith(INLINE_IMAGE_MARKER);
    const end = completesMarker ? imageTerminator(accumulated, rejectInvalidImages) : -1;
    // Controls after the terminator belong to the text that follows the cleared image.
    if (chunk === '' || endsHold(end < 0 ? chunk : accumulated.slice(0, end))) {
      return release(buffer.held.slice(clearedPrefix), false);
    }
    if (isMarkerPrefix(accumulated)) {
      return { buffer: { held: accumulated, clearedPrefix }, outcome: { kind: 'pending' } };
    }
    if (completesMarker) {
      return end >= 0
        ? release(accumulated.slice(end + 1), true)
        : { buffer: discardImagePasteInput({ held: accumulated }), outcome: { kind: 'pending' } };
    }
    const remainder = accumulated.slice(clearedPrefix);
    const result = consumeImagePasteInput(createImagePasteBuffer(), remainder, rejectInvalidImages);
    return result.outcome.kind === 'none' ? release(remainder, true) : result;
  }
  if (buffer.held === '') {
    // Only the lone opener starts a hold; anything else is ordinary input.
    return chunk === OSC_OPENER_EVENT
      ? { buffer: { held: chunk }, outcome: { kind: 'pending' } }
      : { buffer, outcome: { kind: 'none' } };
  }

  const accumulated = buffer.held + chunk;
  if (chunk === '' || endsHold(chunk)) {
    if (rejectInvalidImages && hasInlineImageParam(accumulated)) {
      const end = imageTerminator(accumulated, true);
      // Controls after a complete image belong to its trailing text, not its payload.
      if (end < 0 || endsHold(accumulated.slice(0, end))) {
        return { buffer: end < 0 && chunk !== '' ? { held: '', discarding: true } : createImagePasteBuffer(), outcome: { kind: 'error',
          rest: end < 0 ? '' : accumulated.slice(end + 1), consumed: chunk.length > 0 } };
      }
    } else return release(buffer.held, false);
  }
  if (accumulated.length > MAX_PENDING_INLINE_IMAGE_CHARS) {
    if (rejectInvalidImages && hasInlineImageParam(accumulated)) return invalid(accumulated);
    return release(accumulated, true);
  }
  if (isMarkerPrefix(accumulated)) {
    return { buffer: { held: accumulated }, outcome: { kind: 'pending' } };
  }
  if (!accumulated.startsWith(INLINE_IMAGE_MARKER)) {
    return release(accumulated, true);
  }

  // Ink strips both OSC escapes. Only manager's recognized OSC context restores
  // ST; ordinary TUI input keeps its existing classification.
  const end = imageTerminator(accumulated, rejectInvalidImages);
  const restoreST = end >= 0 && accumulated[end] === '\\';
  const normalized = restoreST ? accumulated.slice(0, end) + '\x1b' + accumulated.slice(end) : accumulated;
  const sequence = OSC_IMAGE_PREFIX + normalized.slice(INLINE_IMAGE_MARKER.length);
  let parsed: ReturnType<typeof parseInlineImageSequence>;
  try {
    parsed = parseInlineImageSequence(sequence, 0);
  } catch {
    return rejectInvalidImages ? invalid(accumulated) : release(accumulated, true);
  }

  if (parsed.status === 'incomplete') {
    return { buffer: { held: accumulated }, outcome: { kind: 'pending' } };
  }
  if (parsed.status === 'passthrough') {
    return rejectInvalidImages && hasInlineImageParam(accumulated) ? invalid(accumulated) : release(accumulated, true);
  }

  return {
    buffer: createImagePasteBuffer(),
    outcome: {
      kind: 'image',
      image: parsed.image,
      rest: accumulated.slice(parsed.sequenceEnd - STRIPPED_ESCAPE_LENGTH - (restoreST ? 1 : 0)),
    },
  };
}
