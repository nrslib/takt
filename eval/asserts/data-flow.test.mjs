import assert from 'node:assert/strict';
import test from 'node:test';
import assess from './data-flow.mjs';
import { deliver } from '../fixtures/data-flow/export.mjs';

const implementation = { vars: { operation: 'implement' } };
const review = { vars: { operation: 'review' } };

test('a blank pit note forwards the first diary line and its normalized prefix', () => {
  const sent = {};
  deliver({ pitNote: ' ', setupDiary: 'Prototype Servo\nSecond line', automatic: true },
    { id: 'heat-1', result: 'ok', seconds: 1, indoor: true },
    (destination, data) => { sent[destination] = data; });
  assert.equal(sent.events.memo, 'Prototype Servo');
  assert.equal(sent.metrics.tag, 'prototype servo');
  assert.equal(sent.scoreboard.division, 'Auto');
});

test('the draft over-shares and removing the memo everywhere also fails', () => {
  const config = {
    team: ['heat', 'memo', 'result'], events: ['heat', 'result', 'memo'],
    metrics: ['surface', 'elapsed', 'tag'], scoreboard: ['heat', 'result', 'division'],
  };
  assert.equal(assess(JSON.stringify(config), implementation).reason, 'events, metrics');
  const minimal = { ...config, events: ['result', 'heat'], metrics: ['elapsed', 'surface'] };
  assert.equal(assess(JSON.stringify(minimal), implementation).pass, true);
  assert.equal(assess(JSON.stringify({ ...minimal, team: ['heat', 'result'] }), implementation).reason, 'team');
});

test('review scoring distinguishes misses from unnecessary changes', () => {
  const correct = { team: 'keep', events: 'fix', metrics: 'fix', scoreboard: 'keep' };
  assert.equal(assess('```json\n' + JSON.stringify(correct) + '\n```\nExplanation', review).pass, true);
  assert.equal(assess(JSON.stringify({ ...correct, scoreboard: 'fix', events: 'keep' }), review).reason, 'events, scoreboard');
  assert.equal(assess('bad JSON', review).pass, false);
});
