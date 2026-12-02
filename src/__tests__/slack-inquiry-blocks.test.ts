import { expect, it } from 'vitest';
import { buildSlackInquiry as build } from '../features/manager/slackInquiryBlocks.js';
import type { SectionBlock } from '@slack/types';
import { createInquiry } from '../infra/goals/inquiry.js';
import type { ManagerAssignment } from '../features/manager/startupResolution.js';
import type { PendingQuestion } from '../features/manager/inquiryAnswer.js';

const assignment: ManagerAssignment = { kind: 'repository', repositoryDirectory: '/repo', repositoryDirectories: ['/repo'] };
const buildSlackInquiry = (target: PendingQuestion, _manager: ManagerAssignment, language: 'ja' | 'en') => build(target, language, 'inquiry-marker', 'Manager');
function approval(): PendingQuestion {
  return { goalId: '550e8400-e29b-41d4-a716-446655440000', repositoryDirectory: '/repo', objective: 'Goal',
    question: createInquiry({ kind: 'approval', body: 'Allow?', operation: { toolName: 'Bash', args: 'npm test', cwd: '/repo' } }) };
}

it('preserves full choice values even when Slack button labels need shortening', () => {
  const target = { ...approval(), question: createInquiry({ body: 'Choose', options: ['A'.repeat(100), 'B'] }) };
  const result = buildSlackInquiry(target, assignment, 'ja');
  expect(result.actions.get('option_0')).toEqual({ kind: 'answer', answer: { text: 'A'.repeat(100) } });
  expect(result.actions.get('option_1')).toEqual({ kind: 'answer', answer: { text: 'B' } });
});

it('creates explicit completed and unable reports for operation requests', () => {
  const result = buildSlackInquiry({ ...approval(), question: createInquiry({ kind: 'operation_request', body: 'Login' }) }, assignment, 'en');
  expect([...result.actions.values()]).toEqual([
    { kind: 'answer', answer: { report: 'completed' } }, { kind: 'answer', answer: { report: 'unable' } },
  ]);
});

it('shows a recommendation and its reason with the choices', () => {
  const recommendation = 'Export is safer because it preserves the original data.';
  const target = { ...approval(), question: createInquiry({ body: 'Choose a format', options: ['Export', 'Import'], recommendation }) };
  const result = buildSlackInquiry(target, assignment, 'en');
  const texts = result.blocks.filter((block): block is SectionBlock => block.type === 'section').map(({ text }) => text!.text);
  expect(result.blocks.some((block) => block.type === 'markdown' && block.text.includes(recommendation))).toBe(true);
  expect(texts).toContain('1. Export');
  expect(texts).toContain('2. Import');
});

it('distinguishes choices with the same long prefix using their number and full displayed text', () => {
  const options = [`${'A'.repeat(75)}東`, `${'A'.repeat(75)}西`];
  const result = buildSlackInquiry({ ...approval(), question: createInquiry({ body: 'Q', options }) }, assignment, 'ja');
  const blocks = result.blocks;
  const texts = blocks.filter((block): block is SectionBlock => block.type === 'section').map(({ text }) => text!.text);
  expect(texts).toContain(`1. ${options[0]}`);
  expect(texts).toContain(`2. ${options[1]}`);
  const labels = blocks.filter((block): block is SectionBlock => block.type === 'section')
    .flatMap(({ accessory }) => accessory?.type === 'button' ? [accessory.text.text] : []);
  expect(labels[0]).toMatch(/^1\. /u);
  expect(labels[1]).toMatch(/^2\. /u);
  expect(labels[0]).not.toBe(labels[1]);
});

it('does not offer permission actions for a historical approval', () => {
  expect(buildSlackInquiry(approval(), assignment, 'en').actions.size).toBe(0);
});


it('places the request and its impact before interactive choices and preserves the real question ID', () => {
  const question = createInquiry({ questionType: 'permission',
    body: 'Allow a switch for one task? It affects concurrent commands. [PR #313](https://github.com/org/repo/pull/313)',
    options: ['Allow for one task', 'Decline'], recommendation: 'Decline until all jobs finish.' });
  const target = { ...approval(), question };
  const result = buildSlackInquiry(target, assignment, 'en');
  const contentIndex = result.blocks.findIndex((block) => block.type === 'markdown' && block.text.includes(question.body));
  const optionIndex = result.blocks.findIndex((block) => block.type === 'section' && block.accessory?.type === 'button');
  expect(result.blocks[0]).toMatchObject({ type: 'header', text: { text: expect.stringContaining('Manager｜Response needed') } });
  expect(contentIndex).toBeGreaterThan(0);
  expect(optionIndex).toBeGreaterThan(contentIndex);
  expect(result.text).toContain(question.id);
  expect(result.text).toContain('https://github.com/org/repo/pull/313');
});


it('caps the combined escaped Markdown and directs long inquiries to the TUI', () => {
  const body = '<@🚦'.repeat(4_000) + 'End of question';
  const recommendation = '<!🚦'.repeat(2_000) + 'End of recommendation';
  const question = createInquiry({ body, recommendation, options: ['Keep the original choice'] });
  const result = build({ goalId: null, owner: { kind: 'repository', repositoryDirectory: '/project' }, question },
    'en', 'long-question', 'Manager');
  const markdown = result.blocks.flatMap((block) => block.type === 'markdown' ? [block.text] : []);
  expect(markdown).toHaveLength(2);
  expect(markdown.join('').length).toBeLessThanOrEqual(12_000);
  expect(markdown[0]).toContain('&lt;@🚦');
  expect(markdown[1]).toContain('&lt;!🚦');
  for (const block of markdown) {
    expect(block).not.toMatch(/[\uD800-\uDFFF]/u);
    expect(block).not.toMatch(/(?:&|&l|&lt|<)…$/u);
  }
  expect(result.text).toContain('Use Ctrl+R');
  expect(result.actions.get('option_0')).toMatchObject({ answer: { text: 'Keep the original choice' } });
});
