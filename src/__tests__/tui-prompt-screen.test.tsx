/**
 * The exec questions are asked on this screen, and they share their editing
 * keys with the passthrough draft. What is checked here is that the shared
 * mapping reaches this view too, plus the two answers only it gives: Enter
 * hands the text back, Esc and the interrupts hand back nothing.
 */

import { useInput } from 'ink';
import { render } from 'ink-testing-library';
import { describe, expect, it, vi } from 'vitest';
import { PromptScreen } from '../features/tui/PromptScreen.js';
import { useImagePaste } from '../features/tui/useImagePaste.js';

const QUESTION = 'Assistant> ';
const ENTER = '\r';
const ESC = '\x1b';
const CTRL_C = '\x03';
const CTRL_D = '\x04';
const CTRL_K = '\x0b';
const ARROW_LEFT = '\x1b[D';
const BACKSPACE = '\x7f';

type PromptApp = ReturnType<typeof render>;

/**
 * Ink subscribes to stdin in an effect, so a key written before the question is
 * on screen would go nowhere. Waiting for the frame is the observable form of
 * "this screen is listening".
 */
async function renderScreen(
  onDone: (answer: string | null) => void,
  initialText = '',
): Promise<PromptApp> {
  const app = render(
    <PromptScreen
      question={QUESTION}
      hint="Enter: answer"
      placeholder="Type an answer"
      initialText={initialText}
      onDone={onDone}
    />,
  );
  await vi.waitFor(() => expect(app.lastFrame() ?? '').toContain(QUESTION.trimEnd()));
  return app;
}

/** The conversation a question is asked from, down to its image input: Ctrl+C clears what it was receiving. */
function ImageReceiver(): null {
  const images = useImagePaste({
    sink: { pasteClipboardImage: async () => '', saveInlineImage: async () => '', sealImages: () => undefined },
    lang: 'en', insertAtCaret: () => undefined, setNotice: () => undefined, track: () => undefined, isStopped: () => false,
  });
  useInput((input, key) => {
    if (key.ctrl && input === 'c') images.discardPendingInserts();
    else images.routeInput(input, key);
  });
  return null;
}

describe('PromptScreen', () => {
  it('should drop the rest of an image the screen before it cleared', async () => {
    const onDone = vi.fn();
    const app = render(<ImageReceiver />);
    await new Promise<void>((resolve) => setImmediate(resolve));
    app.stdin.write('\x1b]');
    app.stdin.write('1337;File=inline=1;size=4:iVBO');
    app.stdin.write(CTRL_C);
    app.rerender(<PromptScreen question={QUESTION} hint="" placeholder="" initialText="" onDone={onDone} />);
    await vi.waitFor(() => expect(app.lastFrame() ?? '').toContain(QUESTION.trimEnd()));

    app.stdin.write('Rw0KGgo=\x07preset');
    await vi.waitFor(() => expect(app.lastFrame() ?? '').toContain('preset'));
    app.stdin.write(ENTER);
    await vi.waitFor(() => expect(onDone).toHaveBeenCalledExactlyOnceWith('preset'));
    app.unmount();
  });

  it('should hand back the typed answer on Enter', async () => {
    const onDone = vi.fn();
    const app = await renderScreen(onDone);

    app.stdin.write('takt-default');
    await vi.waitFor(() => expect(app.lastFrame() ?? '').toContain('takt-default'));
    app.stdin.write(ENTER);

    await vi.waitFor(() => expect(onDone).toHaveBeenCalledExactlyOnceWith('takt-default'));
    app.unmount();
  });

  it('should hand back nothing on Esc and on Ctrl+D even with a draft', async () => {
    const onEsc = vi.fn();
    const first = await renderScreen(onEsc, 'seeded');
    first.stdin.write(ESC);
    await vi.waitFor(() => expect(onEsc).toHaveBeenCalledExactlyOnceWith(null));
    first.unmount();

    const onInterrupt = vi.fn();
    const second = await renderScreen(onInterrupt, 'seeded');
    second.stdin.write(CTRL_D);
    await vi.waitFor(() => expect(onInterrupt).toHaveBeenCalledExactlyOnceWith(null));
    second.unmount();
  });

  it('should clear the draft on Ctrl+C and keep the same question listening', async () => {
    const onDone = vi.fn();
    const app = await renderScreen(onDone, 'seeded');

    app.stdin.write(CTRL_C);
    await vi.waitFor(() => {
      const frame = app.lastFrame() ?? '';
      expect(frame).toContain(QUESTION.trimEnd());
      expect(frame).toContain('Type an answer');
      expect(frame).not.toContain('seeded');
    });
    expect(onDone).not.toHaveBeenCalled();

    app.stdin.write('next');
    await vi.waitFor(() => expect(app.lastFrame() ?? '').toContain('❯ next'));
    app.stdin.write(ENTER);
    await vi.waitFor(() => expect(onDone).toHaveBeenCalledExactlyOnceWith('next'));
    app.unmount();
  });

  it.each([
    ['text', 'backend-review'],
    ['spaces only', '   '],
    ['multiline', 'first\nsecond'],
    ['image placeholder', '[Image #1]'],
  ])('should treat %s as a draft and clear it on Ctrl+C', async (_name, draft) => {
    const onDone = vi.fn();
    const app = await renderScreen(onDone, draft);
    expect(app.lastFrame() ?? '').not.toContain('Type an answer');

    app.stdin.write(CTRL_C);
    await vi.waitFor(() => {
      const frame = app.lastFrame() ?? '';
      expect(frame).toContain(QUESTION.trimEnd());
      expect(frame).toContain('Type an answer');
    });
    expect(onDone).not.toHaveBeenCalled();
    app.unmount();
  });

  it('should hand back nothing on Ctrl+C when the draft is empty', async () => {
    const onDone = vi.fn();
    const app = await renderScreen(onDone);

    app.stdin.write(CTRL_C);
    await vi.waitFor(() => expect(onDone).toHaveBeenCalledExactlyOnceWith(null));
    app.unmount();
  });

  it('should edit the answer with the keys every buffer shares', async () => {
    const onDone = vi.fn();
    const app = await renderScreen(onDone, 'keep this cut that');

    // The caret walks back over ' cut that', and Ctrl+K takes the rest of the
    // line with it; Backspace then removes the space it left behind.
    for (let index = 0; index < 8; index += 1) {
      app.stdin.write(ARROW_LEFT);
    }
    app.stdin.write(CTRL_K);
    app.stdin.write(BACKSPACE);
    app.stdin.write(ENTER);

    await vi.waitFor(() => expect(onDone).toHaveBeenCalledExactlyOnceWith('keep this'));
    app.unmount();
  });

  it('should treat a lone ST after a cleared image as its terminator and keep typed text', async () => {
    const onDone = vi.fn();
    const app = render(<ImageReceiver />);
    await new Promise<void>((resolve) => setImmediate(resolve));
    app.stdin.write('\x1b]');
    app.stdin.write('1337;File=inline=1;size=4:iVBO');
    app.stdin.write(CTRL_C);
    await new Promise<void>((resolve) => setImmediate(resolve));
    app.rerender(
      <PromptScreen question={QUESTION} hint="" placeholder="" initialText="" onDone={onDone} />,
    );
    await vi.waitFor(() => expect(app.lastFrame() ?? '').toContain(QUESTION.trimEnd()));

    app.stdin.write('\\');
    app.stdin.write('x');
    await vi.waitFor(() => expect(app.lastFrame() ?? '').toContain('❯ x'));
    app.stdin.write(ENTER);
    await vi.waitFor(() => expect(onDone).toHaveBeenCalledExactlyOnceWith('x'));
    app.unmount();
  });

  it.each([
    { label: 'Ctrl+G', typed: '\x07', shown: undefined, expected: '\\x' },
    { label: 'a closing bracket', typed: ']', shown: ']', expected: ']\\x' },
    { label: 'a bracketed paste', typed: '\x1b[200~abc\x1b[201~', shown: 'abc', expected: 'abc\\x' },
    { label: 'Ctrl+G after more image data', data: 'A'.repeat(128), typed: '\x07', shown: undefined, expected: '\\x' },
    { label: 'a closing bracket after more image data', data: 'A'.repeat(128), typed: ']', shown: ']', expected: ']\\x' },
  ])('should keep a lone ST as typed text after $label on a screen that takes no images', async ({ data, typed, shown, expected }) => {
    const onDone = vi.fn();
    const app = render(<ImageReceiver />);
    await new Promise<void>((resolve) => setImmediate(resolve));
    app.stdin.write('\x1b]');
    app.stdin.write('1337;File=inline=1;size=4:iVBO');
    app.stdin.write(CTRL_C);
    await new Promise<void>((resolve) => setImmediate(resolve));
    app.rerender(
      <PromptScreen question={QUESTION} hint="" placeholder="" initialText="" onDone={onDone} />,
    );
    await vi.waitFor(() => expect(app.lastFrame() ?? '').toContain(QUESTION.trimEnd()));
    if (data !== undefined) {
      app.stdin.write(data);
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    app.stdin.write(typed);
    if (shown === undefined) await new Promise<void>((resolve) => setImmediate(resolve));
    else await vi.waitFor(() => expect(app.lastFrame() ?? '').toContain(`❯ ${shown}`));
    app.stdin.write('\\');
    app.stdin.write('x');
    await vi.waitFor(() => expect(app.lastFrame() ?? '').toContain(`❯ ${expected}`));
    app.stdin.write(ENTER);
    await vi.waitFor(() => expect(onDone).toHaveBeenCalledExactlyOnceWith(expected));
    app.unmount();
  });
});
