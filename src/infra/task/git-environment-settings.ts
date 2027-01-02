import { devNull } from 'node:os';
import { buildChildProcessEnv } from '../../shared/utils/child-process-env.js';
import { GITHUB_ACCOUNT_GIT_CONFIG } from '../../shared/utils/github-account-git.js';
import { hasAssignedGithubAccount } from '../../shared/utils/execution-env.js';

export const FILTER_CONFIG_ARGS = ['config', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|smudge|process|required)$'];
export const GIT_TRACE2_DISABLED = {
  GIT_TRACE2: '0',
  GIT_TRACE2_PERF: '0',
  GIT_TRACE2_EVENT: '0',
};
const assignedGithubAccountEnvironments = new WeakSet<NodeJS.ProcessEnv>();

const VCS_TOKEN_KEYS = new Set([
  'GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'TAKT_REMOTE_GIT_TOKEN',
]);

export function createGitEnvironment(preserveIndex: boolean, useRepositoryCredentials = false): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {
    ...(useRepositoryCredentials
      ? buildChildProcessEnv(process.env, { executionEnvironmentSnapshot: {} })
      : buildChildProcessEnv()),
    GIT_LITERAL_PATHSPECS: '1',
  };
  if (!useRepositoryCredentials && hasAssignedGithubAccount()) assignedGithubAccountEnvironments.add(environment);
  for (const key of Object.keys(environment)) {
    const normalizedKey = key.toUpperCase();
    if ((useRepositoryCredentials && VCS_TOKEN_KEYS.has(normalizedKey))
      || normalizedKey === 'GIT_CONFIG'
      || normalizedKey === 'GIT_CONFIG_COUNT'
      || normalizedKey === 'GIT_CONFIG_PARAMETERS'
      || normalizedKey.startsWith('GIT_CONFIG_KEY_')
      || normalizedKey.startsWith('GIT_CONFIG_VALUE_')) {
      delete environment[key];
    }
  }
  delete environment.GIT_GLOB_PATHSPECS;
  delete environment.GIT_NOGLOB_PATHSPECS;
  delete environment.GIT_ICASE_PATHSPECS;
  delete environment.GIT_DIR;
  delete environment.GIT_WORK_TREE;
  delete environment.GIT_COMMON_DIR;
  if (!preserveIndex) delete environment.GIT_INDEX_FILE;
  return environment;
}

export function parseFilterConfigNames(stdout: string): string[] {
  const names = stdout.trim().split('\n').filter(Boolean);
  // Git normalizes section/variable names, but filter subsections are case-sensitive.
  return [...new Set(names)];
}

export function configureSafeGitEnvironment(
  environment: NodeJS.ProcessEnv,
  options: { readonly allowGitHooks?: boolean; readonly filterNames: string[]; readonly review: boolean },
): NodeJS.ProcessEnv {
  const entries: Array<readonly [string, string]> = [];
  if (!options.allowGitHooks) entries.push(['core.hooksPath', devNull]);
  if (options.review) entries.push(['core.fsmonitor', 'false'], ['submodule.recurse', 'false'], ['diff.ignoreSubmodules', 'dirty']);
  entries.push(...options.filterNames.map(name => [name, name.toLowerCase().endsWith('.required') ? 'false' : ''] as const));
  if (assignedGithubAccountEnvironments.has(environment)) entries.push(...GITHUB_ACCOUNT_GIT_CONFIG);
  if (entries.length === 0) return environment;
  environment.GIT_CONFIG_COUNT = String(entries.length);
  entries.forEach(([key, value], index) => {
    environment[`GIT_CONFIG_KEY_${index}`] = key;
    environment[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return environment;
}
