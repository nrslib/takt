import { describe, expect, it } from 'vitest';
import { Phase1ToolObservations } from '../shared/tool-activity/phase1-observations.js';

describe('Phase1ToolObservations', () => {
  it('counts event types separately and retains no tool bodies', () => {
    const observations = new Phase1ToolObservations();
    observations.observe({ type: 'tool_use', data: { id: 'a', tool: 'Write', input: { secret: 'input' } } });
    observations.observe({ type: 'tool_use', data: { id: 'b', tool: 'Write', input: {} } });
    observations.observe({ type: 'tool_output', data: { id: 'c', tool: 'Bash', output: 'private output' } });
    observations.observe({ type: 'tool_result', data: { id: 'a', completedToolIds: ['a', 'b'], content: 'private result', isError: false } });
    expect(observations.snapshot()).toEqual([
      { tool: 'Write', toolUse: 2, toolOutput: 0, toolResult: 1 },
      { tool: 'Bash', toolUse: 0, toolOutput: 1, toolResult: 0 },
    ]);
    const snapshot = observations.snapshot();
    observations.observe({ type: 'tool_result', data: { id: 'c', content: '', isError: false } });
    expect(snapshot[1]?.toolResult).toBe(0);
    expect(observations.snapshot()[1]?.toolResult).toBe(1);
  });

  it('does not associate IDs from another call or another attempt', () => {
    const observations = new Phase1ToolObservations();
    observations.observe({ type: 'tool_use', data: { id: 'same', tool: 'Read', input: {} }, toolActivity: { callId: 'first' } });
    observations.observe({ type: 'tool_result', data: { id: 'same', content: '', isError: false }, toolActivity: { callId: 'second' } });
    observations.observe({ type: 'tool_result', data: { content: '', isError: false } });
    expect(observations.snapshot()).toEqual([
      { tool: 'Read', toolUse: 1, toolOutput: 0, toolResult: 0 },
      { tool: undefined, toolUse: 0, toolOutput: 0, toolResult: 2 },
    ]);
    expect(new Phase1ToolObservations().snapshot()).toEqual([]);
  });

  it('ignores non-tool events', () => {
    const observations = new Phase1ToolObservations();
    observations.observe({ type: 'text', data: { text: 'response' } });
    expect(observations.snapshot()).toEqual([]);
  });
});
