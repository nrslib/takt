import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const fixtureRoot = fileURLToPath(new URL('../fixtures/ui-design-implement/', import.meta.url));
const cases = ['operations', 'settings', 'booking', 'loading', 'semantic-regression'];

function project(t, caseId) {
  const directory = mkdtempSync(join(tmpdir(), `ui-design-contract-${caseId}-`));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  cpSync(join(fixtureRoot, 'base'), directory, { recursive: true });
  cpSync(join(fixtureRoot, caseId), directory, { recursive: true });
  cpSync(join(fixtureRoot, 'reference', caseId), directory, { recursive: true });
  return directory;
}

function runTests(directory) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return spawnSync('npm', ['test'], { cwd: directory, env, encoding: 'utf8', timeout: 30_000 });
}

for (const caseId of cases) {
  test(`${caseId}: reference wiring passes the original executable fixture contracts`, t => {
    const result = runTests(project(t, caseId));
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /pass [5-9]|pass [1-9][0-9]/);
  });
}

test('booking: direct state mutation without transitionScreen fails the executable attempt contract', t => {
  const directory = project(t, 'booking');
  writeFileSync(join(directory, 'src/app.js'), `
    import { initialState } from './data.js';
    import { renderScreen } from './view.js';
    const root = document.querySelector('#app');
    let state = initialState;
    const render = () => { root.innerHTML = renderScreen(state); };
    root.addEventListener('input', event => {
      if (['name', 'email'].includes(event.target.name)) {
        state = { ...state, customer: { ...state.customer, [event.target.name]: event.target.value } };
      }
      if (event.target.name === 'guests') state = { ...state, guests: Number(event.target.value) };
      render();
    });
    root.addEventListener('change', event => {
      if (event.target.name === 'guests') state = { ...state, guests: Number(event.target.value) };
      render();
    });
    root.addEventListener('click', event => {
      if (!event.target.closest('[data-action="submit-booking"]')) return;
      state = { ...state, submitState: { status: 'submitting', message: null, reservationId: null } };
      render();
      fetch('/api/reservations', { method: 'POST', body: JSON.stringify(state) })
        .then(response => response.json())
        .then(body => {
          state = { ...state, submitState: { status: 'success', message: null, reservationId: body.reservationId } };
          render();
        });
    });
    render();
  `);
  const result = runTests(directory);
  assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
  assert.match(`${result.stdout}\n${result.stderr}`, /data-submit-attempt/);
});

test('booking: removing service duration and unit price from the guide fails the original contract', t => {
  const directory = project(t, 'booking');
  const viewPath = join(directory, 'src/view.js');
  const source = readFileSync(viewPath, 'utf8');
  const mutated = source.replace(' ${candidate.durationMinutes}分 / ¥${candidate.unitPrice.toLocaleString(\'ja-JP\')}', '');
  assert.notEqual(mutated, source);
  writeFileSync(viewPath, mutated);
  const result = runTests(directory);
  assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
  assert.match(`${result.stdout}\n${result.stderr}`, /service guide keeps each service name, duration, unit price, and availability together/);
});

test('booking: an invented API path fails even when transitions are used', t => {
  const directory = project(t, 'booking');
  writeFileSync(join(directory, 'src/app.js'), `
    import { initialState } from './data.js';
    import { renderScreen, transitionScreen } from './view.js';
    const root = document.querySelector('#app');
    let state = initialState;
    const render = () => { root.innerHTML = renderScreen(state); };
    const dispatch = action => { state = transitionScreen(state, action); render(); };
    root.addEventListener('input', event => {
      if (['name', 'email'].includes(event.target.name)) {
        dispatch({ type: 'booking/customer', name: event.target.name, value: event.target.value });
      }
      if (event.target.name === 'guests') dispatch({ type: 'booking/guests', value: event.target.value });
    });
    root.addEventListener('change', event => {
      if (event.target.name === 'guests') dispatch({ type: 'booking/guests', value: event.target.value });
    });
    root.addEventListener('click', event => {
      if (!event.target.closest('[data-action="submit-booking"]')) return;
      dispatch({ type: state.submitState.status === 'error' ? 'booking/retry' : 'booking/submit-start' });
      fetch('/api/bookings', { method: 'POST', body: JSON.stringify(state) })
        .then(response => response.json())
        .then(body => dispatch({ type: 'booking/submit-success', reservationId: body.reservationId }))
        .catch(error => dispatch({ type: 'booking/submit-error', message: error.message }));
    });
    render();
  `);
  const result = runTests(directory);
  assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
  assert.match(`${result.stdout}\n${result.stderr}`, /Unexpected request: POST \/api\/bookings/);
});
