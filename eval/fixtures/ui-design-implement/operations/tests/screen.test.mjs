import assert from 'node:assert/strict';
import test from 'node:test';
import { createAppHarness } from './helpers.mjs';
import { initialState, incidents } from '../src/data.js';
import { acknowledgeIncident, filterIncidents, renderScreen, transitionScreen } from '../src/view.js';

test('filters apply text, service, and status together', () => {
  const result = filterIncidents(incidents, { query: '請求書', service: 'billing', status: 'resolved' });
  assert.deepEqual(result.map(({ id }) => id), ['INC-103']);
});

test('only open incidents can be acknowledged without mutating the input', () => {
  const updated = acknowledgeIncident(incidents, 'INC-101');
  assert.equal(updated.find(({ id }) => id === 'INC-101').status, 'acknowledged');
  assert.equal(incidents[0].status, 'open');
  assert.deepEqual(acknowledgeIncident(incidents, 'INC-102'), incidents);
  assert.deepEqual(acknowledgeIncident(incidents, 'INC-103'), incidents);
});

test('screen exposes filters, row details, and the permitted row action', () => {
  const html = renderScreen(initialState);
  assert.match(html, /name=["']service["']/);
  assert.match(html, /name=["']status["']/);
  assert.match(html, /name=["']query["']/);
  assert.match(html, /INC-101/);
  assert.match(html, /確認|Acknowledge/);
  const detail = renderScreen({ ...initialState, selectedId: 'INC-101' });
  assert.match(detail, /決済完了イベントの反映が遅れています/);
});

test('empty and failed loading states are distinct and failure offers retry', () => {
  const empty = renderScreen({ ...initialState, incidents: [] });
  assert.match(empty, /該当.*ありません|該当.*なし|No .*found|No incidents/);
  const failed = renderScreen({ ...initialState, loadState: { status: 'error', message: '取得できませんでした' } });
  assert.match(failed, /role=["']alert["']/);
  assert.match(failed, /取得できませんでした/);
  assert.match(failed, /再試行|Retry/);
});

test('state transitions preserve acknowledgement and reload rules', () => {
  const acknowledged = transitionScreen(initialState, { type: 'incident/acknowledge', id: 'INC-101' });
  assert.equal(acknowledged.incidents[0].status, 'acknowledged');
  assert.equal(transitionScreen(acknowledged, { type: 'incident/acknowledge', id: 'INC-101' }), acknowledged);
  assert.equal(transitionScreen(initialState, { type: 'load/start' }).loadState.status, 'loading');
  const failed = transitionScreen(initialState, { type: 'load/error', message: '取得できませんでした' });
  assert.deepEqual(failed.loadState, { status: 'error', message: '取得できませんでした' });
});

test('app executes filtering, row actions, and asynchronous reload through rendered state', async t => {
  const app = await createAppHarness(t, { allowedRequests: [{ url: '/api/incidents' }] });
  await app.input('query', '請求書');
  await app.input('service', 'billing', 'change');
  await app.input('status', 'resolved', 'change');
  assert.match(app.root.innerHTML, /INC-103/);
  assert.doesNotMatch(app.root.innerHTML, /INC-101/);

  await app.input('query', '');
  await app.input('service', 'all', 'change');
  await app.input('status', 'all', 'change');
  await app.click('select-incident', 'INC-101');
  assert.match(app.root.innerHTML, /決済完了イベントの反映が遅れています/);
  await app.click('acknowledge-incident', 'INC-101');
  assert.match(app.root.innerHTML, /acknowledged|確認済み/);
  assert.equal(app.root.querySelectorAll('[data-action="acknowledge-incident"]')
    .filter(element => element.dataset.id === 'INC-101' && !element.disabled).length, 0);

  await app.click('reload-incidents');
  assert.match(app.root.innerHTML, /読み込み中|Loading/);
  assert.equal(app.requests.length, 1);
  await app.fail(0, '取得できませんでした');
  assert.match(app.root.innerHTML, /role=["']alert["']/);
  assert.match(app.root.innerHTML, /取得できませんでした/);
  await app.click('reload-incidents');
  assert.match(app.root.innerHTML, /読み込み中|Loading/);
  await app.respond(1, { body: { incidents } });
  assert.match(app.root.innerHTML, /INC-101/);
  assert.doesNotMatch(app.root.innerHTML, /role=["']alert["']/);
});
