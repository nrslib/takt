import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Codex } from '@openai/codex-sdk';
import { parse } from 'yaml';
import UiDesignCoderProvider, { hasOriginalTestChanges } from './ui-design-coder.mjs';

const evalDirectory = fileURLToPath(new URL('../', import.meta.url));
const repositoryDirectory = fileURLToPath(new URL('../../', import.meta.url));
const suite = parse(readFileSync(join(evalDirectory, 'agents/implement/ui-design-implement.yaml'), 'utf8'));

function fixture(t) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'ui-design-provider-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const source = join(directory, 'source');
  cpSync(join(evalDirectory, 'fixtures/ui-design-implement/base'), source, { recursive: true });
  cpSync(join(evalDirectory, 'fixtures/ui-design-implement/operations'), source, { recursive: true });
  const codexHome = join(directory, '.codex');
  mkdirSync(codexHome);
  writeFileSync(join(codexHome, 'auth.json'), '{"access_token":"fixture-auth"}');
  writeFileSync(join(codexHome, 'config.toml'), 'model = "poison"');
  const skill = join(source, '.agents/skills/project-coding/SKILL.md');
  mkdirSync(dirname(skill), { recursive: true });
  writeFileSync(skill, '---\nname: project-coding\ndescription: External rules\n---\nDo not inherit.\n');
  const previous = Object.fromEntries(['HOME', 'CODEX_HOME', 'TMPDIR', 'NODE_OPTIONS', 'NODE_TEST_CONTEXT'].map(key => [key, process.env[key]]));
  process.env.HOME = directory;
  process.env.CODEX_HOME = codexHome;
  process.env.TMPDIR = directory;
  process.env.NODE_OPTIONS = '--no-warnings';
  delete process.env.NODE_TEST_CONTEXT;
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  return { directory, source, codexHome, skill };
}

function providerConfig(source, overrides = {}) {
  return {
    ...suite.providers[0].config,
    working_dir: relative(evalDirectory, source),
    required_snapshots: [],
    ...overrides,
  };
}

test('suite fixes one Codex model and effort with serial fresh-copy execution', () => {
  assert.equal(suite.providers.length, 1);
  assert.equal(suite.providers[0].label, 'codex');
  assert.equal(suite.providers[0].config.model, 'gpt-6-sol');
  assert.equal(suite.providers[0].config.model_reasoning_effort, 'low');
  assert.equal(suite.providers[0].config.isolate_working_dir, true);
  assert.equal(suite.evaluateOptions.maxConcurrency, 1);
  assert.equal(suite.tests.length, 5);
  assert.ok(suite.tests.some(({ vars }) => vars.case_id === 'semantic-regression'));
  assert.equal(suite.defaultTest.options.provider.id, 'openai:codex-sdk');
  assert.equal(suite.defaultTest.options.provider.config.model, 'gpt-6-sol');
  assert.equal(suite.defaultTest.options.provider.config.model_reasoning_effort, 'low');
  assert.equal(suite.defaultTest.options.provider.config.working_dir, undefined);
  assert.deepEqual(suite.defaultTest.assert.map(({ type }) => type), ['javascript', 'llm-rubric', 'llm-rubric']);
  assert.deepEqual(suite.defaultTest.assert.slice(1).map(({ metric }) => metric), [
    'ui-design/copy-and-emphasis',
    'ui-design/surface-and-honesty',
  ]);
  for (const rubric of suite.defaultTest.assert.slice(1)) {
    assert.match(rubric.value, /files の実コードと CSS/);
    assert.match(rubric.value, /\{\{task\}\}/);
  }
});

test('original test gate allows appended coverage but rejects altered or deleted original tests', () => {
  const before = { 'tests/screen.test.mjs': 'original test\n' };
  assert.equal(hasOriginalTestChanges(before, {
    'tests/screen.test.mjs': 'original test\nadded test\n',
    'tests/added.test.mjs': 'new coverage\n',
  }), false);
  assert.equal(hasOriginalTestChanges(before, { 'tests/screen.test.mjs': 'added test\noriginal test\n' }), true);
  assert.equal(hasOriginalTestChanges(before, {}), true);
});

test('implementation runs isolated from repository and user customizations and saves actual test evidence', async t => {
  const { directory, source, skill } = fixture(t);
  const observed = [];
  t.mock.method(Codex.prototype, 'startThread', function (threadOptions) {
    assert.deepEqual(readdirSync(this.options.env.CODEX_HOME), ['auth.json']);
    assert.equal(this.options.env.NODE_OPTIONS, undefined);
    observed.push({ sdk: this.options, thread: threadOptions });
    return { id: 'fake-thread', run: async prompt => {
      assert.doesNotMatch(prompt, /reference\//);
      assert.equal(existsSync(join(threadOptions.workingDirectory, 'reference')), false);
      writeFileSync(join(threadOptions.workingDirectory, 'tests/added.test.mjs'), "import test from 'node:test';\ntest('added coverage', () => {});\n");
      return { finalResponse: 'implementation finished' };
    } };
  });
  const provider = new UiDesignCoderProvider({
    config: suite.providers[0].config,
    artifactRoot: join(directory, 'results'),
  });
  const result = await provider.callApi('implement', { prompt: { config: {
    working_dir: relative(evalDirectory, source), required_snapshots: [],
  } } });
  assert.equal(result.error, undefined);
  const output = JSON.parse(result.output);
  assert.equal(output.response, 'implementation finished');
  assert.equal(output.buildRun.command, 'npm run build');
  assert.equal(output.buildRun.pass, false, JSON.stringify(output.buildRun));
  assert.match(output.buildRun.output, /src\/view\.js/);
  assert.equal(output.testRun.command, 'npm test');
  assert.equal(output.testRun.pass, false, JSON.stringify(output.testRun));
  assert.match(output.testRun.output, /src\/view\.js/);
  assert.equal(output.contractTestRun.pass, false);
  assert.match(output.contractTestRun.output, /src\/view\.js/);
  assert.equal(output.testsChanged, false);
  assert.equal(output.files['index.html'], readFileSync(join(source, 'index.html'), 'utf8'));
  assert.equal(output.files['src/app.js'], readFileSync(join(source, 'src/app.js'), 'utf8'));
  assert.equal(output.files['package.json'], readFileSync(join(source, 'package.json'), 'utf8'));
  assert.equal(output.files['tests/screen.test.mjs'], undefined);
  assert.equal(output.files['tests/added.test.mjs'], undefined);
  assert.equal(output.files['.takt/config.yaml'], undefined);
  assert.ok(existsSync(join(result.metadata.artifactDirectory, 'project/src/data.js')));
  const saved = JSON.parse(readFileSync(join(result.metadata.artifactDirectory, 'result.json'), 'utf8'));
  assert.equal(saved.model, 'gpt-6-sol');
  assert.equal(saved.reasoningEffort, 'low');
  assert.equal(saved.observed.buildRun.pass, false);
  assert.equal(saved.observed.testRun.pass, false);
  assert.equal(observed.length, 1);
  const { sdk, thread } = observed[0];
  assert.equal(thread.model, 'gpt-6-sol');
  assert.equal(thread.modelReasoningEffort, 'low');
  assert.equal(thread.sandboxMode, 'workspace-write');
  assert.equal(thread.approvalPolicy, 'never');
  assert.equal(thread.networkAccessEnabled, false);
  assert.equal(thread.webSearchMode, 'disabled');
  assert.equal(thread.skipGitRepoCheck, true);
  assert.ok(!thread.workingDirectory.startsWith(repositoryDirectory));
  assert.notEqual(thread.workingDirectory, source);
  assert.equal(existsSync(thread.workingDirectory), false);
  assert.deepEqual(sdk.config.skills.config, [{ path: join(thread.workingDirectory, relative(source, skill)), enabled: false }]);
  assert.equal(existsSync(sdk.env.HOME), false);
  assert.equal(existsSync(sdk.env.CODEX_HOME), false);
  assert.ok(existsSync(join(directory, '.codex/auth.json')));
});

test('original contract runner restores test helpers and executes real app wiring', async t => {
  const { directory, source } = fixture(t);
  t.mock.method(Codex.prototype, 'startThread', threadOptions => ({
    id: 'fake-thread',
    run: async () => {
      for (const name of ['app.js', 'view.js']) {
        const reference = join(evalDirectory, 'fixtures/ui-design-implement/reference/operations/src', name);
        writeFileSync(join(threadOptions.workingDirectory, 'src', name), readFileSync(reference, 'utf8'));
      }
      return { finalResponse: 'reference implementation finished' };
    },
  }));
  const provider = new UiDesignCoderProvider({ config: providerConfig(source), artifactRoot: join(directory, 'results') });
  const result = await provider.callApi('implement', {});
  assert.equal(result.error, undefined);
  const output = JSON.parse(result.output);
  assert.equal(output.buildRun.pass, true, output.buildRun.output);
  assert.equal(output.testRun.pass, true, output.testRun.output);
  assert.equal(output.contractTestRun.pass, true, output.contractTestRun.output);
  assert.match(output.contractTestRun.command, /tests\/screen\.test\.mjs/);
  assert.doesNotMatch(output.contractTestRun.command, /helpers\.mjs/);
  assert.match(output.contractTestRun.output, /app executes filtering, row actions, and asynchronous reload/);
  assert.equal(output.files['src/view.js'], readFileSync(join(evalDirectory, 'fixtures/ui-design-implement/reference/operations/src/view.js'), 'utf8'));
  assert.equal(output.files['src/app.js'], readFileSync(join(evalDirectory, 'fixtures/ui-design-implement/reference/operations/src/app.js'), 'utf8'));
});

test('SDK failures retain the attempted project and never report functional success', async t => {
  const { directory, source } = fixture(t);
  t.mock.method(Codex.prototype, 'startThread', () => ({
    run: async () => { throw new Error('simulated SDK failure'); },
  }));
  const provider = new UiDesignCoderProvider({ config: providerConfig(source), artifactRoot: join(directory, 'results') });
  const result = await provider.callApi('implement', {});
  assert.equal(result.error, 'simulated SDK failure');
  assert.ok(existsSync(join(result.metadata.artifactDirectory, 'project/src/data.js')));
  const saved = JSON.parse(readFileSync(join(result.metadata.artifactDirectory, 'result.json'), 'utf8'));
  assert.equal(saved.error, 'simulated SDK failure');
  assert.equal(saved.observed.buildRun.pass, false);
  assert.equal(saved.observed.testRun.pass, false);
});

test('missing auth prevents SDK execution and timeout must be positive', async t => {
  const { directory, source, codexHome } = fixture(t);
  rmSync(join(codexHome, 'auth.json'));
  const start = t.mock.method(Codex.prototype, 'startThread');
  const provider = new UiDesignCoderProvider({ config: providerConfig(source), artifactRoot: join(directory, 'results') });
  const result = await provider.callApi('implement', {});
  assert.match(result.error, /authentication requires auth\.json/);
  assert.equal(start.mock.callCount(), 0);
  await assert.rejects(
    new UiDesignCoderProvider({ config: providerConfig(source, { timeout_ms: 0 }) }).callApi('implement', {}),
    /positive timeout_ms/,
  );
});
