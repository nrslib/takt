import { describe, expect, it } from 'vitest';
import {
  createSelectorContract,
  createSelectorRedactor,
  describeSelectorError,
  validateSelectorResponse,
} from '../core/workflow/selector-contract.js';
import {
  StructuredAgentContractError,
  StructuredAgentResponseError,
  StructuredOutputRejectedError,
} from '../agents/structured-caller/transport.js';
import { createAgentFailureError } from '../shared/types/agent-failure.js';
import { MAX_INSPECTED_BYTES_PER_SOURCE } from '../shared/utils/sensitive-value.js';
import type { AgentResponse } from '../core/models/types.js';
import { assertStrictStructuredOutputSchema } from '../core/workflow/engine/structured-output-schema-validator.js';

const redact = createSelectorRedactor(new Set());
const candidates = (names: readonly string[]) => names.map((name) => ({
  name,
  description: `${name} description`,
}));

describe('CandidateSelector strict ID selection primitive (C-SHARED-SELECTOR, C-SELECTOR-OUTPUT, C-SELECTOR-FAILFAST)', () => {
  it('combines request and response values before masking an ordinary text field', () => {
    const redactField = createSelectorRedactor(new Set(['spring demo profile']));
    expect(redactField('spring demo profile selected', new Set(['demo profile'])))
      .toBe('[REDACTED] selected');
  });

  describe('createSelectorContract', () => {
    it('should produce a provider-compatible schema and preserve semantic validation constraints (C-SELECTOR-OUTPUT)', () => {
      const contract = createSelectorContract(candidates(['backend', 'transaction', 'backward-compatibility']));

      expect(() => assertStrictStructuredOutputSchema(contract.providerSchema)).not.toThrow();
      expect(contract.providerSchema).toMatchObject({
        type: 'object',
        additionalProperties: false,
        properties: {
          selected_ids: {
            type: 'array',
            items: { type: 'string', enum: ['backend', 'transaction', 'backward-compatibility'] },
          },
          rationale: { type: 'string' },
        },
        required: ['selected_ids', 'rationale'],
      });
      expect(contract.providerSchema).not.toHaveProperty('properties.selected_ids.uniqueItems');
      expect(contract.providerSchema).not.toHaveProperty('properties.selected_ids.maxItems');
      expect(contract.validationSchema).toHaveProperty('properties.selected_ids.uniqueItems', true);
    });

    it('should produce one shared contract shape for all selector consumers (C-SHARED-SELECTOR)', () => {
      const contract = createSelectorContract(candidates(['a', 'b']));
      expect(contract.validationSchema).toMatchObject({
        type: 'object',
        additionalProperties: false,
        properties: {
          selected_ids: { type: 'array', uniqueItems: true, items: { type: 'string', enum: ['a', 'b'] } },
          rationale: { type: 'string' },
        },
        required: ['selected_ids', 'rationale'],
      });
    });

    it('should include maxItems in both schemas when maxSelected is specified (C-SELECTOR-OUTPUT: max_selected)', () => {
      const contract = createSelectorContract(candidates(['a', 'b', 'c']), 2);
      expect(contract.providerSchema).toHaveProperty('properties.selected_ids.maxItems', 2);
      expect(contract.validationSchema).toHaveProperty('properties.selected_ids.maxItems', 2);
      expect(contract.validationSchema).toHaveProperty('properties.selected_ids.uniqueItems', true);
    });
  });

  describe('validateSelectorResponse', () => {
    const poolIds = ['backend', 'transaction', 'backward-compatibility'];
    const poolContract = createSelectorContract(candidates(poolIds));

    it('should accept a valid selection with unique IDs within the pool enum (C-SELECTOR-OUTPUT)', () => {
      const response: AgentResponse = {
        status: 'done',
        content: '',
        structuredOutput: {
          selected_ids: ['backend', 'transaction'],
          rationale: 'task needs backend and transaction expertise',
        },
      } as unknown as AgentResponse;

      const result = validateSelectorResponse(response, poolContract, 'fix', redact, { label: 'Dynamic facet' });
      expect(result.selectedIds).toEqual(['backend', 'transaction']);
      expect(result.rationale).toBe('task needs backend and transaction expertise');
    });

    it('should accept an empty selection (C-SELECTOR-OUTPUT: 空選択は正常)', () => {
      const response: AgentResponse = {
        status: 'done',
        content: '',
        structuredOutput: { selected_ids: [], rationale: 'no extra facets needed' },
      } as unknown as AgentResponse;

      const result = validateSelectorResponse(response, poolContract, 'fix', redact, { label: 'Dynamic facet' });
      expect(result.selectedIds).toEqual([]);
    });

    it('should accept a selection exactly at maxSelected (C-SELECTOR-OUTPUT: 境界値)', () => {
      const contract = createSelectorContract(candidates(poolIds), 2);
      const response: AgentResponse = {
        status: 'done',
        content: '',
        structuredOutput: {
          selected_ids: ['backend', 'transaction'],
          rationale: 'two relevant candidates',
        },
      } as unknown as AgentResponse;

      const result = validateSelectorResponse(
        response,
        contract,
        'fix',
        redact,
        { label: 'Dynamic facet' },
      );
      expect(result.selectedIds).toEqual(['backend', 'transaction']);
    });

    it('should redact a valid selector rationale', () => {
      const response: AgentResponse = {
        status: 'done',
        content: '',
        structuredOutput: { selected_ids: ['backend'], rationale: 'sensitive-value' },
      } as unknown as AgentResponse;

      const result = validateSelectorResponse(
        response,
        poolContract,
        'fix',
        (text) => text.replace('sensitive-value', '[REDACTED]'),
        { label: 'Dynamic facet' },
      );
      expect(result.rationale).toBe('[REDACTED]');
    });

    it('should reject a pool-external ID (C-SELECTOR-FAILFAST: 未知 ID)', () => {
      const response: AgentResponse = {
        status: 'done',
        content: '',
        structuredOutput: { selected_ids: ['unknown-id'], rationale: 'x' },
      } as unknown as AgentResponse;

      const reject = () => validateSelectorResponse(response, poolContract, 'fix', redact, { label: 'Dynamic facet' });

      expect(reject).toThrow('Dynamic facet selector for "fix"');
      expect(reject).toThrow('returned selected_ids: ["unknown-id"]');
      expect(reject).toThrow('allowed candidate ids: ["backend","transaction","backward-compatibility"]');
    });

    it('should reject duplicate IDs (C-SELECTOR-FAILFAST: 重複)', () => {
      const response: AgentResponse = {
        status: 'done',
        content: '',
        structuredOutput: { selected_ids: ['backend', 'backend'], rationale: 'x' },
      } as unknown as AgentResponse;

      expect(() => validateSelectorResponse(response, poolContract, 'fix', redact, { label: 'Dynamic facet' })).toThrow();
    });

    it('should reject a non-array selected_ids (C-SELECTOR-FAILFAST: 非配列)', () => {
      const response: AgentResponse = {
        status: 'done',
        content: '',
        structuredOutput: { selected_ids: 'backend', rationale: 'x' },
      } as unknown as AgentResponse;

      expect(() => validateSelectorResponse(response, poolContract, 'fix', redact, { label: 'Dynamic facet' })).toThrow();
    });

    it('should reject a non-string element in selected_ids (C-SELECTOR-FAILFAST: 非文字列)', () => {
      const response: AgentResponse = {
        status: 'done',
        content: '',
        structuredOutput: { selected_ids: ['backend', 123], rationale: 'x' },
      } as unknown as AgentResponse;

      expect(() => validateSelectorResponse(response, poolContract, 'fix', redact, { label: 'Dynamic facet' })).toThrow();
    });

    it('should reject a missing rationale (C-SELECTOR-OUTPUT: rationale 必須)', () => {
      const response: AgentResponse = {
        status: 'done',
        content: '',
        structuredOutput: { selected_ids: ['backend'] },
      } as unknown as AgentResponse;

      expect(() => validateSelectorResponse(response, poolContract, 'fix', redact, { label: 'Dynamic facet' })).toThrow();
    });

    it('should reject when structured output is absent (C-SELECTOR-FAILFAST: structured output 不成立)', () => {
      const response: AgentResponse = {
        status: 'done',
        content: '',
        structuredOutput: undefined,
      } as unknown as AgentResponse;

      expect(() => validateSelectorResponse(response, poolContract, 'fix', redact, { label: 'Dynamic facet' })).toThrow();
    });

    it('should reject a failed selector response status (C-SELECTOR-FAIL)', () => {
      const response: AgentResponse = {
        status: 'error',
        content: 'fallback detail',
        error: 'sensitive-provider-detail',
        failureCategory: 'provider_error',
      } as unknown as AgentResponse;

      expect(() => validateSelectorResponse(
        response,
        poolContract,
        'fix',
        (text) => text.replace('sensitive-provider-detail', '[REDACTED]'),
        { label: 'Dynamic facet' },
      )).toThrow('status "error": category "provider_error": [REDACTED]');
    });

    it('should reject additional properties in the structured output (strict schema)', () => {
      const response: AgentResponse = {
        status: 'done',
        content: '',
        structuredOutput: {
          selected_ids: ['backend'],
          rationale: 'x',
          extra: 'should not be allowed',
        },
      } as unknown as AgentResponse;

      expect(() => validateSelectorResponse(response, poolContract, 'fix', redact, { label: 'Dynamic facet' })).toThrow();
    });

    it('should reject duplicate IDs even when the count exceeds max_selected (C-SELECTOR-FAILFAST: 重複かつ超過)', () => {
      const response: AgentResponse = {
        status: 'done',
        content: '',
        structuredOutput: { selected_ids: ['backend', 'transaction', 'backward-compatibility', 'backend'], rationale: 'x' },
      } as unknown as AgentResponse;

      expect(() => validateSelectorResponse(response, poolContract, 'fix', redact, { label: 'Dynamic facet' })).toThrow();
    });

    it('should reject a selection above maxSelected in the shared validator (C-SELECTOR-FAILFAST: max_selected)', () => {
      const contract = createSelectorContract(candidates(poolIds), 2);
      const response: AgentResponse = {
        status: 'done',
        content: '',
        structuredOutput: {
          selected_ids: ['backend', 'transaction', 'backward-compatibility'],
          rationale: 'all',
        },
      } as unknown as AgentResponse;

      expect(() => validateSelectorResponse(
        response,
        contract,
        'fix',
        redact,
        { label: 'Dynamic facet' },
      )).toThrow();
    });
  });

  describe('describeSelectorError', () => {
    const contract = createSelectorContract(candidates(['backend', 'transaction']));
    const label = { label: 'Dynamic facet' };
    const rejected = (response: Partial<AgentResponse>) => new StructuredAgentContractError(
      '$.selected_ids[0] must be equal to one of the allowed values',
      { persona: 'selector', status: 'done', content: '', timestamp: new Date(), ...response },
    );

    it.each([
      ['an empty string id', [''], 'returned selected_ids: [""]'],
      ['multiple candidates mixing valid and unknown ids', ['backend', 'unknown-a', 'unknown-b'], 'returned selected_ids: ["backend","unknown-a","unknown-b"]'],
      ['an id containing newlines and control characters', ['line1\nline2\r\t"quoted"'], 'returned selected_ids: ["line1\\nline2\\r\\t\\"quoted\\""]'],
    ])('should safely serialize %s in the failure reason', (_caseName, selectedIds, expectedReturned) => {
      const message = describeSelectorError(
        rejected({ structuredOutput: { selected_ids: selectedIds, rationale: 'x' } }),
        contract,
        'fix',
        redact,
        label,
      );

      expect(message).toContain('Dynamic facet selector for "fix" returned invalid structured output');
      expect(message).toContain(expectedReturned);
      expect(message).toContain('allowed candidate ids: ["backend","transaction"]');
    });

    it('should omit the returned ids when the rejected response is not a JSON object', () => {
      const message = describeSelectorError(rejected({ content: 'I pick backend.' }), contract, 'fix', redact, label);

      expect(message).not.toContain('returned selected_ids');
      expect(message).toContain('allowed candidate ids: ["backend","transaction"]');
    });

    it('should bound the returned ids so one oversized selection cannot flood the failure reason', () => {
      const message = describeSelectorError(
        rejected({ structuredOutput: { selected_ids: ['x'.repeat(2000)], rationale: 'x' } }),
        contract,
        'fix',
        redact,
        label,
      );

      expect(message).not.toContain('x'.repeat(513));
      expect(message).toContain('(truncated)');
      expect(message).toContain('allowed candidate ids: ["backend","transaction"]');
    });

    it('should redact a returned id that needs JSON escaping before it is encoded', () => {
      const message = describeSelectorError(
        rejected({ structuredOutput: { selected_ids: ['pa"ss\\word'], rationale: 'x' } }),
        contract,
        'fix',
        (text) => text.replaceAll('pa"ss\\word', '[REDACTED]'),
        label,
      );

      expect(message).toContain('returned selected_ids: ["[REDACTED]"]');
    });

    const terminalRejected = (
      output: Record<string, unknown>,
      detail = 'Claude terminal structured output validation failed: $.selected_ids[0] must be equal to one of the allowed values',
    ) => new StructuredOutputRejectedError(
      {
        status: 'error',
        content: '',
        error: detail,
      },
      output,
    );

    it('should name the returned and allowed ids when the provider rejected the output itself', () => {
      const message = describeSelectorError(
        terminalRejected({ selected_ids: ['coding'], rationale: 'x' }),
        contract,
        'fix',
        redact,
        label,
      );

      expect(message).toContain('Dynamic facet selector for "fix" returned invalid structured output');
      expect(message).toContain('returned selected_ids: ["coding"]');
      expect(message).toContain('allowed candidate ids: ["backend","transaction"]');
    });

    it('should omit the returned ids line when the rejected output has no selected_ids', () => {
      const message = describeSelectorError(terminalRejected({ rationale: 'x' }), contract, 'fix', redact, label);

      expect(message).not.toContain('returned selected_ids');
      expect(message).toContain('allowed candidate ids: ["backend","transaction"]');
    });

    it('should redact a secret learned from rejected output throughout the selector diagnostic before shortening ids', () => {
      const secret = `synthetic-selector-start"\n${'synthetic-selector-tail'.repeat(30)}`;
      const secretFragment = /synthetic-selector-(?:start|tail)/;
      const message = describeSelectorError(
        terminalRejected({
          selected_ids: { password: secret, id: secret, [secret]: 'transaction' },
          rationale: 'x',
        }, `invalid selection: ${secret}`),
        createSelectorContract(candidates(['backend', secret, 'transaction'])),
        'fix',
        redact,
        label,
      );
      const [detail = '', returnedIds = '', allowedIds = ''] = message.split('; ');

      expect({
        detailPreserved: detail.includes('invalid selection:'),
        secretInDetail: secretFragment.test(detail),
        secretInReturnedIds: secretFragment.test(returnedIds),
        secretInAllowedIds: secretFragment.test(allowedIds),
        returnedIdsTruncated: returnedIds.includes('(truncated)'),
        ordinaryReturnedValuePreserved: returnedIds.includes('"transaction"'),
        ordinaryCandidatesPreserved: allowedIds.startsWith('allowed candidate ids: ["backend",')
          && allowedIds.endsWith(',"transaction"]'),
      }).toEqual({
        detailPreserved: true,
        secretInDetail: false,
        secretInReturnedIds: false,
        secretInAllowedIds: false,
        returnedIdsTruncated: false,
        ordinaryReturnedValuePreserved: true,
        ordinaryCandidatesPreserved: true,
      });
    });

    it('should redact a returned string id using a secret in the rejected rationale', () => {
      const secret = 'synthetic-sibling-value';
      const message = describeSelectorError(
        rejected({ content: JSON.stringify({
          selected_ids: [secret, 'unknown-id'],
          rationale: `password=${secret}`,
        }) }),
        contract,
        'fix',
        redact,
        label,
      );

      expect(message.includes(secret)).toBe(false);
      expect(message).toContain('returned selected_ids: ["[REDACTED]","unknown-id"]');
      expect(message).toContain('allowed candidate ids: ["backend","transaction"]');
    });

    it('should match the whole learned secret before masking embedded assignments', () => {
      const marker = 'synthetic-assignment-prefix';
      const secret = `${marker} password=synthetic-assignment-value`;
      const message = describeSelectorError(
        terminalRejected({ selected_ids: { password: secret, id: secret } }),
        createSelectorContract(candidates(['backend', secret])),
        'fix',
        redact,
        label,
      );

      expect(message.includes(marker)).toBe(false);
    });

    it('should redact an escaped property name in the local validation diagnostic', async () => {
      const marker = 'synthetic-local-validation-value';
      const secret = `${marker}"quoted`;
      const result = Promise.resolve().then(() => validateSelectorResponse(
        {
          persona: 'selector',
          status: 'done',
          content: '',
          structuredOutput: {
            selected_ids: [secret, 'unknown-id'],
            rationale: 'x',
            password: secret,
            [secret]: true,
          },
          timestamp: new Date(),
        },
        contract,
        'fix',
        redact,
        label,
      ));
      await expect(result.catch((error: unknown) => error instanceof Error
        && !error.message.includes(marker)
        && error.message.includes('is not allowed by the schema')
        && error.message.includes('returned selected_ids: ["[REDACTED]","unknown-id"]'),
      )).resolves.toBe(true);
    });

    const uninspectableOutputs = [
      ['too many nodes', (secret: string) => ({
        items: Array.from({ length: 10_001 }, () => null),
        password: secret,
      })],
      ['too many bytes', (secret: string) => ({
        text: 'x'.repeat(MAX_INSPECTED_BYTES_PER_SOURCE + 1),
        password: secret,
      })],
      ['a shared reference', (secret: string) => {
        const shared = { value: secret };
        return { first: shared, password: shared };
      }],
      ['a cycle', (secret: string) => {
        const cycle: Record<string, unknown> = { password: secret };
        cycle.self = cycle;
        return cycle;
      }],
    ] satisfies [string, (secret: string) => unknown][];

    it.each(uninspectableOutputs)('should omit diagnostic values when the rejected output has %s', (_case, makeOutput) => {
      const secret = 'synthetic-uninspectable-value';
      const message = describeSelectorError(
        terminalRejected({
          selected_ids: { id: secret, [secret]: 'unknown-id' },
          extra: makeOutput(secret),
        }, `invalid selection: ${secret}`),
        createSelectorContract(candidates(['backend', secret])),
        secret,
        redact,
        { label: secret },
      );

      expect(message.includes(secret)).toBe(false);
      expect(message).toBe('Selector returned invalid structured output (diagnostic values omitted)');
    });

    it('should redact secrets in object keys at every depth before the returned ids are shortened', () => {
      const secret = 'k'.repeat(600);
      const nested = 'n'.repeat(600);
      const message = describeSelectorError(
        terminalRejected({ selected_ids: { [secret]: { [nested]: [secret] } }, rationale: 'x' }),
        contract,
        'fix',
        (text) => text.replaceAll(secret, '[REDACTED]').replaceAll(nested, '[REDACTED]'),
        label,
      );

      expect(message).toContain('returned selected_ids: {"[REDACTED]":{"[REDACTED]":["[REDACTED]"]}}');
      expect(message).not.toContain('kkkk');
      expect(message).not.toContain('nnnn');
    });

    it.each([
      ['an array', { password: ['hunter2-array'] }],
      ['an object', { api_key: { value: 'hunter2-object' } }],
    ])('should redact %s held under a secret key even when the secret is not a known value', (_name, selectedIds) => {
      const message = describeSelectorError(
        terminalRejected({ selected_ids: selectedIds, rationale: 'x' }),
        contract,
        'fix',
        redact,
        label,
      );

      expect(message).toContain('returned selected_ids:');
      expect(message).not.toContain('hunter2');
    });

    it.each([
      ['a provider failure', createAgentFailureError('provider_error', 'connection reset: {"selected_ids":["coding"]}')],
      ['a rate limit', new StructuredAgentResponseError('rate limited', {
        persona: 'selector',
        status: 'rate_limited',
        content: '{"selected_ids":["coding"]}',
        timestamp: new Date(),
      })],
    ])('should not treat %s as a contract violation', (_name, error) => {
      const message = describeSelectorError(error, contract, 'fix', redact, label);

      expect(message).not.toContain('returned selected_ids');
      expect(message).not.toContain('allowed candidate ids');
    });

    it('should redact a failure that is not a contract violation without adding candidates', () => {
      expect(describeSelectorError(
        new Error('provider unavailable: sensitive-detail'),
        contract,
        'fix',
        (text) => text.replace('sensitive-detail', '[REDACTED]'),
        label,
      )).toBe('provider unavailable: [REDACTED]');
    });
  });
});
