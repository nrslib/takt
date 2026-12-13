import { useEffect, useState } from 'react';
import { isMap, isSeq, type Document } from 'yaml';
import { getWorkflowDraftStepNames } from '../../../public/api.js';
import { workflowYamlValue } from './workflow-yaml-value.js';

interface Resolution { key: string; names: readonly string[]; error?: string }

export function useWorkflowStepNames(document: Document, content: string, project: string, file: string | undefined, enabled: boolean) {
  const [resolution, setResolution] = useState<Resolution>();
  const steps = workflowYamlValue(document, document.get('steps', true));
  const items = isSeq(steps) ? steps.items.map((item) => workflowYamlValue(document, item)) : [];
  const explicitNames = items.map((item) => {
    const name = isMap(item) ? workflowYamlValue(document, item.get('name', true)) : undefined;
    return typeof name === 'string' && name.trim() !== '' ? name : undefined;
  });
  const resolveReferences = items.some((item, index) =>
    explicitNames[index] === undefined && isMap(item) && typeof workflowYamlValue(document, item.get('uses', true)) === 'string');
  const key = resolveReferences ? JSON.stringify([project, file, content]) : '';

  useEffect(() => {
    if (!enabled || file === undefined || key === '') return;
    const controller = new AbortController();
    const scope = project === '' ? { scope: 'global' as const } : { scope: 'project' as const, project };
    void getWorkflowDraftStepNames(scope, file, content, controller.signal).then(({ names }) => {
      if (!controller.signal.aborted) setResolution({ key, names });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setResolution({ key, names: [],
        error: error instanceof Error ? error.message : '参照先のステップ名を取得できませんでした。' });
    });
    return () => controller.abort();
  }, [key, file, content, project, enabled]);

  const current = resolution?.key === key ? resolution : undefined;
  return { names: items.map((_, index) => current?.names[index] ?? explicitNames[index]), error: current?.error };
}
