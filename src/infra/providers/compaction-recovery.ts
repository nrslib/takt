import { loadTemplate } from '../../shared/prompts/index.js';
import type { AgentSetup, ProviderAgent } from './types.js';

/** A recovery must never silently start another session when its resume ID is missing. */
export function resumeCompactedSession(persona: string, call: ProviderAgent['call']): NonNullable<ProviderAgent['recoverFromCompaction']> {
  return async (prompt, options) => {
    if (options.sessionId !== undefined) return call(prompt, options);
    const error = 'Cannot recover from compaction without a session ID';
    options.onStream?.({ type: 'result', data: { result: error, error, success: false, sessionId: '', failureCategory: 'provider_error' } });
    return { persona, status: 'error', content: error, error, failureCategory: 'provider_error', timestamp: new Date() };
  };
}


const assessmentSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['decision'],
  properties: { decision: { type: 'string', enum: ['complete', 'needs_recovery'] } },
};

export function createCompactionAssessor(
  assignment: AgentSetup,
  setupIsolated: (config: AgentSetup) => ProviderAgent,
): NonNullable<ProviderAgent['assessCompactedResponse']> {
  return async (instruction, response, options) => {
    const assessor = setupIsolated({
      name: 'compaction-completion-assessor',
      systemPrompt: loadTemplate('compaction_assessment', options.language ?? 'en'),
    });
    const evidence = JSON.stringify({
      currentAssignment: options.compactionAssignment ?? assignment.name,
      currentInstructions: assignment.systemPrompt ?? null,
      currentRequest: instruction,
      permissionMode: options.permissionMode ?? null,
      edit: options.edit ?? null,
      candidateResponse: response.content,
      ...(response.structuredOutput === undefined ? {} : { candidateStructuredOutput: response.structuredOutput }),
    }).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e').replaceAll('&', '\\u0026');
    const assessment = await assessor.call(evidence, {
      cwd: options.cwd,
      ...(options.projectCwd === undefined ? {} : { projectCwd: options.projectCwd }),
      model: options.model,
      allowDefaultModel: options.allowDefaultModel,
      contextWindow: options.contextWindow,
      providerOptions: options.providerOptions,
      openaiApiKey: options.openaiApiKey,
      opencodeApiKey: options.opencodeApiKey,
      abortSignal: options.abortSignal,
      sessionId: options.sessionId,
      retainCompactedSession: options.retainCompactedSession,
      childProcessEnv: options.childProcessEnv,
      failureDir: options.failureDir,
      language: options.language,
      callerManagedSession: true,
      onStream: () => options.onActivity?.(),
      onActivity: options.onActivity,
      outputSchema: assessmentSchema,
    });
    if (assessment.status !== 'done') {
      const usageLimited = assessment.errorKind === 'rate_limit' && assessment.rateLimitInfo?.rateLimitClass === 'Exhausted';
      return {
        decision: 'error',
        error: assessment.error ?? 'Compaction completion assessment failed',
        failureCategory: assessment.failureCategory ?? 'provider_error',
        ...(usageLimited ? { errorKind: assessment.errorKind, rateLimitInfo: assessment.rateLimitInfo } : {}),
        usage: assessment.providerUsage,
      };
    }
    const decision = assessment.structuredOutput?.decision;
    if (decision !== 'complete' && decision !== 'needs_recovery') {
      return { decision: 'error', error: 'Compaction completion assessment returned an invalid decision', usage: assessment.providerUsage };
    }
    return { decision, usage: assessment.providerUsage };
  };
}
