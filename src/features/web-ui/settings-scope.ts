import { createHash } from 'node:crypto';
import type { SettingsYamlFile, SettingsYamlSnapshot } from '../../core/models/settings-yaml.js';
import { readSettingsYaml, type SettingsYamlTarget } from '../../infra/config/settingsYaml.js';

const SETTINGS_DRAFT_FORMAT = 3;

export async function readSettingsScope(directory: string, target: SettingsYamlTarget, selected: SettingsYamlSnapshot) {
  function read(scope: SettingsYamlTarget['scope'], file: SettingsYamlTarget['file']) {
    if (scope === target.scope && file === target.file) return selected;
    return readSettingsYaml({ scope, file, directory: scope === 'global' ? directory : target.directory });
  }
  const [globalConfig, globalRuntime, projectConfig, projectRuntime] = await Promise.all([
    read('global', 'config.yaml'), read('global', 'runtime.yaml'),
    target.scope === 'project' ? read('project', 'config.yaml') : undefined,
    target.scope === 'project' ? read('project', 'runtime.yaml') : undefined,
  ]);
  const sources = [globalConfig, globalRuntime, projectConfig, projectRuntime];
  function revisionInput(selectedRevision: string) {
    const revisions = sources.map((source) => source === selected ? selectedRevision : source?.revision);
    return [target.scope, target.file, ...revisions];
  }
  function hashRevision(input: readonly (string | number | undefined)[]): string {
    return createHash('sha256').update(JSON.stringify(input)).digest('hex');
  }
  function revisionFor(selectedRevision: string): string {
    return hashRevision([SETTINGS_DRAFT_FORMAT, ...revisionInput(selectedRevision)]);
  }
  const revisionParts = revisionInput(selected.revision);
  const legacyRevisions = [hashRevision(revisionParts), hashRevision([2, ...revisionParts])];
  return { globalConfig, globalRuntime, projectConfig, projectRuntime, revisionFor,
    revision: revisionFor(selected.revision), legacyRevisions };
}

export function settingsScopeSources(scope: Awaited<ReturnType<typeof readSettingsScope>>): (readonly [SettingsYamlFile, string])[] {
  const { globalConfig, globalRuntime, projectConfig, projectRuntime } = scope;
  return [
    ['config.yaml', globalConfig.content], ['runtime.yaml', globalRuntime.content],
    ...(projectConfig === undefined ? [] : [['config.yaml', projectConfig.content] as const]),
    ...(projectRuntime === undefined ? [] : [['runtime.yaml', projectRuntime.content] as const]),
  ];
}
