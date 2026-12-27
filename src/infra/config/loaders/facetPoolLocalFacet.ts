import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { isResourcePath, resolveResourcePath } from '#faceted-prompting';
import { expandFacetIncludes } from '#faceted-prompting/cli/facet-includes';
import { isPathInside } from '../../../shared/utils/pathBoundary.js';
import type { ExternalFacetPoolFileRaw } from './facetPoolSchema.js';

const FACET_FIELDS = [
  ['policy', 'policies'],
  ['knowledge', 'knowledge'],
] as const;
const FACET_DIRECTORIES = ['personas', 'policies', 'knowledge', 'instructions', 'output-contracts'];

export type FacetPoolFacetType = (typeof FACET_FIELDS)[number][1];

export function getPoolLocalFacetPath(root: string, type: FacetPoolFacetType, ref: string): string | undefined {
  if (isResourcePath(ref) || !/^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u.test(ref)) return undefined;
  return resolve(root, 'facets', type, `${ref}.md`);
}

export function getPoolFacetIncludeRoots(root: string, sourcePath: string): readonly string[] {
  const roots = [facetRootFromCandidateDir(dirname(sourcePath)), resolve(root, 'facets'), resolve(root, 'facet-pools', 'facets')];
  return [...new Set(roots.filter((path) => isPathInside(root, path)))];
}

export function facetRootFromCandidateDir(candidateDir: string): string {
  return FACET_DIRECTORIES.includes(basename(candidateDir)) ? dirname(candidateDir) : resolve(candidateDir, 'facets');
}

export function expandPoolFacetIncludes(body: string, sourcePath: string, root: string): ReturnType<typeof expandFacetIncludes> {
  return expandFacetIncludes({
    body,
    facetsRoots: getPoolFacetIncludeRoots(root, sourcePath),
    repertoireDirs: [],
    allowedRoots: [root],
  });
}

export function collectPoolLocalFacetPaths(
  pool: ExternalFacetPoolFileRaw,
  sourceDir: string,
  root: string,
): Set<string> {
  const paths = new Set<string>();
  for (const [field, type] of FACET_FIELDS) {
    const mappings = pool[type];
    for (const candidate of pool.candidates) {
      const value = candidate[field];
      if (value === undefined) continue;
      for (const ref of typeof value === 'string' ? [value] : value) {
        const mapping = mappings !== undefined && Object.hasOwn(mappings, ref) ? mappings[ref] : undefined;
        const path = mapping === undefined && !isResourcePath(ref)
          ? getPoolLocalFacetPath(root, type, ref)
          : getPoolFacetFilePath(mapping ?? ref, sourceDir);
        if (path !== undefined) paths.add(path);
      }
    }
  }
  return paths;
}

export function getPoolFacetFilePath(spec: string, sourceDir: string): string | undefined {
  if (!spec.endsWith('.md')) return undefined;
  return isAbsolute(spec) ? spec : resolveResourcePath(spec, sourceDir);
}
