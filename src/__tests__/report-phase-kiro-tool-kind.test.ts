import { describe, it, expect } from 'vitest';
import { detectReportPhaseToolCall } from '../core/workflow/report-phase-runner.js';
import { reportPhaseEventTools, reportPhaseToolsMatchByKindOnly } from '../core/workflow/report-phase-tools.js';
import type { StreamEvent } from '../shared/types/provider.js';

// Kiro V3 reports `title` (display label, free text for shell calls) as `tool`
// and the permission capability as `kind`. Report-phase checks use `kind`.
function kiroToolUse(id: string, title: string, kind?: string): StreamEvent {
  return { type: 'tool_use', data: { id, tool: title, input: {}, ...(kind === undefined ? {} : { kind }) } };
}

describe('report-phase tool check with Kiro V3 tool kinds', () => {
  const allowed = new Set(reportPhaseEventTools('kiro'));
  const matchByKindOnly = reportPhaseToolsMatchByKindOnly('kiro');

  it('Given a Kiro read call titled "Read File", When checked, Then it is allowed by kind', () => {
    const calls = new Map<string, string>();
    expect(detectReportPhaseToolCall(kiroToolUse('t1', 'Read File', 'read'), allowed, calls, matchByKindOnly)).toBeUndefined();
    expect(calls.get('t1')).toBe('Read File');
  });

  it('Given a Kiro grep call (kind search), When checked, Then it is allowed', () => {
    expect(detectReportPhaseToolCall(kiroToolUse('t2', 'Grep Search', 'search'), allowed, new Map(), matchByKindOnly)).toBeUndefined();
  });

  it('Given a Kiro shell call with a model-written title, When checked, Then it is rejected', () => {
    const error = detectReportPhaseToolCall(kiroToolUse('t3', '実装箇所の行番号を確認する', 'execute'), allowed, new Map(), matchByKindOnly);
    expect(error?.message).toContain('実装箇所の行番号を確認する');
  });

  it('Given a Kiro edit call, When checked, Then it is rejected', () => {
    expect(detectReportPhaseToolCall(kiroToolUse('t4', 'Write File', 'edit'), allowed, new Map(), matchByKindOnly)).toBeDefined();
  });

  it('Given an event without kind whose tool name is not allowed, When checked, Then it is rejected', () => {
    expect(detectReportPhaseToolCall(kiroToolUse('t5', 'Read File'), allowed, new Map(), matchByKindOnly)).toBeDefined();
  });

  it('Given a Kiro call without kind whose tool is an allowed name, When kind-only matching applies, Then it is rejected', () => {
    expect(detectReportPhaseToolCall(kiroToolUse('t8', 'read'), allowed, new Map(), matchByKindOnly)).toBeDefined();
  });

  it('Given a Kiro execute call whose title spoofs an allowed name, When checked, Then it is rejected', () => {
    expect(detectReportPhaseToolCall(kiroToolUse('t6', 'read', 'execute'), allowed, new Map(), matchByKindOnly)).toBeDefined();
    expect(detectReportPhaseToolCall(kiroToolUse('t7', 'search', 'edit'), allowed, new Map(), matchByKindOnly)).toBeDefined();
  });
});
