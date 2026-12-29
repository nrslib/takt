import { execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { cpSync, createReadStream, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { parse } from 'yaml';
import { firstReviewCandidate } from '../lib/first-review-candidate.mjs';

const cases = parse(readFileSync(new URL('../cases/first-review-replay.yaml', import.meta.url), 'utf8'));

async function firstReview(run) {
  for (const name of readdirSync(join(run, 'logs')).sort()) {
    if (!name.endsWith('.jsonl') || name.endsWith('-events.jsonl') || name.includes('usage-events')) continue;
    const input = createReadStream(join(run, 'logs', name));
    const lines = createInterface({ input, crlfDelay: Infinity });
    for await (const line of lines) {
      if (!line.trim()) continue;
      const event = JSON.parse(line);
      if (event.type === 'phase_start' && event.step === 'review' && event.phase === 1) {
        input.destroy();
        return [event.systemPrompt, event.userInstruction].join('\n\n');
      }
    }
  }
  throw new Error('初回レビューが見つかりません');
}

async function prepare({ run, head, base, mode }, source) {
  const original = join(source, '.takt', 'runs', run);
  const prompt = await firstReview(original);
  const workdir = prompt.match(/^- 作業ディレクトリ: (.+)$/m)?.[1];
  const branch = prompt.match(/^Diff range: refs\/takt\/pr-base\/main\.\.\.refs\/heads\/(\S+)$/m)?.[1];
  if (!workdir || !branch || !prompt.includes(original)) throw new Error('元の実行環境と入力が一致しません');
  if (mode === 'original' && !(prompt.includes(head) && prompt.includes(base))) {
    throw new Error('レビュー時のコミットを確認できません');
  }
  const output = realpathSync(mkdtempSync(join(tmpdir(), 'takt-review-')));
  const project = join(output, 'project');
  const input = join(output, 'input');
  const relocate = text => text.replaceAll(original, input)
    .replaceAll('../../takt/.takt/runs/' + run, input).replaceAll(workdir, project);

  // 後続の裁定や修正を含む reports 全体は渡さない。
  cpSync(join(original, 'context/task'), join(input, 'context/task'), { recursive: true });
  const reportDir = prompt.match(/^- Report Directory: (.+)$/m)?.[1];
  if (!reportDir || !resolve(reportDir).startsWith(join(original, 'reports') + sep)) {
    throw new Error('レポートの出力先が不正です');
  }
  mkdirSync(join(input, relative(original, reportDir)), { recursive: true });
  const files = [...prompt.matchAll(/^表示は途中.*?: (.+)$/gm)].map(match => match[1]);
  const report = prompt.match(/\[Report truncated; full version: `([^`]+\/review-target\.md)`\]/)?.[1];
  if (!report || !files.length) throw new Error('レビューの参照ファイルが不足しています');
  for (const file of [...files, report]) {
    const path = relative(original, realpathSync(file));
    const prefix = file === report ? 'reports/.takt-report-internal/executions/versions/' : 'context/subworkflows/';
    if (!path.split(sep).join('/').startsWith(prefix)) throw new Error('想定外の参照先 ' + path);
    const dest = join(input, path);
    mkdirSync(dirname(dest), { recursive: true });
    const content = readFileSync(file, 'utf8');
    writeFileSync(dest, file === report ? relocate(content) : content);
  }

  // レビュー対象より後のコミットを取得しない。
  mkdirSync(project);
  const git = (...args) => execFileSync('git', args, { cwd: project, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('fetch', '--no-tags', '-q', source, head);
  git('update-ref', 'refs/takt/pr-base/main', base);
  git('checkout', '-q', '-b', branch, head);
  git('merge-base', '--is-ancestor', base, 'HEAD');
  const recorded = relocate(prompt);
  writeFileSync(join(output, 'prompt.md'), recorded);
  writeFileSync(join(output, 'candidate.md'), firstReviewCandidate(recorded));
  return output;
}

const [id, checkout] = process.argv.slice(2);
const selected = cases.find(item => item.findings.some(finding => finding.id === id));
if (!selected || !checkout) throw new Error('引数に指摘IDとrunが残っているチェックアウトのパスを指定してください');
console.log(await prepare(selected, realpathSync(resolve(checkout))));
