import { CST, isAlias, isMap, isNode, isScalar, isSeq, Parser, visit, type Node } from 'yaml';
import { isSettingsLocalPathValue, listSettingsLocalPaths, settingsLocalPathPart, type SettingsPath, type SettingsYamlFile } from '../../core/models/settings-yaml.js';
import { isMcpCredentialFlag, isMcpCredentialKey, parseMcpFlag } from '../../infra/config/runtime-provider/mcp-credential-fields.js';
import { parseSettingsYaml } from '../../infra/config/settingsYaml.js';
import { addSensitiveValue, collectEmbeddedSensitiveValues, maskKnownSensitiveValues, REDACTED_VALUE, sanitizeSensitiveText } from '../../shared/utils/sensitive-text.js';

const REDACTED = REDACTED_VALUE;
const draftAliasPattern = /^\[REDACTED\]:[a-f0-9]{32}$/u;
const draftValuePattern = /^\[REDACTED\]:value:[a-f0-9]{32}$/u;

// Settings keys that contain credentials in existing config files.
const credentialKeys = new Set([
  'anthropic_api_key', 'openai_api_key', 'gemini_api_key', 'google_api_key',
  'groq_api_key', 'openrouter_api_key', 'copilot_github_token', 'kiro_api_key',
  'opencode_api_key', 'cursor_api_key',
]);

const remoteCredentialPath = ['daemon', 'remote_worker', 'credentials'];
const directoriesPath = ['provider', 'directories'];

function matchesPath(path: SettingsPath, expected: readonly string[]): boolean {
  return path.length === expected.length && expected.every((key, index) => path[index] === key);
}

function isMcpServerPath(file: SettingsYamlFile, path: SettingsPath): boolean {
  return file === 'runtime.yaml' ? path[0] === 'mcp' && path[1] === 'servers' : path[0] === 'mcp_servers';
}

function isMcpReference(path: SettingsPath): boolean {
  if (path[0] !== 'mcp' || typeof path.at(-1) !== 'number') return false;
  if (path[1] === 'defaults') return path.length === 4 && path[2] === 'servers';
  if (path[1] !== 'targets' || path.length !== 6) return false;
  if (path[2] === 'internal_agents') return path[3] === 'selector' && path[4] === 'exclude';
  return (path[2] === 'personas' || path[2] === 'tags' || path[2] === 'steps')
    && (path[4] === 'servers' || path[4] === 'exclude');
}

type ReferenceKind = 'server' | 'profile' | 'pool' | 'assignment';

function settingsReferenceKind(path: SettingsPath): ReferenceKind | undefined {
  if (isMcpReference(path)) return 'server';
  if (path[0] !== 'provider') return undefined;
  const group = path[1];
  if (group === 'profiles' && path.length === 4 && path[3] === 'extends') return 'profile';
  if (group === 'auto_routing') {
    if (path.length === 3 && path[2] === 'router_profile') return 'profile';
    if (path[2] === 'pools' && (path.length === 5 && path[4] === 'fallback_profile'
      || path.length === 7 && path[4] === 'candidates' && typeof path[5] === 'number' && path[6] === 'profile')) return 'profile';
    return undefined;
  }
  const assignment = group === 'assignments' ? path.slice(3) : path.slice(1);
  const [section, target] = assignment;
  if (section === 'defaults' && assignment.length === 2 && target === 'assignment' && group === 'defaults') return 'assignment';
  const field = section === 'defaults' ? assignment.slice(1) : section === 'targets'
    && (target === 'personas' || target === 'tags' || target === 'steps' || target === 'internal_agents' || target === 'companions')
    ? assignment.slice(3) : [];
  if (field.length === 1 && field[0] === 'profile'
    || field.length === 2 && field[0] === 'ladder' && typeof field[1] === 'number') return 'profile';
  if (section === 'targets' && field.length === 1 && field[0] === 'pool') return 'pool';
  return undefined;
}

function isCredentialPath(file: SettingsYamlFile, path: SettingsPath): boolean {
  const key = path.at(-1);
  if (key === 'config' && path.at(-3) === 'plugins' && typeof path.at(-2) === 'number') {
    if (file === 'config.yaml' && path.length === 5 && path[0] === 'provider_options' && path[1] === 'deepseek_harness') return true;
    if (file === 'runtime.yaml' && path.length === 7 && path[0] === 'provider' && path[1] === 'profiles' && path[3] === 'options') return true;
  }
  return file === 'config.yaml' && (path.length === 1 && typeof key === 'string' && credentialKeys.has(key)
    || matchesPath(path, remoteCredentialPath))
    || isMcpServerPath(file, path) && typeof key === 'string'
      && (path.at(-2) === 'env' || path.at(-2) === 'headers') && isMcpCredentialKey(key);
}

interface ProtectedSlot {
  readonly start: number;
  readonly end: number;
  readonly original: string;
  readonly masked: boolean;
  readonly logicalPaths: string;
  readonly scalarValue?: string;
  readonly inlineMcpArgument?: string;
  readonly credentialAlias?: { readonly anchor: string; readonly value: string };
}

export class ProtectedSettingsError extends Error {
  constructor() {
    super('A protected setting cannot be changed here');
  }
}

function mergeRanges(source: string, edits: readonly { start: number; end: number; text: string }[]): string {
  let cursor = 0;
  const parts: string[] = [];
  for (const { start, end, text } of [...edits].sort((a, b) => a.start - b.start)) {
    if (start < cursor) continue;
    parts.push(source.slice(cursor, start), text);
    cursor = end;
  }
  parts.push(source.slice(cursor));
  return parts.join('');
}

function collectValues(value: unknown, values: Set<string>, seen = new WeakSet<object>()): void {
  if (typeof value === 'string' && value !== REDACTED) {
    addSensitiveValue(values, value);
    collectEmbeddedSensitiveValues(value, values);
  }
  else if (value !== null && typeof value === 'object' && !seen.has(value)) {
    seen.add(value);
    Object.values(value).forEach((item) => collectValues(item, values, seen));
  }
}

function isMergeKey(key: unknown, mergeEnabled: boolean): boolean {
  return isScalar(key) && ((typeof key.value === 'symbol' && key.value.description === '<<')
    || (mergeEnabled && key.value === '<<' && (key.type === undefined || key.type === 'PLAIN')));
}

function inspectSettings(source: string, file: SettingsYamlFile, savedSlots?: ReadonlyMap<string, ProtectedSlot>, known?: ReadonlySet<string>) {
  const doc = parseSettingsYaml(source);
  const value: unknown = doc.toJS();
  const mergeEnabled = doc.schema.tags.some((tag) => tag.tag === 'tag:yaml.org,2002:merge' && tag.default);
  const sensitive = new Map<Node, Map<Node, Set<string>>>();
  const references = new Map<Node, { name: string; kind: ReferenceKind; path: SettingsPath; start: number; end: number }>();
  const inlineMcpArguments = new Map<Node, string>();
  const values = new Set(known);
  const entries: { node: Node; path: SettingsPath }[] = [];
  const draftValuePaths: { marker: string; path: string }[] = [];

  function locate(node: Node, path: SettingsPath): void {
    entries.push({ node, path });
    // A masked inline argument hides its flag as well as its value.
    if (savedSlots !== undefined && isScalar(node) && node.value === REDACTED) {
      const argument = savedSlots.get(JSON.stringify(path))?.inlineMcpArgument;
      if (argument !== undefined) inlineMcpArguments.set(node, argument);
    }
    if (isMap(node)) {
      let mergeIndex = 0;
      for (const { key, value: child } of node.items) {
        if (!isNode(child)) continue;
        // Use a numeric segment for merge nodes and strings for ordinary map keys.
        if (isMergeKey(key, mergeEnabled)) locate(child, [...path, mergeIndex++]);
        else if (isScalar(key) && typeof key.value === 'string') locate(child, [...path, key.value]);
      }
    } else if (isSeq(node)) node.items.forEach((item, index) => { if (isNode(item)) locate(item, [...path, index]); });
  }

  function mark(node: Node, path: SettingsPath): void {
    const target = isAlias(node) ? node.resolve(doc) : node;
    if (target === undefined) return;
    const occurrences = sensitive.get(target) ?? new Map<Node, Set<string>>();
    const logicalPaths = occurrences.get(node) ?? new Set<string>();
    logicalPaths.add(JSON.stringify(path));
    occurrences.set(node, logicalPaths);
    sensitive.set(target, occurrences);
  }

  const ancestors = new Set<Node>();
  function visitLogical(node: Node, path: SettingsPath): void {
    const resolved = isAlias(node) ? node.resolve(doc) : node;
    if (isScalar(resolved) && typeof resolved.value === 'string' && draftValuePattern.test(resolved.value)) {
      draftValuePaths.push({ marker: resolved.value, path: JSON.stringify(path) });
    }
    if (isCredentialPath(file, path)) {
      mark(node, path);
      return;
    }
    if (!resolved || ancestors.has(resolved)) return;
    const kind = file === 'runtime.yaml' ? settingsReferenceKind(path) : undefined;
    if (kind !== undefined && isScalar(resolved) && typeof resolved.value === 'string' && node.range != null) {
      const [start, end] = node.range;
      references.set(node, { name: resolved.value, kind, path, start, end });
    }
    ancestors.add(resolved);
    if (isMap(resolved)) {
      for (const { key, value: child } of resolved.items) {
        if (!isNode(child)) continue;
        if (isMergeKey(key, mergeEnabled)) {
          const source = isAlias(child) ? child.resolve(doc) : child;
          // Shadowed merge values are still present in the editor's source.
          for (const entry of isSeq(source) ? source.items : [source]) {
            if (isNode(entry)) visitLogical(entry, path);
          }
        } else if (isScalar(key) && typeof key.value === 'string') {
          visitLogical(child, [...path, key.value]);
        }
      }
    } else if (isSeq(resolved)) {
      const mcpArgs = path.at(-1) === 'args' && isMcpServerPath(file, path);
      let nextCredential = false;
      for (const [index, item] of resolved.items.entries()) {
        if (!isNode(item)) continue;
        const itemPath = [...path, index];
        if (mcpArgs) {
          const target = isAlias(item) ? item.resolve(doc) : item;
          if (isScalar(target) && typeof target.value === 'string') {
            const argument = inlineMcpArguments.get(target) ?? target.value;
            const flag = parseMcpFlag(argument);
            const credential = flag !== undefined && isMcpCredentialFlag(flag.name) ? flag : undefined;
            if (nextCredential || credential?.inlineValue !== undefined) mark(item, itemPath);
            if (credential?.inlineValue !== undefined) {
              inlineMcpArguments.set(target, argument);
              addSensitiveValue(values, credential.inlineValue);
            }
            nextCredential = credential !== undefined && credential.inlineValue === undefined;
          }
        }
        visitLogical(item, itemPath);
      }
    }
    ancestors.delete(resolved);
  }

  if (isNode(doc.contents)) {
    locate(doc.contents, []);
    visitLogical(doc.contents, []);
  }
  visit(doc, (_key, node) => {
    if (isScalar(node) && typeof node.value === 'string' && node.value !== REDACTED) {
      collectEmbeddedSensitiveValues(node.value, values);
    }
  });
  const credentialSlots = new Map<Node, { paths: Set<string>; credentialAlias?: ProtectedSlot['credentialAlias'] }>();
  for (const [node, occurrences] of sensitive) {
    collectValues(node.toJS(doc), values);
    const reference = references.get(node);
    const aliases = [...occurrences].flatMap(([use, paths]) =>
      isAlias(use) && use.range != null && !references.has(use) ? [{ use, paths }] : []);
    // A server reference can keep its own alias when every credential use has a separate source token.
    if (reference?.kind === 'server' && aliases.length === occurrences.size) {
      const inlineArgument = inlineMcpArguments.get(node);
      for (const { use, paths } of aliases) {
        credentialSlots.set(use, { paths, credentialAlias: { anchor: use.source, value: reference.name } });
        if (inlineArgument !== undefined) inlineMcpArguments.set(use, inlineArgument);
      }
    } else {
      credentialSlots.set(node, { paths: new Set([...occurrences.values()].flatMap((paths) => [...paths])) });
    }
  }

  const slots = new Map<string, ProtectedSlot>();
  let coveredThrough = 0;
  for (const { node, path } of entries) {
    const range = node.range;
    if (!range || range[0] < coveredThrough) continue;
    const secret = isScalar(node) && typeof node.value === 'string' && node.value !== REDACTED
      && !references.has(node) && redactSettingsText(node.value, values) !== node.value;
    const key = JSON.stringify(path);
    const masked = isScalar(node) && node.value === REDACTED;
    const credential = credentialSlots.get(node);
    if (credential !== undefined || secret || (masked && savedSlots?.has(key))) {
      const logicalPaths = [...(credential?.paths ?? [])].sort();
      slots.set(key, {
        start: range[0], end: range[1], original: source.slice(range[0], range[1]),
        masked, logicalPaths: JSON.stringify(logicalPaths),
        scalarValue: logicalPaths.length === 0 && isScalar(node) && typeof node.value === 'string' ? node.value : undefined,
        inlineMcpArgument: inlineMcpArguments.get(node),
        credentialAlias: credential?.credentialAlias,
      });
      coveredThrough = range[1];
    }
  }
  return { doc, value, slots, values, entries, draftValuePaths,
    references: [...references].filter(([node]) => !credentialSlots.has(node)).map(([, reference]) => reference) };
}

function settingsComments(source: string): { start: number; end: number; text: string }[] {
  const comments = new Map<number, { start: number; end: number; text: string }>();
  function redact(tokens: readonly CST.Token[] | undefined): void {
    for (const token of tokens ?? []) {
      if (token.type !== 'comment') continue;
      comments.set(token.offset, { start: token.offset, end: token.offset + token.source.length, text: token.source });
    }
  }
  for (const token of new Parser().parse(source)) {
    if (token.type === 'document') {
      CST.visit(token, ({ start, sep, key, value }) => {
        redact(start);
        redact(sep);
        for (const child of [key, value]) {
          if (child && 'end' in child) redact(child.end);
          if (child?.type === 'block-scalar') redact(child.props);
        }
      });
      redact(token.end);
    } else {
      redact([token]);
      if (token.type === 'doc-end') redact(token.end);
    }
  }
  return [...comments.values()].sort((a, b) => a.start - b.start);
}

function protectedComments(source: string, values: ReadonlySet<string>) {
  const edits: { start: number; end: number; text: string }[] = [];
  for (const comment of settingsComments(source)) {
    const text = redactSettingsText(comment.text, values);
    if (text !== comment.text) edits.push({ ...comment, text });
  }
  return edits;
}

interface DraftMask {
  readonly existing: ReadonlyMap<string, string>;
  readonly allocate: (values: ReadonlySet<string>, occupied: ReadonlySet<string>) => string;
  readonly savedPaths: ReadonlySet<string>;
  readonly previousValues: ReadonlyMap<string, DraftScalar>;
  readonly allocateValue: (values: ReadonlySet<string>, occupied: ReadonlySet<string>) => string;
}

interface DraftScalar {
  readonly path: string;
  readonly value: string;
}

export interface SettingsDraftBindings {
  readonly names: ReadonlyMap<string, string>;
  readonly values: ReadonlyMap<string, DraftScalar>;
}

function maskedKeyNames(keys: readonly string[], values: ReadonlySet<string>, draft?: DraftMask): ReadonlyMap<string, string> {
  const occupied = new Set(keys);
  const names = new Map<string, string>();
  const nextSuffix = new Map<string, number>();
  if (draft !== undefined) {
    for (const [key, alias] of draft.existing) {
      if (!occupied.has(key) || occupied.has(alias) || redactSettingsText(alias, values, false) !== alias) continue;
      names.set(key, alias);
      occupied.add(alias);
    }
  }
  for (const key of new Set(keys)) {
    if (names.has(key)) continue;
    const masked = redactSettingsText(key, values, false);
    if (masked === key) continue;
    if (draft !== undefined) {
      const alias = draft.allocate(values, occupied);
      names.set(key, alias);
      occupied.add(alias);
      continue;
    }
    let name = masked;
    let suffix = nextSuffix.get(masked) ?? 1;
    while (occupied.has(name)) {
      const numbered = `${masked}-${suffix}`;
      name = redactSettingsText(numbered, values, false) === numbered
        ? numbered : masked + REDACTED.repeat(suffix);
      suffix++;
    }
    nextSuffix.set(masked, suffix);
    occupied.add(name);
    names.set(key, name);
  }
  return names;
}

function yamlKeyRanges(doc: ReturnType<typeof parseSettingsYaml>) {
  const keys: { name: string; path: SettingsPath; start: number; end: number }[] = [];
  const mergeEnabled = doc.schema.tags.some((tag) => tag.tag === 'tag:yaml.org,2002:merge' && tag.default);
  function locate(node: unknown, path: SettingsPath): void {
    if (isMap(node)) {
      let mergeIndex = 0;
      for (const { key, value } of node.items) {
        if (isMergeKey(key, mergeEnabled)) {
          locate(value, [...path, mergeIndex++]);
          continue;
        }
        const resolved = isAlias(key) ? key.resolve(doc) : key;
        if (!isScalar(resolved) || !isNode(key) || key.range == null) continue;
        const name = String(resolved.value);
        const keyPath = [...path, name];
        const [start, end] = key.range;
        keys.push({ name, path: keyPath, start, end });
        locate(value, keyPath);
      }
    } else if (isSeq(node)) {
      node.items.forEach((item, index) => locate(item, [...path, index]));
    }
  }
  locate(doc.contents, []);
  return keys;
}

function settingsNamesAt(value: unknown, path: readonly string[]): string[] {
  for (const key of path) {
    if (value === null || typeof value !== 'object' || !Object.hasOwn(value, key)) return [];
    value = (value as Record<string, unknown>)[key];
  }
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value) : [];
}

export function settingsRuntimeNames(global: string, project: string | undefined) {
  const documents = [parseSettingsYaml(global), ...(project === undefined ? [] : [parseSettingsYaml(project)])];
  const layers = documents.map((document) => document.toJS() as unknown);
  return {
    keys: documents.flatMap((document) => yamlKeyRanges(document).map(({ name }) => name)),
    profile: layers.flatMap((value) => settingsNamesAt(value, ['provider', 'profiles'])),
    pool: layers.flatMap((value) => settingsNamesAt(value, ['provider', 'auto_routing', 'pools'])),
    assignment: layers.flatMap((value) => settingsNamesAt(value, ['provider', 'assignments'])),
  };
}

type RuntimeNames = ReturnType<typeof settingsRuntimeNames>;

function settingsReferenceNames(value: unknown, runtime: RuntimeNames | undefined): Record<ReferenceKind, ReadonlySet<string>> {
  return {
    server: new Set(settingsNamesAt(value, ['mcp', 'servers'])),
    profile: new Set([...(runtime?.profile ?? []), ...settingsNamesAt(value, ['provider', 'profiles'])]),
    pool: new Set([...(runtime?.pool ?? []), ...settingsNamesAt(value, ['provider', 'auto_routing', 'pools'])]),
    assignment: new Set([...(runtime?.assignment ?? []), ...settingsNamesAt(value, ['provider', 'assignments'])]),
  };
}

function replaceYamlScalar(source: string, replacement: string): string {
  return replacement.replace(/\r?\n$/u, '') + (source.match(/\r?\n$/u)?.[0] ?? '');
}

function protectedYamlKeys(source: string, keys: ReturnType<typeof yamlKeyRanges>, names: ReadonlyMap<string, string>,
  slots: ReadonlyMap<string, ProtectedSlot>) {
  const valueSlots = [...slots.values()];
  let slotIndex = 0;
  return keys.flatMap(({ name, path, start, end }) => {
    while (slotIndex < valueSlots.length && valueSlots[slotIndex]!.end <= start) slotIndex++;
    const slot = valueSlots[slotIndex];
    if (slot !== undefined && slot.start <= start && end <= slot.end) return [];
    const masked = names.get(name);
    if (masked === undefined) return [];
    const original = source.slice(start, end);
    return [{ start, end, original, text: JSON.stringify(masked) + (original.match(/\r?\n$/u)?.[0] ?? ''),
      path: JSON.stringify(path.map((part) => typeof part === 'string' ? names.get(part) ?? part : part)) }];
  });
}

export function settingsSecretValues(source: string, file: SettingsYamlFile): ReadonlySet<string> {
  return inspectSettings(source, file).values;
}

export function protectSettingsYaml(source: string, file: SettingsYamlFile, known?: ReadonlySet<string>,
  draft?: DraftMask, runtime?: RuntimeNames) {
  const { doc, slots, values, value, references, entries } = inspectSettings(source, file, undefined, known);
  const keys = yamlKeyRanges(doc);
  const keyNames = maskedKeyNames([...(runtime?.keys ?? []), ...keys.map(({ name }) => name)], values, draft);
  const valueAliases = new Map<string, DraftScalar>();
  const occupied = new Set([...keyNames.values(), ...draft?.previousValues.keys() ?? []]);
  for (const { node } of entries) {
    if (draft !== undefined && isScalar(node) && typeof node.value === 'string') occupied.add(node.value);
  }
  const previousValues = new Map(Array.from(draft?.previousValues ?? [], ([alias, entry]) => [entry.path, { alias, value: entry.value }]));
  const edits = Array.from(slots, ([path, slot]) => {
    let masked = REDACTED;
    if (draft !== undefined && slot.scalarValue !== undefined && !slot.masked && !draft.savedPaths.has(path)) {
      const previous = previousValues.get(path);
      masked = previous?.value === slot.scalarValue ? previous.alias : draft.allocateValue(values, occupied);
      valueAliases.set(masked, { path, value: slot.scalarValue });
      occupied.add(masked);
    }
    return { ...slot, text: replaceYamlScalar(slot.original, JSON.stringify(masked)) };
  });
  const definitionNames = settingsReferenceNames(value, runtime);
  const referenceEdits = references.flatMap(({ kind, name, start, end }) => {
    const alias = definitionNames[kind].has(name) ? keyNames.get(name) : undefined;
    const mapped = alias ?? redactSettingsText(name, values);
    return mapped === name ? [] : [{ start, end, text: replaceYamlScalar(source.slice(start, end), JSON.stringify(mapped)) }];
  });
  const valueEdits = [...edits, ...referenceEdits, ...protectedComments(source, values)];
  return {
    content: mergeRanges(source, [...valueEdits, ...protectedYamlKeys(source, keys, keyNames, slots)]),
    valuesOnlyContent: mergeRanges(source, valueEdits),
    keyNames, valueAliases, protectedPaths: new Set(slots.keys()), values, localPaths: listSettingsLocalPaths(value, file),
  };
}

function restoreSettingsNames(candidate: string, file: SettingsYamlFile, keyNames: ReadonlyMap<string, string>,
  draft?: SettingsDraftBindings, saved?: ReturnType<typeof inspectSettings>, original?: string): string {
  const originals = new Map(draft?.names);
  for (const [name, alias] of keyNames) originals.set(alias, name);
  const document = inspectSettings(candidate, file);
  const originalKeys = new Map(saved === undefined || original === undefined ? [] :
    protectedYamlKeys(original, yamlKeyRanges(saved.doc), keyNames, saved.slots).map((entry) => [entry.path, entry.original]));
  const originalReferences = new Map(saved?.references.map((entry) => [JSON.stringify(entry.path), entry]));

  function realName(name: string): string | undefined {
    const restored = originals.get(name);
    if (restored === undefined && draftAliasPattern.test(name)) throw new ProtectedSettingsError();
    return restored;
  }

  const keyEdits = yamlKeyRanges(document.doc).flatMap(({ name, path, start, end }) => {
    if (draftValuePattern.test(name)) throw new ProtectedSettingsError();
    const restored = realName(name);
    if (restored === undefined) return [];
    const originalText = originalKeys.get(JSON.stringify(path));
    return [{ start, end, text: replaceYamlScalar(candidate.slice(start, end), originalText ?? JSON.stringify(restored)) }];
  });
  const referenceEdits = document.references.flatMap(({ name, path, start, end }) => {
    const restored = realName(name);
    if (restored === undefined) return [];
    const originalPath = path.map((part) => typeof part === 'string' ? originals.get(part) ?? part : part);
    const previous = originalReferences.get(JSON.stringify(originalPath));
    const text = original !== undefined && previous?.name === restored
      ? original.slice(previous.start, previous.end) : JSON.stringify(restored);
    return [{ start, end, text: replaceYamlScalar(candidate.slice(start, end), text) }];
  });
  return mergeRanges(candidate, [...keyEdits, ...referenceEdits]);
}

function draftValueEdits(candidate: string, inspected: ReturnType<typeof inspectSettings>, draft: SettingsDraftBindings | undefined) {
  for (const { marker, path } of inspected.draftValuePaths) {
    if (draft?.values.get(marker)?.path !== path) throw new ProtectedSettingsError();
  }
  return inspected.entries.flatMap(({ node, path }) => {
    if (!isScalar(node) || typeof node.value !== 'string' || !draftValuePattern.test(node.value) || node.range == null) return [];
    const original = draft?.values.get(node.value);
    const logicalPath = JSON.stringify(path);
    if (original?.path !== logicalPath || inspected.slots.has(logicalPath)
      || inspected.references.some((reference) => reference.start === node.range?.[0])) throw new ProtectedSettingsError();
    const [start, end] = node.range;
    return [{ start, end, text: replaceYamlScalar(candidate.slice(start, end), JSON.stringify(original.value)) }];
  });
}

export function restoreSettingsDraft(candidate: string, file: SettingsYamlFile, keyNames: ReadonlyMap<string, string>,
  draft: SettingsDraftBindings | undefined): string {
  const named = restoreSettingsNames(candidate, file, keyNames, draft);
  return mergeRanges(named, draftValueEdits(named, inspectSettings(named, file), draft));
}

function yamlAnchors(doc: ReturnType<typeof parseSettingsYaml>): ReadonlyMap<string, Node[]> {
  const anchors = new Map<string, Node[]>();
  visit(doc, (_key, node) => {
    if (!isNode(node) || isAlias(node) || node.anchor === undefined) return;
    const occurrences = anchors.get(node.anchor) ?? [];
    occurrences.push(node);
    anchors.set(node.anchor, occurrences);
  });
  return anchors;
}

function restoreCredentialText(previous: ProtectedSlot, position: number, anchors: ReadonlyMap<string, Node[]> | undefined) {
  if (previous.credentialAlias === undefined) return previous.original;
  const { anchor, value } = previous.credentialAlias;
  let target: Node | undefined;
  for (const node of anchors?.get(anchor) ?? []) {
    if (node.range != null && node.range[0] < position) target = node;
  }
  // Changing the reference must not also change credentials that originally pointed to it.
  return isScalar(target) && target.value === value ? previous.original : JSON.stringify(value);
}

export function restoreSettingsYaml(original: string, candidate: string, file: SettingsYamlFile,
  known?: ReadonlySet<string>, draft?: SettingsDraftBindings, runtime?: RuntimeNames): string {
  const saved = inspectSettings(original, file, undefined, known);
  const keys = yamlKeyRanges(saved.doc);
  const names = maskedKeyNames([...(runtime?.keys ?? []), ...keys.map(({ name }) => name)], saved.values);
  candidate = restoreSettingsNames(candidate, file, names, draft, saved, original);
  const edited = inspectSettings(candidate, file, saved.slots, saved.values);
  if (saved.slots.size !== edited.slots.size) throw new ProtectedSettingsError();
  const anchors = [...saved.slots.values()].some((slot) => slot.credentialAlias !== undefined) ? yamlAnchors(edited.doc) : undefined;
  const edits = Array.from(edited.slots, ([path, slot]) => {
    const previous = saved.slots.get(path);
    if (previous === undefined || !slot.masked || previous.logicalPaths !== slot.logicalPaths) throw new ProtectedSettingsError();
    return { start: slot.start, end: slot.end, text: restoreCredentialText(previous, slot.start, anchors).replace(/\r?\n$/u, '') };
  });
  edits.push(...draftValueEdits(candidate, edited, draft));
  const savedComments = settingsComments(original);
  const slotRanges = Array.from(saved.slots.values(), ({ start, end }) => ({ start, end }));
  const commentsOutsideSlots = savedComments.filter((comment) =>
    !slotRanges.some(({ start, end }) => comment.start >= start && comment.end <= end));
  const protectedCommentEdits = commentsOutsideSlots.map((comment) => ({
    ...comment, text: redactSettingsText(comment.text, saved.values),
  }));
  const hasProtectedComments = protectedCommentEdits.some((comment, index) => comment.text !== commentsOutsideSlots[index]?.text);
  if (!hasProtectedComments) return mergeRanges(candidate, edits);

  const candidateComments = settingsComments(candidate);
  if (candidateComments.length !== protectedCommentEdits.length
    || candidateComments.some((comment, index) => comment.text !== protectedCommentEdits[index]?.text)) {
    throw new ProtectedSettingsError();
  }
  const commentEdits = candidateComments.flatMap((comment, index) => {
    const previous = commentsOutsideSlots[index];
    return previous !== undefined && comment.text !== previous.text
      ? [{ ...comment, text: previous.text }]
      : [];
  });
  return mergeRanges(candidate, [...edits, ...commentEdits]);
}

export function redactSettingsText(text: string, values: ReadonlySet<string>, freeText = true): string {
  const masked = text.split(REDACTED).map((part) => maskKnownSensitiveValues(part, values)).join(REDACTED);
  return freeText ? sanitizeSensitiveText(masked) : masked;
}

export function redactSettingsData(input: unknown, values: ReadonlySet<string>): unknown {
  if (typeof input === 'string') return redactSettingsText(input, values, false);
  if (Array.isArray(input)) return input.map((item) => redactSettingsData(item, values));
  if (input === null || typeof input !== 'object') return input;
  const entries = Object.entries(input);
  const names = maskedKeyNames(entries.map(([key]) => key), values);
  return Object.fromEntries(entries.map(([key, value]) => [names.get(key) ?? key, redactSettingsData(value, values)]));
}

export function settingsModelValues(source: string, file: SettingsYamlFile, sharedPaths: ReadonlySet<string>,
  keyNames?: ReadonlyMap<string, string>, preserveRootKeys = false) {
  const value: unknown = parseSettingsYaml(source).toJS();
  function project(input: unknown, path: SettingsPath, local: boolean): unknown {
    if (typeof input === 'string') {
      const localPath = local ? input : settingsLocalPathPart(path, input, file);
      const visible = localPath && !sharedPaths.has(localPath) ? input.replace(localPath, '[LOCAL PATH]') : input;
      return sanitizeSensitiveText(visible);
    }
    if (Array.isArray(input)) return input.map((item, index) => project(item, [...path, index], local));
    if (input === null || typeof input !== 'object') return input;
    const directories = file === 'runtime.yaml' && matchesPath(path, directoriesPath);
    return Object.fromEntries(Object.entries(input)
      .filter(([key]) => !directories || sharedPaths.has(key))
      .map(([key, item]) => {
        const pathValue = !directories && (local || isSettingsLocalPathValue(key, item));
        const name = preserveRootKeys && path.length === 0 ? key : keyNames?.get(key) ?? key;
        return [name, project(item, [...path, key], pathValue)];
      }));
  }
  return project(value, [], false);
}
