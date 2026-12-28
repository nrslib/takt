import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { stringify } from 'yaml';
import { createIsolatedEnv, type IsolatedEnv } from '../helpers/isolated-env.js';
import { formatTaktRunResult, runTakt } from '../helpers/takt-runner.js';
import { createOfflineTestRepo, type TestRepo } from '../helpers/test-repo.js';
import { summaryKey } from '../../src/infra/pr-summary/store.js';
import { EXIT_GIT_OPERATION_FAILED, EXIT_WORKFLOW_FAILED } from '../../src/shared/exitCodes.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

function createNonGitDir(): { path: string; cleanup: () => void } {
  const dirPath = mkdtempSync(join(tmpdir(), 'takt-e2e-pipeline-nongit-'));
  writeFileSync(join(dirPath, 'README.md'), '# non-git\n');
  return {
    path: dirPath,
    cleanup: () => {
      try { rmSync(dirPath, { recursive: true, force: true }); } catch { /* best-effort */ }
    },
  };
}

// E2E更新時は docs/testing/e2e.md も更新すること
describe('E2E: Pipeline without a pull request (mock)', () => {
  let isolatedEnv: IsolatedEnv;
  let repo: TestRepo;

  beforeEach(() => {
    isolatedEnv = createIsolatedEnv();
    repo = createOfflineTestRepo({ skipBranch: true });
  });

  afterEach(() => {
    try { repo.cleanup(); } catch { /* best-effort */ }
    try { isolatedEnv.cleanup(); } catch { /* best-effort */ }
  });

  it.each([
    { mode: 'commit and push', flags: [], exitCode: 0, summary: true },
    { mode: 'skip Git', flags: ['--skip-git'], exitCode: 0, summary: true },
    { mode: 'ignore auto PR with skip Git', flags: ['--skip-git', '--auto-pr'], exitCode: 0, summary: true },
    { mode: 'workflow abort', flags: ['--skip-git'], exitCode: EXIT_WORKFLOW_FAILED, summary: false },
    { mode: 'push rejected', flags: [], exitCode: EXIT_GIT_OPERATION_FAILED, summary: false },
    { mode: 'summary disabled', flags: ['--skip-git'], exitCode: 0, summary: false },
    { mode: 'summary storage blocked', flags: ['--skip-git'], exitCode: 0, summary: false },
  ])('handles $mode and preserves the pipeline result', ({ mode, flags, exitCode, summary }) => {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo.path, encoding: 'utf8', stdio: 'pipe' }).trim();
    const remote = git('remote', 'get-url', 'origin');
    const initialHead = git('rev-parse', 'HEAD');
    const branch = 'pipeline-summary';
    const marker = 'tracked pipeline change';
    const task = 'Record pipeline working tree changes';
    const taktDirectory = join(repo.path, '.takt');
    const storage = join(taktDirectory, 'summaries');
    const workflowPath = join(taktDirectory, 'summary-fixture.yaml');
    const skipGit = flags.includes('--skip-git');
    mkdirSync(taktDirectory);
    appendFileSync(join(repo.path, '.git', 'info', 'exclude'), '\n.takt/\n');
    writeFileSync(join(taktDirectory, 'config.yaml'), stringify({ provider: 'mock', auto_pr: false,
      workflow_system_commands: { custom_scripts: true },
      ...(mode === 'summary disabled' ? { pr_summary: { enabled: false } } : {}),
    }));
    writeFileSync(workflowPath, stringify({ name: 'summary-fixture', initial_step: 'change', max_steps: 1,
      steps: [{ name: 'change', mode: 'system', system_inputs: [{ type: 'command', as: 'change',
        command: `printf '%s\\n' '${marker}' >> README.md`, timeout_ms: 5000,
      }], rules: [{ condition: 'when(true)', next: mode === 'workflow abort' ? 'ABORT' : 'COMPLETE' }] }],
    }));
    if (mode === 'summary storage blocked') writeFileSync(storage, 'summary storage blocked');
    if (mode === 'push rejected') writeFileSync(join(remote, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });

    const result = runTakt({
      args: ['--pipeline', '--task', task, '--workflow', workflowPath, '--provider', 'mock',
        ...flags, ...(skipGit ? [] : ['--branch', branch])],
      cwd: repo.path,
      env: isolatedEnv.env,
    });

    expect(result.exitCode, formatTaktRunResult(result)).toBe(exitCode);
    if (flags.includes('--auto-pr')) expect(result.stdout).toContain('--auto-pr is ignored');
    expect(git('--git-dir', remote, 'rev-parse', `refs/heads/${repo.branch}`)).toBe(initialHead);
    const publishedHead = git('--git-dir', remote, 'for-each-ref', '--format=%(objectname)', `refs/heads/${branch}`);
    const head = git('rev-parse', 'HEAD');
    if (skipGit) {
      expect(head).toBe(initialHead);
      expect(publishedHead).toBe('');
      expect(git('diff', '--cached', '--name-only')).toBe('');
      expect(git('diff', '--', 'README.md')).toContain(`+${marker}`);
    } else {
      expect(head).not.toBe(initialHead);
      expect(git('show', 'HEAD:README.md')).toContain(marker);
      expect(publishedHead).toBe(exitCode === 0 ? head : '');
    }

    if (summary) {
      const [run] = readdirSync(join(taktDirectory, 'runs'), { withFileTypes: true }).filter((entry) => entry.isDirectory());
      if (run === undefined) throw new Error('Expected a pipeline run directory');
      const htmlFile = `${summaryKey('run', run.name)}.html`;
      expect(readdirSync(storage).filter((name) => name.endsWith('.html'))).toEqual([htmlFile]);
      const html = readFileSync(join(storage, htmlFile), 'utf8');
      for (const expected of [task, head, 'README.md', marker]) expect(html).toContain(expected);
    } else if (mode === 'summary storage blocked') {
      expect(readFileSync(storage, 'utf8')).toBe('summary storage blocked');
    } else {
      expect(existsSync(storage)).toBe(false);
    }
  });

  it('should execute pipeline with --skip-git in a non-git directory', () => {
    const workflowPath = resolve(__dirname, '../fixtures/workflows/mock-single-step.yaml');
    const scenarioPath = resolve(__dirname, '../fixtures/scenarios/execute-done.json');
    const dir = createNonGitDir();

    try {
      const result = runTakt({
        args: [
          '--pipeline',
          '--task', 'Pipeline non-git test',
          '--workflow', workflowPath,
          '--skip-git',
          '--provider', 'mock',
        ],
        cwd: dir.path,
        env: {
          ...isolatedEnv.env,
          TAKT_MOCK_SCENARIO: scenarioPath,
        },
        timeout: 240_000,
      });

      expect(result.exitCode).toBe(0);
    } finally {
      dir.cleanup();
    }
  }, 240_000);
});
