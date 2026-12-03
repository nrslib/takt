import { Text } from 'ink';
import { cleanup, render } from 'ink-testing-library';
import { createElement } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { listSkillNames } from '../features/tui/skillFiles.js';
import { useSkillCompletion } from '../features/tui/useSkillCompletion.js';

vi.mock('../features/tui/skillFiles.js', () => ({ listSkillNames: vi.fn() }));

beforeEach(() => {
  vi.mocked(listSkillNames).mockReset().mockResolvedValue(['review-helper', 'release-notes']);
});
afterEach(cleanup);

function Probe({ draft, enabled, checkpoint = '' }: { draft: string; enabled: boolean; checkpoint?: string }) {
  const completion = useSkillCompletion(draft, enabled);
  return createElement(Text, {}, `${checkpoint}${completion.active ? 'active|' : ''}${completion.candidates.map((item) => item.command).join('|')}`);
}

it('offers fixed tool candidates without reading skill files', () => {
  const app = render(createElement(Probe, { draft: '/skill:cl', enabled: true }));
  expect(app.lastFrame()).toBe('active|/skill:claude:');
  expect(listSkillNames).not.toHaveBeenCalled();
});

it('filters names from the specified tool and ignores following instructions', async () => {
  const app = render(createElement(Probe, { draft: '/skill:claude:rev', enabled: true }));
  await vi.waitFor(() => expect(app.lastFrame()).toBe('active|/skill:claude:review-helper'));
  expect(listSkillNames).toHaveBeenCalledExactlyOnceWith('claude');
  app.rerender(createElement(Probe, { draft: '/skill:claude:review-helper /skill:cl', enabled: true }));
  await vi.waitFor(() => expect(app.lastFrame()).toBe('active|'));
  expect(listSkillNames).toHaveBeenCalledOnce();
});

it('does not read or offer skills when expansion is disabled', () => {
  const app = render(createElement(Probe, { draft: '/skill:claude:re', enabled: false }));
  expect(app.lastFrame()).toBe('');
  expect(listSkillNames).not.toHaveBeenCalled();
});

it('keeps current candidates when an older lookup finishes after the input changed', async () => {
  let release!: (names: readonly string[]) => void;
  const previous = new Promise<readonly string[]>((resolve) => { release = resolve; });
  vi.mocked(listSkillNames).mockReturnValueOnce(previous).mockResolvedValueOnce(['release-notes']);
  const app = render(createElement(Probe, { draft: '/skill:claude:re', enabled: true }));
  await vi.waitFor(() => expect(listSkillNames).toHaveBeenCalledWith('claude'));
  app.rerender(createElement(Probe, { draft: '/skill:codex:re', enabled: true }));
  await vi.waitFor(() => expect(app.lastFrame()).toBe('active|/skill:codex:release-notes'));
  release(['review-helper']);
  await previous;
  await new Promise<void>((resolve) => setImmediate(resolve));
  app.rerender(createElement(Probe, { draft: '/skill:codex:re', enabled: true, checkpoint: 'settled|' }));
  await vi.waitFor(() => expect(app.lastFrame()).toBe('settled|active|/skill:codex:release-notes'));
});
