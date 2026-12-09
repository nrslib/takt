import { z } from 'zod/v4';
import type { RemoteRepository } from '../git/detect.js';
import type { PreparedTrackingIssue } from '../git/types.js';
import { requestTrackingIssueApi, trackingIssueUrl } from '../git/tracking-issue-api.js';

const targetResult = z.object({
  id: z.number().int().positive(), path_with_namespace: z.string(), web_url: z.url(), issues_enabled: z.boolean().optional(),
});
const issueResult = z.object({ project_id: z.number().int().positive(), iid: z.number().int().positive(), web_url: z.string() });

export async function prepareTrackingIssue(repository: RemoteRepository, cwd: string, signal: AbortSignal): Promise<PreparedTrackingIssue> {
  const request = (path: string, body?: object) => requestTrackingIssueApi('glab', cwd, repository.webHost, path, signal, body);
  const target = targetResult.parse(await request(`projects/${encodeURIComponent(repository.path)}`));
  if (target.path_with_namespace !== repository.path || new URL(target.web_url).host !== repository.webHost) {
    throw new Error('The exact GitLab project could not be verified');
  }
  if (target.issues_enabled === false) throw new Error('Issues are disabled for the target GitLab project');

  return { async create({ title, body }) {
    // GitLab parses quick actions in descriptions as write operations.
    const description = body.replace(/^([\t ]*)\//gmu, '$1\\/');
    const issue = issueResult.parse(await request(`projects/${target.id}/issues`, { title, description }));
    if (issue.project_id !== target.id) throw new Error('The returned Issue belongs to another project');
    return { number: issue.iid, url: trackingIssueUrl(issue.web_url, repository.webHost, `/-/issues/${issue.iid}`) };
  } };
}
