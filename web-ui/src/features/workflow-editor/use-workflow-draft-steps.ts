import { useEffect, useState } from 'react';
import { isMap, isSeq, type Document } from 'yaml';
import type { ResolvedWorkflowDraftStep } from '../../../../src/features/web-ui/workflow-draft-step.js';
import { getWorkflowDraftSteps, type WorkflowEditorScope } from '../../../public/api.js';
import { workflowYamlValue } from './workflow-yaml-value.js';

interface Resolution { key: string; steps: readonly ResolvedWorkflowDraftStep[]; error?: string }

export function useWorkflowDraftSteps(document: Document, content: string, scope: WorkflowEditorScope, file: string | undefined, enabled: boolean) {
  const [resolution, setResolution] = useState<Resolution>();
  const steps = workflowYamlValue(document, document.get('steps', true));
  const items = isSeq(steps) ? steps.items.map((item) => workflowYamlValue(document, item)) : [];
  const resolveReferences = items.some((item) => isMap(item) && (
    typeof workflowYamlValue(document, item.get('uses', true)) === 'string'
    || isMap(workflowYamlValue(document, item.get('call', true)))
  ));
  const key = resolveReferences ? JSON.stringify([scope, file, content]) : '';

  useEffect(() => {
    if (!enabled || file === undefined || key === '') return;
    const controller = new AbortController();
    void getWorkflowDraftSteps(scope, file, content, controller.signal).then(({ steps }) => {
      if (!controller.signal.aborted) setResolution({ key, steps });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setResolution({ key, steps: [],
        error: error instanceof Error ? error.message : '参照先のステップを取得できませんでした。' });
    });
    return () => controller.abort();
  }, [key, file, content, scope, enabled]);

  const current = resolution?.key === key ? resolution : undefined;
  return { steps: current?.steps, error: current?.error };
}
