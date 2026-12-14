import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { ModalDialog } from '../../../shared/modal-dialog.js';
import type { WorkflowRoute, WorkflowStepOutline } from '../workflow-outline.js';
import { WorkflowCardDiagram } from './workflow-card-diagram.js';

interface FlowPosition {
  depth: number;
  fromFork: boolean;
}

interface FlowStep extends FlowPosition {
  kind: 'step';
  step: WorkflowStepOutline;
  condition?: string;
}

interface FlowBranch extends FlowPosition {
  kind: 'branch';
  route: WorkflowRoute;
  source: WorkflowStepOutline;
  target?: WorkflowStepOutline;
  relationship?: 'loop' | 'join';
}

type FlowRow = FlowStep | FlowBranch;

interface FlowGuide {
  depth: number;
  startRow: number;
  endRow: number;
}

interface FlowPath {
  rows: FlowRow[];
  guides: FlowGuide[];
}

function outlinePaths(steps: readonly WorkflowStepOutline[], byName: ReadonlyMap<string, WorkflowStepOutline>, initial: WorkflowStepOutline | undefined) {
  const visited = new Set<WorkflowStepOutline>();
  const currentPath = new Set<WorkflowStepOutline>();

  function visit(root: WorkflowStepOutline, { rows, guides }: FlowPath) {
    const stack: Array<{ step: WorkflowStepOutline; depth: number; row: number; next: number }> = [];
    function add(step: WorkflowStepOutline, position: FlowPosition, condition?: string) {
      stack.push({ step, depth: position.depth, row: rows.length, next: 0 });
      rows.push({ kind: 'step', step, ...position, condition });
      visited.add(step);
      currentPath.add(step);
    }
    add(root, { depth: 0, fromFork: false });
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!;
      const route = frame.step.routes[frame.next++];
      if (route === undefined) {
        currentPath.delete(frame.step);
        stack.pop();
        continue;
      }
      const target = route.kind === 'step' ? byName.get(route.destination) : undefined;
      const fromFork = frame.step.routes.length > 1;
      if (fromFork && frame.next === frame.step.routes.length) {
        // The final branch's elbow takes over the guide in its own row.
        guides.push({ depth: frame.depth, startRow: frame.row + 1, endRow: rows.length });
      }
      const position = { depth: frame.depth + Number(fromFork), fromFork };
      if (target !== undefined && !visited.has(target)) {
        add(target, position, route.condition);
      } else {
        const relationship = target === undefined ? undefined : currentPath.has(target) ? 'loop' : 'join';
        rows.push({ kind: 'branch', ...position, route, source: frame.step, target, relationship });
      }
    }
  }

  const primary: FlowPath = { rows: [], guides: [] };
  if (initial !== undefined) visit(initial, primary);
  const remaining: FlowPath = { rows: [], guides: [] };
  for (const step of steps) if (!visited.has(step)) visit(step, remaining);
  return { primary, remaining };
}

type FlowReference = FlowBranch & { target: WorkflowStepOutline };
type SelectStep = (index: number, keepFlowFocus?: true) => void;

export function WorkflowFlow({ steps, byName, initial, title, description, selectedIndex, onSelect }: {
  steps: readonly WorkflowStepOutline[];
  byName: ReadonlyMap<string, WorkflowStepOutline>;
  initial: WorkflowStepOutline | undefined;
  title: string;
  description?: string;
  selectedIndex: number | undefined;
  onSelect: SelectStep;
}) {
  const [expanded, setExpanded] = useState(false);
  const [reference, setReference] = useState<FlowReference>();
  const expandButton = useRef<HTMLButtonElement>(null);
  const paths = useMemo(() => outlinePaths(steps, byName, initial), [steps, byName, initial]);
  const activeReference = reference !== undefined && selectedIndex === reference.target.index &&
    steps[reference.source.index] === reference.source && steps[reference.target.index] === reference.target ? reference : undefined;
  if (reference !== undefined && activeReference === undefined) setReference(undefined);
  const diagram = <FlowDiagram {...paths} selectedIndex={selectedIndex} reference={activeReference}
    onSelect={(index) => { setReference(undefined); onSelect(index); }}
    onFollow={(next) => { setReference(next); onSelect(next.target.index, true); }} />;
  return <>
    <div className="workflow-flow-toolbar">
      <button type="button" ref={expandButton} aria-haspopup="dialog" onClick={() => setExpanded(true)}>フローを拡大</button>
    </div>
    {expanded ? <ModalDialog title={title} className="workflow-flow-dialog" restoreFocusTo={expandButton.current}
      onCancel={() => setExpanded(false)}>
      <WorkflowCardDiagram steps={steps} byName={byName} initial={initial} description={description} selectedIndex={selectedIndex}
        onSelect={(index) => { setReference(undefined); onSelect(index, true); }} onClose={() => setExpanded(false)} />
    </ModalDialog> : diagram}
  </>;
}

function flowStep(container: HTMLElement, index: number): HTMLButtonElement | null {
  return container.querySelector<HTMLButtonElement>(`[data-step-index="${index}"]`);
}

function scrollStep(viewport: HTMLElement, step: HTMLElement) {
  const bounds = viewport.getBoundingClientRect();
  const target = step.getBoundingClientRect();
  const nearest = (start: number, end: number, size: number) =>
    start < 4 ? start - 4 : Math.max(0, Math.min(start - 4, end - size + 4));
  viewport.scrollBy({
    left: nearest(target.left - bounds.left, target.right - bounds.left, viewport.clientWidth),
    top: nearest(target.top - bounds.top, target.bottom - bounds.top, viewport.clientHeight),
    behavior: 'instant',
  });
}

function FlowDiagram({ primary, remaining, selectedIndex, reference, onSelect, onFollow }: {
  primary: FlowPath;
  remaining: FlowPath;
  selectedIndex: number | undefined;
  reference?: FlowReference;
  onSelect: (index: number) => void;
  onFollow: (next: FlowReference) => void;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const deepest = [primary, remaining].reduce((max, { rows }) => rows.reduce((depth, row) => Math.max(depth, row.depth), max), 0);
  useLayoutEffect(() => {
    const frame = requestAnimationFrame(() => {
      const panel = viewport.current;
      if (panel === null) return;
      const selected = panel.querySelector<HTMLElement>('[aria-current="step"]');
      if (selected !== null) scrollStep(panel, selected);
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  function follow(next: FlowReference) {
    onFollow(next);
    const panel = viewport.current;
    if (panel === null) return;
    const target = flowStep(panel, next.target.index);
    if (target === null) return;
    target.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    target.focus({ preventScroll: true });
  }

  const navigation = { selectedIndex, reference, onSelect, onFollow: follow };
  return <div ref={viewport} className="workflow-flow" role="region" aria-label="Workflow のフロー">
    <div ref={canvas} className="workflow-flow-canvas" style={{ minInlineSize: `calc(${deepest} * var(--flow-indent) + 6rem + var(--flow-gutter))` }}>
      {primary.rows.length > 0 ? <FlowRows path={primary} label="開始" entry {...navigation} />
        : <p className="small">開始ステップを確認してください。</p>}
      {remaining.rows.length > 0 && <FlowRows path={remaining} label="ほかのステップ" entry={false} {...navigation} />}
      {reference !== undefined && <FlowConnection canvas={canvas} source={reference.source.index} destination={reference.target.index} />}
    </div>
  </div>;
}

function FlowConnection({ canvas, source, destination }: {
  canvas: RefObject<HTMLDivElement | null>;
  source: number;
  destination: number;
}) {
  const [path, setPath] = useState('');
  useLayoutEffect(() => {
    const surface = canvas.current;
    if (surface === null) return;
    const from = flowStep(surface, source);
    const to = flowStep(surface, destination);
    if (from === null || to === null) return;
    const measure = () => {
      const bounds = surface.getBoundingClientRect();
      const start = from.getBoundingClientRect();
      const end = to.getBoundingClientRect();
      const startX = start.right - bounds.left;
      const endX = end.right - bounds.left;
      const startY = start.top - bounds.top + start.height * (source === destination ? 1 / 3 : 0.5);
      const endY = end.top - bounds.top + end.height * (source === destination ? 2 / 3 : 0.5);
      const rail = bounds.width - 8;
      setPath(`M ${startX} ${startY} H ${rail} V ${endY} H ${endX} m 5 -4 l -5 4 l 5 4`);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(surface);
    observer.observe(from);
    if (to !== from) observer.observe(to);
    return () => observer.disconnect();
  }, [canvas, source, destination]);
  return <svg className="workflow-flow-connection" aria-hidden="true">
    <path d={path} />
  </svg>;
}

type FlowNavigation = {
  selectedIndex: number | undefined;
  reference?: FlowReference;
  onSelect: (index: number) => void;
  onFollow: (next: FlowReference) => void;
};

function FlowRows({ path: { rows, guides }, label, entry, ...navigation }: {
  path: FlowPath;
  label: string;
  entry: boolean;
} & FlowNavigation) {
  return <section className="workflow-flow-group" aria-label={label} data-entry={entry || undefined}>
    <h4>{label}</h4>
    <ol className="workflow-flow-list">
      {rows.map((row, index) => {
        const condition = row.kind === 'step' ? row.condition : row.route.condition;
        const disconnected = condition === undefined && (!entry || index !== 0);
        return <li key={index} className="workflow-flow-row" data-root={disconnected || undefined}
          style={{ marginInlineStart: `calc(${row.depth} * var(--flow-indent))` }}>
          {!disconnected && <div className="workflow-flow-edge" data-fork={row.fromFork || undefined} aria-hidden={condition === undefined || undefined}>
            {condition}
          </div>}
          <FlowDestination row={row} {...navigation} />
        </li>;
      })}
      {guides.map(({ depth, startRow, endRow }) => <li key={`guide:${startRow}`} aria-hidden="true" className="workflow-flow-guide"
        style={{ gridRow: `${startRow + 1} / ${endRow + 1}`, insetInlineStart: `calc(var(--flow-anchor) + ${depth} * var(--flow-indent))` }} />)}
    </ol>
  </section>;
}

function FlowDestination({ row, selectedIndex, reference, onSelect, onFollow }: { row: FlowRow } & FlowNavigation) {
  if (row.kind === 'step') {
    return <button type="button" className="workflow-flow-step" aria-label={`${row.step.title} のステップを開く`}
      data-step-index={row.step.index} data-route-origin={reference?.source.index === row.step.index || undefined}
      aria-current={row.step.index === selectedIndex ? 'step' : undefined} onClick={() => onSelect(row.step.index)}>
      <strong>{row.step.title}</strong>
      {row.step.call !== undefined && <span className="small">サブ Workflow · {row.step.call}</span>}
      {row.step.parallel && <span className="small">並列</span>}
    </button>;
  }
  const { target, route, relationship } = row;
  if (target !== undefined) {
    return <button type="button" className="workflow-flow-reference" data-active={reference?.route === route || undefined}
      onClick={() => onFollow({ ...row, target })}>
      <span aria-hidden="true">›</span>
      {relationship === 'loop' ? `${target.title} に戻る` : `${target.title} に合流`}
    </button>;
  }
  return <span className="workflow-flow-end" data-kind={route.kind}>
    {route.kind === 'step' ? `遷移先を確認 · ${route.destination}`
      : route.kind === 'return' ? `戻り値 · ${route.destination}` : route.destination}
  </span>;
}
