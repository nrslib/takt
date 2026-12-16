import { useLayoutEffect, useRef, useState } from 'react';
import { getDashboardSettingsProjects, getSession, type SettingsProject } from '../../../public/api.js';

export function useWorkflowProjects(visible: boolean, refreshVersion: number) {
  const [sessionReady, setSessionReady] = useState(false);
  const [projects, setProjects] = useState<readonly SettingsProject[]>();
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const validated = useRef<readonly SettingsProject[]>(undefined);

  useLayoutEffect(() => {
    if (!visible) return;
    // The earlier list stays visible during refresh, but cannot authorize a discard or save.
    validated.current = undefined;
    setRefreshing(true);
    const controller = new AbortController();
    void (async () => {
      try {
        await getSession(controller.signal);
        if (controller.signal.aborted) return;
        setSessionReady(true);
        const result = await getDashboardSettingsProjects(controller.signal);
        if (controller.signal.aborted) return;
        validated.current = result.projects;
        setProjects(result.projects);
        setError('');
      } catch (cause) {
        if (controller.signal.aborted) return;
        setProjects(undefined);
        setError(cause instanceof Error ? cause.message : 'プロジェクトを読み込めませんでした。');
      } finally {
        if (!controller.signal.aborted) setRefreshing(false);
      }
    })();
    return () => controller.abort();
  }, [visible, refreshVersion]);

  return { sessionReady, projects, refreshing, error, validated };
}
