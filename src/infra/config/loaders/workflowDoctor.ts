import { existsSync, readdirSync, statSync } from 'node:fs';
import { readWorkflowFile } from './workflow-file-reader.js';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { getProjectWorkflowsDir, getRepertoireDir, isPathSafe } from '../paths.js';
import { resolveWorkflowConfigValue } from '../resolveWorkflowConfigValue.js';
import { validateDoctorGraph } from './workflowDoctorGraph.js';
import { validateWorkflowReferences } from './workflowDoctorRefValidator.js';
import type { WorkflowDiagnostic, WorkflowDoctorReport } from './workflowDoctorTypes.js';
import { formatWorkflowLoadWarning } from './workflowLoadWarning.js';
import {
  annotateWorkflowFragmentError,
  parseWorkflowRaw,
} from './workflowRawParser.js';
import {
  collectSelectorInstructionRefs,
  isMissingWorkflowCallArgError,
} from './workflowCallableArgResolver.js';
import {
  findWorkflowInLookupDirs,
  getNamedWorkflowLookupDirs,
} from './workflowLookupDirectories.js';
import { isWorkflowPath, validateWorkflowCallContracts } from './workflowResolver.js';
import { describeUnresolvedWorkflowCall, resolveWorkflowCallTarget } from './workflowCallResolver.js';
import { isDiscoveryWorkflowRefPlaceholder } from './workflowCallableDiscoveryArgs.js';
import { loadWorkflowFileWithResolutionOptions } from './workflowResolvedLoader.js';
import { resolveWorkflowTrustInfo, type WorkflowTrustSource } from './workflowTrustSource.js';
import {
  type FacetResolutionContext,
  type WorkflowSections,
  resolveSectionMapWithSource,
  unwrapResolvedSectionMap,
} from './resource-resolver.js';
import { buildResolvedFacetPoolDependencies, compileFacetPool, type FacetPoolCompilationInput } from './facetPoolCompiler.js';
import type { WorkflowConfig } from '../../../core/models/types.js';
import { loadGlobalConfig } from '../global/globalConfig.js';
import { loadProjectConfig } from '../project/projectConfig.js';
import { createWorkflowMachineCheckResolver } from './workflowMachineCheckResolver.js';

export type { WorkflowDiagnostic, WorkflowDoctorReport } from './workflowDoctorTypes.js';

type RawWorkflow = ReturnType<typeof parseWorkflowRaw>;

export interface WorkflowDoctorTarget {
  filePath: string;
  lookupCwd?: string;
  source?: WorkflowTrustSource;
}

export function loadWorkflowForRuntimeValidation(
  target: WorkflowDoctorTarget,
  projectDir: string,
) {
  const lookupCwd = target.lookupCwd ?? projectDir;
  try {
    return loadWorkflowFileWithResolutionOptions(target.filePath, {
      projectCwd: projectDir,
      lookupCwd,
      source: target.source,
    });
  } catch (error) {
    if (!isMissingWorkflowCallArgError(error)) {
      throw error;
    }
    return loadWorkflowFileWithResolutionOptions(target.filePath, {
      projectCwd: projectDir,
      lookupCwd,
      source: target.source,
      loadMode: 'discovery',
    });
  }
}

function resolveInputPath(input: string, baseDir: string): string {
  if (input.startsWith('~')) {
    return resolve(homedir(), input.slice(1).replace(/^\//, ''));
  }
  if (isAbsolute(input)) {
    return input;
  }
  return resolve(baseDir, input);
}

function resolveNamedWorkflowTarget(name: string, projectDir: string): WorkflowDoctorTarget | undefined {
  const match = findWorkflowInLookupDirs(name, getNamedWorkflowLookupDirs(projectDir));
  if (!match) {
    return undefined;
  }

  return {
    filePath: match.filePath,
    source: match.source,
  };
}

function findWorkflowLookupCwd(filePath: string, projectDir: string): string | undefined {
  const resolvedProjectDir = resolve(projectDir);
  const resolvedFilePath = resolve(filePath);
  let currentDir = dirname(resolvedFilePath);
  while (true) {
    if (currentDir.endsWith(join('.takt', 'workflows'))) {
      const workflowOwner = dirname(dirname(currentDir));
      if (resolve(workflowOwner) === resolvedProjectDir) {
        return resolvedProjectDir;
      }

      const configuredWorktreeDir = resolveWorkflowConfigValue(projectDir, 'worktreeDir');
      const configuredWorktreeRoot = configuredWorktreeDir
        ? [isAbsolute(configuredWorktreeDir) ? configuredWorktreeDir : resolve(projectDir, configuredWorktreeDir)]
        : [];
      const worktreeBaseDirs = [
        join(projectDir, '.takt', 'worktrees'),
        join(projectDir, '..', 'takt-worktrees'),
        ...configuredWorktreeRoot,
      ].map((dir) => resolve(dir));

      if (worktreeBaseDirs.some((baseDir) => isPathSafe(baseDir, workflowOwner))) {
        return resolve(workflowOwner);
      }

      return undefined;
    }

    const parentDir = dirname(currentDir);
    if (parentDir === currentDir) {
      return undefined;
    }
    currentDir = parentDir;
  }
}

function collectWorkflowFiles(rootDir: string): string[] {
  if (!existsSync(rootDir)) {
    return [];
  }
  const results: string[] = [];
  for (const entry of readdirSync(rootDir)) {
    const entryPath = join(rootDir, entry);
    const stat = statSync(entryPath);
    if (stat.isDirectory()) {
      results.push(...collectWorkflowFiles(entryPath));
      continue;
    }
    if (entry.endsWith('.yaml') || entry.endsWith('.yml')) {
      results.push(entryPath);
    }
  }
  return results;
}

function resolvePathWorkflowTarget(target: string, projectDir: string): WorkflowDoctorTarget {
  const filePath = resolveInputPath(target, projectDir);
  const lookupCwd = findWorkflowLookupCwd(filePath, projectDir);
  return lookupCwd ? { filePath, lookupCwd } : { filePath };
}

export function resolveWorkflowDoctorTargets(targets: string[], projectDir: string): WorkflowDoctorTarget[] {
  if (targets.length === 0) {
    return collectWorkflowFiles(getProjectWorkflowsDir(projectDir)).map((filePath) => ({
      filePath,
      source: 'project',
    }));
  }

  return targets.map((target) => {
    if (isWorkflowPath(target)) {
      return resolvePathWorkflowTarget(target, projectDir);
    }

    const resolvedTarget = resolveNamedWorkflowTarget(target, projectDir);
    if (!resolvedTarget) {
      throw new Error(`Workflow not found: ${target}`);
    }
    return resolvedTarget;
  });
}

function buildContext(projectDir: string, filePath: string): FacetResolutionContext {
  const { machineCheckRegistry } = createWorkflowMachineCheckResolver({
    projectDir,
    globalConfig: loadGlobalConfig(),
    projectConfig: loadProjectConfig(projectDir),
  });
  return {
    lang: resolveWorkflowConfigValue(projectDir, 'language'),
    workflowDir: dirname(filePath),
    projectDir,
    repertoireDir: getRepertoireDir(),
    assertMachineCheckExists: (uses) => machineCheckRegistry.assertDirectiveAllowed(uses),
  };
}

function buildSections(raw: RawWorkflow, context: FacetResolutionContext): WorkflowSections {
  const workflowDir = context.workflowDir;
  if (!workflowDir) {
    throw new Error('Workflow doctor facet resolution requires workflowDir');
  }
  const selectorInstructionRefs = collectSelectorInstructionRefs(
    raw.steps,
    raw.subworkflow?.params,
  );
  const resolvedInstructionsWithSource = resolveSectionMapWithSource(
    raw.instructions,
    workflowDir,
    'instructions',
    context,
    undefined,
    selectorInstructionRefs,
  );
  const resolvedKnowledgeWithSource = resolveSectionMapWithSource(raw.knowledge, workflowDir, 'knowledge', context);
  const resolvedPoliciesWithSource = resolveSectionMapWithSource(raw.policies, workflowDir, 'policies', context);
  const resolvedReportFormatsWithSource = resolveSectionMapWithSource(
    raw.report_formats,
    workflowDir,
    'output-contracts',
    context,
  );
  return {
    personas: raw.personas,
    resolvedInstructions: unwrapResolvedSectionMap(resolvedInstructionsWithSource),
    resolvedInstructionsWithSource,
    resolvedKnowledge: unwrapResolvedSectionMap(resolvedKnowledgeWithSource),
    resolvedKnowledgeWithSource,
    resolvedPolicies: unwrapResolvedSectionMap(resolvedPoliciesWithSource),
    resolvedPoliciesWithSource,
    resolvedReportFormats: unwrapResolvedSectionMap(resolvedReportFormatsWithSource),
    resolvedReportFormatsWithSource,
  };
}

function shouldIgnoreDoctorLoadError(raw: RawWorkflow, error: unknown): boolean {
  return raw.subworkflow?.callable === true && isMissingWorkflowCallArgError(error);
}

function loadWorkflowForDoctorValidation(
  filePath: string,
  projectDir: string,
  raw: RawWorkflow,
  options?: {
    lookupCwd?: string;
    source?: WorkflowTrustSource;
  },
) {
  const lookupCwd = options?.lookupCwd ?? projectDir;
  try {
    return loadWorkflowFileWithResolutionOptions(filePath, {
      projectCwd: projectDir,
      lookupCwd,
      source: options?.source,
    });
  } catch (error) {
    if (!shouldIgnoreDoctorLoadError(raw, error)) {
      throw error;
    }
    return loadWorkflowFileWithResolutionOptions(filePath, {
      projectCwd: projectDir,
      lookupCwd,
      source: options?.source,
      loadMode: 'discovery',
    });
  }
}

export function inspectWorkflowFile(
  filePath: string,
  projectDir: string,
  options?: {
    lookupCwd?: string;
    source?: WorkflowTrustSource;
  },
): WorkflowDoctorReport {
  try {
    const context = buildContext(projectDir, filePath);
    const raw = parseWorkflowRaw(parseYaml(readWorkflowFile(filePath)), {
      context,
      workflowPath: filePath,
      trustInfo: resolveWorkflowTrustInfo({
        filePath,
        projectCwd: projectDir,
        lookupCwd: options?.lookupCwd,
        source: options?.source,
      }),
    });
    const lookupCwd = options?.lookupCwd ?? projectDir;
    let workflow: WorkflowConfig | undefined;
    try {
      workflow = loadWorkflowForDoctorValidation(filePath, projectDir, raw, options);
      validateWorkflowCallContracts(workflow, projectDir, lookupCwd, {
        allowPathBasedCalls: false,
        // Execution fails on an unresolved call, so doctor must not report it as OK.
        onUnresolvedCall: (parentWorkflow, step) => {
          // A required workflow_ref param has no arg when the callable is checked on its own.
          if (typeof step.call !== 'string' || isDiscoveryWorkflowRefPlaceholder(step.call)) return;
          // Surfaces identifier errors (e.g. "a//b") with their own message before reporting "not found".
          if (resolveWorkflowCallTarget(parentWorkflow, step, projectDir, lookupCwd) !== null) return;
          const reason = describeUnresolvedWorkflowCall({ parentWorkflow, call: step.call, projectCwd: projectDir, lookupCwd });
          throw new Error(
            `workflow_call step "${step.name}" in workflow "${parentWorkflow.name}": workflow_call target was not found (${reason})`,
          );
        },
      });
    } catch (error) {
      return {
        diagnostics: [{
          level: 'error',
          message: formatWorkflowLoadWarning(
            basename(filePath),
            annotateWorkflowFragmentError(error, raw, filePath),
          ),
        }],
        filePath,
      };
    }

    const sections = buildSections(raw, context);
    const diagnostics: WorkflowDiagnostic[] = [];
    validateWorkflowReferences(raw, sections, context, diagnostics);
    validateDoctorGraph(raw, diagnostics);
    if (workflow !== undefined) {
      validateFacetPoolReferences(raw, workflow, context, sections, diagnostics);
    }

    return {
      diagnostics: diagnostics.map(({ path, ...diagnostic }) => ({
        ...diagnostic,
        message: path === undefined
          ? diagnostic.message
          : annotateWorkflowFragmentError(
            new Error(diagnostic.message),
            raw,
            filePath,
            path,
          ).message,
      })),
      filePath,
    };
  } catch (error) {
    return {
      diagnostics: [{ level: 'error', message: formatWorkflowLoadWarning(basename(filePath), error) }],
      filePath,
    };
  }
}

function validateFacetPoolReferences(
  raw: RawWorkflow,
  workflow: WorkflowConfig,
  context: FacetResolutionContext,
  sections: WorkflowSections,
  diagnostics: WorkflowDiagnostic[],
): void {
  const facetPools = raw.facet_pools;
  if (facetPools === undefined) return;
  const resolvedPools = workflow.facetPools;
  for (const [poolName, pool] of Object.entries(facetPools)) {
    const resolved = resolvedPools?.[poolName];
    if (resolved === undefined) {
      diagnostics.push({
        level: 'error',
        message: `facet_pools entry "${poolName}" did not resolve to a compiled pool`,
        path: ['facet_pools', poolName],
      });
      continue;
    }
    const input: FacetPoolCompilationInput = 'uses' in pool && typeof pool.uses === 'string'
      ? { kind: 'external', name: poolName, ref: pool.uses }
      : {
          kind: 'inline',
          name: poolName,
          policies: 'policies' in pool ? pool.policies : undefined,
          knowledge: 'knowledge' in pool ? pool.knowledge : undefined,
          candidates: 'candidates' in pool ? pool.candidates : [],
        };
    try {
      buildResolvedFacetPoolDependencies(input, context);
      compileFacetPool(input, context.workflowDir ?? '', context, {
        workflowSections: sections,
      });
    } catch (error) {
      diagnostics.push({
        level: 'error',
        message: `facet_pools entry "${poolName}" has unresolved dependencies: ${error instanceof Error ? error.message : String(error)}`,
        path: ['facet_pools', poolName],
      });
    }
  }
}
