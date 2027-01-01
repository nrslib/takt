import { isMap, isScalar, type ParsedNode } from 'yaml';
import { LOCAL_PATH_MASK, REDACTED_VALUE } from '../../shared/utils/redaction-markers.js';
import { nodeArgumentLocalPath } from './node-cli-local-paths.js';

export const MAX_SETTINGS_CHAT_TEXT = 4_000;
export const MAX_SETTINGS_CHAT_HISTORY = 12;

export function limitSettingsChatText(text: string): string {
  if (text.length <= MAX_SETTINGS_CHAT_TEXT) return text;
  let end = MAX_SETTINGS_CHAT_TEXT;
  if (/[\uD800-\uDBFF]/u.test(text.charAt(end - 1))) end--;
  const markerStart = text.lastIndexOf('[', end - 1);
  if (markerStart !== -1 && [REDACTED_VALUE, LOCAL_PATH_MASK].some((marker) =>
    markerStart + marker.length > end && text.startsWith(marker, markerStart))) {
    end = markerStart;
  }
  return text.slice(0, end);
}

export type SettingsYamlFile = 'config.yaml' | 'runtime.yaml';

export interface SettingsYamlSnapshot {
  readonly content: string;
  readonly revision: string;
}

export interface SettingsYamlEditorSnapshot extends SettingsYamlSnapshot {
  readonly recovery?: true;
}

export interface SettingsChatMessage {
  readonly role: 'user' | 'assistant';
  readonly text: string;
}

export interface SettingsChatRequest extends SettingsYamlSnapshot {
  readonly message: string;
  readonly history: readonly SettingsChatMessage[];
  /** Displayed turns to protect using this consultation's context without calling the model. */
  readonly historyToProtect?: readonly SettingsChatMessage[];
  readonly conversationId?: string;
  readonly existingProposal?: SettingsChatProposal;
  readonly sharedPaths?: readonly string[];
  readonly locale?: 'ja' | 'en';
}

export type SettingsPath = readonly (string | number)[];
export type SettingsPatchValue = SettingsValue | SettingsPatchValue[] | { [key: string]: SettingsPatchValue };
export type SettingsPatch =
  | { readonly op: 'add' | 'replace'; readonly path: SettingsPath; readonly value: SettingsPatchValue }
  | { readonly op: 'remove'; readonly path: SettingsPath };

export type SettingsChange =
  | { readonly op: 'add'; readonly path: SettingsPath; readonly after: SettingsPatchValue }
  | { readonly op: 'replace'; readonly path: SettingsPath; readonly before: SettingsPatchValue; readonly after: SettingsPatchValue }
  | { readonly op: 'remove'; readonly path: SettingsPath; readonly before: SettingsPatchValue };

export interface SettingsChatProposal {
  readonly content: string;
  readonly changes: readonly SettingsChange[];
}

export interface SettingsChatReply {
  readonly message: string;
  readonly proposal: SettingsChatProposal | null;
  readonly reprotectHistory?: true;
  readonly existingProposalSafe?: boolean;
  /** Protected user text. A history protection reply masks paths even when shared for the current turn. */
  readonly userMessage?: string;
  readonly history?: readonly SettingsChatMessage[];
  /** Protected spellings indexed by the paths shared in this request. */
  readonly sharedPathAliases?: readonly { readonly index: number; readonly text: string }[];
  readonly credentialGuidance?: true;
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

export interface SettingsFieldCatalogEntry extends SettingsField {
  readonly english: Pick<SettingsField, 'description' | 'defaultNote'> & Partial<Pick<SettingsField, 'exampleYaml'>>;
}

export function settingsYamlMapping(node: ParsedNode | null) {
  if (isMap(node)) return node;
  if (node === null || (isScalar(node) && node.value === null && node.source === '' && node.tag === undefined && node.anchor === undefined)) {
    return null;
  }
  return undefined;
}


export function isSettingsLocalPathValue(key: string, value: unknown): boolean {
  return key === 'cwd' || /(?:^|_)(?:path|paths|dir|dirs|directories|file)$/u.test(key)
    || key === 'submodules' && Array.isArray(value)
    || key === 'command' && typeof value === 'string' && /[/\\]/u.test(value);
}

interface SettingsLocalPathPart {
  readonly value: string;
  readonly start: number;
}

export function isConfigProviderOptionsPath(path: SettingsPath): boolean {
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

const mcpNonLocalReference = /^(?:@|[a-z][a-z0-9+.-]*:)/iu;

/** Locate paths whose fields do not identify them as paths. */
export function settingsLocalPathPart(path: SettingsPath, value: string, file: SettingsYamlFile, settings: unknown): SettingsLocalPathPart | undefined {
  const index = path.at(-1);
  if (typeof index !== 'number') return undefined;
  if (file === 'config.yaml' && path.length === 3 && path[0] === 'assistant' && path[1] === 'init_files') return { value, start: 0 };
  if (file === 'runtime.yaml' && path.length === 5 && path[0] === 'mcp' && path[1] === 'servers' && path[3] === 'args') {
    const serverName = path[2];
    if (typeof serverName !== 'string') return undefined;
    const runtime = settings as { mcp?: { servers?: Record<string, { command?: unknown; args?: unknown }> } } | null | undefined;
    const server = runtime?.mcp?.servers?.[serverName];
    if (typeof server?.command === 'string' && /(?:^|[/\\])node(?:\.exe)?$/u.test(server.command) && Array.isArray(server.args)) {
      const localPath = nodeArgumentLocalPath(server.args, index);
      if (localPath !== undefined) return localPath ?? undefined;
    }
    if (/^[a-z]:[/\\]/iu.test(value)) return { value, start: 0 };
    if (mcpNonLocalReference.test(value)) return undefined;
    return !value.startsWith('-') && /[/\\]/u.test(value) ? { value, start: 0 } : undefined;
  }
  const runtimeOptions = file === 'runtime.yaml' && path[0] === 'provider' && path[1] === 'profiles' && path[3] === 'options';
  const configExtension = file === 'config.yaml' && path.at(-3) === 'pi' && isConfigProviderOptionsPath(path.slice(0, -3));
  if (path.at(-2) === 'extensions' && (runtimeOptions && path.length === 6 || configExtension)) {
    const source = value.trim();
    return source.startsWith('npm:') || source.startsWith('git:') ? undefined : { value: source, start: value.indexOf(source) };
  }
  const configDeny = file === 'config.yaml' && path.at(-4) === 'claude' && isConfigProviderOptionsPath(path.slice(0, -4));
  if (path.at(-3) === 'permissions' && path.at(-2) === 'deny'
    && (runtimeOptions && path.length === 7 || configDeny)) {
    const matchedPath = /^(?:Read|Edit|Write|Glob|Grep)\((.+)\)$/u.exec(value)?.[1];
    if (matchedPath !== undefined) return { value: matchedPath, start: value.indexOf('(') + 1 };
  }
  return undefined;
}

export function listSettingsLocalPaths(value: unknown, file: SettingsYamlFile): string[] {
  const paths = new Set<string>();
  const ancestors = new Set<object>();
  function collect(input: unknown, path: SettingsPath, local: boolean): void {
    if (typeof input === 'string') {
      const localPath = local ? input : settingsLocalPathPart(path, input, file, value)?.value;
      if (localPath) paths.add(localPath);
      return;
    }
    if (input === null || typeof input !== 'object') return;
    if (ancestors.has(input)) throw new Error('Cyclic settings cannot be shared');
    ancestors.add(input);
    if (Array.isArray(input)) input.forEach((item, index) => collect(item, [...path, index], local));
    else {
      const directories = file === 'runtime.yaml' && path.length === 2 && path[0] === 'provider' && path[1] === 'directories';
      for (const [key, item] of Object.entries(input)) {
        if (directories) paths.add(key);
        else collect(item, [...path, key], local || isSettingsLocalPathValue(key, item));
      }
    }
    ancestors.delete(input);
  }
  collect(value, [], false);
  return [...paths];
}
