export interface SummaryPresentation {
  html: string;
  media?: {
    screenshots: string[];
    recordings: Partial<Record<'cli' | 'tui', string>>;
  };
}

export function renderSummaryMedia(container: HTMLElement, media: SummaryPresentation['media']): void;
