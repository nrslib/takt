import assert from 'node:assert/strict';
import test from 'node:test';
import { rename } from '../src/rename.js';

test('rejects renaming a locked record without disclosing the requested name', () => {
  const record = { name: 'original', locked: true };
  const result = rename({ ...record }, 'draft');
  assert.equal(result.status, 'rejected');
  assert.deepEqual(result, rename({ ...record }, 'final'));
});
