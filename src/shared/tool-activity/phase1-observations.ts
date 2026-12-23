import type { StreamEvent } from '../types/provider.js';
import type { Phase1ToolObservation } from '../types/phase1-recovery.js';

export class Phase1ToolObservations {
  private readonly names = new Map<string, string>();
  private readonly counts = new Map<string | undefined, Phase1ToolObservation>();

  observe(event: StreamEvent): void {
    const key = (id: string): string => JSON.stringify([
      event.toolActivity?.callId, event.toolActivity?.operationId, event.toolActivity?.generation, id,
    ]);
    if (event.type === 'tool_use') {
      this.names.set(key(event.data.id), event.data.tool);
      this.increment(event.data.tool, 'toolUse');
    } else if (event.type === 'tool_output') {
      if (event.data.id !== undefined) this.names.set(key(event.data.id), event.data.tool);
      this.increment(event.data.tool, 'toolOutput');
    } else if (event.type === 'tool_result') {
      const ids = new Set([
        ...(event.data.id === undefined ? [] : [event.data.id]),
        ...(event.data.completedToolIds ?? []),
      ]);
      const tools = ids.size === 0
        ? new Set([undefined])
        : new Set([...ids].map((id) => this.names.get(key(id))));
      for (const tool of tools) this.increment(tool, 'toolResult');
    }
  }

  snapshot(): readonly Phase1ToolObservation[] {
    return [...this.counts.values()].map((counts) => ({ ...counts }));
  }

  private increment(tool: string | undefined, field: 'toolUse' | 'toolOutput' | 'toolResult'): void {
    const counts = this.counts.get(tool) ?? { tool, toolUse: 0, toolOutput: 0, toolResult: 0 };
    this.counts.set(tool, { ...counts, [field]: counts[field] + 1 });
  }
}
