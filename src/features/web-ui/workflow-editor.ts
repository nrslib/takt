import { createHash } from 'node:crypto';
import { lstat, mkdir, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseDocument } from 'yaml';
import { z } from 'zod/v4';
import { withFileLocks } from '../../infra/daemon/fileLocks.js';
import { hasCode, readPrivateFile, writePrivateFile } from '../../infra/daemon/privateFile.js';
import { parseWorkflowRaw } from '../../infra/config/loaders/workflowRawParser.js';
import { validateDoctorGraph } from '../../infra/config/loaders/workflowDoctorGraph.js';
import type { WorkflowDiagnostic } from '../../infra/config/loaders/workflowDoctorTypes.js';
import { getRepertoireDir, withGlobalConfigDirOverride } from '../../infra/config/paths.js';
import { invalidateGlobalConfigCache } from '../../infra/config/global/globalConfig.js';
import { resolveConfigValueWithSource } from '../../infra/config/resolveConfigValue.js';
import { findDuplicateWorkflowStepName } from '../../shared/workflowStepNameValidator.js';
import { createWorkflowScaffold } from '../workflowAuthoring/template.js';
import type { ResolvedWorkflowDraftStep } from './workflow-draft-step.js';

export const MAX_WORKFLOW_BYTES = 256 * 1024;
export const WORKFLOW_EDITOR_REQUEST_BYTES = 6 * MAX_WORKFLOW_BYTES + 1024;

export class WorkflowEditorError extends Error {
  constructor(readonly status: number, message: string, options?: ErrorOptions) { super(message, options); }
}

const editSchema = z.object({
  content: z.string(),
  revision: z.string().regex(/^(?:missing|[a-f0-9]{64})$/u),
}).strict();
const yamlFilename = /^[^./\\][^/\\]*\.ya?ml$/iu;
const modifiedWorkflow = '編集中に Workflow が変更されました。読み直してください。';

async function fileInfo(path: string) {
  try { return await lstat(path); }
  catch (error) { if (hasCode(error, 'ENOENT')) return undefined; throw error; }
}

async function resolvePath(path: string): Promise<string> {
  const entry = await fileInfo(path);
  if (entry !== undefined) return realpath(path);
  return join(await resolvePath(dirname(path)), basename(path));
}

function isWithin(root: string, path: string): boolean {
  const child = relative(root, path);
  return !isAbsolute(child) && child !== '..' && !child.startsWith('..' + sep);
}

function fileSegments(file: string): string[] {
  const parts = file.split('/');
  if (!yamlFilename.test(parts.at(-1) ?? '') ||
    parts.some((part) => part.length === 0 || part.startsWith('.') || /[\\:\p{Cc}]/u.test(part))) {
    throw new WorkflowEditorError(400, 'Workflow のファイル名を確認してください。');
  }
  return parts;
}

export async function workflowEditorDirectory(parent: string, directory: string) {
  const root = await resolvePath(resolve(parent));
  const target = await resolvePath(directory);
  if (!isWithin(root, target)) throw new WorkflowEditorError(400, 'Workflow の保存先を開けません。');
  return target;
}

export async function listEditableWorkflows(directory: string): Promise<string[]> {
  const files: string[] = [];
  async function visit(relativeDirectory: string): Promise<void> {
    const entries = await readdir(join(directory, relativeDirectory), { withFileTypes: true })
      .catch((error: unknown) => {
        if (hasCode(error, 'ENOENT')) return [];
        throw error;
      });
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const relativePath = relativeDirectory === '' ? entry.name : `${relativeDirectory}/${entry.name}`;
      if (entry.isDirectory()) await visit(relativePath);
      else if (entry.isFile() && yamlFilename.test(entry.name)) files.push(relativePath);
    }
  }
  await visit('');
  return files.sort((left, right) => left.localeCompare(right));
}

async function workflowTarget(root: string, file: string): Promise<string> {
  const target = join(root, ...fileSegments(file));
  const parent = await resolvePath(dirname(target));
  if (!isWithin(root, parent)) throw new WorkflowEditorError(400, 'Workflow の保存先を開けません。');
  return join(parent, basename(target));
}

function revisionFor(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

async function readSource(target: string) {
  const entry = await fileInfo(target);
  if (entry !== undefined && !entry.isFile()) throw new WorkflowEditorError(422, 'Workflow ファイルを開けません。');
  const bytes = await readPrivateFile(target, MAX_WORKFLOW_BYTES);
  if (entry !== undefined && bytes === undefined) throw new WorkflowEditorError(409, 'Workflow が変更されました。読み直してください。');
  return { mode: entry === undefined ? 0o600 : entry.mode & 0o777, content: bytes?.toString('utf8') ?? '',
    revision: bytes === undefined ? 'missing' : revisionFor(bytes) };
}

export async function openEditableWorkflow(directory: string, file: string, draft: boolean) {
  const target = await workflowTarget(directory, file);
  const { content, revision } = await readSource(target);
  if (draft) {
    if (revision !== 'missing') throw new WorkflowEditorError(409, '同じ名前の Workflow が存在します。');
    const name = basename(target).replace(/\.ya?ml$/iu, '');
    if (!/^[\p{L}\p{N}][\p{L}\p{N}_-]*$/u.test(name)) throw new WorkflowEditorError(400, 'Workflow 名には文字・数字・ハイフン・アンダースコアを使えます。');
    const files = createWorkflowScaffold({ name, workflowPath: target, stepCount: 1, template: 'minimal' });
    return { file, content: files[0]!.content, revision };
  }
  if (revision === 'missing') throw new WorkflowEditorError(404, 'Workflow が見つかりません。');
  return { file, content, revision };
}

export type WorkflowEditorScope = { globalConfigDirectory: string; projectDirectory?: string };

export async function saveEditableWorkflow(directory: string, file: string, input: unknown, scope: WorkflowEditorScope) {
  const edit = editSchema.safeParse(input);
  if (!edit.success) throw new WorkflowEditorError(400, 'YAML と読み込み時のリビジョンが必要です。');
  const { content, revision } = edit.data;
  const signal = AbortSignal.timeout(5_000);
  return withFileLocks([join(scope.globalConfigDirectory, 'web-ui', 'workflow-editor.lock')], signal, async () => {
    const target = await workflowTarget(directory, file);
    const source = await readSource(target);
    if (source.revision !== revision) throw new WorkflowEditorError(409, modifiedWorkflow);
    validateWorkflowContent(target, content, scope);
    await mkdir(dirname(target), { recursive: true });
    const overwrite = revision !== 'missing';
    try {
      await writePrivateFile(target, content, signal, {
        directoryExists: true, mode: source.mode, overwrite,
        async beforePublish() {
          if (target !== await workflowTarget(directory, file) || (overwrite && (await readSource(target)).revision !== revision)) {
            throw new WorkflowEditorError(409, modifiedWorkflow);
          }
        },
      });
    } catch (error) {
      if (!overwrite && hasCode(error, 'EEXIST')) throw new WorkflowEditorError(409, modifiedWorkflow, { cause: error });
      throw error;
    }
    return { file, content, revision: revisionFor(content) };
  });
}

export async function validateWorkflowDraft(directory: string, file: string, content: string, scope: WorkflowEditorScope): Promise<void> {
  validateWorkflowContent(await workflowTarget(directory, file), content, scope);
}

export async function resolveWorkflowDraftSteps(directory: string, file: string, body: unknown, scope: WorkflowEditorScope): Promise<{ steps: ResolvedWorkflowDraftStep[] }> {
  const input = z.object({ content: z.string() }).strict().safeParse(body);
  if (!input.success) throw new WorkflowEditorError(400, 'Workflow の YAML を確認してください。');
  const draft = parseWorkflowContent(await workflowTarget(directory, file), input.data.content, scope);
  return { steps: draft.steps.map(({ name, call, parallel, rules }) => ({
    name,
    call: typeof call === 'string' ? call : undefined,
    parallel: parallel !== undefined,
    rules: rules?.map(({ condition, next, return: returned }) => ({ condition, next, returned })),
  })) };
}

function validateWorkflowContent(target: string, content: string, scope: WorkflowEditorScope): void {
  const raw = parseWorkflowContent(target, content, scope);
  const duplicate = findDuplicateWorkflowStepName(raw.steps);
  if (duplicate !== undefined) {
    throw new WorkflowEditorError(422, `Workflow の ${duplicate.path.map(String).join('.')} のステップ名が重複しています。`);
  }
  const diagnostics: WorkflowDiagnostic[] = [];
  validateDoctorGraph(raw, diagnostics);
  const problem = diagnostics.find((diagnostic) => diagnostic.level === 'error');
  if (problem !== undefined) throw new WorkflowEditorError(422, problem.message);
}

function parseWorkflowContent(target: string, content: string, scope: WorkflowEditorScope): ReturnType<typeof parseWorkflowRaw> {
  if (Buffer.byteLength(content, 'utf8') > MAX_WORKFLOW_BYTES) throw new WorkflowEditorError(413, 'Workflow は 256 KiB まで編集できます。');
  const document = parseDocument(content);
  if (document.errors.length > 0) throw new WorkflowEditorError(422, 'YAML の構文を確認してください。');
  try {
    return withGlobalConfigDirOverride(scope.globalConfigDirectory, () => {
      invalidateGlobalConfigCache();
      try {
        const lang = resolveConfigValueWithSource(scope.projectDirectory ?? scope.globalConfigDirectory, 'language').value;
        return parseWorkflowRaw(document.toJS(), { workflowPath: target, context: {
          projectDir: scope.projectDirectory, workflowDir: dirname(target), lang, repertoireDir: getRepertoireDir(),
        } });
      } finally { invalidateGlobalConfigCache(); }
    });
  } catch (error) {
    if (error instanceof WorkflowEditorError) throw error;
    const first = error instanceof z.ZodError ? error.issues[0] : undefined;
    const field = first?.path.filter((part) => typeof part !== 'symbol').join('.');
    throw new WorkflowEditorError(422, field ? `Workflow の ${field} を確認してください。` : 'Workflow の構造と参照先を確認してください。');
  }
}
