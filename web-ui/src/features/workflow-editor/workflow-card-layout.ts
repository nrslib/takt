import type { WorkflowStepOutline } from './workflow-outline.js';
import { improveWorkflowCardOrder, type DiagramPoint } from './workflow-card-order.js';

const CARD_WIDTH = 192;
const CARD_HEIGHT = 74;
const COLUMN_GAP = 120;
const ROW_GAP = 78;
const PADDING = 48;
const LABEL_GAP = 4;
// Leave room for the label between the horizontal routing gutter and the forward labels.
const LABEL_ROW_CLEARANCE = 17;

export type WorkflowCardOffset = { x: number; y: number };
export type WorkflowCardMove = { id: string; offset: WorkflowCardOffset };

type NodeKind = 'start' | 'step' | 'complete' | 'abort' | 'return' | 'unknown';

const PILL_SIZE = { width: 96, height: 36 };
const OUTPUT_SIZE = { width: 164, height: 56 };
const CARD_SIZES = {
  start: PILL_SIZE,
  step: { width: CARD_WIDTH, height: CARD_HEIGHT },
  complete: PILL_SIZE,
  abort: PILL_SIZE,
  return: OUTPUT_SIZE,
  unknown: OUTPUT_SIZE,
};

interface Card {
  id: string;
  title: string;
  kind: NodeKind;
  step?: WorkflowStepOutline;
  width: number;
  height: number;
  x: number;
  y: number;
  disconnected?: true;
}

interface Route {
  from: Card;
  to: Card;
  condition?: string;
  primary?: boolean;
  returning?: true;
}

interface Position {
  card: Card;
  column: number;
  row: number;
  incomingFrom?: Position;
}

interface Connection {
  from: Card;
  to: Card;
  conditions: string[];
  primary: boolean;
  returning: boolean;
}

interface Line extends Connection {
  path: string;
  arrow: string;
  labelX: number;
  labelY: number;
  labelBelow: boolean;
}

type OrthogonalPath = readonly [DiagramPoint, ...DiagramPoint[]];

export function workflowCardOutputLabel(kind: NodeKind): string | undefined {
  if (kind === 'return') return '親へ返す';
  if (kind === 'unknown') return '遷移先不明';
  return undefined;
}

function card(id: string, title: string, kind: NodeKind): Card {
  return { id, title, kind, ...CARD_SIZES[kind], x: 0, y: 0 };
}

function diagramRoutes(steps: readonly WorkflowStepOutline[], byName: ReadonlyMap<string, WorkflowStepOutline>) {
  const nodes = new Map(steps.map((step) => [step.index, { ...card(`step-${step.index}`, step.title, 'step'), step }]));
  const outgoing = new Map<Card, Route[]>();
  for (const from of nodes.values()) {
    const endpoints = new Map<string, Card>();
    outgoing.set(from, from.step.routes.map((route, index) => {
      const target = route.kind === 'step' ? byName.get(route.destination) : undefined;
      const primary = index === 0;
      if (target !== undefined) return { from, to: nodes.get(target.index)!, condition: route.condition, primary };
      const kind = route.kind === 'step' ? 'unknown' : route.kind;
      const id = JSON.stringify([from.id, kind, route.destination]);
      let to = endpoints.get(id);
      if (to === undefined) {
        to = card(id, route.destination, kind);
        endpoints.set(id, to);
      }
      return { from, to, condition: route.condition, primary };
    }));
  }
  return { nodes, outgoing };
}

function placeCards(entry: Card, nodes: Iterable<Card>, outgoing: ReadonlyMap<Card, Route[]>) {
  const placed = new Map<Card, Position>();
  const columns: Card[][] = [];
  let firstRow = 0;

  function placeGroup(root: Card) {
    const group = new Map<Card, Position>();
    const active = new Set<Card>();
    const finished: Position[] = [];
    const stack: { position: Position; routes: Iterator<Route> }[] = [];
    function enter(card: Card, incomingFrom?: Position) {
      const position: Position = { card, column: 0, row: firstRow, incomingFrom };
      group.set(card, position);
      placed.set(card, position);
      active.add(card);
      stack.push({ position, routes: (outgoing.get(card) ?? []).values() });
    }
    enter(root);
    while (stack.length > 0) {
      const { position, routes } = stack.at(-1)!;
      const next = routes.next();
      if (next.done === true) {
        stack.pop();
        active.delete(position.card);
        finished.push(position);
      } else if (active.has(next.value.to)) {
        next.value.returning = true;
      } else if (!placed.has(next.value.to)) {
        enter(next.value.to, position);
      }
    }

    // Layout uses the acyclic part of the graph, while the view also draws the feedback edges.
    for (const position of finished.reverse()) {
      for (const route of outgoing.get(position.card) ?? []) {
        const destination = group.get(route.to);
        if (destination !== undefined && route.returning !== true) {
          destination.column = Math.max(destination.column, position.column + 1);
        }
      }
    }

    const occupied = new Map<number, Set<number>>();
    const stepColumns = new Map<number, Card[]>();
    let lastRow = firstRow;
    for (const position of group.values()) {
      let rows = occupied.get(position.column);
      if (rows === undefined) {
        rows = new Set();
        occupied.set(position.column, rows);
      }
      let row = position.incomingFrom?.row ?? firstRow;
      while (rows.has(row)) row++;
      rows.add(row);
      position.row = row;
      lastRow = Math.max(lastRow, row);
      position.card.x = PADDING + position.column * (CARD_WIDTH + COLUMN_GAP);
      position.card.y = PADDING + row * (CARD_HEIGHT + ROW_GAP) + (CARD_HEIGHT - position.card.height) / 2;
      if (position.card.kind === 'step') {
        const steps = stepColumns.get(position.column);
        if (steps === undefined) stepColumns.set(position.column, [position.card]);
        else steps.push(position.card);
      }
    }
    // Try the merge columns before moving the branches that lead into them.
    for (const [, steps] of [...stepColumns].sort(([a], [b]) => b - a)) {
      if (steps.length > 1) columns.push(steps);
    }
    firstRow = lastRow + 1;
  }

  placeGroup(entry);
  const disconnected = [...nodes].filter((node) => !placed.has(node));
  for (const node of disconnected) node.disconnected = true;
  for (const node of disconnected) {
    if (!placed.has(node)) placeGroup(node);
  }
  return { cards: [...placed.keys()], columns };
}

function groupConnections(routesBySource: ReadonlyMap<Card, Route[]>): Connection[] {
  const connections: Connection[] = [];
  for (const [from, routes] of routesBySource) {
    const targets = new Map<Card, Connection>();
    for (const { to, condition, primary, returning } of routes) {
      const current = targets.get(to);
      if (current === undefined) {
        const connection = { from, to, conditions: condition === undefined ? [] : [condition],
          primary: primary === true, returning: returning === true };
        targets.set(to, connection);
        connections.push(connection);
      } else {
        if (condition !== undefined) current.conditions.push(condition);
        current.returning ||= returning === true;
      }
    }
  }
  return connections;
}

function isForwardConnection({ from, to, returning }: Connection): boolean {
  return !returning && from.x < to.x;
}

function connectPorts(routes: Connection[], orderedPorts: boolean) {
  const incoming = new Map<Card, Connection[]>();
  const outgoing = new Map<Card, Connection[]>();
  for (const route of routes) {
    for (const [index, node] of [[incoming, route.to], [outgoing, route.from]] as const) {
      const list = index.get(node);
      if (list === undefined) index.set(node, [route]);
      else list.push(route);
    }
  }
  const inlet = new Map<Connection, number>();
  const outlet = new Map<Connection, number>();
  assignPorts(incoming, inlet, orderedPorts, 'from');
  assignPorts(outgoing, outlet, orderedPorts, 'to');

  return routes.map((route) => ({ route, outletFraction: outlet.get(route)!, inletFraction: inlet.get(route)! }));
}

function assignPorts(groups: Map<Card, Connection[]>, ports: Map<Connection, number>, orderedPorts: boolean, opposite: 'from' | 'to'): void {
  for (const group of groups.values()) {
    const forward = orderedPorts ? group.filter(isForwardConnection).sort((a, b) => a[opposite].y - b[opposite].y) : undefined;
    let next = 0;
    group.forEach((route, order) => {
      const assigned = forward !== undefined && isForwardConnection(route) ? forward[next++]! : route;
      ports.set(assigned, (order + 1) / (group.length + 1));
    });
  }
}

function connectCards(routes: Connection[], moved: ReadonlySet<Card>, orderedPorts: boolean): Line[] {
  return connectPorts(routes, orderedPorts).map(({ route, outletFraction, inletFraction }) => {
    const { from, to } = route;
    const gapX = Math.max(to.x - from.x - from.width, from.x - to.x - to.width);
    const separateY = from.y + from.height <= to.y || to.y + to.height <= from.y;
    if (moved.has(from) || moved.has(to)) {
      if (gapX < 0 && separateY) return connectVertically(route, outletFraction, inletFraction);
      if (gapX >= 0 && gapX < COLUMN_GAP) return connectHorizontally(route, outletFraction, inletFraction);
    }
    const points = automaticPath(route, outletFraction, inletFraction);
    const [endX, endY] = points.at(-1)!;
    const forward = to.x > from.x;
    const arrowX = endX + (forward ? -7 : 7);
    // Keep a left-pointing arrow's label outside the row and away from its approach line.
    const labelBelow = !forward && (from === to || from.y < to.y);
    const labelY = forward ? endY - LABEL_GAP
      : labelBelow ? to.y + to.height + LABEL_GAP : to.y - LABEL_ROW_CLEARANCE;
    return { ...route, path: svgPath(points), arrow: `M ${arrowX} ${endY - 4} L ${endX} ${endY} L ${arrowX} ${endY + 4}`,
      labelX: endX + (forward ? -COLUMN_GAP / 2 : COLUMN_GAP / 2), labelY, labelBelow };
  });
}

function automaticPath({ from, to }: Connection, outlet: number, inlet: number): OrthogonalPath {
  const forward = to.x > from.x;
  const startX = from.x + from.width;
  const endX = forward ? to.x : to.x + to.width;
  const startY = from.y + 8 + (from.height - 16) * outlet;
  let endY = to.y + 8 + (to.height - 16) * inlet;
  if (from === to && Math.abs(startY - endY) < 12) endY = startY < from.y + from.height / 2 ? endY + 14 : endY - 14;
  const rail = startX + 24 + 56 * outlet;
  const adjacent = forward && to.x - from.x === CARD_WIDTH + COLUMN_GAP;
  if (adjacent || from.x === to.x) return [[startX, startY], [rail, startY], [rail, endY], [endX, endY]];
  // Long edges travel in the gap between rows to avoid unrelated cards.
  const approach = endX + (forward ? -20 : 20);
  const gutter = to.y > from.y || (from.y === to.y && !forward)
    ? from.y + from.height + ROW_GAP / 2 : from.y - ROW_GAP / 2;
  return [[startX, startY], [rail, startY], [rail, gutter], [approach, gutter], [approach, endY], [endX, endY]];
}

function svgPath([start, ...points]: OrthogonalPath): string {
  let path = `M ${start[0]} ${start[1]}`;
  let previous = start;
  for (const point of points) {
    path += point[1] === previous[1] ? ` H ${point[0]}` : ` V ${point[1]}`;
    previous = point;
  }
  return path;
}

function connectHorizontally(route: Connection, outlet: number, inlet: number): Line {
  const { from, to } = route;
  const forward = from.x < to.x;
  const startX = forward ? from.x + from.width : from.x;
  const endX = forward ? to.x : to.x + to.width;
  const startY = from.y + 8 + (from.height - 16) * outlet;
  const endY = to.y + 8 + (to.height - 16) * inlet;
  const gutter = (startX + endX) / 2;
  const arrowX = endX + (forward ? -1 : 1) * Math.min(7, Math.abs(endX - startX) / 2);
  return {
    ...route,
    path: `M ${startX} ${startY} H ${gutter} V ${endY} H ${endX}`,
    arrow: `M ${arrowX} ${endY - 4} L ${endX} ${endY} L ${arrowX} ${endY + 4}`,
    labelX: gutter,
    labelY: Math.min(from.y, to.y) - LABEL_GAP,
    labelBelow: false,
  };
}

function connectVertically(route: Connection, outlet: number, inlet: number): Line {
  const { from, to } = route;
  const down = from.y < to.y;
  const startX = from.x + from.width * outlet;
  const endX = to.x + to.width * inlet;
  const startY = down ? from.y + from.height : from.y;
  const endY = down ? to.y : to.y + to.height;
  const gutter = (startY + endY) / 2;
  const arrowY = endY + (down ? -1 : 1) * Math.min(7, Math.abs(endY - startY) / 2);
  return {
    ...route,
    path: `M ${startX} ${startY} V ${gutter} H ${endX} V ${endY}`,
    arrow: `M ${endX - 4} ${arrowY} L ${endX} ${endY} L ${endX + 4} ${arrowY}`,
    labelX: Math.max(from.x + from.width, to.x + to.width) + COLUMN_GAP / 2,
    labelY: gutter,
    labelBelow: false,
  };
}

export function layoutWorkflowCards(steps: readonly WorkflowStepOutline[], byName: ReadonlyMap<string, WorkflowStepOutline>,
  initial: WorkflowStepOutline | undefined) {
  const { nodes, outgoing } = diagramRoutes(steps, byName);
  const entry = card('start', initial === undefined ? '開始ステップを確認' : '開始', 'start');
  if (initial === undefined) entry.width = 160;
  else outgoing.set(entry, [{ from: entry, to: nodes.get(initial.index)!, primary: true }]);
  const { cards, columns } = placeCards(entry, nodes.values(), outgoing);
  let orderedPorts = false;
  if (columns.length > 0) {
    const routes = groupConnections(outgoing);
    orderedPorts = improveWorkflowCardOrder(columns, routes.filter(isForwardConnection), (ordered) => connectPorts(routes, ordered)
      .filter(({ route }) => isForwardConnection(route))
      .map(({ route, outletFraction, inletFraction }) => automaticPath(route, outletFraction, inletFraction)));
  }
  return { cards, nodes, outgoing, orderedPorts };
}

export type WorkflowCardArrangement = ReturnType<typeof layoutWorkflowCards>;
export type WorkflowDiagramCard = WorkflowCardArrangement['cards'][number];

export function positionWorkflowCards(layout: WorkflowCardArrangement,
  offsets: ReadonlyMap<string, WorkflowCardOffset>, moving?: WorkflowCardMove) {
  const moved = new Map<Card, Card>();
  for (const base of layout.cards) {
    const offset = moving?.id === base.id ? moving.offset : offsets.get(base.id);
    if (offset !== undefined) {
      moved.set(base, { ...base, x: Math.max(PADDING, base.x + offset.x), y: Math.max(PADDING, base.y + offset.y) });
    }
  }
  const position = (node: Card) => moved.get(node) ?? node;
  const cards = layout.cards.map(position);
  const nodes = new Map([...layout.nodes].map(([index, node]) => [index, position(node)]));
  const outgoing = new Map([...layout.outgoing].map(([base, routes]) => {
    const from = position(base);
    return [from, routes.map((route) => ({ ...route, from, to: position(route.to) }))];
  }));
  const edges = connectCards(groupConnections(outgoing), new Set(moved.values()), layout.orderedPorts);
  const width = cards.reduce((limit, node) => Math.max(limit, node.x + node.width + COLUMN_GAP), 0) + PADDING;
  const height = cards.reduce((limit, node) => Math.max(limit, node.y + node.height), 0) + PADDING;
  return { cards, edges, width, height, nodes, outgoing };
}
