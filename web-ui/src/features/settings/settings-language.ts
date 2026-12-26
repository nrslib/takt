import { useSyncExternalStore } from 'react';
import { getLocale, subscribeLocaleChange, t } from '../../../public/i18n.js';

export function useSettingsLocale() {
  return useSyncExternalStore(subscribeLocaleChange, getLocale);
}

export class SettingsInputError extends Error {
  readonly detail: { key: string; variables?: Record<string, unknown> };

  constructor(key: string, variables?: Record<string, unknown>) {
    super(key);
    this.detail = { key, variables };
  }
}

export function settingsErrorMessage(cause: unknown, defaultKey: string, includeMessage = true): string {
  if (!(cause instanceof Error)) return t(defaultKey);
  if ('detail' in cause && cause.detail !== null && typeof cause.detail === 'object'
    && 'key' in cause.detail && typeof cause.detail.key === 'string') {
    const { key } = cause.detail;
    const variables = 'variables' in cause.detail && cause.detail.variables !== null && typeof cause.detail.variables === 'object'
      ? cause.detail.variables as Record<string, unknown> : undefined;
    return t(key, variables);
  }
  return includeMessage ? cause.message : t(defaultKey);
}
