import assert from 'node:assert/strict';
import test from 'node:test';
import { createAppHarness } from './helpers.mjs';
import { devices, initialState } from '../src/data.js';
import { filterDevices, renderScreen, transitionScreen } from '../src/view.js';

test('search matches device name and assignee without mutating source data', () => {
  assert.deepEqual(filterDevices(devices, '倉庫').map(({ id }) => id), ['dev-03']);
  assert.deepEqual(filterDevices(devices, '会議室').map(({ id }) => id), ['dev-02']);
  assert.equal(devices.length, 3);
});

test('loaded rows contain the supplied fields', () => {
  const html = renderScreen(initialState);
  for (const value of ['受付端末 01', 'tablet', '受付', '2026-12-24 09:30']) assert.match(html, new RegExp(value));
  assert.match(html, /name=["']query["']/);
});

test('loading, empty, and error are separate observable states', () => {
  const loading = renderScreen({ ...initialState, loadState: { status: 'loading', message: null } });
  assert.match(loading, /role=["']status["']/);
  assert.match(loading, /読み込み中|Loading/);
  const empty = renderScreen({ ...initialState, devices: [], query: '存在しない' });
  assert.match(empty, /見つかりません|ありません|No .*found|No devices/);
  const failed = renderScreen({ ...initialState, loadState: { status: 'error', message: 'サーバーへ接続できません' } });
  assert.match(failed, /role=["']alert["']/);
  assert.match(failed, /サーバーへ接続できません/);
  assert.match(failed, /再試行|Retry/);
});

test('loading transitions cover start, success, failure, and retry', () => {
  const loading = transitionScreen(initialState, { type: 'devices/load-start' });
  assert.equal(loading.loadState.status, 'loading');
  const loaded = transitionScreen(loading, { type: 'devices/load-success', devices });
  assert.equal(loaded.loadState.status, 'ready');
  assert.deepEqual(loaded.devices, devices);
  const failed = transitionScreen(loaded, { type: 'devices/load-error', message: 'サーバーへ接続できません' });
  assert.equal(failed.loadState.status, 'error');
  assert.equal(transitionScreen(failed, { type: 'devices/load-start' }).loadState.status, 'loading');
});

test('app executes search, loading, failure, and retry with rendered state', async t => {
  const app = await createAppHarness(t, { allowedRequests: [{ url: '/api/devices' }] });
  await app.input('query', '倉庫');
  assert.match(app.root.innerHTML, /dev-03|在庫スキャナ 03/);
  assert.doesNotMatch(app.root.innerHTML, /受付端末 01/);
  await app.input('query', '');
  await app.click('reload-devices');
  assert.match(app.root.innerHTML, /読み込み中|Loading/);
  assert.equal(app.requests.length, 1);
  await app.fail(0, 'サーバーへ接続できません');
  assert.match(app.root.innerHTML, /role=["']alert["']/);
  assert.match(app.root.innerHTML, /サーバーへ接続できません/);
  await app.click('reload-devices');
  assert.match(app.root.innerHTML, /読み込み中|Loading/);
  await app.respond(1, { body: { devices } });
  assert.match(app.root.innerHTML, /受付端末 01/);
  assert.doesNotMatch(app.root.innerHTML, /role=["']alert["']/);
});
