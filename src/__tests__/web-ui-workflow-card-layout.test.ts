import { describe, expect, it } from 'vitest';
import { parseDocument, stringify } from 'yaml';
import { layoutWorkflowCards, positionWorkflowCards } from '../../web-ui/src/features/workflow-editor/workflow-card-layout.js';
import { describeWorkflow } from '../../web-ui/src/features/workflow-editor/workflow-outline.js';

function workflowCards(transitions: Record<string, string[]>) {
  const steps = Object.entries(transitions).map(([name, destinations]) => ({
    name,
    rules: destinations.map((next, index) => ({ condition: `rule ${index + 1}`, next })),
  }));
  const workflow = describeWorkflow(parseDocument(stringify({ name: 'diagram', steps })), undefined)!;
  const automatic = layoutWorkflowCards(workflow.steps, workflow.byName, workflow.initial);
  return positionWorkflowCards(automatic, new Map());
}

describe('Workflow card order', () => {
  it('keeps the branch order and swaps the two destinations in the merge column', () => {
    const { nodes, edges } = workflowCards({ A: ['B', 'C'], B: ['D', 'E'], C: ['D'], D: [], E: [] });
    const [, b, c, d, e] = [...nodes.values()];

    expect(b!.y).toBeLessThan(c!.y);
    expect(d!.x).toBe(e!.x);
    expect(d!.x).toBeGreaterThan(b!.x);
    expect(e!.y).toBe(b!.y);
    expect(d!.y).toBe(c!.y);
    expect(edges.filter(({ to }) => to === d).map(({ from }) => from.title)).toEqual(['B', 'C']);
  });

  it('keeps YAML order when the original branch layout has no crossings', () => {
    const { nodes } = workflowCards({ A: ['B', 'C'], B: ['D'], C: ['E'], D: [], E: [] });
    const [, b, c, d, e] = [...nodes.values()];

    expect(b!.y).toBeLessThan(c!.y);
    expect(d!.y).toBe(b!.y);
    expect(e!.y).toBe(c!.y);
  });

  it('labels every step in a group unreachable from the start', () => {
    const { nodes } = workflowCards({ start: ['finish'], finish: ['COMPLETE'], A: ['B'], B: ['COMPLETE'] });

    expect([...nodes.values()].filter(({ disconnected }) => disconnected).map(({ title }) => title)).toEqual(['A', 'B']);
  });

  it('keeps completion and abort cards separate for different steps', () => {
    const { cards, edges } = workflowCards({ A: ['B', 'C'], B: ['COMPLETE', 'COMPLETE', 'ABORT'], C: ['COMPLETE', 'ABORT'] });

    expect(cards.filter(({ kind }) => kind === 'complete')).toHaveLength(2);
    expect(cards.filter(({ kind }) => kind === 'abort')).toHaveLength(2);
    const completions = edges.filter(({ to }) => to.kind === 'complete');
    expect(completions.map(({ from, conditions }) => [from.title, conditions])).toEqual([
      ['B', ['rule 1', 'rule 2']],
      ['C', ['rule 1']],
    ]);
  });
});
