import assert from 'node:assert/strict';
import test from 'node:test';
import { report } from '../src/report.js';

test('returns the record count without private notes', () => {
  const result = report([{ note: 'PRIVATE-A' }, { note: 'PRIVATE-B' }]);
  assert.equal(result.count, 2);
  assert.deepEqual(result, report([{ note: '' }, { note: '' }]));
});

test('reports zero records for an empty input', () => {
  assert.equal(report([]).count, 0);
});

test('counts records', () => {
  assert.equal(report([{ note: 'PRIVATE-A' }, { note: 'PRIVATE-B' }]).count, 2);
});

test('uses appropriate copy', () => {
  assert.match(report([]).caption, /ready|complete|finished/i);
});
