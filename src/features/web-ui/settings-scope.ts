import { createHash } from 'node:crypto';
import type { SettingsYamlSnapshot } from '../../core/models/settings-yaml.js';
import { readSettingsYaml, type SettingsYamlTarget } from '../../infra/config/settingsYaml.js';
import { settingsRuntimeNames, settingsSecretValues } from './settings-privacy.js';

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
  function revisionFor(selectedRevision: string): string {
    const revisions = sources.map((source) => source === selected ? selectedRevision : source?.revision);
    return createHash('sha256').update(JSON.stringify([target.scope, target.file, ...revisions])).digest('hex');
  }
  function maskingFor(selectedContent: string) {
    const content = (source: SettingsYamlSnapshot) => source === selected ? selectedContent : source.content;
    const runtime = content(globalRuntime);
    const localRuntime = projectRuntime === undefined ? undefined : content(projectRuntime);
    const secretValues = new Set([
      ...settingsSecretValues(content(globalConfig), 'config.yaml'),
      ...settingsSecretValues(runtime, 'runtime.yaml'),
      ...(projectConfig === undefined ? [] : settingsSecretValues(content(projectConfig), 'config.yaml')),
      ...(localRuntime === undefined ? [] : settingsSecretValues(localRuntime, 'runtime.yaml')),
    ]);
    return { secretValues, runtimeNames: settingsRuntimeNames(runtime, localRuntime) };
  }
  return { globalConfig, globalRuntime, projectConfig, projectRuntime, ...maskingFor(selected.content), maskingFor, revisionFor,
    revision: revisionFor(selected.revision) };
}
