import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react';

export function focusListItem(list: HTMLElement | null, key: string, preventScroll = true): boolean {
  const item = Array.from(list?.querySelectorAll<HTMLButtonElement>('button[data-focus-key]') ?? [])
    .find((button) => button.dataset.focusKey === key);
  if (item === undefined) return false;
  item.focus({ preventScroll });
  return true;
}

export function useListFocus(list: RefObject<HTMLElement | null>) {
  const removedKey = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (removedKey.current === null) return;
    focusListItem(list.current, removedKey.current);
    removedKey.current = null;
  });
  return useCallback((key: string) => { removedKey.current = key; }, []);
}

export function useFocusItem(key: string, onFocusedRemoval: (key: string) => void) {
  return useCallback((button: HTMLButtonElement | null) => {
    if (button === null) return;
    return () => {
      if (button.ownerDocument.activeElement === button) onFocusedRemoval(key);
    };
  }, [key, onFocusedRemoval]);
}
