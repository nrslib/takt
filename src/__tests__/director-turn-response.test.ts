import { expect, it } from 'vitest';
import { getDirectorOutputSchema, parseDirectorResponse } from '../features/director/turnResponse.js';
import { getManagerOutputSchema } from '../features/manager/turnResponse.js';
import { assertStrictStructuredOutputSchema, validateStructuredOutputAgainstSchema } from '../core/workflow/engine/structured-output-schema-validator.js';

const summary = { title: 'Article publication', managerId: `manager-${'a'.repeat(64)}`, repositoryDirectory: '/blog',
  objective: 'Publish articles', compatibility: 'Keep CSV headers, drop the old flag', outOfScope: ['Editing'], acceptanceCriteria: ['List articles'], constraints: [] };
const response = { persona: 'director', status: 'done' as const, content: 'reply', timestamp: new Date() };

it.each(['mock', 'codex'] as const)('requires an assignment in the %s output schema without modifying the manager schema', (provider) => {
  const before = structuredClone(getManagerOutputSchema(provider));
  const schema = getDirectorOutputSchema(provider) as { required: string[]; properties: { summary: { anyOf: { type: string; required: string[]; properties: Record<string, unknown> }[] } } };
  expect(schema.required).toContain('proposalAction');
  const complete = { message: 'Which proposal?', summary: null, proposalAction: null };
  expect(() => validateStructuredOutputAgainstSchema(complete, schema)).not.toThrow();
  expect(() => validateStructuredOutputAgainstSchema({ message: complete.message, summary: complete.summary }, schema)).toThrow();
  const proposal = schema.properties.summary.anyOf.find((branch) => branch.type === 'object')!;
  expect(proposal.required).toEqual(expect.arrayContaining(['managerId', 'repositoryDirectory']));
  expect(proposal.properties.repositoryDirectory).toEqual({ type: 'string' });
  expect(getManagerOutputSchema(provider)).toEqual(before);
});

it('keeps the Codex output schema strict while parsing human replies as non-empty', () => {
  const schema = getDirectorOutputSchema('codex', undefined, true);
  const emptyReply = { message: '', summary: null, proposalAction: null };
  expect(() => assertStrictStructuredOutputSchema(schema)).not.toThrow();
  expect(() => validateStructuredOutputAgainstSchema(emptyReply, getDirectorOutputSchema('codex'))).not.toThrow();
  expect(() => parseDirectorResponse({ ...response, structuredOutput: emptyReply }, 'codex')).toThrow();
  expect(() => parseDirectorResponse({ ...response, structuredOutput: emptyReply }, 'codex', undefined, true)).toThrow();
});

it('keeps empty human replies out of the mock output schema', () => {
  const emptyReply = { message: '', summary: null, proposalAction: null };
  expect(() => validateStructuredOutputAgainstSchema(emptyReply, getDirectorOutputSchema('mock'))).toThrow();
});

it('normalizes Codex nullable fields while preserving the selected manager', () => {
  const parsed = parseDirectorResponse({ ...response, structuredOutput: { message: 'Review the proposal', proposalAction: { kind: 'create' }, summary: {
    ...summary, specifications: { gherkin: 'Feature: Articles', quint: null, alloy: null }, startBranch: null, integrationBranch: null,
  } } }, 'codex');
  expect(parsed).toMatchObject({ proposalAction: { kind: 'create' },
    summary: { ...summary, specifications: { gherkin: 'Feature: Articles' } } });
  expect(parsed.summary).not.toHaveProperty('startBranch');
  expect(parsed.summary).not.toHaveProperty('integrationBranch');
});

it.each([{}, { managerId: 'unknown' }, { repositoryDirectory: 'relative' }, { repositoryDirectory: null }])('rejects an incomplete or invalid director assignment %j', (change) => {
  const proposal = Object.keys(change).length === 0 ? { ...summary, managerId: undefined } : { ...summary, ...change };
  expect(() => parseDirectorResponse({ ...response, structuredOutput: { message: 'Review', proposalAction: { kind: 'create' }, summary: proposal } }, 'mock')).toThrow();
});

it('preserves a candidate question without proposing registration', () => {
  expect(parseDirectorResponse({ ...response, content: JSON.stringify({ message: 'Blog A or Blog B?', summary: null, proposalAction: null }) }, 'mock'))
    .toEqual({ message: 'Blog A or Blog B?', summary: null, proposalAction: null });
});

it.each(['mock', 'codex'] as const)('accepts a notification-only %s event response and still requires a human reply', (provider) => {
  const output = { message: '', summary: null, proposalAction: null };
  const eventSchema = getDirectorOutputSchema(provider, true);
  expect(() => validateStructuredOutputAgainstSchema(output, eventSchema)).not.toThrow();
  expect(() => validateStructuredOutputAgainstSchema({ message: 'Follow-up', summary }, eventSchema)).toThrow();
  expect(parseDirectorResponse({ ...response, structuredOutput: output }, provider, true)).toEqual(output);
  expect(parseDirectorResponse({ ...response, content: JSON.stringify(output) }, provider, true)).toEqual(output);
  expect(() => parseDirectorResponse({ ...response, structuredOutput: { message: 'Follow-up', summary } }, provider, true)).toThrow();
  expect(() => parseDirectorResponse({ ...response, structuredOutput: output }, provider)).toThrow();
});

it('rejects invalid structured output rather than using a valid content proposal', () => {
  expect(() => parseDirectorResponse({ ...response, content: JSON.stringify({ message: 'Review', summary, proposalAction: { kind: 'create' } }),
    structuredOutput: { message: 'Review', proposalAction: { kind: 'create' }, summary: {} } }, 'mock')).toThrow();
});

const proposalId = '11111111-1111-4111-8111-111111111111';

it.each(['mock', 'codex'] as const)('accepts a targeted goal revision with its reason through the %s output contract', (provider) => {
  const proposalAction = { kind: 'create_revision', goalId: proposalId, reason: 'The agreed scope has changed' };
  const output = { message: 'Review the revised agreement', proposalAction, summary: {
    ...summary, specifications: { gherkin: 'Feature: Revised articles', ...(provider === 'codex' ? { quint: null, alloy: null } : {}) },
    ...(provider === 'codex' ? { startBranch: null, integrationBranch: null } : {}),
  } };
  expect(() => validateStructuredOutputAgainstSchema(output, getDirectorOutputSchema(provider))).not.toThrow();
  expect(parseDirectorResponse({ ...response, structuredOutput: output }, provider)).toMatchObject({
    proposalAction, summary: { ...summary, specifications: { gherkin: 'Feature: Revised articles' } },
  });
});

it.each([
  { goalId: undefined }, { goalId: 'unknown' }, { reason: undefined }, { reason: '' }, { reason: '   ' },
])('rejects a goal revision without a valid target and nonblank reason: %j', (change) => {
  const proposalAction = { kind: 'create_revision', goalId: proposalId, reason: 'Scope changed', ...change };
  expect(() => parseDirectorResponse({ ...response, structuredOutput: { message: 'Review', proposalAction, summary } }, 'mock')).toThrow();
});

it.each(['mock', 'codex'] as const)('validates and preserves create, targeted revise and redisplay actions for %s', (provider) => {
  for (const output of [
    { message: 'New proposal', summary, proposalAction: { kind: 'create' } },
    { message: 'Revised proposal', summary, proposalAction: { kind: 'revise', proposalId, revision: 1 } },
    { message: 'Pending proposals', summary: null, proposalAction: { kind: 'redisplay' } },
    { message: 'Which proposal?', summary: null, proposalAction: null },
  ]) {
    // Codex の省略不可フィールドは nullable として渡す。
    const wire = provider === 'codex' && output.summary !== null ? { ...output, summary: {
      ...output.summary, specifications: null, startBranch: null, integrationBranch: null,
    } } : output;
    expect(() => validateStructuredOutputAgainstSchema(wire, getDirectorOutputSchema(provider))).not.toThrow();
    expect(parseDirectorResponse({ ...response, structuredOutput: wire }, provider)).toEqual(output);
  }
});

it.each([
  { kind: 'revise', revision: 1 },
  { kind: 'revise', proposalId, revision: 0 },
  { kind: 'revise', proposalId, revision: Number.MAX_SAFE_INTEGER + 1 },
  { kind: 'revise', proposalId, revision: '1' },
  { kind: 'create', proposalId },
  { kind: 'redisplay', proposalId },
  { kind: 'unknown' },
])('rejects an incomplete or invalid proposal action: %j', (proposalAction) => {
  expect(() => parseDirectorResponse({ ...response, structuredOutput: { message: 'Review', summary, proposalAction } }, 'mock')).toThrow();
});

it.each([
  { summary: null, proposalAction: { kind: 'create' } },
  { summary: null, proposalAction: { kind: 'revise', proposalId, revision: 1 } },
  { summary, proposalAction: { kind: 'redisplay' } },
  { summary, proposalAction: null },
])('rejects an action and summary that describe different operations: %j', (output) => {
  expect(() => parseDirectorResponse({ ...response, structuredOutput: { message: 'Review', ...output } }, 'mock')).toThrow();
});

it.each([
  '{"kind":"redisplay"}',
  '> {"kind":"redisplay"}',
  '```json\n{"kind":"redisplay"}\n```',
  '~~~json\n{"kind":"redisplay"}\n~~~',
  '```json\n{"kind":"redisplay"}',
  '`{"kind":"redisplay"}`',
  '{\\"kind\\":\\"redisplay\\"}',
])('keeps an action example in the reply body as text: %s', (message) => {
  const output = { message, summary: null, proposalAction: null };
  expect(parseDirectorResponse({ ...response, content: JSON.stringify(output) }, 'mock')).toEqual(output);
});

it('does not allow a proposal action on an event turn', () => {
  const output = { message: 'Redisplay', summary: null, proposalAction: { kind: 'redisplay' } };
  expect(() => validateStructuredOutputAgainstSchema(output, getDirectorOutputSchema('mock', true))).toThrow();
  expect(() => parseDirectorResponse({ ...response, structuredOutput: output }, 'mock', true)).toThrow();
});

it.each(['mock', 'codex'] as const)('accepts new proposal lists only in the explicitly requested %s batch mode', (provider) => {
  const drafts = [summary, { ...summary, objective: 'Fix Issue #2' }];
  const wire = { message: 'Two proposals', proposalAction: { kind: 'create_batch' }, summary: provider === 'codex'
    ? drafts.map((item) => ({ ...item, specifications: null, startBranch: null, integrationBranch: null })) : drafts };
  const batchSchema = getDirectorOutputSchema(provider, undefined, true);
  if (provider === 'codex') expect(() => assertStrictStructuredOutputSchema(batchSchema)).not.toThrow();
  expect(() => validateStructuredOutputAgainstSchema(wire, batchSchema)).not.toThrow();
  expect(() => validateStructuredOutputAgainstSchema(wire, getDirectorOutputSchema(provider))).toThrow();
  expect(parseDirectorResponse({ ...response, structuredOutput: wire }, provider, undefined, true))
    .toEqual({ message: wire.message, summary: null, proposalAction: { kind: 'create_batch', summaries: drafts } });
  expect(() => parseDirectorResponse({ ...response, structuredOutput: wire }, provider)).toThrow();
  const single = { message: 'One proposal', proposalAction: { kind: 'create' }, summary: wire.summary[0] };
  expect(() => validateStructuredOutputAgainstSchema(single, batchSchema)).toThrow();
  expect(() => parseDirectorResponse({ ...response, structuredOutput: single }, provider, undefined, true)).toThrow();
  expect(parseDirectorResponse({ ...response, structuredOutput: single }, provider))
    .toMatchObject({ proposalAction: { kind: 'create' }, summary });
  expect(() => parseDirectorResponse({ ...response, structuredOutput: { ...wire, summary: [...wire.summary, { ...summary, repositoryDirectory: 'relative' }] } },
    provider, undefined, true)).toThrow();
  expect(() => parseDirectorResponse({ ...response, structuredOutput: { ...wire, summary: [] } }, provider, undefined, true)).toThrow();
  const clarification = { message: 'Which Issues?', summary: null, proposalAction: null };
  expect(parseDirectorResponse({ ...response, structuredOutput: clarification }, provider, undefined, true)).toEqual(clarification);
});
