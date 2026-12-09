import type { WorkflowResumePoint } from '../core/models/types.js';
import type { WorkflowTraceDiscovery } from '../core/workflow/observability/traceDiscovery.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildRunPaths, type RunPaths } from '../core/workflow/run/run-paths.js';

vi.mock('../infra/config/index.js', () => ({
  ensureDir: vi.fn(),
  writeFileAtomic: vi.fn(),
}));

import { ensureDir, writeFileAtomic } from '../infra/config/index.js';
import { RunMetaManager } from '../features/tasks/execute/runMeta.js';
import { setExecutionSecrets } from '../shared/utils/execution-secrets.js';
import { parseRunMeta } from '../core/workflow/run/run-meta.js';
import { makeMachineCheckEvidence } from './helpers/machine-check-evidence.js';
import { machineCheckFingerprint } from '../core/workflow/machine-checks/attempts.js';

function createRunPaths(): RunPaths {
  return buildRunPaths('/tmp/project', '20260409-force-fail-test');
}

describe('RunMetaManager', () => {
  it.each([
    ['FAKE_VALUE', 'a9 [REDACTED]'],
    ['a', '[REDACTED]9 FAKE_VALUE'],
  ])('preserves run control fields while redacting %s in the same metadata', (secret, reason) => {
    setExecutionSecrets([secret]);
    try {
      const manager = new RunMetaManager(createRunPaths(), 'a9 FAKE_VALUE', 'default');
      const resumePoint: WorkflowResumePoint = { version: 2,
        stack: [{ workflow: 'default', workflow_ref: 'project:sha256:default', step: 'analyze', kind: 'agent', occurrence: 1,
          step_iterations: { analyze: 1 } }],
        iteration: 2, elapsed_ms: 123, workflow_call_invocations: {}, workflow_step_participations: {} };
      manager.updateStep('analyze', 2, resumePoint);
      manager.projectTerminal({ status: 'failed', iterations: 2, reason: 'a9 FAKE_VALUE',
        failure: { step: 'analyze', error: 'a9 FAKE_VALUE' }, endTime: '2026-11-17T00:00:00.000Z' });
      const saved = JSON.parse(String(vi.mocked(writeFileAtomic).mock.calls.at(-1)![1]));
      expect(saved).toMatchObject({ task: reason, status: 'failed', workflow: 'default',
        runSlug: createRunPaths().slug, currentStep: 'analyze', currentIteration: 2,
        iterations: 2, reason, failure: { step: 'analyze', error: reason } });
      expect(parseRunMeta(saved)).toMatchObject({ status: 'failed', runSlug: createRunPaths().slug,
        currentStep: 'analyze', resumePoint, reason, failure: { step: 'analyze', error: reason } });
    } finally { setExecutionSecrets([]); }
  });
  it('redacts a distributed credential in terminal failure metadata before writing the file', () => {
    setExecutionSecrets(['fake-distributed-meta-value']);
    try {
      const manager = new RunMetaManager(createRunPaths(), 'task', 'default');
      manager.projectTerminal({ status: 'failed', iterations: 1, reason: 'provider fake-distributed-meta-value',
        failure: { step: 'work', error: 'fake-distributed-meta-value' }, endTime: new Date().toISOString() });
      const saved = String(vi.mocked(writeFileAtomic).mock.calls.at(-1)![1]);
      expect(saved).not.toContain('fake-distributed-meta-value');
      expect(JSON.parse(saved)).toMatchObject({ status: 'failed', reason: 'provider [REDACTED]', failure: { error: '[REDACTED]' } });
    } finally { setExecutionSecrets([]); }
  });
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should persist currentStep and currentIteration on updateStep', () => {
    const manager = new RunMetaManager(createRunPaths(), 'Force fail task', 'default');

    manager.updateStep('implement', 2);

    expect(vi.mocked(ensureDir)).toHaveBeenCalledWith('/tmp/project/.takt/runs/20260409-force-fail-test');
    expect(vi.mocked(writeFileAtomic)).toHaveBeenCalledTimes(2);

    const initialMeta = JSON.parse(String(vi.mocked(writeFileAtomic).mock.calls[0]![1])) as {
      status: string;
      updatedAt?: string;
      currentStep?: string;
      currentIteration?: number;
    };
    const updatedMeta = JSON.parse(String(vi.mocked(writeFileAtomic).mock.calls[1]![1])) as {
      status: string;
      updatedAt?: string;
      currentStep?: string;
      currentIteration?: number;
    };

    expect(initialMeta.status).toBe('running');
    expect(initialMeta.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(initialMeta.currentStep).toBeUndefined();
    expect(initialMeta.currentIteration).toBeUndefined();
    expect(updatedMeta.status).toBe('running');
    expect(updatedMeta.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(updatedMeta.currentStep).toBe('implement');
    expect(updatedMeta.currentIteration).toBe(2);
  });

  it('should persist the latest phase alongside step progress', () => {
    const manager = new RunMetaManager(createRunPaths(), 'Force fail task', 'default');
    manager.updateStep('review', 3);

    (
      manager as unknown as {
        updatePhase: (stepName: string, iteration: number, phase: 1 | 2 | 3) => void;
      }
    ).updatePhase('review', 3, 2);

    const phasedMeta = JSON.parse(String(vi.mocked(writeFileAtomic).mock.calls[2]![1])) as {
      status: string;
      updatedAt?: string;
      currentStep?: string;
      currentIteration?: number;
      phase?: number;
    };

    expect(phasedMeta.status).toBe('running');
    expect(phasedMeta.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(phasedMeta.currentStep).toBe('review');
    expect(phasedMeta.currentIteration).toBe(3);
    expect(phasedMeta.phase).toBe(2);
  });

  it('should persist and retain resume point metadata for workflow_call retries', () => {
    const manager = new RunMetaManager(createRunPaths(), 'Force fail task', 'default');
    const resumePoint = {
      version: 2,
      stack: [
        { workflow: 'default', workflow_ref: 'project:sha256:default', step: 'dev', kind: 'workflow_call', occurrence: 1, call_instance: 1 },
        { workflow: 'takt/coding', workflow_ref: 'project:sha256:coding', step: 'review', kind: 'agent', occurrence: 1 },
      ],
      iteration: 7,
      elapsed_ms: 183245,
      workflow_call_invocations: {},
      workflow_step_participations: {},
    };

    (
      manager as unknown as {
        updateStep: (stepName: string, iteration: number, nextResumePoint: unknown) => void;
      }
    ).updateStep('review', 7, resumePoint);

    const updatedMeta = JSON.parse(String(vi.mocked(writeFileAtomic).mock.calls[1]![1])) as {
      resume_point?: typeof resumePoint;
    };

    expect(updatedMeta).not.toHaveProperty('resumePoint');
    expect(updatedMeta.resume_point).toEqual(resumePoint);
  });

  it('should refresh resume point without rolling back current step metadata', () => {
    const manager = new RunMetaManager(createRunPaths(), 'Force fail task', 'default');
    const staleResumePoint: WorkflowResumePoint = {
      version: 2,
      stack: [
        { workflow: 'default', workflow_ref: 'project:sha256:default', step: 'delegate', kind: 'workflow_call', occurrence: 1, call_instance: 1 },
        { workflow: 'takt/coding', workflow_ref: 'project:sha256:coding', step: 'review', kind: 'agent', occurrence: 1 },
      ],
      iteration: 7,
      elapsed_ms: 183245,
      workflow_call_invocations: {},
      workflow_step_participations: {},
    };
    const refreshedResumePoint: WorkflowResumePoint = {
      version: 2,
      stack: [
        { workflow: 'default', workflow_ref: 'project:sha256:default', step: 'delegate', kind: 'workflow_call', occurrence: 1, call_instance: 1 },
      ],
      iteration: 7,
      elapsed_ms: 183900,
      workflow_call_invocations: {},
      workflow_step_participations: {},
    };

    manager.updateStep('delegate', 7, staleResumePoint);
    manager.updateResumePoint(refreshedResumePoint);
    const refreshedMeta = JSON.parse(String(vi.mocked(writeFileAtomic).mock.calls[2]![1])) as {
      currentStep?: string;
      currentIteration?: number;
      resume_point?: typeof refreshedResumePoint;
    };

    expect(refreshedMeta.currentStep).toBe('delegate');
    expect(refreshedMeta.currentIteration).toBe(7);
    expect(refreshedMeta.resume_point).toEqual(refreshedResumePoint);
  });

  it('should persist trace discovery metadata through progress updates', () => {
    const traceDiscovery: WorkflowTraceDiscovery = {
      serviceName: 'takt',
      runId: '20260409-force-fail-test',
      workflowName: 'default',
      task: {
        source: 'pr_review',
        issueNumber: 792,
        prNumber: 826,
        summary: 'Improve trace discovery',
      },
      git: {
        branch: 'takt/843/add-trace-discovery',
        baseBranch: 'main',
      },
      queries: [
        '{ resource.service.name = "takt" && span."takt.run.id" = "20260409-force-fail-test" }',
        '{ resource.service.name = "takt" && span."takt.task.pr_number" = 826 }',
      ],
    };
    const manager = new RunMetaManager(
      createRunPaths(),
      'Force fail task',
      'default',
      undefined,
      { traceDiscovery },
    );

    manager.updateStep('review', 3);

    const initialMeta = JSON.parse(String(vi.mocked(writeFileAtomic).mock.calls[0]![1])) as {
      observability?: { traceDiscovery?: typeof traceDiscovery };
    };
    const updatedMeta = JSON.parse(String(vi.mocked(writeFileAtomic).mock.calls[1]![1])) as {
      observability?: { traceDiscovery?: typeof traceDiscovery };
    };

    expect(initialMeta.observability?.traceDiscovery).toEqual(traceDiscovery);
    expect(updatedMeta.observability?.traceDiscovery).toEqual(traceDiscovery);
  });

  it('should persist the deepest workflow failure at terminal projection', () => {
    const manager = new RunMetaManager(createRunPaths(), 'Force fail task', 'default');

    manager.projectTerminal({
      status: 'failed',
      iterations: 4,
      reason: 'REVIEW_FAILED: report validation failed',
      failure: {
        step: 'reviewers',
        error: 'REVIEW_FAILED: report validation failed',
      },
      endTime: '2026-08-02T15:26:51.000Z',
    });

    const terminalMeta = JSON.parse(String(vi.mocked(writeFileAtomic).mock.calls[1]![1])) as {
      failure?: { step: string; error: string };
    };
    expect(terminalMeta.failure).toEqual({
      step: 'reviewers',
      error: 'REVIEW_FAILED: report validation failed',
    });
  });

  it('should round-trip machine check failure evidence through terminal metadata', () => {
    const manager = new RunMetaManager(createRunPaths(), 'Force fail task', 'default');
    const machineCheckEvidence = makeMachineCheckEvidence();
    const identities = {
      artifactStepId: machineCheckFingerprint('edit'),
      branchAncestry: [{
        parallel: machineCheckFingerprint('reviewers'),
        occurrence: 1,
        branch: machineCheckFingerprint('edit'),
      }],
    };
    expect(machineCheckEvidence).toMatchObject(identities);

    manager.projectTerminal({
      status: 'failed',
      iterations: 2,
      reason: 'machine check exhausted',
      failure: {
        step: 'edit',
        error: 'machine check exhausted',
        kind: 'machine_check',
        machineCheckEvidence,
      },
      endTime: '2026-11-29T00:00:02.000Z',
    });

    const saved = JSON.parse(String(vi.mocked(writeFileAtomic).mock.calls.at(-1)![1])) as Record<string, unknown>;
    expect(saved).toMatchObject({
      failure: {
        step: 'edit',
        error: 'machine check exhausted',
        kind: 'machine_check',
        machineCheckEvidence: { ...machineCheckEvidence, ...identities },
      },
    });
    expect(parseRunMeta(saved).failure).toEqual({
      step: 'edit',
      error: 'machine check exhausted',
      kind: 'machine_check',
      machineCheckEvidence: { ...machineCheckEvidence, ...identities },
    });
  });

  it('should persist direct resume source metadata for resumed runs', () => {
    const manager = new RunMetaManager(
      createRunPaths(),
      'Force fail task',
      'default',
      {
        sourceRunSlug: '20260409-source-run',
        resumeMode: 'retry',
      },
    );

    manager.updateStep('review', 3);

    const initialMeta = JSON.parse(String(vi.mocked(writeFileAtomic).mock.calls[0]![1])) as {
      source_run_slug?: string;
      resume_mode?: string;
    } & Record<string, unknown>;
    const updatedMeta = JSON.parse(String(vi.mocked(writeFileAtomic).mock.calls[1]![1])) as {
      source_run_slug?: string;
      resume_mode?: string;
    } & Record<string, unknown>;

    expect(initialMeta.source_run_slug).toBe('20260409-source-run');
    expect(initialMeta.resume_mode).toBe('retry');
    expect(initialMeta).not.toHaveProperty('sourceRunSlug');
    expect(initialMeta).not.toHaveProperty('resumeMode');
    expect(updatedMeta.source_run_slug).toBe('20260409-source-run');
    expect(updatedMeta.resume_mode).toBe('retry');
    expect(updatedMeta).not.toHaveProperty('sourceRunSlug');
    expect(updatedMeta).not.toHaveProperty('resumeMode');
  });

  it('should persist operation journal ownership metadata through progress updates', () => {
    const manager = new RunMetaManager(
      createRunPaths(),
      'Force fail task',
      'default',
      undefined,
      {
        operationJournalRunSlug: '20260409-original-run',
        operationClaimToken: 'claim-b',
      },
    );

    manager.updateStep('fix', 4);

    for (const call of vi.mocked(writeFileAtomic).mock.calls) {
      const meta = JSON.parse(String(call[1])) as Record<string, unknown>;
      expect(meta.operation_journal_run_slug).toBe('20260409-original-run');
      expect(meta.operation_claim_token).toBe('claim-b');
      expect(meta).not.toHaveProperty('operationJournalRunSlug');
      expect(meta).not.toHaveProperty('operationClaimToken');
    }
  });

  it('should persist a validated PR context through progress updates', () => {
    const prContext = {
      source: 'pr_review' as const,
      prNumber: 861,
      baseBranch: 'release/2026.07',
      headBranch: 'feature/pr-context',
      baseBranchSource: 'pull_request' as const,
    };
    const manager = new RunMetaManager(
      createRunPaths(),
      'Review PR changes',
      'default',
      undefined,
      { prContext },
    );

    manager.updateStep('review', 2);

    for (const call of vi.mocked(writeFileAtomic).mock.calls) {
      const meta = JSON.parse(String(call[1])) as Record<string, unknown>;
      expect(meta.pr_context).toEqual({
        source: 'pr_review',
        pr_number: 861,
        base_branch: 'release/2026.07',
        head_branch: 'feature/pr-context',
        base_branch_source: 'pull_request',
      });
      expect(meta).not.toHaveProperty('prContext');
    }
  });
});

it('counts executed steps across child workflow invocations without treating phases or inherited counts as new executions', async () => {
  const { parseRunMeta } = await import('../core/workflow/run/run-meta.js');
  const manager = new RunMetaManager(createRunPaths(), 'task', 'root');
  expect(JSON.parse(String(vi.mocked(writeFileAtomic).mock.calls.at(-1)![1])).stepExecutions).toEqual([]);
  for (const call of [1, 2]) {
    const parent = { workflow: 'root', workflow_ref: 'root.yaml', step: 'delegate', kind: 'workflow_call' as const,
      occurrence: call, call_instance: call, step_iterations: { delegate: call } };
    manager.recordWorkflowCall([parent]);
    for (const occurrence of [1, 2, 3]) {
      manager.recordStep('review', [parent, { workflow: 'child', workflow_ref: 'child.yaml', step: 'review', kind: 'agent', occurrence }]);
      manager.updateStep('delegate', occurrence, { version: 2, iteration: occurrence, elapsed_ms: 0,
        stack: [parent, { workflow: 'child', workflow_ref: 'child.yaml', step: 'review', kind: 'agent', occurrence,
          step_iterations: { review: occurrence + 100 } }], workflow_call_invocations: {}, workflow_step_participations: {} });
      manager.updatePhase('delegate', occurrence, 2);
      manager.updateResumePoint();
    }
  }
  const saved = () => parseRunMeta(JSON.parse(String(vi.mocked(writeFileAtomic).mock.calls.at(-1)![1])));
  expect(saved().stepExecutions).toMatchObject([
    { workflow: 'root', step: 'delegate', count: 2 }, { workflow: 'child', step: 'review', count: 6 },
  ]);
  manager.updateStep('review', 99);
  manager.recordStep('review', []);
  expect(saved().stepExecutions).toMatchObject([
    { workflow: 'root', step: 'delegate', count: 2 }, { workflow: 'child', step: 'review', count: 6 },
    { workflow: 'root', step: 'review', count: 1 },
  ]);
});
