import type { WorkflowRoute, WorkflowStepOutline } from '../workflow-outline.js';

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
        rows.push({ kind: 'branch', ...position, route, target, relationship });
      }
    }
  }

  const primary: FlowPath = { rows: [], guides: [] };
  if (initial !== undefined) visit(initial, primary);
  const remaining: FlowPath = { rows: [], guides: [] };
  for (const step of steps) if (!visited.has(step)) visit(step, remaining);
  return { primary, remaining };
}

export function WorkflowFlow({ steps, byName, initial, selectedIndex, onSelect }: {
  steps: readonly WorkflowStepOutline[];
  byName: ReadonlyMap<string, WorkflowStepOutline>;
  initial: WorkflowStepOutline | undefined;
  selectedIndex: number | undefined;
  onSelect: (index: number) => void;
}) {
  const { primary, remaining } = outlinePaths(steps, byName, initial);
  return <div className="workflow-flow" role="region" aria-label="Workflow のフロー">
    {primary.rows.length > 0 ? <FlowRows path={primary} label="開始" entry selectedIndex={selectedIndex} onSelect={onSelect} />
      : <p className="small">開始ステップを確認してください。</p>}
    {remaining.rows.length > 0 && <FlowRows path={remaining} label="ほかのステップ" entry={false} selectedIndex={selectedIndex} onSelect={onSelect} />}
  </div>;
}

function FlowRows({ path: { rows, guides }, label, entry, selectedIndex, onSelect }: {
  path: FlowPath;
  label: string;
  entry: boolean;
  selectedIndex: number | undefined;
  onSelect: (index: number) => void;
}) {
  const deepest = rows.reduce((depth, row) => Math.max(depth, row.depth), 0);
  return <section className="workflow-flow-group" aria-label={label} data-entry={entry || undefined}>
    <h4>{label}</h4>
    <ol className="workflow-flow-list" style={{ minInlineSize: `calc(${deepest} * var(--flow-indent) + 6rem)` }}>
      {rows.map((row, index) => {
        const condition = row.kind === 'step' ? row.condition : row.route.condition;
        const disconnected = condition === undefined && (!entry || index !== 0);
        return <li key={index} className="workflow-flow-row" data-root={disconnected || undefined}
          style={{ marginInlineStart: `calc(${row.depth} * var(--flow-indent))` }}>
          {!disconnected && <div className="workflow-flow-edge" data-fork={row.fromFork || undefined} aria-hidden={condition === undefined || undefined}>
            {condition}
          </div>}
          <FlowDestination row={row} selectedIndex={selectedIndex} onSelect={onSelect} />
        </li>;
      })}
      {guides.map(({ depth, startRow, endRow }) => <li key={`guide:${startRow}`} aria-hidden="true" className="workflow-flow-guide"
        style={{ gridRow: `${startRow + 1} / ${endRow + 1}`, insetInlineStart: `calc(var(--flow-anchor) + ${depth} * var(--flow-indent))` }} />)}
    </ol>
  </section>;
}

function FlowDestination({ row, selectedIndex, onSelect }: {
  row: FlowRow;
  selectedIndex: number | undefined;
  onSelect: (index: number) => void;
}) {
  if (row.kind === 'step') {
    return <button type="button" className="workflow-flow-step" aria-label={`${row.step.title} のステップを開く`}
      aria-current={row.step.index === selectedIndex ? 'step' : undefined} onClick={() => onSelect(row.step.index)}>
      <strong>{row.step.title}</strong>
      {row.step.call !== undefined && <span className="small">サブ Workflow · {row.step.call}</span>}
      {row.step.parallel && <span className="small">並列</span>}
    </button>;
  }
  const { target, route, relationship } = row;
  if (target !== undefined) {
    return <button type="button" className="workflow-flow-reference" onClick={() => onSelect(target.index)}>
      {relationship === 'loop' ? `${target.title} に戻る` : `${target.title} に合流`}
    </button>;
  }
  return <span className="workflow-flow-end" data-kind={route.kind}>
    {route.kind === 'step' ? `遷移先を確認 · ${route.destination}`
      : route.kind === 'return' ? `戻り値 · ${route.destination}` : route.destination}
  </span>;
}
