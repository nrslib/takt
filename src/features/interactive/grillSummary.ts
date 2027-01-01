import { loadTemplate } from '../../shared/prompts/index.js';
import { getAssistantSessionPersona } from './assistantMode.js';
import type { ConversationMessage } from './interactive-summary-types.js';
import { createOperationMessage } from './operationFeedback.js';

const taskMarker = '[TASK]';

export function prepareGoPrompt(prompt: string, persona: string, lang: 'en' | 'ja'): string {
  if (!prompt || persona !== getAssistantSessionPersona('grill-me')) return prompt;
  return `${prompt}\n\n${loadTemplate('parts/grill_summary', lang, { taskMarker })}`;
}

// Only a positively identified instruction may reach the action selector.
export function readGoReply(content: string, persona: string, userNote: string) {
  const text = content.trim();
  if (persona !== getAssistantSessionPersona('grill-me')) return { task: text };
  const newline = text.indexOf('\n');
  if (newline > 0 && text.slice(0, newline).trim() === taskMarker) {
    const task = text.slice(newline + 1).trim();
    if (task) return { task };
  }
  // The summary call runs outside the chat session. Carry the note and question into
  // the next turn without making it an instruction eligible for /accept.
  const messages: ConversationMessage[] = [];
  if (userNote.trim()) messages.push({ role: 'user', content: userNote, operationResult: true });
  messages.push(createOperationMessage(text));
  return { question: text, messages };
}
