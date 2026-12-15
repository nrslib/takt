import type { SettingsProject, WorkflowEditorScope } from '../../../public/api.js';

export const BUILTIN_SCOPE = 'builtin';

export function toScope(value: string): WorkflowEditorScope {
  if (value === BUILTIN_SCOPE) return { scope: 'builtin' };
  return value === '' ? { scope: 'global' } : { scope: 'project', project: value };
}

export function projectAtScope(scope: string, projects: readonly SettingsProject[] | undefined): SettingsProject | null | undefined {
  return scope === '' || scope === BUILTIN_SCOPE ? null : projects?.find(({ id }) => id === scope);
}
