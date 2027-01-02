import { Document, isAlias, isMap, isNode, isScalar, isSeq, Pair, visit, YAMLMap, type Alias, type Node, type YAMLSeq } from 'yaml';
import type { SettingsChange, SettingsPatch, SettingsPatchValue, SettingsPath, SettingsYamlFile } from '../../core/models/settings-yaml.js';
import { parseSettingsYaml } from '../../infra/config/settingsYaml.js';

type Draft = ReturnType<typeof parseSettingsYaml>;
type Collection = YAMLMap | YAMLSeq;
const flowOptions = { collectionStyle: 'flow', lineWidth: 0 } as const;

export class SettingsPatchError extends Error {
  constructor(readonly path: SettingsPath, readonly collision: boolean = false) {
    super('Invalid settings patch');
  }
}

function lineStart(source: string, offset: number): number {
  const start = source.lastIndexOf('\n', offset - 1) + 1;
  return start === 0 && source.startsWith('\uFEFF') ? 1 : start;
}

function sourceOffset(node: unknown): number | undefined {
  return isNode(node) ? node.range?.[0] : undefined;
}

function itemStart(parent: Collection, index: number): number | undefined {
  const item = isMap(parent) ? parent.items[index]?.key : parent.items[index];
  const token = parent.srcToken;
  if (token?.type === 'block-seq' || token?.type === 'block-map' || token?.type === 'flow-collection') {
    // A node's range begins after its tag and anchor, which belong to the item.
    const prefix = token.items[index]?.start.find(({ type }) =>
      type === 'tag' || type === 'anchor' || type === 'explicit-key-ind' || type === 'seq-item-ind');
    if (prefix !== undefined) return prefix.offset;
  }
  return sourceOffset(item);
}

function stringifyFragment(draft: Draft, value: SettingsPatchValue, flow: boolean, previous?: Node): string {
  const fragment = new Document(value, { schema: draft.schema, version: draft.directives?.yaml.version });
  if (previous && isNode(fragment.contents)) preserveChildAnchors(draft, previous, fragment.contents);
  const replacingString = previous !== undefined && typeof value === 'string';
  return fragment.toString({
    ...(flow ? flowOptions : undefined),
    ...(replacingString ? { defaultStringType: 'QUOTE_DOUBLE', doubleQuotedAsJSON: true } : undefined),
    directives: false,
  }).trimEnd();
}

function stringifyFlowEntry(draft: Draft, entry: SettingsPatchValue): string {
  return stringifyFragment(draft, entry, true).slice(1, -1).trim();
}

function insertEntry(source: string, draft: Draft, parent: Collection | undefined, entry: SettingsPatchValue): string {
  const newline = source.includes('\r\n') ? '\r\n' : '\n';
  if (parent?.flow && parent.range) {
    const fragment = stringifyFlowEntry(draft, entry);
    const at = parent.range[0] + 1;
    const suffix = source.slice(at);
    const separator = parent.items.length === 0 ? '' : ',';
    return source.slice(0, at) + ' ' + fragment + separator + (/^\s/u.test(suffix) ? '' : ' ') + suffix;
  }
  const at = parent?.range?.[1] ?? (draft.directives?.docEnd ? draft.range[1] : source.length);
  const first = parent?.range?.[0] ?? 0;
  // The first map key may follow a block sequence marker on the same line.
  const token = parent?.srcToken;
  const indent = ' '.repeat(token?.type === 'block-map' || token?.type === 'block-seq'
    ? token.indent : first - lineStart(source, first));
  const prefix = source.slice(0, at);
  const separator = prefix === '' || prefix === '\uFEFF' || prefix.endsWith('\n') ? '' : newline;
  const fragment = stringifyFragment(draft, entry, false).split('\n').map((line) => indent + line).join(newline);
  return prefix + separator + fragment + newline + source.slice(at);
}

function insertSequenceEntry(source: string, draft: Draft, parent: YAMLSeq, index: number, value: SettingsPatchValue): string {
  const start = itemStart(parent, index);
  if (start === undefined) {
    const last = parent.items.at(-1);
    if (parent.flow && isNode(last) && last.range) {
      const offset = last.range[1];
      const entry = stringifyFlowEntry(draft, [value]);
      return source.slice(0, offset) + ', ' + entry + source.slice(offset);
    }
    return insertEntry(source, draft, parent, [value]);
  }
  if (parent.flow) {
    const entry = stringifyFlowEntry(draft, [value]);
    return source.slice(0, start) + entry + ', ' + source.slice(start);
  }
  const at = lineStart(source, start);
  const indent = source.slice(at, start).match(/^ */u)?.[0] ?? '';
  const newline = source.includes('\r\n') ? '\r\n' : '\n';
  const entry = stringifyFragment(draft, [value], false).split('\n').map((line) => indent + line).join(newline);
  return source.slice(0, at) + entry + newline + source.slice(at);
}

function logicalMapKey(draft: Draft, key: unknown): string | undefined {
  if (key === null) return '';
  const scalar = isAlias(key) ? key.resolve(draft) : key;
  if (!isScalar(scalar) || typeof scalar.value === 'symbol') return undefined;
  if (scalar.value === null) return '';
  if (typeof scalar.value !== 'object') return String(scalar.value);
  // Object-backed scalars such as timestamps use YAML's object-key representation.
  const mapping = new YAMLMap(draft.schema);
  mapping.items.push(new Pair(key, null));
  return Object.keys(mapping.toJS(draft))[0];
}

function preserveChildAnchors(draft: Draft, before: Node, after: Node): void {
  function preserve(beforeChild: unknown, afterChild: unknown): void {
    if (!isNode(beforeChild) || !isNode(afterChild)) return;
    if ('anchor' in beforeChild && beforeChild.anchor !== undefined && (isMap(afterChild) || isSeq(afterChild) || isScalar(afterChild))) {
      afterChild.anchor = beforeChild.anchor;
    }
    preserveChildAnchors(draft, beforeChild, afterChild);
  }

  if (isMap(before) && isMap(after)) {
    const pairs = new Map(after.items.map((pair) => [logicalMapKey(draft, pair.key), pair]));
    for (const { key, value } of before.items) {
      const name = logicalMapKey(draft, key);
      if (name === undefined) continue;
      const pair = pairs.get(name);
      preserve(key, pair?.key);
      preserve(value, pair?.value);
    }
  } else if (isSeq(before) && isSeq(after)) {
    before.items.forEach((child, index) => preserve(child, after.items[index]));
  }
}

function replaceValue(source: string, draft: Draft, node: Node | null, value: SettingsPatchValue, path: SettingsPath, owner?: Collection): string {
  const range = node?.range;
  if (node === null || !range) throw new SettingsPatchError(path);
  const original = source.slice(range[0], range[1]);
  const block = isScalar(node) && (node.type === 'BLOCK_LITERAL' || node.type === 'BLOCK_FOLDED');
  const comment = block ? original.split(/\r?\n/u, 1)[0]?.match(/[ \t]+#.*$/u)?.[0] ?? '' : '';
  const trailingBreak = original.match(/\r?\n$/u)?.[0] ?? '';
  const serialized = stringifyFragment(draft, value, true, node);
  const empty = range[0] === range[1];
  const separator = empty && /[:-]/u.test(source[range[0] - 1] ?? '') ? ' ' : '';
  const commentSeparator = empty && source[range[1]] === '#' ? ' ' : '';
  // A block sequence can share its map's indentation; its replacement must be indented as a value.
  const indent = node.srcToken?.type === 'block-seq' && owner?.srcToken?.type === 'block-map'
    && node.srcToken.indent === owner.srcToken.indent ? '  ' : '';
  return source.slice(0, range[0]) + indent + separator + serialized + commentSeparator + comment + trailingBreak + source.slice(range[1]);
}

function removeFlowEntry(source: string, parent: Collection, index: number, start: number, node: Node | null, path: SettingsPath): string {
  const token = parent.srcToken;
  if (token?.type !== 'flow-collection') throw new SettingsPatchError(path);
  const item = token.items[index];
  if (item === undefined) throw new SettingsPatchError(path);

  const value = node?.range;
  const key = isMap(parent) ? parent.items[index]?.key : undefined;
  const keyEnd = isNode(key) ? key.range?.[1] ?? start : start;
  const property = (item.sep ?? item.start).filter(({ type }) =>
    type === 'map-value-ind' || type === 'tag' || type === 'anchor' || type === 'explicit-key-ind').at(-1);
  const endWithoutValue = property === undefined ? keyEnd : property.offset + property.source.length;
  const end = value && value[0] < value[1] ? value[1] : endWithoutValue;

  // The parser records separating commas in the following item's prefix, including a trailing comma.
  const preceding = item.start.find(({ type }) => type === 'comma');
  const following = token.items[index + 1]?.start.find(({ type }) => type === 'comma');
  const comma = index + 1 < parent.items.length ? following : preceding ?? following;
  if (comma === undefined) {
    if (parent.items.length !== 1) throw new SettingsPatchError(path);
    return source.slice(0, start) + source.slice(end);
  }
  const commaEnd = comma.offset + comma.source.length;
  // Collapse inline padding where an item was removed, keeping comments and line breaks verbatim.
  const padding = /^[\t ]*$/u;
  if (comma.offset < start) {
    const gap = source.slice(commaEnd, start);
    return source.slice(0, comma.offset) + (padding.test(gap) ? '' : gap) + source.slice(end);
  }
  const gap = source.slice(end, comma.offset);
  const next = itemStart(parent, index + 1);
  const suffix = next !== undefined && padding.test(source.slice(commaEnd, next)) ? next : commaEnd;
  return source.slice(0, start) + (padding.test(gap) ? '' : gap) + source.slice(suffix);
}

function removeEntry(source: string, draft: Draft, parent: Collection, index: number, node: Node | null, path: SettingsPath, owner?: Collection): string {
  const start = itemStart(parent, index);
  if (start === undefined) throw new SettingsPatchError(path);
  if (parent.flow) return removeFlowEntry(source, parent, index, start, node, path);
  const end = node?.range?.[1] ?? start;
  const startOfLine = lineStart(source, start);
  const nextLine = source.indexOf('\n', end);
  const endOfLine = source[end - 1] === '\n' ? end : nextLine === -1 ? source.length : nextLine + 1;
  if (parent.items.length === 1 && path.length > 1) return replaceValue(source, draft, parent, isMap(parent) ? {} : [], path, owner);
  if (isMap(parent) && index === 0 && /^ *- +(?:&\S+ +)?$/u.test(source.slice(startOfLine, start))) {
    const newline = source.includes('\r\n') ? '\r\n' : '\n';
    return source.slice(0, start).trimEnd() + newline + source.slice(endOfLine);
  }
  return source.slice(0, startOfLine) + source.slice(endOfLine);
}

function mappingEntry(path: SettingsPath, value: SettingsPatchValue): SettingsPatchValue {
  return path.reduceRight<SettingsPatchValue>((child, key) => {
    if (typeof key !== 'string') throw new SettingsPatchError(path);
    return { [key]: child };
  }, value);
}

function isMappingValue(value: SettingsPatchValue): value is { [key: string]: SettingsPatchValue } {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertPreservesDescendants(before: SettingsPatchValue, after: SettingsPatchValue, path: SettingsPath, atTarget = true): void {
  if (Array.isArray(before) && Array.isArray(after)) {
    if (after.length < before.length) throw new SettingsPatchError([...path, after.length]);
    before.forEach((item, index) => assertPreservesDescendants(item, after[index]!, [...path, index], false));
    return;
  }
  if (isMappingValue(before) && isMappingValue(after)) {
    for (const [key, value] of Object.entries(before)) {
      const childPath = [...path, key];
      if (!Object.hasOwn(after, key)) throw new SettingsPatchError(childPath);
      assertPreservesDescendants(value, after[key]!, childPath, false);
    }
    return;
  }
  // An explicitly targeted value may change type if the settings schema allows it.
  if (!atTarget && !Object.is(before, after)) throw new SettingsPatchError(path);
}

/** Apply one operation using the parsed node positions so surrounding YAML is kept verbatim. */
export function applySettingsYamlPatch(source: string, change: SettingsPatch, file?: SettingsYamlFile): { content: string; change: SettingsChange } {
  const draft = parseSettingsYaml(source, { keepSourceTokens: true, file });
  const { path, op } = change;
  const aliasesByTarget = new Map<Node, Alias[]>();
  visit(draft, { Alias(_key, alias) {
    const target = alias.resolve(draft);
    if (target === undefined) return;
    const aliases = aliasesByTarget.get(target);
    if (aliases === undefined) aliasesByTarget.set(target, [alias]);
    else aliases.push(alias);
  } });
  let node: unknown = draft.contents;
  let owner: Collection | undefined;
  for (const [depth, key] of path.entries()) {
    const leaf = depth === path.length - 1;
    if (!isMap(node) && !isSeq(node)) {
      if (depth === 0 && (node === null || isScalar(node) && node.value === null) && op === 'add') {
        const entry = mappingEntry(path, change.value);
        const content = node === null || node.source === '' ? insertEntry(source, draft, undefined, entry) : replaceValue(source, draft, node, entry, path);
        return { content, change: { op, path, after: change.value } };
      }
      throw new SettingsPatchError(path);
    }
    if (aliasesByTarget.has(node) || node.tag !== undefined) throw new SettingsPatchError(path);
    const parent = node;
    let index: number;
    let child: unknown;
    if (isMap(parent) && typeof key === 'string') {
      index = -1;
      for (const [position, item] of parent.items.entries()) {
        if (logicalMapKey(draft, item.key) !== key) continue;
        if (index !== -1) throw new SettingsPatchError(path, true);
        index = position;
      }
      child = parent.items[index]?.value;
    } else if (isSeq(parent) && typeof key === 'number' && key >= 0 && key <= parent.items.length) {
      index = key;
      child = parent.items[index];
    } else {
      throw new SettingsPatchError(path);
    }
    if (leaf && op === 'add' && isSeq(parent)) {
      return { content: insertSequenceEntry(source, draft, parent, index, change.value), change: { op, path, after: change.value } };
    }
    if (index < 0 || index >= parent.items.length) {
      if (op !== 'add' || isMap(parent) && parent.items.some((pair) => isScalar(pair.key) &&
        (pair.key.value === '<<' || (typeof pair.key.value === 'symbol' && pair.key.value.description === '<<')))) {
        throw new SettingsPatchError(path);
      }
      const entry = isMap(parent) ? mappingEntry(path.slice(depth), change.value)
        : [leaf ? change.value : mappingEntry(path.slice(depth + 1), change.value)];
      return { content: insertEntry(source, draft, parent, entry), change: { op, path, after: change.value } };
    }
    if (!leaf) {
      owner = parent;
      node = child;
      continue;
    }
    if (op === 'add') throw new SettingsPatchError(path, true);
    const current = isNode(child) ? child : null;
    if (aliasesByTarget.size > 0) {
      const affectedNodes = new Set<Node>();
      const removedKey = op === 'remove' && isMap(parent) ? parent.items[index]?.key : undefined;
      if (isNode(removedKey)) affectedNodes.add(removedKey);
      visit(current, { Node(_key, descendant) { affectedNodes.add(descendant); } });
      for (const affected of affectedNodes) {
        const aliases = aliasesByTarget.get(affected);
        if (aliases?.some((alias) => op === 'replace' || !affectedNodes.has(alias))) {
          throw new SettingsPatchError(path);
        }
      }
    }
    if (op === 'replace') {
      visit(current, { Map(_key, mapping) {
        const keys = new Set<string>();
        for (const pair of mapping.items) {
          const key = logicalMapKey(draft, pair.key);
          if (key === undefined) continue;
          if (keys.has(key)) throw new SettingsPatchError(path, true);
          keys.add(key);
        }
      } });
    }
    const before: SettingsPatchValue = current?.toJS(draft) ?? null;
    if (op === 'remove') return { content: removeEntry(source, draft, parent, index, current, path, owner), change: { op, path, before } };
    assertPreservesDescendants(before, change.value, path);
    return { content: replaceValue(source, draft, current, change.value, path, parent), change: { op, path, before, after: change.value } };
  }
  throw new SettingsPatchError(path);
}
