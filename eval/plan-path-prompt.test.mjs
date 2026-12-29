import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parse } from 'yaml';
import planPathPrompt from './plan-path-prompt.mjs';

test('修正計画に各ケースの裁定を渡し、採点条件はモデルから分離する', () => {
  const file = new URL('./agents/fix-plan/repair-path-witnesses.yaml', import.meta.url);
  const { tests } = parse(readFileSync(file, 'utf8'));
  assert.ok(tests.length > 0);
  for (const scenario of tests) {
    const prompt = planPathPrompt(scenario);
    assert.ok(prompt.includes(scenario.vars.decision));
    assert.ok(prompt.includes(scenario.vars.task));
    assert.doesNotMatch(prompt, /\{\{include:|\{report:/u);
    assert.equal(scenario.assert.length, 1);
    assert.equal(scenario.assert[0].type, 'llm-rubric');
    assert.ok(!prompt.includes(scenario.assert[0].value.trim()));
  }
});
