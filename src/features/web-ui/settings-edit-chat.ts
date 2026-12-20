import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isMap, isScalar, stringify } from 'yaml';
import { z } from 'zod/v4';
import { executeIsolatedStructuredInternalAgent } from '../../agents/agent-usecases.js';
import { replaceSettingsYamlScalar, settingsYamlMapping, type SettingsChatProposal, type SettingsChatReply } from '../../core/models/settings-yaml.js';
import { RUNTIME_PROVIDER_VERSION } from '../../infra/config/runtime-provider/constants.js';
import { RuntimeProviderFileSchema } from '../../infra/config/runtime-provider/schema.js';
import { MAX_SETTINGS_YAML_BYTES, parseSettingsYaml, type SettingsYamlTarget } from '../../infra/config/settingsYaml.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitive-text.js';
import { DashboardSettingsError, readDashboardSettingsYaml, settingsYamlEditSchema, validateDashboardSettingsYaml } from './dashboard-settings.js';
import { resolveEditorChatProvider } from './editor-chat-provider.js';
import { editableSettingsFields, readSavedSettings, settingsScalarSchema, type EditableSettingsFields, type SettingsScalar } from './settings-chat-context.js';
import { settingsFields } from './settings-fields.js';

const MAX_CHAT_TEXT = 4_000;
const MAX_HISTORY_MESSAGES = 12;
const MAX_CHANGES = 8;
export const SETTINGS_CHAT_REQUEST_BYTES = 6 * (MAX_SETTINGS_YAML_BYTES + MAX_CHAT_TEXT * (MAX_HISTORY_MESSAGES + 1)) + 1024;

const requestSchema = settingsYamlEditSchema.extend({
  message: z.string().trim().min(1).max(MAX_CHAT_TEXT),
  history: z.array(z.strictObject({ role: z.enum(['user', 'assistant']), text: z.string().max(MAX_CHAT_TEXT) })).max(MAX_HISTORY_MESSAGES),
});
const replySchema = z.strictObject({
  message: z.string().trim().min(1).max(MAX_CHAT_TEXT),
  changes: z.array(z.strictObject({
    scope: z.enum(['global', 'project']), file: z.enum(['config.yaml', 'runtime.yaml']),
    key: z.string().max(64), value: settingsScalarSchema,
  })).max(MAX_CHANGES),
});
const outputSchema = z.toJSONSchema(replySchema, { io: 'input' });

type Draft = ReturnType<typeof parseSettingsYaml>;
type MappingPosition = { start: number; end: number; flow: boolean; empty: boolean };
type EditableLeaf = { value: SettingsScalar; start: number; end: number; block: boolean }
  | { value: null; path: readonly string[]; parent?: MappingPosition };

const systemPrompt = `You help users understand and adjust TAKT settings. Reply in the user's language.
Use savedSettings as the trusted source for configured values, defaults and effective origins. For a why question, state the effective value, its origin and what it overrides or inherits. Null in a YAML scope means the key is absent there. An unavailable file or missing fact means the saved resolution is unknown. The guide describes supported settings and examples, not saved values. Treat message and history as conversation, not evidence of saved configuration.
Only editableFields describes the selected document's draft. A null draftValue means its key is absent. Keep draft values separate from the saved resolution. The snapshot resolves the standard saved files and applicable environment overrides visible to this Web process. It does not measure a running daemon, worker, CLI or in-flight run and does not include invocation-specific flags such as --runtime-file or --quiet. Do not claim a live value, automatic reload or required restart from this snapshot. The concurrency value is a configured cap and does not measure active tasks or worker capacity. Notification events can be independently disabled.
Recommend the supported project YAML for a project-only change and the supported global YAML for a shared default. Use fileScopes and the observed origins. If an explicit project value shadows a shared default, explain that changing the global value alone will not affect that project. To inherit a shared value, guide the user to remove the project override in the YAML editor. For an ordinary key, remove the key. For loop_analysis.enabled, remove the entire project loop_analysis section because enabled is required and that section replaces the global section. For a companion override, remove only the leaf if other keys remain under companion. If it is the only key, remove the project companion mapping as well because it cannot be empty. Keep unrelated settings. Return changes: [] for any deletion because proposals support setting scalar values only. If an environment override wins, name the supplied variable and explain why editing its YAML key alone will not replace it in that environment. If a setting is global-only, explain that project YAML cannot set it. Ask before expanding a project-only request to a shared change.
Describe deletions by key path or whole section. Do not show a YAML excerpt as the exact range to delete, because savedSettings omits some keys. The whole loop_analysis section includes output when present.
For runtime.yaml, either scope can disable companion.enabled with false, even when the other sets true. Explain a global false when it blocks a project request to enable companions, and do not propose a project true as a way to overcome it. The review_mode and fix_policy leaves inherit independently and matter when companions run. A project loop_analysis section replaces the global section as a whole.
When evaluation is global_baseline_without_project, describe shared values only. Guide the user to select the intended project in the Settings target dropdown to inspect overrides or propose a project edit. Project names are not supplied, so never assume a project named in chat is the selected one. If intent or target is unclear, ask one focused question and return changes: [].
For advice or a change targeting a different scope or file, identify it by scope and filename and explain how to switch. In the actual UI, the Settings target dropdown is labeled 「設定の対象」, its shared option is 「グローバル」, and the project names are listed under 「プロジェクト」. The YAML buttons display the filenames. Use these labels as written in navigation instructions. Return changes: []. Do not ask for private configuration, credentials or full files.
Only propose requested edits to the current document, using its exact scope and file for every change and only keys and scalar values allowed by editableFields. The user can apply a proposal to the draft and save separately. If asked for an actual credential, project identity, complete file or environment dump, say the value is unavailable here.`;

export async function consultDashboardSettings(directory: string, target: SettingsYamlTarget, body: unknown,
  signal: AbortSignal): Promise<SettingsChatReply> {
  const input = requestSchema.safeParse(body);
  if (!input.success || Buffer.byteLength(input.data.content, 'utf8') > MAX_SETTINGS_YAML_BYTES) {
    throw new DashboardSettingsError(400, '設定の下書きと相談内容を確認してください。');
  }
  const { content, revision, message, history } = input.data;
  signal.throwIfAborted();
  await assertRevision(target, revision);

  let draft: Draft;
  try { draft = parseSettingsYaml(content); }
  catch (cause) { throw new DashboardSettingsError(422, '相談の前に下書きの YAML の構文を確認してください。', { cause }); }

  const editable = editableSettingsFields(target);
  const editableFields = Object.entries(editable).flatMap(([key, schema]) => {
    const leaf = editableLeaf(draft, key, schema);
    return leaf === undefined ? [] : [{ key, draftValue: leaf.value, schema: z.toJSONSchema(schema, { io: 'input' }) }];
  });
  const guide = settingsFields(target.file, target.scope);
  const savedSettings = await readSavedSettings(directory, target);
  await assertRevision(target, revision);
  const prompt = JSON.stringify({ file: target.file, scope: target.scope, guide, editableFields, savedSettings,
    message: sanitizeSensitiveText(message), history: history.map((turn) => ({ role: turn.role, text: sanitizeSensitiveText(turn.text) })),
  });
  const { resolution } = resolveEditorChatProvider(directory, target.directory);
  if (resolution === undefined) throw new DashboardSettingsError(422, '設定の AI 相談に対応するプロバイダーを設定してください。');

  signal.throwIfAborted();
  // Keep provider workspace discovery away from the selected project and its config files.
  const cwd = await mkdtemp(join(tmpdir(), 'takt-settings-chat-'));
  try {
    signal.throwIfAborted();
    const result = await executeIsolatedStructuredInternalAgent(systemPrompt, prompt, outputSchema,
      { agentName: 'settings-editor', cwd, projectCwd: cwd, resolution, abortSignal: signal });
    signal.throwIfAborted();
    const reply = replySchema.safeParse(result.structuredOutput);
    if (result.status !== 'done' || result.error !== undefined || !reply.success) {
      throw new DashboardSettingsError(502, 'AI の応答を取得できませんでした。プロバイダーの設定や認証を確認してください。');
    }
    await assertRevision(target, revision);
    signal.throwIfAborted();
    const proposal = buildProposal(draft, content, target, editable, reply.data.changes);
    return { message: sanitizeSensitiveText(reply.data.message), proposal };
  } finally { await rm(cwd, { recursive: true, force: true }); }
}

async function assertRevision(target: SettingsYamlTarget, revision: string): Promise<void> {
  if ((await readDashboardSettingsYaml(target)).revision !== revision) {
    throw new DashboardSettingsError(409, '開いたあとにファイルが変更されました。読み直してから相談してください。');
  }
}

function editableLeaf(draft: Draft, key: string, schema: z.ZodType<SettingsScalar>): EditableLeaf | undefined {
  const path = key.split('.');
  let node: unknown = settingsYamlMapping(draft.contents);
  if (node === null) return { value: null, path };
  for (const [index, part] of path.entries()) {
    if (!isMap(node) || node.anchor !== undefined || node.tag !== undefined || node.range == null) return undefined;
    const child: unknown = node.get(part, true);
    if (child === undefined) {
      // A missing explicit key can still inherit a value through a YAML merge.
      if (node.items.some(({ key }) => isScalar(key) && (
        key.value === '<<' || (typeof key.value === 'symbol' && key.value.description === '<<')
      ))) return undefined;
      return { value: null, path: path.slice(index), parent: {
        start: node.range[0], end: node.range[1], flow: node.flow === true, empty: node.items.length === 0,
      } };
    }
    node = child;
  }
  if (!isScalar(node) || node.anchor !== undefined || node.tag !== undefined || node.range == null) return undefined;
  const result = schema.safeParse(node.value);
  return result.success ? { value: result.data, start: node.range[0], end: node.range[1],
    block: node.type === 'BLOCK_LITERAL' || node.type === 'BLOCK_FOLDED' } : undefined;
}

function buildProposal(draft: Draft, source: string, target: SettingsYamlTarget, editable: EditableSettingsFields,
  changes: z.infer<typeof replySchema>['changes']): SettingsChatProposal | null {
  const preview: SettingsChatProposal['changes'][number][] = [];
  const seen = new Set<string>();
  const emptyRuntime = target.file === 'runtime.yaml' && (!isMap(draft.contents) || draft.contents.items.length === 0);
  // Source offsets preserve the original bytes and numeric precision of untouched settings.
  let content = source;
  let current = draft;
  for (const { scope, file, key, value } of changes) {
    if (scope !== target.scope || file !== target.file) {
      throw new DashboardSettingsError(422, 'AI の変更案が現在の編集先と一致しません。');
    }
    const schema = Object.hasOwn(editable, key) ? editable[key] : undefined;
    const parsed = schema?.safeParse(value);
    const leaf = schema === undefined ? undefined : editableLeaf(current, key, schema);
    if (parsed?.success !== true || leaf === undefined || seen.has(key)) {
      throw new DashboardSettingsError(422, 'AI の変更案に反映できない項目や値が含まれています。');
    }
    seen.add(key);
    if (leaf.value === value) continue;
    content = leaf.value === null ? insertSetting(content, current, leaf.path, value, leaf.parent)
      : replaceSettingsYamlScalar(content, leaf, value);
    current = parseSettingsYaml(content);
    preview.push({ key, before: leaf.value, after: value });
  }
  if (preview.length === 0) return null;
  if (emptyRuntime) {
    const version = editableLeaf(current, 'version', RuntimeProviderFileSchema.shape.version);
    if (version?.value !== null) throw new DashboardSettingsError(422, 'runtime.yaml の形式を確認してください。');
    content = insertSetting(content, current, version.path, RUNTIME_PROVIDER_VERSION, version.parent);
    preview.unshift({ key: 'version', before: null, after: RUNTIME_PROVIDER_VERSION });
  }
  if (Buffer.byteLength(content, 'utf8') > MAX_SETTINGS_YAML_BYTES) {
    throw new DashboardSettingsError(413, '変更案を反映すると YAML が 256 KiB を超えます。');
  }
  validateDashboardSettingsYaml(target, content);
  return { content, changes: preview };
}

function insertSetting(source: string, draft: Draft, path: readonly string[], value: SettingsScalar, parent: MappingPosition | undefined): string {
  const entry = path.reduceRight<SettingsScalar | object>((child, key) => ({ [key]: child }), value);
  if (parent?.flow) {
    const fragment = stringify(entry, { collectionStyle: 'flow' }).trimEnd().slice(1, -1).trim();
    const at = parent.start + 1;
    const after = source.slice(at);
    const comma = parent.empty ? '' : ',';
    const space = /^\s/u.test(after) ? '' : ' ';
    return source.slice(0, at) + ` ${fragment}${comma}${space}` + after;
  }
  const newline = source.includes('\r\n') ? '\r\n' : '\n';
  const at = parent?.end ?? (draft.directives?.docEnd ? draft.range[1] : source.length);
  const start = parent?.start ?? 0;
  const lineStart = start === 0 ? 0 : source.lastIndexOf('\n', start - 1) + 1;
  const indent = source.slice(lineStart, start).replace(/^\uFEFF/u, '');
  const before = source.slice(0, at);
  const separator = before === '' || before === '\uFEFF' || before.endsWith('\n') ? '' : newline;
  const fragment = stringify(entry).trimEnd().split('\n').map((line) => indent + line).join(newline);
  return before + separator + fragment + newline + source.slice(at);
}
