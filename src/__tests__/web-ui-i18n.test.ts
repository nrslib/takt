import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_LOCALE,
  getLocale,
  setLocale,
  t,
  applyTranslations,
} from '../../web-ui/public/i18n.js';
import { isProtectedSettingsDraftError, settingsErrorMessage } from '../../web-ui/src/features/settings/settings-language.js';

class TranslationNode {
  textContent = '';
  placeholder = '';
  title = '';
  readonly attributes = new Map<string, string>();
  readonly children: TranslationNode[] = [];

  constructor(readonly key: string, readonly attribute = 'data-i18n') {
    this.attributes.set(attribute, key);
  }

  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }

  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }

  querySelectorAll() {
    return this.children;
  }
}

describe('Web UI i18n', () => {
  beforeEach(() => {
    setLocale(DEFAULT_LOCALE);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('uses Japanese as the canonical default and supports interpolation/fallback', () => {
    expect(DEFAULT_LOCALE).toBe('ja');
    expect(getLocale()).toBe('ja');
    const summary = t('map.summarySteps', { steps: 17, passes: 29 });
    expect(summary).toContain('17');
    expect(summary).toContain('29');
    expect(summary).not.toMatch(/\{(?:steps|passes)\}/u);
    expect(t('missing.translation.key')).toBe('missing.translation.key');
  });

  it('distinguishes a protected settings draft from a revision conflict in both languages', () => {
    const protectedDraft = Object.assign(new Error('Reload.'), {
      status: 409,
      detail: { reason: 'protectedSettingsDraft' },
    });
    const revisionConflict = Object.assign(new Error('Reload.'), {
      status: 409,
      detail: { key: 'settings.saveConflict' },
    });
    const migration = Object.assign(new Error('Move credentials.'), {
      status: 422,
      detail: { key: 'settings.credentialMigrationRequired' },
    });

    expect(isProtectedSettingsDraftError(protectedDraft)).toBe(true);
    expect(isProtectedSettingsDraftError(revisionConflict)).toBe(false);
    expect(settingsErrorMessage(protectedDraft, 'settings.saveFailed')).toContain('認証情報の保護形式');
    expect(settingsErrorMessage(revisionConflict, 'settings.saveFailed')).toContain('ファイルが変更されました');
    expect(settingsErrorMessage(migration, 'settings.loadFailed')).toContain('環境変数に移してから');
    setLocale('en');
    expect(settingsErrorMessage(protectedDraft, 'settings.saveFailed')).toContain('credential protection format');
    expect(settingsErrorMessage(revisionConflict, 'settings.saveFailed')).toContain('The file changed');
    expect(settingsErrorMessage(migration, 'settings.loadFailed')).toContain('then reload the settings');
  });

  it.each([
    ['settings.invalidProfileCapabilities', 'capabilities'],
    ['settings.invalidOpenCodeProfileModel', 'provider/model'],
  ])('displays the profile name and configuration rule for %s in both languages', (key, rule) => {
    const detail = { key, variables: { name: 'review-profile' } };
    const cause = Object.assign(new Error('internal details'), { detail });
    const japanese = settingsErrorMessage(cause, 'settings.saveFailed');
    setLocale('en');
    const english = settingsErrorMessage(cause, 'settings.saveFailed');
    for (const message of [japanese, english]) {
      expect(message).toContain('review-profile');
      expect(message).toContain(rule);
    }
    expect(japanese).toMatch(/\p{Script=Hiragana}/u);
    expect(english).not.toMatch(/\p{Script=Hiragana}/u);
  });

  it('displays the registered project and keeps the localized underlying validation error', () => {
    const cause = Object.assign(new Error('internal details'), {
      detail: { key: 'settings.unknownProfile', variables: { name: 'base-profile', project: 'registered-project' } },
    });
    const japanese = settingsErrorMessage(cause, 'settings.saveFailed');
    setLocale('en');
    const english = settingsErrorMessage(cause, 'settings.saveFailed');
    for (const message of [japanese, english]) {
      expect(message).toContain('registered-project');
      expect(message).toContain('base-profile');
      expect(message).not.toContain('internal details');
    }
    expect(japanese).toMatch(/プロジェクト/u);
    expect(english).toMatch(/project/u);
  });

  it('switches the translated label to English and persists the choice', () => {
    let stored = '';
    const storage = {
      getItem: vi.fn(() => stored),
      setItem: vi.fn((_key: string, value: string) => { stored = value; }),
    };
    vi.stubGlobal('localStorage', storage);

    const japanese = t('app.createTask');
    expect(japanese).toMatch(/\S/u);
    expect(japanese).not.toBe('app.createTask');
    expect(setLocale('en')).toBe('en');
    expect(getLocale()).toBe('en');
    expect(t('app.createTask')).toMatch(/\S/u);
    expect(t('app.createTask')).not.toBe(japanese);
    expect(t('app.createTask')).not.toBe('app.createTask');
    expect(storage.setItem).toHaveBeenCalledWith('takt.ui.locale', 'en');
  });

  it('translates static text, placeholder, title, and aria label attributes', () => {
    const text = new TranslationNode('app.createTask');
    const placeholder = new TranslationNode('app.messagePlaceholder', 'data-i18n-placeholder');
    const title = new TranslationNode('app.sendShortcut', 'data-i18n-title');
    const aria = new TranslationNode('app.close', 'data-i18n-aria-label');
    const root = {
      documentElement: { lang: '' },
      querySelectorAll: () => [text, placeholder, title, aria],
    };

    setLocale('en');
    applyTranslations(root);

    expect(text.textContent).toBe(t('app.createTask'));
    expect(placeholder.placeholder).toBe(t('app.messagePlaceholder'));
    expect(title.title).toBe(t('app.sendShortcut'));
    expect(aria.getAttribute('aria-label')).toBe(t('app.close'));
    expect(root.documentElement.lang).toBe('en');
  });
});
