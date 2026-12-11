import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resolve } from 'node:path';
import { ReportExecutionStore } from '../core/workflow/report-execution-store.js';
import { REPORT_EXECUTIONS_DIRECTORY } from '../core/models/reserved-report-names.js';
import { buildWorkflowStepParticipationIdentity } from '../core/workflow/workflow-step-participation-index.js';

const doubles = vi.hoisted(() => ({ read: vi.fn(), stat: vi.fn() }));
vi.mock('../shared/utils/private-file.js', async (original) => ({
  ...await original<typeof import('../shared/utils/private-file.js')>(),
  readPrivateFileState: doubles.read,
}));
vi.mock('../shared/utils/private-path-identity.js', async (original) => ({
  ...await original<typeof import('../shared/utils/private-path-identity.js')>(),
  lstatOrUndefined: doubles.stat,
}));

const root = resolve('virtual-reports');
const lineage = '00000000-0000-4000-8000-000000000001';
const firstId = '00000000-0000-4000-8000-000000000002';
const secondId = '00000000-0000-4000-8000-000000000003';
const thirdId = '00000000-0000-4000-8000-000000000004';
const identity = buildWorkflowStepParticipationIdentity('current-definition', 'review', []);

beforeEach(() => {
  vi.resetAllMocks();
  doubles.stat.mockReturnValue({});
  doubles.read.mockReturnValue({ state: { exists: false } });
});

function record(owner: string, id: string, sequence: number, completed: boolean) {
  return { id, identity: owner, producer: 'review', namespace: '', sequence, completed,
    reports: { 'review.md': `${REPORT_EXECUTIONS_DIRECTORY}/versions/review.md` } };
}

describe('report execution metadata', () => {
  it('returns no execution when the producer has no recorded or inherited execution', () => {
    expect(new ReportExecutionStore(root).latestExecution(identity)).toBeUndefined();
  });

  it('returns the latest incomplete execution without reading report bodies or selecting an older completion', () => {
    const other = buildWorkflowStepParticipationIdentity('other-definition', 'review', []);
    doubles.read.mockReturnValue({ state: { exists: true }, content: Buffer.from(JSON.stringify({ lineage, executions: [
      record(identity, firstId, 1, true), record(identity, secondId, 3, false), record(other, thirdId, 5, true),
    ] })) });
    expect(new ReportExecutionStore(root).latestExecution(identity)).toEqual({
      id: `${lineage}/${secondId}`, producer: 'review', order: 3, completed: false,
    });
    expect(doubles.read.mock.calls.map(([path]) => path)).toEqual([resolve(root, REPORT_EXECUTIONS_DIRECTORY, 'index.json')]);
  });

  it('uses saved execution metadata for an inherited fixed version after producer identity rebinding', () => {
    const savedIdentity = buildWorkflowStepParticipationIdentity('previous-definition', 'review', []);
    doubles.read.mockReturnValue({ state: { exists: true }, content: Buffer.from(JSON.stringify({ lineage,
      executions: [{ ...record(identity, secondId, 1, true), completionOrder: 2 },
        { ...record(savedIdentity, firstId, 3, true), completionOrder: 4 }],
    })) });
    const store = new ReportExecutionStore(root);
    store.restoreInheritedReports([{ identity, savedIdentity, reportName: 'review.md', reportPath: 'review.md' }]);
    expect(store.latestExecution(identity)).toEqual({
      id: `${lineage}/${firstId}`, producer: 'review', order: 3, completionOrder: 4, completed: true,
    });
    expect(doubles.read.mock.calls.every(([path]) => path === resolve(root, REPORT_EXECUTIONS_DIRECTORY, 'index.json'))).toBe(true);
  });

  it('restores latest execution metadata without a report body and retains incomplete status', () => {
    const savedIdentity = buildWorkflowStepParticipationIdentity('previous-definition', 'review', []);
    doubles.read.mockReturnValue({ state: { exists: true }, content: Buffer.from(JSON.stringify({ lineage,
      executions: [
        { ...record(savedIdentity, firstId, 1, true), reports: {} },
        { ...record(savedIdentity, secondId, 3, false), reports: {} },
      ],
    })) });
    const store = new ReportExecutionStore(root);

    store.restoreInheritedExecutions([{ identity, savedIdentity, reportNamespace: '' }]);

    expect(store.latestExecution(identity)).toEqual({
      id: `${lineage}/${secondId}`, producer: 'review', order: 3, completed: false,
    });
  });

  it('rebinds inherited execution metadata with its workflow-call identity', () => {
    const callFrame = {
      workflow: 'root', workflow_ref: 'root', step: 'delegate', kind: 'workflow_call' as const,
      occurrence: 4, call_instance: 4,
    };
    const oldIdentity = buildWorkflowStepParticipationIdentity('child', 'review', [callFrame]);
    const newIdentity = buildWorkflowStepParticipationIdentity('child', 'review', [{ ...callFrame, occurrence: 1, call_instance: 1 }]);
    const callIdentity = buildWorkflowStepParticipationIdentity('root', 'delegate', []);
    doubles.read.mockReturnValue({ state: { exists: true }, content: Buffer.from(JSON.stringify({ lineage,
      executions: [{ ...record(oldIdentity, firstId, 1, true), reports: {} }],
    })) });
    const store = new ReportExecutionStore(root);
    store.restoreInheritedExecutions([{ identity: oldIdentity, savedIdentity: oldIdentity, reportNamespace: '' }]);

    store.rebindInheritedInvocation(callIdentity, callIdentity, 4, 1);

    expect(store.latestExecution(newIdentity)).toEqual({
      id: `${lineage}/${firstId}`, producer: 'review', order: 1, completed: true,
    });
  });

  it('does not infer execution order from an adopted public report without execution metadata', () => {
    const store = new ReportExecutionStore(root);
    store.restoreInheritedReports([{ identity, savedIdentity: identity, reportName: 'review.md', reportPath: 'review.md' }]);
    expect(store.latestExecution(identity)).toBeUndefined();
    expect(doubles.read.mock.calls.every(([path]) => path === resolve(root, REPORT_EXECUTIONS_DIRECTORY, 'index.json'))).toBe(true);
  });
});
