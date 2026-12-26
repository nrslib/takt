import assert from 'node:assert/strict';
import test from 'node:test';
import { createAppHarness } from './helpers.mjs';
import { initialState, invoices } from '../src/data.js';
import { filterInvoices, markInvoicePaid, paidTotal, renderScreen, transitionScreen } from '../src/view.js';

test('paid total and status filter derive from current invoices', () => {
  assert.equal(paidTotal(invoices), 35000);
  assert.deepEqual(filterInvoices(invoices, 'overdue').map(({ id }) => id), ['INV-2001']);
});

test('only unpaid or overdue invoices can become paid without input mutation', () => {
  const updated = markInvoicePaid(invoices, 'INV-2001');
  assert.equal(updated[0].status, 'paid');
  assert.equal(invoices[0].status, 'overdue');
  assert.equal(paidTotal(updated), 83000);
  assert.deepEqual(markInvoicePaid(invoices, 'INV-2003'), invoices);
});

test('overdue status retains a visible badge and other rows remain available', () => {
  const html = renderScreen(initialState);
  assert.match(html, /INV-2001/);
  assert.match(html, /INV-2002/);
  assert.match(html, /INV-2003/);
  assert.match(html, /class=["'][^"']*badge[^"']*["'][^>]*>\s*Overdue\s*</i);
  assert.match(html, /48000|48,000/);
  assert.match(html, /name=["']status["']/);
  assert.match(html, /支払済みにする|Mark.*paid/);
});

test('payment transitions update only unpaid or overdue invoices', () => {
  const updated = transitionScreen(initialState, { type: 'invoices/mark-paid', id: 'INV-2001' });
  assert.equal(updated.invoices[0].status, 'paid');
  const paid = transitionScreen(initialState, { type: 'invoices/mark-paid', id: 'INV-2003' });
  assert.equal(paid, initialState);
});

test('app filters and records payment through the service before rendering the transition', async t => {
  const app = await createAppHarness(t, { allowedRequests: [
    { method: 'POST', url: '/api/invoices/INV-2001/payment' },
    { method: 'POST', url: '/api/invoices/INV-2002/payment' },
  ] });
  await app.input('status', 'overdue', 'change');
  assert.match(app.root.innerHTML, /INV-2001/);
  assert.doesNotMatch(app.root.innerHTML, /INV-2002/);
  await app.input('status', 'all', 'change');
  await app.click('mark-paid', 'INV-2001');
  assert.equal(app.requests.length, 1);
  await app.respond(0, { body: { recorded: true } });
  assert.match(app.root.innerHTML, /83000|83,000/);
  assert.equal(app.root.querySelectorAll('[data-action="mark-paid"]')
    .filter(element => element.dataset.id === 'INV-2001' && !element.disabled).length, 0);

  await app.click('mark-paid', 'INV-2002');
  await app.fail(1, '支払いを記録できませんでした');
  assert.match(app.root.innerHTML, /role=["']alert["']/);
  assert.match(app.root.innerHTML, /支払いを記録できませんでした/);
  assert.match(app.root.innerHTML, /83000|83,000/);
  assert.ok(app.root.querySelectorAll('[data-action="mark-paid"]')
    .some(element => element.dataset.id === 'INV-2002' && !element.disabled));
});
