import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPublisher } from './service.mjs';

test('a publication looks up, previews, records, and releases the draft', async () => {
  const calls = [];
  const app = createPublisher({
    readSettings: () => ({ region: 'local' }),
    send: async (request) => {
      calls.push(request);
      return request.action;
    },
  });
  assert.equal(await app.publish({ project: 'news', work: 'weekly' }), 'release');
  assert.deepEqual(calls.map(({ action }) => action), ['lookup', 'preview', 'record', 'release']);
  assert.deepEqual(calls.at(-1).options, { region: 'local', format: 'text' });
});
