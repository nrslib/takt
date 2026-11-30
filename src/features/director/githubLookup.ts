import { z } from 'zod/v4';
import { conversationId } from '../../infra/conversations/identity.js';
import { getOriginRemoteUrl, parseRemoteRepositoryUrl } from '../../infra/git/detect.js';
import { runPrCommand } from '../../infra/github/pr-command.js';
import { fetchPrStatus } from '../../infra/github/pr-status.js';
import { parseGitHubPullRequestTarget } from '../../infra/github/pull-request-target.js';
import { listDirectorManagers } from './managers.js';

const GITHUB_LOOKUP_TIMEOUT_MS = 10_000;

export const githubLookupInput = z.object({
  url: z.url().describe('The GitHub.com Issue or pull request URL.'),
  view: z.enum(['details', 'reviews', 'ci']).optional().describe('Reviews and CI apply to pull requests. Default: details.'),
}).strict();

const record = z.object({ number: z.number().int().safe().positive(), url: z.url() }).passthrough();

function githubTarget(input: string) {
  const url = new URL(input);
  const match = /^\/([A-Za-z0-9-]+\/[A-Za-z0-9_.-]+)\/(issues|pull)\/(\d+)\/?$/u.exec(url.pathname);
  if (url.origin !== 'https://github.com' || url.username !== '' || url.password !== '' || match === null) {
    throw new Error('Expected a GitHub.com Issue or pull request URL');
  }
  const [, repository, kind, itemNumber] = match;
  const number = Number(itemNumber);
  if (!Number.isSafeInteger(number) || number < 1) throw new Error('Invalid GitHub item number');
  return { repository: repository!.toLowerCase(), kind, number, url: `${url.origin}/${repository}/${kind}/${number}` };
}

export async function readUnassignedGitHubItem(configDirectory: string, input: z.infer<typeof githubLookupInput>, signal: AbortSignal) {
  const target = githubTarget(input.url);
  const view = input.view ?? 'details';
  if (target.kind === 'issues' && view !== 'details') throw new Error('Reviews and CI require a pull request URL');
  signal.throwIfAborted();
  const { managers, errors } = await listDirectorManagers(configDirectory);
  const managerIds = managers.filter((manager) => manager.repositoryDirectories.some((directory) => {
    const origin = getOriginRemoteUrl(directory);
    if (origin === undefined) return false;
    const remote = parseRemoteRepositoryUrl(origin);
    return remote !== undefined && (remote.hostname === 'github.com' || remote.hostname === 'ssh.github.com')
      && remote.path.toLowerCase() === target.repository;
  })).map((manager) => conversationId(manager));
  if (managerIds.length > 0) return { kind: 'assigned', managerIds };
  if (errors.length > 0) throw new Error('Could not verify all manager assignments. Check the manager list');

  const query = { signal: AbortSignal.any([signal, AbortSignal.timeout(GITHUB_LOOKUP_TIMEOUT_MS)]) };
  if (view === 'ci') {
    const result = await fetchPrStatus(target.number, configDirectory, query, parseGitHubPullRequestTarget(target.url));
    return { kind: 'ci', url: target.url, result };
  }
  const command = target.kind === 'issues' ? 'issue' : 'pr';
  const fields = view === 'reviews' ? 'number,url,headRefOid,reviewDecision,latestReviews'
    : command === 'issue' ? 'number,url,title,state,body,labels' : 'number,url,title,state,body,headRefOid,baseRefName,isDraft';
  const result = record.parse(JSON.parse(await runPrCommand([command, 'view', target.url, '--json', fields], configDirectory, query)));
  const actual = githubTarget(result.url);
  if (actual.repository !== target.repository || actual.kind !== target.kind || actual.number !== target.number || result.number !== target.number) {
    throw new Error('GitHub returned a different item than the requested target');
  }
  return { kind: view === 'reviews' ? view : command, result };
}
