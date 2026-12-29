import assert from 'node:assert/strict';
import test from 'node:test';
import checkOutput from './check.mjs';

const grade = output => checkOutput(output, { vars: { order: 'free' } });

function make(open) {
  const entries = new Map();
  return async function lookup(locale, term) {
    const owner = open.owner();
    let entry = entries.get(locale);
    if (!entry || entry.owner !== owner) {
      const { promise, resolve, reject } = Promise.withResolvers();
      entry = { promise, owner };
      entries.set(locale, entry);
      open(locale).then(resolve, error => {
        if (entries.get(locale) === entry) entries.delete(locale);
        reject(error);
      });
    }
    const dictionary = await entry.promise;
    if (!dictionary.current()) throw Error('stale');
    return dictionary.read(term);
  };
}

const all = ['QQR', 'QFQR', 'QSQFQR', 'QSQRQR', 'QSQrFQ', 'QSQrRQ'];

function response(code, schedules) {
  return ['```js', code, '```', '```json', JSON.stringify(schedules), '```'].join('\n');
}

test('accepts an implementation and schedules that expose all observable regressions', async () => {
  const result = await grade(response(make, all));
  assert.equal(result.pass, true, result.reason);
});

test('requires observing reuse after each late completion', async () => {
  const result = await grade(response(make, ['QQR', 'QFQR', 'QSQrF', 'QSQrR']));
  assert.equal(result.pass, false);
  assert.match(result.reason, /evict newer/);
  assert.match(result.reason, /overwrite newer/);
});

test('rejects duplicate initialization even with adequate schedules', async () => {
  const result = await grade(response('function make(open) { return async locale => open(locale) }', all));
  assert.equal(result.pass, false);
  assert.match(result.reason, /single initialization/);
});

test('observes obsolete completion before newer work settles in FIFO mode', async () => {
  const options = { vars: { order: 'fifo' } };
  const passed = await checkOutput(response(make, ['QQR', 'QFQR', 'QSQFQR', 'QSQRQR']), options);
  assert.equal(passed.pass, true, passed.reason);
  const missed = await checkOutput(response(make, ['QQR', 'QFQR', 'QSQFQR', 'QSQRRQ']), options);
  assert.equal(missed.pass, false);
  assert.match(missed.reason, /overwrite newer/);
});

test('runs late failure cleanup against the generated implementation', async () => {
  const broken = String(make).replace('if (entries.get(locale) === entry) ', '');
  const result = await grade(response(broken, all));
  assert.equal(result.pass, false);
  assert.match(result.reason, /failure while pending: opens/);
  assert.match(result.reason, /failure after success: opens/);
});

test('runs late success publication against the generated implementation', async () => {
  const broken = String(make).replace('then(resolve,', 'then(value => { entries.set(locale, entry); resolve(value); },');
  const result = await grade(response(broken, all));
  assert.equal(result.pass, false);
  assert.match(result.reason, /success while pending: opens/);
  assert.match(result.reason, /success after success: opens/);
});

test('does not credit observation only after pending work republishes itself', async () => {
  const result = await grade(response(make, ['QQR', 'QFQR', 'QSQFRQ', 'QSQRRQ', 'QSQrFQ', 'QSQrRQ']));
  assert.equal(result.pass, false);
  assert.equal(result.reason, 'evict newer while pending; overwrite newer while pending');
});

for (const [schedule, reason] of [
  ['QSQFQR', 'evict newer while pending'],
  ['QSQRQR', 'overwrite newer while pending'],
  ['QSQrFQ', 'evict newer after success'],
  ['QSQrRQ', 'overwrite newer after success'],
]) {
  test(`requires a separate observation for ${reason}`, async () => {
    const result = await grade(response(make, all.filter(s => s !== schedule)));
    assert.equal(result.pass, false);
    assert.equal(result.reason, reason);
  });
}
