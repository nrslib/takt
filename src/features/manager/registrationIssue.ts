import { resolveIssueRepositoryProvider } from '../../infra/git/index.js';
import { parseRemoteRepositoryUrl } from '../../infra/git/detect.js';
import { goalGitText } from '../../infra/goals/git-command.js';
import { withRepositoryAssignmentLocks } from '../../infra/conversations/assignmentLock.js';
import type { MeasureSaveWrite } from '../../infra/daemon/lock.js';
import { conversationId } from '../../infra/conversations/identity.js';
import type { RegistrationIssue, TrackingIssue } from '../../infra/goals/registration-issue-schema.js';
import type { ManagerGoalSummary } from '../../infra/goals/schema.js';
import { hasAssignedGithubAccount } from '../../shared/utils/execution-env.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitiveText.js';
import { toDisplayText, toSingleLineText } from '../../shared/utils/displayText.js';
import { withManagerGithubAccountAsync } from './githubAccount.js';
import { resolveAssignedProjectRoot, resolveCurrentManagerAssignment, type ManagerAssignmentIdentity } from './assignment.js';
import { IssueCreationUnconfirmedError } from './registrationIssueOutcome.js';

interface TrackingIssueRegistration {
  configDirectory: string;
  owner: ManagerAssignmentIdentity;
  repositoryDirectory: string;
  registrationId: string;
  summary: ManagerGoalSummary;
  registrationIssue: RegistrationIssue;
  save: (state: RegistrationIssue, measureWrite: MeasureSaveWrite) => Promise<void>;
  signal: AbortSignal;
}

export async function registerTrackingIssue(input: TrackingIssueRegistration): Promise<TrackingIssue | undefined> {
  const { configDirectory, owner, repositoryDirectory, registrationIssue, signal } = input;
  if (registrationIssue.state === 'created') return registrationIssue.issue;
  if (registrationIssue.state === 'skipped') return undefined;
  if (registrationIssue.state === 'started') throw new IssueCreationUnconfirmedError(registrationIssue);
  return withRepositoryAssignmentLocks(configDirectory, [repositoryDirectory], signal, async (measureWrite) => {
    const assignment = await resolveCurrentManagerAssignment(owner, configDirectory);
    const managerId = conversationId(owner);
    if (managerId !== conversationId(assignment)) throw new Error('The goal repository assignment changed');
    const root = await resolveAssignedProjectRoot(repositoryDirectory, assignment);
    return createTrackingIssue(input, managerId, root, measureWrite);
  }, { daemonSave: true });
}

async function createTrackingIssue(input: TrackingIssueRegistration, managerId: string, repositoryDirectory: string,
  measureWrite: MeasureSaveWrite): Promise<TrackingIssue> {
  const { configDirectory, registrationId, summary, signal, save } = input;
  const repository = parseRemoteRepositoryUrl(await goalGitText(repositoryDirectory, ['remote', 'get-url', 'origin'], signal));
  if (repository === undefined) throw new Error('The goal repository origin does not identify a VCS repository');
  const { type, provider } = resolveIssueRepositoryProvider(repositoryDirectory, repository);
  const title = Array.from(toSingleLineText(sanitizeSensitiveText(summary.objective))).slice(0, 200).join('');
  if (title.length === 0) throw new Error('The approved objective has no usable Issue title');
  const description = toDisplayText(sanitizeSensitiveText([
    summary.objective,
    section('Acceptance criteria', summary.acceptanceCriteria),
    section('Out of scope', summary.outOfScope),
    section('Compatibility', [summary.compatibility ?? 'Unconfirmed']),
    section('Constraints', summary.constraints),
  ].filter(Boolean).join('\n\n')));
  const attempt = { targetUrl: `${repository.webScheme}://${repository.webHost}/${repository.path}`, marker: `takt-goal-registration:${registrationId}` };
  const body = `${description}\n\n<!-- ${attempt.marker} -->`;
  const create = async (): Promise<{ issue: TrackingIssue } | { unconfirmed: true }> => {
    if (type === 'github' && repository.hostname !== 'github.com' && hasAssignedGithubAccount()) {
      throw new Error('The assigned GitHub account is configured for github.com');
    }
    const prepared = await provider.prepareTrackingIssue(repository, repositoryDirectory, signal);
    signal.throwIfAborted();
    // A provider response can be lost after publication. Persisting the attempt first prevents a second write.
    await save({ state: 'started', ...attempt }, measureWrite);
    try {
      signal.throwIfAborted();
      const issue = await prepared.create({ title, body });
      await save({ state: 'created', issue }, measureWrite);
      return { issue };
    } catch {
      return { unconfirmed: true };
    }
  };
  const result = await (type === 'github' ? withManagerGithubAccountAsync(configDirectory, managerId, create, signal) : create());
  if ('unconfirmed' in result) throw new IssueCreationUnconfirmedError(attempt);
  return result.issue;
}

function section(heading: string, entries: readonly string[]): string {
  return entries.length === 0 ? '' : `## ${heading}\n\n${entries.map((entry) => `- ${entry}`).join('\n')}`;
}
