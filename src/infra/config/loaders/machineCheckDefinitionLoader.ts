import { readdirSync, readFileSync, statSync, type Stats } from 'node:fs';
import { extname, join, relative } from 'node:path';
import { parse as parseYaml } from 'yaml';
import type {
  MachineCheckDefinition,
  MachineCheckReference,
  ResolvedMachineCheck,
} from '../../../core/models/machine-check-types.js';
import { MachineCheckDefinitionSchema } from '../../../core/workflow/machine-checks/definition-schema.js';
import { lstatIfExists } from '../../../shared/utils/pathBoundary.js';
import { hasMatchingDirectoryIdentity } from '../../../shared/utils/private-path-identity.js';
import { getResourcesDir } from '../../resources/index.js';
import { getGlobalConfigDir, getProjectConfigDir } from '../paths.js';

const MAX_DEFINITION_BYTES = 1024 * 1024;

type ParsedDefinition = ReturnType<typeof MachineCheckDefinitionSchema.parse>;

function readDefinitionDirectory(path: string, followSymlink = false): Stats | null {
  const entry = lstatIfExists(path);
  const stat = followSymlink && entry?.isSymbolicLink() ? statSync(path) : entry;
  if (stat !== null && (stat.isSymbolicLink() || !stat.isDirectory())) {
    throw new Error(`Machine check directory must be a real directory: ${path}`);
  }
  return stat;
}

function listDefinitionFiles(root: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name))) {
    const entryPath = join(root, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`Machine check entries must not be symlinks: ${entryPath}`);
    if (entry.isDirectory() && readDefinitionDirectory(entryPath) !== null) {
      files.push(...listDefinitionFiles(entryPath));
    }
    if (entry.isFile() && ['.yaml', '.yml'].includes(extname(entry.name))) files.push(entryPath);
  }
  return files;
}

function readDefinition(sourcePath: string): ParsedDefinition {
  if (statSync(sourcePath).size > MAX_DEFINITION_BYTES) {
    throw new Error(`Machine check definition exceeds ${MAX_DEFINITION_BYTES} bytes: ${sourcePath}`);
  }
  let raw: unknown;
  try {
    raw = parseYaml(readFileSync(sourcePath, 'utf8'));
  } catch (error) {
    throw new Error(`Failed to parse machine check definition ${sourcePath}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  const result = MachineCheckDefinitionSchema.safeParse(raw);
  if (!result.success) {
    throw new Error(`Invalid machine check definition ${sourcePath}: ${result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`);
  }
  return result.data;
}

function toDefinition(
  parsed: ParsedDefinition,
  source: MachineCheckDefinition['source'],
  sourcePath: string,
): MachineCheckDefinition {
  return {
    name: parsed.name,
    source,
    sourcePath,
    executor: parsed.executor.type === 'builtin'
      ? { type: 'builtin', check: parsed.executor.check }
      : {
          type: 'command',
          command: parsed.executor.command,
          ...(parsed.executor.cwd === undefined ? {} : { cwd: parsed.executor.cwd }),
          ...(parsed.executor.quint_replay === undefined ? {} : { quintReplay: parsed.executor.quint_replay }),
          ...(parsed.executor.timeout_ms === undefined ? {} : { timeoutMs: parsed.executor.timeout_ms }),
        },
    applicability: {
      ...(parsed.applicability.changed_files === undefined ? {} : { changedFiles: { any: [...parsed.applicability.changed_files.any] } }),
      ...(parsed.applicability.project_files === undefined ? {} : { projectFiles: { any: [...parsed.applicability.project_files.any] } }),
      ...(parsed.applicability.tools === undefined ? {} : { tools: { all: [...parsed.applicability.tools.all] } }),
    },
    defaults: {
      scope: parsed.defaults.scope,
      enforcement: parsed.defaults.enforcement,
      maxAttempts: parsed.defaults.max_attempts,
      onExhausted: parsed.defaults.on_exhausted,
    },
  };
}

function addDefinitions(
  definitions: Map<string, MachineCheckDefinition>,
  root: string,
  source: MachineCheckDefinition['source'],
  loadedDirectory: Stats | null = null,
): Stats | null {
  const directory = readDefinitionDirectory(root);
  if (directory === null || (loadedDirectory !== null && hasMatchingDirectoryIdentity(loadedDirectory, directory))) {
    return directory;
  }
  for (const sourcePath of listDefinitionFiles(root)) {
    const definition = toDefinition(readDefinition(sourcePath), source, sourcePath);
    const expectedPath = `${definition.name}${extname(sourcePath)}`;
    if (relative(root, sourcePath).split(/[\\/]/).join('/') !== expectedPath) {
      throw new Error(`Machine check name "${definition.name}" does not match its definition path: ${sourcePath}`);
    }
    const existing = definitions.get(definition.name);
    if (existing !== undefined) {
      throw new Error(`Duplicate machine check name "${definition.name}" in ${existing.sourcePath} and ${sourcePath}`);
    }
    definitions.set(definition.name, definition);
  }
  return directory;
}

export class MachineCheckRegistry {
  private builtins?: Map<string, MachineCheckDefinition>;
  private definitions?: Map<string, MachineCheckDefinition>;

  constructor(private readonly input: {
    readonly projectRoot: string;
    readonly customCommandsAllowed: boolean;
    readonly builtinChecksDir?: string;
    readonly globalChecksDir?: string;
  }) {}

  private getBuiltins(): Map<string, MachineCheckDefinition> {
    if (this.builtins === undefined) {
      const builtins = new Map<string, MachineCheckDefinition>();
      addDefinitions(builtins, this.input.builtinChecksDir ?? join(getResourcesDir(), 'checks'), 'builtin');
      this.builtins = builtins;
    }
    return this.builtins;
  }

  private getDefinitions(): Map<string, MachineCheckDefinition> {
    if (this.definitions === undefined) {
      const definitions = new Map(this.getBuiltins());
      const globalDirectory = addDefinitions(definitions, this.input.globalChecksDir ?? join(getGlobalConfigDir(), 'checks'), 'global');
      const projectTakt = getProjectConfigDir(this.input.projectRoot);
      // A project can share its configuration root without relaxing the checks directory boundary.
      readDefinitionDirectory(projectTakt, true);
      addDefinitions(definitions, join(projectTakt, 'checks'), 'project', globalDirectory);
      this.definitions = definitions;
    }
    return this.definitions;
  }

  private assertDefinitionAllowed(definition: MachineCheckDefinition): void {
    if (definition.source !== 'builtin' && definition.executor.type === 'command' && !this.input.customCommandsAllowed) {
      throw new Error(`Custom command machine check "${definition.name}" is disabled by default. Configure workflow_machine_checks.custom_scripts in project/global config to allow it.`);
    }
  }

  assertDirectiveAllowed(uses: string): void {
    // Builtin policy coordination only needs the shipped ID, even when no check is bound.
    const definition = this.getBuiltins().get(uses) ?? this.getDefinitions().get(uses);
    if (definition === undefined) throw new Error(`Unknown machine check "${uses}"`);
    this.assertDefinitionAllowed(definition);
  }

  resolve(reference: MachineCheckReference): ResolvedMachineCheck {
    const definition = this.getDefinitions().get(reference.uses);
    if (definition === undefined) throw new Error(`Unknown machine check "${reference.uses}"`);
    const enforcement = reference.enforcement ?? definition.defaults.enforcement;
    if (enforcement === 'advisory'
      && (reference.maxAttempts !== undefined || reference.onExhausted !== undefined)) {
      throw new Error(`advisory machine checks do not accept max_attempts or on_exhausted: "${reference.uses}"`);
    }
    this.assertDefinitionAllowed(definition);
    return {
      uses: reference.uses,
      enforcement,
      maxAttempts: reference.maxAttempts ?? definition.defaults.maxAttempts,
      onExhausted: reference.onExhausted ?? definition.defaults.onExhausted,
      definition,
    };
  }
}
