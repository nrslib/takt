import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod/v4';
import { resolveNonWorkflowProviderModelFromConfig } from '../../core/config/provider-resolution.js';
import type { RoutingTier } from '../../core/models/config-types.js';
import { ProjectConcurrencySchema, readProjectConcurrency, saveProjectConcurrency } from '../../infra/config/project/concurrency.js';
import { omitDeprecatedAssistantGherkin } from '../../infra/config/deprecatedAssistantConfig.js';
import { MAX_SETTINGS_YAML_BYTES, parseSettingsYaml, readSettingsYaml, SettingsYamlConflict,
  type SettingsYamlTarget, updateSettingsYaml } from '../../infra/config/settingsYaml.js';
import { getProjectConfigDir, getProjectConfigPath } from '../../infra/config/project/projectConfigPaths.js';
import { readProjectConfigSource } from '../../infra/config/project/projectConfig.js';
import { GlobalConfigManager } from '../../infra/config/global/globalConfigCore.js';
import { readProjectRegistry } from '../../infra/config/global/projectRegistry.js';
import { withConfigSnapshot } from '../../infra/config/configSnapshot.js';
import { parseRuntimeProviderFile, resolveRuntimeProviderCandidates, resolveRuntimeProviderLayers } from '../../infra/config/runtime-provider/loader.js';
import { collectProjectLegacyProviderSignals } from '../../infra/config/runtime-provider/legacy-signals.js';
import { determineProviderConfigMode, type LegacyProviderSignal } from '../../infra/config/runtime-provider/mode.js';
import { initialAssignmentProfile, normalizeRuntimeProfileOptions } from '../../infra/config/runtime-provider/environment.js';
import { getEffectiveRuntimeProviderFile, hasActiveProviderContent, type RuntimeProviderFile, type RuntimeProviderSection } from '../../infra/config/runtime-provider/schema.js';
import { RuntimeRoutingRuleError, flattenProfiles, requireRouterProfile, requireRoutingTier, validateInternalAgentAssignment, validatePoolFallback,
  validateRoutingTierConsistency, validateRuntimeProviderSection } from '../../infra/config/runtime-provider/policy.js';
import { validateMcpSectionReferences } from '../../infra/config/runtime-provider/mcp-schema.js';
import { invalidateGlobalConfigCache } from '../../infra/config/global/globalConfig.js';
import { withGlobalConfigDirOverride } from '../../infra/config/paths.js';
import { resolveConfigValueWithSource } from '../../infra/config/resolveConfigValue.js';
import { resolveDaemonConfigDirectory } from '../../infra/daemon/ipcEndpoint.js';
import { readDaemonOwner } from '../../infra/daemon/owner.js';
import { providerSupportsIsolatedStructuredExecution } from '../../infra/providers/provider-capabilities.js';
import { isProviderType } from '../../shared/types/provider.js';
import { connectConversationIpc, conversationFeatures } from '../daemon/conversationReadiness.js';
import { connectOrStartIndependentDaemon } from '../daemon/lifecycle.js';
import { ConversationIpcClient } from '../manager/conversationIpcClient.js';
import { settingsSchema } from './settings-fields.js';
import { LegacySettingsMigrationError, protectSettingsYaml, ProtectedSettingsError, redactSettingsDiagnostic, restoreSettingsYaml,
  SETTINGS_CREDENTIAL_MASK, UnmaskedSettingsDraftError } from './settings-privacy.js';
import { readSettingsScope } from './settings-scope.js';

// Each replaced YAML value occupies at least one byte in the saved file.
export const MAX_SETTINGS_DRAFT_BYTES = SETTINGS_CREDENTIAL_MASK.length * MAX_SETTINGS_YAML_BYTES;
export const SETTINGS_YAML_REQUEST_BYTE_LIMIT = 6 * MAX_SETTINGS_DRAFT_BYTES + 512;
export const settingsYamlEditSchema = z.object({
  content: z.string(),
  revision: z.string().regex(/^[a-f0-9]{64}$/u),
}).strict();

const concurrencySchema = z.object({ concurrency: ProjectConcurrencySchema }).strict();

export class DashboardSettingsError extends Error {
  constructor(readonly status: number, message: string, options?: ErrorOptions,
    readonly detail?: { readonly key: string; readonly variables?: Readonly<Record<string, string>> }
      | { readonly reason: 'protectedSettingsDraft' }) {
    super(message, options);
  }
}

export async function readDashboardSettings(directory: string, projectDirectory: string) {
  try {
    const concurrency = await readProjectConcurrency(projectDirectory);
    if (concurrency !== null) return { concurrency, inputConcurrency: concurrency };
    const { value } = withGlobalConfigDirOverride(directory, () => {
      invalidateGlobalConfigCache();
      try { return resolveConfigValueWithSource(projectDirectory, 'concurrency'); }
      finally { invalidateGlobalConfigCache(); }
    });
    return { concurrency, inputConcurrency: value };
  } catch (cause) { throw new DashboardSettingsError(422, '.takt/config.yaml から並行実行数を読み込めませんでした。', { cause }); }
}

export async function saveDashboardSettings(directory: string, projectDirectory: string, input: unknown) {
  const settings = concurrencySchema.safeParse(input);
  if (!settings.success) throw new DashboardSettingsError(400, '並行実行数には 1〜10 の整数を指定してください。');
  try { return { concurrency: await saveProjectConcurrency(projectDirectory, settings.data.concurrency, join(directory, 'web-ui'), AbortSignal.timeout(5_000)) }; }
  catch (cause) { throw new DashboardSettingsError(422, '.takt/config.yaml に並行実行数を保存できませんでした。', { cause }); }
}

export async function readDashboardSettingsYaml(directory: string, target: SettingsYamlTarget) {
  try {
    const snapshot = await readSettingsYaml(target);
    const { revision } = await readSettingsScope(directory, target, snapshot);
    return { content: protectSettingsYaml(snapshot.content, target.file).content, revision };
  } catch (cause) {
    if (cause instanceof LegacySettingsMigrationError) throw settingsMigrationRequired();
    throw new DashboardSettingsError(422, `${target.file} を開けませんでした。`, { cause }, { key: 'settings.loadFailed' });
  }
}

export function settingsMigrationRequired(): DashboardSettingsError {
  return new DashboardSettingsError(422, '認証情報を credentials.yaml または環境変数に移してから設定を読み直してください。',
    undefined, { key: 'settings.credentialMigrationRequired' });
}

export function settingsDraftReloadRequired(): DashboardSettingsError {
  return new DashboardSettingsError(409, '下書きが現在の認証情報の保護形式に対応していません。設定を読み直してください。', undefined,
    { reason: 'protectedSettingsDraft' });
}

export function validateDashboardSettingsYaml(target: SettingsYamlTarget, content: string): RuntimeProviderFile | undefined {
  let value: Record<string, unknown> | null;
  try { value = parseSettingsYaml(content).toJS(); }
  catch (cause) {
    const message = cause instanceof Error && cause.message.startsWith('YAML の') ? cause.message : 'YAML の構造を確認してください。';
    throw new DashboardSettingsError(422, message, { cause });
  }
  if (target.file === 'runtime.yaml') {
    if (value == null) return;
    const result = settingsSchema('runtime.yaml', target.scope).safeParse(value);
    if (!result.success) throwSettingsYamlIssue(result.error.issues[0]?.path);
    if (result.data.mcp !== undefined) {
      try { validateMcpSectionReferences(result.data.mcp); }
      catch (cause) {
        throw new DashboardSettingsError(422, 'runtime.yaml の MCP サーバーと割り当ての参照を確認してください。', { cause },
          { key: 'settings.invalidMcpReferences' });
      }
    }
    return result.data;
  }
  const schema = settingsSchema('config.yaml', target.scope);
  const result = schema.safeParse(omitDeprecatedAssistantGherkin(value ?? {}).config);
  if (!result.success) throwSettingsYamlIssue(result.error.issues[0]?.path);
  return undefined;
}

function throwSettingsYamlIssue(path: readonly PropertyKey[] | undefined): never {
  const first = path?.[0];
  const field = typeof first === 'string' && /^[a-z_]+$/u.test(first)
    ? first : undefined;
  throw new DashboardSettingsError(422, field ? `YAML の ${field} の値を確認してください。` : 'YAML の設定項目を確認してください。', undefined,
    field === undefined ? { key: 'settings.invalidSettings' } : { key: 'settings.invalidSetting', variables: { name: field } });
}

export async function saveDashboardSettingsYaml(directory: string, target: SettingsYamlTarget, input: unknown) {
  const edit = settingsYamlEditSchema.safeParse(input);
  if (!edit.success) throw new DashboardSettingsError(400, 'YAML と読み込み時のリビジョンが必要です。', undefined,
    { key: 'settings.invalidSaveInput' });
  const { content, revision } = edit.data;
  if (Buffer.byteLength(content, 'utf8') > MAX_SETTINGS_DRAFT_BYTES) {
    throw new DashboardSettingsError(413, 'YAML の下書きが大きすぎます。', undefined, { key: 'settings.draftLimit' });
  }
  try {
    let response: { content: string; revisionFor: (revision: string) => string } | undefined;
    const saved = await updateSettingsYaml(target, join(directory, 'web-ui'), AbortSignal.timeout(5_000), async (current) => {
      const scope = await readSettingsScope(directory, target, current);
      if (scope.legacyRevision === revision) throw settingsDraftReloadRequired();
      if (scope.revision !== revision) throw new SettingsYamlConflict('Settings scope changed');
      try { parseSettingsYaml(content); }
      catch { throw new DashboardSettingsError(422, 'YAML の構文を確認してください。', undefined, { key: 'settings.invalidYaml' }); }
      const restored = restoreSettingsYaml(current.content, content, target.file);
      if (Buffer.byteLength(restored, 'utf8') > MAX_SETTINGS_YAML_BYTES) {
        throw new DashboardSettingsError(413, 'YAML は 256 KiB まで保存できます。', undefined, { key: 'settings.saveLimit' });
      }
      const candidate = validateDashboardSettingsYaml(target, restored);
      await validateSettingsCombination(directory, target, candidate, restored);
      if ((await readSettingsScope(directory, target, current)).revision !== revision) throw new SettingsYamlConflict('Settings scope changed');
      const protectedCandidate = protectSettingsYaml(restored, target.file);
      // Finish constructing the public response before the edit can be committed.
      response = { content: protectedCandidate.content, revisionFor: scope.revisionFor };
      return restored;
    });
    if (response === undefined) throw new Error('Missing protected settings response');
    const nextRevision = response.revisionFor(saved.revision);
    return { revision: nextRevision, content: response.content };
  } catch (cause) {
    if (cause instanceof DashboardSettingsError) throw cause;
    if (cause instanceof UnmaskedSettingsDraftError) throw settingsDraftReloadRequired();
    if (cause instanceof SettingsYamlConflict) {
      throw new DashboardSettingsError(409, '開いたあとにファイルが変更されました。読み直してから保存してください。', { cause },
        { key: 'settings.saveConflict' });
    }
    if (cause instanceof LegacySettingsMigrationError) throw settingsMigrationRequired();
    if (cause instanceof ProtectedSettingsError) {
      throw new DashboardSettingsError(422, '認証情報は credentials.yaml または環境変数に設定してください。', undefined,
        { key: 'settings.credentialGuidance' });
    }
    throw new DashboardSettingsError(422, `${target.file} を保存できませんでした。`, undefined, { key: 'settings.saveFailed' });
  }
}

async function validateSettingsCombination(directory: string, target: SettingsYamlTarget,
  candidate: RuntimeProviderFile | undefined, source: string): Promise<void> {
  const projectDirectory = target.scope === 'project' ? target.directory : undefined;
  const runtimeEdit = target.file === 'runtime.yaml';
  async function readLayer(scope: SettingsYamlTarget['scope'], root: string | undefined) {
    async function read(file: SettingsYamlTarget['file']): Promise<string> {
      if (scope === target.scope && file === target.file) return source;
      return root === undefined ? '' : (await readSettingsYaml({ scope, file, directory: root })).content;
    }
    const [config, runtime] = await Promise.all([read('config.yaml'), read('runtime.yaml')]);
    return { config, runtime };
  }

  const [globalSource, projectSource] = await Promise.all([
    readLayer('global', directory), readLayer('project', projectDirectory),
  ]);
  function diagnosticName(name: string, project: typeof projectSource): string {
    return redactSettingsDiagnostic(name, [
      ['config.yaml', globalSource.config], ['runtime.yaml', globalSource.runtime],
      ['config.yaml', project.config], ['runtime.yaml', project.runtime],
    ]);
  }
  let globalRuntime: RuntimeProviderFile | undefined;
  let globalConfig: ReturnType<typeof GlobalConfigManager.readSource>;

  function readProjectContext(projectCwd: string, configSource: string) {
    return withGlobalConfigDirOverride(directory, () => {
      const project = readProjectConfigSource(getProjectConfigPath(projectCwd), configSource);
      const legacy = withConfigSnapshot({ projectDir: projectCwd, global: globalConfig.config, project: project.config,
        globalTrace: globalConfig.trace, projectTrace: project.trace }, () => collectProjectLegacyProviderSignals(projectCwd));
      return { config: project.config, legacy };
    });
  }

  function validateContext(project: RuntimeProviderFile | undefined, projectConfigDir: string,
    projectContext: ReturnType<typeof readProjectContext>, sources: typeof projectSource): void {
    const finalReview = projectContext.config.manager?.finalReview ?? globalConfig.config.manager?.finalReview;
    const finalReviewEnabled = finalReview?.enabled === true;
    const finalReviewCandidates: (RuntimeProviderSection | undefined)[] = [];
    const displayName = (name: string) => diagnosticName(name, sources);
    try {
      const validateMerged = runtimeEdit ? (merged: RuntimeProviderFile | undefined) => validateCompanionProfiles(merged, displayName) : undefined;
      const resolutions = runtimeEdit || finalReviewEnabled
        ? resolveRuntimeProviderCandidates(globalRuntime, project, projectConfigDir, validateMerged)
        : [resolveRuntimeProviderLayers(globalRuntime, project, { projectConfigDir })];
      for (const resolved of resolutions) {
        const effective = getEffectiveRuntimeProviderFile(resolved.runtimeFile);
        assertCompatibleProviderMode(effective, projectContext.legacy);
        if (finalReviewEnabled) finalReviewCandidates.push(effective?.provider);
        if (!runtimeEdit || effective?.provider === undefined) continue;
        // Each named selection is evaluated separately; validate only the selected fields here.
        validateRuntimeProviderSection({ ...effective.provider, assignments: undefined }, resolved.assignmentOrigins, (name, profile) => {
          try { normalizeRuntimeProfileOptions(name, profile, resolved.profileOrigins); }
          catch {
            const profileName = displayName(name);
            throw new DashboardSettingsError(422, `プロファイル「${profileName}」の options がプロバイダーの設定規則に適合しません。`,
              undefined, { key: 'settings.invalidProfileOptions', variables: { name: profileName } });
          }
        });
        for (const [key, assignment] of Object.entries(effective.provider.targets?.internal_agents ?? {})) {
          validateInternalAgentAssignment(key, assignment);
        }
        const autoRouting = effective.provider.auto_routing;
        if (autoRouting !== undefined && hasActiveProviderContent(effective.provider)) {
          requireRouterProfile(autoRouting.router_profile);
          const tiersByProfile = new Map<string, RoutingTier>();
          for (const [name, pool] of Object.entries(autoRouting.pools ?? {})) {
            for (const candidate of pool.candidates) {
              const tier = requireRoutingTier(candidate.tier, name, candidate.profile);
              validateRoutingTierConsistency(candidate.profile, tiersByProfile.get(candidate.profile), tier);
              tiersByProfile.set(candidate.profile, tier);
            }
            validatePoolFallback(name, pool.candidates, pool.fallback_profile);
          }
        }
      }
      for (const section of finalReviewCandidates) {
        const provider = section !== undefined && hasActiveProviderContent(section)
          ? resolveManagerFinalReviewRuntimeProvider(section, displayName)
          : resolveNonWorkflowProviderModelFromConfig({ project: projectContext.config, global: globalConfig.config }).provider;
        if (provider !== undefined && providerSupportsIsolatedStructuredExecution(provider) !== true) {
          throw new DashboardSettingsError(422, 'Manager の最終レビューには隔離された構造化出力に対応するプロバイダーが必要です。',
            undefined, { key: 'settings.unsupportedManagerFinalReviewProvider' });
        }
      }
    } catch (error) {
      throwRuntimeSettingsError(error, displayName);
    }
  }

  try {
    globalRuntime = runtimeEdit && target.scope === 'global' ? candidate : parseRuntimeProviderFile('global runtime.yaml', globalSource.runtime);
    const project = runtimeEdit && target.scope === 'project' ? candidate : parseRuntimeProviderFile('project runtime.yaml', projectSource.runtime);
    globalConfig = withGlobalConfigDirOverride(directory,
      () => GlobalConfigManager.readSource(join(directory, 'config.yaml'), globalSource.config));
    const projectContext = readProjectContext(projectDirectory ?? directory, projectSource.config);
    const projectConfigDir = projectDirectory === undefined ? directory : getProjectConfigDir(projectDirectory);
    validateContext(project, projectConfigDir, projectContext, projectSource);
  } catch (error) {
    throwRuntimeSettingsError(error, (name) => diagnosticName(name, projectSource));
  }

  if (target.scope === 'global') {
    const { projects } = await readProjectRegistry(directory);
    for (const { available, canonicalDirectory } of projects) {
      if (!available) continue;
      const project = await readLayer('project', canonicalDirectory);
      const runtime = parseRuntimeProviderFile('project runtime.yaml', project.runtime);
      const projectContext = readProjectContext(canonicalDirectory, project.config);
      validateContext(runtime, getProjectConfigDir(canonicalDirectory), projectContext, project);
    }
  }
}

function resolveManagerFinalReviewRuntimeProvider(section: RuntimeProviderSection, displayName: (name: string) => string) {
  const assignment = section.targets?.internal_agents?.['manager-final-review'] ?? section.defaults;
  const name = initialAssignmentProfile(assignment);
  if (name === undefined) throw new Error('Manager final review requires a fixed profile or ladder');
  const profile = flattenProfiles(section.profiles ?? {}).get(name);
  if (profile === undefined) throwUnknownRuntimeReference('profile', displayName(name));
  if (!isProviderType(profile.provider)) throw new Error('Manager final review profile must define a provider');
  return profile.provider;
}

function validateCompanionProfiles(runtimeFile: RuntimeProviderFile | undefined, displayName: (name: string) => string): void {
  const provider = runtimeFile?.provider;
  if (provider === undefined) return;
  const profiles = provider.profiles ?? {};
  const targets = [provider.targets, ...Object.values(provider.assignments ?? {}).map((assignment) => assignment.targets)];
  for (const targetMap of targets) {
    for (const { profile } of Object.values(targetMap?.companions ?? {})) {
      if (!Object.hasOwn(profiles, profile)) throwUnknownRuntimeReference('profile', displayName(profile));
    }
  }
}

function throwUnknownRuntimeReference(kind: 'profile' | 'pool', name: string): never {
  const pool = kind === 'pool';
  throw new DashboardSettingsError(422, `${pool ? 'プール' : 'プロファイル'}「${name}」が定義されていません。`, undefined,
    { key: pool ? 'settings.unknownPool' : 'settings.unknownProfile', variables: { name } });
}

function throwRuntimeSettingsError(error: unknown, displayName: (name: string) => string): never {
  if (error instanceof DashboardSettingsError) throw error;
  if (error instanceof RuntimeRoutingRuleError) {
    const messages = {
      unknownInternalAgent: '内部エージェントには selector、assistant、loop-judge、manager-final-review、review-completion-judge のいずれかを指定してください。',
      internalAgentPool: '内部エージェントにはプールを割り当てられません。profile または ladder を指定してください。',
      missingRouterProfile: '自動ルーティングには router_profile を指定してください。',
      missingRoutingTier: '自動ルーティングの各候補には tier を指定してください。',
      missingFallbackProfile: '自動ルーティングの各プールには fallback_profile を指定してください。',
      fallbackOutsidePool: 'フォールバックには同じプールの候補に含まれるプロファイルを指定してください。',
      conflictingRoutingTiers: '同じプロファイルを使う自動ルーティングの候補には、同じ tier を指定してください。',
    };
    throw new DashboardSettingsError(422, messages[error.rule], undefined, { key: `settings.${error.rule}` });
  }
  const reference = error instanceof Error ? /^Unknown (profile|pool) "([^"\r\n]*)" referenced by /u.exec(error.message) : null;
  if (reference) {
    throwUnknownRuntimeReference(reference[1] === 'pool' ? 'pool' : 'profile', displayName(reference[2]!));
  }
  throw new DashboardSettingsError(422, 'runtime.yaml のプロバイダーと割り当ての参照を確認してください。', undefined,
    { key: 'settings.invalidRuntimeReferences' });
}

function assertCompatibleProviderMode(runtimeFile: RuntimeProviderFile | undefined, legacyProviderSignals: LegacyProviderSignal[]): void {
  try { determineProviderConfigMode({ runtimeFile, legacyProviderSignals }); }
  catch {
    throw new DashboardSettingsError(422, 'runtime.yaml の provider と config.yaml の旧プロバイダー設定は併用できません。',
      undefined, { key: 'settings.mixedProviderConfig' });
  }
}

export async function restartDashboardDaemon(directory: string): Promise<{ restarted: true }> {
  const configDirectory = await resolveDaemonConfigDirectory(directory);
  const client = new ConversationIpcClient({ kind: 'daemon' }, undefined, {
    globalConfigDirectory: configDirectory, reconnect: false, connectDaemon: connectOrStartIndependentDaemon,
  });
  let generation: string;
  try {
    await client.connect();
    const current = client.features?.restartGeneration;
    if (current === undefined) throw new DashboardSettingsError(409, '接続中の daemon では Web からの再起動を利用できません。');
    generation = current;
    const result = await client.restartDaemon();
    if (result.kind === 'busy') {
      throw new DashboardSettingsError(409, 'run または会話を処理しています。作業が落ち着いてから再試行してください。');
    }
  } catch (cause) {
    if (cause instanceof DashboardSettingsError) throw cause;
    throw new DashboardSettingsError(503, 'daemon の再起動を受け付けたか確認できませんでした。', { cause });
  } finally { client.close(); }

  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const owner = await readDaemonOwner(configDirectory);
    const socket = owner === undefined ? undefined : await connectConversationIpc(configDirectory, owner, 'director');
    if (socket !== undefined) {
      const ready = conversationFeatures(socket)?.restartGeneration;
      socket.destroy();
      if (ready !== undefined && ready !== generation) return { restarted: true };
    }
    await delay(150);
  }
  throw new DashboardSettingsError(503, 'daemon の再接続を確認できませんでした。');
}
