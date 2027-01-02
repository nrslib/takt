import { afterEach, expect, it, vi } from 'vitest';

const hooks = vi.hoisted(() => ({
  effects: [] as (() => void | (() => void))[],
  dialog: null as object | null,
}));
vi.mock('react', async (original) => ({
  ...await original<typeof import('react')>(),
  useId: () => 'dialog-title',
  useRef: () => ({ current: hooks.dialog }),
  useEffectEvent: <T>(callback: T): T => callback,
  useLayoutEffect: (effect: () => void | (() => void)) => { hooks.effects.push(effect); },
}));

type FocusDocument = { activeElement: FocusElement | null };
class FocusElement {
  isConnected = true;
  disabled = false;

  constructor(readonly ownerDocument: FocusDocument) {}

  focus() {
    if (this.isConnected && !this.disabled) this.ownerDocument.activeElement = this;
  }

  matches(selector: string) {
    return selector === ':disabled' && this.disabled;
  }
}

// Load the component without pulling browser types into the Node test project.
const modalModule = '../../web-ui/src/shared/modal-dialog.tsx';
const { ModalDialog } = await import(modalModule) as {
  ModalDialog(props: {
    title: string;
    onCancel: () => void;
    children: null;
    restoreFocusTo: FocusElement;
    findReplacementFocus: () => FocusElement | null;
    fallbackFocus: { current: FocusElement };
  }): unknown;
};

afterEach(() => {
  hooks.effects.length = 0;
  hooks.dialog = null;
  vi.unstubAllGlobals();
});

it.each(['available', 'missing', 'disabled'] as const)('restores focus after the opener was replaced and its replacement is %s', async (status) => {
  const document: FocusDocument = { activeElement: null };
  vi.stubGlobal('document', document);
  vi.stubGlobal('HTMLElement', FocusElement);
  const opener = new FocusElement(document);
  const fallback = new FocusElement(document);
  const replacement = status === 'missing' ? null : new FocusElement(document);
  if (replacement !== null) replacement.disabled = status === 'disabled';
  const dialog = {
    open: false, showModal() { this.open = true; }, close() { this.open = false; },
    querySelector: () => null, addEventListener: () => undefined,
  };
  hooks.dialog = dialog;
  let currentOpener: FocusElement | null = opener;
  ModalDialog({
    title: 'Question', onCancel: vi.fn(), children: null, restoreFocusTo: opener,
    findReplacementFocus: () => currentOpener, fallbackFocus: { current: fallback },
  });
  const cleanups = hooks.effects.map((effect) => effect());

  opener.isConnected = false;
  for (const cleanup of cleanups) cleanup?.();
  currentOpener = replacement;
  await Promise.resolve();

  const expectedFocus = status === 'available' ? replacement : fallback;
  expect(document.activeElement === expectedFocus).toBe(true);
});
