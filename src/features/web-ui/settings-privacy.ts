import { CST, isAlias, isMap, isNode, isPair, isScalar, isSeq, Parser, visit, type Node } from 'yaml';
import { RemoteCredentialsConfigSchema } from '../../core/models/daemon-config-schema.js';
import { isSettingsLocalPathValue, listSettingsLocalPaths, settingsLocalPathPart, type SettingsPath, type SettingsYamlFile } from '../../core/models/settings-yaml.js';
import { PROVIDER_CREDENTIAL_FIELDS } from '../../infra/config/credentials.js';
import { isMcpCredentialKey, mcpCredentialArguments, mcpUrlCredentials } from '../../infra/config/runtime-provider/mcp-credential-fields.js';
import { hasMcpCredentialLiteral, mcpCredentialArgumentLiteral } from '../../infra/config/runtime-provider/mcp-credentials.js';
import { parseSettingsYaml, SettingsYamlInputError } from '../../infra/config/settingsYaml.js';
import { addSensitiveValue, maskKnownSensitiveValues, REDACTED_VALUE } from '../../shared/utils/sensitive-text.js';

const credentialKeys = new Set<string>(Object.values(PROVIDER_CREDENTIAL_FIELDS).map(([key]) => key));
const remoteCredentialPath = ['daemon', 'remote_worker', 'credentials'];
const directoriesPath = ['provider', 'directories'];
export const SETTINGS_CREDENTIAL_MASK = JSON.stringify(REDACTED_VALUE);

function matchesPath(path: SettingsPath, expected: readonly string[]): boolean {
  return path.length === expected.length && expected.every((key, index) => path[index] === key);
}

function isMcpField(file: SettingsYamlFile, path: SettingsPath): boolean {
  return file === 'runtime.yaml'
    ? path.length === 4 && path[0] === 'mcp' && path[1] === 'servers'
    : path.length === 3 && path[0] === 'mcp_servers';
}

function isConfigCredential(file: SettingsYamlFile, path: SettingsPath): boolean {
  const key = path.at(-1);
  if (key === 'config' && path.at(-3) === 'plugins' && typeof path.at(-2) === 'number') {
    return file === 'config.yaml'
      ? path.length === 5 && path[0] === 'provider_options' && path[1] === 'deepseek_harness'
      : path.length === 7 && path[0] === 'provider' && path[1] === 'profiles' && path[3] === 'options';
  }
  return file === 'config.yaml' && path.length === 1 && typeof key === 'string' && credentialKeys.has(key);
}

interface ProtectedSlot {
  readonly start: number;
  readonly end: number;
  readonly original: string;
  readonly masked: boolean;
  readonly logicalPaths: string;
  readonly argument?: string;
}

export class ProtectedSettingsError extends Error {
  constructor() {
    super('A protected setting cannot be changed here');
  }
}

export class UnmaskedSettingsDraftError extends ProtectedSettingsError {}
export class LegacySettingsMigrationError extends ProtectedSettingsError {}

function isMergeKey(key: unknown, mergeEnabled: boolean): boolean {
  return isScalar(key) && ((typeof key.value === 'symbol' && key.value.description === '<<')
    || (mergeEnabled && key.value === '<<' && (key.type === undefined || key.type === 'PLAIN')));
}

function hasUnresolvedAlias(doc: ReturnType<typeof parseSettingsYaml>, anchor: string): boolean {
  let unresolved = false;
  visit(doc, {
    Alias(_key, alias) {
      if (alias.source !== anchor || alias.resolve(doc) !== undefined) return;
      unresolved = true;
      return visit.BREAK;
    },
  });
  return unresolved;
}

function hasUnresolvedMergeSource(doc: ReturnType<typeof parseSettingsYaml>, mergeEnabled: boolean): boolean {
  let unresolved = false;
  visit(doc, (key, node, path) => {
    const parent = path.at(-1);
    const isSequenceItem = isSeq(parent);
    const pairIndex = path.length - (isSequenceItem ? 2 : 1);
    const pair = path[pairIndex];
    if (!isPair(pair) || !isMergeKey(pair.key, mergeEnabled)) return;
    const collection = path[pairIndex - 1];
    // Ordered maps convert their pairs' keys and values directly.
    if (isSeq(collection) && collection.tag === 'tag:yaml.org,2002:omap') return;
    // Visit inline sequence items in order so an earlier invalid source takes precedence.
    if (isSequenceItem ? pair.value !== parent : key !== 'value' || isSeq(node)) return;

    const resolved = isAlias(node) ? node.resolve(doc) : node;
    const sources = !isSequenceItem && isSeq(resolved) ? resolved.items : [node];
    for (const source of sources) {
      const value = source === node ? resolved : isAlias(source) ? source.resolve(doc) : source;
      if (isMap(value)) continue;
      unresolved = isAlias(source) && value === undefined;
      return visit.BREAK;
    }
    return undefined;
  });
  return unresolved;
}

function readSettingsValue(doc: ReturnType<typeof parseSettingsYaml>, mergeEnabled: boolean): unknown {
  try {
    return doc.toJS();
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    // YAML uses ReferenceError for expansion limits and the same merge message for invalid source types.
    const unresolvedAliasPrefix = 'Unresolved alias (the anchor must be set before the alias): ';
    const unresolved = error instanceof ReferenceError && error.message.startsWith(unresolvedAliasPrefix)
      ? hasUnresolvedAlias(doc, error.message.slice(unresolvedAliasPrefix.length))
      : error.message === 'Merge sources must be maps or map aliases' && hasUnresolvedMergeSource(doc, mergeEnabled);
    if (!unresolved) throw error;
    throw new SettingsYamlInputError('YAML のエイリアスが参照するアンカーを確認してください。', { cause: error });
  }
}

function inspectSettings(source: string, file: SettingsYamlFile, saved?: ReadonlyMap<string, ProtectedSlot>) {
  const doc = parseSettingsYaml(source);
  if (saved !== undefined) {
    visit(doc, {
      Scalar(_key, { value }) {
        if (typeof value === 'string' && /^\[REDACTED\]:(?:value:)?[a-f0-9]{32}$/u.test(value)) {
          throw new UnmaskedSettingsDraftError();
        }
      },
    });
  }
  const mergeEnabled = doc.schema.tags.some((tag) => tag.tag === 'tag:yaml.org,2002:merge' && tag.default);
  const value = readSettingsValue(doc, mergeEnabled);
  const physical = new Map<Node, string>();
  const sensitive = new Map<Node, Set<string>>();
  const argumentsByNode = new Map<Node, string>();
  const diagnosticParts = new Map<Node, readonly { value: string; key?: string }[]>();

  function resolve(node: Node) {
    return isAlias(node) ? node.resolve(doc) : node;
  }

  function keyName(key: unknown) {
    const resolved = isNode(key) ? resolve(key) : key;
    if (isScalar(resolved) && typeof resolved.value !== 'object') return String(resolved.value);
    if (resolved === null || isScalar(resolved) && resolved.value === null) return '';
    return undefined;
  }

  function locate(node: Node, path: SettingsPath): void {
    physical.set(node, JSON.stringify(path));
    if (isMap(node)) {
      let mergeIndex = 0;
      for (const [index, { key, value: child }] of node.items.entries()) {
        if (!isNode(child)) continue;
        // Merge sources have positions in the raw editor, apart from their effective paths.
        const part = isMergeKey(key, mergeEnabled) ? mergeIndex++ : keyName(key) ?? -index - 1;
        locate(child, [...path, part]);
      }
    } else if (isSeq(node)) {
      node.items.forEach((item, index) => { if (isNode(item)) locate(item, [...path, index]); });
    }
  }

  function mark(node: Node, path: SettingsPath): void {
    const paths = sensitive.get(node) ?? new Set<string>();
    paths.add(JSON.stringify(path));
    sensitive.set(node, paths);
    if (isMap(node) || isSeq(node)) {
      // A protected subtree with an external alias can expose its value at the anchor.
      visit(node, (_key, child) => {
        if (isAlias(child)) throw new LegacySettingsMigrationError();
      });
    }
  }

  const ancestors = new Set<Node>();
  function visitLogical(node: Node, path: SettingsPath): void {
    const resolved = resolve(node);
    if (resolved === undefined) return;
    const scalar = isScalar(resolved) ? resolved.value : undefined;
    if (isScalar(resolved) && (scalar == null || typeof scalar === 'string' && scalar.trim() === '')) return;
    const string = typeof scalar === 'string' ? scalar : undefined;
    const field = path.at(-1);
    const container = path.slice(0, -1);
    const header = container.at(-1) === 'headers';
    if (field === 'url' && isMcpField(file, path) && string !== undefined) {
      const literals = mcpUrlCredentials(string).filter(({ value }) => hasMcpCredentialLiteral(value));
      if (string === REDACTED_VALUE || literals.length > 0) {
        diagnosticParts.set(resolved, literals);
        mark(resolved, path);
        return;
      }
    }
    if (isConfigCredential(file, path)
      || file === 'config.yaml' && matchesPath(path, remoteCredentialPath)
        && !RemoteCredentialsConfigSchema.safeParse(resolved.toJS(doc)).success
      || typeof field === 'string' && (header || container.at(-1) === 'env') && isMcpField(file, container)
        && isMcpCredentialKey(field) && (string === undefined || hasMcpCredentialLiteral(string, header ? field : undefined))) {
      if (string !== undefined && typeof field === 'string') diagnosticParts.set(resolved, [{ value: string, key: field }]);
      mark(resolved, path);
      return;
    }

    if (ancestors.has(resolved)) return;
    ancestors.add(resolved);
    if (isMap(resolved)) {
      for (const [index, { key, value: child }] of resolved.items.entries()) {
        if (!isNode(child)) continue;
        if (isMergeKey(key, mergeEnabled)) {
          const source = resolve(child);
          // Shadowed merge values are still present in the raw editor.
          for (const entry of isSeq(source) ? source.items : [source]) {
            if (isNode(entry)) visitLogical(entry, path);
          }
        } else {
          visitLogical(child, [...path, keyName(key) ?? -index - 1]);
        }
      }
    } else if (isSeq(resolved)) {
      if (field === 'args' && isMcpField(file, path)) {
        const items = resolved.items.map((item) => isNode(item) ? resolve(item) : undefined);
        const args = items.map((item) => {
          if (!isScalar(item) || typeof item.value !== 'string') return '';
          if (item.value !== REDACTED_VALUE) return item.value;
          const location = physical.get(item);
          return (location === undefined ? undefined : saved?.get(location)?.argument) ?? item.value;
        });
        for (const [index, { value, isHeader }] of mcpCredentialArguments(args)) {
          const literal = mcpCredentialArgumentLiteral(value, isHeader);
          const item = items[index];
          if (literal === undefined || item === undefined) continue;
          mark(item, [...path, index]);
          argumentsByNode.set(item, args[index]!);
          diagnosticParts.set(item, [{ value: literal }]);
        }
      }
      resolved.items.forEach((item, index) => {
        if (isNode(item)) visitLogical(item, [...path, index]);
      });
    }
    ancestors.delete(resolved);
  }

  if (isNode(doc.contents)) {
    locate(doc.contents, []);
    visitLogical(doc.contents, []);
  }
  const slots = new Map<string, ProtectedSlot>();
  let coveredThrough = 0;
  for (const [node, path] of physical) {
    const range = node.range;
    const paths = sensitive.get(node);
    if (paths === undefined || range == null || range[0] < coveredThrough) continue;
    if (slots.has(path)) throw new LegacySettingsMigrationError();
    slots.set(path, {
      start: range[0], end: range[1], original: source.slice(range[0], range[1]),
      masked: isScalar(node) && node.value === REDACTED_VALUE,
      logicalPaths: JSON.stringify([...paths].sort()), argument: argumentsByNode.get(node),
    });
    coveredThrough = range[1];
  }
  if ([...sensitive.keys()].some((node) => !physical.has(node))) throw new LegacySettingsMigrationError();
  return { slots, value, physical, doc, sensitive, diagnosticParts };
}

function rawYamlHasComments(source: string): boolean {
  const hasComment = (tokens: readonly CST.Token[] | undefined) => tokens?.some(({ type }) => type === 'comment') === true;
  for (const token of new Parser().parse(source)) {
    if (token.type === 'comment') return true;
    if (token.type === 'doc-end' && hasComment(token.end)) return true;
    if (token.type !== 'document') continue;
    let found = hasComment(token.end);
    CST.visit(token, ({ start, sep, key, value }) => {
      found ||= hasComment(start) || hasComment(sep) || [key, value].some((child) => child != null
        && ('end' in child && hasComment(child.end) || child.type === 'block-scalar' && hasComment(child.props)));
      if (found) return CST.visit.BREAK;
      return undefined;
    });
    if (found) return true;
  }
  return false;
}

function replaceSlots(source: string, slots: Iterable<ProtectedSlot>, replacement: (slot: ProtectedSlot) => string): string {
  const parts: string[] = [];
  let cursor = 0;
  for (const slot of slots) {
    parts.push(source.slice(cursor, slot.start), replacement(slot));
    cursor = slot.end;
  }
  parts.push(source.slice(cursor));
  return parts.join('');
}

export function protectSettingsYaml(source: string, file: SettingsYamlFile) {
  const { slots, value } = inspectSettings(source, file);
  if (slots.size === 0) return { content: source, localPaths: listSettingsLocalPaths(value, file) };
  // A comment in a legacy document may duplicate a credential. Keep the raw
  // document unavailable until migration without examining any comment text.
  if (rawYamlHasComments(source)) throw new LegacySettingsMigrationError();
  const content = replaceSlots(source, slots.values(), (slot) =>
    SETTINGS_CREDENTIAL_MASK + (slot.original.match(/\r?\n$/u)?.[0] ?? ''));
  try {
    const projected: unknown = parseSettingsYaml(content).toJS();
    return { content, localPaths: listSettingsLocalPaths(projected, file) };
  } catch {
    // Anchors inside a hidden subtree can be required outside that subtree.
    throw new LegacySettingsMigrationError();
  }
}

export function restoreSettingsYaml(original: string, candidate: string, file: SettingsYamlFile): string {
  const result = restoreSettingsYamlDraft(original, candidate, file);
  if (!result.ok) throw result.error;
  return result.content;
}

export function restoreSettingsYamlDraft(original: string, candidate: string, file: SettingsYamlFile):
  { ok: true; content: string } | { ok: false; error: SettingsYamlInputError } {
  const saved = inspectSettings(original, file);
  let edited: ReturnType<typeof inspectSettings>;
  try {
    edited = inspectSettings(candidate, file, saved.slots);
  } catch (error) {
    if (error instanceof SettingsYamlInputError) return { ok: false, error };
    throw error;
  }
  for (const [node, path] of edited.physical) {
    if (saved.slots.has(path) && (!isScalar(node) || node.value !== REDACTED_VALUE)) {
      throw new UnmaskedSettingsDraftError();
    }
  }
  if (saved.slots.size !== edited.slots.size) throw new ProtectedSettingsError();
  for (const [path, slot] of edited.slots) {
    if (!slot.masked || saved.slots.get(path)?.logicalPaths !== slot.logicalPaths) throw new ProtectedSettingsError();
  }
  if (saved.slots.size !== 0 && (rawYamlHasComments(original) || rawYamlHasComments(candidate))) {
    throw new LegacySettingsMigrationError();
  }
  const restored = Array.from(edited.slots, ([path, slot]) => {
    const { original } = saved.slots.get(path)!;
    const newline = original.endsWith('\n') ? /^[ \t]*\r?\n/u.exec(candidate.slice(slot.end))?.[0] : undefined;
    return { ...slot, end: slot.end + (newline?.length ?? 0), original };
  });
  return { ok: true, content: replaceSlots(candidate, restored, ({ original }) => original) };
}

export function redactSettingsDiagnostic(text: string, sources: readonly (readonly [SettingsYamlFile, string])[]): string {
  const values = new Set<string>();
  const visited = new WeakSet<object>();
  function collect(value: unknown): void {
    if (typeof value === 'string' && value !== REDACTED_VALUE) addSensitiveValue(values, value);
    else if (value !== null && typeof value === 'object' && !visited.has(value)) {
      visited.add(value);
      Object.values(value).forEach(collect);
    }
  }
  try {
    for (const [file, source] of sources) {
      const { doc, sensitive, diagnosticParts } = inspectSettings(source, file);
      for (const node of sensitive.keys()) {
        collect(node.toJS(doc));
        for (const { value, key } of diagnosticParts.get(node) ?? []) addSensitiveValue(values, value, key);
      }
    }
  } catch {
    return REDACTED_VALUE;
  }
  return maskKnownSensitiveValues(text, values);
}

export function settingsModelValues(source: string, file: SettingsYamlFile, sharedPaths: ReadonlySet<string>) {
  const value: unknown = parseSettingsYaml(source).toJS();
  const ancestors = new Set<object>();
  function project(input: unknown, path: SettingsPath, local: boolean): unknown {
    if (typeof input === 'string') {
      const localPath = local ? input : settingsLocalPathPart(path, input, file);
      return localPath && !sharedPaths.has(localPath) ? input.replace(localPath, '[LOCAL PATH]') : input;
    }
    if (input === null || typeof input !== 'object') return input;
    if (ancestors.has(input)) throw new Error('Cyclic settings cannot be shared');
    ancestors.add(input);
    const directories = file === 'runtime.yaml' && matchesPath(path, directoriesPath);
    const projected = Array.isArray(input) ? input.map((item, index) => project(item, [...path, index], local))
      : Object.fromEntries(Object.entries(input)
        .filter(([key]) => !directories || sharedPaths.has(key))
        .map(([key, item]) => [key, project(item, [...path, key], !directories && (local || isSettingsLocalPathValue(key, item)))]));
    ancestors.delete(input);
    return projected;
  }
  return project(value, [], false);
}
