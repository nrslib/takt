import { existsSync, type Stats } from 'node:fs';
import { dirname, join } from 'node:path';
import { assertPathSegmentsAreSafe, isPathInside } from '../../../shared/utils/pathBoundary.js';
import { readRegularFileNoFollow } from '../../../shared/utils/private-file.js';
import { getPoolFacetIncludeRoots } from './facetPoolLocalFacet.js';
import { parseExtendsDirective } from './resource-resolver.js';

const INCLUDE_TOKEN = /\{\{\s*include\s*:\s*([^}]*)\}\}/gu;
const LOCAL_PARTIAL_REF = /^(?:instructions|policies|knowledge|output-contracts)\/[A-Za-z0-9._-]+$/u;

type FacetPoolDependencyGuard = (path: string, stats: Stats) => void;

export function readFacetPoolDependencies(
  facetPaths: Iterable<string>,
  root: string,
  beforeRead?: FacetPoolDependencyGuard,
): ReadonlyMap<string, string> {
  const dependencies = new Map<string, string>();
  const read = (path: string): string => {
    const cached = dependencies.get(path);
    if (cached !== undefined) return cached;
    const stats = assertPathSegmentsAreSafe(root, path, (_violation, segment) => (
      new Error(`External facet pool dependency must stay inside its resource root and must not use symlinks: ${segment}`)
    ));
    if (!stats?.isFile()) {
      throw new Error(`External facet pool dependency must be a regular file: ${path}`);
    }
    beforeRead?.(path, stats);
    const content = readRegularFileNoFollow(path, stats).toString('utf-8');
    dependencies.set(path, content);
    return content;
  };

  for (const path of facetPaths) {
    if (!isPathInside(root, path) || !existsSync(path)) continue;
    const body = readInheritedBody(path, read, new Set());
    visitIncludes(body, getPoolFacetIncludeRoots(root, path), read, new Set(), new Set());
  }
  return dependencies;
}

function readInheritedBody(path: string, read: (path: string) => string, ancestors: Set<string>): string {
  if (ancestors.has(path)) throw new Error(`Facet inheritance cycle detected at ${path}`);
  const body = read(path);
  const directive = parseExtendsDirective(body, path);
  if (directive === undefined) return body;

  ancestors.add(path);
  const parentPath = join(dirname(path), `${directive.parentName}.md`);
  const parent = readInheritedBody(parentPath, read, ancestors);
  return body.slice(0, directive.start) + parent + body.slice(directive.end);
}

function visitIncludes(
  body: string,
  roots: readonly string[],
  read: (path: string) => string,
  ancestors: Set<string>,
  visited: Set<string>,
): void {
  for (const [, rawRef] of body.matchAll(INCLUDE_TOKEN)) {
    const ref = rawRef!.trim();
    if (!LOCAL_PARTIAL_REF.test(ref)) throw new Error(`Invalid local facet include "${ref}"`);
    // Match the pool loader's precedence in the source tree, including excluded files.
    const candidates = roots.map((root) => join(root, 'partials', `${ref}.md`));
    const path = candidates.find((candidate) => existsSync(candidate));
    if (path === undefined) throw new Error(`Missing facet include "${ref}": ${candidates.join(', ')}`);
    if (ancestors.has(path)) throw new Error(`Cyclic facet include: ${ref}`);
    if (visited.has(path)) continue;

    ancestors.add(path);
    visitIncludes(read(path), roots, read, ancestors, visited);
    ancestors.delete(path);
    visited.add(path);
  }
}
