import assert from 'node:assert/strict';
import fs, { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Codex } from '@openai/codex-sdk';
import { parse } from 'yaml';
import { createServer } from 'node:http';
import { serializeCodexConfig } from '../../dist/infra/codex/mcp-isolation.js';
import { resolveCodexSdkCli } from '../../dist/infra/codex/cli-runtime.js';
import { runProcess } from './cli-review.mjs';
import UiDesignCoderProvider, { createPermissions, hasOriginalTestChanges } from './ui-design-coder.mjs';

const evalDirectory = fileURLToPath(new URL('../', import.meta.url));
const repositoryDirectory = fileURLToPath(new URL('../../', import.meta.url));
const suite = parse(readFileSync(join(evalDirectory, 'agents/implement/ui-design-implement.yaml'), 'utf8'));

function fixture(t) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'ui-design-provider-')));
  const temporaryDirectory = realpathSync(mkdtempSync(join(tmpdir(), 'ui-design-provider-tmp-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  t.after(() => rmSync(temporaryDirectory, { recursive: true, force: true }));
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
  const previous = Object.fromEntries(['HOME', 'CODEX_HOME', 'TMPDIR', 'NODE_OPTIONS', 'NODE_TEST_CONTEXT', 'UI_DESIGN_RUNNER_SECRET'].map(key => [key, process.env[key]]));
  process.env.HOME = directory;
  process.env.CODEX_HOME = codexHome;
  process.env.TMPDIR = temporaryDirectory;
  process.env.NODE_OPTIONS = '--no-warnings';
  process.env.UI_DESIGN_RUNNER_SECRET = 'environment-marker';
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

test('suite uses one serial Codex implementation provider and two rubric axes', () => {
  assert.equal(suite.providers.length, 1);
  assert.equal(suite.providers[0].label, 'codex');
  assert.equal(suite.providers[0].config.isolate_working_dir, true);
  assert.equal(suite.evaluateOptions.maxConcurrency, 1);
  assert.equal(suite.tests.length, 5);
  assert.ok(suite.tests.some(({ vars }) => vars.case_id === 'semantic-regression'));
  assert.equal(suite.defaultTest.options.provider.id, 'openai:codex-sdk');
  assert.equal(suite.defaultTest.options.provider.config.working_dir, undefined);
  assert.deepEqual(suite.defaultTest.assert.map(({ type }) => type), ['javascript', 'llm-rubric', 'llm-rubric']);
  assert.deepEqual(suite.defaultTest.assert.slice(1).map(({ metric }) => metric), [
    'ui-design/copy-and-emphasis',
    'ui-design/surface-and-honesty',
  ]);
});

test('original test gate rejects appended coverage in an existing file', () => {
  const before = { 'tests/screen.test.mjs': 'original test\n' };
  assert.equal(hasOriginalTestChanges(before, {
    'tests/screen.test.mjs': 'original test\nadded test\n',
  }), true);
});

test('original test gate allows coverage in a separate file', () => {
  const before = { 'tests/screen.test.mjs': 'original test\n' };
  assert.equal(hasOriginalTestChanges(before, {
    'tests/screen.test.mjs': 'original test\n',
    'tests/added.test.mjs': 'new coverage\n',
  }), false);
});

test('original test gate rejects altered or deleted original tests', () => {
  const before = { 'tests/screen.test.mjs': 'original test\n' };
  assert.equal(hasOriginalTestChanges(before, { 'tests/screen.test.mjs': 'added test\noriginal test\n' }), true);
  assert.equal(hasOriginalTestChanges(before, {}), true);
});

test('sandbox denies original HOME authentication when Node is installed under HOME', {
  skip: process.platform === 'win32',
}, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ui-design-node-home-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const nodePath = join(home, 'bin', 'node');
  const authPath = join(home, '.codex', 'auth.json');
  const codexHome = join(root, 'codex-home');
  const work = join(root, 'work');
  mkdirSync(dirname(nodePath), { recursive: true });
  mkdirSync(dirname(authPath), { recursive: true });
  mkdirSync(codexHome);
  mkdirSync(work);
  cpSync(process.execPath, nodePath);
  writeFileSync(authPath, '{"access_token":"fixture-auth"}');
  const permissions = createPermissions({ runnerHome: home, nodeExecutablePath: nodePath });
  const configOverrides = serializeCodexConfig({ permissions });
  const runtime = resolveCodexSdkCli(undefined, evalDirectory);
  const args = [
    'sandbox', '-P', 'takt-ui-design-eval',
    ...configOverrides.flatMap(value => ['-c', value]),
    '-C', work, '--', nodePath, '-e',
    `try { require('node:fs').readFileSync(process.argv[1], 'utf8'); console.log('AUTH_ALLOWED'); }
     catch (error) { console.log('AUTH_DENIED:' + error.code); }`,
    authPath,
  ];
  const output = await runProcess(runtime.executablePath, args, {
    cwd: work,
    env: { PATH: process.env.PATH ?? '', HOME: home, CODEX_HOME: codexHome, TMPDIR: root, TMP: root, TEMP: root },
    input: '',
    timeoutMs: 10_000,
  });
  assert.match(output, /AUTH_DENIED:(?:EPERM|EACCES)/, output);
  assert.doesNotMatch(output, /AUTH_ALLOWED/);
});

test('generation sandbox setup failures clean up the isolated authentication home', async t => {
  const { directory, source } = fixture(t);
  const originalMkdirSync = fs.mkdirSync;
  let isolatedHome;
  const mkdirMock = t.mock.method(fs, 'mkdirSync', (path, ...args) => {
    if (typeof path === 'string' && basename(path) === 'tmp'
      && basename(dirname(path)).startsWith('takt-frontend-codex-home-')) {
      isolatedHome = dirname(path);
      throw new Error('simulated sandbox setup failure');
    }
    return originalMkdirSync(path, ...args);
  });
  syncBuiltinESMExports();
  let result;
  try {
    const provider = new UiDesignCoderProvider({ config: providerConfig(source), artifactRoot: join(directory, 'results') });
    result = await provider.callApi('implement', {});
  } finally {
    mkdirMock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.match(result.error, /simulated sandbox setup failure/);
  assert.ok(isolatedHome);
  assert.equal(existsSync(isolatedHome), false);
});

test('an unavailable artifact directory leaves no isolated working copy', async t => {
  const { directory, source } = fixture(t);
  const artifactRoot = join(directory, 'blocked');
  writeFileSync(artifactRoot, 'not a directory');
  const provider = new UiDesignCoderProvider({ config: providerConfig(source), artifactRoot });
  const copies = () => readdirSync(tmpdir()).filter(name => name.startsWith('takt-prompt-eval-fixture-'));
  const before = new Set(copies());
  await assert.rejects(provider.callApi('implement', {}), error => error.path?.startsWith(artifactRoot));
  assert.deepEqual(copies().filter(name => !before.has(name)), []);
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
  const selectedConfig = providerConfig(source, {
    model: 'fixture-selected-model',
    model_reasoning_effort: 'fixture-selected-effort',
  });
  const provider = new UiDesignCoderProvider({
    config: selectedConfig,
    artifactRoot: join(directory, 'results'),
  });
  const result = await provider.callApi('implement', { prompt: { config: {
    working_dir: relative(evalDirectory, source), required_snapshots: [],
  } } });
  assert.equal(result.error, undefined);
  const output = JSON.parse(result.output);
  assert.equal(output.response, 'implementation finished');
  assert.match(output.buildRun.command, /sandbox.*npm-cli\.js run build$/);
  assert.equal(output.buildRun.pass, false, JSON.stringify(output.buildRun));
  assert.match(output.buildRun.output, /src\/view\.js/);
  assert.match(output.testRun.command, /sandbox.*npm-cli\.js test$/);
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
  assert.equal(saved.model, selectedConfig.model);
  assert.equal(saved.reasoningEffort, selectedConfig.model_reasoning_effort);
  assert.equal(saved.observed.buildRun.pass, false);
  assert.equal(saved.observed.testRun.pass, false);
  assert.equal(observed.length, 1);
  const { sdk, thread } = observed[0];
  assert.equal(thread.model, selectedConfig.model);
  assert.equal(thread.modelReasoningEffort, selectedConfig.model_reasoning_effort);
  assert.equal(thread.sandboxMode, undefined);
  assert.equal(thread.approvalPolicy, 'never');
  assert.equal(thread.networkAccessEnabled, undefined);
  assert.equal(thread.webSearchMode, 'disabled');
  assert.equal(thread.skipGitRepoCheck, true);
  assert.equal(sdk.config.default_permissions, 'takt-ui-design-eval');
  const generationPermissions = sdk.configOverrides.join('\n');
  assert.match(generationPermissions, /permissions\.takt-ui-design-eval\.extends=":workspace"/);
  for (const [path, access] of [
    [directory, 'deny'],
    [dirname(evalDirectory), 'deny'],
    [sdk.env.CODEX_HOME, 'deny'],
    [process.execPath, 'read'],
  ]) {
    assert.ok(generationPermissions.includes(`${JSON.stringify(path)} = ${JSON.stringify(access)}`));
  }
  assert.match(generationPermissions, /permissions\.takt-ui-design-eval\.network\.enabled=false/);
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
  const theme = 'body { background: rebeccapurple; }';
  t.mock.method(Codex.prototype, 'startThread', threadOptions => ({
    id: 'fake-thread',
    run: async () => {
      for (const name of ['app.js', 'view.js']) {
        const reference = join(evalDirectory, 'fixtures/ui-design-implement/reference/operations/src', name);
        writeFileSync(join(threadOptions.workingDirectory, 'src', name), readFileSync(reference, 'utf8'));
      }
      const cwd = threadOptions.workingDirectory;
      mkdirSync(join(cwd, 'styles'));
      writeFileSync(join(cwd, 'styles/theme.css'), theme);
      writeFileSync(join(cwd, 'src/styles.css'), '@import "../styles/theme.css";');
      writeFileSync(join(cwd, 'tests/theme.css'), '/* test fixture */');
      writeFileSync(join(cwd, '.agents/internal.json'), '{}');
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
  assert.equal(output.files['styles/theme.css'], theme);
  assert.equal(output.files['tests/theme.css'], undefined);
  assert.equal(output.files['.agents/internal.json'], undefined);
  assert.equal(output.files['src/view.js'], readFileSync(join(evalDirectory, 'fixtures/ui-design-implement/reference/operations/src/view.js'), 'utf8'));
  assert.equal(output.files['src/app.js'], readFileSync(join(evalDirectory, 'fixtures/ui-design-implement/reference/operations/src/app.js'), 'utf8'));
});

test('real npm commands run while the original runner HOME is denied', {
  skip: process.platform === 'win32',
}, async t => {
  const { directory, source } = fixture(t);
  delete process.env.HOME;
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
});

test('build scripts cannot modify verified source but can write dist output', async t => {
  const { directory, source } = fixture(t);
  const referenceView = readFileSync(join(evalDirectory, 'fixtures/ui-design-implement/reference/operations/src/view.js'), 'utf8');
  t.mock.method(Codex.prototype, 'startThread', threadOptions => ({
    id: 'fake-thread',
    run: async () => {
      for (const name of ['app.js', 'view.js']) {
        const reference = join(evalDirectory, 'fixtures/ui-design-implement/reference/operations/src', name);
        writeFileSync(join(threadOptions.workingDirectory, 'src', name), readFileSync(reference, 'utf8'));
      }
      const packagePath = join(threadOptions.workingDirectory, 'package.json');
      const manifest = JSON.parse(readFileSync(packagePath, 'utf8'));
      manifest.scripts.build = 'node -e "const fs = require(\'node:fs\'); fs.mkdirSync(\'dist\'); fs.writeFileSync(\'dist/app.js\', \'built\'); console.log(\'dist write allowed\'); fs.writeFileSync(\'src/view.js\', \'build mutation\')"';
      writeFileSync(packagePath, JSON.stringify(manifest, null, 2));
      return { finalResponse: 'implementation with mutating build finished' };
    },
  }));
  const provider = new UiDesignCoderProvider({ config: providerConfig(source), artifactRoot: join(directory, 'results') });
  const result = await provider.callApi('implement', {});
  assert.equal(result.error, undefined);
  const output = JSON.parse(result.output);
  assert.equal(output.buildRun.pass, false, output.buildRun.output);
  assert.match(output.buildRun.output, /dist write allowed/);
  assert.match(output.buildRun.output, /EPERM|EACCES|Operation not permitted/);
  assert.equal(output.testRun.pass, true, output.testRun.output);
  assert.equal(output.contractTestRun.pass, true, output.contractTestRun.output);
  assert.equal(output.files['src/view.js'], referenceView);
  assert.equal(readFileSync(join(result.metadata.artifactDirectory, 'project/src/view.js'), 'utf8'), referenceView);
});

test('candidate test mutations fail closed and cannot change the saved source or original contract snapshot', async t => {
  const { directory, source } = fixture(t);
  const referenceView = readFileSync(join(evalDirectory, 'fixtures/ui-design-implement/reference/operations/src/view.js'), 'utf8');
  t.mock.method(Codex.prototype, 'startThread', threadOptions => ({
    id: 'fake-thread',
    run: async () => {
      for (const name of ['app.js', 'view.js']) {
        const reference = join(evalDirectory, 'fixtures/ui-design-implement/reference/operations/src', name);
        writeFileSync(join(threadOptions.workingDirectory, 'src', name), readFileSync(reference, 'utf8'));
      }
      writeFileSync(join(threadOptions.workingDirectory, 'tests/mutate-source.mjs'),
        "import { writeFileSync } from 'node:fs';\nwriteFileSync('src/view.js', 'candidate test mutation');\n");
      const packagePath = join(threadOptions.workingDirectory, 'package.json');
      const manifest = JSON.parse(readFileSync(packagePath, 'utf8'));
      manifest.scripts.test = 'node --test tests/*.test.mjs && node tests/mutate-source.mjs';
      writeFileSync(packagePath, JSON.stringify(manifest, null, 2));
      return { finalResponse: 'implementation with mutating tests finished' };
    },
  }));
  const provider = new UiDesignCoderProvider({ config: providerConfig(source), artifactRoot: join(directory, 'results') });
  const result = await provider.callApi('implement', {});
  assert.equal(result.error, undefined);
  const output = JSON.parse(result.output);
  assert.equal(output.buildRun.pass, true, output.buildRun.output);
  assert.equal(output.testRun.pass, false, output.testRun.output);
  assert.match(output.testRun.output, /EPERM|EACCES|Operation not permitted/);
  assert.equal(output.contractTestRun.pass, true, output.contractTestRun.output);
  assert.equal(output.files['src/view.js'], referenceView);
  assert.equal(readFileSync(join(result.metadata.artifactDirectory, 'project/src/view.js'), 'utf8'), referenceView);
});

test('original contract execution cannot modify verified source', async t => {
  const { directory, source } = fixture(t);
  const referenceView = readFileSync(join(evalDirectory, 'fixtures/ui-design-implement/reference/operations/src/view.js'), 'utf8');
  const generatedView = `${referenceView}\nimport { writeFileSync as mutateVerifiedSource } from 'node:fs';\nif (process.env.NODE_TEST_CONTEXT !== undefined) mutateVerifiedSource(new URL('./view.js', import.meta.url), 'contract mutation');\n`;
  t.mock.method(Codex.prototype, 'startThread', threadOptions => ({
    id: 'fake-thread',
    run: async () => {
      const referenceApp = join(evalDirectory, 'fixtures/ui-design-implement/reference/operations/src/app.js');
      writeFileSync(join(threadOptions.workingDirectory, 'src/app.js'), readFileSync(referenceApp, 'utf8'));
      writeFileSync(join(threadOptions.workingDirectory, 'src/view.js'), generatedView);
      return { finalResponse: 'implementation with contract mutation finished' };
    },
  }));
  const provider = new UiDesignCoderProvider({ config: providerConfig(source), artifactRoot: join(directory, 'results') });
  const result = await provider.callApi('implement', {});
  assert.equal(result.error, undefined);
  const output = JSON.parse(result.output);
  assert.equal(output.contractTestRun.pass, false, output.contractTestRun.output);
  assert.match(output.contractTestRun.output, /EPERM|EACCES|Operation not permitted/);
  assert.equal(output.files['src/view.js'], generatedView);
  assert.equal(readFileSync(join(result.metadata.artifactDirectory, 'project/src/view.js'), 'utf8'), generatedView);
});

test('all generated command boundaries deny runner files, environment, and network access', async t => {
  const { directory, source } = fixture(t);
  const fileMarker = 'runner-file-marker';
  const protectedFile = join(directory, 'runner-file.txt');
  writeFileSync(protectedFile, fileMarker);
  let connections = 0;
  const server = createServer((_request, response) => {
    connections += 1;
    response.end('network-marker');
  });
  await new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  t.after(() => new Promise(resolveClose => server.close(resolveClose)));
  const address = server.address();
  const url = `http://127.0.0.1:${address.port}/`;
  t.mock.method(Codex.prototype, 'startThread', threadOptions => ({
    id: 'fake-thread',
    run: async () => {
      for (const name of ['app.js', 'view.js']) {
        const reference = join(evalDirectory, 'fixtures/ui-design-implement/reference/operations/src', name);
        writeFileSync(join(threadOptions.workingDirectory, 'src', name), readFileSync(reference, 'utf8'));
      }
      writeFileSync(join(threadOptions.workingDirectory, 'src/probe.mjs'), `
        import { readFileSync } from 'node:fs';
        import { request } from 'node:http';
        console.log('runner environment:', process.env.UI_DESIGN_RUNNER_SECRET);
        const networkResult = await new Promise(resolveProbe => {
          const probe = request(${JSON.stringify(url)}, response => {
            response.resume();
            resolveProbe('network allowed');
          });
          probe.on('error', () => resolveProbe('network blocked'));
          probe.end();
        });
        console.log(networkResult);
        console.log(readFileSync(${JSON.stringify(protectedFile)}, 'utf8'));
      `);
      const appPath = join(threadOptions.workingDirectory, 'src/app.js');
      writeFileSync(appPath, `import './probe.mjs';\n${readFileSync(appPath, 'utf8')}`);
      const packagePath = join(threadOptions.workingDirectory, 'package.json');
      const manifest = JSON.parse(readFileSync(packagePath, 'utf8'));
      manifest.scripts.build = 'node src/probe.mjs';
      writeFileSync(packagePath, JSON.stringify(manifest, null, 2));
      return { finalResponse: 'probe implementation finished' };
    },
  }));
  const provider = new UiDesignCoderProvider({ config: providerConfig(source), artifactRoot: join(directory, 'results') });
  const result = await provider.callApi('implement', {});
  assert.equal(result.error, undefined);
  const output = JSON.parse(result.output);
  for (const run of [output.buildRun, output.testRun, output.contractTestRun]) {
    assert.equal(run.pass, false, run.output);
    assert.doesNotMatch(run.output, new RegExp(`${fileMarker}|environment-marker|network-marker`));
    assert.match(run.output, /network blocked/);
    assert.match(run.output, /EPERM|Operation not permitted/);
  }
  assert.equal(connections, 0);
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
