import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
import { z } from 'zod';
import { executeIsolatedStructuredInternalAgent } from '../../agents/agent-usecases.js';
import type { ManagerFinalReviewConfig } from '../../core/models/config-types.js';
import { resolveConfigValue, resolveNonWorkflowProviderOptions } from '../../infra/config/index.js';
import { resolveInternalFacet } from '../../infra/config/loaders/resource-resolver.js';
import { resolveNonWorkflowProviderModel } from '../../infra/config/nonWorkflowProvider.js';
import type { FacetType } from '../../infra/config/paths.js';
import { goalAgreement } from '../../infra/goals/revision.js';
import type { Goal } from '../../infra/goals/schema.js';
import { withGoalAgreementLock } from '../../infra/goals/agreement-lock.js';
import type { PrFinalReview, PrStatus } from '../../core/workflow/system/pr-execution-context.js';
import { acceptsPrStatus, isMergeStatePending, isPreparedPrMergeable } from '../../core/workflow/system/pr-ci-policy.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitiveText.js';
import { readPrivateFileState, writePrivateFile } from '../../shared/utils/private-file.js';
import { loadTemplate } from '../../shared/prompts/index.js';
import { sliceUtf8 } from '../../shared/utils/utf8.js';

const MAX_VERIFICATION_SUMMARY_BYTES = 16 * 1024;
const DEFAULT_INSTRUCTION = 'review-merge-quality';

const decisionSchema = z.object({
  decision: z.enum(['approve', 'reject', 'uncertain']),
  reason: z.string().trim().min(1),
}).strict();

function reviewPrompt(projectDir: string, config: ManagerFinalReviewConfig): string {
  const context = { projectDir, lang: resolveConfigValue(projectDir, 'language') };
  function facet(kind: FacetType, name: string): string {
    const content = resolveInternalFacet(name, kind, context, {
      expandIncludes: true,
      ...(kind === 'instructions' && { default: { name: DEFAULT_INSTRUCTION, template: 'manager/instructions/final_review' } }),
    });
    if (!content?.trim()) throw new Error(`Missing manager final review facet: ${kind}/${name}`);
    return content.trim();
  }
  return [
    loadTemplate('manager/parts/final_review_boundary', context.lang).trim(),
    ...(config.persona ? [facet('personas', config.persona)] : []),
    ...(config.policy ?? []).map(name => facet('policies', name)),
    ...(config.knowledge ?? []).map(name => facet('knowledge', name)),
    facet('instructions', config.instruction ?? DEFAULT_INSTRUCTION),
  ].join('\n\n');
}

function verificationSubmission(goal: Goal, head: string) {
  const { completion } = goal;
  return completion?.goalSha === head ? { goalSha: completion.goalSha, summary: completion.summary } : undefined;
}

interface ReviewOptions {
  config: ManagerFinalReviewConfig;
  goalId: string;
  prNumber: number;
  projectCwd: string;
  onPreparationComment?: PrFinalReview['onPreparationComment'];
  preparedHead?: string;
  readGoal: () => Goal;
  status: () => Promise<PrStatus>;
  git: (args: string[]) => Promise<{ stdout: string }>;
  refreshTarget: () => Promise<string>;
  abortSignal?: AbortSignal;
}

export function createManagerFinalReview(options: ReviewOptions): PrFinalReview {
  const { projectCwd, goalId, prNumber, git, abortSignal } = options;

  async function observeTarget(expectedHead?: string) {
    abortSignal?.throwIfAborted();
    const head = (await git(['rev-parse', 'HEAD'])).stdout.trim();
    if ((expectedHead !== undefined && head !== expectedHead) || head !== await options.refreshTarget()) {
      throw new Error('PR head changed during manager final review');
    }
    await git(['diff', '--quiet', 'HEAD', '--']);
    const base = (await git(['merge-base', 'FETCH_HEAD', head])).stdout.trim();
    return { head, base };
  }

  async function run<T>(pr: number, expectedHead: string | undefined, publish: (head: string) => T,
    fetchStatus = options.status): Promise<T> {
    if (pr !== prNumber) throw new Error('PR number mismatch during manager final review');
    const { head, base } = await observeTarget(expectedHead);
    const goal = options.readGoal();
    const requirements = goalAgreement(goal);
    const submission = verificationSubmission(goal, head);
    if (requirements.specifications) delete requirements.specifications.quintTrace;
    const prompt = reviewPrompt(projectCwd, options.config);
    const resolved = resolveNonWorkflowProviderModel(projectCwd, 'managerFinalReview');
    if (!resolved.provider) throw new Error('Manager final review provider is not configured');
    const providerOptions = resolved.runtimeManaged ? resolved.providerOptions
      : resolveNonWorkflowProviderOptions(projectCwd, undefined, undefined, resolved.provider);
    const resolution = { provider: resolved.provider, model: resolved.model, providerOptions: providerOptions ?? {} };
    const key = createHash('sha256').update(JSON.stringify({
      goalId, prNumber, head, base, version: goal.acceptanceCriteriaVersion, requirements, prompt, resolution, submission,
    })).digest('hex');
    const path = join(projectCwd, '.takt', 'goals', goalId, 'final-review.json');
    const previous = readPrivateFileState(path);
    const saved = 'content' in previous && decisionSchema.extend({ key: z.literal(key), head: z.literal(head) })
      .safeParse(JSON.parse(previous.content.toString('utf8')));
    const approval = saved && saved.success && saved.data.decision === 'approve' ? saved.data : undefined;
    const decision = approval ?? await review();
    if (decision.decision !== 'approve') {
      throw new Error(`Manager final review (${decision.decision}): ${decision.reason}`);
    }

    if (!approval && (await observeTarget(head)).base !== base) {
      throw new Error('PR merge base changed during manager final review');
    }
    return withGoalAgreementLock(projectCwd, goalId, abortSignal, async () => {
      const status = await fetchStatus();
      if (status.headSha !== head || status.number !== pr || status.merged) {
        throw new Error('PR changed or was merged during manager final review');
      }
      if (!acceptsPrStatus(status) || isMergeStatePending(status)
        || (head === options.preparedHead && !isPreparedPrMergeable(status))) {
        throw new Error(`PR status changed during manager final review: ${JSON.stringify({
          finished: status.ci.finished, passed: status.ci.passed, mergeable: status.mergeable,
          mergeStateStatus: status.mergeStateStatus, reviewDecision: status.reviewDecision,
        })}`);
      }
      abortSignal?.throwIfAborted();
      const current = options.readGoal();
      if (current.acceptanceCriteriaVersion !== goal.acceptanceCriteriaVersion
        || !isDeepStrictEqual(goalAgreement(current), goalAgreement(goal))) {
        throw new Error('Goal agreement changed during manager final review');
      }
      if (!isDeepStrictEqual(verificationSubmission(current, head), submission)) {
        throw new Error('Goal verification evidence changed during manager final review');
      }
      if (!approval) writePrivateFile(path, JSON.stringify({ key, head, ...decision }));
      return publish(head);
    });

    async function review() {
      const diff = (await git(['diff', '--no-ext-diff', '--no-textconv', base, head, '--'])).stdout;
      let verificationEvidence: { goalSha: string; summary: string; truncated: boolean } | undefined;
      if (submission !== undefined) {
        const { content: summary, truncated } = sliceUtf8(sanitizeSensitiveText(submission.summary), 0, MAX_VERIFICATION_SUMMARY_BYTES);
        verificationEvidence = { goalSha: submission.goalSha, summary, truncated };
      }
      const response = await executeIsolatedStructuredInternalAgent(
        prompt, JSON.stringify({ requirements, diff, verificationEvidence }), z.toJSONSchema(decisionSchema),
        { cwd: projectCwd, projectCwd, agentName: 'manager-final-review', resolution, abortSignal },
      );
      abortSignal?.throwIfAborted();
      const result = decisionSchema.safeParse(response.structuredOutput);
      if (response.error !== undefined) throw new Error(`Manager final review failed: ${sanitizeSensitiveText(response.error)}`);
      if (response.status !== 'done' || !result.success) {
        throw new Error('Manager final review returned an invalid decision');
      }
      return { decision: result.data.decision, reason: sanitizeSensitiveText(result.data.reason) };
    }
  }
  return { onPreparationComment: options.onPreparationComment, run };
}
