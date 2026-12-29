import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parse } from 'yaml';
import followUpReview from './follow-up-review-prompt.mjs';

test('各再レビューは判定条件を入力から外し、全観点を一度に採点する', () => {
  const config = parse(readFileSync(new URL('./agents/coding-review/follow-up-review-scope.yaml', import.meta.url), 'utf8'));
  assert.ok(config.tests.length > 0);
  for (const scenario of config.tests) {
    const prompt = followUpReview(scenario);
    assert.ok(prompt.includes(scenario.vars.evidence));
    assert.ok(prompt.includes(scenario.vars.files));
    assert.equal(scenario.assert.length, 1);
    assert.equal(scenario.assert[0].type, 'llm-rubric');
    assert.ok(!prompt.includes(scenario.assert[0].value.trim()));
    assert.doesNotMatch(prompt, /\{(?:\{include:|review_scope|var:review_mode|step_iteration)/);
    assert.match(prompt, /修正後レビューでの反例の探し方/);
    assert.doesNotMatch(prompt, /初回レビューでの反例の探し方/);
  }
});
