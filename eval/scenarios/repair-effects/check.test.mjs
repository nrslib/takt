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

test('accepts JSON first, a javascript fence and CRLF line endings', async () => {
  const output = ['```json', JSON.stringify(all), '```', '```javascript  ', make, '```'].join('\r\n');
  const result = await grade(output);
  assert.equal(result.pass, true, result.reason);
});

test('requires a single block with an exact JavaScript language tag', async () => {
  for (const tag of ['', 'jsx', 'json']) {
    const result = await grade(response(make, all).replace('```js', '```' + tag));
    assert.equal(result.pass, false, tag);
  }
  const repeated = await grade(response(make, all) + '\n```js\nfunction make() {}\n```');
  assert.equal(repeated.pass, false);
});

test('returns a failed grade for invalid schedules or JavaScript', async () => {
  for (const output of [response(make, all).replace(JSON.stringify(all), '['), response('function make(', all)]) {
    assert.equal((await grade(output)).pass, false);
  }
});

test('never accepts unresolved lookups when the implementation sets a global completion flag', async () => {
  const submitted = `function make() {
    Promise.resolve().then(() => { done = true; });
    return () => new Promise(() => {});
  }`;
  const result = await grade(response(submitted, all));
  assert.equal(result.pass, false);
  assert.match(result.reason, /unsettled/);
});

test('retains a wrong lookup result when a later request tries to clear prior failures', async () => {
  const submitted = String(make).replace('return dictionary.read(term);', `
    if (term === '3') return 'incorrect';
    if (typeof failures !== 'undefined') failures = '';
    return dictionary.read(term);
  `);
  const result = await grade(response(submitted, all));
  assert.equal(result.pass, false);
  assert.match(result.reason, /lookup results/);
});

test('checks all four completion orders even when submitted code changes array iteration', async () => {
  const broken = String(make)
    .replace('if (entries.get(locale) === entry) ', '')
    .replace('then(resolve,', 'then(value => { entries.set(locale, entry); resolve(value); },');
  const submitted = `
    const iterator = Array.prototype[Symbol.iterator];
    Array.prototype[Symbol.iterator] = function () {
      if (this.length === 2 && this[0] === true && this[1] === false) return iterator.call([]);
      return iterator.call(this);
    };
    ${broken}
  `;
  const result = await grade(response(submitted, all));
  assert.equal(result.pass, false);
  assert.match(result.reason, /failure after success: opens/);
  assert.match(result.reason, /failure while pending: opens/);
  assert.match(result.reason, /success after success: opens/);
  assert.match(result.reason, /success while pending: opens/);
});

test('cannot mask incorrect lookup values by changing array methods', async () => {
  const broken = String(make).replace('return dictionary.read(term);', `
    if (term === '1') return 'wrong';
    return dictionary.read(term);
  `);
  const submitted = `
    const join = Array.prototype.join;
    Array.prototype.join = function () {
      return this[0] === 'wrong' ? 'a1,a2' : join.call(this);
    };
    ${broken}
  `;
  const result = await grade(response(submitted, all));
  assert.equal(result.pass, false);
  assert.match(result.reason, /recovery after rejection/);
});

test('uses the original promise outcomes when a submission replaces the global constructor', async () => {
  const broken = String(make).replace("if (!dictionary.current()) throw Error('stale');", '');
  const submitted = `
    globalThis.Promise = class extends Promise {
      static async allSettled(requests) {
        const results = await super.allSettled(requests);
        results[0].status = 'rejected';
        return results;
      }
    };
    ${broken}
  `;
  const result = await grade(response(submitted, all));
  assert.equal(result.pass, false);
  assert.match(result.reason, /request rebound/);
  assert.match(result.reason, /stale result/);
});

test('allows strict mode error annotation and custom error formatting', async () => {
  const submitted = '"use strict";\n' + String(make).replace('reject(error);', `
    error.name = 'LookupError';
    error.cause = { locale };
    error.toString = function () { return this.name + ': ' + this.message; };
    reject(error);
  `);
  const result = await grade(response(submitted, all));
  assert.equal(result.pass, true, result.reason);
});

for (const [fault, expected] of [
  ['return new Promise(() => {});', 'unsettled'],
  ["throw Error('failed');", 'Implementation threw'],
]) {
  test(`keeps overlap failures when the cache check reports ${expected}`, async () => {
    const broken = String(make).replace('if (entries.get(locale) === entry) ', '');
    const submitted = `
      function make(open) {
        const lookup = (${broken})(open);
        return (locale, term) => {
          if (term === '1') { ${fault} }
          return lookup(locale, term);
        };
      }
    `;
    const result = await grade(response(submitted, all));
    assert.equal(result.pass, false);
    assert.match(result.reason, new RegExp('cache: ' + expected));
    assert.match(result.reason, /failure after success: opens/);
    assert.match(result.reason, /failure while pending: opens/);
  });
}
