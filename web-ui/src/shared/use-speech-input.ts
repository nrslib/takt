import { useLayoutEffect, useRef, useState } from 'react';
import { createSpeechInput, type SpeechInputError } from '../../public/speech-input.js';

export function useSpeechInput(scope: string, enabled: boolean, onTranscript: (text: string) => void) {
  const current = useRef({ enabled, onTranscript });
  const [listening, setListening] = useState(false);
  const [error, setError] = useState<SpeechInputError | null>(null);
  const [speech] = useState(() => createSpeechInput({
    onTranscript: (text) => { if (current.current.enabled) current.current.onTranscript(text); },
    onListeningChange: setListening,
    onError: setError,
  }));

  useLayoutEffect(() => { current.current = { enabled, onTranscript }; }, [enabled, onTranscript]);
  useLayoutEffect(() => () => speech.abort(), [speech, scope, enabled]);

  return {
    supported: speech.supported, listening, error, disabled: !enabled,
    cancel: speech.abort,
    toggle() {
      if (!current.current.enabled) return;
      setError(null);
      if (listening) speech.stop();
      else speech.start(document.documentElement.lang);
    },
  };
}
