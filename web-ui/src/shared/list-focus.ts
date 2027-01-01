import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react';

export function findListItem(list: HTMLElement | null, key: string | undefined): HTMLElement | null {
  if (list === null || key === undefined) return null;
  return Array.from(list.querySelectorAll<HTMLElement>('[data-focus-key]'))
    .find((element) => element.dataset.focusKey === key) ?? null;
}

export function focusListItem(list: HTMLElement | null, key: string, preventScroll = true): boolean {
  const item = findListItem(list, key);
  if (item === null || item.matches(':disabled')) return false;
  item.focus({ preventScroll });
  return item.ownerDocument.activeElement === item;
}

export function useListFocus(list: RefObject<HTMLElement | null>, heading: RefObject<HTMLHeadingElement | null>) {
  const removedKey = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (removedKey.current === null) return;
    if (!focusListItem(list.current, removedKey.current)) heading.current?.focus({ preventScroll: true });
    removedKey.current = null;
  });
  return useCallback((key: string) => { removedKey.current = key; }, []);
}

export function useFocusItem(key: string, onFocusedRemoval: (key: string) => void) {
  return useCallback((element: HTMLElement | null) => {
    if (element === null) return;
    return () => {
      if (element.ownerDocument.activeElement === element) onFocusedRemoval(key);
    };
  }, [key, onFocusedRemoval]);
}
