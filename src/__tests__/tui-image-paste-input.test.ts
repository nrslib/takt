/**
 * Ink strips the ESC that opens an OSC sequence and splits stdin at it, so a
 * real inline-image paste arrives as `"]"` on its own followed by the payload,
 * while the same characters pasted as literal text arrive in one event
 * (measured on Ink 7.1.1 through a PTY). These pin that discrimination down.
 */

import { describe, expect, it } from 'vitest';
import {
  carryImagePasteInput,
  consumeImagePasteInput,
  createImagePasteBuffer,
  discardImagePasteInput,
  MAX_HEADER_PARAM_CHARS,
  resumeImagePasteInputForView,
  type ImagePasteBuffer,
  type ImagePasteOutcome,
} from '../features/tui/imagePasteInput.js';
import { MAX_PENDING_INLINE_IMAGE_CHARS } from '../features/interactive/inlineImagePaste.js';

/** The parser validates the magic bytes, so the fixture is a real PNG header. */
const IMAGE_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('payload'),
]);
const IMAGE_NAME = Buffer.from('shot.png').toString('base64');
/** What the terminal writes, minus the ESC Ink removes. `size` is the decoded length. */
const IMAGE_PAYLOAD = `1337;File=inline=1;name=${IMAGE_NAME};size=${IMAGE_BYTES.length}:${IMAGE_BYTES.toString('base64')}\x07`;
const OPENER = ']';

function describeOutcome(outcome: ImagePasteOutcome): string {
  switch (outcome.kind) {
    case 'error':
      return `error(rest=${outcome.rest})`;
    case 'none':
      return 'none';
    case 'pending':
      return 'pending';
    case 'image':
      return `image(${outcome.image.mimeType},rest=${outcome.rest})`;
    case 'passthrough':
      return `passthrough(${outcome.text}${outcome.consumed ? '' : ',key-free'})`;
  }
}

/** Feeds the events in order and reports what each one produced. */
function feed(events: readonly string[]): {
  readonly steps: string[];
  readonly outcomes: ImagePasteOutcome[];
  readonly buffer: ImagePasteBuffer;
} {
  let buffer = createImagePasteBuffer();
  const steps: string[] = [];
  const outcomes: ImagePasteOutcome[] = [];
  for (const event of events) {
    const read = consumeImagePasteInput(buffer, event);
    buffer = read.buffer;
    steps.push(describeOutcome(read.outcome));
    outcomes.push(read.outcome);
  }
  return { steps, outcomes, buffer };
}

describe('inline image paste reassembly', () => {
  it('should read the image from the two events Ink emits for a real paste', () => {
    const { steps, outcomes } = feed([OPENER, IMAGE_PAYLOAD]);

    expect(steps[0]).toBe('pending');
    expect(steps[1]).toBe('image(image/png,rest=)');
    const last = outcomes[1];
    expect(last?.kind === 'image' && last.image.mimeType).toBe('image/png');
    expect(last?.kind === 'image' && last.image.data.equals(IMAGE_BYTES)).toBe(true);
  });

  it('should read an image whose payload is split across several events', () => {
    const half = Math.floor(IMAGE_PAYLOAD.length / 2);
    const { steps } = feed([OPENER, IMAGE_PAYLOAD.slice(0, half), IMAGE_PAYLOAD.slice(half)]);

    expect(steps).toEqual(['pending', 'pending', 'image(image/png,rest=)']);
  });

  it('should surface bytes that followed the sequence in the same event', () => {
    const { outcomes } = feed([OPENER, `${IMAGE_PAYLOAD}tail`]);

    const last = outcomes[1];
    expect(last?.kind === 'image' && last.rest).toBe('tail');
  });

  it('should treat the same characters pasted as literal text as ordinary input', () => {
    // No ESC, so Ink delivers one event — it must not be eaten as a paste.
    const { steps } = feed([`]${IMAGE_PAYLOAD}`]);

    expect(steps).toEqual(['none']);
  });

  it('should give back a lone bracket that turned out to be ordinary text', () => {
    const { steps } = feed([OPENER, 'x']);

    expect(steps).toEqual(['pending', 'passthrough(]x)']);
  });

  it('should give back the held bytes when the next event carries no text', () => {
    const { steps } = feed([OPENER, '']);

    expect(steps).toEqual(['pending', 'passthrough(],key-free)']);
  });

  it.each([
    ['Enter', '\r'],
    ['Ctrl+J', '\n'],
    ['Tab', '\t'],
    ['DEL', '\x7f'],
    ['a C1 control byte', '\u009b'],
    ['a C1 string terminator', '\u009c'],
  ])('should hand %s back to the caller and restore the held opener', (_label, key) => {
    const { steps, outcomes } = feed([OPENER, key]);

    // The opener is typed after all, and the key still needs its own handling.
    expect(steps).toEqual(['pending', 'passthrough(],key-free)']);
    const released = outcomes[1];
    expect(released?.kind === 'passthrough' && released.text).toBe(OPENER);
    expect(released?.kind === 'passthrough' && released.consumed).toBe(false);
  });

  it('should report an OSC 1337 sequence that carries no image as ordinary input', () => {
    const notAnImage = '1337;SetMark\x07';
    const { steps } = feed([OPENER, notAnImage]);

    expect(steps).toEqual(['pending', `passthrough(]${notAnImage})`]);
  });

  it('should give back a sequence whose payload is not a supported image', () => {
    const notAnImage = Buffer.from('plain text, not an image');
    const payload = `1337;File=inline=1;name=${IMAGE_NAME};size=${notAnImage.length}:${notAnImage.toString('base64')}\x07`;
    const { steps, buffer } = feed([OPENER, payload]);

    expect(steps[1]).toBe(`passthrough(]${payload})`);
    expect(buffer.held).toBe('');
  });

  it('should give back a sequence that outgrows the pending limit', () => {
    const oversized = `1337;File=inline=1;size=9:${'A'.repeat(MAX_PENDING_INLINE_IMAGE_CHARS)}`;
    const { steps, buffer } = feed([OPENER, oversized]);

    expect(steps[1]).toBe(`passthrough(]${oversized})`);
    expect(buffer.held).toBe('');
  });

  it('rejects interrupted manager image payloads without releasing held base64 into the draft', () => {
    let result = consumeImagePasteInput(createImagePasteBuffer(), OPENER, true);
    result = consumeImagePasteInput(result.buffer, '1337;File=inline=1:AAAA', true);
    expect(result.outcome).toEqual({ kind: 'pending' });
    result = consumeImagePasteInput(result.buffer, '', true);
    expect(result).toEqual({ buffer: { held: '' }, outcome: { kind: 'error', rest: '', consumed: false } });
    expect(consumeImagePasteInput(result.buffer, 'next', true).outcome).toEqual({ kind: 'none' });
  });

  it('preserves multiline trailing text after a valid manager image in the same event', () => {
    const first = consumeImagePasteInput(createImagePasteBuffer(), OPENER, true);
    const result = consumeImagePasteInput(first.buffer, IMAGE_PAYLOAD + 'tail\nend', true);
    expect(result).toEqual({ buffer: { held: '' }, outcome: { kind: 'image',
      image: { mimeType: 'image/png', data: IMAGE_BYTES }, rest: 'tail\nend' } });
  });

  it('rejects a manager image containing a newline without returning its header or payload', () => {
    const first = consumeImagePasteInput(createImagePasteBuffer(), OPENER, true);
    const result = consumeImagePasteInput(first.buffer, '1337;File=inline=1:AAAA\nBBBB\x07tail', true);
    expect(result).toEqual({ buffer: { held: '' }, outcome: { kind: 'error', rest: 'tail', consumed: true } });
  });

  it('reports an invalid manager image without returning its payload and preserves following text', () => {
    const first = consumeImagePasteInput(createImagePasteBuffer(), OPENER, true);
    const payload = `1337;File=inline=1;size=4:${Buffer.from('text').toString('base64')}\x07tail`;
    const result = consumeImagePasteInput(first.buffer, payload, true);
    expect(result).toEqual({ buffer: { held: '' }, outcome: { kind: 'error', rest: 'tail' } });
  });

  it.each(['\x07', '\\'])('rejects a manager inline file without a data separator ending in %j', (terminator) => {
    const first = consumeImagePasteInput(createImagePasteBuffer(), OPENER, true);
    const result = consumeImagePasteInput(first.buffer, `1337;File=inline=1;AAAA${terminator}tail`, true);
    expect(result).toEqual({ buffer: { held: '' }, outcome: { kind: 'error', rest: 'tail' } });
  });

  it('rejects a manager inline file whose terminator directly follows its parameter', () => {
    const first = consumeImagePasteInput(createImagePasteBuffer(), OPENER, true);
    const result = consumeImagePasteInput(first.buffer, '1337;File=inline=1\x07tail', true);
    expect(result).toEqual({ buffer: { held: '' }, outcome: { kind: 'error', rest: 'tail' } });
  });

  it('rejects a manager inline file whose data separator never arrives across events', () => {
    let result = consumeImagePasteInput(createImagePasteBuffer(), OPENER, true);
    result = consumeImagePasteInput(result.buffer, '1337;File=inline=1;AAAA', true);
    expect(result.outcome).toEqual({ kind: 'pending' });
    result = consumeImagePasteInput(result.buffer, '\x07tail', true);
    expect(result).toEqual({ buffer: { held: '' }, outcome: { kind: 'error', rest: 'tail' } });
  });

  it.each(['1337;File=inline=10:AAAA;inline=1\x07tail', '1337;File=inline=10\x07inline=1 tail'])
  ('keeps non-inline OSC data out of the manager image rejection path', (input) => {
    const first = consumeImagePasteInput(createImagePasteBuffer(), OPENER, true);
    const result = consumeImagePasteInput(first.buffer, input, true);
    expect(result).toEqual({ buffer: { held: '' }, outcome: { kind: 'passthrough', text: `]${input}`, consumed: true } });
  });

  it('keeps discarding a malformed manager image across control bytes until its terminator', () => {
    let result = consumeImagePasteInput(createImagePasteBuffer(), OPENER, true);
    result = consumeImagePasteInput(result.buffer, '1337;File=inline=1:AAAA', true);
    result = consumeImagePasteInput(result.buffer, '\nBBBB', true);
    expect(result.outcome).toEqual({ kind: 'error', rest: '', consumed: true });
    expect(result.buffer.discarding).toBe(true);
    result = consumeImagePasteInput(result.buffer, 'CCCC', true);
    expect(result.outcome).toEqual({ kind: 'pending' });
    result = consumeImagePasteInput(result.buffer, '\u0007after', true);
    expect(result.outcome).toEqual({ kind: 'passthrough', text: 'after', consumed: true });
  });

  it('discards the remainder of an oversized manager image until its terminator without dropping trailing text', () => {
    let result = consumeImagePasteInput(createImagePasteBuffer(), OPENER, true);
    result = consumeImagePasteInput(result.buffer, `1337;File=inline=1:${'A'.repeat(MAX_PENDING_INLINE_IMAGE_CHARS)}`, true);
    expect(result.outcome).toEqual({ kind: 'error', rest: '' });
    result = consumeImagePasteInput(result.buffer, 'continued payload', true);
    expect(result.outcome).toEqual({ kind: 'pending' });
    result = consumeImagePasteInput(result.buffer, '\x07tail', true);
    expect(result).toEqual({ buffer: { held: '' }, outcome: { kind: 'passthrough', text: 'tail', consumed: true } });
  });

  it.each(['\\', '\\tail\nend'])('restores the stripped manager ST terminator and preserves %j', (ending) => {
    let result = consumeImagePasteInput(createImagePasteBuffer(), OPENER, true);
    result = consumeImagePasteInput(result.buffer, IMAGE_PAYLOAD.slice(0, -1), true);
    expect(result.outcome.kind).toBe('pending');
    result = consumeImagePasteInput(result.buffer, ending, true);
    expect(result).toEqual({ buffer: { held: '' }, outcome: { kind: 'image',
      image: { mimeType: 'image/png', data: IMAGE_BYTES }, rest: ending.slice(1) } });
  });

  it('rejects invalid ST image bytes while retaining trailing text', () => {
    const first = consumeImagePasteInput(createImagePasteBuffer(), OPENER, true);
    const result = consumeImagePasteInput(first.buffer, '1337;File=inline=1;size=4:dGV4dA==\\tail', true);
    expect(result).toEqual({ buffer: { held: '' }, outcome: { kind: 'error', rest: 'tail' } });
  });

  it('ends oversized manager image discard at ST without losing trailing text', () => {
    let result = consumeImagePasteInput(createImagePasteBuffer(), OPENER, true);
    result = consumeImagePasteInput(result.buffer, `1337;File=inline=1:${'A'.repeat(MAX_PENDING_INLINE_IMAGE_CHARS)}`, true);
    expect(result.outcome).toEqual({ kind: 'error', rest: '' });
    result = consumeImagePasteInput(result.buffer, '\\tail', true);
    expect(result).toEqual({ buffer: { held: '' }, outcome: { kind: 'passthrough', text: 'tail', consumed: true } });
  });

  it('keeps the default TUI classification of stripped ST unchanged', () => {
    const result = feed([OPENER, IMAGE_PAYLOAD.slice(0, -1), '\\']);
    expect(result.steps).toEqual(['pending', 'pending', 'pending']);
  });

  it('should hold nothing once an image has been read', () => {
    const { buffer } = feed([OPENER, IMAGE_PAYLOAD]);

    expect(buffer.held).toBe('');
  });

  it('should never mutate the buffer it was given', () => {
    const buffer = createImagePasteBuffer();
    const snapshot = { ...buffer };

    const first = consumeImagePasteInput(buffer, OPENER);
    expect(buffer).toEqual(snapshot);

    const held = { ...first.buffer };
    consumeImagePasteInput(first.buffer, IMAGE_PAYLOAD);
    expect(first.buffer).toEqual(held);
  });

  describe('discarding an interrupted image draft on Ctrl+C', () => {
    function heldRecognizedImage(rejectInvalidImages = false): ImagePasteBuffer {
      const opened = consumeImagePasteInput(createImagePasteBuffer(), OPENER, rejectInvalidImages);
      return consumeImagePasteInput(opened.buffer, '1337;File=inline=1;name=shot.png;size=4:', rejectInvalidImages).buffer;
    }

    it('should discard the rest of a recognized image until BEL and accept the text after it', () => {
      const cleared = discardImagePasteInput(heldRecognizedImage());
      expect(cleared).toEqual({ held: '', clearing: true, receiving: true });

      const continued = consumeImagePasteInput(cleared, 'AAAA');
      expect(continued).toEqual({ buffer: { held: '', clearing: true, receiving: true }, outcome: { kind: 'pending' } });

      const tail = consumeImagePasteInput(continued.buffer, '\x07tail');
      expect(tail).toEqual({ buffer: { held: '' }, outcome: { kind: 'passthrough', text: 'tail', consumed: true } });
    });

    it.each(['\x07', '\\'])('should end manager image discarding at %j and keep trailing text', (terminator) => {
      const cleared = discardImagePasteInput(heldRecognizedImage(true));
      expect(cleared).toEqual({ held: '', clearing: true, receiving: true });

      const tail = consumeImagePasteInput(cleared, `AAAA${terminator}tail`, true);
      expect(tail).toEqual({ buffer: { held: '' }, outcome: { kind: 'passthrough', text: 'tail', consumed: true } });
    });

    it.each([false, true])('should stop discarding a broken image when an ordinary sentence that cannot continue it arrives (rejectInvalidImages=%s)', (rejectInvalidImages) => {
      const cleared = discardImagePasteInput(heldRecognizedImage(rejectInvalidImages));

      const result = consumeImagePasteInput(cleared, 'next message!', rejectInvalidImages);

      expect(result.outcome).toEqual({ kind: 'none' });
    });

    it('should stop discarding a broken image for an ordinary sentence even when manager treats backslash as a terminator', () => {
      const cleared = discardImagePasteInput(heldRecognizedImage(true));

      const result = consumeImagePasteInput(cleared, 'see C:\\work dir!', true);

      expect(result.outcome).toEqual({ kind: 'none' });
    });

    it.each([false, true])('should keep discarding a broken image for width and height percentages (rejectInvalidImages=%s)', (rejectInvalidImages) => {
      const cleared = discardImagePasteInput(heldRecognizedImage(rejectInvalidImages));

      const result = consumeImagePasteInput(cleared, ';width=50%;inline=1:iVBO', rejectInvalidImages);

      expect(result).toEqual({ buffer: { held: '', clearing: true, receiving: true }, outcome: { kind: 'pending' } });
    });

    it.each([
      ['an event with no text', '', 'pending'],
      ['Enter', '\r', 'none'],
      ['Tab', '\t', 'none'],
      ['DEL', '\x7f', 'none'],
      ['a C1 control byte', '\u009b', 'none'],
    ])('should keep the buffer waiting for a broken image when %s arrives and leave the key to the caller', (_label, chunk, nextOutcome) => {
      const cleared = discardImagePasteInput(heldRecognizedImage());
      const result = consumeImagePasteInput(cleared, chunk);

      expect(result.outcome).toEqual({ kind: 'none' });
      expect(consumeImagePasteInput(result.buffer, 'next').outcome).toEqual({ kind: nextOutcome });
    });

    it('should stop discarding a broken image when a single character arrives and handle it as an ordinary event', () => {
      const cleared = discardImagePasteInput(heldRecognizedImage());
      const result = consumeImagePasteInput(cleared, 'a');

      expect(result.outcome).toEqual({ kind: 'none' });
      expect(consumeImagePasteInput(result.buffer, 'next').outcome).toEqual({ kind: 'none' });
    });

    it('should stop discarding a broken image when non-ASCII text arrives and handle it as an ordinary event', () => {
      const cleared = discardImagePasteInput(heldRecognizedImage());
      const result = consumeImagePasteInput(cleared, '日本語');

      expect(result.outcome).toEqual({ kind: 'none' });
      expect(consumeImagePasteInput(result.buffer, 'next').outcome).toEqual({ kind: 'none' });
    });

    it('should start holding a new image when its opener arrives while discarding a broken image', () => {
      const cleared = discardImagePasteInput(heldRecognizedImage());
      const opened = consumeImagePasteInput(cleared, OPENER);

      expect(opened).toEqual({ buffer: { held: ']', awaiting: true }, outcome: { kind: 'pending' } });
      const image = consumeImagePasteInput(opened.buffer, IMAGE_PAYLOAD);
      expect(image).toEqual({
        buffer: { held: '' },
        outcome: { kind: 'image', image: { mimeType: 'image/png', data: IMAGE_BYTES }, rest: '' },
      });
    });

    it.each([
      ['an empty buffer', []],
      ['only the opener', [OPENER]],
      ['an unrecognized sequence prefix', [OPENER, '1337;Fil']],
      ['a recognized marker still missing its final character', [OPENER, '1337;File']],
    ])('should leave the buffer accepting ordinary input when clearing with %s received', (_label, events) => {
      let buffer = createImagePasteBuffer();
      for (const event of events) {
        buffer = consumeImagePasteInput(buffer, event).buffer;
      }

      const cleared = discardImagePasteInput(buffer);
      expect(typedAfter(cleared, ['next'], false)).toBe('next');
    });

    it('should start discarding once the recognized inline-image marker has arrived', () => {
      let buffer = consumeImagePasteInput(createImagePasteBuffer(), OPENER).buffer;
      buffer = consumeImagePasteInput(buffer, '1337;Fil').buffer;
      expect(typedAfter(discardImagePasteInput(buffer), ['e=inline=1:AAAA\x07tail'], false)).toBe('tail');

      buffer = consumeImagePasteInput(buffer, 'e=').buffer;
      expect(buffer.held).toBe(']1337;File=');
      expect(discardImagePasteInput(buffer)).toEqual({ held: '', clearing: true, clearingHeader: true });
    });

    /** Replays the events that arrived before Ctrl+C, then drops the draft. */
    function clearedAfter(events: readonly string[], rejectInvalidImages: boolean): ImagePasteBuffer {
      let buffer = createImagePasteBuffer();
      for (const event of events) {
        buffer = consumeImagePasteInput(buffer, event, rejectInvalidImages).buffer;
      }
      return discardImagePasteInput(buffer);
    }

    /** Text the editor receives from the events, matching how `useImagePaste.routeInput` routes outcomes. */
    function typedAfter(
      cleared: ImagePasteBuffer,
      events: readonly string[],
      rejectInvalidImages: boolean,
    ): string {
      let buffer = cleared;
      let typed = '';
      for (const event of events) {
        const read = consumeImagePasteInput(buffer, event, rejectInvalidImages);
        buffer = read.buffer;
        if (read.outcome.kind === 'none') {
          typed += event;
        } else if (read.outcome.kind === 'passthrough') {
          typed += read.outcome.text;
        } else if (read.outcome.kind !== 'pending') {
          throw new Error(`unexpected ${read.outcome.kind} outcome while discarding the cleared image`);
        }
      }
      return typed;
    }

    it.each([
      ['only the opener', []],
      ['a partial sequence prefix', ['1337;Fil']],
      ['the marker missing its final character', ['1337;File']],
    ])('should discard the remaining image data when the marker completes after Ctrl+C cleared %s', (_label, received) => {
      const cleared = clearedAfter([OPENER, ...received], false);
      const remainder = '1337;File='.slice(received.join('').length);

      expect(typedAfter(cleared, [`${remainder}inline=1:AAAA\x07hello`], false)).toBe('hello');
    });

    it.each([false, true])('should discard a completed marker and its data arriving in later events after Ctrl+C (rejectInvalidImages=%s)', (rejectInvalidImages) => {
      const cleared = clearedAfter([OPENER, '1337;Fil'], rejectInvalidImages);

      expect(typedAfter(cleared, ['e=inline=1:AAAA', '\x07tail'], rejectInvalidImages)).toBe('tail');
    });

    const recoveredImage = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(300, 0x41),
    ]);
    const recoveredBase64 = recoveredImage.toString('base64');

    it.each([false, true])('should keep resumed after discarding a long base64 chunk and type the next word (rejectInvalidImages=%s)', (rejectInvalidImages) => {
      const cleared = clearedAfter([OPENER, `1337;File=inline=1:${recoveredBase64.slice(0, 16)}`], rejectInvalidImages);
      const longChunk = recoveredBase64.slice(16, 216);
      const rest = recoveredBase64.slice(216);

      expect(typedAfter(cleared, ['a', longChunk, 'hello', `${rest}\x07`], rejectInvalidImages)).toBe('ahello');
    });

    it.each([false, true])('should discard a long image data chunk arriving after the remaining marker fragment (rejectInvalidImages=%s)', (rejectInvalidImages) => {
      const cleared = clearedAfter([OPENER, '1337;Fil'], rejectInvalidImages);

      const typed = typedAfter(cleared, ['a', 'e', `=inline=1:${recoveredBase64}`, '\x07'], rejectInvalidImages);

      expect(typed).toBe('ae');
      expect(typed).not.toContain(recoveredBase64.slice(0, 32));
    });

    it.each([false, true])('should keep resumed after discarding the chunk completing the cleared marker (rejectInvalidImages=%s)', (rejectInvalidImages) => {
      const cleared = clearedAfter([OPENER, '1337;Fil'], rejectInvalidImages);

      expect(typedAfter(cleared, ['a', 'e=inline=1:AAAA', 'hello'], rejectInvalidImages)).toBe('ahello');
    });

    it('should end a resumed cleared image on a lone ST after a data chunk in manager mode', () => {
      const cleared = clearedAfter([OPENER, `1337;File=inline=1:${recoveredBase64.slice(0, 8)}`], true);

      expect(typedAfter(cleared, ['a', recoveredBase64.slice(8), '\\', 'ok'], true)).toBe('aok');
    });

    it.each([
      { received: [], rejectInvalidImages: false, terminator: '\x07' },
      { received: [], rejectInvalidImages: true, terminator: '\x07' },
      { received: ['1337;Fil'], rejectInvalidImages: false, terminator: '\x07' },
      { received: ['1337;Fil'], rejectInvalidImages: true, terminator: '\x07' },
      { received: ['1337;Fil'], rejectInvalidImages: true, terminator: '\\' },
      { received: ['1337;File'], rejectInvalidImages: true, terminator: '\x07' },
    ])('should keep only the text after the image when control characters follow its terminator in the event completing the marker ($received, rejectInvalidImages=$rejectInvalidImages, terminator $terminator)', ({ received, rejectInvalidImages, terminator }) => {
      const cleared = clearedAfter([OPENER, ...received], rejectInvalidImages);
      const remainder = '1337;File='.slice(received.join('').length);

      expect(consumeImagePasteInput(cleared, `${remainder}inline=1:AAAA${terminator}tail\nend`, rejectInvalidImages)).toEqual({
        buffer: { held: '' }, outcome: { kind: 'passthrough', text: 'tail\nend', consumed: true },
      });
    });

    it.each([
      { label: 'a control character before the image terminator', received: ['1337;Fil'], event: 'e=inline=1:AA\nAA\x07tail' },
      { label: 'ordinary text with a backslash and a newline', received: [], event: 'a\\b\n' },
      { label: 'ordinary text with BEL and a newline', received: [], event: 'a\x07b\n' },
      { label: 'Enter', received: ['1337;Fil'], event: '\r' },
    ].flatMap((scenario) => [false, true].map((rejectInvalidImages) => ({ ...scenario, rejectInvalidImages }))))('should leave $label to the caller after Ctrl+C cleared a partial marker (rejectInvalidImages=$rejectInvalidImages)', ({ received, event, rejectInvalidImages }) => {
      const cleared = clearedAfter([OPENER, ...received], rejectInvalidImages);

      expect(consumeImagePasteInput(cleared, event, rejectInvalidImages).outcome).toEqual({
        kind: 'passthrough', text: '', consumed: false,
      });
    });

    it.each([false, true])('should keep characters typed in pieces after the cleared partial marker when they never complete it (rejectInvalidImages=%s)', (rejectInvalidImages) => {
      const cleared = clearedAfter([OPENER], rejectInvalidImages);

      expect(typedAfter(cleared, ['1', '3', ' items'], rejectInvalidImages)).toBe('13 items');
    });

    it.each([false, true])('should keep 1337 and the following text after the cleared partial marker without discarding them as an image (rejectInvalidImages=%s)', (rejectInvalidImages) => {
      const cleared = clearedAfter([OPENER], rejectInvalidImages);

      expect(typedAfter(cleared, ['1337', ' items'], rejectInvalidImages)).toBe('1337 items');
    });

    it.each([
      { lastMarkerChar: 'i', continuation: 'nline=1:iVBORw0KGgo=\x07hello' },
      { lastMarkerChar: 'n', continuation: 'ame=shot.png;inline=1:iVBORw0KGgo=\x07hello' },
    ].flatMap(({ lastMarkerChar, continuation }) => (
      [false, true].map((rejectInvalidImages) => ({ lastMarkerChar, continuation, rejectInvalidImages }))
    )))('should discard a chunk that completes the marker with one more character after Ctrl+C cleared it (rejectInvalidImages=$rejectInvalidImages)', ({ lastMarkerChar, continuation, rejectInvalidImages }) => {
      const cleared = clearedAfter([OPENER], rejectInvalidImages);

      expect(typedAfter(cleared, [`1337;File=${lastMarkerChar}`, continuation], rejectInvalidImages)).toBe('hello');
    });

    it.each([false, true])('should receive a new image when its opener arrives after Ctrl+C cleared a partial marker (rejectInvalidImages=%s)', (rejectInvalidImages) => {
      const cleared = clearedAfter([OPENER], rejectInvalidImages);

      const opened = consumeImagePasteInput(cleared, OPENER, rejectInvalidImages);
      expect(opened.outcome).toEqual({ kind: 'pending' });
      const result = consumeImagePasteInput(opened.buffer, IMAGE_PAYLOAD, rejectInvalidImages);

      expect(result).toEqual({
        buffer: { held: '' },
        outcome: {
          kind: 'image',
          image: { mimeType: 'image/png', data: IMAGE_BYTES },
          rest: '',
        },
      });
    });

    type HeaderContinuationRow = {
      readonly label: string;
      readonly beforeClear: readonly string[];
      readonly events: readonly string[];
      readonly expected: string;
      readonly managerOnly?: boolean;
    };

    const headerContinuationRows: readonly HeaderContinuationRow[] = [
      {
        label: 'a full header, data and BEL in one event',
        beforeClear: [OPENER, '1337;File='],
        events: ['name=shot (1).png;size=8:iVBORw0KGgo=\x07tail'],
        expected: 'tail',
      },
      {
        label: 'a header event followed by data and BEL',
        beforeClear: [OPENER, '1337;File='],
        events: ['name=shot (1).png;size=8:iVBORw0KGgo=', 'AAAA\x07tail'],
        expected: 'tail',
      },
      {
        label: 'a header naming a non-ASCII file followed by data and BEL',
        beforeClear: [OPENER, '1337;File='],
        events: ['name=画面 (1).png;size=8:iVBO', 'AAAA\x07tail'],
        expected: 'tail',
      },
      {
        label: 'a header already partially received before Ctrl+C',
        beforeClear: [OPENER, '1337;File=name=shot'],
        events: [' (1).png;size=8:iVBORw0KGgo=', 'AAAA\x07tail'],
        expected: 'tail',
      },
      {
        label: 'a header split before its first complete parameter',
        beforeClear: [OPENER, '1337;File='],
        events: ['name=shot (1', ').png;size=8:iVBO', 'AAAA\x07tail'],
        expected: 'tail',
      },
      {
        label: 'a header continuation whose event after a partial name has no parameter name',
        beforeClear: [OPENER, '1337;File=inline=1;'],
        events: ['name=shot (1', ').png:iVBO', 'Rw0KGgo\x07'],
        expected: '',
      },
      {
        label: 'an ordinary sentence after the split continuation is typed',
        beforeClear: [OPENER, '1337;File=inline=1;'],
        events: ['name=shot (1', ').png:iVBO', 'Rw0KGgo\x07', 'ok?'],
        expected: 'ok?',
      },
      {
        label: 'a header continuation split across several events of the same parameter',
        beforeClear: [OPENER, '1337;File=inline=1;'],
        events: ['name=shot (1', ') copy (2).png;size=8', ':iVBO', 'Rw0KGgo\x07'],
        expected: '',
      },
      {
        label: 'a partial header parameter already received before Ctrl+C',
        beforeClear: [OPENER, '1337;File=inline=1;name=shot'],
        events: [' (1).png:iVBO', 'AAAA\x07tail'],
        expected: 'tail',
      },
      {
        label: 'a header parameter name split across Ctrl+C',
        beforeClear: [OPENER, '1337;File=inline=1;na'],
        events: ['me=shot (1).png:iVBO', 'AAAA\x07tail'],
        expected: 'tail',
      },
      {
        label: 'a header continuation with a size parameter after a partial name',
        beforeClear: [OPENER, '1337;File=inline=1;name=shot'],
        events: [' (1).png;size=8', ':iVBO', 'AAAA\x07tail'],
        expected: 'tail',
      },
      {
        label: 'a backslash terminator after a partial name and size parameter in manager mode',
        beforeClear: [OPENER, '1337;File=inline=1;name=shot'],
        events: [' (1).png;size=8:iVBORw0KGgo=\\tail'],
        expected: 'tail',
        managerOnly: true,
      },
      {
        label: 'single-character events after a partial header parameter',
        beforeClear: [OPENER, '1337;File=inline=1;name=shot'],
        events: ['h', 'i'],
        expected: 'hi',
      },
      {
        label: 'an ordinary sentence after a name parameter interrupted before its separator',
        beforeClear: [OPENER, '1337;File=inline=1;name=shot'],
        events: ['next message!'],
        expected: 'next message!',
      },
      {
        label: 'non-ASCII ordinary text after a name parameter interrupted before its separator',
        beforeClear: [OPENER, '1337;File=inline=1;name=shot'],
        events: ['次の文章です'],
        expected: '次の文章です',
      },
      {
        label: 'a path-like sentence after a name parameter interrupted before its separator',
        beforeClear: [OPENER, '1337;File=inline=1;name=shot'],
        events: ['see C:\\work dir!'],
        expected: 'see C:\\work dir!',
      },
      {
        label: 'a sentence with a parameter-like word after a colon following an interrupted name parameter',
        beforeClear: [OPENER, '1337;File=inline=1;name=shot'],
        events: ['note: size=8 ok?'],
        expected: 'note: size=8 ok?',
      },
      {
        label: 'an ordinary sentence after a split continuation of a name parameter',
        beforeClear: [OPENER, '1337;File=inline=1;'],
        events: ['name=shot (1', 'next message!'],
        expected: 'next message!',
      },
      {
        label: 'free text in a parameter other than name',
        beforeClear: [OPENER, '1337;File=inline=1;size=8'],
        events: [' (1).png'],
        expected: ' (1).png',
      },
      {
        label: 'non-base64 data after the separator following a partial name',
        beforeClear: [OPENER, '1337;File=inline=1;name=shot (1'],
        events: [').png:not base64'],
        expected: ').png:not base64',
      },
      {
        label: 'an ordinary sentence',
        beforeClear: [OPENER, '1337;File='],
        events: ['next message!'],
        expected: 'next message!',
      },
      {
        label: 'a path-like sentence',
        beforeClear: [OPENER, '1337;File='],
        events: ['see C:\\work dir!'],
        expected: 'see C:\\work dir!',
      },
      {
        label: 'a sentence with a parameter-like word after a colon',
        beforeClear: [OPENER, '1337;File='],
        events: ['note: size=8 ok?'],
        expected: 'note: size=8 ok?',
      },
      {
        label: 'non-ASCII ordinary text',
        beforeClear: [OPENER, '1337;File='],
        events: ['日本語'],
        expected: '日本語',
      },
      {
        label: 'a header without its terminator followed by an ordinary sentence',
        beforeClear: [OPENER, '1337;File='],
        events: ['name=shot (1).png;size=8:iVBO', 'next message!'],
        expected: 'next message!',
      },
      {
        label: 'an ordinary sentence after a complete header was discarded',
        beforeClear: [OPENER, '1337;File=inline=1;name=shot.png;size=4:'],
        events: ['next message!'],
        expected: 'next message!',
      },
      {
        label: 'a header-shaped sentence after a complete header was discarded',
        beforeClear: [OPENER, '1337;File=inline=1;name=shot.png;size=4:'],
        events: ['name=a b'],
        expected: 'name=a b',
      },
      {
        label: 'a backslash terminator in manager mode',
        beforeClear: [OPENER, '1337;File='],
        events: ['name=shot (1).png;size=8:iVBORw0KGgo=\\tail'],
        expected: 'tail',
        managerOnly: true,
      },
    ];

    const headerContinuationCases = headerContinuationRows.flatMap((row) => (
      row.managerOnly === true
        ? [{ ...row, rejectInvalidImages: true }]
        : [
          { ...row, rejectInvalidImages: false },
          { ...row, rejectInvalidImages: true },
        ]
    ));

    it.each(headerContinuationCases)(
      'should type only the expected input after Ctrl+C clears during $label (rejectInvalidImages=$rejectInvalidImages)',
      ({ beforeClear, events, expected, rejectInvalidImages }) => {
        const cleared = clearedAfter(beforeClear, rejectInvalidImages);

        expect(typedAfter(cleared, events, rejectInvalidImages)).toBe(expected);
      },
    );

    it.each(['name=shot.png', 'size=8', 'width=50%', 'height=50%', 'preserveAspectRatio=0', 'inline=1'].flatMap((parameter) => (
      [false, true].map((rejectInvalidImages) => ({ parameter, rejectInvalidImages }))
    )))(
      'should discard a header continuation carrying the $parameter parameter after another segment (rejectInvalidImages=$rejectInvalidImages)',
      ({ parameter, rejectInvalidImages }) => {
        const cleared = clearedAfter([OPENER, '1337;File='], rejectInvalidImages);

        expect(typedAfter(cleared, [`name with space;${parameter}:AAAA`, 'AAAA\x07tail'], rejectInvalidImages)).toBe('tail');
      },
    );

    it.each([false, true])(
      'should stop treating events as header continuations only after discarding a separator (rejectInvalidImages=%s)',
      (rejectInvalidImages) => {
        const cleared = clearedAfter([OPENER, '1337;File='], rejectInvalidImages);

        const headerOnly = consumeImagePasteInput(cleared, 'name=shot (1', rejectInvalidImages);
        expect(headerOnly.outcome).toEqual({ kind: 'pending' });

        const withSeparator = consumeImagePasteInput(headerOnly.buffer, ').png;size=8:iVBO', rejectInvalidImages);
        expect(withSeparator).toEqual({ buffer: { held: '', clearing: true, receiving: true }, outcome: { kind: 'pending' } });

        const ordinary = consumeImagePasteInput(withSeparator.buffer, 'name=a b', rejectInvalidImages);
        expect(ordinary.outcome).toEqual({ kind: 'none' });
      },
    );

    it.each([false, true])(
      'should keep the interrupted header state across another Ctrl+C (rejectInvalidImages=%s)',
      (rejectInvalidImages) => {
        const cleared = clearedAfter([OPENER, '1337;File='], rejectInvalidImages);
        const clearedAgain = discardImagePasteInput(cleared);

        expect(clearedAgain).toEqual({ held: '', clearing: true, clearingHeader: true });

        const header = consumeImagePasteInput(clearedAgain, 'name=shot (1', rejectInvalidImages);
        expect(header.outcome).toEqual({ kind: 'pending' });
        const rest = consumeImagePasteInput(header.buffer, ').png;size=8:iVBO', rejectInvalidImages);
        const ended = consumeImagePasteInput(rest.buffer, 'AAAA\x07tail', rejectInvalidImages);
        expect(ended).toEqual({ buffer: { held: '' }, outcome: { kind: 'passthrough', text: 'tail', consumed: true } });
      },
    );

    it.each([false, true])(
      'should keep the partial header parameter from a mid-header hold across another Ctrl+C (rejectInvalidImages=%s)',
      (rejectInvalidImages) => {
        const cleared = clearedAfter([OPENER, '1337;File=inline=1;name=shot'], rejectInvalidImages);

        expect(cleared).toEqual({
          held: '', clearing: true, clearingHeader: true, clearingParam: 'name=shot',
        });
        expect(discardImagePasteInput(cleared)).toEqual(cleared);
      },
    );

    it.each([false, true])(
      'should still discard the header continuation after another Ctrl+C (rejectInvalidImages=%s)',
      (rejectInvalidImages) => {
        const cleared = clearedAfter([OPENER, '1337;File=inline=1;name=shot'], rejectInvalidImages);
        const clearedAgain = discardImagePasteInput(cleared);

        expect(typedAfter(clearedAgain, [' (1).png:iVBO', 'AAAA\x07tail'], rejectInvalidImages)).toBe('tail');
      },
    );

    it.each([false, true])(
      'should not keep an empty partial header parameter when Ctrl+C clears after a parameter separator (rejectInvalidImages=%s)',
      (rejectInvalidImages) => {
        const cleared = clearedAfter([OPENER, '1337;File=inline=1;'], rejectInvalidImages);

        expect(cleared).toEqual({ held: '', clearing: true, clearingHeader: true });
        expect(discardImagePasteInput(cleared)).toEqual(cleared);
      },
    );

    it.each([false, true])(
      'should update the partial header parameter as header events arrive and keep it across another Ctrl+C (rejectInvalidImages=%s)',
      (rejectInvalidImages) => {
        const cleared = clearedAfter([OPENER, '1337;File=inline=1;'], rejectInvalidImages);

        const first = consumeImagePasteInput(cleared, 'name=shot (1', rejectInvalidImages);
        expect(first.outcome).toEqual({ kind: 'pending' });
        expect(first.buffer).toEqual({
          held: '', clearing: true, clearingHeader: true, clearingParam: 'name=shot (1',
        });

        const second = consumeImagePasteInput(first.buffer, ') copy;name=next (2', rejectInvalidImages);
        expect(second.outcome).toEqual({ kind: 'pending' });
        expect(second.buffer).toEqual({
          held: '', clearing: true, clearingHeader: true, clearingParam: 'name=next (2',
        });

        const clearedAgain = discardImagePasteInput(second.buffer);
        expect(clearedAgain).toEqual(second.buffer);
        expect(typedAfter(clearedAgain, [' (2).png:iVBO', 'Rw0KGgo\x07'], rejectInvalidImages)).toBe('');
      },
    );

    it.each([false, true])(
      'should keep only the parameter after the last semicolon and drop it when empty (rejectInvalidImages=%s)',
      (rejectInvalidImages) => {
        const cleared = clearedAfter([OPENER, '1337;File=inline=1;'], rejectInvalidImages);

        const nextParameter = consumeImagePasteInput(cleared, 'name=shot (1;size=8', rejectInvalidImages);
        expect(nextParameter.outcome).toEqual({ kind: 'pending' });
        expect(nextParameter.buffer).toEqual({
          held: '', clearing: true, clearingHeader: true, clearingParam: 'size=8',
        });

        const emptyParameter = consumeImagePasteInput(nextParameter.buffer, ';name=x;', rejectInvalidImages);
        expect(emptyParameter.outcome).toEqual({ kind: 'pending' });
        expect(emptyParameter.buffer).toEqual({ held: '', clearing: true, clearingHeader: true });
      },
    );

    it.each([false, true])(
      'should drop the mid-header state when the kept header parameter exceeds the length limit (rejectInvalidImages=%s)',
      (rejectInvalidImages) => {
        const cleared = clearedAfter([OPENER, '1337;File=inline=1;'], rejectInvalidImages);

        const overLimit = consumeImagePasteInput(
          cleared,
          'A'.repeat(MAX_HEADER_PARAM_CHARS + 1),
          rejectInvalidImages,
        );
        expect(overLimit).toEqual({
          buffer: { held: '', clearing: true },
          outcome: { kind: 'pending' },
        });

        expect(consumeImagePasteInput(overLimit.buffer, 'next message!', rejectInvalidImages).outcome).toEqual({
          kind: 'none',
        });
        expect(consumeImagePasteInput(overLimit.buffer, 'AAAA', rejectInvalidImages)).toEqual({
          buffer: { held: '', clearing: true, receiving: true },
          outcome: { kind: 'pending' },
        });
      },
    );

    it.each([false, true])(
      'should keep the mid-header state when the kept header parameter is exactly at the length limit (rejectInvalidImages=%s)',
      (rejectInvalidImages) => {
        const cleared = clearedAfter([OPENER, '1337;File=inline=1;'], rejectInvalidImages);
        const atLimit = 'A'.repeat(MAX_HEADER_PARAM_CHARS);

        const result = consumeImagePasteInput(cleared, atLimit, rejectInvalidImages);

        expect(result).toEqual({
          buffer: { held: '', clearing: true, clearingHeader: true, clearingParam: atLimit },
          outcome: { kind: 'pending' },
        });
      },
    );

    it.each([false, true])(
      'should keep the mid-header state when a long event ends in a kept parameter at the length limit (rejectInvalidImages=%s)',
      (rejectInvalidImages) => {
        const cleared = clearedAfter([OPENER, '1337;File=inline=1;'], rejectInvalidImages);
        const atLimit = 'A'.repeat(MAX_HEADER_PARAM_CHARS);

        const result = consumeImagePasteInput(cleared, `name=shot;${atLimit}`, rejectInvalidImages);

        expect(result).toEqual({
          buffer: { held: '', clearing: true, clearingHeader: true, clearingParam: atLimit },
          outcome: { kind: 'pending' },
        });
      },
    );

    it('should discard every split of an interrupted header continuation when the colon arrived before the clear or in the first fragment', () => {
      const names = ['shot.png', 'shot (1).png', '画面 (1).png', 'c2hvdC5wbmc='];
      const splitIntoParts = (text: string, maxParts: number): string[][] => {
        const splits: string[][] = [];
        const build = (start: number, parts: string[]): void => {
          if (start === text.length) {
            splits.push(parts);
            return;
          }
          if (parts.length === maxParts) return;
          for (let end = start + 2; end <= text.length; end += 1) {
            if (text.length - end === 1) continue;
            build(end, [...parts, text.slice(start, end)]);
          }
        };
        build(0, []);
        return splits;
      };

      const failures: string[] = [];
      let failureCount = 0;
      let checkedCount = 0;
      for (const rejectInvalidImages of [false, true]) {
        for (const name of names) {
          const payload = `1337;File=inline=1;name=${name};size=8:iVBORw0KGgo=\x07`;
          const full = OPENER + payload;
          for (let cut = 11; cut <= full.length - 2; cut += 1) {
            const receivedBeforeClear = payload.slice(0, cut - 1);
            let buffer = consumeImagePasteInput(createImagePasteBuffer(), OPENER, rejectInvalidImages).buffer;
            buffer = consumeImagePasteInput(buffer, receivedBeforeClear, rejectInvalidImages).buffer;
            const cleared = discardImagePasteInput(buffer);
            for (const parts of splitIntoParts(full.slice(cut), 3)) {
              if (!receivedBeforeClear.includes(':') && !(parts[0] ?? '').includes(':')) continue;
              checkedCount += 1;
              const typed = typedAfter(cleared, parts, rejectInvalidImages);
              if (typed !== '') {
                failureCount += 1;
                if (failures.length < 10) {
                  failures.push(
                    `name=${JSON.stringify(name)} cut=${cut} parts=${JSON.stringify(parts)} rejectInvalidImages=${rejectInvalidImages} typed=${JSON.stringify(typed)}`,
                  );
                }
              }
            }
          }
        }
      }

      expect(checkedCount).toBeGreaterThan(0);
      expect(failureCount, `unexpected input typed for:\n${failures.join('\n')}`).toBe(0);
    });

    it.each([false, true])(
      'should discard up to BEL in the same event while the header is interrupted (rejectInvalidImages=%s)',
      (rejectInvalidImages) => {
        const cleared = clearedAfter([OPENER, '1337;File='], rejectInvalidImages);

        expect(typedAfter(cleared, ['not an image\x07tail'], rejectInvalidImages)).toBe('tail');
      },
    );

    it.each([false, true])(
      'should not discard a header-shaped event whose data after the separator is not base64 (rejectInvalidImages=%s)',
      (rejectInvalidImages) => {
        const cleared = clearedAfter([OPENER, '1337;File='], rejectInvalidImages);

        expect(typedAfter(cleared, ['name=shot:not base64'], rejectInvalidImages)).toBe('name=shot:not base64');
      },
    );

    it.each([false, true])(
      'should not discard an event whose parameter name is not at the start or after a semicolon (rejectInvalidImages=%s)',
      (rejectInvalidImages) => {
        const cleared = clearedAfter([OPENER, '1337;File='], rejectInvalidImages);

        expect(typedAfter(cleared, ['filename=x y:AAAA'], rejectInvalidImages)).toBe('filename=x y:AAAA');
      },
    );

    it.each(([
      ['before the separator', 'name=x\n:AAAA'],
      ['after the separator', 'name=x:AA\nAA'],
    ] as const).flatMap(([position, event]) => (
      [false, true].map((rejectInvalidImages) => ({ position, event, rejectInvalidImages }))
    )))(
      'should not discard a header-shaped event with a non-BEL control character $position (rejectInvalidImages=$rejectInvalidImages)',
      ({ event, rejectInvalidImages }) => {
        const cleared = clearedAfter([OPENER, '1337;File='], rejectInvalidImages);

        expect(consumeImagePasteInput(cleared, event, rejectInvalidImages).outcome).toEqual({
          kind: 'none',
        });
      },
    );

    it('should move an existing malformed-image discard to the resumable state', () => {
      let result = consumeImagePasteInput(createImagePasteBuffer(), OPENER, true);
      result = consumeImagePasteInput(result.buffer, `1337;File=inline=1:${'A'.repeat(MAX_PENDING_INLINE_IMAGE_CHARS)}`, true);
      expect(result.outcome).toEqual({ kind: 'error', rest: '' });
      expect(result.buffer.discarding).toBe(true);

      const cleared = discardImagePasteInput(result.buffer);
      expect(cleared).toEqual({ held: '', clearing: true });
      const resumed = consumeImagePasteInput(cleared, 'a', true);
      expect(resumed.outcome).toEqual({ kind: 'none' });
    });
  });

  describe('cleared image input combinations', () => {
    const largeImage = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(3000, 0x41),
    ]);
    const largeBase64 = largeImage.toString('base64');
    const body = `1337;File=inline=1;name=shot.png;size=${largeImage.length}:${largeBase64}`;
    const colon = body.indexOf(':');
    const cuts = [
      { label: 'after the opener', received: '' },
      { label: 'inside 1337', received: '13' },
      { label: 'inside File=', received: '1337;Fil' },
      { label: 'inside a parameter name', received: '1337;File=inline=1;na' },
      { label: 'inside the file name', received: '1337;File=inline=1;name=shot' },
      { label: 'just after the colon', received: body.slice(0, colon + 1) },
      { label: 'inside the image data', received: body.slice(0, colon + 1 + 500) },
    ] as const;

    type BetweenOp = { readonly event: string } | { readonly clear: true };
    const betweenCases: readonly {
      readonly label: string;
      readonly ops: readonly BetweenOp[];
      readonly expected: string;
    }[] = [
      { label: 'no input', ops: [], expected: '' },
      { label: 'an empty event', ops: [{ event: '' }], expected: '' },
      { label: 'Enter', ops: [{ event: '\r' }], expected: '' },
      { label: 'Ctrl+J', ops: [{ event: '\n' }], expected: '\n' },
      { label: 'one character', ops: [{ event: 'a' }], expected: 'a' },
      { label: 'Japanese text', ops: [{ event: '日本語' }], expected: '日本語' },
      { label: 'a space', ops: [{ event: ' ' }], expected: ' ' },
      { label: 'a character then hello', ops: [{ event: 'a' }, { event: 'hello' }], expected: 'ahello' },
      {
        label: 'a character, another Ctrl+C and hello',
        ops: [{ event: 'a' }, { clear: true }, { event: 'hello' }],
        expected: 'ahello',
      },
    ];

    function applyInput(
      state: { buffer: ImagePasteBuffer; typed: string },
      event: string,
      rejectInvalidImages: boolean,
    ): void {
      const read = consumeImagePasteInput(state.buffer, event, rejectInvalidImages);
      state.buffer = read.buffer;
      if (read.outcome.kind === 'none' || (read.outcome.kind === 'passthrough' && !read.outcome.consumed)) {
        if (event !== '' && event !== '\r') state.typed += event;
      }
      if (read.outcome.kind === 'passthrough') {
        state.typed += read.outcome.text;
      } else if (read.outcome.kind === 'error') {
        throw new Error(`unexpected image error with rest ${JSON.stringify(read.outcome.rest)}`);
      }
    }

    const cases = ([false, true] as const).flatMap((rejectInvalidImages) => {
      return cuts.flatMap((cut) => betweenCases.flatMap((between) => (
        ['once', '1024'].map((delivery) => ({
          rejectInvalidImages,
          cut,
          between,
          delivery,
          name: `${cut.label} | ${between.label} | ${delivery}`,
        }))
      )));
    });

    it.each(cases)(
      'should keep only typed text after clearing $name',
      ({ rejectInvalidImages, cut, between, delivery }) => {
        const beforeClear = cut.received === '' ? [OPENER] : [OPENER, cut.received];
        let buffer = createImagePasteBuffer();
        for (const event of beforeClear) {
          buffer = consumeImagePasteInput(buffer, event, rejectInvalidImages).buffer;
        }
        let state = { buffer: discardImagePasteInput(buffer), typed: '' };

        for (const op of between.ops) {
          if ('clear' in op) state.buffer = discardImagePasteInput(state.buffer);
          else applyInput(state, op.event, rejectInvalidImages);
        }

        const remainder = `${body.slice(cut.received.length)}\x07`;
        const events = delivery === 'once'
          ? [remainder]
          : Array.from({ length: Math.ceil(remainder.length / 1024) }, (_, index) =>
            remainder.slice(index * 1024, (index + 1) * 1024));
        for (const event of events) applyInput(state, event, rejectInvalidImages);

        expect(state.typed).toBe(between.expected);
        expect(state.buffer).toEqual(createImagePasteBuffer());
      },
    );
  });
});

describe('typing while the rest of a cleared image is awaited', () => {
  const awaiting = { held: '', clearing: true, resumed: true } as const;
  const rest = `${'A'.repeat(512)}\x07`;
  const read = (buffer: ImagePasteBuffer, chunks: readonly string[], rejectInvalidImages = false) => {
    let text = '';
    let current = buffer;
    for (const chunk of chunks) {
      const { buffer: next, outcome } = consumeImagePasteInput(current, chunk, rejectInvalidImages);
      current = next;
      if (outcome.kind === 'none') text += chunk;
      else if (outcome.kind === 'passthrough') text += outcome.consumed ? outcome.text : outcome.text + chunk;
      else if (outcome.kind === 'image') text += '<image>';
    }
    return { text, buffer: current };
  };

  it.each([
    { label: 'the bracket and a letter', chunks: [']', 'x', rest], text: ']x' },
    { label: 'the bracket alone', chunks: [']', rest, 'x'], text: ']x' },
    { label: 'the bracket and a digit of the marker', chunks: [']', '1', '2', rest], text: ']12' },
    { label: 'two brackets', chunks: [']', ']', 'x', rest], text: ']]x' },
    { label: 'the bracket and a key without text', chunks: [']', '', rest], text: ']' },
    { label: 'text after the end', chunks: [']', `${rest}y`], text: ']y' },
  ])('keeps the wait after $label', ({ chunks, text }) => {
    for (const start of [awaiting, { held: '', clearing: true }]) {
      expect(read(start, chunks)).toEqual({ text, buffer: { held: '' } });
    }
  });

  it('reads a new image that opens during the wait', () => {
    expect(read(awaiting, [']', '1337;File=inline=1:iVBORw0KGgo=\x07']).text).toBe('<image>');
  });

  it('drops the rest of either image when Ctrl+C clears the opener', () => {
    const held = consumeImagePasteInput(awaiting, ']').buffer;
    expect(read(discardImagePasteInput(held), ['1337;File=inline=1:', 'A'.repeat(512), 'A\x07x']).text).toBe('x');
    expect(read(discardImagePasteInput(held), [`${rest}x`]).text).toBe('x');
  });

  describe.each([false, true])('rejectInvalidImages=%s', (rejectInvalidImages) => {
    const opened = discardImagePasteInput(consumeImagePasteInput(createImagePasteBuffer(), ']', rejectInvalidImages).buffer);

    it.each([
      { label: 'a digit of the marker', typed: ['1'], text: '1' },
      { label: 'two digits of the marker', typed: ['1', '3'], text: '13' },
    ])('drops the whole image that follows a cleared opener and $label', ({ typed, text }) => {
      expect(read(opened, [...typed, '1337;File=inline=1:iVBORw0KGgo=\x07x'], rejectInvalidImages).text).toBe(`${text}x`);
      expect(read(opened, [...typed, '1337;File=inline=1:iVBORw0KGgo=', '\x07x'], rejectInvalidImages).text).toBe(`${text}x`);
      expect(read(opened, [...typed, '1337;File=inline=1:iVBORw0KGgo=\x07x\r'], rejectInvalidImages).text).toBe(`${text}x\r`);
    });

    it('takes a lone ST right after image data as the end of the image', () => {
      const data = 'A'.repeat(512);
      const received = discardImagePasteInput({ held: ']1337;File=inline=1:iVBORw0KGgo=' });
      expect(read(received, ['\\', 'x'], rejectInvalidImages)).toEqual({ text: 'x', buffer: { held: '' } });
      expect(read(received, ['a', '\\', rest], rejectInvalidImages).text).toBe('a\\');
      expect(read({ held: '', clearing: true }, [data, '\\', 'x'], rejectInvalidImages)).toEqual({ text: 'x', buffer: { held: '' } });
      expect(read(awaiting, ['a', data, '\\', 'x'], rejectInvalidImages)).toEqual({ text: 'ax', buffer: { held: '' } });
      expect(read(awaiting, [data, 'a', '\\', rest], rejectInvalidImages).text).toBe('a\\');
      expect(read(opened, ['1337;File=inline=1:iVBORw0KGgo=', '\\', 'x'], rejectInvalidImages)).toEqual({ text: 'x', buffer: { held: '' } });
    });

    it('does not keep a header parameter over the length limit when Ctrl+C clears the header', () => {
      const header = (length: number): ImagePasteBuffer =>
        ({ held: `]1337;File=inline=1;${'A'.repeat(length)}` });

      expect(discardImagePasteInput(header(MAX_HEADER_PARAM_CHARS)).clearingParam).toHaveLength(MAX_HEADER_PARAM_CHARS);
      expect(discardImagePasteInput(header(MAX_HEADER_PARAM_CHARS + 1))).toEqual({ held: '', clearing: true });
    });
  });

  describe('when the view changes', () => {
    const data = 'A'.repeat(128);
    const clearedDuringData = (): ImagePasteBuffer =>
      discardImagePasteInput({ held: ']1337;File=inline=1:iVBORw0KGgo=' });
    const clearedDuringHeader = (): ImagePasteBuffer =>
      discardImagePasteInput({ held: ']1337;File=name=shot.png;si' });
    const clearedAtMarker = (): ImagePasteBuffer =>
      discardImagePasteInput({ held: ']1337;File=' });
    const viewChanges = [
      { label: 'the conversation view is rebuilt', change: carryImagePasteInput },
      { label: 'a screen that takes no images reads it', change: resumeImagePasteInputForView },
    ] as const;

    it.each(viewChanges.flatMap(({ label, change }) => (
      [false, true].map((rejectInvalidImages) => ({ label, change, rejectInvalidImages }))
    )))('drops a header continuation chunk after $label (rejectInvalidImages=$rejectInvalidImages)', ({ change, rejectInvalidImages }) => {
      const changed = change(clearedDuringHeader());

      expect(read(changed, ['ze=4:', '\x07', 'x'], rejectInvalidImages)).toEqual({ text: 'x', buffer: { held: '' } });
    });

    it.each(viewChanges)('drops a header continuation chunk followed by long data after $label', ({ change }) => {
      const changed = change(clearedDuringHeader());

      expect(read(changed, ['ze=4:', data, '\x07', 'x'])).toEqual({ text: 'x', buffer: { held: '' } });
    });

    it.each(viewChanges)('drops a header continuation after clearing at the marker and $label', ({ change }) => {
      const changed = change(clearedAtMarker());

      expect(read(changed, ['name=a b.png;size=4:', '\x07', 'x'])).toEqual({ text: 'x', buffer: { held: '' } });
    });

    it.each(viewChanges)('keeps a word that is not a header continuation after $label', ({ change }) => {
      const changed = change(clearedDuringHeader());

      expect(read(changed, ['hello']).text).toBe('hello');
    });

    it.each(viewChanges)('keeps single-character typing after $label', ({ change }) => {
      const changed = change(clearedDuringHeader());

      expect(read(changed, ['h', 'i']).text).toBe('hi');
    });

    it.each(viewChanges)('keeps a word after clearing at the marker and $label', ({ change }) => {
      const changed = change(clearedAtMarker());

      expect(read(changed, ['hello']).text).toBe('hello');
    });

    it('keeps a lone ST as the terminator after typing and more image data arrive before the change', () => {
      const typed = read(clearedDuringData(), ['あ']);
      expect(typed.text).toBe('あ');
      const received = read(typed.buffer, [data]);
      expect(received.text).toBe('');
      const carried = carryImagePasteInput(received.buffer);
      expect(read(carried, ['\\', 'x'])).toEqual({ text: 'x', buffer: { held: '' } });
    });

    it('keeps a lone ST as typed text when the change follows typing', () => {
      const typed = read(clearedDuringData(), ['あ']);
      expect(typed.text).toBe('あ');
      const carried = carryImagePasteInput(typed.buffer);
      expect(read(carried, ['\\']).text).toBe('\\');
    });

    it('keeps a lone ST as the terminator on a screen that takes no images', () => {
      const watched = resumeImagePasteInputForView(clearedDuringData());
      expect(read(watched, ['\\', 'x'])).toEqual({ text: 'x', buffer: { held: '' } });
    });

    it('keeps a lone ST as typed text on a screen that takes no images after typing', () => {
      const typed = read(clearedDuringData(), ['あ']);
      const watched = resumeImagePasteInputForView(typed.buffer);
      expect(read(watched, ['\\']).text).toBe('\\');
    });
  });
});
