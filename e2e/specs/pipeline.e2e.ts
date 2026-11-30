import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createIsolatedEnv, type IsolatedEnv } from '../helpers/isolated-env.js';
import { createTestRepo, type TestRepo } from '../helpers/test-repo.js';
import { runTakt } from '../helpers/takt-runner.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

function isGitHubAvailable(): boolean {
  try {
    execFileSync('gh', ['api', 'rate_limit'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

// E2E更新時は docs/testing/e2e.md も更新すること
describe.skipIf(!isGitHubAvailable())('E2E: Pipeline mode (--pipeline --auto-pr)', () => {
  let isolatedEnv: IsolatedEnv;
  let testRepo: TestRepo;

  beforeEach(() => {
    isolatedEnv = createIsolatedEnv();
    testRepo = createTestRepo({ skipBranch: true, branch: `e2e-pipeline-${randomUUID()}` });
  });

  afterEach(() => {
    try {
      testRepo.cleanup();
    } catch {
      // best-effort
    }
    try {
      isolatedEnv.cleanup();
    } catch {
      // best-effort
    }
  });

  it('should execute full CI pipeline: branch → workflow → commit → push → PR', () => {
    const workflowPath = resolve(__dirname, '../fixtures/workflows/simple.yaml');

    const result = runTakt({
      args: [
        '--pipeline',
        '--branch', testRepo.branch,
        '--task', 'Create a file called hello.txt with the content "Hello World"',
        '--workflow', workflowPath,
        '--auto-pr',
        '--repo', testRepo.repoName,
      ],
      cwd: testRepo.path,
      env: isolatedEnv.env,
      timeout: 240_000,
    });

    // Pipeline should succeed
    expect(result.exitCode).toBe(0);

    // Verify PR exists on GitHub
    const prList = execFileSync(
      'gh',
      ['pr', 'list', '--head', testRepo.branch, '--repo', testRepo.repoName, '--json', 'title', '--jq', '.[].title'],
      { encoding: 'utf-8' },
    ).trim();
    expect(prList).toBeTruthy();
  }, 240_000);
});
