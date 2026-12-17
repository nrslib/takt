import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isMap, isScalar, stringify } from 'yaml';
import { z } from 'zod/v4';
import { executeIsolatedStructuredInternalAgent } from '../../agents/agent-usecases.js';
import { GlobalConfigSchema, ProjectConfigSchema } from '../../core/models/config-schemas.js';
import { replaceSettingsYamlScalar, settingsYamlMapping, type SettingsChatProposal, type SettingsChatReply } from '../../core/models/settings-yaml.js';
import { RUNTIME_PROVIDER_VERSION } from '../../infra/config/runtime-provider/constants.js';
import { RuntimeProviderFileSchema } from '../../infra/config/runtime-provider/schema.js';
import { MAX_SETTINGS_YAML_BYTES, parseSettingsYaml, type SettingsYamlTarget } from '../../infra/config/settingsYaml.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitive-text.js';
import { DashboardSettingsError, readDashboardSettingsYaml, settingsYamlEditSchema, validateDashboardSettingsYaml } from './dashboard-settings.js';
import { resolveEditorChatProvider } from './editor-chat-provider.js';
import { settingsFields } from './settings-fields.js';

const MAX_CHAT_TEXT = 4_000;
const MAX_HISTORY_MESSAGES = 12;
const MAX_CHANGES = 8;
export const SETTINGS_CHAT_REQUEST_BYTES = 6 * (MAX_SETTINGS_YAML_BYTES + MAX_CHAT_TEXT * (MAX_HISTORY_MESSAGES + 1)) + 1024;

const requestSchema = settingsYamlEditSchema.extend({
  message: z.string().trim().min(1).max(MAX_CHAT_TEXT),
  history: z.array(z.strictObject({ role: z.enum(['user', 'assistant']), text: z.string().max(MAX_CHAT_TEXT) })).max(MAX_HISTORY_MESSAGES),
});
const valueSchema = z.union([z.boolean(), z.number(), z.string().max(32)]);
const replySchema = z.strictObject({
  message: z.string().trim().min(1).max(MAX_CHAT_TEXT),
  changes: z.array(z.strictObject({ key: z.string().max(64), value: valueSchema })).max(MAX_CHANGES),
});
const outputSchema = z.toJSONSchema(replySchema, { io: 'input' });

const configFields = {
  concurrency: ProjectConfigSchema.shape.concurrency.unwrap(),
  task_poll_interval_ms: ProjectConfigSchema.shape.task_poll_interval_ms.unwrap(),
  interactive_preview_steps: ProjectConfigSchema.shape.interactive_preview_steps.unwrap(),
  minimal_output: ProjectConfigSchema.shape.minimal_output.unwrap(),
};
const globalFields = { ...configFields, notification_sound: GlobalConfigSchema.shape.notification_sound.unwrap() };
const companion = RuntimeProviderFileSchema.shape.companion.unwrap().shape;
const runtimeFields = {
  'companion.enabled': companion.enabled.unwrap(),
  'companion.review_mode': companion.review_mode.unwrap(),
  'companion.fix_policy': companion.fix_policy.unwrap(),
  'loop_analysis.enabled': RuntimeProviderFileSchema.shape.loop_analysis.unwrap().shape.enabled,
};
type Scalar = z.infer<typeof valueSchema>;
type Draft = ReturnType<typeof parseSettingsYaml>;
type EditableFields = Readonly<Record<string, z.ZodType<Scalar>>>;
type MappingPosition = { start: number; end: number; flow: boolean; empty: boolean };
type EditableLeaf = { value: Scalar; start: number; end: number; block: boolean }
  | { value: null; path: readonly string[]; parent?: MappingPosition };

const systemPrompt = `You help users understand and adjust TAKT settings. Reply in the user's language.
Use the supplied settings guide as the source for field names, example values and defaults. Scope and file identify the selected document.
Only editableFields contains values from the draft. A null current value means the setting is absent; the guide may show a default or inheritance rule.
Never assume the values of other fields. Do not ask for private configuration, credentials or full files.
Return changes: [] when answering, asking a follow-up question, or explaining settings outside editableFields.
When proposing edits, use only keys and scalar values permitted by editableFields. Include only requested changes.
Explain the trade-offs when relevant. The user can review and apply a proposal to a draft and then save separately.`;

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

  const editable: EditableFields = target.file === 'runtime.yaml' ? runtimeFields
    : target.scope === 'global' ? globalFields : configFields;
  const editableFields = Object.entries(editable).flatMap(([key, schema]) => {
    const leaf = editableLeaf(draft, key, schema);
    return leaf === undefined ? [] : [{ key, current: leaf.value, schema: z.toJSONSchema(schema, { io: 'input' }) }];
  });
  const guide = settingsFields(target.file, target.scope);
  const prompt = JSON.stringify({ file: target.file, scope: target.scope, guide, editableFields,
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

function editableLeaf(draft: Draft, key: string, schema: z.ZodType<Scalar>): EditableLeaf | undefined {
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

function buildProposal(draft: Draft, source: string, target: SettingsYamlTarget, editable: EditableFields,
  changes: z.infer<typeof replySchema>['changes']): SettingsChatProposal | null {
  const preview: SettingsChatProposal['changes'][number][] = [];
  const seen = new Set<string>();
  const emptyRuntime = target.file === 'runtime.yaml' && (!isMap(draft.contents) || draft.contents.items.length === 0);
  // Source offsets preserve the original bytes and numeric precision of untouched settings.
  let content = source;
  let current = draft;
  for (const { key, value } of changes) {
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

function insertSetting(source: string, draft: Draft, path: readonly string[], value: Scalar, parent: MappingPosition | undefined): string {
  const entry = path.reduceRight<Scalar | object>((child, key) => ({ [key]: child }), value);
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
