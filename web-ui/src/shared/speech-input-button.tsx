import type { useSpeechInput } from './use-speech-input.js';

export function SpeechInputButton({ speech }: { speech: ReturnType<typeof useSpeechInput> }) {
  if (!speech.supported) return null;
  const label = speech.listening ? '音声入力を停止' : '音声入力を開始';
  return <div className="speech-input">
    <button type="button" aria-label={label} title={label} aria-pressed={speech.listening}
      disabled={speech.disabled} onClick={speech.toggle}>
      <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
        <rect x="9" y="2" width="6" height="12" rx="3" />
        <path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3m-4 0h8" />
      </svg>
      {speech.listening ? '停止' : '音声入力'}
    </button>
    <span role="status">{speech.error === 'not-allowed' ? 'マイクの利用を許可してください。'
      : speech.error !== null ? '音声入力に失敗しました。もう一度お試しください。'
        : speech.listening ? '音声入力中' : ''}</span>
  </div>;
}
