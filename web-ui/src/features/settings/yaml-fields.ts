import { isMap, isNode, isScalar, isSeq, LineCounter, parseDocument, type Document, type Node, type Pair, type ParsedNode } from 'yaml';
import { settingsYamlMapping, type SettingsValue } from '../../../../src/core/models/settings-yaml.js';

const BOM = '\uFEFF';
type YamlFieldValue = string | number | boolean;
type Key = string | number;
type RootMapping = NonNullable<ReturnType<typeof settingsYamlMapping>>;

interface YamlItem {
  id: string;
  label: string;
  line: number;
  endLine: number;
}

export interface YamlField extends YamlItem {
  kind: 'field';
  value: YamlFieldValue;
  start: number;
  end: number;
  block: boolean;
}

export type YamlEntry = YamlField | (YamlItem & {
  kind: 'group';
  children: readonly YamlEntry[];
}) | (YamlItem & { kind: 'raw' });

export interface YamlFields {
  entries: readonly YamlEntry[];
  fields: ReadonlyMap<string, YamlField>;
  roots: ReadonlyMap<string, string>;
}

export function inspectYamlFields(source: string): YamlFields | undefined {
  const lineCounter = new LineCounter();
  const document = parseDocument(source, { lineCounter, keepSourceTokens: true });
  const mapping = settingsYamlMapping(document.contents);
  if (document.errors.length > 0 || mapping === undefined) return undefined;
  const fields = new Map<string, YamlField>();
  const roots = new Map<string, string>();
  if (mapping !== null) {
    const documentEnd = endOfDocument(source, document);
    for (const [index, pair] of mapping.items.entries()) {
      const name = pairName(pair);
      if (name === undefined || !isNode(pair.key) || pair.key.range === undefined) continue;
      const { start, end } = settingSpan(source, mapping, index, documentEnd);
      roots.set(name, source.slice(start, end));
    }
  }

  function entries(node: Node | null, path: readonly Key[]): YamlEntry[] {
    if (isMap(node)) {
      return node.items.flatMap(({ key, value }) => isScalar(key) && typeof key.value === 'string'
        ? [entry(isNode(value) ? value : null, [...path, key.value], key.range?.[0])]
        : []);
    }
    if (isSeq(node)) {
      return node.items.map((value, index) => entry(isNode(value) ? value : null, [...path, index], undefined));
    }
    return [];
  }

  function entry(node: Node | null, path: readonly Key[], keyStart: number | undefined): YamlEntry {
    const key = path.at(-1);
    const start = node?.range?.[0] ?? keyStart ?? 0;
    const end = node?.range?.[1] ?? start;
    const line = lineCounter.linePos(keyStart ?? start).line;
    const item = {
      id: JSON.stringify(path),
      label: typeof key === 'number' ? `項目 ${key + 1}` : key ?? '',
      line,
      endLine: lineCounter.linePos(Math.max(start, end - 1)).line,
    };
    if (isMap(node) || isSeq(node)) return { ...item, kind: 'group', endLine: line, children: entries(node, path) };
    if (isScalar(node) && isEditableValue(node.value) && node.range !== undefined && start < end) {
      const field: YamlField = {
        ...item, kind: 'field', value: node.value, start, end,
        block: node.type === 'BLOCK_LITERAL' || node.type === 'BLOCK_FOLDED',
      };
      fields.set(item.id, field);
      return field;
    }
    return { ...item, kind: 'raw' };
  }

  return { entries: entries(mapping, []), fields, roots };
}

function isEditableValue(value: unknown): value is YamlFieldValue {
  return typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value);
}

export function replaceYamlField(source: string, field: YamlField, value: SettingsValue): string {
  if (Object.is(field.value, value)) return source;
  const original = source.slice(field.start, field.end);
  const header = field.block ? original.split(/\r?\n/u, 1)[0] : undefined;
  const comment = header?.match(/[ \t]+#.*$/u)?.[0] ?? '';
  const trailingBreak = field.block ? original.match(/\r?\n$/u)?.[0] ?? '' : '';
  return source.slice(0, field.start) + JSON.stringify(value) + comment + trailingBreak + source.slice(field.end);
}

export function fieldId(name: string): string {
  return JSON.stringify([name]);
}

export function yamlSetting(name: string, value: SettingsValue): string {
  return `${yamlKey(name)}: ${JSON.stringify(value)}`;
}

export function emptyYamlSetting(name: string): string {
  return `${yamlKey(name)}:\n`;
}

export function readYamlSetting(source: string, name: string): string | undefined {
  const { document, mapping } = parseRoot(source);
  if (mapping === null) return undefined;
  const index = mapping.items.findIndex((item) => pairName(item) === name);
  if (index < 0) return undefined;
  const span = settingSpan(source, mapping, index, endOfDocument(source, document));
  const text = source.slice(span.start, span.end);
  return span.indent === '' ? text : text.split('\n').map((line) => line.startsWith(span.indent) ? line.slice(span.indent.length) : line).join('\n');
}

export function writeYamlSetting(source: string, name: string, replacement: string | undefined): string {
  const { document, mapping } = parseRoot(source);
  const bom = source.startsWith(BOM) ? BOM : '';
  const index = mapping?.items.findIndex((item) => pairName(item) === name) ?? -1;
  const target = mapping?.items[index];
  const snippet = replacement?.startsWith(BOM) ? replacement.slice(BOM.length) : replacement;
  const incoming = snippet === undefined ? undefined : parseSetting(name, snippet);
  if (target === undefined && incoming === undefined) return source;
  const newline = source.includes('\r\n') ? '\r\n' : '\n';

  if (mapping?.flow === true) {
    if (target === undefined && incoming !== undefined) mapping.items.push(incoming);
    else if (target !== undefined && incoming === undefined) mapping.items.splice(index, 1);
    else if (target !== undefined && incoming !== undefined) {
      if (isNode(target.value) && isNode(incoming.value)) {
        incoming.value.comment ??= target.value.comment;
        incoming.value.commentBefore ??= target.value.commentBefore;
      }
      target.value = incoming.value;
    }
    return bom + document.toString().replace(/\n/gu, newline);
  }

  const documentEnd = endOfDocument(source, document);
  const span = mapping === null || index < 0 ? undefined : settingSpan(source, mapping, index, documentEnd);
  const endOfMap = Math.min(mapping?.range?.[1] ?? documentEnd, documentEnd);
  const start = span?.start ?? endOfMap;
  const end = span?.end ?? start;
  const indent = span?.indent ?? (mapping?.range === undefined ? '' : source.slice(lineStart(source, mapping.range[0]), mapping.range[0]));
  const prefix = source.slice(0, start);
  const separator = prefix.length > bom.length && !prefix.endsWith('\n') && snippet !== undefined ? newline : '';
  const fragment = snippet === undefined ? '' : snippet.replace(/\r?\n/gu, '\n').split('\n')
    .map((line) => line === '' ? '' : indent + line).join(newline);
  const terminator = fragment !== '' && !fragment.endsWith('\n') ? newline : '';
  const result = prefix + separator + fragment + terminator + source.slice(end);
  parseRoot(result);
  return result;
}

function parseRoot(source: string) {
  const document = parseDocument(source, { keepSourceTokens: true });
  const mapping = settingsYamlMapping(document.contents);
  if (document.errors.length > 0 || mapping === undefined) {
    throw new Error('YAML の構文を確認してください。');
  }
  return { document, mapping };
}

function parseSetting(name: string, replacement: string): Pair<ParsedNode, ParsedNode | null> {
  const { document, mapping } = parseRoot(replacement);
  const items = mapping?.items;
  const entry = items?.[0];
  const offset = keyOffset(entry);
  if (document.directives?.docStart || document.directives?.docEnd || mapping?.flow ||
      entry === undefined || items?.length !== 1 || pairName(entry) !== name ||
      offset === undefined || offset !== lineStart(replacement, offset)) {
    throw new Error(`${name} だけを編集してください。最上位のキーは行頭に書きます。`);
  }
  return entry;
}

function pairName(pair: Pair<unknown, unknown>): string | undefined {
  return isScalar(pair.key) && typeof pair.key.value === 'string' ? pair.key.value : undefined;
}

function lineStart(source: string, offset: number): number {
  const start = offset === 0 ? 0 : source.lastIndexOf('\n', offset - 1) + 1;
  return start === 0 && source.startsWith(BOM) ? BOM.length : start;
}

function endOfDocument(source: string, document: Document.Parsed): number {
  return document.directives?.docEnd ? document.range[1] : source.length;
}

function keyOffset(pair: Pair<unknown, unknown> | undefined): number | undefined {
  if (pair === undefined || !isNode(pair.key)) return undefined;
  return pair.srcToken?.start.find(({ type }) => type === 'explicit-key-ind')?.offset ?? pair.key.range?.[0];
}

function settingSpan(source: string, mapping: RootMapping, index: number, documentEnd: number) {
  const pair = mapping.items[index];
  const key = isNode(pair?.key) ? pair.key.range : undefined;
  if (pair === undefined || key == null) throw new Error('設定項目の位置を読み込めませんでした。');
  const value = isNode(pair.value) ? pair.value.range ?? undefined : undefined;
  if (mapping.flow) return { start: key[0], end: value?.[1] ?? key[1], indent: '' };
  const offset = keyOffset(pair) ?? key[0];
  const start = lineStart(source, offset);
  const indent = source.slice(start, offset);
  const next = keyOffset(mapping.items[index + 1]);
  const limit = next === undefined ? documentEnd : Math.min(documentEnd, lineStart(source, next));
  const contentEnd = value !== undefined && value[0] < value[1] ? value[2] : key[1];
  const newline = source.indexOf('\n', contentEnd);
  const end = Math.min(limit, source[contentEnd - 1] === '\n' ? contentEnd : newline === -1 ? source.length : newline + 1);
  const block = (isMap(pair.value) || isSeq(pair.value)) && !pair.value.flow;
  return { start, end: block ? endBeforePeerComments(source, start, end, indent.length, value?.[1] ?? key[1]) : end, indent };
}

function endBeforePeerComments(source: string, start: number, end: number, indent: number, valueEnd: number): number {
  let boundary = end;
  for (let cursor = end; cursor > start;) {
    const lineEnd = source[cursor - 1] === '\n' ? cursor - 1 : cursor;
    const lineBegin = lineStart(source, lineEnd);
    const line = source.slice(lineBegin, lineEnd);
    const atBoundary = boundary === cursor;
    cursor = lineBegin;
    if (line.trim() === '') {
      if (atBoundary && lineBegin >= valueEnd) boundary = lineBegin;
      continue;
    }
    const comment = /^( *)#/u.exec(line);
    if (comment === null) break;
    if (comment[0].length - 1 <= indent) boundary = lineBegin;
  }
  return boundary;
}

function yamlKey(name: string): string {
  return /^[A-Za-z_][A-Za-z_0-9-]*$/u.test(name) && !['true', 'false', 'null'].includes(name) ? name : JSON.stringify(name);
}
