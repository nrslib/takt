import type { GlobalConfig } from '../../core/models/config-types.js';
import type { RemoteCredentialsConfig } from '../../core/models/daemon-config-schema.js';
import { envVarNameFromPath } from '../../infra/config/env/config-env-overrides.js';

import { createAsyncCredentialFileResolver, PROVIDER_CREDENTIAL_FIELDS } from '../../infra/config/credentials.js';

/** Resolve only the explicitly configured references; task text never enters this function. */
export async function resolveRemoteCredentials(config: RemoteCredentialsConfig | undefined, environment: NodeJS.ProcessEnv,
  fileDirectories?: { global: string; project: string },
): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  const fileValue = fileDirectories === undefined ? undefined : createAsyncCredentialFileResolver(fileDirectories.global, fileDirectories.project);
  const resolve = async (reference: string, slot: readonly string[]): Promise<string> => {
    const name = reference.slice(2, -1);
    const fromEnv = Object.hasOwn(environment, name) ? environment[name] : undefined;
    const value = fromEnv || await fileValue?.(['daemon', 'remote_worker', 'credentials', ...slot]);
    if (!value || Buffer.byteLength(value, 'utf8') > 8192) throw new Error(`Remote credential environment variable is missing or too large: ${name}`);
    return value;
  };
  if (config?.git !== undefined) result.TAKT_REMOTE_GIT_TOKEN = await resolve(config.git, ['git']);
  if (config?.gh !== undefined) result.GH_TOKEN = result.GITHUB_TOKEN = await resolve(config.gh, ['gh']);
  for (const [provider, mapping] of Object.entries(PROVIDER_CREDENTIAL_FIELDS)) {
    const reference = config?.providers?.[provider as keyof typeof PROVIDER_CREDENTIAL_FIELDS];
    if (reference !== undefined) {
      const value = await resolve(reference, ['providers', provider]);
      result[mapping[2]] = value;
      result[envVarNameFromPath(mapping[0])] = value;
    }
  }
  return result;
}

export function remoteCredentialConfigOverrides(environment: NodeJS.ProcessEnv): Partial<GlobalConfig> {
  const result: Record<string, string> = {};
  const names = new Set<string>(JSON.parse(environment.TAKT_REMOTE_CREDENTIAL_NAMES ?? '[]') as string[]);
  for (const [, key, variable] of Object.values(PROVIDER_CREDENTIAL_FIELDS)) {
    if (names.has(variable) && environment[variable] !== undefined) result[key] = environment[variable];
  }
  return result;
}
