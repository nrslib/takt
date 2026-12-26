import { randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Codex } from '@openai/codex-sdk';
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
const rubricSourcePattern = /\.(?:[cm]?[jt]sx?|css|scss|sass|less|json|svg|html)$/;
const testFilePattern = /(?:^|\/)(?:__tests__|tests?|test-setup)(?:\/|\.)|\.(?:test|spec)\.[cm]?[jt]sx?$/i;

function rubricFiles(files) {
  return Object.fromEntries(Object.entries(files).filter(([path]) =>
    (path.startsWith('src/') && rubricSourcePattern.test(path) && !testFilePattern.test(path))
    || path === 'index.html' || path === 'package.json'));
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
    && (typeof after[path] !== 'string' || !after[path].startsWith(content)));
}

async function measure(command, args, cwd, abortSignal) {
  try {
    const output = await runProcess(command, args, { cwd, timeoutMs: 120_000, abortSignal });
    return { command: [command, ...args].join(' '), pass: true, output };
  } catch (error) {
    if (abortSignal?.aborted) throw error;
    return {
      command: [command, ...args].join(' '),
      pass: false,
      output: [error.stdout, error.stderr, error.message].filter(Boolean).join('\n'),
    };
  }
}

async function runOriginalContractTests(cwd, before, abortSignal) {
  const testFiles = Object.fromEntries(Object.entries(before).filter(([path]) => path.startsWith('tests/')));
  const paths = Object.keys(testFiles).filter(path => path.endsWith('.test.mjs')).sort();
  if (paths.length === 0) return { command: 'node --test', pass: false, output: 'Original fixture tests are missing' };
  const isolatedRoot = mkdtempSync(join(tmpdir(), 'takt-ui-design-contract-'));
  try {
    const contractCwd = join(isolatedRoot, 'project');
    cpSync(cwd, contractCwd, { recursive: true });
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
    const workingDirectory = prepareWorkingDirectory({ ...config, isolate_working_dir: true });
    const artifactDirectory = join(this.artifactRoot, randomUUID());
    mkdirSync(artifactDirectory, { recursive: true });
    let isolated;
    try {
      const before = readFiles(workingDirectory.cwd);
      const renderedPrompt = rewriteWorkingDirectoryPaths(prompt, workingDirectory);
      writeFileSync(join(artifactDirectory, 'prompt.md'), renderedPrompt);
      let response;
      try {
        if (!config.model || !config.model_reasoning_effort) {
          throw new Error('UI design Codex requires explicit model and model_reasoning_effort');
        }
        if (options.abortSignal?.aborted) throw new Error('UI design Codex aborted before starting');
        isolated = buildFrontendCodexOptions(workingDirectory.cwd);
        const controller = new AbortController();
        const abort = () => controller.abort(new Error('UI design Codex aborted', { cause: options.abortSignal.reason }));
        const timer = setTimeout(() => controller.abort(new Error(`UI design Codex timed out after ${timeoutMs}ms`)), timeoutMs);
        options.abortSignal?.addEventListener('abort', abort, { once: true });
        try {
          const thread = new Codex(isolated.options).startThread({
            model: config.model,
            modelReasoningEffort: config.model_reasoning_effort,
            workingDirectory: workingDirectory.cwd,
            sandboxMode: 'workspace-write',
            approvalPolicy: 'never',
            networkAccessEnabled: false,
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

      const buildRun = response.error === undefined
        ? await measure('npm', ['run', 'build'], workingDirectory.cwd, options.abortSignal)
        : { command: 'npm run build', pass: false, output: 'Not run because the implementation provider failed' };
      const testRun = response.error === undefined
        ? await measure('npm', ['test'], workingDirectory.cwd, options.abortSignal)
        : { command: 'npm test', pass: false, output: 'Not run because the implementation provider failed' };
      const contractTestRun = response.error === undefined
        ? await runOriginalContractTests(workingDirectory.cwd, before, options.abortSignal)
        : { command: 'node --test', pass: false, output: 'Not run because the implementation provider failed' };
      const after = readFiles(workingDirectory.cwd);
      const changed = changedPaths(before, after);
      const testsChanged = hasOriginalTestChanges(before, after);
      const sourceChanges = changed.filter(path => !path.startsWith('tests/') && !path.startsWith('.takt/'));
      cpSync(workingDirectory.cwd, join(artifactDirectory, 'project'), { recursive: true });
      const observed = {
        response: response.output,
        buildRun,
        testRun,
        contractTestRun,
        testsChanged,
        sourceChanges,
        files: rubricFiles(after),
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
