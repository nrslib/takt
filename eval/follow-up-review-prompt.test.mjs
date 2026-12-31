import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { URL } from 'node:url';
import { parse } from 'yaml';
import { invalidateGlobalConfigCache, loadGlobalConfig } from '../dist/infra/config/global/globalConfig.js';
import followUpReview from './follow-up-review-prompt.mjs';

const partial = (name) => readFileSync(new URL(`../builtins/ja/facets/partials/instructions/${name}.md`, import.meta.url), 'utf8').trim();
const repairScope = partial('repair-review-scope');
const initialScope = partial('initial-coding-review');

test('各再レビューは判定条件を入力から外し、全観点を一度に採点する', () => {
  const config = parse(readFileSync(new URL('./agents/coding-review/follow-up-review-scope.yaml', import.meta.url), 'utf8'));
  assert.ok(config.tests.length > 0);
  for (const scenario of config.tests) {
    const language = process.env.TAKT_LANGUAGE;
    const prompt = followUpReview(scenario);
    assert.equal(process.env.TAKT_LANGUAGE, language);
    assert.ok(prompt.includes(scenario.vars.evidence));
    assert.ok(prompt.includes(scenario.vars.files));
    assert.equal(scenario.assert.length, 1);
    assert.equal(scenario.assert[0].type, 'llm-rubric');
    assert.ok(!prompt.includes(scenario.assert[0].value.trim()));
    assert.doesNotMatch(prompt, /\{(?:\{include:|review_scope|var:review_mode|step_iteration)/);
    assert.ok(repairScope && prompt.includes(repairScope));
    assert.ok(!prompt.includes(initialScope));
  }
});

test('英語設定と同名の利用者ファセットがあっても組み込みの日本語指示と出力契約を使う', () => {
  const prior = process.env.TAKT_CONFIG_DIR;
  const priorLanguage = process.env.TAKT_LANGUAGE;
  const directory = mkdtempSync(join(tmpdir(), 'takt-eval-user-'));
  try {
    process.env.TAKT_CONFIG_DIR = directory;
    process.env.TAKT_LANGUAGE = 'en';
    invalidateGlobalConfigCache();
    writeFileSync(join(directory, 'config.yaml'), 'language: en\n');
    for (const name of ['instructions/simple-follow-up-coding-review', 'output-contracts/coding-review']) {
      const [kind, facet] = name.split('/');
      const folder = join(directory, 'facets', kind);
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, facet + '.md'), 'USER_OVERRIDE');
    }
    assert.equal(loadGlobalConfig().language, 'en');

    const prompt = followUpReview({ vars: { evidence: 'evidence', files: 'example.js' } });

    assert.ok(prompt.includes(repairScope));
    assert.match(prompt, /# コーディングレビュー/);
    assert.doesNotMatch(prompt, /USER_OVERRIDE/);
    assert.equal(process.env.TAKT_CONFIG_DIR, directory);
    assert.equal(process.env.TAKT_LANGUAGE, 'en');
    assert.equal(loadGlobalConfig().language, 'en');
  } finally {
    if (prior === undefined) delete process.env.TAKT_CONFIG_DIR;
    else process.env.TAKT_CONFIG_DIR = prior;
    if (priorLanguage === undefined) delete process.env.TAKT_LANGUAGE;
    else process.env.TAKT_LANGUAGE = priorLanguage;
    invalidateGlobalConfigCache();
    rmSync(directory, { recursive: true, force: true });
  }
});
