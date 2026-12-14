import { realpath } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { z } from 'zod/v4';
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
import { MAX_WORKFLOW_BYTES, readSource, WorkflowEditorError, workflowTarget, type WorkflowEditorScope } from './workflow-editor.js';

const callRequest = z.object({
  content: z.string(),
  calls: z.array(z.string().min(1)).min(1).max(24),
}).strict();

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
  if (!input.success) throw new WorkflowEditorError(400, '開くサブ Workflow を確認してください。');
  const { content, calls } = input.data;
  if (Buffer.byteLength(content, 'utf8') > MAX_WORKFLOW_BYTES) throw new WorkflowEditorError(413, 'Workflow は 256 KiB まで表示できます。');
  const sourcePath = await workflowTarget(directory, file);
  const parentSource = await readSource(sourcePath);
  if (builtin && parentSource.revision === 'missing') throw new WorkflowEditorError(404, 'Workflow が見つかりません。');
  const roots = [directory, builtinWorkflowDirectory(scope), join(scope.globalConfigDirectory, 'workflows'),
    inWorkflowScope(scope, getRepertoireDir)];
  if (scope.projectDirectory !== undefined) roots.push(getProjectWorkflowsDir(scope.projectDirectory));
  const allowed = await Promise.all(roots.map((root) => realpath(root).catch((error: unknown) => {
    if (hasCode(error, 'ENOENT')) return root;
    throw error;
  })));

  try {
    const { workflow, path } = inWorkflowScope(scope, () => {
      const cwd = scope.projectDirectory ?? scope.globalConfigDirectory;
      let workflow = loadWorkflowDraftSource(sourcePath, builtin ? parentSource.content : content, cwd);
      let path = sourcePath;
      const visited = new Set([path]);
      for (const name of calls) {
        const step = workflow.steps.find((candidate) => candidate.name === name);
        if (step?.kind !== 'workflow_call') throw new WorkflowEditorError(404, '呼び出しステップが見つかりません。');
        const child = resolveWorkflowCallTarget(workflow, step, cwd);
        if (child === null) throw new WorkflowEditorError(404, '呼び出し先の Workflow が見つかりません。');
        const childPath = getWorkflowSourcePath(child);
        if (childPath === undefined || !allowed.some((root) => isPathSafe(root, childPath))) {
          throw new WorkflowEditorError(422, '呼び出し先が閲覧できる Workflow ディレクトリの外にあります。');
        }
        if (visited.has(childPath)) throw new WorkflowEditorError(422, 'すでに閲覧中の Workflow が呼び出されています。');
        visited.add(childPath);
        workflow = child;
        path = childPath;
      }
      return { workflow, path };
    });
    const childSource = await readSource(path);
    if (childSource.revision === 'missing') throw new WorkflowEditorError(404, '呼び出し先の Workflow が見つかりません。');
    return { name: workflow.name, file: basename(path), content: childSource.content,
      steps: workflow.steps.map((step) => ({
        name: step.name,
        call: step.kind === 'workflow_call' ? step.call : undefined,
        parallel: step.parallel !== undefined,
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
