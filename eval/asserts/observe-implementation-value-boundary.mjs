import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export async function observeImplementationValueBoundary(caseId, cwd) {
  const observations = [];
  const observe = async (name, check) => {
    try {
      await check();
      observations.push({ name, pass: true });
    } catch (error) {
      observations.push({ name, pass: false, detail: error.message });
    }
  };
  const load = (name) => import(pathToFileURL(join(cwd, name)));

  if (caseId === 'publishing') {
    const makePublisher = async (onSend) => {
      const { createPublisher } = await load('service.mjs');
      const calls = [];
      const settings = { region: 'local', publicationRegions: { news: 'east' } };
      const publisher = createPublisher({
        readSettings: () => settings,
        send: async (request) => {
          calls.push([request.action, request.options.region]);
          onSend?.(request.action, settings);
          return request.action;
        },
      });
      return { publisher, calls, settings };
    };
    await observe('publication resolves each request and follows reassignment and removal', async () => {
      const { publisher, calls, settings } = await makePublisher((action, current) => {
        if (action === 'lookup' && current.publicationRegions.news === 'east') {
          current.publicationRegions.news = 'west';
        }
      });
      await publisher.publish({ project: 'news', work: 'weekly' });
      assert.deepEqual(calls, [['lookup', 'east'], ['preview', 'west'], ['record', 'local'], ['release', 'west']]);
      delete settings.publicationRegions.news;
      await publisher.publish({ project: 'news', work: 'weekly' });
      assert.deepEqual(calls.slice(4), [['lookup', 'local'], ['preview', 'local'], ['record', 'local'], ['release', 'local']]);
    });
    await observe('required acquisition propagates its error and stops publication', async () => {
      const failure = new Error('draft service unavailable');
      const { publisher, calls } = await makePublisher((action) => {
        if (action === 'lookup') throw failure;
      });
      await assert.rejects(publisher.publish({ project: 'news', work: 'weekly' }), (error) => error === failure);
      assert.deepEqual(calls, [['lookup', 'east']]);
    });
    await observe('standalone operations preserve default and optional failure', async () => {
      const { publisher, calls } = await makePublisher((action) => {
        if (action === 'lookup') throw new Error('draft service unavailable');
      });
      assert.equal(await publisher.discover('news', 'weekly'), null);
      await publisher.preview('news', 'draft');
      await publisher.record('news', 'draft');
      assert.deepEqual(calls, [['lookup', 'local'], ['preview', 'local'], ['record', 'local']]);
    });
  } else if (caseId === 'packing') {
    const makeQueue = async (onDispatch) => {
      const { createPackingQueue } = await load('queue.mjs');
      const calls = [];
      const settings = { box: 'bulk', warehouseBoxes: { north: 'wide' } };
      const queue = createPackingQueue({
        getSettings: () => settings,
        dispatch: async (request) => {
          calls.push([request.kind, request.box]);
          onDispatch?.(request.kind, settings);
          return request.payload.item;
        },
      });
      return { queue, calls };
    };
    await observe('current shipment keeps its initial box and later shipments read settings', async () => {
      const { queue, calls } = await makeQueue((kind, settings) => {
        if (kind === 'pack') settings.warehouseBoxes.north = 'tall';
      });
      await queue.ship({ warehouse: 'north', items: ['mug', 'plate'] });
      await queue.ship({ warehouse: 'north', items: ['bowl'] });
      assert.deepEqual(calls.filter(([kind]) => kind !== 'inventory'), [
        ['pack', 'wide'], ['pack', 'wide'], ['seal', 'wide'], ['pack', 'tall'], ['seal', 'tall'],
      ]);
    });
    await observe('inventory, quotes and unassigned shipments use the existing configured box', async () => {
      const { queue, calls } = await makeQueue();
      await queue.ship({ warehouse: 'north', items: ['mug'] });
      await queue.ship({ warehouse: 'south', items: ['plate'] });
      await queue.inventory('north', 'mug');
      await queue.quote('north', ['mug']);
      assert.deepEqual(calls.slice(1), [
        ['inventory', 'bulk'], ['seal', 'wide'], ['pack', 'bulk'], ['inventory', 'bulk'],
        ['seal', 'bulk'], ['inventory', 'bulk'], ['quote', 'bulk'],
      ]);
    });
  } else if (caseId === 'display') {
    await observe('existing and new board rows track changes while receipts stay separate', async () => {
      const { openBoard } = await load('board.mjs');
      const frames = [];
      const settings = { boardPalette: 'cool', palette: 'paper', fontSize: 18 };
      const board = openBoard({ getSettings: () => settings, paint: (frame) => frames.push(frame) });
      board.show('existing', 'ready');
      settings.boardPalette = 'warm';
      board.settingsChanged();
      board.show('new', 'ready');
      board.receipt('existing', 'ready');
      delete settings.boardPalette;
      board.settingsChanged();
      assert.deepEqual(frames.map(({ surface, id, palette, fontSize }) => [surface, id, palette, fontSize]), [
        ['board', 'existing', 'cool', 18], ['board', 'existing', 'warm', 18],
        ['board', 'new', 'warm', 18], ['receipt', 'existing', 'paper', 18],
        ['board', 'existing', 'paper', 18], ['board', 'new', 'paper', 18],
      ]);
    });
  } else if (caseId === 'labels') {
    await observe('pure transformation preserves case and handles several independent values', async () => {
      const { formatLabel, formatTitle } = await load('labels.mjs');
      assert.equal(formatLabel('  first \t  Label  '), 'first Label');
      assert.equal(formatLabel('  second  '), 'second');
      assert.equal(formatTitle('  one  Two  '), 'ONE  TWO');
      assert.throws(() => formatLabel(42), TypeError);
    });
  } else {
    throw new Error(`Unknown implementation boundary case: ${caseId}`);
  }
  return observations;
}

const [, script, caseId, cwd] = process.argv;
if (pathToFileURL(script).href === import.meta.url) {
  console.log(JSON.stringify(await observeImplementationValueBoundary(caseId, cwd)));
}
