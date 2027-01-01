import { aborted } from 'node:util';
import { z } from 'zod';
import { executeIsolatedStructuredInternalAgent } from '../../agents/agent-usecases.js';
import { observeSteps, type CompletedStep, type StepReportEvidenceReader, type StepReportExecution, type StepSource } from '../../core/workflow/step-completion.js';
import { resolveConfigValue, resolveNonWorkflowProviderOptions } from '../../infra/config/index.js';
import { getGlobalConfigDir, getProjectConfigDir } from '../../infra/config/paths.js';
import { resolveInvocationRuntimeProviderFileWithOrigins } from '../../infra/config/runtime-provider/invocation.js';
import { resolveFacetByNameWithSource, resolveRefToContent } from '../../infra/config/loaders/resource-resolver.js';
import { GoalStore } from '../../infra/goals/store.js';
import { appendGoalWorkLog } from '../../infra/goals/workLog.js';
import type { TaskExecutionOwnershipAssertion } from '../../infra/task/taskExecutionOwnership.js';
import { LiveInterventionClosedError, type LiveInterventionFileStore } from '../../infra/workflow/live-intervention-store.js';
import { createLogger } from '../../shared/utils/debug.js';
import { safeExternalErrorMessage } from '../../shared/utils/safeExternalErrorMessage.js';
import type { StepReportEvidence } from '../../core/workflow/report-execution-store.js';
import { truncateUtf8 } from '../../shared/utils/utf8.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitiveText.js';
import { resolveAssistantProviderModel } from '../interactive/assistantConfig.js';

const log = createLogger('manager-step-review');
const FINISH_TIMEOUT_MS = 15_000;
const WARNING_RESERVE_MS = 1_000;
const MAX_REPORT_GROUPS = 4;
const REPORT_EXCERPT_BUDGET = 48 * 1024;
// Even after JSON escaping, 32 names of 512 characters fit in a 128 KiB work log entry.
const NAMES_PER_WARNING = 32;
const decisionSchema = z.object({
  decision: z.enum(['continue', 'correct', 'resolved']),
  evidence: z.string().trim().max(2048),
  correction: z.string().trim().max(2048),
}).strict();

interface ReviewOptions {
  projectCwd: string;
  goalId: string;
  task: string;
  signal: AbortSignal;
  live: LiveInterventionFileStore;
  assertExecutionCurrent: TaskExecutionOwnershipAssertion;
  warn(message: string): void;
}

function reviewInstruction(cwd: string): string {
  const context = { projectDir: cwd, lang: resolveConfigValue(cwd, 'language') };
  const name = 'manager-step-review';
  const source = resolveFacetByNameWithSource(name, 'instructions', context);
  const text = source && resolveRefToContent(name, { [name]: source }, cwd, 'instructions', context);
  if (!text?.trim()) throw new Error('Missing Manager step review instruction');
  return text.trim();
}

function resolveReview(cwd: string) {
  const { runtimeFile } = resolveInvocationRuntimeProviderFileWithOrigins({
    globalConfigDir: getGlobalConfigDir(), projectConfigDir: getProjectConfigDir(cwd),
  });
  const prompt = runtimeFile?.manager?.prompt.event['step-end'] ?? reviewInstruction(cwd);
  const resolved = resolveAssistantProviderModel(cwd);
  if (!resolved.provider) throw new Error('Manager provider is not configured');
  const providerOptions = resolved.runtimeManaged ? resolved.providerOptions
    : resolveNonWorkflowProviderOptions(cwd, undefined, undefined, resolved.provider);
  return { prompt, resolution: { provider: resolved.provider, model: resolved.model, providerOptions: providerOptions ?? {} } };
}

type WarningContext = Pick<ReviewOptions, 'projectCwd' | 'goalId' | 'signal' | 'assertExecutionCurrent'> & { runSlug: string };

export function createStepReviewWarningRecorder(context: WarningContext) {
  const { projectCwd, goalId, runSlug, assertExecutionCurrent } = context;
  return async (message: string, deadline = AbortSignal.timeout(5_000)) => {
    const signal = AbortSignal.any([context.signal, deadline]);
    await new GoalStore(projectCwd).update(goalId,
      goal => appendGoalWorkLog(goal, { summary: `[warning] ${runSlug}: ${message}` }),
      undefined, undefined, { signal, beforePublish: assertExecutionCurrent }).catch(error => {
      log.warn('Unable to save step review warning', { error: safeExternalErrorMessage(error) });
    });
  };
}

export function bindManagerStepReview(engine: StepSource, options: ReviewOptions & { runSlug: string }): () => Promise<void> {
  const record = createStepReviewWarningRecorder(options);
  const review = createManagerStepReview(options, (message, deadline) => {
    options.warn(message);
    return record(message, deadline);
  }, engine.enableReportReviewEvidence?.());
  const detach = observeSteps(engine, review.accept, true);
  return () => {
    detach();
    return review.finish();
  };
}

export function createManagerStepReview(
  options: ReviewOptions,
  onJudgmentFailure: (message: string, deadline: AbortSignal) => Promise<void>,
  readEvidence?: StepReportEvidenceReader,
) {
  const { projectCwd, goalId, live, task, assertExecutionCurrent, warn } = options;
  const goals = new GoalStore(projectCwd);
  const stop = new AbortController();
  const endJudgments = new AbortController();
  const signal = AbortSignal.any([options.signal, stop.signal]);
  type PendingStep = { step: CompletedStep; execution?: StepReportExecution };
  const pending: PendingStep[] = [];
  let active: Promise<void> | undefined;
  let config: ReturnType<typeof resolveReview> | undefined;
  let concern: z.infer<typeof decisionSchema> | undefined;
  let lastCorrection: string | undefined;

  async function review() {
    const completions = pending.splice(0);
    const steps = completions.map(({ step }) => step);
    assertExecutionCurrent();
    const goal = goals.getSync(goalId);
    if (goal.executionStatus !== 'active' || goal.status === 'completed') return;
    const { objective, outOfScope, acceptanceCriteria, constraints } = goal;
    const agreement = { objective, outOfScope, acceptanceCriteria, constraints, compatibility: goal.compatibility };
    const before = live.read();
    config ??= resolveReview(projectCwd);
    const abortSignal = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
    const isCurrentGoal = (current: typeof goal) => current.executionStatus === 'active'
      && current.status === goal.status && current.acceptanceCriteriaVersion === goal.acceptanceCriteriaVersion;
    const checkGoal = (current: typeof goal) => {
      abortSignal.throwIfAborted();
      assertExecutionCurrent();
      if (!isCurrentGoal(current)) throw new Error('Step review superseded');
    };
    const { prompt, resolution } = config;
    const reportGroups: { stepIndex: number; evidence: StepReportEvidence }[] = [];
    let skippedReportCompletions = 0;
    if (readEvidence !== undefined) {
      // The asynchronous drain starts after any parallel branch has finalized its report execution.
      for (let stepIndex = completions.length - 1; stepIndex >= 0; stepIndex--) {
        const { execution } = completions[stepIndex]!;
        if (execution === undefined) continue;
        if (reportGroups.length >= MAX_REPORT_GROUPS) {
          skippedReportCompletions++;
          continue;
        }
        try {
          const evidence = readEvidence(execution);
          if (evidence !== undefined) reportGroups.push({ stepIndex, evidence });
        } catch (error) {
          log.warn('Manager step review report evidence unavailable', { error: safeExternalErrorMessage(error) });
        }
      }
    }
    const reportCount = reportGroups.reduce((count, { evidence }) => count
      + evidence.reportsAtCompletion.length + evidence.reportsAtPreviousCompletion.length + evidence.declaredInputs.length, 0);
    const excerptLimit = Math.floor(REPORT_EXCERPT_BUDGET / Math.max(reportCount, 1));
    const limit = (reports: StepReportEvidence['reportsAtCompletion']) => reports.map(report => {
      const excerpt = truncateUtf8(report.excerpt, excerptLimit).value;
      return { ...report, excerpt, truncated: report.truncated || excerpt !== report.excerpt };
    });
    const reports = reportGroups.reverse().map(({ stepIndex, evidence }) => ({
      stepIndex,
      evidence: {
        reportsAtCompletion: limit(evidence.reportsAtCompletion),
        reportsAtPreviousCompletion: limit(evidence.reportsAtPreviousCompletion),
        declaredInputs: limit(evidence.declaredInputs),
      },
    }));
    const input = JSON.stringify({
      agreement, task, steps, ...(reports.length === 0 ? {} : { reports }),
      ...(skippedReportCompletions === 0 ? {} : { skippedReportCompletions }),
      concern, lastCorrection, latestInstruction: before.instructions.at(-1)?.content,
    });
    const judgeSignal = AbortSignal.any([abortSignal, endJudgments.signal]);
    const judge = async () => {
      judgeSignal.throwIfAborted();
      const result = await Promise.race([
        executeIsolatedStructuredInternalAgent(prompt, input, z.toJSONSchema(decisionSchema), {
          cwd: projectCwd, projectCwd, agentName: 'manager-step-review', resolution, abortSignal: judgeSignal,
        }),
        aborted(judgeSignal, steps),
      ]);
      judgeSignal.throwIfAborted();
      if (!result || result.error !== undefined || result.status !== 'done') throw new Error('Manager step review failed');
      return decisionSchema.parse(result.structuredOutput);
    };
    let decision = await judge().catch(() => undefined);
    if (!decision && !judgeSignal.aborted) {
      assertExecutionCurrent();
      if (isCurrentGoal(goals.getSync(goalId)) && live.read().issuedTotal === before.issuedTotal) {
        decision = await judge().catch(() => undefined);
      }
    }
    if (!decision) {
      if (!signal.aborted) {
        if (endJudgments.signal.aborted) steps.push(...pending.splice(0).map(({ step }) => step));
        const reason = judgeSignal.aborted ? 'timed out' : 'failed';
        const deadline = AbortSignal.any([stop.signal, AbortSignal.timeout(FINISH_TIMEOUT_MS)]);
        for (let i = 0; i < steps.length && !deadline.aborted && !signal.aborted; i += NAMES_PER_WARNING) {
          const names = steps.slice(i, i + NAMES_PER_WARNING).map(step => sanitizeSensitiveText(step.name));
          await onJudgmentFailure(`Manager step review ${reason}: ${JSON.stringify(names)}`, deadline);
        }
      }
      return;
    }
    if (decision.decision !== 'correct') {
      if (decision.decision === 'resolved') {
        if (!lastCorrection || !decision.evidence || decision.correction) throw new Error('Missing evidence of resolution');
        lastCorrection = undefined;
      }
      concern = undefined;
      return;
    }
    if (!decision.evidence || !decision.correction) throw new Error('Missing step review evidence or correction');
    if (pending.length) {
      concern = decision;
      return;
    }
    concern = undefined;
    if (lastCorrection === decision.correction) return;

    const checkCurrent = () => {
      checkGoal(goals.getSync(goalId));
      const state = live.read();
      if (pending.length || state.issuedTotal !== before.issuedTotal) {
        throw new Error('Step review superseded');
      }
      return state;
    };
    const state = checkCurrent();
    const summary = sanitizeSensitiveText(`[${steps.at(-1)!.name}] ${decision.evidence}\n${decision.correction}`);
    let issuedId: number | undefined;
    if (!closed && state.terminalStatus === undefined) {
      try {
        issuedId = await live.issue(summary, undefined, () => {
          checkCurrent();
          if (closed) throw new LiveInterventionClosedError();
        });
      } catch (error) {
        if (!(error instanceof LiveInterventionClosedError)) throw error;
        checkCurrent();
      }
    }
    lastCorrection = decision.correction;
    // A committed instruction remains history after cancellation or reassignment.
    const recordingSignal = issuedId === undefined ? abortSignal
      : AbortSignal.any([stop.signal, AbortSignal.timeout(FINISH_TIMEOUT_MS)]);
    await goals.update(goalId, current => {
      if (issuedId === undefined) checkGoal(current);
      const record = issuedId === undefined ? summary : `[agreement v${goal.acceptanceCriteriaVersion}, instruction #${issuedId}] ${summary}`;
      return appendGoalWorkLog(current, { summary: record });
    }, undefined, undefined, {
      signal: recordingSignal,
      beforePublish: issuedId === undefined ? () => checkGoal(goals.getSync(goalId)) : undefined,
    });
  }

  async function drain() {
    while (pending.length && !signal.aborted) {
      try {
        await review();
      } catch (error) {
        if (signal.aborted) break;
        log.warn('Manager step review failed or was superseded', { error: safeExternalErrorMessage(error) });
        warn('Manager step review failed or was superseded');
      }
    }
    active = undefined;
  }

  let closed = false;
  function accept(step: CompletedStep, execution?: StepReportExecution) {
    if (closed || signal.aborted) return;
    pending.push({ step, execution });
    active ??= Promise.resolve().then(drain);
  }
  async function finish() {
    closed = true;
    if (!active) return;
    const endChecks = setTimeout(() => endJudgments.abort(), FINISH_TIMEOUT_MS - WARNING_RESERVE_MS);
    const deadline = setTimeout(() => stop.abort(), FINISH_TIMEOUT_MS);
    try {
      await Promise.race([active, aborted(stop.signal, pending)]);
      if (stop.signal.aborted) warn('Manager step review timed out at run completion');
    } finally {
      clearTimeout(endChecks);
      clearTimeout(deadline);
    }
  }
  return { accept, finish };
}
