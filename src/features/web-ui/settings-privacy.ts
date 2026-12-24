import { CST, isAlias, isMap, isNode, isScalar, isSeq, Parser, visit, type Node } from 'yaml';
import { isSettingsLocalPathValue, listSettingsLocalPaths, settingsLocalPathPart, type SettingsPath, type SettingsYamlFile } from '../../core/models/settings-yaml.js';
import { isMcpCredentialFlag, isMcpCredentialKey, parseMcpFlag } from '../../infra/config/runtime-provider/mcp-credential-fields.js';
import { parseSettingsYaml } from '../../infra/config/settingsYaml.js';
import { addSensitiveValue, collectEmbeddedSensitiveValues, maskKnownSensitiveValues, REDACTED_VALUE, sanitizeSensitiveText } from '../../shared/utils/sensitive-text.js';

const REDACTED = REDACTED_VALUE;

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
  readonly inlineMcpArgument?: string;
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
  const sensitive = new Map<Node, Set<string>>();
  const inlineMcpArguments = new Map<Node, string>();
  const values = new Set(known);
  const entries: { node: Node; path: SettingsPath }[] = [];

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
    if (isAlias(node)) {
      const target = node.resolve(doc);
      if (target !== undefined) mark(target, path);
      return;
    }
    const logicalPaths = sensitive.get(node) ?? new Set<string>();
    logicalPaths.add(JSON.stringify(path));
    sensitive.set(node, logicalPaths);
  }

  const ancestors = new Set<Node>();
  function visitLogical(node: Node, path: SettingsPath): void {
    if (isCredentialPath(file, path)) {
      mark(node, path);
      return;
    }
    const resolved = isAlias(node) ? node.resolve(doc) : node;
    if (!resolved || ancestors.has(resolved)) return;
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
  for (const node of sensitive.keys()) collectValues(node.toJS(doc), values);

  const slots = new Map<string, ProtectedSlot>();
  let coveredThrough = 0;
  for (const { node, path } of entries) {
    const range = node.range;
    if (!range || range[0] < coveredThrough) continue;
    const secret = isScalar(node) && typeof node.value === 'string' && node.value !== REDACTED
      && redactSettingsText(node.value, values) !== node.value;
    const key = JSON.stringify(path);
    const masked = isScalar(node) && node.value === REDACTED;
    if (sensitive.has(node) || secret || (masked && savedSlots?.has(key))) {
      slots.set(key, {
        start: range[0], end: range[1], original: source.slice(range[0], range[1]),
        masked, logicalPaths: JSON.stringify([...(sensitive.get(node) ?? [])].sort()),
        inlineMcpArgument: inlineMcpArguments.get(node),
      });
      coveredThrough = range[1];
    }
  }
  return { value, slots, values };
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

export function protectSettingsYaml(source: string, file: SettingsYamlFile) {
  const { slots, values, value } = inspectSettings(source, file);
  const edits = Array.from(slots.values(), (slot) => ({
    ...slot, text: JSON.stringify(REDACTED) + (slot.original.match(/\r?\n$/u)?.[0] ?? ''),
  }));
  return {
    content: mergeRanges(source, [...edits, ...protectedComments(source, values)]),
    values, localPaths: listSettingsLocalPaths(value, file),
  };
}

export function restoreSettingsYaml(original: string, candidate: string, file: SettingsYamlFile): string {
  const saved = inspectSettings(original, file);
  const edited = inspectSettings(candidate, file, saved.slots, saved.values);
  if (saved.slots.size !== edited.slots.size) throw new ProtectedSettingsError();
  const edits = Array.from(edited.slots, ([path, slot]) => {
    const previous = saved.slots.get(path);
    if (previous === undefined || !slot.masked || previous.logicalPaths !== slot.logicalPaths) throw new ProtectedSettingsError();
    return { ...slot, text: previous.original.replace(/\r?\n$/u, '') };
  });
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

export function settingsModelValues(source: string, file: SettingsYamlFile, sharedPaths: ReadonlySet<string>) {
  const protectedSource = protectSettingsYaml(source, file);
  const { value } = inspectSettings(protectedSource.content, file);
  const { values } = protectedSource;
  function project(input: unknown, path: SettingsPath, local: boolean): unknown {
    if (typeof input === 'string') {
      const localPath = local ? input : settingsLocalPathPart(path, input, file);
      const visible = localPath && !sharedPaths.has(localPath) ? input.replace(localPath, '[LOCAL PATH]') : input;
      return redactSettingsText(visible, values);
    }
    if (Array.isArray(input)) return input.map((item, index) => project(item, [...path, index], local));
    if (input === null || typeof input !== 'object') return input;
    const directories = file === 'runtime.yaml' && matchesPath(path, directoriesPath);
    return Object.fromEntries(Object.entries(input)
      .filter(([key]) => !directories || sharedPaths.has(key))
      .map(([key, item]) => {
        const pathValue = !directories && (local || isSettingsLocalPathValue(key, item));
        return [redactSettingsText(key, values, false), project(item, [...path, key], pathValue)];
      }));
  }
  return project(value, [], false);
}
