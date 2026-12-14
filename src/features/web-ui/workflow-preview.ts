import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { z } from 'zod/v4';
import type { WorkflowConfig } from '../../core/models/index.js';
import { isDynamicParallelSubSteps } from '../../core/models/types.js';
import { formatWorkflowRuleCondition } from '../../core/models/workflow-rule-condition.js';
import { invalidateGlobalConfigCache } from '../../infra/config/global/globalConfig.js';
import { hasCode } from '../../infra/daemon/privateFile.js';
import { resolveWorkflowCallTarget } from '../../infra/config/loaders/workflowCallResolver.js';
import { loadWorkflowDraftSource } from '../../infra/config/loaders/workflowFileLoader.js';
import { getWorkflowSourcePath } from '../../infra/config/loaders/workflowSourceMetadata.js';
import { getBuiltinWorkflowsDir, getProjectWorkflowsDir, getRepertoireDir, isPathSafe,
  withGlobalConfigDirOverride } from '../../infra/config/paths.js';
import { resolveConfigValueWithSource } from '../../infra/config/resolveConfigValue.js';
import type { WorkflowCallPreview } from './workflow-draft-step.js';
import { MAX_WORKFLOW_BYTES, readSource, WORKFLOW_EDITOR_REQUEST_BYTES, WorkflowEditorError, workflowTarget, type WorkflowEditorScope } from './workflow-editor.js';

const previewCapacityMessage = 'Workflow は 256 KiB まで表示できます。';
const maxCallDepth = 24;
const maxAncestors = maxCallDepth - 1;
const sha256HexLength = 64;
const ancestorRevisionBytes = 2 * sha256HexLength + 1 + 3;
const revisionFieldsBytes = '"builtinRevision":"","ancestorRevisions":[]'.length;
export const WORKFLOW_PREVIEW_REQUEST_BYTES = WORKFLOW_EDITOR_REQUEST_BYTES
  + revisionFieldsBytes + sha256HexLength + maxAncestors * ancestorRevisionBytes;
const callRequest = z.object({
  content: z.string(),
  builtinRevision: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
  calls: z.array(z.string().min(1)).min(1).max(maxCallDepth),
  ancestorRevisions: z.array(z.string().regex(/^[a-f0-9]{64}\.[a-f0-9]{64}$/u)).max(maxAncestors),
}).strict();

function changedWorkflow() {
  return new WorkflowEditorError(409, '呼び出し元の Workflow が変更されました。画面を読み直してから開き直してください。');
}

function readPreviewSource(path: string) {
  const descriptor = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(descriptor);
    if (!stat.isFile()) throw new WorkflowEditorError(422, '呼び出し先の Workflow ファイルを開けません。');
    if (stat.size > MAX_WORKFLOW_BYTES) throw new WorkflowEditorError(413, previewCapacityMessage);
    const buffer = Buffer.allocUnsafe(MAX_WORKFLOW_BYTES + 1);
    let size = 0;
    while (size < buffer.length) {
      const bytesRead = readSync(descriptor, buffer, size, buffer.length - size, null);
      if (bytesRead === 0) break;
      size += bytesRead;
    }
    if (size > MAX_WORKFLOW_BYTES) throw new WorkflowEditorError(413, previewCapacityMessage);
    const bytes = buffer.subarray(0, size);
    return { content: bytes.toString('utf8'), sourceRevision: createHash('sha256').update(path).update('\0').update(bytes).digest('hex') };
  } finally {
    closeSync(descriptor);
  }
}

function previewRevision(sourceRevision: string, workflow: WorkflowConfig): string {
  const calls = workflow.steps.flatMap((step) =>
    step.kind === 'workflow_call' ? [{ name: step.name, call: step.call, args: step.args }] : []);
  const resolvedRevision = createHash('sha256').update(JSON.stringify(calls)).digest('hex');
  return `${sourceRevision}.${resolvedRevision}`;
}

function inWorkflowScope<T>(scope: WorkflowEditorScope, action: () => T): T {
  return withGlobalConfigDirOverride(scope.globalConfigDirectory, () => {
    invalidateGlobalConfigCache();
    try { return action(); }
    finally { invalidateGlobalConfigCache(); }
  });
}

export function builtinWorkflowDirectory(scope: WorkflowEditorScope): string {
  return inWorkflowScope(scope, () => getBuiltinWorkflowsDir(
    resolveConfigValueWithSource(scope.projectDirectory ?? scope.globalConfigDirectory, 'language').value,
  ));
}

export async function resolveWorkflowCallPreview(directory: string, file: string, body: unknown, scope: WorkflowEditorScope, builtin: boolean): Promise<WorkflowCallPreview> {
  const input = callRequest.safeParse(body);
  if (!input.success || input.data.ancestorRevisions.length !== input.data.calls.length - 1
      || (builtin && input.data.builtinRevision === undefined)) {
    throw new WorkflowEditorError(400, '開くサブ Workflow を確認してください。');
  }
  const { content, calls, builtinRevision, ancestorRevisions } = input.data;
  if (Buffer.byteLength(content, 'utf8') > MAX_WORKFLOW_BYTES) throw new WorkflowEditorError(413, previewCapacityMessage);
  const sourcePath = await workflowTarget(directory, file);
  const parentSource = await readSource(sourcePath);
  if (builtin && parentSource.revision !== builtinRevision) throw changedWorkflow();
  const roots = [directory, builtinWorkflowDirectory(scope), join(scope.globalConfigDirectory, 'workflows'),
    inWorkflowScope(scope, getRepertoireDir)];
  if (scope.projectDirectory !== undefined) roots.push(getProjectWorkflowsDir(scope.projectDirectory));
  const allowed = await Promise.all(roots.map((root) => realpath(root).catch((error: unknown) => {
    if (hasCode(error, 'ENOENT')) return root;
    throw error;
  })));

  try {
    const { workflow, path, source } = inWorkflowScope(scope, () => {
      const cwd = scope.projectDirectory ?? scope.globalConfigDirectory;
      let workflow = loadWorkflowDraftSource(sourcePath, builtin ? parentSource.content : content, cwd);
      let path = sourcePath;
      const sources = new Map<string, ReturnType<typeof readPreviewSource>>();
      for (const [index, name] of calls.entries()) {
        const step = workflow.steps.find((candidate) => candidate.name === name);
        if (step?.kind !== 'workflow_call') throw new WorkflowEditorError(404, '呼び出しステップが見つかりません。');
        const expectedRevision = ancestorRevisions[index];
        const child = resolveWorkflowCallTarget(workflow, step, cwd, cwd, {
          readSource(childPath) {
            if (!allowed.some((root) => isPathSafe(root, childPath))) {
              throw new WorkflowEditorError(422, '呼び出し先が閲覧できる Workflow ディレクトリの外にあります。');
            }
            if (childPath === sourcePath || sources.has(childPath)) {
              throw new WorkflowEditorError(422, 'すでに閲覧中の Workflow が呼び出されています。');
            }
            const snapshot = readPreviewSource(childPath);
            if (expectedRevision !== undefined && !expectedRevision.startsWith(`${snapshot.sourceRevision}.`)) throw changedWorkflow();
            sources.set(childPath, snapshot);
            return snapshot.content;
          },
        });
        if (child === null) {
          if (expectedRevision !== undefined) throw changedWorkflow();
          throw new WorkflowEditorError(404, '呼び出し先の Workflow が見つかりません。');
        }
        const childPath = getWorkflowSourcePath(child);
        const source = childPath === undefined ? undefined : sources.get(childPath);
        if (childPath === undefined || source === undefined) {
          throw new WorkflowEditorError(422, '呼び出し先の Workflow を確認できません。');
        }
        if (expectedRevision !== undefined && previewRevision(source.sourceRevision, child) !== expectedRevision) {
          throw changedWorkflow();
        }
        workflow = child;
        path = childPath;
      }
      const source = sources.get(path);
      if (source === undefined) throw new WorkflowEditorError(422, '呼び出し先の Workflow を確認できません。');
      return { workflow, path, source };
    });
    return { name: workflow.name, file: basename(path), content: source.content,
      revision: previewRevision(source.sourceRevision, workflow),
      steps: workflow.steps.map((step) => ({
        name: step.name,
        call: step.kind === 'workflow_call' ? step.call : undefined,
        parallel: step.parallel === undefined ? undefined
          : isDynamicParallelSubSteps(step.parallel) ? 'dynamic' : 'static',
        onTimeout: 'wait' in step ? step.wait?.onTimeout : undefined,
        rules: step.rules?.map(({ condition, next, returnValue }) => ({
          condition: formatWorkflowRuleCondition(condition), next, returned: returnValue,
        })),
      })),
    };
  } catch (error) {
    if (error instanceof WorkflowEditorError) throw error;
    throw new WorkflowEditorError(422, '呼び出し先の Workflow を表示できません。定義と引数を確認してください。', { cause: error });
  }
}
