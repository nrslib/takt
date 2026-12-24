/**
 * Workflow resolution.
 */

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { isScopeRef, parseScopeRef } from '#faceted-prompting';
import type { WorkflowCallArgValue, WorkflowCallStep, WorkflowConfig } from '../../../core/models/index.js';
import type { WorkflowSystemCommandsConfig } from '../../../core/models/config-types.js';
import { validateWorkflowCallContracts as validateWorkflowCallContractsImpl } from './workflowCallContractValidator.js';
import { buildWorkflowDiscoveryConfig, loadValidatedWorkflowDiscoveryEntry } from './workflowDiscoveryLoader.js';
import {
  findWorkflowInLookupDirs,
  getBuiltinWorkflowPath,
  getNamedWorkflowLookupDirs,
  getWorkflowDirs,
  listBuiltinWorkflowNames as listBuiltinWorkflowNamesImpl,
  resolveWorkflowFile,
  type NamedWorkflowLookupDir,
} from './workflowLookupDirectories.js';
import type { WorkflowSourceReader } from './workflowFileLoader.js';
import { loadWorkflowFileWithResolutionOptions } from './workflowResolvedLoader.js';
import { getRepertoireDir } from '../paths.js';
import { loadGlobalConfig } from '../global/globalConfig.js';
import { loadProjectConfig } from '../project/projectConfig.js';
import { resolveWorkflowSystemCommandsForProject } from './workflowNormalizationPolicies.js';
import { type WorkflowTrustInfo } from './workflowTrustSource.js';
import { formatWorkflowLoadWarning } from './workflowLoadWarning.js';
import {
  collectValidatedWorkflowEntries,
  iterateWorkflowDir,
  listRepertoireWorkflowEntries,
  loadAllWorkflowsWithSourcesFromDirs,
  loadWorkflowSelectionEntry,
  type WorkflowDirEntry,
  type WorkflowDiscoveryConfig,
  type WorkflowDiscoveryWithSource,
  type WorkflowWithSource,
} from './workflowDiscovery.js';

interface LoadWorkflowsOptions {
  onWarning?: (message: string) => void;
}

interface LoadStandaloneWorkflowsOptions extends LoadWorkflowsOptions {
  workflowSystemCommandsPolicy?: WorkflowSystemCommandsConfig;
}

export interface WorkflowLookupOptions {
  workflowSystemCommandsPolicy?: WorkflowSystemCommandsConfig;
  basePath?: string;
  lookupCwd?: string;
  resourceRoot?: string;
}

interface InternalWorkflowLookupOptions extends WorkflowLookupOptions {
  callableArgs?: Record<string, WorkflowCallArgValue>;
  parentTrustInfo?: WorkflowTrustInfo;
  skipWorkflowCallContractValidation?: boolean;
  readSource?: WorkflowSourceReader;
}

export type {
  WorkflowDirEntry,
  WorkflowDiscoveryConfig,
  WorkflowDiscoveryWithSource,
  WorkflowSource,
  WorkflowWithSource,
} from './workflowDiscovery.js';
export { getWorkflowDescription, type FirstStepInfo, type StepPreview } from './workflowPreview.js';

function resolvePath(pathInput: string, basePath: string): string {
  if (pathInput.startsWith('~')) {
    return resolve(homedir(), pathInput.slice(1).replace(/^\//, ''));
  }
  if (isAbsolute(pathInput)) {
    return pathInput;
  }
  return resolve(basePath, pathInput);
}

function loadWorkflowFromLookupDirs(
  name: string,
  lookupDirs: NamedWorkflowLookupDir[],
  projectCwd: string,
  lookupCwd: string,
  callableArgs?: Record<string, WorkflowCallArgValue>,
  parentTrustInfo?: WorkflowTrustInfo,
  resourceRoot?: string,
  workflowSystemCommandsPolicy?: WorkflowSystemCommandsConfig,
  readSource?: WorkflowSourceReader,
): WorkflowConfig | null {
  const match = findWorkflowInLookupDirs(name, lookupDirs);
  if (!match) {
    return null;
  }

  return loadWorkflowFileWithResolutionOptions(match.filePath, {
    projectCwd,
    lookupCwd,
    source: match.source,
    callableArgs,
    parentTrustInfo,
    resourceRoot,
    workflowSystemCommandsPolicy,
    readSource,
  });
}

export function listBuiltinWorkflowNames(cwd: string, options?: { includeDisabled?: boolean }): string[] {
  return listBuiltinWorkflowNamesImpl(cwd, options);
}

export function getBuiltinWorkflow(name: string, projectCwd: string): WorkflowConfig | null {
  const yamlPath = getBuiltinWorkflowPath(name, projectCwd);
  if (!yamlPath) {
    return null;
  }
  const workflowSystemCommandsPolicy = resolveWorkflowSystemCommandsForProject(loadGlobalConfig(), loadProjectConfig(projectCwd));
  const workflow = loadWorkflowFileWithResolutionOptions(yamlPath, {
    projectCwd,
    lookupCwd: projectCwd,
    source: 'builtin',
    workflowSystemCommandsPolicy,
  });
  return finalizeLoadedWorkflow(workflow, projectCwd, projectCwd, false, true, undefined, workflowSystemCommandsPolicy);
}

function loadWorkflowFromPath(
  filePath: string,
  basePath: string,
  projectCwd: string,
  lookupCwd: string,
  callableArgs?: Record<string, WorkflowCallArgValue>,
  parentTrustInfo?: WorkflowTrustInfo,
  resourceRoot?: string,
  workflowSystemCommandsPolicy?: WorkflowSystemCommandsConfig,
  readSource?: WorkflowSourceReader,
): WorkflowConfig | null {
  const resolvedPath = resolvePath(filePath, basePath);
  return loadWorkflowFromResolvedPath(
    resolvedPath,
    projectCwd,
    lookupCwd,
    callableArgs,
    parentTrustInfo,
    resourceRoot,
    workflowSystemCommandsPolicy,
    readSource,
  );
}

function loadWorkflowFromResolvedPath(
  resolvedPath: string,
  projectCwd: string,
  lookupCwd = projectCwd,
  callableArgs?: Record<string, WorkflowCallArgValue>,
  parentTrustInfo?: WorkflowTrustInfo,
  resourceRoot?: string,
  workflowSystemCommandsPolicy?: WorkflowSystemCommandsConfig,
  readSource?: WorkflowSourceReader,
): WorkflowConfig | null {
  if (!existsSync(resolvedPath)) {
    return null;
  }

  return loadWorkflowFileWithResolutionOptions(resolvedPath, {
    projectCwd,
    lookupCwd,
    callableArgs,
    parentTrustInfo,
    resourceRoot,
    workflowSystemCommandsPolicy,
    readSource,
  });
}

function finalizeLoadedWorkflow(
  workflow: WorkflowConfig | null,
  projectCwd: string,
  lookupCwd: string,
  skipWorkflowCallContractValidation = false,
  allowPathBasedCalls = true,
  resourceRoot?: string,
  workflowSystemCommandsPolicy?: WorkflowSystemCommandsConfig,
): WorkflowConfig | null {
  if (!workflow || skipWorkflowCallContractValidation) {
    return workflow;
  }

  validateWorkflowCallContracts(workflow, projectCwd, lookupCwd, { allowPathBasedCalls, resourceRoot, workflowSystemCommandsPolicy });
  return workflow;
}

function loadWorkflowForDiscovery(entry: WorkflowDirEntry, cwd: string): WorkflowConfig {
  return loadWorkflowFileWithResolutionOptions(entry.path, {
    projectCwd: cwd,
    lookupCwd: cwd,
    source: entry.source,
    loadMode: 'discovery',
  });
}

function loadWorkflowForRuntime(entry: WorkflowDirEntry, cwd: string, workflowSystemCommandsPolicy?: WorkflowSystemCommandsConfig): WorkflowConfig {
  return loadWorkflowFileWithResolutionOptions(entry.path, {
    projectCwd: cwd,
    lookupCwd: cwd,
    source: entry.source,
    workflowSystemCommandsPolicy,
  });
}

function validateLoadedWorkflowEntryContracts(
  workflow: WorkflowConfig,
  cwd: string,
  allowPathBasedCalls: boolean,
  workflowSystemCommandsPolicy?: WorkflowSystemCommandsConfig,
): void {
  validateWorkflowCallContracts(workflow, cwd, cwd, { allowPathBasedCalls, workflowSystemCommandsPolicy });
}

function loadValidatedWorkflowEntry(entry: WorkflowDirEntry, cwd: string): WorkflowDiscoveryConfig {
  return loadValidatedWorkflowDiscoveryEntry(entry, cwd, {
    loadWorkflowForDiscovery,
    validateWorkflowCallContracts: (workflow, projectCwd, options) => {
      validateLoadedWorkflowEntryContracts(
        workflow,
        options?.lookupCwd ?? projectCwd,
        options?.allowPathBasedCalls ?? true,
      );
    },
  });
}

function loadValidatedWorkflowConfigEntry(entry: WorkflowDirEntry, cwd: string, workflowSystemCommandsPolicy?: WorkflowSystemCommandsConfig): WorkflowConfig {
  const workflow = loadWorkflowForRuntime(entry, cwd, workflowSystemCommandsPolicy);
  validateLoadedWorkflowEntryContracts(workflow, cwd, true, workflowSystemCommandsPolicy);
  return workflow;
}

function loadValidatedStandaloneWorkflowEntry(
  entry: WorkflowDirEntry,
  cwd: string,
  workflowSystemCommandsPolicy?: WorkflowSystemCommandsConfig,
): WorkflowDiscoveryConfig {
  return buildWorkflowDiscoveryConfig(loadValidatedWorkflowConfigEntry(entry, cwd, workflowSystemCommandsPolicy));
}

export function loadWorkflow(name: string, projectCwd: string): WorkflowConfig | null {
  const workflowSystemCommandsPolicy = resolveWorkflowSystemCommandsForProject(loadGlobalConfig(), loadProjectConfig(projectCwd));
  const workflow = loadWorkflowFromLookupDirs(
    name,
    getNamedWorkflowLookupDirs(projectCwd),
    projectCwd,
    projectCwd,
    undefined,
    undefined,
    undefined,
    workflowSystemCommandsPolicy,
  );
  return finalizeLoadedWorkflow(workflow, projectCwd, projectCwd, false, true, undefined, workflowSystemCommandsPolicy);
}

export function isWorkflowPath(identifier: string): boolean {
  return (
    identifier.startsWith('/') ||
    identifier.startsWith('~') ||
    identifier.startsWith('./') ||
    identifier.startsWith('../') ||
    identifier.endsWith('.yaml') ||
    identifier.endsWith('.yml')
  );
}

function loadRepertoireWorkflowByRef(
  identifier: string,
  projectCwd: string,
  callableArgs?: Record<string, WorkflowCallArgValue>,
  parentTrustInfo?: WorkflowTrustInfo,
  resourceRoot?: string,
  workflowSystemCommandsPolicy?: WorkflowSystemCommandsConfig,
  readSource?: WorkflowSourceReader,
): WorkflowConfig | null {
  const scopeRef = parseScopeRef(identifier);
  const workflowsDir = join(getRepertoireDir(), `@${scopeRef.owner}`, scopeRef.repo, 'workflows');
  const filePath = resolveWorkflowFile(workflowsDir, scopeRef.name);
  return filePath
    ? loadWorkflowFileWithResolutionOptions(filePath, {
      projectCwd,
      lookupCwd: projectCwd,
      source: 'repertoire',
      callableArgs,
      parentTrustInfo,
      resourceRoot,
      workflowSystemCommandsPolicy,
      readSource,
    })
    : null;
}

export function validateWorkflowCallContracts(
  workflow: WorkflowConfig,
  projectCwd: string,
  lookupCwd = projectCwd,
  options?: {
    allowPathBasedCalls?: boolean;
    resourceRoot?: string;
    workflowSystemCommandsPolicy?: WorkflowSystemCommandsConfig;
    onUnresolvedCall?: (workflow: WorkflowConfig, step: WorkflowCallStep) => void;
  },
): void {
  validateWorkflowCallContractsImpl(workflow, projectCwd, {
    isWorkflowPath,
    loadWorkflowByIdentifierForWorkflowCall,
    onUnresolvedCall: options?.onUnresolvedCall,
  }, {
    lookupCwd,
    allowPathBasedCalls: options?.allowPathBasedCalls,
    resourceRoot: options?.resourceRoot,
    workflowSystemCommandsPolicy: options?.workflowSystemCommandsPolicy,
  });
}

function loadWorkflowByIdentifierInternal(
  identifier: string,
  projectCwd: string,
  options?: InternalWorkflowLookupOptions,
): WorkflowConfig | null {
  const lookupCwd = options?.lookupCwd ?? projectCwd;
  const basePath = options?.basePath ?? lookupCwd;
  const workflowSystemCommandsPolicy = options?.workflowSystemCommandsPolicy
    ?? resolveWorkflowSystemCommandsForProject(loadGlobalConfig(), loadProjectConfig(projectCwd));
  const workflow = isScopeRef(identifier)
    ? loadRepertoireWorkflowByRef(
      identifier,
      projectCwd,
      options?.callableArgs,
      options?.parentTrustInfo,
      options?.resourceRoot,
      workflowSystemCommandsPolicy,
      options?.readSource,
    )
    : isWorkflowPath(identifier)
      ? loadWorkflowFromPath(
        identifier,
        basePath,
        projectCwd,
        lookupCwd,
        options?.callableArgs,
        options?.parentTrustInfo,
        options?.resourceRoot,
        workflowSystemCommandsPolicy,
        options?.readSource,
      )
      : loadWorkflowFromLookupDirs(
        identifier,
        getNamedWorkflowLookupDirs(projectCwd),
        projectCwd,
        lookupCwd,
        options?.callableArgs,
        options?.parentTrustInfo,
        options?.resourceRoot,
        workflowSystemCommandsPolicy,
        options?.readSource,
      );

  return finalizeLoadedWorkflow(
    workflow,
    projectCwd,
    lookupCwd,
    options?.skipWorkflowCallContractValidation === true,
    true,
    options?.resourceRoot,
    workflowSystemCommandsPolicy,
  );
}

export function loadWorkflowByIdentifier(
  identifier: string,
  projectCwd: string,
  options?: WorkflowLookupOptions,
): WorkflowConfig | null {
  return loadWorkflowByIdentifierInternal(identifier, projectCwd, options);
}

export function loadWorkflowByIdentifierForWorkflowCall(
  identifier: string,
  projectCwd: string,
  options: InternalWorkflowLookupOptions,
): WorkflowConfig | null {
  return loadWorkflowByIdentifierInternal(identifier, projectCwd, options);
}

export function loadAllWorkflowsWithSources(
  cwd: string,
  options?: LoadWorkflowsOptions,
): Map<string, WorkflowWithSource<WorkflowConfig>> {
  return loadAllWorkflowsWithSourcesFromDirs(
    cwd,
    getWorkflowDirs(cwd),
    options,
    loadValidatedWorkflowConfigEntry,
    true,
  );
}

export function loadAllWorkflowDiscoveryWithSources(
  cwd: string,
  options?: LoadWorkflowsOptions,
): Map<string, WorkflowDiscoveryWithSource> {
  return loadAllWorkflowsWithSourcesFromDirs(
    cwd,
    getWorkflowDirs(cwd),
    options,
    loadValidatedWorkflowEntry,
  );
}

export function loadAllStandaloneWorkflowsWithSources(
  cwd: string,
  options?: LoadStandaloneWorkflowsOptions,
): Map<string, WorkflowDiscoveryWithSource> {
  return loadAllWorkflowsWithSourcesFromDirs(
    cwd,
    getWorkflowDirs(cwd),
    options,
    (entry, projectCwd) => loadValidatedStandaloneWorkflowEntry(entry, projectCwd, options?.workflowSystemCommandsPolicy),
  );
}

export function listWorkflowEntries(cwd: string, options?: LoadWorkflowsOptions): WorkflowDirEntry[] {
  const dirs = getWorkflowDirs(cwd);
  const entries = dirs.flatMap(({ dir, source, disabled }) => Array.from(iterateWorkflowDir(dir, source, disabled)));
  entries.push(...listRepertoireWorkflowEntries());
  return collectValidatedWorkflowEntries(entries, cwd, options, loadValidatedWorkflowEntry).map(({ entry }) => entry);
}

function collectWorkflowSelectionEntries(cwd: string, options?: LoadWorkflowsOptions) {
  const dirs = getNamedWorkflowLookupDirs(cwd);
  const entries = [...dirs].reverse().flatMap(({ dir, source, disabled }) =>
    Array.from(iterateWorkflowDir(dir, source, disabled)));
  entries.push(...listRepertoireWorkflowEntries());

  // Resolve precedence before filtering. A hidden or invalid winner still shadows lower-priority files.
  const winners = entries.filter(({ name, source, path }) => {
    if (source === 'repertoire') {
      return resolveWorkflowFile(dirname(path), basename(name)) === resolve(path);
    }
    const match = findWorkflowInLookupDirs(name, dirs);
    return match?.source === source && match.filePath === resolve(path);
  });
  return collectValidatedWorkflowEntries(winners, cwd, options, loadWorkflowSelectionEntry);
}

/**
 * Lists workflows for a selector from their top-level fields only. Unlike the
 * standalone loaders it does not validate each workflow; the caller checks
 * the one the user picks with {@link checkSelectedWorkflow}.
 */
export function loadAllWorkflowSelectionEntriesWithSources(
  cwd: string,
  options?: LoadWorkflowsOptions,
): Map<string, WorkflowDiscoveryWithSource> {
  return new Map(collectWorkflowSelectionEntries(cwd, options).map(({ entry, config }) =>
    [entry.name, { config, source: entry.source }]));
}

export function listWorkflowSelectionEntries(cwd: string, options?: LoadWorkflowsOptions): WorkflowDirEntry[] {
  return collectWorkflowSelectionEntries(cwd, options).map(({ entry }) => entry);
}

/** Fully loads a picked workflow; returns the warning to show when it cannot be used. */
export function checkSelectedWorkflow(
  identifier: string,
  cwd: string,
  options?: WorkflowLookupOptions,
): string | undefined {
  try {
    const workflow = loadWorkflowByIdentifier(identifier, cwd, options);
    if (workflow === null) {
      return formatWorkflowLoadWarning(identifier, new Error('workflow not found'));
    }
    if (workflow.subworkflow?.visibility === 'internal') {
      return formatWorkflowLoadWarning(identifier, new Error('internal workflow'));
    }
    return undefined;
  } catch (error) {
    return formatWorkflowLoadWarning(identifier, error);
  }
}

export function loadAllWorkflows(cwd: string, options?: LoadWorkflowsOptions): Map<string, WorkflowConfig> {
  return new Map(
    Array.from(loadAllWorkflowsWithSources(cwd, options).entries()).map(([name, entry]) => [name, entry.config]),
  );
}

export function loadAllWorkflowDiscovery(
  cwd: string,
  options?: LoadWorkflowsOptions,
): Map<string, WorkflowDiscoveryConfig> {
  return new Map(
    Array.from(loadAllWorkflowDiscoveryWithSources(cwd, options).entries()).map(([name, entry]) => [name, entry.config]),
  );
}

export function loadAllStandaloneWorkflows(
  cwd: string,
  options?: LoadWorkflowsOptions,
): Map<string, WorkflowDiscoveryConfig> {
  return new Map(
    Array.from(loadAllStandaloneWorkflowsWithSources(cwd, options).entries()).map(([name, entry]) => [name, entry.config]),
  );
}

export function listWorkflows(cwd: string, options?: LoadWorkflowsOptions): string[] {
  return listWorkflowEntries(cwd, options).map((entry) => entry.name).sort();
}
