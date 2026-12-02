import { describe, expect, it } from 'vitest';
import { composeSkillMessage, isValidSkillName, parseSkillCompletion, parseSkillInput } from '../features/tui/skillInput.js';

describe('skill input', () => {
  it.each(['claude', 'codex', 'opencode'])('parses a leading %s skill and preserves the following instruction', (tool) => {
    expect(parseSkillInput(`/skill:${tool}:review-helper ../secret\n次の行`)).toEqual({
      kind: 'skill', tool, name: 'review-helper', instruction: '../secret\n次の行',
    });
  });

  it('accepts a skill without a following instruction', () => {
    expect(parseSkillInput('/skill:claude:review-helper')).toMatchObject({ kind: 'skill', instruction: '' });
  });

  it.each(['ordinary text', 'text /skill:cl:x', '`/skill:cl:x`', '> /skill:cl:x', '```\n/skill:cl:x\n```'])('keeps nonprefix text %j outside the skill parser', (text) => {
    expect(parseSkillInput(text)).toBeNull();
  });

  it.each(['/skill:', '/skill:claude', '/skill:claude:'])('rejects incomplete syntax %s', (text) => {
    expect(parseSkillInput(text)).toEqual({ kind: 'error', code: 'syntax' });
  });

  it('classifies an unsupported tool before accessing files', () => {
    expect(parseSkillInput('/skill:cursor:review')).toEqual({ kind: 'error', code: 'tool' });
  });

  it.each(['../secret', 'nested/secret', 'nested\\secret', 'review..helper', '.'])('rejects invalid name %s', (name) => {
    expect(isValidSkillName(name)).toBe(false);
    expect(parseSkillInput(`/skill:claude:${name}`)).toEqual({ kind: 'error', code: 'name' });
  });

  it.each(['review-helper', 'review_helper', 'レビュー', 'v1.0', '.hidden'])('allows a safe single name %s', (name) => {
    expect(isValidSkillName(name)).toBe(true);
  });

  it('accepts a complete name starting with a dot for submission', () => {
    expect(parseSkillInput('/skill:claude:.hidden')).toMatchObject({ kind: 'skill', name: '.hidden' });
  });

  it.each(['', 'two names', 'name\0suffix'])('rejects an empty or unsafe name %j', (name) => {
    expect(isValidSkillName(name)).toBe(false);
  });

  it('builds an outgoing message containing the complete skill, directory and following instruction', () => {
    const message = composeSkillMessage({ kind: 'skill', tool: 'claude', name: 'review', instruction: 'この差分を見て' }, {
      directory: '/home/test/.claude/skills/review', content: '# Review\nSee references/rules.md\n',
    });
    expect(message).toContain('# Review\nSee references/rules.md\n');
    expect(message).toContain('/home/test/.claude/skills/review');
    expect(message).toContain('この差分を見て');
  });

  it('builds a message for a skill with no following instruction', () => {
    expect(composeSkillMessage({ kind: 'skill', tool: 'codex', name: 'review', instruction: '' }, {
      directory: '/home/test/.agents/skills/review', content: 'BODY\n',
    }).trim()).toContain('BODY\n');
  });

  it.each([
    ['/skill:', { kind: 'tool', prefix: '' }],
    ['/skill:cl', { kind: 'tool', prefix: 'cl' }],
    ['/skill:claude:', { kind: 'name', tool: 'claude', prefix: '' }],
    ['/skill:codex:rev', { kind: 'name', tool: 'codex', prefix: 'rev' }],
  ])('resolves the completion context for %s', (text, query) => {
    expect(parseSkillCompletion(text as string)).toEqual(query);
  });

  it.each(['claude', 'codex', 'opencode'])('accepts a single dot as a name completion prefix for %s', (tool) => {
    expect(parseSkillCompletion(`/skill:${tool}:.`)).toEqual({ kind: 'name', tool, prefix: '.' });
  });

  it.each(['..', '/', '\\'])('rejects unsafe completion prefix %s', (prefix) => {
    expect(parseSkillCompletion(`/skill:claude:${prefix}`)).toBeNull();
  });

  it.each(['ordinary', '/skill:cursor:re', '/skill:claude:../', '/skill:claude:review /skill:cl', '/skill:cl\n'])('does not complete outside the leading token %j', (text) => {
    expect(parseSkillCompletion(text)).toBeNull();
  });
});
