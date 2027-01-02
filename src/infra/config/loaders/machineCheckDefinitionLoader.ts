import { readdirSync, readFileSync, realpathSync, statSync, type Stats } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { DEFAULT_EDIT_CHECK } from '../../../core/models/machine-check-types.js';
import type {
  MachineCheckDefinition,
  MachineCheckGuidance,
  MachineCheckImplementation,
  MachineCheckReference,
  ResolvedMachineCheck,
} from '../../../core/models/machine-check-types.js';
import {
  MachineCheckDefinitionSchema,
  MachineCheckDirectorySchema,
  MachineCheckLanguagesSchema,
} from '../../../core/workflow/machine-checks/definition-schema.js';
import { builtinMachineCheckExtensions } from '../../../core/workflow/machine-checks/builtin.js';
import { assertPathSegmentsAreSafe, lstatIfExists } from '../../../shared/utils/pathBoundary.js';
import { hasMatchingDirectoryIdentity } from '../../../shared/utils/private-path-identity.js';
import { getResourcesDir } from '../../resources/index.js';
import { getGlobalConfigDir, getProjectConfigDir } from '../paths.js';

const MAX_DEFINITION_BYTES = 1024 * 1024;
const CHECK_FILENAME = 'check.yaml';
const LANGUAGES_FILENAME = 'languages.yaml';

type ParsedDefinition = ReturnType<typeof MachineCheckDefinitionSchema.parse>;
type DirectoryDefinition = ReturnType<typeof MachineCheckDirectorySchema.parse>;
type Languages = ReadonlyMap<string, readonly string[]>;
type DefinitionFile =
  | { readonly path: string; readonly kind: 'single' }
  | { readonly path: string; readonly kind: 'directory'; readonly parsed: DirectoryDefinition };

function readDefinitionDirectory(path: string, followSymlink = false): Stats | null {
  const entry = lstatIfExists(path);
  const stat = followSymlink && entry?.isSymbolicLink() ? statSync(path) : entry;
  if (stat !== null && (stat.isSymbolicLink() || !stat.isDirectory())) {
    throw new Error(`Machine check directory must be a real directory: ${path}`);
  }
  return stat;
}

function isYamlFile(path: string): boolean {
  return ['.yaml', '.yml'].includes(extname(path));
}

function listDefinitionFiles(root: string, directory = root, scripts = new Set<string>()): DefinitionFile[] {
  const files: DefinitionFile[] = [];
  const entries = readdirSync(directory, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name));
  let directoryDefinition: Extract<DefinitionFile, { kind: 'directory' }> | undefined;
  const manifest = resolve(directory, CHECK_FILENAME);
  if (directory !== root && entries.some((entry) => entry.name === CHECK_FILENAME && entry.isFile())
    && (scripts.size === 0 || !scripts.has(realpathSync.native(manifest)))) {
    const raw = readYaml(manifest);
    if (raw !== null && typeof raw === 'object' && 'implementations' in raw) {
      const parsed = validateDefinition(manifest, MachineCheckDirectorySchema.safeParse(raw));
      directoryDefinition = { path: manifest, kind: 'directory', parsed };
      for (const { executor } of parsed.implementations) {
        if (executor.type !== 'command' || !isYamlFile(executor.script.toLowerCase())) continue;
        const script = realpathSync.native(definitionAsset(manifest, executor.script));
        if (script === realpathSync.native(manifest)) throw new Error(`Machine check definition cannot also be its own script: ${manifest}`);
        if (isYamlFile(script)) scripts.add(script);
      }
    }
  }
  for (const entry of entries) {
    const entryPath = resolve(directory, entry.name);
    if (directoryDefinition?.path === entryPath) {
      files.push(directoryDefinition);
      continue;
    }
    if (entry.isSymbolicLink()) throw new Error(`Machine check entries must not be symlinks: ${entryPath}`);
    if (entry.isDirectory() && readDefinitionDirectory(entryPath) !== null) {
      files.push(...listDefinitionFiles(root, entryPath, scripts));
    }
    if (directory === root && entry.name === LANGUAGES_FILENAME) continue;
    if (entry.isFile() && isYamlFile(entry.name) && (scripts.size === 0 || !scripts.has(realpathSync.native(entryPath)))) {
      files.push({ path: entryPath, kind: 'single' });
    }
  }
  return files;
}

function readYaml(sourcePath: string): unknown {
  if (statSync(sourcePath).size > MAX_DEFINITION_BYTES) {
    throw new Error(`Machine check definition exceeds ${MAX_DEFINITION_BYTES} bytes: ${sourcePath}`);
  }
  try {
    return parseYaml(readFileSync(sourcePath, 'utf8'));
  } catch (error) {
    throw new Error(`Failed to parse machine check definition ${sourcePath}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

function validateDefinition<T>(sourcePath: string, result: ReturnType<import('zod/v4').ZodType<T>['safeParse']>): T {
  if (!result.success) {
    throw new Error(`Invalid machine check definition ${sourcePath}: ${result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`);
  }
  return result.data;
}

function toDefinitionBase(
  parsed: ParsedDefinition | DirectoryDefinition,
  source: MachineCheckDefinition['source'],
  sourcePath: string,
) {
  return {
    name: parsed.name,
    source,
    sourcePath,
    applicability: {
      ...(parsed.applicability?.changed_files === undefined ? {} : { changedFiles: { any: [...parsed.applicability.changed_files.any] } }),
      ...(parsed.applicability?.project_files === undefined ? {} : { projectFiles: { any: [...parsed.applicability.project_files.any] } }),
      ...(parsed.applicability?.tools === undefined ? {} : { tools: { all: [...parsed.applicability.tools.all] } }),
    },
    defaults: {
      scope: parsed.defaults.scope,
      enforcement: parsed.defaults.enforcement,
      maxAttempts: parsed.defaults.max_attempts,
      onExhausted: parsed.defaults.on_exhausted,
    },
  };
}

function toDefinition(parsed: ParsedDefinition, source: MachineCheckDefinition['source'], sourcePath: string): MachineCheckDefinition {
  return {
    ...toDefinitionBase(parsed, source, sourcePath),
    executor: parsed.executor.type === 'builtin'
      ? parsed.executor
      : {
          type: 'command',
          command: parsed.executor.command,
          ...(parsed.executor.cwd === undefined ? {} : { cwd: parsed.executor.cwd }),
          ...(parsed.executor.quint_replay === undefined ? {} : { quintReplay: parsed.executor.quint_replay }),
          ...(parsed.executor.timeout_ms === undefined ? {} : { timeoutMs: parsed.executor.timeout_ms }),
        },
  };
}

function readLanguages(root: string, languages: Map<string, readonly string[]>): void {
  const path = join(root, LANGUAGES_FILENAME);
  const entry = lstatIfExists(path);
  if (entry === null) return;
  if (!entry.isFile() || entry.isSymbolicLink()) throw new Error(`Machine check languages must be a real file: ${path}`);
  const parsed = MachineCheckLanguagesSchema.parse(readYaml(path));
  const registered = new Set([...languages.values()].flat());
  for (const [name, extensions] of Object.entries(parsed)) {
    if (languages.has(name)) throw new Error(`Duplicate machine check language "${name}" in ${path}`);
    for (const extension of extensions) {
      if (registered.has(extension)) throw new Error(`Duplicate machine check extension "${extension}" in ${path}`);
      registered.add(extension);
    }
    languages.set(name, extensions);
  }
}

function definitionAsset(sourcePath: string, asset: string): string {
  const directory = dirname(sourcePath);
  const path = resolve(directory, asset);
  const entry = assertPathSegmentsAreSafe(directory, path,
    (_violation, segment) => new Error(`Machine check asset must be inside its definition directory without symlinks: ${segment}`),
    { rejectSamePath: true });
  if (entry?.isFile() !== true) throw new Error(`Machine check asset must be a regular file: ${path}`);
  return path;
}

function toDirectoryDefinition(
  parsed: DirectoryDefinition,
  source: MachineCheckDefinition['source'],
  sourcePath: string,
  languageCatalog: Languages,
): MachineCheckDefinition {
  const extensionsFor = (language: string): readonly string[] => {
    const extensions = languageCatalog.get(language);
    if (extensions === undefined) throw new Error(`Unknown machine check language "${language}" in ${sourcePath}`);
    return extensions;
  };
  const routedLanguages = new Set<string>();
  let builtinRouted = false;
  const implementations: MachineCheckImplementation[] = parsed.implementations.map(({ languages, executor }) => {
    const extensions = languages.flatMap((language) => {
      if (routedLanguages.has(language)) throw new Error(`Machine check language "${language}" has multiple implementations in ${sourcePath}`);
      routedLanguages.add(language);
      return extensionsFor(language);
    });
    if (executor.type === 'builtin') {
      const allowedExtensions = builtinMachineCheckExtensions(executor.check);
      if (builtinRouted || !extensions.every((extension) => allowedExtensions.has(extension))) {
        throw new Error(`List the supported languages for the builtin machine check in one implementation in ${sourcePath}`);
      }
      builtinRouted = true;
      return { languages, extensions, executor };
    }
    return {
      languages,
      extensions,
      executor: {
        type: 'command',
        command: executor.interpreter,
        script: definitionAsset(sourcePath, executor.script),
        ...(executor.timeout_ms === undefined ? {} : { timeoutMs: executor.timeout_ms }),
      },
    };
  });
  let guidance: MachineCheckGuidance | undefined;
  if (parsed.guidance !== undefined) {
    const localized: { -readonly [L in keyof MachineCheckGuidance['localized']]: MachineCheckGuidance['localized'][L] } = {};
    const languageByExtension: Record<string, string> = {};
    const readGuidance = (relativePath: string): string => {
      const path = definitionAsset(sourcePath, relativePath);
      if (statSync(path).size > MAX_DEFINITION_BYTES) throw new Error(`Machine check guidance exceeds ${MAX_DEFINITION_BYTES} bytes: ${path}`);
      return readFileSync(path, 'utf8').trim();
    };
    for (const locale of ['ja', 'en'] as const) {
      const raw = parsed.guidance[locale];
      if (raw === undefined) continue;
      const contents = new Map<string, string>();
      const readOnce = (file: string): string => {
        const existing = contents.get(file);
        if (existing !== undefined) return existing;
        const content = readGuidance(file);
        contents.set(file, content);
        return content;
      };
      localized[locale] = {
        common: readOnce(raw.common),
        languages: Object.fromEntries(Object.entries(raw.languages ?? {}).map(([language, file]) => {
          for (const extension of extensionsFor(language)) languageByExtension[extension] = language;
          return [language, readOnce(file)];
        })),
      };
    }
    for (const language of routedLanguages) {
      for (const extension of extensionsFor(language)) languageByExtension[extension] = language;
    }
    guidance = { uses: parsed.name, languageByExtension, localized };
  }
  return {
    ...toDefinitionBase(parsed, source, sourcePath),
    implementations,
    ...(guidance === undefined ? {} : { guidance }),
  };
}

function addDefinitions(
  definitions: Map<string, MachineCheckDefinition>,
  root: string,
  source: MachineCheckDefinition['source'],
  languages: Map<string, readonly string[]>,
  loadedDirectory: Stats | null = null,
): Stats | null {
  const directory = readDefinitionDirectory(root);
  if (directory === null || (loadedDirectory !== null && hasMatchingDirectoryIdentity(loadedDirectory, directory))) {
    return directory;
  }
  readLanguages(root, languages);
  for (const entry of listDefinitionFiles(root)) {
    const sourcePath = entry.path;
    const definition = entry.kind === 'directory'
      ? toDirectoryDefinition(entry.parsed, source, sourcePath, languages)
      : toDefinition(validateDefinition(sourcePath, MachineCheckDefinitionSchema.safeParse(readYaml(sourcePath))), source, sourcePath);
    const expectedPath = entry.kind === 'directory'
      ? `${definition.name}/${CHECK_FILENAME}`
      : `${definition.name}${extname(sourcePath)}`;
    if (relative(root, sourcePath).split(/[\\/]/).join('/') !== expectedPath) {
      throw new Error(`Machine check name "${definition.name}" does not match its definition path: ${sourcePath}`);
    }
    const existing = definitions.get(definition.name);
    // Explicit bindings may select one same-name custom definition. The implicit
    // edit check still resolves from the separate builtin registry.
    const replacesBuiltinEditCheck = definition.name === DEFAULT_EDIT_CHECK
      && existing?.source === 'builtin'
      && source !== 'builtin';
    if (existing !== undefined && !replacesBuiltinEditCheck) {
      throw new Error(`Duplicate machine check name "${definition.name}" in ${existing.sourcePath} and ${sourcePath}`);
    }
    definitions.set(definition.name, definition);
  }
  return directory;
}

export class MachineCheckRegistry {
  private builtins?: { definitions: Map<string, MachineCheckDefinition>; languages: Languages };
  private definitions?: Map<string, MachineCheckDefinition>;

  constructor(private readonly input: {
    readonly projectRoot: string;
    readonly customCommandsAllowed: boolean;
    readonly builtinChecksDir?: string;
    readonly globalChecksDir?: string;
  }) {}

  private getBuiltins() {
    if (this.builtins === undefined) {
      const definitions = new Map<string, MachineCheckDefinition>();
      const languages = new Map<string, readonly string[]>();
      addDefinitions(definitions, this.input.builtinChecksDir ?? join(getResourcesDir(), 'checks'), 'builtin', languages);
      this.builtins = { definitions, languages };
    }
    return this.builtins;
  }

  private getDefinitions(): Map<string, MachineCheckDefinition> {
    if (this.definitions === undefined) {
      const builtins = this.getBuiltins();
      const definitions = new Map(builtins.definitions);
      const languages = new Map(builtins.languages);
      const globalDirectory = addDefinitions(definitions, this.input.globalChecksDir ?? join(getGlobalConfigDir(), 'checks'), 'global', languages);
      const projectTakt = getProjectConfigDir(this.input.projectRoot);
      // A project can share its configuration root without relaxing the checks directory boundary.
      readDefinitionDirectory(projectTakt, true);
      addDefinitions(definitions, join(projectTakt, 'checks'), 'project', languages, globalDirectory);
      this.definitions = definitions;
    }
    return this.definitions;
  }

  private assertDefinitionAllowed(definition: MachineCheckDefinition): void {
    if (definition.source !== 'builtin' && !this.input.customCommandsAllowed
      && (definition.executor?.type === 'command' || definition.implementations?.some(({ executor }) => executor.type === 'command'))) {
      throw new Error(`Custom command machine check "${definition.name}" is disabled by default. Configure workflow_machine_checks.custom_scripts in project/global config to allow it.`);
    }
  }

  assertDirectiveAllowed(uses: string): MachineCheckGuidance | undefined {
    // Builtin policy coordination only needs the shipped ID, even when no check is bound.
    const definition = this.getBuiltins().definitions.get(uses) ?? this.getDefinitions().get(uses);
    if (definition === undefined) throw new Error(`Unknown machine check "${uses}"`);
    this.assertDefinitionAllowed(definition);
    // The default edit check can share its ID with a different explicit definition.
    return uses === DEFAULT_EDIT_CHECK ? undefined : definition.guidance;
  }

  resolve(reference: MachineCheckReference): ResolvedMachineCheck {
    const definition = this.getDefinitions().get(reference.uses);
    if (definition === undefined) throw new Error(`Unknown machine check "${reference.uses}"`);
    return this.resolveReference(reference, definition);
  }

  resolveDefaultEditCheck(): ResolvedMachineCheck | undefined {
    // Historical execution bundles must use the definitions shipped with their source.
    const definition = this.getBuiltins().definitions.get(DEFAULT_EDIT_CHECK);
    if (definition === undefined) return undefined;
    return this.resolveReference({ uses: DEFAULT_EDIT_CHECK }, definition);
  }

  private resolveReference(reference: MachineCheckReference, definition: MachineCheckDefinition): ResolvedMachineCheck {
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
