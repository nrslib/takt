import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import { executeAgent } from '../../agents/agent-usecases.js';
import type { ManagerFinalReviewConfig } from '../../core/models/config-types.js';
import { resolveConfigValue, resolveNonWorkflowProviderOptions } from '../../infra/config/index.js';
import { resolveFacetByNameWithSource, resolveRefToContent } from '../../infra/config/loaders/resource-resolver.js';
import type { FacetType } from '../../infra/config/paths.js';
import { readPrivateFile, writePrivateFile } from '../../infra/daemon/privateFile.js';
import { GoalStore } from '../../infra/goals/store.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitiveText.js';
import { resolveAssistantProviderModel } from '../interactive/assistantConfig.js';

const decisionSchema = z.object({
  decision: z.enum(['approve', 'reject', 'uncertain']),
  reason: z.string().trim().min(1),
}).strict();

function reviewPrompt(projectDir: string, config: ManagerFinalReviewConfig): string {
  const context = { projectDir, lang: resolveConfigValue(projectDir, 'language') };
  function facet(kind: FacetType, name: string): string {
    const source = resolveFacetByNameWithSource(name, kind, context);
    const content = source && resolveRefToContent(name, { [name]: source }, projectDir, kind, context);
    if (!content?.trim()) throw new Error(`Missing manager final review facet: ${kind}/${name}`);
    return content.trim();
  }
  return [
    ...(config.persona ? [facet('personas', config.persona)] : []),
    ...(config.policy ?? []).map(name => facet('policies', name)),
    ...(config.knowledge ?? []).map(name => facet('knowledge', name)),
    facet('instructions', config.instruction ?? 'review-merge-quality'),
  ].join('\n\n');
}

interface ReviewOptions {
  config: ManagerFinalReviewConfig;
  goalId: string;
  prNumber: number;
  cwd: string;
  projectCwd: string;
  baseRef: string;
  git: (args: string[]) => Promise<{ stdout: string }>;
  remoteHead: () => Promise<string>;
  abortSignal?: AbortSignal;
}

export function createManagerFinalReview(options: ReviewOptions) {
  const { projectCwd, cwd, goalId, prNumber, git, abortSignal } = options;
  async function verifyHead(expectedHead?: string) {
    abortSignal?.throwIfAborted();
    const head = (await git(['rev-parse', 'HEAD'])).stdout.trim();
    if ((expectedHead !== undefined && head !== expectedHead) || head !== await options.remoteHead()) {
      throw new Error('PR head changed during manager final review');
    }
    await git(['diff', '--quiet', 'HEAD', '--']);
    return head;
  }

  return async (pr: number, expectedHead?: string): Promise<string> => {
    if (pr !== prNumber) throw new Error('PR number mismatch during manager final review');
    const head = await verifyHead(expectedHead);
    const base = (await git(['rev-parse', '--verify', `${options.baseRef}^{commit}`])).stdout.trim();
    const { objective, acceptanceCriteria, constraints, outOfScope } = await new GoalStore(projectCwd).get(goalId);
    const requirements = { objective, acceptanceCriteria, constraints, outOfScope };
    const prompt = reviewPrompt(projectCwd, options.config);
    const resolved = resolveAssistantProviderModel(projectCwd, undefined, 'managerFinalReview');
    if (!resolved.provider) throw new Error('Manager final review provider is not configured');
    const execution = {
      provider: resolved.provider, model: resolved.model, permissionMode: 'readonly' as const,
      providerOptions: resolved.runtimeManaged ? resolved.providerOptions
        : resolveNonWorkflowProviderOptions(projectCwd, undefined, undefined, resolved.provider),
    };
    const key = createHash('sha256').update(JSON.stringify({
      goalId, prNumber, head, base, requirements, prompt, execution,
    })).digest('hex');
    const path = join(projectCwd, '.takt', 'goals', goalId, 'final-review.json');
    const previous = await readPrivateFile(path, 1024 * 1024);
    if (previous) {
      const saved = decisionSchema.extend({ key: z.literal(key), head: z.literal(head) })
        .safeParse(JSON.parse(previous.toString('utf8')));
      if (saved.success && saved.data.decision === 'approve') return head;
    }

    const diff = (await git(['diff', '--no-ext-diff', '--no-textconv', `${base}...${head}`, '--'])).stdout;
    const response = await executeAgent(undefined, JSON.stringify({ requirements, diff }), {
      cwd, projectCwd, internalAgentName: 'manager-final-review', internalSystemPrompt: prompt,
      resolvedExecution: execution, allowedTools: ['Read', 'Glob', 'Grep'], abortSignal,
      outputSchema: z.toJSONSchema(decisionSchema),
    });
    abortSignal?.throwIfAborted();
    const result = decisionSchema.safeParse(response.structuredOutput);
    if (response.status !== 'done' || response.error !== undefined || !result.success) {
      throw new Error('Manager final review returned no valid decision');
    }
    await verifyHead(head);
    const { decision } = result.data;
    const reason = sanitizeSensitiveText(result.data.reason);
    await writePrivateFile(path, JSON.stringify({ key, head, decision, reason }), abortSignal);
    if (decision !== 'approve') throw new Error(`Manager final review (${decision}): ${reason}`);
    return head;
  };
}
