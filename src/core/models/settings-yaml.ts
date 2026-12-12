import { isMap, isScalar, type ParsedNode } from 'yaml';

export type SettingsYamlFile = 'config.yaml' | 'runtime.yaml';

export interface SettingsYamlSnapshot {
  readonly content: string;
  readonly revision: string;
}

export type SettingsValue = string | number | boolean | null;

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
