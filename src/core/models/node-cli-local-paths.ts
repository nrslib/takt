import { nodeCliAliases, nodeCliOptionsWithValue } from './node-cli-options.js';

interface LocalPathPart {
  readonly value: string;
  readonly start: number;
}

const esmOptions = new Set(['--import', '--experimental-loader']);
const envFileOptions = new Set(['--env-file', '--env-file-if-exists']);
const fileOptions = new Set([
  '--allow-fs-read',
  '--allow-fs-write',
  '--build-snapshot-config',
  '--cpu-prof-dir',
  '--diagnostic-dir',
  '--experimental-config-file',
  '--experimental-sea-config',
  '--heap-prof-dir',
  '--icu-data-dir',
  '--localstorage-file',
  '--openssl-config',
  '--redirect-warnings',
  '--report-dir',
  '--report-filename',
  '--snapshot-blob',
  '--tls-keylog',
  '--trace-event-file-pattern',
  '--watch-path',
]);
const scriptlessModes = new Set(['--eval', '--run', '--prof-process', '--help', '--version']);

function envFileLocalPath(args: readonly unknown[], index: number, value: string): LocalPathPart | undefined {
  const valueStart = value.indexOf('=') + 1;
  const previous = args[index - 1];
  const start = valueStart > 0 && envFileOptions.has(value.slice(0, valueStart - 1)) ? valueStart
    : typeof previous === 'string' && envFileOptions.has(previous) ? 0 : undefined;
  if (start === undefined || value === '--') return undefined;

  // Node's dotenv pass reads past the entry point but stops at the first "--".
  const terminator = args.indexOf('--');
  const path = value.slice(start);
  return path && (terminator < 0 || index < terminator) ? { value: path, start } : undefined;
}

function optionName(argument: string, valueStart: number, pending: string[], next: () => unknown): string {
  let name = (valueStart > 0 ? argument.slice(0, valueStart - 1) : argument).replaceAll('_', '-');
  while (true) {
    const nextValue = next();
    const hasSeparateValue = typeof nextValue === 'string' && nextValue !== '' && !nextValue.startsWith('-');
    const alias = nodeCliAliases.get(name)
      ?? (valueStart > 0 ? nodeCliAliases.get(`${name}=`) : undefined)
      ?? (hasSeparateValue ? nodeCliAliases.get(`${name} <arg>`) : undefined);
    const canonical = alias?.[0];
    if (canonical === undefined || alias === undefined) return name;
    pending.unshift(...alias.slice(1));
    if (canonical === name) return name;
    name = canonical;
  }
}

function fileUrlLocalPath(value: string, start: number): LocalPathPart | undefined {
  const prefix = /^file:(?:\/\/(?=\/))?/iu.exec(value)?.[0];
  if (prefix === undefined || prefix.length === value.length) return undefined;
  return { value: value.slice(prefix.length), start: start + prefix.length };
}

function optionLocalPath(option: string, value: string, start: number): LocalPathPart | null | undefined {
  if (esmOptions.has(option) || option === '--require') {
    const fileUrl = esmOptions.has(option) ? fileUrlLocalPath(value, start) : undefined;
    if (fileUrl !== undefined) return fileUrl;
    return /^(?:(?:\.{1,2})?[/\\]|[a-z]:[/\\])/iu.test(value) ? { value, start } : null;
  }
  if (fileOptions.has(option) || envFileOptions.has(option)) return value ? { value, start } : null;
  if (option === '--conditions' || option === '--eval') return null;
  return undefined;
}

function scriptLocalPath(value: string, entryAsUrl: boolean): LocalPathPart | null | undefined {
  if (value === '' || value === '-' || value === 'inspect') return undefined;
  if (entryAsUrl && /^[a-z][a-z0-9+.-]*:/iu.test(value)) return fileUrlLocalPath(value, 0) ?? null;
  return { value, start: 0 };
}

/** A null result identifies an option value whose role rules out generic path detection. */
export function nodeArgumentLocalPath(args: readonly unknown[], target: number): LocalPathPart | null | undefined {
  const value = args[target];
  if (typeof value !== 'string') return undefined;
  const envFile = envFileLocalPath(args, target, value);
  if (envFile) return envFile;

  let index = 0;
  let runsScript = true;
  let entryAsUrl = false;
  const pending: string[] = [];
  const next = () => pending[0] ?? args[index];
  const consume = () => pending.length ? { value: pending.shift(), index: undefined } : { value: args[index], index: index++ };

  while (index <= target || pending.length > 0) {
    const argument = consume();
    if (typeof argument.value !== 'string') return undefined;
    if (argument.value === '--') return runsScript && index === target ? scriptLocalPath(value, entryAsUrl) : undefined;
    if (!argument.value.startsWith('-') || argument.value === '-') {
      return runsScript && argument.index === target ? scriptLocalPath(value, entryAsUrl) : undefined;
    }
    const start = argument.value.startsWith('--') ? argument.value.indexOf('=') + 1 : 0;
    const option = optionName(argument.value, start, pending, next);
    if (option === '--entry-url' || option === '--no-entry-url') entryAsUrl = option === '--entry-url';
    // Negated options are flags. Unlisted options go to V8 without consuming a separate value here.
    if (option.startsWith('--no-')) continue;
    if (scriptlessModes.has(option)) runsScript = false;
    if (!nodeCliOptionsWithValue.has(option)) continue;
    const operand = start > 0 ? { value: argument.value.slice(start), index: argument.index } : consume();
    if (typeof operand.value !== 'string' || (start === 0 && operand.value.startsWith('-'))) return undefined;
    if (operand.index === target) return optionLocalPath(option, operand.value, start);
  }
  return undefined;
}
