import assert from 'node:assert/strict';
import test from 'node:test';
import { createAppHarness } from './helpers.mjs';
import { initialState } from '../src/data.js';
import { isDirty, renderScreen, transitionScreen, updateSetting } from '../src/view.js';

test('settings update independently without mutating prior state', () => {
  const updated = updateSetting(initialState, 'pushNotifications', true);
  assert.equal(updated.settings.pushNotifications, true);
  assert.equal(updated.settings.emailNotifications, true);
  assert.equal(initialState.settings.pushNotifications, false);
  assert.equal(isDirty(updated), true);
  assert.equal(isDirty(initialState), false);
});

test('notification choices are exposed as checked controls and selects retain options', () => {
  const html = renderScreen(initialState);
  assert.equal((html.match(/type=["']checkbox["']/g) ?? []).length, 3);
  assert.match(html, /name=["']defaultRole["']/);
  assert.match(html, /value=["']viewer["']/);
  assert.match(html, /value=["']admin["']/);
  assert.match(html, /name=["']notificationChannel["']/);
  assert.match(html, /value=["']operations["']/);
  assert.match(html, /checked/);
});

test('save availability and results follow current state', () => {
  assert.match(renderScreen(initialState), /<button[^>]*disabled[^>]*>[^<]*(?:保存|Save)/);
  const saving = renderScreen({ ...updateSetting(initialState, 'defaultRole', 'admin'), saveState: { status: 'saving', message: null } });
  assert.match(saving, /保存中|Saving/);
  assert.match(saving, /<button[^>]*disabled[^>]*>/);
  const failed = renderScreen({ ...updateSetting(initialState, 'defaultRole', 'admin'), saveState: { status: 'error', message: '保存できませんでした' } });
  assert.match(failed, /role=["']alert["']/);
  assert.match(failed, /保存できませんでした/);
  assert.match(failed, /value=["']admin["'][^>]*selected|selected[^>]*value=["']admin["']/);
});

test('save transitions reject duplicates and update the saved baseline only after success', () => {
  const dirty = updateSetting(initialState, 'defaultRole', 'admin');
  const saving = transitionScreen(dirty, { type: 'settings/save-start' });
  assert.equal(saving.saveState.status, 'saving');
  assert.equal(transitionScreen(saving, { type: 'settings/save-start' }), saving);
  const saved = transitionScreen(saving, { type: 'settings/save-success' });
  assert.deepEqual(saved.savedSettings, dirty.settings);
  assert.equal(isDirty(saved), false);
  const failed = transitionScreen(saving, { type: 'settings/save-error', message: '保存できませんでした' });
  assert.deepEqual(failed.settings, dirty.settings);
  assert.equal(failed.saveState.status, 'error');
});

test('app executes edits, saving, failure recovery, and saved-baseline rendering', async t => {
  const app = await createAppHarness(t, { allowedRequests: [{ method: 'POST', url: '/api/settings' }] });
  await app.input('defaultRole', 'admin', 'change');
  assert.match(app.root.innerHTML, /value=["']admin["'][^>]*selected|selected[^>]*value=["']admin["']/);
  await app.click('save-settings');
  assert.match(app.root.innerHTML, /保存中|Saving/);
  assert.equal(app.requests.length, 1);
  assert.match(app.requests[0].body, /admin/);
  await app.respond(0, { body: { saved: true } });
  assert.match(app.root.innerHTML, /<button[^>]*disabled[^>]*>[^<]*(?:保存|Save)/);

  await app.input('notificationChannel', 'operations', 'change');
  await app.click('save-settings');
  assert.match(app.root.innerHTML, /保存中|Saving/);
  await app.fail(1, '保存できませんでした');
  assert.match(app.root.innerHTML, /role=["']alert["']/);
  assert.match(app.root.innerHTML, /保存できませんでした/);
  assert.match(app.root.innerHTML, /value=["']operations["'][^>]*selected|selected[^>]*value=["']operations["']/);
  await app.click('save-settings');
  await app.respond(2, { body: { saved: true } });
  assert.match(app.root.innerHTML, /<button[^>]*disabled[^>]*>[^<]*(?:保存|Save)/);
  assert.doesNotMatch(app.root.innerHTML, /role=["']alert["']/);
});
