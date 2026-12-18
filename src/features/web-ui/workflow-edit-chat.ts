import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod/v4';
import { executeIsolatedStructuredInternalAgent } from '../../agents/agent-usecases.js';
import { invalidateGlobalConfigCache } from '../../infra/config/global/globalConfig.js';
import { resolveNonWorkflowProviderModel } from '../../infra/config/nonWorkflowProvider.js';
import { getBuiltinWorkflowsDir, withGlobalConfigDirOverride } from '../../infra/config/paths.js';
import { resolveConfigValueWithSource, resolveNonWorkflowProviderOptions } from '../../infra/config/resolveConfigValue.js';
import { providerSupportsIsolatedStructuredExecution } from '../../infra/providers/provider-capabilities.js';
import { loadTemplate } from '../../shared/prompts/index.js';
import {
  MAX_WORKFLOW_BYTES, validateWorkflowDraft, WorkflowEditorError, type WorkflowEditorScope,
} from './workflow-editor.js';

const MAX_CHAT_TEXT = 4_000;
const MAX_HISTORY_MESSAGES = 12;
const MAX_STEP_LENGTH = 500;
export const WORKFLOW_CHAT_REQUEST_BYTES = 6 * (MAX_WORKFLOW_BYTES + MAX_CHAT_TEXT * (MAX_HISTORY_MESSAGES + 1) + MAX_STEP_LENGTH) + 1024;
const requestSchema = z.object({
  content: z.string().max(MAX_WORKFLOW_BYTES),
  message: z.string().trim().min(1).max(MAX_CHAT_TEXT),
  history: z.array(z.object({ role: z.enum(['user', 'assistant']), text: z.string().max(MAX_CHAT_TEXT) }).strict()).max(MAX_HISTORY_MESSAGES),
  step: z.string().max(MAX_STEP_LENGTH).optional(),
}).strict();
const replySchema = z.object({
  message: z.string().trim().min(1).max(MAX_CHAT_TEXT),
  content: z.string().max(MAX_WORKFLOW_BYTES).nullable(),
}).strict();
const outputSchema = z.toJSONSchema(replySchema, { io: 'input' });
const exampleFiles = ['simple-mini.yaml', 'review.yaml', 'development-review.yaml'];

export async function proposeWorkflowEdit(directory: string, file: string, body: unknown, scope: WorkflowEditorScope, signal: AbortSignal) {
  const input = requestSchema.safeParse(body);
  if (!input.success || Buffer.byteLength(input.data.content, 'utf8') > MAX_WORKFLOW_BYTES) {
    throw new WorkflowEditorError(400, 'Workflow の YAML と編集依頼を確認してください。');
  }
  const cwd = scope.projectDirectory ?? scope.globalConfigDirectory;
  const { resolution, language } = withGlobalConfigDirOverride(scope.globalConfigDirectory, () => {
    invalidateGlobalConfigCache();
    try {
      const config = resolveNonWorkflowProviderModel(cwd);
      const { provider, model } = config;
      if (provider === undefined || providerSupportsIsolatedStructuredExecution(provider) !== true) {
        const detail = provider === undefined ? '' : `（${provider}）`;
        throw new WorkflowEditorError(422, `Workflow のチャット編集に対応するプロバイダーを設定してください${detail}。`);
      }
      const providerOptions = config.runtimeManaged ? config.providerOptions
        : resolveNonWorkflowProviderOptions(cwd, undefined, undefined, provider);
      return {
        resolution: { provider, model, providerOptions: providerOptions ?? {} },
        language: resolveConfigValueWithSource(cwd, 'language').value,
      };
    } finally { invalidateGlobalConfigCache(); }
  });
  const builtinExamples = await Promise.all(exampleFiles.map(async (name) => ({
    file: name,
    yaml: await readFile(join(getBuiltinWorkflowsDir(language), name), { encoding: 'utf8', signal }),
  })));
  const systemPrompt = loadTemplate('workflow_editor_system_prompt', 'en');
  const result = await executeIsolatedStructuredInternalAgent(systemPrompt, JSON.stringify({ file, ...input.data, builtinExamples }), outputSchema,
    { agentName: 'workflow-editor', cwd, projectCwd: cwd, resolution, abortSignal: signal });
  signal.throwIfAborted();
  const reply = replySchema.safeParse(result.structuredOutput);
  if (result.status !== 'done' || result.error !== undefined || !reply.success) {
    throw new WorkflowEditorError(502, '編集案を取得できませんでした。プロバイダーの設定や認証を確認してください。');
  }
  if (reply.data.content !== null && reply.data.content !== input.data.content) {
    await validateWorkflowDraft(directory, file, reply.data.content, scope);
    return reply.data;
  }
  return { message: reply.data.message, content: null };
}
