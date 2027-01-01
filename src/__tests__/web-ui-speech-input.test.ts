import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installSpeechRecognitionMock, type SpeechMock } from './helpers/mock-speech-recognition.js';

describe('Web UI speech input', () => {
  beforeEach(() => {
    vi.stubGlobal('SpeechRecognition', undefined);
    vi.stubGlobal('webkitSpeechRecognition', undefined);
    vi.stubGlobal('__speechMock', undefined);
  });

  afterEach(() => vi.unstubAllGlobals());

  async function setup(mode: Parameters<typeof installSpeechRecognitionMock>[0]) {
    const mock = installSpeechRecognitionMock(mode);
    const onTranscript = vi.fn();
    const onListeningChange = vi.fn();
    const onError = vi.fn();
    const { createSpeechInput } = await import('../../web-ui/public/speech-input.js');
    const input = createSpeechInput({ onTranscript, onListeningChange, onError });
    return { mock, input, onTranscript, onListeningChange, onError };
  }

  function recognition(mock: SpeechMock) {
    const instance = mock.instances.at(-1);
    if (instance === undefined) throw new Error('Speech recognition did not start');
    return instance;
  }

  it.each(['standard', 'webkit'] as const)('uses the %s API and emits recognized text on natural completion', async (mode) => {
    const { mock, input, onTranscript, onListeningChange } = await setup(mode);
    input.start('ja');
    await Promise.resolve();
    const session = recognition(mock);
    expect(session.lang.split('-')[0]).toBe('ja');
    expect(session.starts).toBe(1);
    expect(session.continuous).toBe(false);
    expect(onListeningChange).toHaveBeenLastCalledWith(true);
    session.result([{ transcript: '進捗を教えて', final: true }], 0);
    session.end();
    expect(onTranscript).toHaveBeenCalledExactlyOnceWith('進捗を教えて');
    expect(onListeningChange).toHaveBeenLastCalledWith(false);
    expect(mock.instances).toHaveLength(1);
  });

  it('reports unsupported browsers without constructing a recognizer', async () => {
    const { input, mock, onTranscript } = await setup('unsupported');
    expect(input.supported).toBe(false);
    expect(mock.instances).toHaveLength(0);
    expect(onTranscript).not.toHaveBeenCalled();
  });

  it('uses the current language on each explicit start', async () => {
    const { mock, input } = await setup('standard');
    input.start('ja');
    recognition(mock).end();
    input.start('en');
    expect(recognition(mock).lang.split('-')[0]).toBe('en');
  });

  it('emits the final transcript once without including interim hypotheses', async () => {
    const { mock, input, onTranscript } = await setup('standard');
    input.start('ja');
    const session = recognition(mock);
    session.result([{ transcript: 'マージ', final: false }], 0);
    session.result([{ transcript: 'マージでき', final: false }], 0);
    session.result([{ transcript: 'マージできる？', final: true }], 0);
    session.end();
    expect(onTranscript).toHaveBeenCalledExactlyOnceWith('マージできる？');
  });

  it('allows stop to deliver the final result without restarting recognition', async () => {
    const { mock, input, onTranscript, onListeningChange } = await setup('standard');
    input.start('ja');
    await Promise.resolve();
    const session = recognition(mock);
    input.stop();
    expect(session.stops).toBe(1);
    session.result([{ transcript: '停止までの発話', final: true }], 0);
    session.end();
    expect(onTranscript).toHaveBeenCalledExactlyOnceWith('停止までの発話');
    expect(onListeningChange).toHaveBeenLastCalledWith(false);
    expect(mock.instances).toHaveLength(1);
  });

  it.each(['not-allowed', 'service-not-allowed', 'network', 'no-speech', 'audio-capture'])(
    'discards failed results after %s and accepts a new explicit attempt', async (error) => {
      const { mock, input, onTranscript, onError, onListeningChange } = await setup('standard');
      input.start('ja');
      await Promise.resolve();
      const failed = recognition(mock);
      failed.result([{ transcript: '反映してはいけない', final: true }], 0);
      failed.error(error);
      failed.end();
      expect(onTranscript).not.toHaveBeenCalled();
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onListeningChange).toHaveBeenLastCalledWith(false);
      input.start('ja');
      const retried = recognition(mock);
      retried.result([{ transcript: '再試行の発話', final: true }], 0);
      retried.end();
      expect(onTranscript).toHaveBeenCalledExactlyOnceWith('再試行の発話');
    },
  );

  it('ignores delayed events from an aborted session while a new session is active', async () => {
    const { mock, input, onTranscript, onError, onListeningChange } = await setup('standard');
    input.start('ja');
    await Promise.resolve();
    const old = recognition(mock);
    old.result([{ transcript: '古い下書き', final: true }], 0);
    input.abort();
    expect(old.aborts).toBe(1);
    await Promise.resolve();
    input.start('en');
    await Promise.resolve();
    const current = recognition(mock);
    old.result([{ transcript: '遅延した結果', final: true }], 0);
    old.error('aborted');
    old.end();
    expect(onTranscript).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(onListeningChange).toHaveBeenLastCalledWith(true);
    current.result([{ transcript: 'current draft', final: true }], 0);
    current.end();
    expect(onTranscript).toHaveBeenCalledExactlyOnceWith('current draft');
  });

  it('reports no-match without appending text', async () => {
    const { mock, input, onTranscript, onError } = await setup('standard');
    input.start('ja');
    recognition(mock).noMatch();
    recognition(mock).end();
    expect(onTranscript).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it.each(['NotAllowedError', 'Error'])('recovers after start throws %s without delivering a result', async (name) => {
    const { mock, input, onTranscript, onError, onListeningChange } = await setup('standard');
    mock.startError = Object.assign(new Error('Recognition could not start'), { name });
    input.start('ja');
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onListeningChange).toHaveBeenLastCalledWith(false);
    expect(onTranscript).not.toHaveBeenCalled();
    mock.startError = null;
    input.start('ja');
    recognition(mock).result([{ transcript: '再試行', final: true }], 0);
    recognition(mock).end();
    expect(onTranscript).toHaveBeenCalledExactlyOnceWith('再試行');
  });
});
