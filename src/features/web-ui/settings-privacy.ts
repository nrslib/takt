import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { CST, isAlias, isMap, isNode, isPair, isScalar, isSeq, parseAllDocuments, Parser, visit, type Document, type Node } from 'yaml';
import { RemoteCredentialsConfigSchema } from '../../core/models/daemon-config-schema.js';
import { isConfigProviderOptionsPath, isSettingsLocalPathValue, listSettingsLocalPaths, settingsLocalPathPart, type SettingsPath, type SettingsYamlFile } from '../../core/models/settings-yaml.js';
import { PROVIDER_CREDENTIAL_FIELDS } from '../../infra/config/credentials.js';
import { isMcpCredentialKey, mcpCredentialArguments, mcpUrlCredentials, parseMcpFlag } from '../../infra/config/runtime-provider/mcp-credential-fields.js';
import { hasMcpCredentialLiteral, mcpCredentialArgumentLiterals } from '../../infra/config/runtime-provider/mcp-credentials.js';
import { MAX_SETTINGS_YAML_BYTES, parseSettingsYaml, SettingsYamlInputError, SettingsYamlSyntaxError } from '../../infra/config/settingsYaml.js';
import { addSensitiveValue, knownValueRanges, maskKnownSensitiveValues, maskSensitiveRanges, REDACTED_VALUE, stripMatchingQuotes, substringSensitiveRanges } from '../../shared/utils/sensitive-text.js';
import { LOCAL_PATH_MASK } from '../../shared/utils/redaction-markers.js';
import { isDeclaredSettingsKey } from './settings-fields.js';

const credentialKeys = new Set<string>(Object.values(PROVIDER_CREDENTIAL_FIELDS).map(([key]) => key));
const remoteCredentialPath = ['daemon', 'remote_worker', 'credentials'];
const directoriesPath = ['provider', 'directories'];
const MASKED_COMMENT = `# ${REDACTED_VALUE}`;
const COPY_MARKER_PREFIX = '[REDACTED:copy:';
const COPY_MARKER_PATTERN = /^\[REDACTED:copy:[a-f0-9]{24}\]$/u;
const URL_PERCENT_ESCAPE = /%[0-9a-f]{2}/giu;
// Earlier edits may shift byte offsets without changing which item holds a copy.
const copyMarker = (path: string) => `${COPY_MARKER_PREFIX}${createHash('sha256').update(path).digest('hex').slice(0, 24)}]`;
export const MAX_SETTINGS_MASK_BYTES = JSON.stringify(copyMarker('')).length;
export interface SettingsCredentials {
  readonly literals: ReadonlySet<string>;
  readonly urlEscapes: ReadonlySet<string>;
  readonly pluginValues: ReadonlySet<string>;
  readonly pluginKeys: ReadonlySet<string>;
}

export function copySettingsCredentials(credentials?: SettingsCredentials) {
  return {
    literals: new Set(credentials?.literals),
    urlEscapes: new Set(credentials?.urlEscapes),
    pluginValues: new Set(credentials?.pluginValues),
    pluginKeys: new Set(credentials?.pluginKeys),
  };
}

const noCredentials: SettingsCredentials = copySettingsCredentials();
type CollectedSettingsCredentials = ReturnType<typeof copySettingsCredentials>;
const MAX_CREDENTIAL_NODE_VISITS = 100;

function matchesPath(path: SettingsPath, expected: readonly string[]): boolean {
  return path.length === expected.length && expected.every((key, index) => path[index] === key);
}

function isMcpField(file: SettingsYamlFile, path: SettingsPath): boolean {
  return file === 'runtime.yaml'
    ? path.length === 4 && path[0] === 'mcp' && path[1] === 'servers'
    : path.length === 3 && path[0] === 'mcp_servers';
}

function isSettingsCredentialUrl(file: SettingsYamlFile, path: SettingsPath): boolean {
  if (path.at(-1) === 'url') return isMcpField(file, path);
  if (path.at(-1) !== 'base_url') return false;
  return file === 'config.yaml'
    ? isConfigProviderOptionsPath(path.slice(0, -2)) && isDeclaredSettingsKey(file, path)
    : path.length === 5 && path[0] === 'provider' && path[1] === 'profiles' && typeof path[2] === 'string' && path[3] === 'options';
}

function mcpArgumentValue(value: string): string {
  const argument = stripMatchingQuotes(value.trim());
  const inline = parseMcpFlag(argument)?.inlineValue;
  const payload = inline === undefined ? argument : stripMatchingQuotes(inline.trim());
  return stripMatchingQuotes(payload.replace(/^[a-z_][a-z0-9_]*=/iu, '').trim());
}

function mcpConnectionUrl(file: SettingsYamlFile, path: SettingsPath, value: string): string | undefined {
  const field = path.at(-1);
  const kind = path.at(-2);
  const argument = kind === 'args' && typeof field === 'number';
  if (!argument && (kind !== 'env' || typeof field !== 'string')) return undefined;
  if (!isMcpField(file, path.slice(0, -1))) return undefined;
  const url = argument ? mcpArgumentValue(value) : value.trim();
  // Connection URLs can omit the host, for example when using a Unix socket.
  return /^[a-z][a-z0-9+.-]*:\/\//iu.test(url) ? url : undefined;
}

interface CredentialLiteral {
  readonly value: string;
  readonly key?: string;
  readonly urlEncoded?: true;
}

function settingsUrlCredentialLiterals(url: string): CredentialLiteral[] {
  return mcpUrlCredentials(url, 'redaction').flatMap(({ key, start, end }) => {
    const value = url.slice(start, end);
    const passwordStart = key === 'userinfo' ? value.indexOf(':') + 1 : 0;
    // A separately copied password must be protected even when the username is absent.
    const values = passwordStart === 0 ? [value] : [value, value.slice(passwordStart)];
    return values.filter((part) => hasMcpCredentialLiteral(part)).flatMap((part) => {
      let decoded: string;
      try {
        decoded = key === 'userinfo' ? decodeURIComponent(part) : new URLSearchParams(`value=${part}`).get('value')!;
      } catch { decoded = part; }
      const raw: CredentialLiteral = { key, value: part, urlEncoded: true };
      return decoded === part ? [raw] : [raw, { key, value: decoded }];
    });
  });
}

function isPluginConfig(file: SettingsYamlFile, path: SettingsPath): boolean {
  if (path.at(-1) !== 'config' || path.at(-3) !== 'plugins' || typeof path.at(-2) !== 'number') return false;
  return file === 'config.yaml'
    ? path.at(-4) === 'deepseek_harness' && isConfigProviderOptionsPath(path.slice(0, -4))
    : path.length === 7 && path[0] === 'provider' && path[1] === 'profiles' && path[3] === 'options';
}

function isConfigCredential(file: SettingsYamlFile, path: SettingsPath): boolean {
  return file === 'config.yaml' && path.length === 1 && typeof path[0] === 'string' && credentialKeys.has(path[0]);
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

export function isUnresolvedSettingsAlias(doc: SettingsDocument, error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  // YAML uses ReferenceError for expansion limits and the same merge message for invalid source types.
  const unresolvedAliasPrefix = 'Unresolved alias (the anchor must be set before the alias): ';
  return error instanceof ReferenceError && error.message.startsWith(unresolvedAliasPrefix)
    ? hasUnresolvedAlias(doc, error.message.slice(unresolvedAliasPrefix.length))
    : error.message === 'Merge sources must be maps or map aliases' && hasUnresolvedMergeSource(doc, hasMergeKeys(doc));
}

function readSettingsValue(doc: SettingsDocument): unknown {
  try {
    return doc.toJS();
  } catch (error) {
    if (!isUnresolvedSettingsAlias(doc, error)) throw error;
    throw new SettingsYamlInputError('YAML のエイリアスが参照するアンカーを確認してください。', { cause: error });
  }
}

type SettingsDocument = Document.Parsed;

function readCredentialNode(doc: SettingsDocument, node: Node): { value: unknown } | undefined {
  try {
    return { value: node.toJS(doc) };
  } catch (error) {
    if (!isUnresolvedSettingsAlias(doc, error)) throw error;
    return undefined;
  }
}

function settingsNodeResolver(doc: SettingsDocument) {
  const anchors = new Map<string, Node>();
  const aliases = new Map<Node, Node>();
  visit(doc, {
    Node(_key, node) {
      if (isAlias(node)) {
        const anchor = anchors.get(node.source);
        if (anchor !== undefined) aliases.set(node, anchor);
      } else if (node.anchor !== undefined) {
        anchors.set(node.anchor, node);
      }
    },
  });
  return (node: Node): Node | undefined => isAlias(node) ? aliases.get(node) : node;
}

type ResolveSettingsNode = ReturnType<typeof settingsNodeResolver>;

function keyName(resolve: ResolveSettingsNode, key: unknown) {
  const resolved = isNode(key) ? resolve(key) : key;
  if (isScalar(resolved) && typeof resolved.value !== 'object') return String(resolved.value);
  if (resolved === null || isScalar(resolved) && resolved.value === null) return '';
  return undefined;
}

function hasMergeKeys(doc: SettingsDocument) {
  return doc.schema.tags.some((tag) => tag.tag === 'tag:yaml.org,2002:merge' && tag.default);
}

function findCredentialNodes(doc: SettingsDocument, file: SettingsYamlFile, resolve: ResolveSettingsNode,
  credentials: CollectedSettingsCredentials, savedSlot?: (node: Node) => ProtectedSlot | undefined) {
  const mergeEnabled = hasMergeKeys(doc);
  const sensitive = new Map<Node, Set<string>>();
  const pluginConfigs = new Set<Node>();
  const argumentsByNode = new Map<Node, string>();

  function registerCredentialLiteral({ value, key, urlEncoded }: CredentialLiteral): void {
    // Each use of a shared scalar can reveal different parts of the same credential.
    addSensitiveValue(credentials.literals, value, key);
    if (urlEncoded && value.search(URL_PERCENT_ESCAPE) >= 0) {
      credentials.urlEscapes.add(normalizeUrlEscapes(value));
    }
  }

  function mark(node: Node, path: SettingsPath, plugin = false): void {
    if (!plugin) pluginConfigs.delete(node);
    else if (!sensitive.has(node)) pluginConfigs.add(node);
    const paths = sensitive.get(node) ?? new Set<string>();
    paths.add(JSON.stringify(path));
    sensitive.set(node, paths);
  }

  // Budget logical traversal by the existing file limit and cap repeat visits to any physical node.
  let visitsRemaining = MAX_SETTINGS_YAML_BYTES;
  const visitsByNode = new Map<Node, number>();
  function countVisit(node: Node): void {
    const visits = (visitsByNode.get(node) ?? 0) + 1;
    if (--visitsRemaining < 0 || visits > MAX_CREDENTIAL_NODE_VISITS) {
      throw new SettingsYamlInputError('YAML の設定項目またはエイリアス参照が多すぎます。');
    }
    visitsByNode.set(node, visits);
  }

  const ancestors = new Set<Node>();
  function visitLogical(node: Node, path: SettingsPath): void {
    const resolved = resolve(node);
    if (resolved === undefined) return;
    countVisit(resolved);
    const scalar = isScalar(resolved) ? resolved.value : undefined;
    if (isScalar(resolved) && (scalar == null || typeof scalar === 'string' && scalar.trim() === '')) return;
    const string = typeof scalar === 'string' ? scalar : undefined;
    const field = path.at(-1);
    const container = path.slice(0, -1);
    const header = container.at(-1) === 'headers';
    if (string !== undefined) {
      const dedicatedUrl = isSettingsCredentialUrl(file, path);
      // A placeholder in args or env represents a URL only when its saved slot held that URL.
      const previous = string === REDACTED_VALUE ? savedSlot?.(resolved) : undefined;
      const original = previous?.copy === false && typeof previous.value === 'string' ? previous.value : string;
      const url = dedicatedUrl ? string : mcpConnectionUrl(file, path, original);
      const literals = url === undefined ? [] : settingsUrlCredentialLiterals(url);
      if (url === REDACTED_VALUE || literals.length > 0) {
        literals.forEach(registerCredentialLiteral);
        mark(resolved, path);
        if (dedicatedUrl) return;
      }
    }
    if (isPluginConfig(file, path)) {
      mark(resolved, path, true);
      return;
    }
    if (isConfigCredential(file, path)
      || file === 'config.yaml' && matchesPath(path, remoteCredentialPath)
        && !RemoteCredentialsConfigSchema.safeParse(readCredentialNode(doc, resolved)?.value).success
      || typeof field === 'string' && (header || container.at(-1) === 'env') && isMcpField(file, container)
        && isMcpCredentialKey(field) && (string === undefined || hasMcpCredentialLiteral(string, header ? field : undefined))) {
      if (string !== undefined && typeof field === 'string') registerCredentialLiteral({ value: string, key: field });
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
          visitLogical(child, [...path, keyName(resolve, key) ?? -index - 1]);
        }
      }
    } else if (isSeq(resolved)) {
      if (field === 'args' && isMcpField(file, path)) {
        const items = resolved.items.map((item) => isNode(item) ? resolve(item) : undefined);
        const args = items.map((item) => {
          if (!isScalar(item) || typeof item.value !== 'string') return '';
          if (item.value !== REDACTED_VALUE) return item.value;
          return savedSlot?.(item)?.argument ?? item.value;
        });
        for (const [index, argument] of mcpCredentialArguments(args)) {
          const literals = mcpCredentialArgumentLiterals(argument);
          const item = items[index];
          if (literals.length === 0 || item === undefined) continue;
          mark(item, [...path, index]);
          argumentsByNode.set(item, args[index]!);
          literals.forEach(registerCredentialLiteral);
        }
      }
      resolved.items.forEach((item, index) => {
        if (isNode(item)) visitLogical(item, [...path, index]);
      });
    }
    ancestors.delete(resolved);
  }

  if (isNode(doc.contents)) visitLogical(doc.contents, []);
  return { sensitive, pluginConfigs, argumentsByNode, countVisit, resolve };
}

function collectSettingsCredentialNodes(doc: SettingsDocument, nodes: ReturnType<typeof findCredentialNodes>, credentials: CollectedSettingsCredentials) {
  const scanned = new Set<Node>();
  const scannedPlugin = new Set<Node>();
  for (const node of nodes.sensitive.keys()) {
    const plugin = nodes.pluginConfigs.has(node);
    const parsed = doc.errors.length === 0 ? readCredentialNode(doc, node) : undefined;
    if (parsed !== undefined) {
      collectCredentialValue(parsed.value, credentials, new WeakSet<object>(), plugin);
    } else {
      // A partial document can retain useful scalars even when an alias cannot be resolved.
      const seen = plugin ? scannedPlugin : scanned;
      const collect = (position: unknown, child: unknown) => {
        if (!isNode(child)) return;
        if (!plugin && position === 'key') return visit.SKIP;
        if (seen.has(child)) return visit.SKIP;
        seen.add(child);
        nodes.countVisit(child);
        const resolved = isAlias(child) ? nodes.resolve(child) : child;
        if (isScalar(resolved)) {
          if (plugin && position === 'key' && typeof resolved.value === 'string') credentials.pluginKeys.add(resolved.value);
          else collectCredentialValue(resolved.value, credentials, new WeakSet<object>(), plugin);
        } else if (isAlias(child) && resolved !== undefined) visit(resolved, collect);
        return undefined;
      };
      visit(node, collect);
    }
  }
}

function inspectSettings(source: string, file: SettingsYamlFile, doc: SettingsDocument,
  related: SettingsCredentials, saved?: { slots: ReadonlyMap<string, ProtectedSlot>; copies: ReadonlyMap<string, ProtectedSlot> }) {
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
  readSettingsValue(doc);
  const resolve = settingsNodeResolver(doc);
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
        const part = isMergeKey(key, mergeEnabled) ? mergeIndex++ : keyName(resolve, key) ?? -index - 1;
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
  const credentials = copySettingsCredentials(related);
  const nodes = findCredentialNodes(doc, file, resolve, credentials, saved === undefined ? undefined : (node) => {
    const path = physical.get(node);
    return path === undefined ? undefined : saved.slots.get(path);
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
  collectSettingsCredentialNodes(doc, nodes, credentials);
  const maskCredential = settingsCredentialMask(credentials);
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
    const copy = paths === undefined && (isCopyMarker || isSettingsScalar(scalar) && maskCredential(scalar) !== scalar);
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

function privateYamlComments(comments: readonly SourceRange[], slots: ReadonlyMap<string, ProtectedSlot>, credentials: SettingsCredentials) {
  const textValues = settingsTextCredentialValues(credentials);
  const occupied = [...slots.values()];
  // A block scalar's header and comments inside a protected collection travel with the value.
  return comments.filter((comment) => maskKnownSettingsCredentials(comment.original, credentials, textValues) !== comment.original
    && !occupied.some((slot) => slot.start <= comment.start && comment.end <= slot.end));
}

export function protectSettingsYaml(source: string, file: SettingsYamlFile, related = noCredentials) {
  const { slots, credentials } = inspectSettings(source, file, parseSettingsYaml(source, { file }), related);
  if (credentials.literals.size === 0 && credentials.pluginValues.size === 0 && slots.size === 0) return { content: source };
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
    if (containsSettingsYamlCredential(content, file, credentials)) {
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
  { ok: true; content: string; credentials: SettingsCredentials } | { ok: false; error: SettingsYamlInputError } {
  const saved = inspectSettings(original, file, parseSettingsYaml(original, { file }), related);
  const copies = new Map(saved.copies);
  const credentials = copySettingsCredentials(saved.credentials);
  let edited: ReturnType<typeof inspectSettings>;
  try {
    const document = parseSettingsYaml(candidate, { file });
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
      const verified = inspectSettings(content, file, parseSettingsYaml(content, { file }), credentials);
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

function collectCredentialValue(value: unknown, credentials: CollectedSettingsCredentials, seen: WeakSet<object>, plugin = false): void {
  if (typeof value === 'string' && value !== REDACTED_VALUE) {
    addSensitiveValue(plugin ? credentials.pluginValues : credentials.literals, value);
  } else if (!plugin && (typeof value === 'number' || typeof value === 'boolean')) {
    credentials.literals.add(String(value));
  } else if (value !== null && typeof value === 'object' && !seen.has(value)) {
    seen.add(value);
    if (plugin && !Array.isArray(value)) for (const key of Object.keys(value)) credentials.pluginKeys.add(key);
    for (const child of Object.values(value)) collectCredentialValue(child, credentials, seen, plugin);
  }
}

export function settingsTextCredentialValues(credentials: SettingsCredentials): ReadonlySet<string> {
  return credentials.pluginValues.size === 0 ? credentials.literals : new Set([...credentials.literals, ...credentials.pluginValues]);
}

function normalizeUrlEscapes(text: string): string {
  return text.replace(URL_PERCENT_ESCAPE, (escape) => escape.toUpperCase());
}

export function settingsUrlCredentialRanges(text: string, credentials: SettingsCredentials) {
  if (credentials.urlEscapes.size === 0 || !text.includes('%')) return [];
  // Normalizing escapes preserves offsets for redaction in the original text.
  return knownValueRanges(normalizeUrlEscapes(text), credentials.urlEscapes);
}

function maskKnownSettingsCredentials(text: string, credentials: SettingsCredentials, values = credentials.literals): string {
  return maskSensitiveRanges(text, [...knownValueRanges(text, values), ...settingsUrlCredentialRanges(text, credentials)]);
}

function isSettingsScalar(value: unknown): value is string | number | boolean {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

export function settingsCredentialMask(credentials: SettingsCredentials) {
  const textValues = settingsTextCredentialValues(credentials);
  return <T extends string | number | boolean>(value: T, key?: 'declared' | 'arbitrary'): T | string => {
    if (typeof value !== 'string') {
      const text = String(value);
      return maskKnownSensitiveValues(text, credentials.literals) === text ? value : REDACTED_VALUE;
    }
    const opaqueCopy = key !== 'declared' && value !== '' && value !== REDACTED_VALUE && !COPY_MARKER_PATTERN.test(value);
    if (key === undefined && opaqueCopy && credentials.pluginKeys.has(value)) return REDACTED_VALUE;
    return maskKnownSettingsCredentials(value, credentials, opaqueCopy ? textValues : credentials.literals);
  };
}

export function containsSettingsCredential(value: unknown, credentials: SettingsCredentials,
  settings?: { file: SettingsYamlFile; path?: SettingsPath }): boolean {
  if (credentials.literals.size === 0 && credentials.pluginValues.size === 0 && credentials.pluginKeys.size === 0) return false;
  const mask = settingsCredentialMask(credentials);
  const ancestors = new WeakSet<object>();
  function contains(input: unknown, path: SettingsPath): boolean {
    if (input === null || typeof input !== 'object') return isSettingsScalar(input) && mask(input) !== input;
    if (ancestors.has(input)) return false;
    ancestors.add(input);
    const found = Array.isArray(input) ? input.some((child, index) => contains(child, [...path, index]))
      : Object.entries(input).some(([key, child]) => {
        const location = [...path, key];
        const keyKind = settings === undefined || isDeclaredSettingsKey(settings.file, location) ? 'declared' : 'arbitrary';
        return mask(key, keyKind) !== key || contains(child, location);
      });
    ancestors.delete(input);
    return found;
  }
  return contains(value, settings?.path ?? []);
}

export function containsSettingsYamlCredential(content: string, file: SettingsYamlFile, credentials: SettingsCredentials): boolean {
  const value: unknown = parseSettingsYaml(content, { file }).toJS();
  return maskKnownSettingsCredentials(content, credentials) !== content || containsSettingsCredential(value, credentials, { file })
    || (credentials.pluginValues.size > 0 && content.includes('#') && yamlComments(content).some(({ original }) =>
      original !== MASKED_COMMENT && maskKnownSensitiveValues(original, credentials.pluginValues) !== original));
}

export function settingsCredentialValues(sources: readonly (readonly [SettingsYamlFile, string])[], related = noCredentials): SettingsCredentials {
  const values = copySettingsCredentials(related);
  for (const [file, source] of sources) {
    let documents: readonly SettingsDocument[];
    try { documents = [parseSettingsYaml(source, { file })]; }
    catch (error) {
      if (!(error instanceof SettingsYamlSyntaxError)) throw error;
      documents = parseAllDocuments(source, { logLevel: 'error' });
    }
    for (const doc of documents) {
      const nodes = findCredentialNodes(doc, file, settingsNodeResolver(doc), values);
      collectSettingsCredentialNodes(doc, nodes, values);
    }
  }
  return values;
}

export function redactSettingsDiagnostic(text: string, sources: readonly (readonly [SettingsYamlFile, string])[],
  restored: SettingsCredentials = noCredentials): string {
  try { return settingsCredentialMask(settingsCredentialValues(sources, restored))(text); }
  catch { return REDACTED_VALUE; }
}

export function settingsLocalPathMask(privatePaths: ReadonlySet<string>, sharedPaths: ReadonlySet<string>) {
  const pathsWithSeparators = [...privatePaths].filter((path) => /[/\\]/u.test(path));
  return (text: string, key: boolean): string => {
    if (sharedPaths.has(text)) return text;
    // Bare filenames can coincide with option names and schema keys. Mask whole values and path-shaped keys.
    if (privatePaths.has(text) && (!key || /[./\\]/u.test(text))) return LOCAL_PATH_MASK;
    const ranges = substringSensitiveRanges(text, pathsWithSeparators);
    if (ranges.length === 0) return text;
    const shared = substringSensitiveRanges(text, sharedPaths);
    return maskSensitiveRanges(text, ranges.filter((range) =>
      !shared.some(({ start, end }) => start <= range.start && end >= range.end)), LOCAL_PATH_MASK);
  };
}

export function settingsModelValues(source: string, file: SettingsYamlFile, sharedPaths: ReadonlySet<string>) {
  const value: unknown = parseSettingsYaml(source, { file }).toJS();
  const privatePaths = new Set(listSettingsLocalPaths(value, file).filter((path) => !sharedPaths.has(path)));
  const mask = settingsLocalPathMask(privatePaths, sharedPaths);
  const ancestors = new Set<object>();

  function project(input: unknown, path: SettingsPath, local: boolean): unknown {
    if (typeof input === 'string') {
      const part = local ? { value: input, start: 0 } : settingsLocalPathPart(path, input, file, value);
      if (!part?.value) return mask(input, false);
      if (sharedPaths.has(part.value)) return input;
      return input.slice(0, part.start) + LOCAL_PATH_MASK + input.slice(part.start + part.value.length);
    }
    if (input === null || typeof input !== 'object') return input;
    if (ancestors.has(input)) throw new Error('Cyclic settings cannot be shared');
    ancestors.add(input);
    const directories = file === 'runtime.yaml' && matchesPath(path, directoriesPath);
    const projected = Array.isArray(input) ? input.map((item, index) => project(item, [...path, index], local))
      : Object.fromEntries(Object.entries(input)
      .filter(([key]) => !directories || sharedPaths.has(key))
      .map(([key, item]) => [mask(key, true), project(item, [...path, key], !directories && (local || isSettingsLocalPathValue(key, item)))]));
    ancestors.delete(input);
    return projected;
  }
  return project(value, [], false);
}
