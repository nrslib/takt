import { AsyncCommand } from '../daemon/command.js';
import { buildChildProcessEnv } from '../../shared/utils/child-process-env.js';
import type { RemoteRepository } from './detect.js';
import { canUseAmbientVcsToken } from './repository-env.js';
import { normalizePublicIssueUrl } from './types.js';

export async function requestTrackingIssueApi(executable: 'gh' | 'glab', cwd: string, repository: RemoteRepository,
  endpoint: string, signal: AbortSignal, body?: object): Promise<unknown> {
  const env = buildChildProcessEnv();
  if (!canUseAmbientVcsToken(repository, executable === 'gh' ? 'github' : 'gitlab', env)) {
    throw new Error('The VCS token environment does not identify the tracking Issue host');
  }
  const args = ['api', endpoint, '--hostname', repository.webHost,
    ...(body === undefined ? [] : ['--method', 'POST', '--input', '-']),
    ...(executable === 'glab' && body !== undefined ? ['--header', 'Content-Type: application/json'] : [])];
  const result = await new AsyncCommand().run({ executable, args, cwd, env, maxOutputBytes: 2 * 1024 * 1024,
    ...(body === undefined ? {} : { input: JSON.stringify(body) }) }, { signal, timeoutMs: 30_000 });
  if (result.code !== 0 || result.truncated) throw new Error('The tracking Issue API request failed');
  return JSON.parse(Buffer.from(result.stdout).toString('utf8')) as unknown;
}

export function trackingIssueUrl(value: string, expectedHost: string, expectedSuffix: string): string {
  const url = normalizePublicIssueUrl(value);
  if (url === undefined) throw new Error('The Issue API returned an invalid URL');
  const parsed = new URL(url);
  if (parsed.host !== expectedHost || !parsed.pathname.replace(/\/$/u, '').endsWith(expectedSuffix)) {
    throw new Error('The Issue API returned a URL outside the target repository');
  }
  return url;
}
