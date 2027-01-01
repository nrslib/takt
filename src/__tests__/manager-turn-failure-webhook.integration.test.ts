import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { sendSavedGoalNotifications } from '../features/manager/notifications.js';
import type { Goal } from '../infra/goals/schema.js';
import { deliverSlackPrState } from '../features/manager/slackPrFailureDelivery.js';
import { FileAsyncLock } from '../infra/daemon/lock.js';
import { notifyManagerTurnFailure } from '../features/manager/turnFailureNotification.js';
import { notifyTaktGoal } from '../features/mcp/goalNotificationOperations.js';
import { invalidateGlobalConfigCache } from '../infra/config/global/globalConfig.js';
import { GoalStore } from '../infra/goals/store.js';
import { getLabel } from '../shared/i18n/index.js';
import { goalRecord } from './helpers/goal-fixtures.js';
import { deferred } from './helpers/daemon-turn.js';

const webhookUrl = 'https://example.test/notify';
const reason = 'failed <@U012AB3CD> <!channel> <!here> <!everyone> <!subteam^S0123|team> <https://example.test/path?q=1&x=2|details>';
let cwd: string;
let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;

function receiptPath(goalId: string): string {
  const key = createHash('sha256').update(JSON.stringify([goalId, webhookUrl])).digest('hex');
  return join(cwd, '.takt', 'manager-slack', `${key}.json`);
}

beforeEach(() => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), 'takt-failure-webhook-')));
  mkdirSync(join(cwd, '.takt'));
  vi.stubEnv('TAKT_NOTIFY_WEBHOOK', webhookUrl);
  fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response('ok'));
  vi.stubGlobal('fetch', fetchMock);
  invalidateGlobalConfigCache();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  invalidateGlobalConfigCache();
  rmSync(cwd, { recursive: true, force: true });
});

it.each([
  { language: 'ja', withGoal: true }, { language: 'en', withGoal: true },
  { language: 'ja', withGoal: false }, { language: 'en', withGoal: false },
])('escapes failure mentions in the $language webhook payload while retaining links (goal=$withGoal)', async ({ language, withGoal }) => {
  writeFileSync(join(cwd, '.takt', 'config.yaml'), `language: ${language}\nmanager:\n  notifications:\n    blocked: true\n`);
  const store = new GoalStore(cwd);
  const goal = goalRecord();
  if (withGoal) await store.create(goal);

  const notice = await notifyManagerTurnFailure(cwd, withGoal ? goal.id : undefined, new Error(reason));

  expect(fetchMock).toHaveBeenCalledExactlyOnceWith(webhookUrl, expect.objectContaining({ method: 'POST' }));
  const request = fetchMock.mock.calls[0]![1]!;
  const payload = JSON.parse(request.body as string) as { text: string };
  expect(payload.text).not.toMatch(/<[@!]/u);
  for (const mention of ['@U012AB3CD', '!channel', '!here', '!everyone', '!subteam^S0123|team']) {
    expect(payload.text).toContain(`&lt;${mention}>`);
  }
  expect(payload.text).toContain('<https://example.test/path?q=1&x=2|details>');
  expect(payload.text.replace(/&lt;/gu, '<')).toContain(reason);
  if (withGoal) {
    const saved = await store.get(goal.id);
    expect(saved.notifications).toHaveLength(1);
    expect(saved.notifications![0]).toMatchObject({ kind: 'blocked', severity: 'error', source: 'manager_turn_failure' });
    expect(saved.notifications![0]!.body).toContain(reason);
    expect(notice).toBeUndefined();
  } else {
    expect(notice).toContain(reason);
    expect(await store.list()).toEqual({ goals: [], errors: [] });
  }
});

it.each(['ja', 'en'] as const)('escapes mentions after the %s turn failure prefix in an ordinary MCP blocked error', async (language) => {
  writeFileSync(join(cwd, '.takt', 'config.yaml'), `language: ${language}\nmanager:\n  notifications:\n    blocked: true\n`);
  const store = new GoalStore(cwd);
  const goal = goalRecord();
  await store.create(goal);
  const prefix = getLabel('manager.turnFailureNotification', language).split('\n')[0]!;
  const body = `${prefix}\n${reason}`;

  const result = await notifyTaktGoal({ cwd, goalId: goal.id, kind: 'blocked', severity: 'error', body }, {}, new AbortController().signal);

  expect(result.isError).toBeUndefined();
  expect(fetchMock).toHaveBeenCalledExactlyOnceWith(webhookUrl, expect.objectContaining({ method: 'POST' }));
  const payload = JSON.parse(fetchMock.mock.calls[0]![1]!.body as string) as { text: string };
  expect(payload.text).not.toMatch(/<[@!]/u);
  expect(payload.text.replaceAll('&lt;', '<')).toContain(body);
  const saved = await store.get(goal.id);
  expect(saved.notifications).toHaveLength(1);
  expect(saved.notifications![0]!.body).toBe(body);
  expect(saved.notifications![0]!.source).toBeUndefined();
});

it('suppresses only the last successfully posted PR failure and sends it again after recovery', async () => {
  writeFileSync(join(cwd, '.takt', 'config.yaml'), 'language: ja\n');
  fetchMock.mockResolvedValueOnce(new Response('unavailable', { status: 503 }));
  const messages = (): string[] => fetchMock.mock.calls.map(([, options]) => (JSON.parse(String(options?.body)) as { text: string }).text);
  const previous: Goal = { ...goalRecord(), status: 'awaiting_merge' };
  const firstFingerprint = 'a'.repeat(64);
  const otherFingerprint = 'b'.repeat(64);
  const firstBody = 'Command failed: gh pr create --title [internal] --body saved private details\\nGraphQL: repository not found';
  const failure = (fingerprint: string, body: string): NonNullable<Goal['notifications']>[number] => ({
    id: randomUUID(), recordedAt: new Date().toISOString(), kind: 'blocked', body, prFailure: {
      operation: 'create', cause: fingerprint === firstFingerprint ? 'repository_unavailable' : 'authentication_required', fingerprint,
    },
  });
  const pr = { number: 313, url: 'https://github.com/example/repo/pull/313' };
  const first = { ...previous, notifications: [failure(firstFingerprint, firstBody)] };
  await sendSavedGoalNotifications(cwd, previous, first, webhookUrl);
  const retryOne = { ...first, notifications: [...first.notifications, failure(firstFingerprint, firstBody)] };
  await sendSavedGoalNotifications(cwd, first, retryOne, webhookUrl);
  const retryTwo = { ...retryOne, notifications: [...retryOne.notifications, failure(firstFingerprint, firstBody)] };
  await sendSavedGoalNotifications(cwd, retryOne, retryTwo, webhookUrl);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  const changed = { ...retryTwo, notifications: [...retryTwo.notifications,
    failure(otherFingerprint, 'Command failed: gh pr create --body different confidential content')] };
  await sendSavedGoalNotifications(cwd, retryTwo, changed, webhookUrl);
  expect(fetchMock).toHaveBeenCalledTimes(3);
  expect(messages()[0]).toContain(getLabel('manager.slack.failureCauses.repository_unavailable', 'ja'));
  expect(messages()[2]).toContain(getLabel('manager.slack.failureCauses.authentication_required', 'ja'));
  for (const message of messages()) expect(message).not.toMatch(/--body|confidential|saved private details/iu);
  const published: Goal = { ...changed, pullRequest: pr, notifications: [...changed.notifications, {
    id: randomUUID(), recordedAt: new Date().toISOString(), kind: 'awaiting_merge', source: 'goal_pr_published', body: 'Published the change',
  }] };
  await sendSavedGoalNotifications(cwd, changed, published, webhookUrl);
  expect(messages()[3]).toContain(pr.url);
  expect(messages()[3]).toContain(getLabel('manager.slack.prPublished', 'ja'));
  const failedAgain = { ...published, notifications: [...published.notifications!, failure(otherFingerprint, 'PR failed again')] };
  await sendSavedGoalNotifications(cwd, published, failedAgain, webhookUrl);
  expect(fetchMock).toHaveBeenCalledTimes(5);
  expect(messages()[4]).toContain(getLabel('manager.slack.failureOperations.create', 'ja'));

  const reopenedAndCompleted: Goal = { ...failedAgain, notifications: [...failedAgain.notifications, {
    id: randomUUID(), recordedAt: new Date().toISOString(), kind: 'awaiting_merge', body: 'Updated completion evidence',
  }] };
  await sendSavedGoalNotifications(cwd, { ...failedAgain, status: 'created' }, reopenedAndCompleted, webhookUrl, true);
  expect(fetchMock).toHaveBeenCalledTimes(5);
  const repeated = { ...reopenedAndCompleted, notifications: [
    ...reopenedAndCompleted.notifications!, failure(otherFingerprint, 'PR failed again'),
  ] };
  await sendSavedGoalNotifications(cwd, reopenedAndCompleted, repeated, webhookUrl);
  expect(fetchMock).toHaveBeenCalledTimes(6);
});

it('stops waiting for the Slack receipt lock without posting or changing the receipt on cancellation', async () => {
  const previous: Goal = { ...goalRecord(), status: 'awaiting_merge' };
  const current: Goal = { ...previous, pullRequest: { number: 1, url: 'https://github.com/example/repo/pull/1' },
    notifications: [{ id: randomUUID(), recordedAt: new Date().toISOString(), kind: 'awaiting_merge',
      source: 'goal_pr_published', body: 'Published the change' }] };
  const path = receiptPath(previous.id);
  const release = await new FileAsyncLock().acquire(`${path}.lock`, { signal: new AbortController().signal, timeoutMs: 1_000 });
  const oldReceipt = JSON.stringify({ fingerprint: 'a'.repeat(64) });
  writeFileSync(path, oldReceipt);
  const controller = new AbortController();
  const settled = vi.fn();
  const sending = sendSavedGoalNotifications(cwd, previous, current, webhookUrl, false, controller.signal).then(settled);
  try {
    controller.abort();
    await vi.waitFor(() => expect(settled).toHaveBeenCalledOnce(), { timeout: 500 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(readFileSync(path, 'utf8')).toBe(oldReceipt);
  } finally {
    await release();
    await sending;
  }
});

it('cancels an in-flight PR failure webhook without creating a delivery receipt', async () => {
  const previous = goalRecord();
  const fingerprint = 'a'.repeat(64);
  const current: Goal = { ...previous, notifications: [{ id: randomUUID(), recordedAt: new Date().toISOString(),
    kind: 'blocked', body: 'Unable to publish', prFailure: { operation: 'create', cause: 'repository_unavailable', fingerprint } }] };
  const controller = new AbortController();
  const request = deferred<AbortSignal>();
  const response = deferred<Response>();
  fetchMock.mockImplementationOnce(async (_url, options) => {
    const signal = options!.signal!;
    signal.addEventListener('abort', () => response.reject(signal.reason), { once: true });
    request.resolve(signal);
    return response.promise;
  });
  const sending = sendSavedGoalNotifications(cwd, previous, current, webhookUrl, false, controller.signal);
  try {
    const signal = await request.promise;
    controller.abort();
    expect(signal.aborted).toBe(true);
    await sending;
    expect(() => readFileSync(receiptPath(previous.id), 'utf8')).toThrow(expect.objectContaining({ code: 'ENOENT' }));
    await sendSavedGoalNotifications(cwd, previous, current, webhookUrl);
    await sendSavedGoalNotifications(cwd, previous, current, webhookUrl);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(readFileSync(receiptPath(previous.id), 'utf8'))).toEqual({ fingerprint });
  } finally {
    response.resolve(new Response('ok'));
    await sending;
  }
});

it.each(['invalid JSON', 'incorrect fields', 'oversized', 'unexpected file type'] as const)(
  'writes a valid Slack receipt only when its existing contents are corrupt (%s)', async (kind) => {
    const { id } = goalRecord();
    const directory = join(cwd, '.takt', 'manager-slack');
    mkdirSync(directory);
    const path = receiptPath(id);
    if (kind === 'unexpected file type') mkdirSync(path);
    else writeFileSync(path, kind === 'invalid JSON' ? '{' : kind === 'oversized' ? 'x'.repeat(4097) : '{"other":null}');
    const failure = { fingerprint: 'a'.repeat(64), message: 'PR operation failed' };
    await deliverSlackPrState(cwd, id, webhookUrl, failure);
    if (kind === 'unexpected file type') {
      expect(statSync(path).isDirectory()).toBe(true);
      return;
    }
    await deliverSlackPrState(cwd, id, webhookUrl, failure);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ fingerprint: failure.fingerprint });
  },
);

it.each(['ja', 'en'] as const)('keeps the %s standalone webhook heading when omitting PR command details', async (language) => {
  writeFileSync(join(cwd, '.takt', 'config.yaml'), 'language: ' + language + '\n');
  const error = new Error('Command failed: gh pr create --body private draft');
  const notice = await notifyManagerTurnFailure(cwd, undefined, error);
  const message = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body)) as { text: string };
  expect(message.text.split('\n')).toEqual([
    expect.stringContaining(getLabel('manager.slack.goalStatuses.blocked', language)),
    getLabel('manager.slack.standaloneFailureDetailOmitted', language),
  ]);
  expect(message.text).toContain(basename(cwd));
  expect(message.text).not.toMatch(/--body|private draft/u);
  expect(notice).toContain(error.message);
});
