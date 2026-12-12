import { isMap, isNode, isScalar, isSeq, LineCounter, parseDocument, type Node } from 'yaml';

type YamlFieldValue = string | number | boolean;
type Key = string | number;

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
}

export function inspectYamlFields(source: string): YamlFields | undefined {
  const lineCounter = new LineCounter();
  const document = parseDocument(source, { lineCounter });
  if (document.errors.length > 0 || (document.contents !== null && !isMap(document.contents))) return undefined;
  const fields = new Map<string, YamlField>();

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

  return { entries: entries(document.contents, []), fields };
}

function isEditableValue(value: unknown): value is YamlFieldValue {
  return typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value);
}

export function replaceYamlField(source: string, field: YamlField, value: YamlFieldValue): string {
  if (Object.is(field.value, value)) return source;
  const original = source.slice(field.start, field.end);
  const header = field.block ? original.split(/\r?\n/u, 1)[0] : undefined;
  const comment = header?.match(/[ \t]+#.*$/u)?.[0] ?? '';
  const trailingBreak = field.block ? original.match(/\r?\n$/u)?.[0] ?? '' : '';
  return source.slice(0, field.start) + JSON.stringify(value) + comment + trailingBreak + source.slice(field.end);
}

export function addYamlConcurrency(source: string, value: number): string {
  const document = parseDocument(source);
  const mapping = document.contents;
  if (document.errors.length > 0 || (mapping !== null && !isMap(mapping)) || document.has('concurrency')) {
    throw new Error('並列実行数を追加できません。');
  }
  if (mapping?.range !== undefined && !mapping.flow) {
    const [start, end] = mapping.range;
    const lineStart = source.lastIndexOf('\n', start - 1) + 1;
    const indent = source.slice(lineStart, start);
    if (/^ *$/u.test(indent)) {
      const lineBreak = source.includes('\r\n') ? '\r\n' : '\n';
      const prefix = source.slice(0, end);
      return prefix + (prefix.endsWith('\n') ? '' : lineBreak) + indent + 'concurrency: ' + value + lineBreak + source.slice(end);
    }
  }
  document.set('concurrency', value);
  return document.toString();
}
