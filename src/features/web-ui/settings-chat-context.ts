import { join } from 'node:path';
import { z } from 'zod/v4';
import { DEFAULT_COMPANION_FIX_POLICY, DEFAULT_COMPANION_REVIEW_MODE } from '../../core/models/companion-types.js';
import { GlobalConfigSchema, ProjectConfigSchema } from '../../core/models/config-schemas.js';
import type { SettingsYamlFile } from '../../core/models/settings-yaml.js';
import { DEFAULT_COMPANION_ENABLED } from '../../shared/constants.js';
import { withConfigSnapshot } from '../../infra/config/configSnapshot.js';
import { envVarNameFromPath } from '../../infra/config/env/config-env-overrides.js';
import { GlobalConfigManager } from '../../infra/config/global/globalConfigCore.js';
import { readProjectConfigSource } from '../../infra/config/project/projectConfig.js';
import { getProjectConfigPath } from '../../infra/config/project/projectConfigPaths.js';
import { projectConfigDefault, resolveConfigValueWithSource } from '../../infra/config/resolveConfigValue.js';
import { mergeRuntimeProviderPolicies, parseRuntimeProviderFile } from '../../infra/config/runtime-provider/loader.js';
import { RuntimeProviderFileSchema } from '../../infra/config/runtime-provider/schema.js';
import { readSettingsYaml, type SettingsYamlTarget } from '../../infra/config/settingsYaml.js';
import type { ConfigTrace } from '../../infra/config/traced/tracedConfigLoader.js';

export const settingsScalarSchema = z.union([z.boolean(), z.number(), z.string().max(32)]);
export type SettingsScalar = z.infer<typeof settingsScalarSchema>;
export type EditableSettingsFields = Readonly<Record<string, z.ZodType<SettingsScalar>>>;

const configFieldKeys = {
  concurrency: 'concurrency',
  task_poll_interval_ms: 'taskPollIntervalMs',
  interactive_preview_steps: 'interactivePreviewSteps',
  minimal_output: 'minimalOutput',
  notification_sound: 'notificationSound',
} as const;

const projectFields = {
  concurrency: ProjectConfigSchema.shape.concurrency.unwrap(),
  task_poll_interval_ms: ProjectConfigSchema.shape.task_poll_interval_ms.unwrap(),
  interactive_preview_steps: ProjectConfigSchema.shape.interactive_preview_steps.unwrap(),
  minimal_output: ProjectConfigSchema.shape.minimal_output.unwrap(),
};
const globalFields = { ...projectFields, notification_sound: GlobalConfigSchema.shape.notification_sound.unwrap() };
const companion = RuntimeProviderFileSchema.shape.companion.unwrap().shape;
const runtimeFields = {
  'companion.enabled': companion.enabled.unwrap(),
  'companion.review_mode': companion.review_mode.unwrap(),
  'companion.fix_policy': companion.fix_policy.unwrap(),
  'loop_analysis.enabled': RuntimeProviderFileSchema.shape.loop_analysis.unwrap().shape.enabled,
};

export function editableSettingsFields(target: SettingsYamlTarget): EditableSettingsFields {
  if (target.file === 'runtime.yaml') return runtimeFields;
  return target.scope === 'global' ? globalFields : projectFields;
}

type Origin = 'global' | 'project' | 'environment' | 'default';

interface SettingFact {
  readonly fileScopes: readonly ('global' | 'project')[];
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

const bothScopes = ['global', 'project'] as const;
const globalOnly = ['global'] as const;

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
  for (const [key, parameter] of Object.entries(configFieldKeys)) {
    const schema: z.ZodType<SettingsScalar> = globalFields[key as keyof typeof globalFields];
    const projectScope = project !== undefined && key !== 'notification_sound';
    const fileScopes = key === 'notification_sound' ? globalOnly : bothScopes;
    const defaultValue = schema.parse(key === 'notification_sound' ? true : projectConfigDefault(parameter));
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
  const fact = (globalValue: SettingsScalar | undefined, projectValue: SettingsScalar | undefined,
    merged: SettingsScalar | undefined, defaultValue: SettingsScalar, origins?: readonly Origin[]): SettingFact => ({
    fileScopes: bothScopes,
    global: globalValue ?? null,
    ...(projectSource === undefined ? {} : { project: projectValue ?? null }),
    defaultValue,
    effective: { value: merged ?? defaultValue,
      origins: origins ?? [projectValue !== undefined ? 'project' : globalValue !== undefined ? 'global' : 'default'] },
  });
  const enabled = effective.companion?.enabled;
  const globalEnabled = global?.companion?.enabled;
  const projectEnabled = project?.companion?.enabled;
  const enabledOrigins: Origin[] = [];
  if (enabled === undefined) enabledOrigins.push('default');
  else {
    if (globalEnabled === enabled) enabledOrigins.push('global');
    if (projectEnabled === enabled) enabledOrigins.push('project');
  }
  return { status: 'resolved', fields: {
    'companion.enabled': fact(globalEnabled, projectEnabled, enabled, DEFAULT_COMPANION_ENABLED, enabledOrigins),
    'companion.review_mode': fact(global?.companion?.review_mode, project?.companion?.review_mode,
      effective.companion?.review_mode, DEFAULT_COMPANION_REVIEW_MODE),
    'companion.fix_policy': fact(global?.companion?.fix_policy, project?.companion?.fix_policy,
      effective.companion?.fix_policy, DEFAULT_COMPANION_FIX_POLICY),
    'loop_analysis.enabled': fact(global?.loop_analysis?.enabled, project?.loop_analysis?.enabled,
      effective.loop_analysis?.enabled, false),
  } };
}
