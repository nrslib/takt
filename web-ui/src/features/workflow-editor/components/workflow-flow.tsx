import type { WorkflowRoute, WorkflowStepOutline } from '../workflow-outline.js';

interface FlowPosition {
  depth: number;
  guides: readonly number[];
  firstBranch: boolean;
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

function outlinePaths(steps: readonly WorkflowStepOutline[], byName: ReadonlyMap<string, WorkflowStepOutline>, initial: WorkflowStepOutline | undefined) {
  const visited = new Set<WorkflowStepOutline>();
  const currentPath = new Set<WorkflowStepOutline>();

  function visit(root: WorkflowStepOutline, rows: FlowRow[]) {
    const stack: Array<{ step: WorkflowStepOutline; position: FlowPosition; next: number }> = [];
    function add(step: WorkflowStepOutline, position: FlowPosition, condition?: string) {
      rows.push({ kind: 'step', step, ...position, condition });
      visited.add(step);
      currentPath.add(step);
      stack.push({ step, position, next: 0 });
    }
    add(root, { depth: 0, guides: [], firstBranch: false });
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!;
      const route = frame.step.routes[frame.next++];
      if (route === undefined) {
        currentPath.delete(frame.step);
        stack.pop();
        continue;
      }
      const target = route.kind === 'step' ? byName.get(route.destination) : undefined;
      const branching = frame.step.routes.length > 1 && frame.position.depth < 4;
      const depth = frame.position.depth + Number(branching);
      const position = {
        depth,
        guides: branching && frame.next < frame.step.routes.length ? [...frame.position.guides, depth] : frame.position.guides,
        firstBranch: branching && frame.next === 1,
      };
      if (target !== undefined && !visited.has(target)) {
        add(target, position, route.condition);
      } else {
        const relationship = target === undefined ? undefined : currentPath.has(target) ? 'loop' : 'join';
        rows.push({ kind: 'branch', ...position, route, target, relationship });
      }
    }
  }

  const primary: FlowRow[] = [];
  if (initial !== undefined) visit(initial, primary);
  const remaining: FlowRow[] = [];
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
    {primary.length > 0 ? <FlowRows rows={primary} label="開始" selectedIndex={selectedIndex} onSelect={onSelect} />
      : <p className="small">開始ステップを確認してください。</p>}
    {remaining.length > 0 && <FlowRows rows={remaining} label="ほかのステップ" selectedIndex={selectedIndex} onSelect={onSelect} />}
  </div>;
}

function FlowRows({ rows, label, selectedIndex, onSelect }: {
  rows: readonly FlowRow[];
  label: string;
  selectedIndex: number | undefined;
  onSelect: (index: number) => void;
}) {
  return <section className="workflow-flow-group" aria-label={label}>
    <h4>{label}</h4>
    <ol className="workflow-flow-list">
      {rows.map((row, index) => <li key={index} className="workflow-flow-row" style={{ marginInlineStart: `${row.depth}em` }}>
        {row.guides.filter((depth) => depth < row.depth).map((depth) => <span key={depth} aria-hidden="true"
          className="workflow-flow-guide" style={{ insetInlineStart: `calc(4px + ${depth - row.depth}em)` }} />)}
        {row.firstBranch && <span className="workflow-flow-fork" aria-hidden="true" />}
        {row.kind === 'step' ? <>
          {row.condition !== undefined && <span className="workflow-flow-condition">{row.condition}</span>}
          <button type="button" className="workflow-flow-step" aria-label={`${row.step.title} のステップを開く`}
            aria-current={row.step.index === selectedIndex ? 'step' : undefined} onClick={() => onSelect(row.step.index)}>
            <strong>{row.step.title}</strong>
            {row.step.call !== undefined && <span className="small">サブ Workflow · {row.step.call}</span>}
            {row.step.parallel && <span className="small">並列</span>}
          </button>
        </> : <>
          <span className="workflow-flow-condition">{row.route.condition}</span>
          {row.target !== undefined ? <button type="button" className="workflow-flow-reference" onClick={() => onSelect(row.target!.index)}>
            {row.relationship === 'loop' ? `${row.target.title} に戻る` : `${row.target.title} に合流`}
          </button> : <span className="workflow-flow-end" data-kind={row.route.kind}>
            {row.route.kind === 'step' ? `遷移先を確認 · ${row.route.destination}`
              : row.route.kind === 'return' ? `戻り値 · ${row.route.destination}` : row.route.destination}
          </span>}
        </>}
      </li>)}
    </ol>
  </section>;
}
