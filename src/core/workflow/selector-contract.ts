import { isProxy } from 'node:util/types';
import type { AgentResponse } from '../models/types.js';
import { projectNativeStructuredOutputSchema } from '../models/native-structured-output-schema.js';
import { getErrorMessage } from '../../shared/utils/index.js';
import { sanitizeSensitiveText, sanitizeTextWithValues } from '../../shared/utils/sensitive-text.js';
import {
  collectSensitiveStringValues,
  MAX_INSPECTED_BYTES_PER_SOURCE,
  sanitizeSensitiveValueWithStringReplacer,
} from '../../shared/utils/sensitive-value.js';
import { truncateUtf8 } from '../../shared/utils/utf8.js';
import { parseStructuredOutputObject } from '../../agents/structured-caller/shared.js';
import {
  StructuredAgentContractError,
  StructuredOutputRejectedError,
} from '../../agents/structured-caller/transport.js';
import { validateStructuredOutputAgainstSchema } from './engine/structured-output-schema-validator.js';
import { getAgentOutputContext } from '../../shared/utils/agent-output.js';

export interface SelectorCandidate {
  readonly name: string;
  readonly description: string;
}

export interface SelectorResponseLabel {
  readonly label: string;
}

export interface SelectorContract {
  readonly providerSchema: Record<string, unknown>;
  readonly validationSchema: Record<string, unknown>;
  readonly candidateIds: readonly string[];
}

export const SELECTOR_READ_ONLY_TOOLS = ['Read', 'Glob', 'Grep'] as const;
const RETURNED_IDS_MAX_BYTES = 512;
// The shared collector silently stops at 10,000 nodes.
const MAX_DIAGNOSTIC_OUTPUT_NODES = 1_000;
const OMITTED_DIAGNOSTIC = 'Selector returned invalid structured output (diagnostic values omitted)';

export function buildSelectorGuidanceLines(selectorInstruction: string | undefined): readonly string[] {
  return selectorInstruction === undefined
    ? []
    : ['', `Selector guidance:\n${selectorInstruction}`];
}

export function createSelectorContract(
  candidates: readonly SelectorCandidate[],
  maxSelected?: number,
): SelectorContract {
  const candidateIds = candidates.map(({ name }) => name);
  const selectedIds: Record<string, unknown> = {
    type: 'array',
    uniqueItems: true,
    items: { type: 'string', enum: candidateIds },
  };
  if (maxSelected !== undefined) selectedIds.maxItems = maxSelected;
  const validationSchema: Record<string, unknown> = {
    type: 'object',
    additionalProperties: false,
    properties: {
      selected_ids: selectedIds,
      rationale: { type: 'string' },
    },
    required: ['selected_ids', 'rationale'],
  };
  return {
    providerSchema: projectNativeStructuredOutputSchema(validationSchema),
    validationSchema,
    candidateIds,
  };
}

type Redact = (text: string, additionalValues?: ReadonlySet<string>) => string;

export function createSelectorRedactor(
  knownValues: ReadonlySet<string>,
  finish: (text: string) => string = (text) => text,
): Redact {
  return (text, additionalValues) => {
    const values = additionalValues === undefined ? knownValues : new Set([...knownValues, ...additionalValues]);
    return finish(sanitizeTextWithValues(text, values));
  };
}

function redactJsonKeys(value: unknown, redact: (text: string) => string): unknown {
  if (Array.isArray(value)) return value.map((item) => redactJsonKeys(item, redact));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [redact(key), redactJsonKeys(item, redact)]));
  }
  return value;
}

/**
 * Match learned values in raw strings before generic masking changes embedded text.
 * The shared sanitizer still masks all values under a secret key.
 */
function renderIds(ids: unknown, redact: Redact): string {
  const redactString = (text: string) => sanitizeSensitiveText(redact(text));
  const sanitized = sanitizeSensitiveValueWithStringReplacer(ids, (text) => ({ value: redactString(text) }));
  return JSON.stringify(redactJsonKeys(sanitized, redactString));
}

function renderReturnedIds(returned: unknown, redact: Redact): string {
  const rendered = renderIds(returned, redact);
  const truncated = truncateUtf8(rendered, RETURNED_IDS_MAX_BYTES).value;
  return truncated === rendered ? rendered : `${truncated}... (truncated)`;
}

function canInspectRejectedOutput(output: Record<string, unknown>): boolean {
  const pending: unknown[] = [output];
  const seen = new WeakSet<object>();
  let remainingNodes = MAX_DIAGNOSTIC_OUTPUT_NODES - 1;
  while (pending.length > 0) {
    const value = pending.pop();
    if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      continue;
    }
    if (typeof value !== 'object' || isProxy(value) || seen.has(value)) return false;
    seen.add(value);

    const isArray = Array.isArray(value);
    const prototype = Object.getPrototypeOf(value);
    if (isArray ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) return false;
    if (isArray && value.length > MAX_DIAGNOSTIC_OUTPUT_NODES) return false;
    const keys = Reflect.ownKeys(value);
    remainingNodes -= keys.length - (isArray ? 1 : 0);
    if (remainingNodes < 0) return false;
    for (const key of keys) {
      if (isArray && key === 'length') continue;
      const property = Object.getOwnPropertyDescriptor(value, key);
      if (typeof key !== 'string' || !property?.enumerable || !('value' in property)) return false;
      pending.push(property.value);
    }
  }
  return true;
}

function invalidSelectorOutputMessage(
  detail: string,
  structuredOutput: Record<string, unknown> | undefined,
  contract: SelectorContract,
  stepName: string,
  redact: Redact,
  label: SelectorResponseLabel,
): string {
  let redactDiagnostic = redact;
  let diagnosticDetail = detail;
  if (structuredOutput !== undefined) {
    if (!canInspectRejectedOutput(structuredOutput)) return OMITTED_DIAGNOSTIC;
    const { values, inspectedBytes } = collectSensitiveStringValues(structuredOutput, MAX_INSPECTED_BYTES_PER_SOURCE, {
      inspectPropertyNames: true,
    });
    if (inspectedBytes > MAX_INSPECTED_BYTES_PER_SOURCE) return OMITTED_DIAGNOSTIC;
    if (values.size > 0) {
      redactDiagnostic = (text) => redact(text, values);
      const detailValues = new Set(values);
      // Schema errors can quote an unexpected property name as a JSON string.
      for (const value of values) detailValues.add(JSON.stringify(value).slice(1, -1));
      diagnosticDetail = redact(detail, detailValues);
    }
  }

  const returned = structuredOutput?.selected_ids;
  return redactDiagnostic([
    `${label.label} selector for "${stepName}" returned invalid structured output: ${diagnosticDetail}`,
    ...(returned === undefined ? [] : [`returned selected_ids: ${renderReturnedIds(returned, redactDiagnostic)}`]),
    `allowed candidate ids: ${renderIds(contract.candidateIds, redactDiagnostic)}`,
  ].join('; '));
}

function rejectedStructuredOutput(response: AgentResponse): Record<string, unknown> | undefined {
  if (response.structuredOutput !== undefined) return response.structuredOutput;
  try {
    return parseStructuredOutputObject(response.content);
  } catch {
    return undefined;
  }
}

/**
 * The transport, or the provider itself, rejects an out-of-contract selection before
 * `validateSelectorResponse` runs, so its error names neither the selector nor the candidates.
 */
export function describeSelectorError(
  error: unknown,
  contract: SelectorContract,
  stepName: string,
  redact: Redact,
  label: SelectorResponseLabel,
): string {
  if (error instanceof StructuredOutputRejectedError) {
    return invalidSelectorOutputMessage(
      error.message,
      error.rejectedStructuredOutput,
      contract,
      stepName,
      redact,
      label,
    );
  }
  return error instanceof StructuredAgentContractError
    ? invalidSelectorOutputMessage(
      error.message,
      rejectedStructuredOutput(error.response),
      contract,
      stepName,
      redact,
      label,
    )
    : redact(getErrorMessage(error));
}

export function validateSelectorResponse(
  response: AgentResponse,
  contract: SelectorContract,
  stepName: string,
  redact: Redact,
  label: SelectorResponseLabel,
): { readonly selectedIds: readonly string[]; readonly rationale: string } {
  if (response.status !== 'done') {
    const category = response.failureCategory ?? response.errorKind;
    const detail = redact(response.error ?? response.content).trim();
    const diagnostics = [
      `status "${response.status}"`,
      ...(category === undefined ? [] : [`category "${category}"`]),
      ...(detail.length === 0 ? [] : [detail]),
    ].join(': ');
    throw new Error(`${label.label} selector for "${stepName}" failed with ${diagnostics}`);
  }
  const { structuredOutput } = getAgentOutputContext(response).original;
  try {
    validateStructuredOutputAgainstSchema(structuredOutput, contract.validationSchema);
  } catch (error) {
    throw new Error(invalidSelectorOutputMessage(
      getErrorMessage(error),
      structuredOutput,
      contract,
      stepName,
      redact,
      label,
    ));
  }
  const selection = structuredOutput as {
    readonly selected_ids: readonly string[];
    readonly rationale: string;
  };
  return {
    selectedIds: selection.selected_ids,
    rationale: redact(selection.rationale),
  };
}
