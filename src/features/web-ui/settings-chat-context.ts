import { join } from 'node:path';
import type { z } from 'zod/v4';
import { DEFAULT_COMPANION_FIX_POLICY, DEFAULT_COMPANION_REVIEW_MODE } from '../../core/models/companion-types.js';
import { GlobalConfigSchema, ProjectConfigSchema } from '../../core/models/config-schemas.js';
import type { GlobalConfig } from '../../core/models/config-types.js';
import { listSettingsLocalPaths, type SettingsYamlFile } from '../../core/models/settings-yaml.js';
import { DEFAULT_COMPANION_ENABLED } from '../../shared/constants.js';
import { withConfigSnapshot } from '../../infra/config/configSnapshot.js';
import { envVarNameFromPath } from '../../infra/config/env/config-env-overrides.js';
import { GlobalConfigManager } from '../../infra/config/global/globalConfigCore.js';
import { readProjectConfigSource } from '../../infra/config/project/projectConfig.js';
import { getProjectConfigPath } from '../../infra/config/project/projectConfigPaths.js';
import { projectConfigDefault, resolveConfigValueWithSource, type ConfigParameterKey } from '../../infra/config/resolveConfigValue.js';
import { mergeRuntimeProviderPolicies, parseRuntimeProviderFile } from '../../infra/config/runtime-provider/loader.js';
import { RuntimeProviderFileSchema, type RuntimeProviderFile } from '../../infra/config/runtime-provider/schema.js';
import { parseSettingsYaml, type SettingsYamlTarget } from '../../infra/config/settingsYaml.js';
import type { ConfigTrace } from '../../infra/config/traced/tracedConfigLoader.js';

import { protectSettingsYaml, settingsModelValues } from './settings-privacy.js';
import type { readSettingsScope } from './settings-scope.js';

type SettingsScalar = string | number | boolean;

type Scope = SettingsYamlTarget['scope'];
const bothScopes = ['global', 'project'] as const;
const globalOnly = ['global'] as const;

interface SettingField {
  readonly schema: z.ZodType<SettingsScalar>;
  readonly fileScopes: readonly Scope[];
  readonly defaultValue: SettingsScalar;
}

interface ConfigField extends SettingField {
  readonly parameter: ConfigParameterKey & keyof GlobalConfig;
}

function projectConfigField(parameter: ConfigField['parameter'], schema: SettingField['schema']): ConfigField {
  return { parameter, schema, fileScopes: bothScopes, defaultValue: schema.parse(projectConfigDefault(parameter)) };
}

const configFields: Readonly<Record<string, ConfigField>> = {
  concurrency: projectConfigField('concurrency', ProjectConfigSchema.shape.concurrency.unwrap()),
  task_poll_interval_ms: projectConfigField('taskPollIntervalMs', ProjectConfigSchema.shape.task_poll_interval_ms.unwrap()),
  interactive_preview_steps: projectConfigField('interactivePreviewSteps', ProjectConfigSchema.shape.interactive_preview_steps.unwrap()),
  minimal_output: projectConfigField('minimalOutput', ProjectConfigSchema.shape.minimal_output.unwrap()),
  notification_sound: { parameter: 'notificationSound', schema: GlobalConfigSchema.shape.notification_sound.unwrap(),
    fileScopes: globalOnly, defaultValue: true },
};

type RuntimePolicies = Pick<RuntimeProviderFile, 'companion' | 'loop_analysis'>;
interface RuntimeField extends SettingField {
  readonly readValue: (file: RuntimePolicies | undefined) => SettingsScalar | undefined;
  readonly disabledByEitherScope?: true;
}

const companion = RuntimeProviderFileSchema.shape.companion.unwrap().shape;
const runtimeFields: Readonly<Record<string, RuntimeField>> = {
  'companion.enabled': { schema: companion.enabled.unwrap(), fileScopes: bothScopes, defaultValue: DEFAULT_COMPANION_ENABLED,
    readValue: (file) => file?.companion?.enabled, disabledByEitherScope: true },
  'companion.review_mode': { schema: companion.review_mode.unwrap(), fileScopes: bothScopes, defaultValue: DEFAULT_COMPANION_REVIEW_MODE,
    readValue: (file) => file?.companion?.review_mode },
  'companion.fix_policy': { schema: companion.fix_policy.unwrap(), fileScopes: bothScopes, defaultValue: DEFAULT_COMPANION_FIX_POLICY,
    readValue: (file) => file?.companion?.fix_policy },
  'loop_analysis.enabled': { schema: RuntimeProviderFileSchema.shape.loop_analysis.unwrap().shape.enabled, fileScopes: bothScopes,
    defaultValue: false, readValue: (file) => file?.loop_analysis?.enabled },
};

type Origin = 'global' | 'project' | 'environment' | 'default';

interface SettingFact {
  readonly fileScopes: readonly Scope[];
  readonly global: SettingsScalar | null;
  readonly project?: SettingsScalar | null;
  readonly defaultValue: SettingsScalar;
  readonly effective: {
    readonly value: SettingsScalar;
    readonly origins: readonly Origin[];
    readonly environmentVariable?: string;
  };
}

type FileFacts = { readonly status: 'resolved'; readonly fields: Readonly<Record<string, SettingFact>> }
  | { readonly status: 'unavailable' };

export function savedSettingsContext(directory: string, target: SettingsYamlTarget, scope: Awaited<ReturnType<typeof readSettingsScope>>,
  sharedPaths: ReadonlySet<string>) {
  const project = target.scope === 'project' ? target.directory : undefined;
  const config = readFileFacts(directory, project, 'config.yaml', sharedPaths, scope.globalConfig.content, scope.projectConfig?.content);
  const runtime = readFileFacts(directory, project, 'runtime.yaml', sharedPaths, scope.globalRuntime.content,
    scope.projectRuntime?.content);
  return {
    savedSettings: { evaluation: project === undefined ? 'global_baseline_without_project' : 'selected_project',
      'config.yaml': config.settings, 'runtime.yaml': runtime.settings },
    localPaths: new Set([...config.localPaths, ...runtime.localPaths]),
  };
}

function readFileFacts(directory: string, project: string | undefined, file: SettingsYamlFile, sharedPaths: ReadonlySet<string>,
  global: string, local: string | undefined) {
  const globalDocument = readSavedDocument(global, file, sharedPaths);
  const projectDocument = local === undefined ? undefined : readSavedDocument(local, file, sharedPaths);
  const localPaths = [...globalDocument.localPaths, ...(projectDocument?.localPaths ?? [])];
  const globalValues = globalDocument.values;
  const projectValues = projectDocument?.values;
  const keys = new Set([...Object.keys(globalValues ?? {}), ...Object.keys(projectValues ?? {})]);
  const fields = Object.fromEntries([...keys].map((key) => [
    key, {
      ...(globalValues === undefined ? {} : { global: Object.hasOwn(globalValues, key) ? globalValues[key] : null }),
      ...(projectValues === undefined ? {} : { project: Object.hasOwn(projectValues, key) ? projectValues[key] : null }),
    },
  ]));
  const savedOnly = { settings: { status: 'unavailable', fields }, localPaths };
  if (globalValues === undefined || projectDocument !== undefined && projectValues === undefined) return savedOnly;

  try {
    const facts = file === 'runtime.yaml' ? resolveRuntimeFacts(global, local)
      : resolveConfigFacts(join(directory, file), global, project !== undefined && local !== undefined ? { directory: project, content: local } : undefined);
    return { settings: { status: facts.status, fields: { ...fields, ...(facts.status === 'resolved' ? facts.fields : {}) } }, localPaths };
  } catch {
    // A saved document can be displayed even when its settings cannot be resolved.
    return savedOnly;
  }
}

function readSavedDocument(source: string, file: SettingsYamlFile, sharedPaths: ReadonlySet<string>) {
  // Collect paths even when this document cannot be included in the prompt.
  const localPaths = listSettingsLocalPaths(parseSettingsYaml(source).toJS(), file);
  try {
    const safe = protectSettingsYaml(source, file);
    return {
      values: asSettingsRecord(settingsModelValues(safe.content, file, sharedPaths)),
      localPaths: [...localPaths, ...safe.localPaths],
    };
  } catch {
    return { values: undefined, localPaths };
  }
}

function asSettingsRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function resolveConfigFacts(globalPath: string, content: string,
  project: { directory: string; content: string } | undefined): FileFacts {
  const global = GlobalConfigManager.readSource(globalPath, content);
  if (project === undefined) return configFacts(global, undefined);
  const local = readProjectConfigSource(getProjectConfigPath(project.directory), project.content);
  return withConfigSnapshot({ projectDir: project.directory, global: global.config, globalTrace: global.trace,
    project: local.config, projectTrace: local.trace },
  () => configFacts(global, { directory: project.directory, trace: local.trace }));
}

function configFacts({ config: global, trace: globalTrace }: ReturnType<typeof GlobalConfigManager.readSource>,
  project: { directory: string; trace: ConfigTrace } | undefined): FileFacts {
  const fields: Record<string, SettingFact> = {};
  for (const [key, { parameter, schema, fileScopes, defaultValue }] of Object.entries(configFields)) {
    const projectScope = project !== undefined && fileScopes.includes('project');
    const resolved = projectScope ? resolveConfigValueWithSource(project.directory, parameter)
      : { value: global[parameter], source: global[parameter] === undefined ? 'default' : 'global' } as const;
    const projectTrace = projectScope ? project.trace : undefined;
    const valueTrace = resolved.source === 'project' ? projectTrace : globalTrace;
    const environment = valueTrace?.getOrigin(key) === 'env';
    const origin: Origin = environment ? 'environment' : resolved.source === 'project' || resolved.source === 'global'
      ? resolved.source : 'default';
    fields[key] = {
      fileScopes,
      global: schema.optional().parse(globalTrace.getFileValue(key)) ?? null,
      ...(projectTrace === undefined ? {} : { project: schema.optional().parse(projectTrace.getFileValue(key)) ?? null }),
      defaultValue,
      effective: { value: schema.optional().parse(resolved.value) ?? defaultValue, origins: [origin],
        ...(environment ? { environmentVariable: envVarNameFromPath(key) } : {}) },
    };
  }
  return { status: 'resolved', fields };
}

function resolveRuntimeFacts(globalSource: string, projectSource: string | undefined): FileFacts {
  const global = parseRuntimeProviderFile('global runtime.yaml', globalSource);
  const project = projectSource === undefined ? undefined : parseRuntimeProviderFile('project runtime.yaml', projectSource);
  const effective = mergeRuntimeProviderPolicies(global, project);
  const fields: Record<string, SettingFact> = {};
  for (const [key, { readValue, fileScopes, defaultValue, disabledByEitherScope }] of Object.entries(runtimeFields)) {
    const globalValue = readValue(global);
    const projectValue = readValue(project);
    const merged = readValue(effective);
    let origins: Origin[] = [projectValue !== undefined ? 'project' : globalValue !== undefined ? 'global' : 'default'];
    if (disabledByEitherScope && merged !== undefined) {
      origins = fileScopes.filter((scope) => (scope === 'global' ? globalValue : projectValue) === merged);
    }
    fields[key] = {
      fileScopes,
      global: globalValue ?? null,
      ...(projectSource === undefined ? {} : { project: projectValue ?? null }),
      defaultValue,
      effective: { value: merged ?? defaultValue, origins },
    };
  }
  return { status: 'resolved', fields };
}
