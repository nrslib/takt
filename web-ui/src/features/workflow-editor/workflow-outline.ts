import { isMap, isNode, isScalar, isSeq, type Document } from 'yaml';
import type { ResolvedWorkflowDraftStep } from '../../../../src/features/web-ui/workflow-draft-step.js';
import { workflowYamlValue } from './workflow-yaml-value.js';

export interface WorkflowRoute {
  condition: string;
  destination: string;
  kind: 'step' | 'complete' | 'abort' | 'return';
}

export interface WorkflowStepOutline {
  index: number;
  sourceOffset?: number;
  sourceIdentity?: string;
  name?: string;
  title: string;
  description?: string;
  call?: string;
  parallel: boolean;
  dynamicParallel: boolean;
  routes: readonly WorkflowRoute[];
  fields: readonly { label: string; value: unknown }[];
}

type ResolvedWorkflowStep = ResolvedWorkflowDraftStep & { readonly title?: string };

export function describeWorkflow(document: Document, resolvedSteps: readonly ResolvedWorkflowStep[] | undefined) {
  if (document.errors.length > 0 || !isMap(document.contents)) return undefined;
  const workflow = document.contents;
  const read = (key: string) => workflowYamlValue(document, workflow.get(key, true));
  const items = read('steps');
  const steps = isSeq(items) ? items.items.map((item, index) => ({
    ...describeWorkflowStep(document, workflowYamlValue(document, item), index, resolvedSteps?.[index]),
    sourceOffset: isNode(item) ? item.range?.[0] : undefined,
  })) : [];
  const byName = uniqueWorkflowSteps(steps, (step) => step.name);
  const initialStep = read('initial_step');
  return {
    name: read('name'),
    description: read('description'),
    initialStep,
    maxSteps: read('max_steps'),
    steps,
    byName,
    bySource: uniqueWorkflowSteps(steps, (step) => step.sourceIdentity),
    initial: typeof initialStep === 'string' ? byName.get(initialStep) : steps[0],
    extra: workflow.items.filter(({ key }) => !isScalar(key)
      || !['name', 'description', 'initial_step', 'max_steps', 'steps'].includes(String(key.value))),
  };
}

export type WorkflowOutline = NonNullable<ReturnType<typeof describeWorkflow>>;

export function workflowStepKey(step: WorkflowStepOutline, bySource: WorkflowOutline['bySource']): string {
  return step.sourceIdentity !== undefined && bySource.has(step.sourceIdentity) ? step.sourceIdentity : `index:${step.index}`;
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

function describeWorkflowStep(document: Document, item: unknown, index: number, resolved?: ResolvedWorkflowStep): WorkflowStepOutline {
  const mapping = isMap(item) ? item : undefined;
  const read = (key: string) => workflowYamlValue(document, mapping?.get(key, true));
  const localName = stringValue(read('name'));
  const uses = stringValue(read('uses'));
  const name = resolved?.name ?? localName;
  const title = resolved?.title ?? name ?? uses ?? `ステップ ${index + 1}`;
  const sourceIdentity = localName !== undefined ? `name:${localName}`
    : uses !== undefined ? `uses:${uses}` : undefined;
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
  const wait = read('wait');
  const parallel = read('parallel');
  const parallelKind = resolved !== undefined
    ? resolved.parallel : isMap(parallel) ? 'dynamic' : isSeq(parallel) ? 'static' : undefined;
  const onTimeout = resolved === undefined && isMap(wait) ? workflowYamlValue(document, wait.get('on_timeout', true)) : resolved?.onTimeout;
  const timeoutRoute = workflowRoute('タイムアウト', onTimeout, undefined);
  return {
    index,
    sourceIdentity,
    name,
    title,
    description: stringValue(read('description')),
    call: resolved?.call ?? stringValue(read('call')),
    parallel: parallelKind !== undefined,
    dynamicParallel: parallelKind === 'dynamic',
    routes: [...effectiveRoutes, timeoutRoute].filter((route) => route !== undefined),
    fields: fields ?? [{ label: 'ステップの設定', value: item }],
  };
}

function uniqueWorkflowSteps(
  steps: readonly WorkflowStepOutline[], identityOf: (step: WorkflowStepOutline) => string | undefined,
): ReadonlyMap<string, WorkflowStepOutline> {
  const index = new Map<string, WorkflowStepOutline>();
  const duplicate = new Set<string>();
  for (const step of steps) {
    const identity = identityOf(step);
    if (identity === undefined) continue;
    if (index.has(identity)) duplicate.add(identity);
    index.set(identity, step);
  }
  for (const identity of duplicate) index.delete(identity);
  return index;
}
