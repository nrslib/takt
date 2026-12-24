export function createSpeechInput({ onTranscript, onListeningChange, onError }) {
  const Recognition = globalThis.SpeechRecognition ?? globalThis.webkitSpeechRecognition;
  let active = null;

  function finish(session) {
    if (active !== session) return false;
    active = null;
    session.recognition.onresult = null;
    session.recognition.onerror = null;
    session.recognition.onnomatch = null;
    session.recognition.onend = null;
    onListeningChange(false);
    return true;
  }

  function fail(session, code) {
    if (!finish(session)) return;
    onError(code === 'not-allowed' || code === 'service-not-allowed' ? 'not-allowed' : 'recognition-failed');
  }

  return {
    supported: typeof Recognition === 'function',
    start(lang) {
      if (typeof Recognition !== 'function' || active !== null) return;
      let session;
      try {
        const recognition = new Recognition();
        session = { recognition, results: [] };
        active = session;
        recognition.lang = lang;
        recognition.continuous = false;
        recognition.interimResults = false;
        recognition.onresult = (event) => {
          if (active !== session) return;
          for (let index = event.resultIndex; index < event.results.length; index += 1) {
            if (event.results[index].isFinal) session.results[index] = event.results[index][0].transcript;
          }
        };
        recognition.onerror = (event) => fail(session, event.error);
        recognition.onnomatch = () => {
          fail(session, 'recognition-failed');
          recognition.abort();
        };
        recognition.onend = () => {
          const text = session.results.join('');
          if (finish(session) && text !== '') onTranscript(text);
        };
        onListeningChange(true);
        recognition.start();
      } catch (error) {
        const code = error instanceof Error && (error.name === 'NotAllowedError' || error.name === 'SecurityError')
          ? 'not-allowed' : 'recognition-failed';
        if (session !== undefined) fail(session, code);
        else onError(code);
      }
    },
    stop() {
      if (active === null) return;
      const session = active;
      try {
        session.recognition.stop();
      } catch {
        fail(session, 'recognition-failed');
      }
    },
    abort() {
      if (active === null) return;
      const session = active;
      finish(session);
      try {
        session.recognition.abort();
      } catch {
        onError('recognition-failed');
      }
    },
  };
}
