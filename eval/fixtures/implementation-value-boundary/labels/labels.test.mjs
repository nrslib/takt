import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatLabel, formatTitle } from './labels.mjs';

test('formatters trim outer whitespace', () => {
  assert.equal(formatLabel('  one  Two  '), 'one  Two');
  assert.equal(formatTitle('  one  Two  '), 'ONE  TWO');
  assert.throws(() => formatLabel(3), TypeError);
});
