import { isMap, isScalar, type ParsedNode } from 'yaml';

export type SettingsYamlFile = 'config.yaml' | 'runtime.yaml';

export interface SettingsYamlSnapshot {
  readonly content: string;
  readonly revision: string;
}

export interface SettingsChatMessage {
  readonly role: 'user' | 'assistant';
  readonly text: string;
}

export interface SettingsChatRequest extends SettingsYamlSnapshot {
  readonly message: string;
  readonly history: readonly SettingsChatMessage[];
}

export interface SettingsChatProposal {
  readonly content: string;
  readonly changes: readonly { key: string; before: string | number | boolean | null; after: string | number | boolean }[];
}

export interface SettingsChatReply {
  readonly message: string;
  readonly proposal: SettingsChatProposal | null;
}

export type SettingsValue = string | number | boolean | null;

export function replaceSettingsYamlScalar(source: string, field: {
  value: Exclude<SettingsValue, null>; start: number; end: number; block: boolean;
}, value: SettingsValue): string {
  if (Object.is(field.value, value)) return source;
  const original = source.slice(field.start, field.end);
  const header = field.block ? original.split(/\r?\n/u, 1)[0] : undefined;
  const comment = header?.match(/[ \t]+#.*$/u)?.[0] ?? '';
  const trailingBreak = field.block ? original.match(/\r?\n$/u)?.[0] ?? '' : '';
  return source.slice(0, field.start) + JSON.stringify(value) + comment + trailingBreak + source.slice(field.end);
}

export interface SettingsField {
  readonly name: string;
  readonly required: boolean;
  readonly description: string;
  readonly exampleYaml: string;
  readonly defaultYaml?: string;
  readonly defaultNote?: string;
  readonly kind: 'string' | 'number' | 'boolean' | 'choice' | 'yaml';
  readonly choices?: readonly SettingsValue[];
  readonly minimum?: number;
  readonly maximum?: number;
  readonly integer?: boolean;
  readonly nestedKeys: readonly string[];
}

export function settingsYamlMapping(node: ParsedNode | null) {
  if (isMap(node)) return node;
  if (node === null || (isScalar(node) && node.value === null && node.source === '' && node.tag === undefined && node.anchor === undefined)) {
    return null;
  }
  return undefined;
}
