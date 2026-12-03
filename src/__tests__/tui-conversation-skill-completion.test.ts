import { createElement, useState } from 'react';
import { Text, useInput } from 'ink';
import { cleanup, render } from 'ink-testing-library';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useSkillCompletion } from '../features/tui/useSkillCompletion.js';
import { useConversationSkillCompletion } from '../features/tui/useConversationSkillCompletion.js';
import type { SlashCompletion } from '../features/tui/slashCompletion.js';

vi.mock('../features/tui/useSkillCompletion.js', () => ({ useSkillCompletion: vi.fn() }));
beforeEach(() => { vi.mocked(useSkillCompletion).mockReset(); });
afterEach(cleanup);

function Probe({ enabled = true, fallback = [] }: { enabled?: boolean; fallback?: readonly SlashCompletion[] }) {
  const [draft, setDraft] = useState('initial');
  const completion = useConversationSkillCompletion(draft, enabled, fallback);
  useInput((input, key) => {
    if (key.ctrl && input === 'r') { completion.reset(); return; }
    completion.handleInput(key, (text) => { setDraft(text); completion.reset(); });
  });
  return createElement(Text, {}, `draft:${draft}|selected:${completion.completionIndex}|${completion.completions.map((item) => item.command).join(',')}`);
}

it('completes a unique skill without adding whitespace', async () => {
  vi.mocked(useSkillCompletion).mockReturnValue({ active: true, candidates: [{ command: '/skill:claude:', description: '' }] });
  const app = render(createElement(Probe));
  await vi.waitFor(() => expect(app.lastFrame()).toContain('/skill:claude:'));
  app.stdin.write('\t');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('draft:/skill:claude:|'));
});

it('shows multiple candidates on the first TAB and accepts on the second TAB', async () => {
  vi.mocked(useSkillCompletion).mockReturnValue({ active: true, candidates: [
    { command: '/skill:claude:coding', description: '' }, { command: '/skill:claude:copy', description: '' },
  ] });
  const app = render(createElement(Probe));
  await vi.waitFor(() => expect(app.lastFrame()).toContain('/skill:claude:copy'));
  app.stdin.write('\t');
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(app.lastFrame()).toContain('draft:initial|');
  app.stdin.write('\t');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('draft:/skill:claude:coding|'));
});

it('uses arrow selection before accepting a skill candidate', async () => {
  vi.mocked(useSkillCompletion).mockReturnValue({ active: true, candidates: [
    { command: '/skill:claude:coding', description: '' }, { command: '/skill:claude:copy', description: '' },
  ] });
  const app = render(createElement(Probe));
  await vi.waitFor(() => expect(app.lastFrame()).toContain('/skill:claude:copy'));
  app.stdin.write('\x1b[B');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('selected:1|'));
  app.stdin.write('\t');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('draft:/skill:claude:copy|selected:0|'));
});

it('leaves the draft unchanged when no skill candidate exists', async () => {
  vi.mocked(useSkillCompletion).mockReturnValue({ active: true, candidates: [] });
  const app = render(createElement(Probe));
  await vi.waitFor(() => expect(app.lastFrame()).toContain('draft:initial|'));
  app.stdin.write('\t');
  app.stdin.write('\x1b[B');
  expect(app.lastFrame()).toContain('draft:initial|selected:0|');
});

it('preserves trailing whitespace for ordinary slash completion', async () => {
  vi.mocked(useSkillCompletion).mockReturnValue({ active: false, candidates: [] });
  const app = render(createElement(Probe, { fallback: [{ command: '/verify', description: '' }] }));
  await vi.waitFor(() => expect(app.lastFrame()).toContain('/verify'));
  app.stdin.write('\t');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('draft:/verify |'));
});

it('suppresses completion while disabled', async () => {
  vi.mocked(useSkillCompletion).mockReturnValue({ active: false, candidates: [] });
  const app = render(createElement(Probe, { enabled: false, fallback: [{ command: '/verify', description: '' }] }));
  await vi.waitFor(() => expect(app.lastFrame()).toBe('draft:initial|selected:0|'));
  expect(useSkillCompletion).toHaveBeenCalledWith('initial', false);
  app.stdin.write('\t');
  expect(app.lastFrame()).toBe('draft:initial|selected:0|');
});
