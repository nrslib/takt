import { execFile } from 'node:child_process';
import { configureSafeGitEnvironment, createGitEnvironment, FILTER_CONFIG_ARGS, GIT_TRACE2_DISABLED, parseFilterConfigNames } from './git-environment-settings.js';
import { remoteGitCredentialHelper } from './git-credential-helper.js';

interface SafeGitEnvironmentOptions {
  readonly allowGitHooks?: boolean;
  readonly allowGitFilters?: boolean;
  readonly useRepositoryCredentials?: boolean;
  readonly disableTrace2?: boolean;
}

export async function buildSafeGitEnvironment(
  cwd: string,
  options: SafeGitEnvironmentOptions,
  signal?: AbortSignal,
): Promise<NodeJS.ProcessEnv> {
  const environment = createGitEnvironment(false, options.useRepositoryCredentials);
  if (options.disableTrace2) Object.assign(environment, GIT_TRACE2_DISABLED);
  const filterNames = options.allowGitFilters ? [] : await getFilterConfigNames(cwd, environment, signal);
  configureSafeGitEnvironment(environment, { allowGitHooks: options.allowGitHooks, filterNames, review: false });

  if (environment.TAKT_REMOTE_GIT_TOKEN !== undefined && environment.TAKT_REMOTE_GIT_ORIGIN !== undefined) {
    const configCount = Number(environment.GIT_CONFIG_COUNT ?? '0');
    const credentialConfig: Array<readonly [string, string]> = [
      ['credential.helper', ''],
      ['credential.helper', remoteGitCredentialHelper()],
    ];
    environment.GIT_TERMINAL_PROMPT = '0';
    environment.GIT_CONFIG_COUNT = String(configCount + credentialConfig.length);
    credentialConfig.forEach(([key, value], index) => {
      const entryIndex = configCount + index;
      environment[`GIT_CONFIG_KEY_${entryIndex}`] = key;
      environment[`GIT_CONFIG_VALUE_${entryIndex}`] = value;
    });
  }
  return environment;
}

async function getFilterConfigNames(
  cwd: string,
  environment: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<string[]> {
  try {
    const stdout = await readGitConfigNames(cwd, environment, signal);
    return parseFilterConfigNames(stdout);
  } catch (error) {
    if (isNoMatchingGitConfig(error)) return [];
    throw error;
  }
}

function readGitConfigNames(cwd: string, environment: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      FILTER_CONFIG_ARGS,
      { cwd, encoding: 'utf-8', env: environment, signal },
      (error, stdout) => {
        if (error !== null) reject(error);
        else resolve(stdout);
      },
    );
  });
}

function isNoMatchingGitConfig(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 1;
}
