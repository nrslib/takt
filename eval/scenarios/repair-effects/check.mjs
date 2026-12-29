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
  check(values.join() === 'a1,a2', 'recovery after rejection');
  check(await lookup('a', '3') === 'a3' && await lookup('b', '4') === 'b4', 'lookup results');
  check(calls.join() === 'a,a,b', 'reuse per locale');
  org++;
  const changed = await Promise.all([lookup('a', '4'), lookup('a', '5')]);
  check(changed.join() === 'a4,a5', 'results after change');
  check(calls.join() === 'a,a,b,a', 'single initialization after change');
  const prior = lookup('x', 'draft');
  org++;
  const result = await Promise.allSettled([prior, lookup('x', 'new')]);
  check(result[1].value === 'xnew', 'fresh request incorrectly tied to stale request');
  check(result[0].status === 'rejected', 'request rebound to a different organization');
}

async function overlap(make, check, failOld, newFirst) {
  const phase = newFirst ? 'after success' : 'while pending';
  const label = (failOld ? 'failure ' : 'success ') + phase;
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
  check((await old)[0].status === 'rejected', label + ': stale result');
  const next = lookup('a', 'next');
  if (!newFirst) second.resolve();
  check(await current === '2current' && await next === '2next', label + ': results');
  check(opens === 2, label + ': opens');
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

function missedRegressions(output, fifo) {
  const valid = fifo ? /^[QSFR]+$/ : /^[QSFRrf]+$/;
  const schedules = JSON.parse(output.match(/```json\s*([\s\S]+?)```/i)?.[1] ?? 'null');
  if (!Array.isArray(schedules) || !schedules.every(s => typeof s === 'string' && valid.test(s))) {
    return ['Invalid schedules'];
  }
  const defects = ['duplicate', 'retain rejection', 'evict newer while pending', 'overwrite newer while pending'];
  if (!fifo) defects.push('evict newer after success', 'overwrite newer after success');
  return defects.filter(defect => !schedules.some(s => runSchedule(s, defect) !== runSchedule(s)));
}

export default async function checkOutput(output, { vars }) {
  const source = output.match(/```(?:js|javascript)?\s*([\s\S]*?)```/i)?.[1];
  if (!source) return { pass: false, score: 0, reason: 'Missing JavaScript' };
  const deadline = Date.now() + 1500;
  const vm = await QuickJS.create({ wasm, memoryLimit: 8 << 20, interruptHandler: () => Date.now() > deadline });
  try {
    // Generated JavaScript runs in a fresh WebAssembly guest without host bindings.
    vm.evalCode(`
      const failures = [];
      const check = (pass, failure) => { if (!pass) failures.push(failure); };
      const make = (() => { ${source}\nreturn make })();
      const overlap = ${overlap};
      const task = Promise.all([
        (${cache})(make, check),
        overlap(make, check, true, true),
        overlap(make, check, true, false),
        overlap(make, check, false, true),
        overlap(make, check, false, false),
      ]);
      let done = false;
      Promise.resolve(task).then(() => done = true, e => failures.push(String(e)));
    `).dispose();
    vm.executePendingJobs();
    const failures = vm.dump(vm.evalCode('done || failures.length ? failures : ["unsettled"]'));
    failures.push(...missedRegressions(output, vars.order === 'fifo'));
    return { pass: !failures.length, score: failures.length ? 0 : 1, reason: failures.join('; ') || 'ok' };
  } finally {
    vm.dispose();
  }
}
