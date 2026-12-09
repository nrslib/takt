import { beforeEach, expect, it, vi } from 'vitest';
import { loadSkill, SkillReadError } from '../features/tui/skillFiles.js';
import { prepareSkillSubmission } from '../features/tui/skillSubmission.js';

vi.mock('../features/tui/skillFiles.js', async (original) => ({
  ...(await original<typeof import('../features/tui/skillFiles.js')>()), loadSkill: vi.fn(),
}));

beforeEach(() => { vi.mocked(loadSkill).mockReset(); });

it('preserves ordinary text without reading a skill', async () => {
  const text = '説明 /skill:claude:coding';
  expect(await prepareSkillSubmission(text, 'en')).toEqual({ kind: 'message', text });
  expect(loadSkill).not.toHaveBeenCalled();
});

it.each(['/skill:', '/skill:unknown:coding', '/skill:claude:../secret'])(
  'rejects invalid input %s before loading a skill', async (text) => {
    expect(await prepareSkillSubmission(text, 'en')).toEqual({ kind: 'error', message: expect.any(String) });
    expect(loadSkill).not.toHaveBeenCalled();
  });

it.each(['claude', 'codex', 'opencode'] as const)('expands %s with its directory and following instruction', async (tool) => {
  vi.mocked(loadSkill).mockResolvedValue({ directory: '/skills/coding', content: 'BODY\n' });
  expect(await prepareSkillSubmission(`/skill:${tool}:coding ../secret を説明して`, 'ja')).toEqual({
    kind: 'message', text: `Skill ${tool}:coding\nSkill directory: /skills/coding\n\n<skill>\nBODY\n\n</skill>\n\n../secret を説明して`,
  });
  expect(loadSkill).toHaveBeenCalledExactlyOnceWith(tool, 'coding');
});

it('returns the reference and all attempted paths when reading fails', async () => {
  const paths = ['/home/.agents/skills/coding/SKILL.md', '/home/.codex/skills/coding/SKILL.md'];
  vi.mocked(loadSkill).mockRejectedValue(new SkillReadError(paths, new Error('denied')));
  const result = await prepareSkillSubmission('/skill:codex:coding', 'en');
  expect(result.kind).toBe('error');
  if (result.kind !== 'error') throw new Error('Expected a skill error');
  expect(result.message).toContain('codex:coding');
  for (const path of paths) expect(result.message).toContain(path);
});

it('propagates unexpected failures to the screen error handler', async () => {
  const error = new Error('unexpected failure');
  vi.mocked(loadSkill).mockRejectedValue(error);
  await expect(prepareSkillSubmission('/skill:claude:coding', 'en')).rejects.toBe(error);
});
