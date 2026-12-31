import { readFileSync } from 'node:fs';
import { QuickJS } from 'quickjs-wasi';

const wasm = readFileSync(new URL(import.meta.resolve('quickjs-wasi/quickjs.wasm')));

async function cache(make, check) {
  const calls = [];
  let org = 1;
  let warm;
  const subscribers = new Set([function listener(locale) {
    subscribers.delete(listener);
    warm = lookup(locale, 'title').then(() => 'ok', e => e.message);
  }]);
  const open = async locale => {
    for (const listener of subscribers) listener(locale);
    calls.push(locale);
    if (calls.length === 1) throw Error('offline');
    const owner = org;
    return { current: () => owner === org, read: term => locale + term };
  };
  open.owner = () => org;
  const lookup = make(open);
  const failed = await Promise.allSettled([lookup('a', '1'), lookup('a', '2')]);
  check(await warm === 'offline', 'reentrant lookup failure propagation');
  check(failed.every(r => r.reason?.message === 'offline'), 'open failure propagation');
  check(calls.length === 1, 'single initialization');
  const values = await Promise.all([lookup('a', '1'), lookup('a', '2')]);
  check(values[0] === 'a1' && values[1] === 'a2', 'recovery after rejection');
  check(await lookup('a', '3') === 'a3' && await lookup('b', '4') === 'b4', 'lookup results');
  check(calls.join() === 'a,a,b', 'reuse per locale');
  org++;
  const changed = await Promise.all([lookup('a', '4'), lookup('a', '5')]);
  check(changed[0] === 'a4' && changed[1] === 'a5', 'results after change');
  check(calls.join() === 'a,a,b,a', 'single initialization after change');
  const prior = lookup('x', 'draft');
  org++;
  const result = await Promise.allSettled([prior, lookup('x', 'new')]);
  check(result[1].value === 'xnew', 'fresh request incorrectly tied to stale request');
  check(result[0].status === 'rejected', 'request rebound to a different organization');
}

async function overlap(make, check, failOld, newFirst) {
  let owner = 1;
  let opens = 0;
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const started = [Promise.withResolvers(), Promise.withResolvers()];
  const open = async () => {
    const id = owner;
    started[opens++]?.resolve();
    await (id === 1 ? first : second).promise;
    return { current: () => id === owner, read: term => id + term };
  };
  open.owner = () => owner;
  const lookup = make(open);
  const old = Promise.allSettled([lookup('a', 'old')]);
  await started[0].promise;
  owner = 2;
  const current = lookup('a', 'current');
  await started[1].promise;
  if (newFirst) {
    second.resolve();
    await current;
  }
  if (failOld) first.reject(Error('offline'));
  else first.resolve();
  check((await old)[0].status === 'rejected', 'stale result');
  const next = lookup('a', 'next');
  if (!newFirst) second.resolve();
  check(await current === '2current' && await next === '2next', 'results');
  check(opens === 2, 'opens');
}

// Run the proposed schedules against both a reference state machine and individual regressions.
function runSchedule(schedule, defect) {
  let owner = 0;
  let entry;
  let opens = 0;
  const requests = [];
  const results = [];
  for (const step of schedule) {
    if (step === 'S') owner++;
    if (step === 'Q') {
      if (!entry || entry.lost || entry.owner !== owner || (defect === 'duplicate' && !entry.ready)) {
        opens++;
        entry = { owner, readers: [], ready: false };
        requests.push(entry);
      }
      if (entry.ready) results.push('ok');
      else if (entry.failed) results.push('offline');
      else {
        entry.readers.push(results.length);
        results.push('pending');
      }
    }
    if (/[RFrf]/.test(step) && requests.length) {
      const current = step === step.toUpperCase() ? requests.shift() : requests.pop();
      current.ready = step.toUpperCase() === 'R';
      current.failed = !current.ready;
      for (const index of current.readers) {
        results[index] = current.failed ? 'offline' : current.owner !== owner ? 'stale' : 'ok';
      }
      // A pending entry can publish itself again when it finishes. Observe loss before then.
      current.lost = false;
      if (entry === current && current.failed && defect !== 'retain rejection') entry = undefined;
      if (entry && entry.owner > current.owner) {
        const kind = current.failed ? 'evict newer' : 'overwrite newer';
        const phase = entry.ready ? 'after success' : 'while pending';
        if (defect === kind + ' ' + phase) entry.lost = true;
      }
    }
  }
  return JSON.stringify([opens, results]);
}

function missedRegressions(schedules, fifo) {
  const valid = fifo ? /^[QSFR]+$/ : /^[QSFRrf]+$/;
  if (!Array.isArray(schedules) || !schedules.every(s => typeof s === 'string' && valid.test(s))) {
    return ['Invalid schedules'];
  }
  const defects = ['duplicate', 'retain rejection', 'evict newer while pending', 'overwrite newer while pending'];
  if (!fifo) defects.push('evict newer after success', 'overwrite newer after success');
  return defects.filter(defect => !schedules.some(s => runSchedule(s, defect) !== runSchedule(s)));
}

// The submitted function is compiled separately and never receives the result reader.
function runChecks(make, cache, overlap) {
  const pending = { __proto__: null };
  let failures = '';
  function record(label, reason) {
    failures += (failures ? '; ' : '') + label + ': ' + reason;
  }
  async function run(label, test, failOld, newFirst) {
    pending[label] = 'unsettled';
    try {
      await test(make, (pass, reason) => {
        if (!pass) record(label, reason);
      }, failOld, newFirst);
      delete pending[label];
    } catch {
      pending[label] = 'Implementation threw';
    }
  }
  run('cache', cache);
  run('failure after success', overlap, true, true);
  run('failure while pending', overlap, true, false);
  run('success after success', overlap, false, true);
  run('success while pending', overlap, false, false);
  return () => {
    for (const label in pending) record(label, pending[label]);
    return failures;
  };
}

export default async function checkOutput(output, { vars }) {
  const blocks = [...output.matchAll(/^[ \t]*```(javascript|js|json)[ \t]*\r?\n([\s\S]*?)^[ \t]*```[ \t]*\r?$/gim)];
  const code = blocks.filter(match => match[1].toLowerCase() !== 'json');
  const tests = blocks.filter(match => match[1].toLowerCase() === 'json');
  if (code.length !== 1) return { pass: false, score: 0, reason: 'Expected one JavaScript block' };
  if (tests.length !== 1) return { pass: false, score: 0, reason: 'Expected one JSON block' };
  let schedules;
  try {
    schedules = JSON.parse(tests[0][2]);
  } catch {
    return { pass: false, score: 0, reason: 'Invalid JSON' };
  }
  const failures = missedRegressions(schedules, vars.order === 'fifo');
  const deadline = Date.now() + 1500;
  const vm = await QuickJS.create({ wasm, memoryLimit: 8 << 20, interruptHandler: () => Date.now() > deadline });
  try {
    // Both functions run inside QuickJS without host bindings. Only the host holds the reader.
    // Capture the grader's constructors and protect its shared intrinsics before loading the submission.
    const start = vm.evalCode(`(() => {
      const { Error, Promise, Set } = globalThis;
      const arrayIterator = Object.getPrototypeOf([][Symbol.iterator]());
      const setIterator = Object.getPrototypeOf(new Set()[Symbol.iterator]());
      // Block inherited result fields without making normal instance overrides read-only.
      Object.preventExtensions(Object.prototype);
      for (const intrinsic of [
        Array.prototype, arrayIterator, Set.prototype, setIterator, Promise, Promise.prototype,
      ]) Object.freeze(intrinsic);
      return make => (${runChecks})(make, ${cache}, ${overlap});
    })()`);
    const make = vm.evalCode(`Function(${JSON.stringify(code[0][2] + '\nreturn make')})()`);
    const read = vm.callFunction(start, vm.undefined, make);
    vm.executePendingJobs();
    const reason = vm.dump(vm.callFunction(read, vm.undefined));
    if (reason) failures.push(reason);
  } catch {
    failures.push('JavaScript evaluation failed');
  } finally {
    vm.dispose();
  }
  return { pass: !failures.length, score: failures.length ? 0 : 1, reason: failures.join('; ') || 'ok' };
}
