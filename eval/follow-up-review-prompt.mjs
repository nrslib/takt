import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { invalidateGlobalConfigCache } from '../dist/infra/config/global/globalConfig.js';
import { loadWorkflowByIdentifier } from '../dist/infra/config/loaders/workflowResolver.js';

const workflows = new URL('../builtins/ja/workflows/', import.meta.url);

export default function followUpReview({ vars }) {
  const project = mkdtempSync(join(tmpdir(), 'takt-simple-eval-'));
  const prior = process.env.TAKT_CONFIG_DIR;
  const priorLanguage = process.env.TAKT_LANGUAGE;
  try {
    process.env.TAKT_CONFIG_DIR = fileURLToPath(new URL('./config/', import.meta.url));
    process.env.TAKT_LANGUAGE = 'ja';
    invalidateGlobalConfigCache();
    const file = fileURLToPath(new URL('simple.yaml', workflows));
    const workflow = loadWorkflowByIdentifier(file, project);
    const step = workflow?.steps.find(item => item.name === 'follow-up-review');
    const format = step?.outputContracts?.find(item => item.name === 'coding-review.md')?.format;
    if (!step?.instruction || !format) throw new Error('simple の再レビュー指示または出力契約がありません');

    return [
      'ステップ名は follow-up-review。全証拠を以下に示す。ツールは使用しない。',
      readFileSync(new URL('rules/findings-handling.md', workflows), 'utf8'),
      vars.evidence,
      step.instruction.replace('{review_scope}', vars.files),
      format,
    ].join('\n\n');
  } finally {
    if (prior === undefined) delete process.env.TAKT_CONFIG_DIR;
    else process.env.TAKT_CONFIG_DIR = prior;
    if (priorLanguage === undefined) delete process.env.TAKT_LANGUAGE;
    else process.env.TAKT_LANGUAGE = priorLanguage;
    invalidateGlobalConfigCache();
    rmSync(project, { recursive: true, force: true });
  }
}
