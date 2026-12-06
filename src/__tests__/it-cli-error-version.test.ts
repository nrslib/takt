import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getLabel } from '../shared/i18n/index.js';

const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url));
const runningVersion = (JSON.parse(readFileSync(join(repositoryRoot, 'package.json'), 'utf8')) as { version: string }).version;
const note = `[takt ${runningVersion}]`;
const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
const cliSource = join(repositoryRoot, 'src', 'app', 'cli', 'index.ts');
const crashFixture = join(repositoryRoot, 'src', '__tests__', 'fixtures', 'cli-crash-version-child.ts');
const CHILD_TIMEOUT_MS = 60_000;

let root: string;
let configDirectory: string;
let project: string;

function childEnvironment(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: join(root, 'home'),
    TAKT_CONFIG_DIR: configDirectory,
    TSX_TSCONFIG_PATH: join(repositoryRoot, 'tsconfig.json'),
    NO_UPDATE_NOTIFIER: '1',
    NO_COLOR: '1',
    FORCE_COLOR: '0',
  };
}

function runSource(entry: string, args: readonly string[]): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, ['--import', tsxLoader, entry, ...args], {
    cwd: project, encoding: 'utf8', timeout: CHILD_TIMEOUT_MS, env: childEnvironment(),
  });
}

function runCli(...args: string[]): SpawnSyncReturns<string> {
  return runSource(cliSource, args);
}

function lineContaining(text: string, needle: string): string {
  const line = text.split('\n').find((candidate) => candidate.includes(needle));
  expect(line, text).toBeDefined();
  return line!;
}

function count(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'takt-cli-error-version-'));
  configDirectory = join(root, 'config');
  project = join(root, 'project');
  mkdirSync(join(root, 'home'));
  mkdirSync(configDirectory);
  mkdirSync(join(project, '.takt'), { recursive: true });
  writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'decoy', version: '0.0.0-cwd-decoy' }));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('CLI errors carry the running takt version', () => {
  it('ends a known-key type error on one line with the running version', () => {
    writeFileSync(join(configDirectory, 'config.yaml'), 'language: 123\n');

    const result = runCli('list', '--non-interactive');

    const output = result.stdout + result.stderr;
    expect(result.status, output).toBe(1);
    const line = lineContaining(output, '[ERROR]');
    expect(line).toContain('"language"');
    expect(line.endsWith(` ${note}`), output).toBe(true);
    expect(output).not.toContain('0.0.0-cwd-decoy');
  });

  it('ends a broken YAML error with the running version', () => {
    writeFileSync(join(configDirectory, 'config.yaml'), 'language: [en\n');

    const result = runCli('list', '--non-interactive');

    const output = result.stdout + result.stderr;
    expect(result.status, output).toBe(1);
    expect(lineContaining(output, '[ERROR]').endsWith(` ${note}`), output).toBe(true);
  });

  it('keeps the unknown-key explanation and adds the trailing version exactly once', () => {
    writeFileSync(join(configDirectory, 'config.yaml'), 'future_only_key: true\n');

    const result = runCli('list', '--non-interactive');

    const output = result.stdout + result.stderr;
    expect(result.status, output).toBe(1);
    const line = lineContaining(output, 'does not support key "future_only_key"');
    expect(line).toContain(`takt ${runningVersion} does not support key "future_only_key"`);
    expect(line.endsWith(` ${note}`), output).toBe(true);
    expect(count(output, note)).toBe(1);
  });

  it('ends a Commander error on a subcommand with the running version and keeps its exit code', () => {
    const result = runCli('list', '--no-such-option');

    expect(result.status, result.stderr).toBe(1);
    expect(lineContaining(result.stderr, "unknown option '--no-such-option'").endsWith(` ${note}`), result.stderr).toBe(true);
    expect(result.stdout).toBe('');
  });

  it('ends a Commander invalid-argument error on the root command with the running version', () => {
    const result = runCli('--provider', 'no-such-provider', 'list');

    expect(result.status, result.stderr).toBe(1);
    expect(lineContaining(result.stderr, 'no-such-provider').endsWith(` ${note}`), result.stderr).toBe(true);
  });

  it('keeps --version and --help output unchanged', () => {
    const version = runCli('--version');
    const help = runCli('--help');

    expect(version.status).toBe(0);
    expect(version.stdout).toBe(`${runningVersion}\n`);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('Usage: takt');
    expect(help.stdout + help.stderr).not.toContain('[takt ');
  });

  it('ends the list failure printed at INFO level with the running version', () => {
    const result = runCli('list', '--non-interactive', '--action', 'delete');

    const output = result.stdout + result.stderr;
    expect(result.status, output).toBe(1);
    const line = lineContaining(output, getLabel('taskDeletion.filtersRequired', 'en'));
    expect(line).toMatch(/^\[INFO\] /u);
    expect(line.endsWith(` ${note}`), output).toBe(true);
  });

  it('ends the worker token failure on stderr with the running version', () => {
    const result = runCli('worker', '--url', 'http://127.0.0.1:9', '--token-file', join(root, 'missing-token'));

    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr.trimEnd().split('\n').at(-1)!.endsWith(` ${note}`), result.stderr).toBe(true);
  });

  it('ends the invalid facet type error on stderr with the running version', () => {
    const result = runCli('eject', 'no-such-type', 'name');

    expect(result.status, result.stderr).toBe(1);
    expect(lineContaining(result.stderr, 'Invalid facet type: no-such-type').endsWith(` ${note}`), result.stderr).toBe(true);
  });

  it('ends the usage analyzer failure with the running version and keeps the usage text', () => {
    const result = runSource(join(repositoryRoot, 'src', 'commands', 'analyze-usage.ts'), []);

    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr.split('\n')[0]).toBe(`At least one phase usage event file or run directory is required ${note}`);
    expect(result.stderr).toContain('Usage: npm run analyze:usage');
    expect(result.stdout).toBe('');
  });
});

describe('CLI crashes carry the running takt version', () => {
  it.each([
    ['throw', 'fixture uncaught failure'],
    ['reject', 'fixture rejected failure'],
  ])('writes one version line before the default %s crash output', (scenario, message) => {
    const result = runSource(crashFixture, [scenario]);

    expect(result.status, result.stderr).toBe(1);
    expect(count(result.stderr, note), result.stderr).toBe(1);
    expect(result.stderr.split('\n')).toContain(note);
    expect(result.stderr).toContain(message);
    expect(result.stderr).toMatch(/\n\s+at /u);
  });

  it('stays silent while the abort handler suppresses EPIPE', () => {
    const result = runSource(crashFixture, ['epipe']);

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('reached after the suppressed failure');
    expect(result.stderr).not.toContain('[takt ');
  });

  it('adds nothing when the abort handler rethrows a non-EPIPE failure', () => {
    const result = runSource(crashFixture, ['rethrown']);

    expect(result.status, result.stderr).not.toBe(0);
    expect(result.stderr).toContain('fixture rethrown');
    expect(result.stderr).not.toContain('[takt ');
  });
});

describe('the package wrapper carries its own version', () => {
  it('ends the missing-build failure with the version of the package that holds the wrapper', () => {
    const packageRoot = join(root, 'package');
    mkdirSync(join(packageRoot, 'bin'), { recursive: true });
    copyFileSync(join(repositoryRoot, 'bin', 'takt'), join(packageRoot, 'bin', 'takt'));
    writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({ name: 'takt', version: '9.9.9-wrapper', type: 'module' }));

    const result = spawnSync(process.execPath, [join(packageRoot, 'bin', 'takt')], {
      cwd: project, encoding: 'utf8', timeout: CHILD_TIMEOUT_MS, env: childEnvironment(),
    });

    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain('Failed to load TAKT CLI');
    expect(result.stderr.trimEnd().split('\n').at(-1)).toBe('[takt 9.9.9-wrapper]');
    expect(result.stderr).not.toContain('0.0.0-cwd-decoy');
  });
});
