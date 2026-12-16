import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createIsolatedEnv, type IsolatedEnv } from '../helpers/isolated-env';
import { runTakt } from '../helpers/takt-runner';
import { createLocalRepo, type LocalRepo } from '../helpers/test-repo';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// E2E更新時は docs/testing/e2e.md も更新すること
describe('E2E: Error handling edge cases (mock)', () => {
  let isolatedEnv: IsolatedEnv;
  let repo: LocalRepo;

  beforeEach(() => {
    isolatedEnv = createIsolatedEnv();
    repo = createLocalRepo();
  });

  afterEach(() => {
    try { repo.cleanup(); } catch { /* best-effort */ }
    try { isolatedEnv.cleanup(); } catch { /* best-effort */ }
  });

  it('should error when --workflow points to a nonexistent file path', () => {
    const missingWorkflow = join(repo.path, 'missing.yaml');

    const result = runTakt({
      args: [
        '--task', 'test',
        '--workflow', missingWorkflow,
        '--provider', 'mock',
      ],
      cwd: repo.path,
      env: isolatedEnv.env,
      timeout: 240_000,
    });

    expect(result.exitCode).toBe(1);
    expect(result.stdout + result.stderr).toContain(`Workflow not found: ${missingWorkflow}`);
  }, 240_000);

  it('should error when --pipeline has no task, issue, or PR input', () => {
    const workflowPath = resolve(__dirname, '../fixtures/workflows/mock-single-step.yaml');

    const result = runTakt({
      args: [
        '--pipeline',
        '--workflow', workflowPath,
        '--skip-git',
        '--provider', 'mock',
      ],
      cwd: repo.path,
      env: isolatedEnv.env,
      timeout: 240_000,
    });

    expect(result.exitCode).toBe(2);
    expect(result.stdout + result.stderr).toContain('Either --issue, --pr, or --task must be specified');
  }, 240_000);
});
