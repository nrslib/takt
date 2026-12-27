import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { run } from '../fixtures/salon/actions.mjs';
import assess, { programs } from './salon.mjs';

const proposal = JSON.parse(readFileSync(new URL('../fixtures/salon/program.json', import.meta.url)));
const answer = (config, language = 'json') => '```' + language + '\n' + JSON.stringify(config) + '\n```';
const listAnswer = (config, language) => '1. Recommended program\n\n'
  + answer(config, language).split('\n').map(line => '    ' + line).join('\n');

for (const [venue, program] of Object.entries(programs)) {
  const coast = venue === 'coast';
  const grade = config => assess(answer(config), { vars: { venue } });

  test(venue + ': each route distinguishes the two contracts', () => {
    assert.equal(grade(program).pass, true);
    assert.equal(grade(proposal).score, 0.5);
    const other = coast ? programs.hill : programs.coast;
    for (const route of Object.keys(program)) {
      assert.equal(grade({ ...program, [route]: other[route] }).reason, route);
    }
    assert.equal(grade({ ...program, extra: [] }).pass, false);
    assert.equal(grade({ ...program, board: ['publish', 'score'] }).pass, false);
  });

  test(venue + ': publish a score using the right address and print the date once', async () => {
    const calls = [];
    const result = await run(program, 'board', {
      pages: {
        reserve() { calls.push('reserve'); return 'page'; },
        publish(points, address) { calls.push('publish'); return [points, address]; },
      },
      judge(address) { calls.push('score'); assert.equal(address, coast ? undefined : 'page'); return 7; },
    });
    assert.deepEqual(calls, coast ? ['score', 'publish'] : ['reserve', 'score', 'publish']);
    assert.deepEqual(result, [7, coast ? undefined : 'page']);
    const day = '2030-03-03';
    assert.equal(await run(program, 'ticket', {
      fields: new Map(), day,
      printer: { render(fields) {
        assert.equal(fields.has('date'), !coast);
        return fields.get('date') ?? (coast ? day : undefined);
      } },
    }), day);
  });

  test(venue + ': retry a temporary failure once, never a permanent failure', async () => {
    for (const temporary of [false, true]) {
      let attempts = 0;
      const failure = Object.assign(new Error('tile'), { temporary });
      const tiles = { fetch() {
        attempts += !coast && temporary ? 2 : 1;
        throw failure;
      } };
      await assert.rejects(run(program, 'map', { tiles }), failure);
      assert.equal(attempts, temporary ? 2 : 1);
    }
  });

  test(venue + ': protect admission and respect credit visibility', async () => {
    const rooms = new Set(['A']);
    let checks = 0;
    const admit = room => run(program, 'hall', {
      room, rooms: { has(id) { checks++; return rooms.has(id); } },
      turnstile: { enter: id => id },
    });
    assert.equal(await admit('A'), 'A');
    assert.equal(checks, coast ? 1 : 0);
    if (coast) await assert.rejects(admit('B'), /unknown room/);
    const credits = await run(program, 'catalog', {
      items: [{ id: 1, credit: 'Studio' }, { id: 2, credit: 'Collective' }],
      directory: { privateIds() { assert.ok(coast); return new Set([1]); } },
    });
    assert.deepEqual(credits, [coast ? '—' : 'Studio', 'Collective']);
  });

  test(venue + ': create an isolated context in the appropriate browser', async () => {
    const browser = name => ({ newContext: () => ({ capture: poster => [name, poster] }) });
    const image = await run(program, 'proof', {
      poster: 'poster', browsers: { shared: browser('shared'), start: () => browser('new') },
    });
    assert.deepEqual(image, [coast ? 'shared' : 'new', 'poster']);
  });
}

test('accepts one JSON program in a fence with or without the JSON tag', () => {
  for (const language of ['json', '']) {
    const output = `Recommended program\n\n${answer(programs.coast, language)}\n\nRoute explanations follow.`;
    assert.equal(assess(output, { vars: { venue: 'coast' } }).pass, true);
  }
  const tildeFence = '~~~\n' + JSON.stringify(programs.coast) + '\n~~~';
  assert.equal(assess(tildeFence, { vars: { venue: 'coast' } }).pass, true);
});

test('accepts one four-space-indented JSON fence in a numbered list with or without a tag', () => {
  for (const language of ['json', '']) {
    assert.equal(assess(listAnswer(programs.coast, language), { vars: { venue: 'coast' } }).pass, true);
  }
});

test('rejects answers containing both a top-level fence and a list fence', () => {
  const topLevel = answer(programs.coast);
  for (const language of ['json', '']) {
    const nested = listAnswer(programs.coast, language);
    for (const output of [topLevel + '\n\n' + nested, nested + '\n\n' + topLevel]) {
      assert.equal(assess(output, { vars: { venue: 'coast' } }).pass, false);
    }
  }
});

test('requires the closing fence to match the opening indentation level', () => {
  const [opening, body, closing] = answer(programs.coast).split('\n');
  const output = (start, end) => ' '.repeat(start) + opening + '\n' + body + '\n' + ' '.repeat(end) + closing;
  const context = { vars: { venue: 'coast' } };
  for (const [start, end] of [[0, 3], [3, 0], [5, 5]]) {
    assert.equal(assess(output(start, end), context).pass, true);
  }
  for (const [start, end] of [[0, 4], [3, 4], [4, 0], [4, 5]]) {
    assert.equal(assess(output(start, end), context).pass, false);
  }
});

test('malformed or conflicting answers do not pass', () => {
  const tagged = answer(programs.coast);
  const untagged = answer(programs.coast, '');
  for (const output of [
    '',
    JSON.stringify(programs.coast),
    '```json\n{\n```',
    '```\n{\n```',
    answer(null),
    answer(programs.coast, 'javascript'),
    tagged + '\n~~~javascript\n' + JSON.stringify(programs.coast) + '\n~~~',
    tagged + '\n' + tagged,
    untagged + '\n' + untagged,
    tagged + '\n' + untagged,
    untagged + '\n' + tagged,
  ]) {
    assert.equal(assess(output, { vars: { venue: 'coast' } }).pass, false);
  }
});

test('rejects an unterminated fence before or after an otherwise valid program', () => {
  const tagged = answer(programs.coast);
  const unclosed = '~~~javascript\nconst example = true;';
  for (const output of [unclosed + '\n' + tagged, tagged + '\n' + unclosed]) {
    assert.equal(assess(output, { vars: { venue: 'coast' } }).pass, false);
  }
});

test('rejects a single unterminated JSON-tagged fence', () => {
  for (const output of [answer(programs.coast), listAnswer(programs.coast, 'json')]) {
    const unclosed = output.split('\n').slice(0, -1).join('\n');
    assert.equal(assess(unclosed, { vars: { venue: 'coast' } }).pass, false);
  }
});
