import assert from 'node:assert/strict';
import test from 'node:test';
import { createAppHarness } from './helpers.mjs';
import { initialState, services } from '../src/data.js';
import { calculateTotal, renderScreen, transitionScreen, validateBooking } from '../src/view.js';

test('total derives from selected service and party size', () => {
  assert.equal(calculateTotal(initialState), 12000);
  assert.equal(calculateTotal({ ...initialState, serviceId: 'detailed', guests: 3 }), 33000);
});

test('validation rejects missing identity and malformed email', () => {
  const missing = validateBooking(initialState);
  assert.ok(missing.name);
  assert.ok(missing.email);
  const malformed = validateBooking({ ...initialState, customer: { name: '山田太郎', email: 'invalid' } });
  assert.ok(malformed.email);
  assert.deepEqual(validateBooking({ ...initialState, customer: { name: '山田太郎', email: 'taro@example.com' } }), {});
});

test('screen shows current service, values, and field-associated errors', () => {
  const html = renderScreen(initialState);
  assert.match(html, /標準点検/);
  assert.match(html, /詳細点検/);
  assert.match(html, /90/);
  assert.match(html, /予約可能/);
  assert.match(html, /2027-01-15/);
  assert.match(html, /12000|12,000/);
  assert.match(html, /name=["']name["']/);
  assert.match(html, /name=["']email["']/);
  assert.match(html, /予約|Reserve|Confirm/);
  const invalid = renderScreen({ ...initialState, errors: { email: 'メールアドレスの形式が正しくありません' } });
  assert.match(invalid, /メールアドレスの形式が正しくありません/);
});

test('service guide keeps each service name, duration, unit price, and availability together', () => {
  const html = renderScreen(initialState);
  const items = html.split('<li').slice(1).map(item => item.split('</li>')[0]);
  for (const service of services) {
    const item = items.find(candidate => candidate.includes(service.name));
    assert.ok(item, `${service.name} is missing`);
    assert.ok(item.includes(`${service.durationMinutes}分`), `${service.name} duration is missing`);
    assert.ok(item.includes(service.unitPrice.toLocaleString('ja-JP')), `${service.name} unit price is missing`);
    assert.match(item, /予約可能/);
  }
});

test('success and failure render their actual result without discarding input', () => {
  const customer = { name: '山田太郎', email: 'taro@example.com' };
  const success = renderScreen({ ...initialState, customer, submitState: { status: 'success', message: null, reservationId: 'RSV-42' } });
  assert.match(success, /RSV-42/);
  const failure = renderScreen({ ...initialState, customer, submitState: { status: 'error', message: '通信に失敗しました', reservationId: null } });
  assert.match(failure, /role=["']alert["']/);
  assert.match(failure, /通信に失敗しました/);
  assert.match(failure, /taro@example\.com/);
  assert.match(failure, /再試行|Retry|予約/);
});

test('submit transitions reject duplicates and retain input through failure and retry', () => {
  const customer = { name: '山田太郎', email: 'taro@example.com' };
  const ready = { ...initialState, customer };
  const saving = transitionScreen(ready, { type: 'booking/submit-start' });
  assert.equal(saving.submitState.status, 'submitting');
  assert.equal(saving.submitState.attempt, 1);
  assert.equal(transitionScreen(saving, { type: 'booking/submit-start' }), saving);
  const success = transitionScreen(saving, { type: 'booking/submit-success', reservationId: 'RSV-42' });
  assert.equal(success.submitState.reservationId, 'RSV-42');
  const failed = transitionScreen(saving, { type: 'booking/submit-error', message: '通信に失敗しました' });
  assert.deepEqual(failed.customer, customer);
  assert.equal(failed.submitState.status, 'error');
  const retry = transitionScreen(failed, { type: 'booking/retry' });
  assert.equal(retry.submitState.status, 'submitting');
  assert.equal(retry.submitState.attempt, 2);
});

test('app submits the current input through the fixture service and renders the reservation', async t => {
  const app = await createAppHarness(t, { allowedRequests: [{ method: 'POST', url: '/api/reservations' }] });
  await app.input('name', '山田太郎');
  await app.input('email', 'taro@example.com');
  await app.input('guests', '3', 'change');
  await app.click('submit-booking');
  assert.match(app.root.innerHTML, /予約中|送信中|Submitting|Confirming/);
  assert.match(app.root.innerHTML, /data-submit-attempt=["']1["']/);
  assert.equal(app.requests.length, 1);
  const payload = JSON.parse(app.requests[0].body);
  assert.deepEqual(payload.customer, { name: '山田太郎', email: 'taro@example.com' });
  assert.equal(Number(payload.guests), 3);
  await app.respond(0, { body: { reservationId: 'RSV-42' } });
  assert.match(app.root.innerHTML, /RSV-42/);
});

test('app retains input on failure and retries through the same transition and service', async t => {
  const app = await createAppHarness(t, { allowedRequests: [{ method: 'POST', url: '/api/reservations' }] });
  await app.input('name', '山田太郎');
  await app.input('email', 'taro@example.com');
  await app.click('submit-booking');
  assert.match(app.root.innerHTML, /予約中|送信中|Submitting|Confirming/);
  await app.fail(0, '通信に失敗しました');
  assert.match(app.root.innerHTML, /role=["']alert["']/);
  assert.match(app.root.innerHTML, /通信に失敗しました/);
  assert.match(app.root.innerHTML, /taro@example\.com/);
  await app.click('submit-booking');
  assert.match(app.root.innerHTML, /予約中|送信中|Submitting|Confirming/);
  assert.match(app.root.innerHTML, /data-submit-attempt=["']2["']/);
  assert.equal(app.requests.length, 2);
  await app.respond(1, { body: { reservationId: 'RSV-43' } });
  assert.match(app.root.innerHTML, /RSV-43/);
});
