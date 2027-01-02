import { Document, isMap, isNode, isScalar, isSeq, stringify, visit, type Alias, type Node, type YAMLMap, type YAMLSeq } from 'yaml';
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
  if (isNode(item) && 'anchor' in item && item.anchor !== undefined &&
      (token?.type === 'block-seq' || token?.type === 'block-map' || token?.type === 'flow-collection')) {
    const start = token.items[index]?.start;
    const prefix = token.type === 'block-seq' ? 'seq-item-ind' : 'anchor';
    const offset = start?.find(({ type }) => type === prefix)?.offset;
    if (offset !== undefined) return offset;
  }
  return sourceOffset(item);
}

function stringifyFlowEntry(entry: SettingsPatchValue): string {
  return stringify(entry, flowOptions).trim().slice(1, -1).trim();
}

function insertEntry(source: string, draft: Draft, parent: Collection | undefined, entry: SettingsPatchValue): string {
  const newline = source.includes('\r\n') ? '\r\n' : '\n';
  if (parent?.flow && parent.range) {
    const fragment = stringifyFlowEntry(entry);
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
  const fragment = stringify(entry).trimEnd().split('\n').map((line) => indent + line).join(newline);
  return prefix + separator + fragment + newline + source.slice(at);
}

function insertSequenceEntry(source: string, draft: Draft, parent: YAMLSeq, index: number, value: SettingsPatchValue): string {
  const start = itemStart(parent, index);
  if (start === undefined) {
    const last = parent.items.at(-1);
    if (parent.flow && isNode(last) && last.range) {
      const offset = last.range[1];
      const entry = stringifyFlowEntry([value]);
      return source.slice(0, offset) + ', ' + entry + source.slice(offset);
    }
    return insertEntry(source, draft, parent, [value]);
  }
  if (parent.flow) {
    const entry = stringifyFlowEntry([value]);
    return source.slice(0, start) + entry + ', ' + source.slice(start);
  }
  const at = lineStart(source, start);
  const indent = source.slice(at, start).match(/^ */u)?.[0] ?? '';
  const newline = source.includes('\r\n') ? '\r\n' : '\n';
  const entry = stringify([value]).trimEnd().split('\n').map((line) => indent + line).join(newline);
  return source.slice(0, at) + entry + newline + source.slice(at);
}

function preserveChildAnchors(before: Node, after: Node): void {
  function preserve(beforeChild: unknown, afterChild: unknown): void {
    if (!isNode(beforeChild) || !isNode(afterChild)) return;
    if ('anchor' in beforeChild && beforeChild.anchor !== undefined && (isMap(afterChild) || isSeq(afterChild) || isScalar(afterChild))) {
      afterChild.anchor = beforeChild.anchor;
    }
    preserveChildAnchors(beforeChild, afterChild);
  }

  if (isMap(before) && isMap(after)) {
    const pairs = new Map(after.items.flatMap((pair) => isScalar(pair.key) ? [[pair.key.value, pair] as const] : []));
    for (const { key, value } of before.items) {
      if (!isScalar(key)) continue;
      const pair = pairs.get(key.value);
      preserve(key, pair?.key);
      preserve(value, pair?.value);
    }
  } else if (isSeq(before) && isSeq(after)) {
    before.items.forEach((child, index) => preserve(child, after.items[index]));
  }
}

function serializeReplacement(value: SettingsPatchValue, previous: Node): string {
  if (typeof value !== 'object' || value === null) return JSON.stringify(value);
  const document = new Document(value);
  if (isNode(document.contents)) preserveChildAnchors(previous, document.contents);
  return document.toString(flowOptions).trimEnd();
}

function replaceValue(source: string, node: Node | null, value: SettingsPatchValue, path: SettingsPath, owner?: Collection): string {
  const range = node?.range;
  if (node === null || !range) throw new SettingsPatchError(path);
  const original = source.slice(range[0], range[1]);
  const block = isScalar(node) && (node.type === 'BLOCK_LITERAL' || node.type === 'BLOCK_FOLDED');
  const comment = block ? original.split(/\r?\n/u, 1)[0]?.match(/[ \t]+#.*$/u)?.[0] ?? '' : '';
  const trailingBreak = original.match(/\r?\n$/u)?.[0] ?? '';
  const serialized = serializeReplacement(value, node);
  const empty = range[0] === range[1];
  const separator = empty && /[:-]/u.test(source[range[0] - 1] ?? '') ? ' ' : '';
  const commentSeparator = empty && source[range[1]] === '#' ? ' ' : '';
  // A block sequence can share its map's indentation; its replacement must be indented as a value.
  const indent = node.srcToken?.type === 'block-seq' && owner?.srcToken?.type === 'block-map'
    && node.srcToken.indent === owner.srcToken.indent ? '  ' : '';
  return source.slice(0, range[0]) + indent + separator + serialized + commentSeparator + comment + trailingBreak + source.slice(range[1]);
}

function removeEntry(source: string, parent: Collection, index: number, node: Node | null, path: SettingsPath, owner?: Collection): string {
  const start = itemStart(parent, index);
  if (start === undefined) throw new SettingsPatchError(path);
  const end = node?.range?.[1] ?? start;
  if (parent.flow) {
    const next = itemStart(parent, index + 1);
    if (next !== undefined) return source.slice(0, start) + source.slice(next);
    const previous = isMap(parent) ? parent.items[index - 1]?.value : parent.items[index - 1];
    const previousEnd = isNode(previous) ? previous.range?.[1] : undefined;
    const comma = previousEnd === undefined ? -1 : source.indexOf(',', previousEnd);
    return source.slice(0, comma !== -1 && comma < start ? comma : start) + source.slice(end);
  }
  const startOfLine = lineStart(source, start);
  const nextLine = source.indexOf('\n', end);
  const endOfLine = source[end - 1] === '\n' ? end : nextLine === -1 ? source.length : nextLine + 1;
  if (parent.items.length === 1 && path.length > 1) return replaceValue(source, parent, isMap(parent) ? {} : [], path, owner);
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
        const content = node === null || node.source === '' ? insertEntry(source, draft, undefined, entry) : replaceValue(source, node, entry, path);
        return { content, change: { op, path, after: change.value } };
      }
      throw new SettingsPatchError(path);
    }
    if (aliasesByTarget.has(node) || node.tag !== undefined) throw new SettingsPatchError(path);
    const parent = node;
    let index: number;
    let child: unknown;
    if (isMap(parent) && typeof key === 'string') {
      index = parent.items.findIndex((item) => isScalar(item.key) && item.key.value === key);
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
    const before: SettingsPatchValue = current?.toJS(draft) ?? null;
    if (op === 'remove') return { content: removeEntry(source, parent, index, current, path, owner), change: { op, path, before } };
    assertPreservesDescendants(before, change.value, path);
    return { content: replaceValue(source, current, change.value, path, parent), change: { op, path, before, after: change.value } };
  }
  throw new SettingsPatchError(path);
}
