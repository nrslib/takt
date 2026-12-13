import { isMap, isScalar, isSeq, type Document } from 'yaml';
import type { ResolvedWorkflowDraftStep } from '../../../../src/features/web-ui/workflow-draft-step.js';
import { workflowYamlValue } from './workflow-yaml-value.js';

export interface WorkflowRoute {
  condition: string;
  destination: string;
  kind: 'step' | 'complete' | 'abort' | 'return';
}

export interface WorkflowStepOutline {
  index: number;
  name?: string;
  title: string;
  description?: string;
  call?: string;
  parallel: boolean;
  routes: readonly WorkflowRoute[];
  fields: readonly { label: string; value: unknown }[];
}

function workflowRoute(condition: unknown, next: unknown, returned: unknown): WorkflowRoute | undefined {
  if (typeof condition !== 'string' || condition.trim() === '') return undefined;
  if (typeof returned === 'string') return { condition, destination: returned, kind: 'return' };
  if (next === 'COMPLETE') return { condition, destination: '完了', kind: 'complete' };
  if (next === 'ABORT') return { condition, destination: '中止', kind: 'abort' };
  if (typeof next === 'string' && next !== '') return { condition, destination: next, kind: 'step' };
  return undefined;
}

function stringValue(value: unknown) {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

export function describeWorkflowStep(document: Document, item: unknown, index: number, resolved?: ResolvedWorkflowDraftStep): WorkflowStepOutline {
  const mapping = isMap(item) ? item : undefined;
  const read = (key: string) => workflowYamlValue(document, mapping?.get(key, true));
  const name = resolved?.name ?? stringValue(read('name'));
  const title = name ?? stringValue(read('uses')) ?? `ステップ ${index + 1}`;
  const rawRules = read('rules');
  const rules = isSeq(rawRules) ? rawRules.items.map((item) => workflowYamlValue(document, item)) : [];
  const routes = rules.map((rule) => {
    if (!isMap(rule)) return undefined;
    const value = (key: string) => workflowYamlValue(document, rule.get(key, true));
    return workflowRoute(value('condition'), value('next'), value('return'));
  });
  const simpleRules = rules.length > 0 && rules.every((rule, i) => routes[i] !== undefined && isMap(rule)
    && rule.items.every(({ key }) => isScalar(key) && ['condition', 'next', 'return'].includes(String(key.value))));
  const fields = mapping?.items.filter(({ key }) => !isScalar(key) || (key.value !== 'name' && key.value !== 'description'
    && (key.value !== 'rules' || !simpleRules))).map(({ key, value }) => ({ label: isScalar(key) ? String(key.value) : '項目', value }));
  const effectiveRoutes = resolved?.rules?.map(({ condition, next, returned }) => workflowRoute(condition, next, returned)) ?? routes;
  return {
    index,
    name,
    title,
    description: stringValue(read('description')),
    call: resolved?.call ?? stringValue(read('call')),
    parallel: resolved?.parallel ?? read('parallel') !== undefined,
    routes: effectiveRoutes.filter((route) => route !== undefined),
    fields: fields ?? [{ label: 'ステップの設定', value: item }],
  };
}

export function workflowStepsByName(steps: readonly WorkflowStepOutline[]): ReadonlyMap<string, WorkflowStepOutline> {
  const index = new Map<string, WorkflowStepOutline>();
  const duplicate = new Set<string>();
  for (const step of steps) {
    if (step.name === undefined) continue;
    if (index.has(step.name)) duplicate.add(step.name);
    index.set(step.name, step);
  }
  for (const name of duplicate) index.delete(name);
  return index;
}
