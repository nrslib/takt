import { join } from 'node:path';
import { z } from 'zod/v4';
import { DEFAULT_COMPANION_FIX_POLICY, DEFAULT_COMPANION_REVIEW_MODE } from '../../core/models/companion-types.js';
import { GlobalConfigSchema, ProjectConfigSchema } from '../../core/models/config-schemas.js';
import type { GlobalConfig } from '../../core/models/config-types.js';
import type { SettingsYamlFile } from '../../core/models/settings-yaml.js';
import { DEFAULT_COMPANION_ENABLED } from '../../shared/constants.js';
import { withConfigSnapshot } from '../../infra/config/configSnapshot.js';
import { envVarNameFromPath } from '../../infra/config/env/config-env-overrides.js';
import { GlobalConfigManager } from '../../infra/config/global/globalConfigCore.js';
import { readProjectConfigSource } from '../../infra/config/project/projectConfig.js';
import { getProjectConfigPath } from '../../infra/config/project/projectConfigPaths.js';
import { projectConfigDefault, resolveConfigValueWithSource, type ConfigParameterKey } from '../../infra/config/resolveConfigValue.js';
import { mergeRuntimeProviderPolicies, parseRuntimeProviderFile } from '../../infra/config/runtime-provider/loader.js';
import { RuntimeProviderFileSchema, type RuntimeProviderFile } from '../../infra/config/runtime-provider/schema.js';
import { readSettingsYaml, type SettingsYamlTarget } from '../../infra/config/settingsYaml.js';
import type { ConfigTrace } from '../../infra/config/traced/tracedConfigLoader.js';

export const settingsScalarSchema = z.union([z.boolean(), z.number(), z.string().max(32)]);
export type SettingsScalar = z.infer<typeof settingsScalarSchema>;
export type EditableSettingsFields = Readonly<Record<string, z.ZodType<SettingsScalar>>>;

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

export function editableSettingsFields(target: SettingsYamlTarget): EditableSettingsFields {
  const fields = target.file === 'runtime.yaml' ? runtimeFields : configFields;
  return Object.fromEntries(Object.entries(fields)
    .filter(([, field]) => field.fileScopes.includes(target.scope))
    .map(([key, field]) => [key, field.schema]));
}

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

export async function readSavedSettings(directory: string, target: SettingsYamlTarget) {
  const project = target.scope === 'project' ? target.directory : undefined;
  const [config, runtime] = await Promise.all([
    readFileFacts(directory, project, 'config.yaml'),
    readFileFacts(directory, project, 'runtime.yaml'),
  ]);
  return { evaluation: project === undefined ? 'global_baseline_without_project' : 'selected_project',
    'config.yaml': config, 'runtime.yaml': runtime };
}

async function readFileFacts(directory: string, project: string | undefined, file: SettingsYamlFile): Promise<FileFacts> {
  try {
    const [global, local] = await Promise.all([
      readSettingsYaml({ directory, scope: 'global', file }),
      project === undefined ? undefined : readSettingsYaml({ directory: project, scope: 'project', file })
        .then(({ content }) => ({ directory: project, content })),
    ]);
    return file === 'runtime.yaml' ? resolveRuntimeFacts(global.content, local?.content)
      : resolveConfigFacts(join(directory, file), global.content, local);
  } catch {
    // A broken or inaccessible saved file may be the reason the user is editing a draft.
    return { status: 'unavailable' };
  }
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
