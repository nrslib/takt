export type SpeechInputError = 'not-allowed' | 'recognition-failed';

export interface SpeechInputController {
  readonly supported: boolean;
  start(lang: string): void;
  stop(): void;
  abort(): void;
}

export declare function createSpeechInput(options: {
  onTranscript: (text: string) => void;
  onListeningChange: (listening: boolean) => void;
  onError: (error: SpeechInputError) => void;
}): SpeechInputController;
