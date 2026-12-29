import { randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Codex } from '@openai/codex-sdk';
import { resolveCodexSdkCli } from '../../dist/infra/codex/cli-runtime.js';
import { serializeCodexConfig } from '../../dist/infra/codex/mcp-isolation.js';
import { buildCommandEnv } from '../../dist/shared/utils/bounded-command-runner.js';
import { buildFrontendCodexOptions } from './frontend-mediator-coder.mjs';
import {
  mergeCliReviewConfig,
  prepareWorkingDirectory,
  resolveTimeoutMs,
  rewriteWorkingDirectoryPaths,
  runProcess,
} from './cli-review.mjs';

const evalDirectory = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ignoredDirectories = new Set(['.git', '.takt', 'node_modules', 'dist', 'coverage']);
const rubricSourcePattern = /\.(?:[cm]?[jt]sx?|css|scss|sass|less|json|svg|html)$/i;
const testFilePattern = /(?:^|\/)(?:__tests__|tests?|test-setup)(?:\/|\.)|\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const permissionProfileName = 'takt-ui-design-eval';
const maxCommandOutputBytes = 16 * 1024 * 1024;
const repositoryRoot = dirname(evalDirectory);
const nodeRuntimeRoot = dirname(dirname(process.execPath));
const npmPackageRoot = join(nodeRuntimeRoot,
  ...(process.platform === 'win32' ? ['node_modules', 'npm'] : ['lib', 'node_modules', 'npm']));

export function createPermissions({
  runnerHome = process.env.HOME ?? homedir(),
  nodeExecutablePath = process.execPath,
  additionalDenyPaths = [],
  verificationDirectory,
} = {}) {
  const filesystem = {};
  const setPermission = (path, access) => {
    if (filesystem[path] !== 'deny') filesystem[path] = access;
  };
  for (const path of [runnerHome, repositoryRoot, ...additionalDenyPaths]) {
    setPermission(path, 'deny');
  }
  setPermission(nodeExecutablePath, 'read');
  if (verificationDirectory !== undefined) {
    filesystem[':workspace_roots'] = { '.': 'read' };
    setPermission(join(verificationDirectory, 'dist'), 'write');
  }
  return {
    [permissionProfileName]: {
      extends: ':workspace',
      filesystem,
      network: { enabled: false },
    },
  };
}

function rubricFiles(files) {
  return Object.fromEntries(Object.entries(files).filter(([path]) =>
    rubricSourcePattern.test(path) && !testFilePattern.test(path)
    && !path.split('/').some(part => part.startsWith('.') || part === 'package-lock.json')));
}

function readFiles(directory, prefix = '') {
  const files = {};
  for (const entry of readdirSync(join(directory, prefix), { withFileTypes: true })) {
    if (entry.isDirectory() && ignoredDirectories.has(entry.name)) continue;
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) throw new Error(`UI design fixture contains a symbolic link: ${path}`);
    if (entry.isDirectory()) Object.assign(files, readFiles(directory, path));
    else if (entry.isFile()) files[path] = readFileSync(join(directory, path), 'utf8');
  }
  return files;
}

function changedPaths(before, after) {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter(path => before[path] !== after[path]).sort();
}

export function hasOriginalTestChanges(before, after) {
  return Object.entries(before).some(([path, content]) => path.startsWith('tests/')
    && after[path] !== content);
}

function pathIsWithin(root, path) {
  const child = relative(root, path);
  return child === '' || (child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child));
}

function accessiblePath(env) {
  const pathKey = process.platform === 'win32' && Object.hasOwn(env, 'Path') ? 'Path' : 'PATH';
  const runnerHome = process.env.HOME ?? homedir();
  const entries = (env[pathKey] ?? '').split(delimiter).filter(Boolean).filter(entry => {
    const path = resolve(entry);
    if (pathIsWithin(nodeRuntimeRoot, path)) return true;
    return !pathIsWithin(runnerHome, path) && !pathIsWithin(repositoryRoot, path);
  });
  return { pathKey, entries };
}

function configureGenerationSandbox(cwd) {
  const isolated = buildFrontendCodexOptions(cwd);
  try {
    const accessible = accessiblePath(isolated.options.env);
    isolated.options.env[accessible.pathKey] = accessible.entries.join(delimiter);
    const temporaryDirectory = join(isolated.options.env.HOME, 'tmp');
    mkdirSync(temporaryDirectory);
    isolated.options.env.TMPDIR = temporaryDirectory;
    isolated.options.env.TMP = temporaryDirectory;
    isolated.options.env.TEMP = temporaryDirectory;
    isolated.options.env.npm_config_update_notifier = 'false';
    isolated.options.config = {
      ...isolated.options.config,
      default_permissions: permissionProfileName,
    };
    isolated.options.configOverrides = [
      ...(isolated.options.configOverrides ?? []),
      ...serializeCodexConfig({
        permissions: createPermissions({ additionalDenyPaths: [isolated.options.env.CODEX_HOME] }),
      }),
    ];
    return isolated;
  } catch (error) {
    isolated.cleanup();
    throw error;
  }
}

function createCommandSandbox() {
  const root = mkdtempSync(join(tmpdir(), 'takt-ui-design-command-'));
  try {
    const temporaryDirectory = join(root, 'tmp');
    const home = join(temporaryDirectory, 'home');
    const codexHome = join(root, 'codex-home');
    mkdirSync(temporaryDirectory);
    for (const path of [home, codexHome]) mkdirSync(path);
    const npmRuntime = join(temporaryDirectory, 'npm-runtime');
    cpSync(npmPackageRoot, npmRuntime, { recursive: true });
    const nodeRuntime = join(temporaryDirectory, 'node-runtime');
    mkdirSync(nodeRuntime);
    const nodeExecutablePath = join(nodeRuntime, basename(process.execPath));
    // Node can crash setting npm's process title when its executable remains inside a denied home.
    cpSync(process.execPath, nodeExecutablePath);
    const runtime = resolveCodexSdkCli(undefined, evalDirectory);
    const env = buildCommandEnv(process.env);
    const accessible = accessiblePath(env);
    env[accessible.pathKey] = [nodeRuntime, ...runtime.pathDirs, ...accessible.entries].join(delimiter);
    env.HOME = home;
    env.USERPROFILE = home;
    env.CODEX_HOME = codexHome;
    env.TMPDIR = temporaryDirectory;
    env.TMP = temporaryDirectory;
    env.TEMP = temporaryDirectory;
    env.npm_config_update_notifier = 'false';
    return {
      executablePath: runtime.executablePath,
      nodeExecutablePath,
      npmCliPath: join(npmRuntime, 'bin', 'npm-cli.js'),
      env,
      cleanup: () => rmSync(root, { recursive: true, force: true }),
    };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

async function measure(command, args, cwd, abortSignal) {
  const sandbox = createCommandSandbox();
  const sandboxConfigOverrides = serializeCodexConfig({
    permissions: createPermissions({
      nodeExecutablePath: sandbox.nodeExecutablePath,
      additionalDenyPaths: [sandbox.env.CODEX_HOME],
      verificationDirectory: cwd,
    }),
  });
  const executable = command === 'npm' || command === process.execPath ? sandbox.nodeExecutablePath : command;
  const executableArgs = command === 'npm' ? [sandbox.npmCliPath, ...args] : args;
  const sandboxArgs = [
    'sandbox', '-P', permissionProfileName,
    ...sandboxConfigOverrides.flatMap(value => ['-c', value]),
    '-C', cwd, '--', executable, ...executableArgs,
  ];
  const displayCommand = [sandbox.executablePath, ...sandboxArgs].join(' ');
  try {
    const output = await runProcess(sandbox.executablePath, sandboxArgs, {
      cwd, env: sandbox.env, timeoutMs: 120_000, abortSignal, maxOutputBytes: maxCommandOutputBytes,
    });
    return { command: displayCommand, pass: true, output };
  } catch (error) {
    if (abortSignal?.aborted) throw error;
    return {
      command: displayCommand,
      pass: false,
      output: [error.stdout, error.stderr, error.message].filter(Boolean).join('\n'),
    };
  } finally {
    sandbox.cleanup();
  }
}

async function measureFrozenProject(snapshot, command, args, abortSignal) {
  const isolatedRoot = mkdtempSync(join(tmpdir(), 'takt-ui-design-check-'));
  try {
    const cwd = join(isolatedRoot, 'project');
    cpSync(snapshot, cwd, { recursive: true });
    return await measure(command, args, cwd, abortSignal);
  } finally {
    rmSync(isolatedRoot, { recursive: true, force: true });
  }
}

async function runOriginalContractTests(snapshot, before, abortSignal) {
  const testFiles = Object.fromEntries(Object.entries(before).filter(([path]) => path.startsWith('tests/')));
  const paths = Object.keys(testFiles).filter(path => path.endsWith('.test.mjs')).sort();
  if (paths.length === 0) return { command: 'node --test', pass: false, output: 'Original fixture tests are missing' };
  const isolatedRoot = mkdtempSync(join(tmpdir(), 'takt-ui-design-contract-'));
  try {
    const contractCwd = join(isolatedRoot, 'project');
    cpSync(snapshot, contractCwd, { recursive: true });
    rmSync(join(contractCwd, 'tests'), { recursive: true, force: true });
    for (const [path, content] of Object.entries(testFiles)) {
      const destination = join(contractCwd, path);
      mkdirSync(dirname(destination), { recursive: true });
      writeFileSync(destination, content);
    }
    return await measure(process.execPath, ['--test', ...paths], contractCwd, abortSignal);
  } finally {
    rmSync(isolatedRoot, { recursive: true, force: true });
  }
}

export default class UiDesignCoderProvider {
  constructor(options = {}) {
    this.config = options.config ?? {};
    this.artifactRoot = options.artifactRoot ?? join(evalDirectory, '.results', 'ui-design-implement');
  }

  id() {
    return `ui-design-coder:${this.config.model}`;
  }

  async callApi(prompt, context, options = {}) {
    const config = mergeCliReviewConfig(this.config, context);
    const timeoutMs = resolveTimeoutMs(config);
    if (timeoutMs === 0) throw new Error('UI design Codex requires a positive timeout_ms');
    const artifactDirectory = join(this.artifactRoot, randomUUID());
    mkdirSync(artifactDirectory, { recursive: true });
    const workingDirectory = prepareWorkingDirectory({ ...config, isolate_working_dir: true });
    try {
      const before = readFiles(workingDirectory.cwd);
      const renderedPrompt = rewriteWorkingDirectoryPaths(prompt, workingDirectory);
      writeFileSync(join(artifactDirectory, 'prompt.md'), renderedPrompt);
      let response;
      let isolated;
      try {
        if (!config.model || !config.model_reasoning_effort) {
          throw new Error('UI design Codex requires explicit model and model_reasoning_effort');
        }
        if (options.abortSignal?.aborted) throw new Error('UI design Codex aborted before starting');
        isolated = configureGenerationSandbox(workingDirectory.cwd);
        const controller = new AbortController();
        const abort = () => controller.abort(new Error('UI design Codex aborted', { cause: options.abortSignal.reason }));
        const timer = setTimeout(() => controller.abort(new Error(`UI design Codex timed out after ${timeoutMs}ms`)), timeoutMs);
        options.abortSignal?.addEventListener('abort', abort, { once: true });
        try {
          const thread = new Codex(isolated.options).startThread({
            model: config.model,
            modelReasoningEffort: config.model_reasoning_effort,
            workingDirectory: workingDirectory.cwd,
            approvalPolicy: 'never',
            webSearchMode: 'disabled',
            skipGitRepoCheck: true,
          });
          const result = await thread.run(renderedPrompt, { signal: controller.signal });
          controller.signal.throwIfAborted();
          response = { output: result.finalResponse, metadata: { threadId: thread.id } };
        } finally {
          clearTimeout(timer);
          options.abortSignal?.removeEventListener('abort', abort);
        }
      } catch (error) {
        response = { error: error instanceof Error ? error.message : String(error) };
      } finally {
        isolated?.cleanup();
      }

      const generated = readFiles(workingDirectory.cwd);
      const testsChanged = hasOriginalTestChanges(before, generated);
      const changed = changedPaths(before, generated);
      const sourceChanges = changed.filter(path => !path.startsWith('tests/') && !path.startsWith('.takt/'));
      const snapshot = join(artifactDirectory, 'project');
      cpSync(workingDirectory.cwd, snapshot, { recursive: true });
      if (changedPaths(generated, readFiles(snapshot)).length > 0) {
        throw new Error('Generated project changed while freezing the source snapshot');
      }

      const buildRun = response.error === undefined
        ? await measureFrozenProject(snapshot, 'npm', ['run', 'build'], options.abortSignal)
        : { command: 'npm run build', pass: false, output: 'Not run because the implementation provider failed' };
      const testRun = response.error === undefined
        ? await measureFrozenProject(snapshot, 'npm', ['test'], options.abortSignal)
        : { command: 'npm test', pass: false, output: 'Not run because the implementation provider failed' };
      const contractTestRun = response.error === undefined
        ? await runOriginalContractTests(snapshot, before, options.abortSignal)
        : { command: 'node --test', pass: false, output: 'Not run because the implementation provider failed' };
      const observed = {
        response: response.output,
        buildRun,
        testRun,
        contractTestRun,
        testsChanged,
        sourceChanges,
        files: rubricFiles(generated),
      };
      writeFileSync(join(artifactDirectory, 'result.json'), JSON.stringify({
        provider: config,
        model: config.model,
        reasoningEffort: config.model_reasoning_effort,
        ...response,
        error: response.error,
        observed,
      }, null, 2));
      if (response.error !== undefined) return { error: response.error, metadata: { artifactDirectory } };
      return {
        output: JSON.stringify(observed),
        metadata: { ...response.metadata, artifactDirectory },
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      writeFileSync(join(artifactDirectory, 'result.json'), JSON.stringify({ error: message }, null, 2));
      return { error: message, metadata: { artifactDirectory } };
    } finally {
      workingDirectory.cleanup();
    }
  }
}
