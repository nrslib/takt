import { useSyncExternalStore } from 'react';
import { getLocale, subscribeLocaleChange, t } from '../../public/i18n.js';
import type { useSpeechInput } from './use-speech-input.js';

export function SpeechInputButton({ speech }: { speech: ReturnType<typeof useSpeechInput> }) {
  useSyncExternalStore(subscribeLocaleChange, getLocale);
  if (!speech.supported) return null;
  const label = t(speech.listening ? 'speech.stop' : 'speech.start');
  return <div className="speech-input">
    <button type="button" aria-label={label} title={label} aria-pressed={speech.listening}
      disabled={speech.disabled} onClick={speech.toggle}>
      <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
        <rect x="9" y="2" width="6" height="12" rx="3" />
        <path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3m-4 0h8" />
      </svg>
      {t(speech.listening ? 'speech.stopShort' : 'speech.startShort')}
    </button>
    <span role="status">{speech.error !== null
      ? t(speech.error === 'not-allowed' ? 'speech.permission' : 'speech.failed')
      : speech.listening ? t('speech.listening') : ''}</span>
  </div>;
}
