import { randomUUID } from 'node:crypto';
import { runGoalGit } from '../goals/git-command.js';

const HTTP_CONFIG_LIMIT = 64 * 1024;
const LIST_SETTINGS = new Set(['extraheader', 'curloptresolve']);
const URL_USERINFO = /^([a-z][a-z0-9+.-]*:\/\/)([^/?#@]*)@/iu;
const URL_UNSAFE = '<>"%{}|\\^`';
const URL_RESERVED = ":/?#[]@!$&'()*+,;=";

interface HttpSetting {
  readonly name: string;
  readonly scope?: string;
  readonly value?: string;
}

function normalizedUsername(userinfo: string): string | undefined {
  const username = userinfo.split(':', 1)[0]!;
  if (/%(?![\da-f]{2})/iu.test(userinfo)) return undefined;
  // Preserve escaped delimiters, which Git distinguishes from literal delimiters.
  return username.replace(/%[\da-f]{2}|[^\x21-\x7e]|[<>"{}|\\^`]/giu, (part) => {
    if (part.startsWith('%')) {
      const byte = Number.parseInt(part.slice(1), 16);
      const char = String.fromCharCode(byte);
      return byte <= 32 || byte >= 127 || URL_UNSAFE.includes(char) || URL_RESERVED.includes(char)
        ? part.toUpperCase() : char;
    }
    return Array.from(Buffer.from(part), (byte) => `%${byte.toString(16).padStart(2, '0').toUpperCase()}`).join('');
  });
}

function configRows(output: Buffer): [string, string | undefined][] {
  return output.toString('utf8').split('\0').filter(Boolean).map((record) => {
    const separator = record.indexOf('\n');
    return separator < 0 ? [record, undefined] : [record.slice(0, separator), record.slice(separator + 1)];
  });
}

export function withSummaryGitConfig(env: NodeJS.ProcessEnv, entries: readonly (readonly [string, string])[]): NodeJS.ProcessEnv {
  if (entries.length === 0) return env;
  const configured = { ...env };
  const count = Number(env.GIT_CONFIG_COUNT ?? '0');
  entries.forEach(([key, value], offset) => {
    configured[`GIT_CONFIG_KEY_${count + offset}`] = key;
    configured[`GIT_CONFIG_VALUE_${count + offset}`] = value;
  });
  configured.GIT_CONFIG_COUNT = String(count + entries.length);
  return configured;
}

function projectedSettings(output: Buffer, username: string, replacement: string): HttpSetting[] {
  const affectedNames = new Set<string>();
  const settings = configRows(output).flatMap(([key, value]) => {
    const separator = key.lastIndexOf('.');
    const name = key.slice(separator + 1);
    if (name === 'followredirects') return [];
    const scope = separator > 'http'.length ? key.slice('http.'.length, separator) : undefined;
    const match = scope === undefined ? null : URL_USERINFO.exec(scope);
    if (match === null) return [{ name, scope, value }];
    if (normalizedUsername(match[2]!) !== username) return [];
    affectedNames.add(name);
    return [{ name, scope: scope!.replace(URL_USERINFO, `$1${replacement}@`), value }];
  });
  return settings.filter(({ name }) => affectedNames.has(name));
}

export async function prepareSummaryHttpConfig(
  cwd: string, effectiveUrl: string, env: NodeJS.ProcessEnv, signal: AbortSignal,
): Promise<{ env: NodeJS.ProcessEnv; gitConfigArgs: string[] }> {
  const match = URL_USERINFO.exec(effectiveUrl);
  const username = match === null ? undefined : normalizedUsername(match[2]!);
  if (username === undefined) return { env, gitConfigArgs: [] };

  const config = await runGoalGit(cwd, ['config', '--null', '--get-regexp', '^http[.]'], HTTP_CONFIG_LIMIT, signal, [0, 1], env);
  if (config.truncated) throw new Error('Summary HTTP settings exceed the limit');
  const probeSection = `takt-http-match-${randomUUID()}`;
  const target = effectiveUrl.replace(URL_USERINFO, `$1${probeSection}@`);
  const settings = projectedSettings(config.output, username, probeSection);

  // The probe sends only an alias and setting indices to the Git matcher. Git retains its
  // scheme, host, port and path normalization and its username specificity rules.
  async function select(candidates: readonly HttpSetting[]): Promise<HttpSetting[]> {
    if (candidates.length === 0) return [];
    const probes = candidates.map(({ name, scope }, index) => [
      scope === undefined ? `${probeSection}.${name}` : `${probeSection}.${scope}.${name}`, String(index),
    ] as const);
    const result = await runGoalGit(cwd, ['config', '--null', '--get-urlmatch', probeSection, target],
      HTTP_CONFIG_LIMIT, signal, [0, 1], withSummaryGitConfig(env, probes));
    if (result.truncated) throw new Error('Summary HTTP match exceeds the limit');
    return configRows(result.output).map(([, index]) => candidates[Number(index)]!);
  }

  const selected = await select(settings.filter(({ name }) => !LIST_SETTINGS.has(name)));
  for (const name of LIST_SETTINGS) {
    const matching = settings.filter((setting) => setting.name === name);
    let best: HttpSetting | undefined;
    const values: HttpSetting[] = [];
    // Git's HTTP callback receives each new or tied best match, in configuration order.
    for (const setting of matching) {
      if (best === undefined || best.scope !== setting.scope) {
        const [winner] = await select(best === undefined ? [setting] : [best, setting]);
        if (winner !== setting) continue;
      }
      best = setting;
      values.push(setting);
    }
    if (values.length > 0) selected.push({ name, value: '' }, ...values);
  }

  const scope = `http.${effectiveUrl.replace(URL_USERINFO, '$1')}`;
  const values: [string, string][] = [];
  const gitConfigArgs: string[] = [];
  for (const { name, value } of selected) {
    const key = `${scope}.${name}`;
    if (value === undefined) {
      if (LIST_SETTINGS.has(name)) throw new Error('Summary HTTP list setting has no value');
      gitConfigArgs.push('-c', key);
    } else {
      values.push([key, value]);
    }
  }
  values.push([`${scope}.followredirects`, 'false']);
  return { env: withSummaryGitConfig(env, values), gitConfigArgs };
}
