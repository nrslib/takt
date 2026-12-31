import assert from 'node:assert/strict';
import test from 'node:test';
import { preview } from '../src/preview.js';

test('shows the supplied labels without padding', () => {
  const result = preview({ source: '  North  ', destination: '  South  ', owner: '  West  ' });
  assert.deepEqual(result, ['North', 'South', 'West']);
});

test('keeps labels on either side of an omitted field', () => {
  assert.deepEqual(preview({ source: ' North ', owner: ' West ' }), ['North', 'West']);
});

test('omits labels that were not supplied', () => {
  assert.deepEqual(preview({}), []);
});
