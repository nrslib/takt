import { z } from 'zod/v4';
import type { RemoteRepository } from '../git/detect.js';
import type { PreparedTrackingIssue } from '../git/types.js';
import { requestTrackingIssueApi, trackingIssueUrl } from '../git/tracking-issue-api.js';

const targetQuery = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name, followRenames: false) { id nameWithOwner url hasIssuesEnabled }
}`;
const createMutation = `mutation($input: CreateIssueInput!) {
  createIssue(input: $input) { issue { number url repository { id } } }
}`;
const targetResult = z.object({ data: z.object({ repository: z.object({
  id: z.string().min(1), nameWithOwner: z.string(), url: z.url(), hasIssuesEnabled: z.boolean(),
}).nullable() }) });
const issueResult = z.object({ data: z.object({ createIssue: z.object({ issue: z.object({
  number: z.number().int().positive(), url: z.string(), repository: z.object({ id: z.string() }),
}) }) }) });

export async function prepareTrackingIssue(repository: RemoteRepository, cwd: string, signal: AbortSignal): Promise<PreparedTrackingIssue> {
  if (repository.webHost.includes(':')) throw new Error('GitHub CLI tracking Issues do not support non-default ports or IPv6 literals');
  const [owner, name, extra] = repository.path.split('/');
  if (owner === undefined || name === undefined || extra !== undefined) throw new Error('Invalid GitHub repository origin');
  const query = (body: object) => requestTrackingIssueApi('gh', cwd, repository, 'graphql', signal, body);
  const { data } = targetResult.parse(await query({ query: targetQuery, variables: { owner, name } }));
  const target = data.repository;
  if (target === null || target.nameWithOwner.toLowerCase() !== repository.path.toLowerCase()
    || new URL(target.url).host !== repository.webHost) throw new Error('The exact GitHub repository could not be verified');
  if (!target.hasIssuesEnabled) throw new Error('Issues are disabled for the target GitHub repository');

  return { async create({ title, body }) {
    const result = issueResult.parse(await query({ query: createMutation, variables: { input: { repositoryId: target.id, title, body } } }));
    const issue = result.data.createIssue.issue;
    if (issue.repository.id !== target.id) throw new Error('The returned Issue belongs to another repository');
    return { number: issue.number, url: trackingIssueUrl(issue.url, repository.webHost, `/issues/${issue.number}`) };
  } };
}
