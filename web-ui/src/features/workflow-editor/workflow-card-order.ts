export type DiagramPoint = readonly [x: number, y: number];

interface ForwardRoute<Card> {
  from: Card;
  to: Card;
}

interface PathSegments {
  horizontal: Segment[];
  vertical: Segment[];
}

type Segment = { axis: number; start: number; end: number };

// Bound the work even when the diagram contains hundreds of branching rules.
const MAX_ROUTE_PAIRS = 100_000;

function pathSegments(points: readonly DiagramPoint[]): PathSegments {
  const horizontal: PathSegments['horizontal'] = [];
  const vertical: PathSegments['vertical'] = [];
  for (let index = 1; index < points.length; index++) {
    const [x1, y1] = points[index - 1]!;
    const [x2, y2] = points[index]!;
    if (x1 !== x2) horizontal.push({ axis: y1, start: Math.min(x1, x2), end: Math.max(x1, x2) });
    else if (y1 !== y2) vertical.push({ axis: x1, start: Math.min(y1, y2), end: Math.max(y1, y2) });
  }
  return { horizontal, vertical };
}

function perpendicularCrossings(horizontal: readonly Segment[], vertical: readonly Segment[]): number {
  let crossings = 0;
  for (const row of horizontal) {
    for (const column of vertical) {
      if (row.start < column.axis && column.axis < row.end && column.start < row.axis && row.axis < column.end) crossings++;
    }
  }
  return crossings;
}

function overlaps(first: readonly Segment[], second: readonly Segment[]): number {
  let count = 0;
  for (const a of first) {
    for (const b of second) {
      if (a.axis === b.axis && a.start < b.end && b.start < a.end) count++;
    }
  }
  return count;
}

function crossings(first: PathSegments, second: PathSegments): number {
  return perpendicularCrossings(first.horizontal, second.vertical)
    + perpendicularCrossings(second.horizontal, first.vertical)
    + overlaps(first.horizontal, second.horizontal) + overlaps(first.vertical, second.vertical);
}

export function improveWorkflowCardOrder<Card extends { y: number }>(columns: readonly Card[][], routes: readonly ForwardRoute<Card>[],
  routePoints: (orderedPorts: boolean) => readonly (readonly DiagramPoint[])[]): boolean {
  if (columns.length === 0 || routes.length < 2) return false;
  const incident = incidentRoutes(routes);
  const original = routePoints(false);
  const current = original.map(pathSegments);
  const reordered = changedPaths(original, routePoints(true));
  const portCost = reordered.size * routes.length;
  const assessPorts = portCost <= MAX_ROUTE_PAIRS / 2;
  const portChange = assessPorts ? crossingChange(current, reordered) : Infinity;
  const orderedPorts = portChange <= 0;
  let improved = portChange < 0;
  let remaining = MAX_ROUTE_PAIRS - (assessPorts ? portCost : 0);
  if (orderedPorts) {
    for (const [edge, segments] of reordered) current[edge] = segments;
  }
  for (const column of columns) {
    column.sort((a, b) => a.y - b.y);
    for (let index = 1; index < column.length; index++) {
      const upper = column[index - 1]!;
      const lower = column[index]!;
      const affected = new Set<number>();
      // The same port group can include other lines whose endpoint ordering also changes.
      for (const edge of [...(incident.get(upper) ?? []), ...(incident.get(lower) ?? [])]) {
        const { from, to } = routes[edge]!;
        for (const sibling of [...incident.get(from)!, ...incident.get(to)!]) affected.add(sibling);
      }
      if (affected.size === 0) continue;
      remaining -= affected.size * routes.length;
      if (remaining < 0) return orderedPorts && improved;
      swapRows(upper, lower);
      const points = routePoints(orderedPorts);
      const proposed = new Map([...affected].map((edge) => [edge, pathSegments(points[edge]!)]));
      if (crossingChange(current, proposed) < 0) {
        for (const [edge, segments] of proposed) current[edge] = segments;
        column[index - 1] = lower;
        column[index] = upper;
        improved = true;
      } else {
        swapRows(upper, lower);
      }
    }
  }
  return orderedPorts && improved;
}

function changedPaths(before: readonly (readonly DiagramPoint[])[], after: readonly (readonly DiagramPoint[])[]): Map<number, PathSegments> {
  const changes = new Map<number, PathSegments>();
  for (const [edge, points] of after.entries()) {
    const original = before[edge]!;
    if (original.length !== points.length || points.some(([x, y], index) => x !== original[index]![0] || y !== original[index]![1])) {
      changes.set(edge, pathSegments(points));
    }
  }
  return changes;
}

function incidentRoutes<Card>(routes: readonly ForwardRoute<Card>[]): Map<Card, number[]> {
  const incident = new Map<Card, number[]>();
  for (const [index, { from, to }] of routes.entries()) {
    for (const card of [from, to]) {
      const edges = incident.get(card);
      if (edges === undefined) incident.set(card, [index]);
      else edges.push(index);
    }
  }
  return incident;
}

function swapRows(first: { y: number }, second: { y: number }): void {
  [first.y, second.y] = [second.y, first.y];
}

function crossingChange(current: readonly PathSegments[], proposed: ReadonlyMap<number, PathSegments>): number {
  let change = 0;
  for (const [edge, after] of proposed) {
    for (const [other, before] of current.entries()) {
      if (other === edge || (other < edge && proposed.has(other))) continue;
      change += crossings(after, proposed.get(other) ?? before) - crossings(current[edge]!, before);
    }
  }
  return change;
}
