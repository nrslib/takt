import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openBoard } from './board.mjs';

test('the board and receipts use the common renderer', () => {
  const calls = [];
  const board = openBoard({ getSettings: () => ({}), paint: (frame) => calls.push(frame) });
  board.show('12', 'Ready');
  board.receipt('12', 'Ready');
  assert.deepEqual(calls.map(({ surface, palette }) => [surface, palette]), [
    ['board', 'neutral'],
    ['receipt', 'neutral'],
  ]);
});
