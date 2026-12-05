import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPackingQueue } from './queue.mjs';

test('shipping seals packed parcels and updates inventory', async () => {
  const calls = [];
  const queue = createPackingQueue({
    getSettings: () => ({}),
    dispatch: async (request) => {
      calls.push(request);
      return request.payload.item;
    },
  });
  await queue.ship({ warehouse: 'north', items: ['mug', 'plate'] });
  assert.deepEqual(calls.map(({ kind }) => kind), ['pack', 'inventory', 'pack', 'inventory', 'seal']);
  assert.deepEqual(calls.at(-1).payload.parcels, ['mug', 'plate']);
  assert.equal(calls[0].box, 'standard');
});
