import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { CST, isAlias, isMap, isNode, isPair, isScalar, isSeq, parseAllDocuments, Parser, visit, type Document, type Node } from 'yaml';
import { RemoteCredentialsConfigSchema } from '../../core/models/daemon-config-schema.js';
import { isSettingsLocalPathValue, settingsLocalPathPart, type SettingsPath, type SettingsYamlFile } from '../../core/models/settings-yaml.js';
import { PROVIDER_CREDENTIAL_FIELDS } from '../../infra/config/credentials.js';
import { isMcpCredentialKey, mcpCredentialArguments, mcpUrlCredentials } from '../../infra/config/runtime-provider/mcp-credential-fields.js';
import { hasMcpCredentialLiteral, mcpCredentialArgumentLiteral } from '../../infra/config/runtime-provider/mcp-credentials.js';
import { parseSettingsYaml, SettingsYamlInputError, SettingsYamlSyntaxError } from '../../infra/config/settingsYaml.js';
import { addSensitiveValue, maskKnownSensitiveValues, REDACTED_VALUE } from '../../shared/utils/sensitive-text.js';
import { LOCAL_PATH_MASK } from '../../shared/utils/redaction-markers.js';

const credentialKeys = new Set<string>(Object.values(PROVIDER_CREDENTIAL_FIELDS).map(([key]) => key));
const remoteCredentialPath = ['daemon', 'remote_worker', 'credentials'];
const directoriesPath = ['provider', 'directories'];
const MASKED_COMMENT = `# ${REDACTED_VALUE}`;
const COPY_MARKER_PREFIX = '[REDACTED:copy:';
const COPY_MARKER_PATTERN = /^\[REDACTED:copy:[a-f0-9]{24}\]$/u;
// Earlier edits may shift byte offsets without changing which item holds a copy.
const copyMarker = (path: string) => `${COPY_MARKER_PREFIX}${createHash('sha256').update(path).digest('hex').slice(0, 24)}]`;
export const MAX_SETTINGS_MASK_BYTES = JSON.stringify(copyMarker('')).length;
const noCredentials: ReadonlySet<string> = new Set();

function matchesPath(path: SettingsPath, expected: readonly string[]): boolean {
  return path.length === expected.length && expected.every((key, index) => path[index] === key);
}

function isMcpField(file: SettingsYamlFile, path: SettingsPath): boolean {
  return file === 'runtime.yaml'
    ? path.length === 4 && path[0] === 'mcp' && path[1] === 'servers'
    : path.length === 3 && path[0] === 'mcp_servers';
}

function isConfigProviderOptionsPath(path: SettingsPath): boolean {
  if (path.at(-1) !== 'provider_options') return false;
  switch (path[0]) {
    case 'provider_options': return path.length === 1;
    case 'provider_routing':
      return path.length === 4 && (path[1] === 'personas' || path[1] === 'tags' || path[1] === 'steps')
        && typeof path[2] === 'string';
    case 'persona_providers': return path.length === 3 && typeof path[1] === 'string';
    case 'takt_providers': return path.length === 3 && path[1] === 'selector';
    case 'auto_routing': return path.length === 4 && path[1] === 'candidates' && typeof path[2] === 'number';
    default: return false;
  }
}

function isConfigCredential(file: SettingsYamlFile, path: SettingsPath): boolean {
  const key = path.at(-1);
  if (key === 'config' && path.at(-3) === 'plugins' && typeof path.at(-2) === 'number') {
    return file === 'config.yaml'
      ? path.at(-4) === 'deepseek_harness' && isConfigProviderOptionsPath(path.slice(0, -4))
      : path.length === 7 && path[0] === 'provider' && path[1] === 'profiles' && path[3] === 'options';
  }
  return file === 'config.yaml' && path.length === 1 && typeof key === 'string' && credentialKeys.has(key);
}

interface SourceRange {
  readonly start: number;
  readonly end: number;
  readonly original: string;
}

interface ProtectedSlot extends SourceRange {
  readonly value: unknown;
  readonly masked: boolean;
  readonly logicalPaths: string;
  readonly argument?: string;
  readonly copy: boolean;
  readonly marker: string;
  readonly sequence?: string;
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

function hasUnresolvedAlias(doc: SettingsDocument, anchor: string): boolean {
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

function hasUnresolvedMergeSource(doc: SettingsDocument, mergeEnabled: boolean): boolean {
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

function readSettingsValue(doc: SettingsDocument, mergeEnabled: boolean): unknown {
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

type SettingsDocument = Document.Parsed;

function resolveNode(doc: SettingsDocument, node: Node): Node | undefined {
  return isAlias(node) ? node.resolve(doc) : node;
}

function keyName(doc: SettingsDocument, key: unknown) {
  const resolved = isNode(key) ? resolveNode(doc, key) : key;
  if (isScalar(resolved) && typeof resolved.value !== 'object') return String(resolved.value);
  if (resolved === null || isScalar(resolved) && resolved.value === null) return '';
  return undefined;
}

function hasMergeKeys(doc: SettingsDocument) {
  return doc.schema.tags.some((tag) => tag.tag === 'tag:yaml.org,2002:merge' && tag.default);
}

function findCredentialNodes(doc: SettingsDocument, file: SettingsYamlFile, savedArgument?: (node: Node) => string | undefined) {
  const mergeEnabled = hasMergeKeys(doc);
  const sensitive = new Map<Node, Set<string>>();
  const argumentsByNode = new Map<Node, string>();
  const diagnosticParts = new Map<Node, readonly { value: string; key?: string }[]>();

  function mark(node: Node, path: SettingsPath): void {
    const paths = sensitive.get(node) ?? new Set<string>();
    paths.add(JSON.stringify(path));
    sensitive.set(node, paths);
  }

  const ancestors = new Set<Node>();
  function visitLogical(node: Node, path: SettingsPath): void {
    const resolved = resolveNode(doc, node);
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
        diagnosticParts.set(resolved, literals.flatMap(({ key, value, decodedValue }) =>
          decodedValue === undefined || decodedValue === value ? [{ key, value }] : [{ key, value }, { key, value: decodedValue }]));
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
          const source = resolveNode(doc, child);
          // Shadowed merge values are still present in the raw editor.
          for (const entry of isSeq(source) ? source.items : [source]) {
            if (isNode(entry)) visitLogical(entry, path);
          }
        } else {
          visitLogical(child, [...path, keyName(doc, key) ?? -index - 1]);
        }
      }
    } else if (isSeq(resolved)) {
      if (field === 'args' && isMcpField(file, path)) {
        const items = resolved.items.map((item) => isNode(item) ? resolveNode(doc, item) : undefined);
        const args = items.map((item) => {
          if (!isScalar(item) || typeof item.value !== 'string') return '';
          if (item.value !== REDACTED_VALUE) return item.value;
          return savedArgument?.(item) ?? item.value;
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

  if (isNode(doc.contents)) visitLogical(doc.contents, []);
  return { sensitive, argumentsByNode, diagnosticParts };
}

function collectSettingsCredentialNodes(doc: SettingsDocument, nodes: ReturnType<typeof findCredentialNodes>, credentials: Set<string>) {
  for (const node of nodes.sensitive.keys()) {
    if (doc.errors.length === 0) {
      collectCredentialValue(node.toJS(doc), credentials, new WeakSet<object>());
    } else {
      // A partial document can retain useful scalars even when an alias cannot be resolved.
      const seen = new Set<Node>();
      const collect = (_key: unknown, child: unknown) => {
        if (!isNode(child) || seen.has(child)) return;
        seen.add(child);
        if (isScalar(child)) collectCredentialValue(child.value, credentials, new WeakSet<object>());
        if (isAlias(child)) {
          const resolved = child.resolve(doc);
          if (resolved !== undefined) visit(resolved, collect);
        }
      };
      visit(node, collect);
    }
    for (const { value, key } of nodes.diagnosticParts.get(node) ?? []) addSensitiveValue(credentials, value, key);
  }
}

function inspectSettings(source: string, file: SettingsYamlFile, doc: SettingsDocument,
  related: ReadonlySet<string>, saved?: { slots: ReadonlyMap<string, ProtectedSlot>; copies: ReadonlyMap<string, ProtectedSlot> }) {
  if (saved !== undefined) {
    visit(doc, {
      Scalar(_key, { value }) {
        if (typeof value === 'string' && /^\[REDACTED\]:(?:value:)?[a-f0-9]{32}$/u.test(value)) {
          throw new UnmaskedSettingsDraftError();
        }
      },
    });
  }
  const mergeEnabled = hasMergeKeys(doc);
  readSettingsValue(doc, mergeEnabled);
  const physical = new Map<Node, string>();
  const sequenceByNode = new Map<Node, string>();
  function locate(node: Node, path: SettingsPath): void {
    const location = JSON.stringify(path);
    physical.set(node, location);
    if (isMap(node)) {
      let mergeIndex = 0;
      for (const [index, { key, value: child }] of node.items.entries()) {
        if (!isNode(child)) continue;
        // Merge sources have positions in the raw editor, apart from their effective paths.
        const part = isMergeKey(key, mergeEnabled) ? mergeIndex++ : keyName(doc, key) ?? -index - 1;
        locate(child, [...path, part]);
      }
    } else if (isSeq(node)) {
      node.items.forEach((item, index) => {
        if (!isNode(item)) return;
        sequenceByNode.set(item, location);
        locate(item, [...path, index]);
      });
    }
  }
  if (isNode(doc.contents)) locate(doc.contents, []);
  const nodes = findCredentialNodes(doc, file, saved === undefined ? undefined : (node) => {
    const path = physical.get(node);
    return path === undefined ? undefined : saved.slots.get(path)?.argument;
  });
  const { sensitive, argumentsByNode } = nodes;
  for (const node of sensitive.keys()) {
    if (isMap(node) || isSeq(node)) {
      // A protected subtree with an external alias can expose its value at the anchor.
      visit(node, (_key, child) => {
        if (isAlias(child)) throw new LegacySettingsMigrationError();
      });
    }
  }
  const credentials = new Set(related);
  collectSettingsCredentialNodes(doc, nodes, credentials);
  const slots = new Map<string, ProtectedSlot>();
  const copies = new Map<string, ProtectedSlot>();
  let coveredThrough = 0;
  for (const [node, path] of physical) {
    const range = node.range;
    const paths = sensitive.get(node);
    if (range == null || range[0] < coveredThrough) continue;
    const scalar = isScalar(node) ? node.value : undefined;
    const isCopyMarker = typeof scalar === 'string' && COPY_MARKER_PATTERN.test(scalar);
    const sequence = sequenceByNode.get(node);
    const previousCopy = isCopyMarker ? saved?.copies.get(scalar) : undefined;
    if (isCopyMarker && (previousCopy === undefined || paths !== undefined || previousCopy.sequence !== sequence
      || (sequence === undefined && previousCopy.logicalPaths !== path))) {
      if (saved === undefined) throw new LegacySettingsMigrationError();
      throw new ProtectedSettingsError();
    }
    const copy = paths === undefined && (isCopyMarker || scalarContainsCredential(scalar, credentials));
    if (paths === undefined && !copy) continue;
    if (slots.has(path)) throw new LegacySettingsMigrationError();
    const marker = copy ? (isCopyMarker ? scalar : copyMarker(path)) : REDACTED_VALUE;
    const slot: ProtectedSlot = {
      start: range[0], end: range[1], original: source.slice(range[0], range[1]),
      value: isScalar(node) ? scalar : node.toJS(doc),
      marker, masked: scalar === marker, copy, logicalPaths: paths === undefined ? path : JSON.stringify([...paths].sort()),
      argument: argumentsByNode.get(node), sequence,
    };
    if (copy) {
      if (copies.has(marker)) throw new ProtectedSettingsError();
      copies.set(marker, slot);
    }
    slots.set(path, slot);
    coveredThrough = range[1];
  }
  if ([...sensitive.keys()].some((node) => !physical.has(node))) throw new LegacySettingsMigrationError();
  return { slots, copies, physical, sequenceByNode, credentials };
}

function yamlComments(source: string): SourceRange[] {
  const comments = new Map<number, SourceRange>();
  function collect(tokens: readonly CST.Token[] | undefined) {
    for (const token of tokens ?? []) {
      if (token.type === 'comment') comments.set(token.offset, {
        start: token.offset, end: token.offset + token.source.length, original: token.source,
      });
    }
  }
  for (const token of new Parser().parse(source)) {
    if (token.type === 'comment') collect([token]);
    if (token.type === 'doc-end') collect(token.end);
    if (token.type !== 'document') continue;
    collect(token.end);
    CST.visit(token, ({ start, sep, key, value }) => {
      collect(start);
      collect(sep);
      for (const child of [key, value]) {
        if (child == null) continue;
        if ('end' in child) collect(child.end);
        if (child.type === 'block-scalar') collect(child.props);
      }
    });
  }
  return [...comments.values()].sort((left, right) => left.start - right.start);
}

function replaceSlots<T extends SourceRange>(source: string, slots: Iterable<T>, replacement: (slot: T) => string): string {
  const parts: string[] = [];
  let cursor = 0;
  for (const slot of slots) {
    parts.push(source.slice(cursor, slot.start), replacement(slot));
    cursor = slot.end;
  }
  parts.push(source.slice(cursor));
  return parts.join('');
}

function privateYamlComments(comments: readonly SourceRange[], slots: ReadonlyMap<string, ProtectedSlot>, credentials: ReadonlySet<string>) {
  const occupied = [...slots.values()];
  // A block scalar's header and comments inside a protected collection travel with the value.
  return comments.filter((comment) => scalarContainsCredential(comment.original, credentials)
    && !occupied.some((slot) => slot.start <= comment.start && comment.end <= slot.end));
}

export function protectSettingsYaml(source: string, file: SettingsYamlFile, related = noCredentials) {
  const { slots, credentials } = inspectSettings(source, file, parseSettingsYaml(source), related);
  if (credentials.size === 0 && slots.size === 0) return { content: source };
  const comments = yamlComments(source);
  const hiddenComments = privateYamlComments(comments, slots, credentials);
  if (hiddenComments.length > 0 && comments.some(({ original }) => original === MASKED_COMMENT)) {
    throw new LegacySettingsMigrationError();
  }
  const replacements = [
    ...Array.from(slots.values(), (slot) => ({
      ...slot, text: JSON.stringify(slot.marker) + (slot.original.match(/\r?\n$/u)?.[0] ?? ''),
    })),
    ...hiddenComments.map((comment) => ({ ...comment, text: MASKED_COMMENT })),
  ].sort((left, right) => left.start - right.start);
  const content = replaceSlots(source, replacements, ({ text }) => text);
  try {
    const projected: unknown = parseSettingsYaml(content).toJS();
    if (scalarContainsCredential(content, credentials) || containsSettingsCredential(projected, credentials)) {
      throw new LegacySettingsMigrationError();
    }
    return { content };
  } catch {
    // Anchors inside a hidden subtree can be required outside that subtree.
    throw new LegacySettingsMigrationError();
  }
}

export function restoreSettingsYaml(original: string, candidate: string, file: SettingsYamlFile, related = noCredentials): string {
  const result = restoreSettingsYamlDraft(original, candidate, file, related);
  if (!result.ok) throw result.error;
  return result.content;
}

export function restoreSettingsYamlDraft(original: string, candidate: string, file: SettingsYamlFile, related = noCredentials):
  { ok: true; content: string; credentials: ReadonlySet<string> } | { ok: false; error: SettingsYamlInputError } {
  const saved = inspectSettings(original, file, parseSettingsYaml(original), related);
  const copies = new Map(saved.copies);
  const credentials = new Set(saved.credentials);
  let edited: ReturnType<typeof inspectSettings>;
  try {
    const document = parseSettingsYaml(candidate);
    const markers = new Set<string>();
    visit(document, {
      Scalar(_key, { value }) {
        if (typeof value === 'string' && COPY_MARKER_PATTERN.test(value) && !copies.has(value)) markers.add(value);
      },
    });
    if (markers.size > 0) {
      // A consultation can hide an ordinary saved scalar it has just recognized.
      // Its marker can restore only a value from this revision's original YAML.
      for (const [node, path] of saved.physical) {
        if (!isScalar(node) || node.range == null || saved.slots.has(path)) continue;
        const marker = copyMarker(path);
        if (!markers.has(marker)) continue;
        const [start, end] = node.range;
        copies.set(marker, {
          start, end, original: original.slice(start, end), value: node.value, masked: false,
          logicalPaths: path, marker, copy: true, sequence: saved.sequenceByNode.get(node),
        });
        collectCredentialValue(node.value, credentials, new WeakSet<object>());
      }
    }
    edited = inspectSettings(candidate, file, document, saved.credentials, { slots: saved.slots, copies });
  } catch (error) {
    if (error instanceof SettingsYamlInputError) return { ok: false, error };
    throw error;
  }
  for (const [node, path] of edited.physical) {
    const existing = saved.slots.get(path);
    if (existing !== undefined && !existing.copy && (!isScalar(node) || node.value !== REDACTED_VALUE)) {
      throw new UnmaskedSettingsDraftError();
    }
  }
  for (const [path, slot] of saved.slots) {
    if (!slot.copy && !edited.slots.has(path)) throw new ProtectedSettingsError();
  }
  for (const [path, slot] of edited.slots) {
    if (!slot.masked) throw new ProtectedSettingsError();
    if (slot.copy) continue; // inspectSettings resolves each copy marker within its original location or sequence.
    const previous = saved.slots.get(path);
    if (previous?.copy !== false || previous.logicalPaths !== slot.logicalPaths) throw new ProtectedSettingsError();
  }
  const originalComments = yamlComments(original);
  const candidateComments = yamlComments(candidate);
  const savedSlot = (path: string, slot: ProtectedSlot) => (slot.copy ? copies.get(slot.marker) : saved.slots.get(path))!;
  const restored: SourceRange[] = Array.from(edited.slots, ([path, slot]) => {
    const { original } = savedSlot(path, slot);
    const suffix = candidate.slice(slot.end);
    if (/^[|>]/u.test(original) && /^[ \t]+#/u.test(suffix)) throw new ProtectedSettingsError();
    const newline = original.endsWith('\n') ? /^[ \t]*\r?\n/u.exec(suffix)?.[0] : undefined;
    return { ...slot, end: slot.end + (newline?.length ?? 0), original };
  });
  const privateComments = privateYamlComments(originalComments, saved.slots, saved.credentials);
  if (privateComments.length > 0) {
    const markers = candidateComments.filter(({ original }) => original === MASKED_COMMENT);
    if (markers.length !== privateComments.length || originalComments.some(({ original }) => original === MASKED_COMMENT)) {
      throw new ProtectedSettingsError();
    }
    for (const [index, slot] of markers.entries()) restored.push({ ...slot, original: privateComments[index]!.original });
  }
  restored.sort((left, right) => left.start - right.start);
  const content = replaceSlots(candidate, restored, ({ original }) => original);
  if (edited.slots.size > 0) {
    try {
      const verified = inspectSettings(content, file, parseSettingsYaml(content), credentials);
      for (const [path, slot] of edited.slots) {
        const previous = savedSlot(path, slot);
        const current = verified.slots.get(path);
        if (current === undefined || current.copy !== previous.copy
          || !isDeepStrictEqual(current.value, previous.value)
          || !slot.copy && current.logicalPaths !== previous.logicalPaths) {
          throw new ProtectedSettingsError();
        }
      }
    } catch {
      throw new ProtectedSettingsError();
    }
  }
  return { ok: true, content, credentials };
}

function collectCredentialValue(value: unknown, credentials: Set<string>, seen: WeakSet<object>): void {
  if (typeof value === 'string' && value !== REDACTED_VALUE) addSensitiveValue(credentials, value);
  else if (typeof value === 'number' || typeof value === 'boolean') credentials.add(String(value));
  else if (value !== null && typeof value === 'object' && !seen.has(value)) {
    seen.add(value);
    for (const child of Object.values(value)) collectCredentialValue(child, credentials, seen);
  }
}

function scalarContainsCredential(value: unknown, credentials: ReadonlySet<string>): boolean {
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') return false;
  const text = String(value);
  return maskKnownSensitiveValues(text, credentials) !== text;
}

export function containsSettingsCredential(value: unknown, credentials: ReadonlySet<string>): boolean {
  if (credentials.size === 0) return false;
  const seen = new WeakSet<object>();
  function contains(input: unknown): boolean {
    if (input === null || typeof input !== 'object') return scalarContainsCredential(input, credentials);
    if (seen.has(input)) return false;
    seen.add(input);
    if (Array.isArray(input)) return input.some(contains);
    return Object.entries(input).some(([key, child]) => scalarContainsCredential(key, credentials) || contains(child));
  }
  return contains(value);
}

export function settingsCredentialValues(sources: readonly (readonly [SettingsYamlFile, string])[]): Set<string> {
  const values = new Set<string>();
  for (const [file, source] of sources) {
    let documents: readonly SettingsDocument[];
    try { documents = [parseSettingsYaml(source)]; }
    catch (error) {
      if (!(error instanceof SettingsYamlSyntaxError)) throw error;
      documents = parseAllDocuments(source, { logLevel: 'error' });
    }
    for (const doc of documents) collectSettingsCredentialNodes(doc, findCredentialNodes(doc, file), values);
  }
  return values;
}

export function redactSettingsDiagnostic(text: string, sources: readonly (readonly [SettingsYamlFile, string])[],
  restored: ReadonlySet<string> = noCredentials): string {
  try { return maskKnownSensitiveValues(text, new Set([...restored, ...settingsCredentialValues(sources)])); }
  catch { return REDACTED_VALUE; }
}

export function settingsModelValues(source: string, file: SettingsYamlFile, sharedPaths: ReadonlySet<string>) {
  const value: unknown = parseSettingsYaml(source).toJS();
  const ancestors = new Set<object>();
  function project(input: unknown, path: SettingsPath, local: boolean): unknown {
    if (typeof input === 'string') {
      const localPath = local ? { value: input, start: 0 } : settingsLocalPathPart(path, input, file, value);
      if (!localPath?.value || sharedPaths.has(localPath.value)) return input;
      const { start, value: privatePath } = localPath;
      return input.slice(0, start) + LOCAL_PATH_MASK + input.slice(start + privatePath.length);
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
