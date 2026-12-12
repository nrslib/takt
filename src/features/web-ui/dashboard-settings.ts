import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod/v4';
import { ProjectConcurrencySchema, readProjectConcurrency, saveProjectConcurrency } from '../../infra/config/project/concurrency.js';
import { ProjectConfigSchema } from '../../core/models/config-schemas.js';
import { omitDeprecatedAssistantGherkin } from '../../infra/config/deprecatedAssistantConfig.js';
import { MAX_PROJECT_CONFIG_YAML_BYTES, parseProjectConfigYaml, ProjectConfigYamlConflict,
  readProjectConfigYaml, updateProjectConfigYaml } from '../../infra/config/project/configYaml.js';
import { invalidateGlobalConfigCache } from '../../infra/config/global/globalConfig.js';
import { withGlobalConfigDirOverride } from '../../infra/config/paths.js';
import { resolveConfigValueWithSource } from '../../infra/config/resolveConfigValue.js';
import { resolveDaemonConfigDirectory } from '../../infra/daemon/ipcEndpoint.js';
import { readDaemonOwner } from '../../infra/daemon/owner.js';
import { connectConversationIpc, conversationFeatures } from '../daemon/conversationReadiness.js';
import { connectOrStartIndependentDaemon } from '../daemon/lifecycle.js';
import { ConversationIpcClient } from '../manager/conversationIpcClient.js';

export const PROJECT_YAML_REQUEST_BYTE_LIMIT = 6 * MAX_PROJECT_CONFIG_YAML_BYTES + 512;
const yamlEditSchema = z.object({
  content: z.string(),
  revision: z.string().regex(/^(?:missing|[a-f0-9]{64})$/u),
}).strict();

const settingsSchema = z.object({ concurrency: ProjectConcurrencySchema }).strict();

export class DashboardSettingsError extends Error {
  constructor(readonly status: number, message: string, options?: ErrorOptions) {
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
  const settings = settingsSchema.safeParse(input);
  if (!settings.success) throw new DashboardSettingsError(400, '並行実行数には 1〜10 の整数を指定してください。');
  try { return { concurrency: await saveProjectConcurrency(projectDirectory, settings.data.concurrency, join(directory, 'web-ui'), AbortSignal.timeout(5_000)) }; }
  catch (cause) { throw new DashboardSettingsError(422, '.takt/config.yaml に並行実行数を保存できませんでした。', { cause }); }
}

export async function readDashboardProjectYaml(projectDirectory: string) {
  try { return await readProjectConfigYaml(projectDirectory); }
  catch (cause) { throw new DashboardSettingsError(422, '.takt/config.yaml を開けませんでした。', { cause }); }
}

export async function saveDashboardProjectYaml(directory: string, projectDirectory: string, input: unknown) {
  const edit = yamlEditSchema.safeParse(input);
  if (!edit.success) throw new DashboardSettingsError(400, 'YAML と読み込み時のリビジョンが必要です。');
  const { content, revision } = edit.data;
  if (Buffer.byteLength(content, 'utf8') > MAX_PROJECT_CONFIG_YAML_BYTES) {
    throw new DashboardSettingsError(413, 'YAML は 256 KiB まで保存できます。');
  }
  let value: Record<string, unknown>;
  try {
    const document = parseProjectConfigYaml(content);
    value = document.toJS() ?? {};
  } catch (cause) {
    const message = cause instanceof Error && cause.message.startsWith('YAML の') ? cause.message : 'YAML の構造を確認してください。';
    throw new DashboardSettingsError(422, message, { cause });
  }
  const validation = ProjectConfigSchema.safeParse(omitDeprecatedAssistantGherkin(value).config);
  if (!validation.success) {
    const issue = validation.error.issues[0];
    const field = issue?.path.filter((part) => typeof part !== 'symbol').join('.');
    throw new DashboardSettingsError(422, field ? `YAML の ${field} の値を確認してください。` : 'YAML の設定項目を確認してください。');
  }
  try {
    return await updateProjectConfigYaml(projectDirectory, join(directory, 'web-ui'), AbortSignal.timeout(5_000), (current) => {
      if (current.revision !== revision) throw new ProjectConfigYamlConflict('Project configuration changed');
      return content;
    });
  } catch (cause) {
    if (cause instanceof ProjectConfigYamlConflict) {
      throw new DashboardSettingsError(409, '開いたあとにファイルが変更されました。読み直してから保存してください。', { cause });
    }
    throw new DashboardSettingsError(422, '.takt/config.yaml を保存できませんでした。', { cause });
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
