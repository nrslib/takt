import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, type Dirent } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { createIsolatedEnv, type IsolatedEnv } from '../helpers/isolated-env.js';
import { copyWorkflowFixtureToRepo } from '../helpers/local-workflow-fixture.js';
import { formatTaktRunResult, runTakt } from '../helpers/takt-runner.js';
import { createLocalRepo, type LocalRepo } from '../helpers/test-repo.js';
import { waitFor } from '../helpers/wait.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

type DirectoryReader = (directory: string) => Dirent[];

function findCompletedLoopAnalysisReports(
  directory: string,
  readDirectory: DirectoryReader = (path) => readdirSync(path, { withFileTypes: true }),
): string[] {
  if (!existsSync(directory)) {
    return [];
  }
  const reports: string[] = [];
  let entries: Dirent[];
  try {
    entries = readDirectory(directory);
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
      return [];
    }
    throw error;
  }
  for (const entry of entries) {
    if (entry.name === '.takt-report-internal' || entry.name.startsWith('.workflow-bundle-')) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      reports.push(...findCompletedLoopAnalysisReports(path, readDirectory));
    } else if (entry.name === 'loop-analysis.md') {
      const metaPath = join(dirname(dirname(path)), 'meta.json');
      if (!existsSync(metaPath)) continue;
      const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as Record<string, unknown>;
      const report = readFileSync(path, 'utf8');
      if (meta.status === 'completed' && /\nsource run: [^\r\n]+\n$/.test(report)) {
        reports.push(path);
      }
    }
  }
  return reports;
}

// E2E更新時は docs/testing/e2e.md も更新すること
describe('E2E: detached loop analysis worker (mock)', () => {
  let isolatedEnv: IsolatedEnv;
  let repo: LocalRepo;

  beforeEach(() => {
    isolatedEnv = createIsolatedEnv();
    repo = createLocalRepo();
    writeFileSync(
      join(isolatedEnv.taktDir, 'runtime.yaml'),
      stringifyYaml({
        version: 1,
        loop_analysis: {
          enabled: true,
          output: 'file',
        },
      }),
    );
  });

  afterEach(() => {
    try { repo.cleanup(); } catch { /* best-effort */ }
    try { isolatedEnv.cleanup(); } catch { /* best-effort */ }
  });

  it('ignores in-progress workflow bundles and directories that disappear during report search', () => {
    const runsDirectory = join(repo.path, '.takt', 'runs');
    const runDirectory = join(runsDirectory, 'source-run');
    const temporaryBundleDirectory = join(runDirectory, '.workflow-bundle-in-progress');
    const disappearedDirectory = join(runsDirectory, 'disappeared-run');
    const resourcesDirectory = join(temporaryBundleDirectory, 'resources');
    mkdirSync(resourcesDirectory, { recursive: true });
    mkdirSync(disappearedDirectory, { recursive: true });
    writeFileSync(join(temporaryBundleDirectory, 'meta.json'), JSON.stringify({ status: 'completed' }));
    writeFileSync(
      join(resourcesDirectory, 'loop-analysis.md'),
      '# Loop Analysis Report\n\nsource run: source-run\n',
    );

    const visitedDirectories: string[] = [];
    const readDirectory: DirectoryReader = (path) => {
      visitedDirectories.push(path);
      if (path === disappearedDirectory) {
        throw Object.assign(new Error('Directory disappeared during report search'), { code: 'ENOENT' });
      }
      return readdirSync(path, { withFileTypes: true });
    };

    expect(findCompletedLoopAnalysisReports(runsDirectory, readDirectory)).toEqual([]);
    expect(visitedDirectories).toContain(disappearedDirectory);
    expect(visitedDirectories).not.toContain(temporaryBundleDirectory);
  });

  it('should save the analysis report after the source CLI process exits', async () => {
    const workflowPath = copyWorkflowFixtureToRepo(
      repo.path,
      resolve(__dirname, '../fixtures/workflows/mock-single-step.yaml'),
    );
    const scenarioPath = resolve(
      __dirname,
      '../fixtures/scenarios/loop-analysis-worker.json',
    );

    const sourceResult = runTakt({
      args: [
        '--task', 'Complete the source workflow',
        '--workflow', workflowPath,
        '--provider', 'mock',
      ],
      cwd: repo.path,
      env: {
        ...isolatedEnv.env,
        TAKT_MOCK_SCENARIO: scenarioPath,
      },
      timeout: 240_000,
    });

    expect(sourceResult.exitCode, formatTaktRunResult(sourceResult)).toBe(0);

    const runsDirectory = join(repo.path, '.takt', 'runs');
    let reports: string[] = [];
    const reportWasSaved = await waitFor(
      () => {
        reports = findCompletedLoopAnalysisReports(runsDirectory);
        return reports.length === 1;
      },
      30_000,
    );
    expect(reportWasSaved).toBe(true);
    expect(reports).toHaveLength(1);
    const reportPath = reports[0];
    if (reportPath === undefined) {
      throw new Error('Loop analysis report was not found');
    }
    expect(readFileSync(reportPath, 'utf-8')).toContain(
      '# Loop Analysis Report',
    );
  }, 240_000);

  it.each([
    { selection: 'unspecified', assignment: undefined, expectedModel: 'unselected-model' },
    { selection: 'cost', assignment: 'cost', expectedModel: 'analysis-cost-model' },
    { selection: 'empty name', assignment: '', expectedModel: 'analysis-empty-model' },
    { selection: 'spaces name', assignment: '  ', expectedModel: 'analysis-spaces-model' },
  ])('uses the source runtime selection $selection in the analysis worker after the source CLI exits', async ({ assignment, expectedModel }) => {
    writeFileSync(join(isolatedEnv.taktDir, 'config.yaml'), stringifyYaml({
      language: 'en', notification_sound: false,
    }));
    writeFileSync(join(isolatedEnv.taktDir, 'runtime.yaml'), stringifyYaml({
      version: 1,
      companion: { enabled: false },
      loop_analysis: { enabled: true, output: 'file' },
      provider: {
        defaults: { profile: 'base' },
        profiles: {
          base: { provider: 'mock', model: 'unselected-model' },
          cost: { provider: 'mock', model: 'analysis-cost-model' },
          empty: { provider: 'mock', model: 'analysis-empty-model' },
          spaces: { provider: 'mock', model: 'analysis-spaces-model' },
        },
        assignments: {
          cost: { defaults: { profile: 'cost' } },
          '': { defaults: { profile: 'empty' } },
          '  ': { defaults: { profile: 'spaces' } },
        },
      },
    }));
    const workflowPath = copyWorkflowFixtureToRepo(repo.path,
      resolve(__dirname, '../fixtures/workflows/mock-single-step.yaml'));
    const agentsDir = join(repo.path, '.takt', 'agents');
    mkdirSync(agentsDir, { recursive: true });
    const personaPath = join(agentsDir, 'test-coder.md');
    writeFileSync(personaPath, readFileSync(resolve(__dirname, '../fixtures/agents/test-coder.md')));
    const workflow = parseYaml(readFileSync(workflowPath, 'utf8')) as Record<string, unknown>;
    workflow.personas = { 'test-coder': personaPath };
    writeFileSync(workflowPath, stringifyYaml(workflow));
    const callLog = join(repo.path, 'analysis-calls.jsonl');
    const scenarioPath = join(repo.path, 'analysis-scenario.json');
    const scenario = JSON.parse(
      readFileSync(resolve(__dirname, '../fixtures/scenarios/loop-analysis-worker.json'), 'utf8'),
    ) as Array<Record<string, unknown>>;
    scenario[0]!.persona = 'agents/test-coder';
    writeFileSync(scenarioPath, JSON.stringify(scenario));

    const result = runTakt({ injectProvider: false,
      args: [...(assignment === undefined ? [] : ['--runtime-assignment', assignment]),
        '--task', 'Complete the source workflow', '--workflow', workflowPath],
      cwd: repo.path, env: { ...isolatedEnv.env,
        TAKT_MOCK_SCENARIO: scenarioPath,
        TAKT_MOCK_CALL_LOG: callLog,
        TAKT_PROVIDER: undefined, TAKT_MODEL: undefined, TAKT_PROVIDER_OPTIONS: undefined,
      }, timeout: 240_000 });

    expect(result.exitCode, formatTaktRunResult(result)).toBe(0);
    const saved = await waitFor(() => findCompletedLoopAnalysisReports(join(repo.path, '.takt', 'runs')).length === 1, 30_000);
    expect(saved).toBe(true);
    const reports = findCompletedLoopAnalysisReports(join(repo.path, '.takt', 'runs'));
    expect(reports).toHaveLength(1);
    expect(readFileSync(reports[0]!, 'utf8')).toContain('# Loop Analysis Report');
    const calls = readFileSync(callLog, 'utf8').trim().split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>).filter((call) => call.event === 'start');
    for (const personaName of ['agents/test-coder', 'loop-analyzer', 'loop-analysis-reviewer']) {
      const selectedCalls = calls.filter((call) => call.personaName === personaName);
      expect(selectedCalls.length).toBeGreaterThan(0);
      for (const call of selectedCalls) expect(call).toMatchObject({ provider: 'mock', model: expectedModel });
    }
  }, 240_000);
});
