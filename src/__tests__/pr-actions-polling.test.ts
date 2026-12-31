import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchPrStatus } from '../infra/github/pr-status.js';
import { runPrCommand } from '../infra/github/pr-command.js';
import { observePrCi } from '../infra/git/pr-ci-observation.js';
import { PR_CI_OBSERVATION_WINDOW_MS } from '../core/workflow/system/pr-ci-policy.js';

vi.mock('../infra/github/pr-command.js', () => ({ runPrCommand: vi.fn() }));
vi.mock('../infra/git/pr-ci-observation.js', () => ({ observePrCi: vi.fn() }));

const headSha = 'a'.repeat(40);
const url = 'https://github.com/org/repo';
const run = (id: number, status: string, conclusion: string | null) => ({
  databaseId: id, workflowDatabaseId: id, status, conclusion, createdAt: '2026-12-30T07:21:24Z',
  event: 'pull_request', headBranch: 'feature', headSha, url: url + '/actions/runs/' + id,
});
const skipped = run(1, 'completed', 'skipped');
const check = (id: number, conclusion: string) => ({
  __typename: 'CheckRun', name: 'job', workflowName: 'workflow-' + id, status: 'COMPLETED', conclusion,
  detailsUrl: url + '/actions/runs/' + id + '/job/2',
});

function mockStatus(checks: unknown[], runs: unknown[] | Error) {
  vi.mocked(runPrCommand).mockImplementation(async (args) => {
    if (args[0] === 'pr') return JSON.stringify({ url: url + '/pull/12', number: 12, headRefName: 'feature', headRefOid: headSha,
      state: 'OPEN', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: null, statusCheckRollup: checks });
    if (runs instanceof Error) throw runs;
    return JSON.stringify(runs);
  });
}

describe('PR HEADのActions実行とチェックの反映差', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(observePrCi).mockResolvedValue(PR_CI_OBSERVATION_WINDOW_MS);
  });

  it.each(['queued', 'in_progress', 'waiting'])('ジョブ登録前の%sから成功まで同じHEADを待つ', async (state) => {
    mockStatus([check(1, 'SKIPPED')], [skipped, run(2, state, null)]);
    expect((await fetchPrStatus(12, '/project')).ci).toMatchObject({ finished: false, passed: false });
    expect(runPrCommand).toHaveBeenCalledWith(expect.arrayContaining(['run', 'list', '--repo', 'github.com/org/repo',
      '--commit', headSha]), '/project', undefined);
    mockStatus([check(1, 'SKIPPED'), check(2, 'SUCCESS')], [skipped, run(2, 'completed', 'success')]);
    expect((await fetchPrStatus(12, '/project')).ci).toMatchObject({ finished: true, passed: true });
  });

  it('チェックに未反映の失敗を見落とさない', async () => {
    mockStatus([check(1, 'SUCCESS')], [run(2, 'completed', 'failure')]);
    expect((await fetchPrStatus(12, '/project')).ci).toMatchObject({ finished: true, passed: false });
  });

  it('スキップのみなら観測期間を待ち、その後は同じHEADで完了する', async () => {
    vi.mocked(observePrCi).mockResolvedValueOnce(PR_CI_OBSERVATION_WINDOW_MS - 1);
    mockStatus([check(1, 'SKIPPED')], [skipped]);
    expect((await fetchPrStatus(12, '/project')).ci.finished).toBe(false);
    expect((await fetchPrStatus(12, '/project')).ci.passed).toBe(true);
  });

  it('チェック0件でも完了した失敗の参照を調査に渡す', async () => {
    mockStatus([], [run(2, 'completed', 'failure')]);
    expect((await fetchPrStatus(12, '/project')).ci).toMatchObject({ finished: true, passed: false,
      checks: [{ url: url + '/actions/runs/2', passed: false }] });
  });

  it.each([[run(2, 'in_progress', null)], new Error('HTTP 502'), new Error('HTTP 403: rate limit exceeded')].map(runs => ({ runs })))(
    '外部CIの成功だけが見えてもActionsが未確定なら待つ $runs', async ({ runs }) => {
      mockStatus([{ __typename: 'StatusContext', context: 'External CI', state: 'SUCCESS' }], runs);
      expect((await fetchPrStatus(12, '/project')).ci).toMatchObject({ finished: false, passed: false });
    });

  it('外部CIだけを使うPRはActions権限を必要としない', async () => {
    mockStatus([{ __typename: 'StatusContext', context: 'External CI', state: 'SUCCESS' }], new Error('HTTP 403'));
    expect((await fetchPrStatus(12, '/project')).ci).toMatchObject({ finished: true, passed: true });
  });

  it('同じワークフローの過去の失敗や定期実行は対象から除く', async () => {
    const latest = { ...run(3, 'completed', 'success'), workflowDatabaseId: 2, createdAt: '2026-12-30T07:22:00Z' };
    mockStatus([check(3, 'SUCCESS')], [latest, run(2, 'completed', 'failure'),
      { ...run(4, 'queued', null), event: 'schedule' }, { ...run(5, 'queued', null), headBranch: 'other' }]);
    expect((await fetchPrStatus(12, '/project')).ci.passed).toBe(true);
  });

  it('Actions照会失敗時にスキップのみで成功とせず、明示skipを尊重する', async () => {
    mockStatus([check(1, 'SKIPPED')], new Error('HTTP 403'));
    expect((await fetchPrStatus(12, '/project')).ci.finished).toBe(false);
    expect((await fetchPrStatus(12, '/project', { ci: 'skip' })).ci.skipped).toBe(true);
  });

  it('手動実行が同じHEADにあればCI対象なしと判定しない', async () => {
    mockStatus([], [{ ...run(7, 'queued', null), event: 'workflow_dispatch' }]);
    expect((await fetchPrStatus(12, '/project')).ci.none).toBeUndefined();
  });

  it.each([
    { status: 'queued', conclusion: null, finished: false, passed: false },
    { status: 'in_progress', conclusion: null, finished: false, passed: false },
    { status: 'completed', conclusion: 'failure', finished: true, passed: false },
    { status: 'completed', conclusion: 'success', finished: true, passed: true },
  ])('観測期間後にスキップのみ見えても同じHEADの手動CIを判定する ($status, $conclusion)',
    async ({ status, conclusion, finished, passed }) => {
      const manual = { ...run(7, status, conclusion), event: 'workflow_dispatch',
        workflowDatabaseId: skipped.workflowDatabaseId, createdAt: '2026-12-30T07:21:00Z' };
      mockStatus([check(1, 'SKIPPED')], [skipped, manual]);
      expect((await fetchPrStatus(12, '/project')).ci).toMatchObject({ finished, passed });
    });

  it('同じHEADでも別ブランチの手動実行はPRの判定に含めない', async () => {
    const other = { ...run(7, 'queued', null), event: 'workflow_dispatch', headBranch: 'other' };
    mockStatus([check(1, 'SKIPPED')], [skipped, other]);
    expect((await fetchPrStatus(12, '/project')).ci).toMatchObject({ finished: true, passed: true });
  });

  it('チェックにURLもワークフロー名もなくても登録済みのActionsを待つ', async () => {
    mockStatus([{ ...check(1, 'SUCCESS'), detailsUrl: null, workflowName: null }], [run(2, 'queued', null)]);
    expect((await fetchPrStatus(12, '/project')).ci).toMatchObject({ finished: false, passed: false });
  });

  it('外部のスキップ済みチェックだけならActions権限がなくても観測期間後に完了する', async () => {
    mockStatus([{ ...check(1, 'SKIPPED'), detailsUrl: 'https://external.example/jobs/1', workflowName: null }],
      new Error('HTTP 403'));
    vi.mocked(observePrCi).mockResolvedValueOnce(PR_CI_OBSERVATION_WINDOW_MS - 1);
    expect((await fetchPrStatus(12, '/project')).ci.finished).toBe(false);
    expect((await fetchPrStatus(12, '/project')).ci).toMatchObject({ finished: true, passed: true });
  });

  it('チェック0件で観測期間経過後もActionsの不在が確認できた場合だけ対象なしにする', async () => {
    mockStatus([], new Error('HTTP 403'));
    expect((await fetchPrStatus(12, '/project')).ci.none).toBeUndefined();
    mockStatus([], []);
    expect((await fetchPrStatus(12, '/project')).ci.none).toBe(true);
  });
});
