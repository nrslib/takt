import type { AcceptedEvent, TurnEvent } from './events.js';

export function isDirectorHumanInstruction({ source, event }: AcceptedEvent): boolean {
  return (source === 'tui' || source === 'slack') && event.kind === 'human_command'
    && event.command.kind === 'message' && event.speaker.namespace !== 'agent';
}

export function assertDirectorManagerHumanMessage(event: TurnEvent): void {
  if (event.kind !== 'human_command' || event.command.kind !== 'message') {
    throw new Error('Manager preparation requires a human message turn');
  }
}
