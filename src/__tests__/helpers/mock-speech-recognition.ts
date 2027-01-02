export type SpeechApiMode = 'standard' | 'webkit' | 'unsupported';

export interface SpeechMockRecognition {
  lang: string;
  continuous: boolean;
  starts: number;
  stops: number;
  aborts: number;
  result(entries: { transcript: string; final: boolean }[], resultIndex: number): void;
  error(error: string): void;
  noMatch(): void;
  end(): void;
}

export interface SpeechMock {
  instances: SpeechMockRecognition[];
  startError: Error | null;
}

// page.addInitScript でも使うため、この関数は外側の実行時の値に依存しない。
export function installSpeechRecognitionMock(mode: SpeechApiMode): SpeechMock {
  class MockSpeechRecognition extends EventTarget {
    lang = '';
    continuous = false;
    interimResults = false;
    maxAlternatives = 1;
    starts = 0;
    stops = 0;
    aborts = 0;
    onstart: ((event: Event) => void) | null = null;
    onend: ((event: Event) => void) | null = null;
    onerror: ((event: Event & { error: string }) => void) | null = null;
    onresult: ((event: Event & { resultIndex: number; results: ReturnType<MockSpeechRecognition['results']> }) => void) | null = null;
    onnomatch: ((event: Event) => void) | null = null;

    constructor() {
      super();
      instances.push(this);
    }

    start() {
      this.starts += 1;
      if (control.startError !== null) throw control.startError;
      queueMicrotask(() => {
        const event = new Event('start');
        this.onstart?.(event);
        this.dispatchEvent(event);
      });
    }

    stop() {
      this.stops += 1;
    }

    abort() {
      this.aborts += 1;
      queueMicrotask(() => this.end());
    }

    private results(entries: { transcript: string; final: boolean }[]) {
      const results = entries.map(({ transcript, final }) => {
        const alternatives = [{ transcript, confidence: 1 }];
        return Object.assign(alternatives, { isFinal: final, item: (index: number) => alternatives[index] });
      });
      return Object.assign(results, { item: (index: number) => results[index] });
    }

    result(entries: { transcript: string; final: boolean }[], resultIndex: number) {
      const event = Object.assign(new Event('result'), { resultIndex, results: this.results(entries) });
      this.onresult?.(event);
      this.dispatchEvent(event);
    }

    error(error: string) {
      const event = Object.assign(new Event('error'), { error, message: '' });
      this.onerror?.(event);
      this.dispatchEvent(event);
    }

    noMatch() {
      const event = new Event('nomatch');
      this.onnomatch?.(event);
      this.dispatchEvent(event);
    }

    end() {
      const event = new Event('end');
      this.onend?.(event);
      this.dispatchEvent(event);
    }
  }

  const instances: MockSpeechRecognition[] = [];
  const control: SpeechMock = { instances, startError: null };
  Object.defineProperties(globalThis, {
    SpeechRecognition: { configurable: true, writable: true, value: mode === 'standard' ? MockSpeechRecognition : undefined },
    webkitSpeechRecognition: { configurable: true, writable: true, value: mode === 'webkit' ? MockSpeechRecognition : undefined },
    __speechMock: { configurable: true, writable: true, value: control },
  });
  return control;
}
