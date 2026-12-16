import type { Language } from '../../core/models/types.js';
import { loadTemplate } from './index.js';

export function withNoninteractiveChildCliGuidance(turnPrompt: string, language: Language): string {
  return `${loadTemplate('parts/noninteractive_child_cli', language).trim()}\n\n${turnPrompt}`;
}
