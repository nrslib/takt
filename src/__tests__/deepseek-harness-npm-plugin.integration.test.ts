import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const npmCommand = vi.hoisted(() => ({
  responses: [] as Array<{ command: string; argsPrefix: string[] } | Error>,
  calls: 0,
}));

vi.mock('../infra/deepseek-harness/npm-command.js', () => ({
  resolveManagedNpmCommand: async () => {
    const response = npmCommand.responses[npmCommand.calls];
    npmCommand.calls += 1;
    if (response === undefined) throw new Error('unexpected resolveManagedNpmCommand call');
    if (response instanceof Error) throw response;
    return response;
  },
}));

import { resolveDeepSeekHarnessNpmPlugins } from '../infra/deepseek-harness/npm-plugin.js';

const temporaryEnvironmentKeys = ['TMPDIR', 'TEMP', 'TMP'] as const;

let temporaryRoot: string;
let sourceDirectory: string;
let fakeNpmCli: string;
let logPath: string;
let failureModePath: string;
const savedTemporaryEnvironment = new Map<string, string | undefined>();

/** A stand-in npm CLI that records its arguments and fakes pack and install artifacts. */
const fakeNpmSource = [
  "const { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');",
  "const { join } = require('node:path');",
  'const args = process.argv.slice(2);',
  "appendFileSync(join(__dirname, 'invocations.log'), `${JSON.stringify(args)}\\n`);",
  "const failureModePath = join(__dirname, 'failure-mode');",
  "const failureMode = existsSync(failureModePath) ? readFileSync(failureModePath, 'utf8').trim() : '';",
  "if (args[0] === 'pack') {",
  "  if (failureMode === 'pack') process.exit(1);",
  "  const destination = args[args.indexOf('--pack-destination') + 1];",
  "  const filename = 'fixture-plugin-1.0.0.tgz';",
  "  writeFileSync(join(destination, filename), '');",
  "  process.stdout.write(JSON.stringify([{ filename, name: 'fixture-plugin' }]));",
  "} else if (args[0] === 'install') {",
  "  if (failureMode === 'install') process.exit(1);",
  "  const installRoot = args[args.indexOf('--prefix') + 1];",
  "  const packageDirectory = join(installRoot, 'node_modules', 'fixture-plugin');",
  '  mkdirSync(packageDirectory, { recursive: true });',
  "  writeFileSync(join(packageDirectory, 'package.json'), JSON.stringify({ name: 'fixture-plugin', version: '1.0.0', type: 'module', main: './index.js' }));",
  "  writeFileSync(join(packageDirectory, 'index.js'), 'export default function apply() {}\\n');",
  '} else {',
  '  process.exit(2);',
  '}',
].join('\n');

beforeEach(async () => {
  npmCommand.responses = [];
  npmCommand.calls = 0;
  temporaryRoot = await mkdtemp(join(tmpdir(), 'takt-npm-plugin-unit-'));
  for (const key of temporaryEnvironmentKeys) {
    savedTemporaryEnvironment.set(key, process.env[key]);
    process.env[key] = temporaryRoot;
  }
  sourceDirectory = join(temporaryRoot, 'source-plugin');
  await mkdir(sourceDirectory);
  await writeFile(join(sourceDirectory, 'package.json'), JSON.stringify({
    name: 'fixture-plugin',
    version: '1.0.0',
  }));
  const fakeNpmDirectory = join(temporaryRoot, 'fake-npm');
  await mkdir(fakeNpmDirectory);
  fakeNpmCli = join(fakeNpmDirectory, 'fake-npm.cjs');
  logPath = join(fakeNpmDirectory, 'invocations.log');
  failureModePath = join(fakeNpmDirectory, 'failure-mode');
  await writeFile(fakeNpmCli, fakeNpmSource);
});

afterEach(async () => {
  for (const key of temporaryEnvironmentKeys) {
    const value = savedTemporaryEnvironment.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedTemporaryEnvironment.clear();
  await rm(temporaryRoot, { recursive: true, force: true });
});

describe('DeepSeek Harness npm plugin command resolution', () => {
  it('launches npm pack and install through the resolved command and argument prefix', async () => {
    npmCommand.responses.push({ command: process.execPath, argsPrefix: [fakeNpmCli] });
    npmCommand.responses.push({ command: process.execPath, argsPrefix: [fakeNpmCli] });

    const resolution = await resolveDeepSeekHarnessNpmPlugins([`npm:file:${sourceDirectory}`]);
    try {
      const temporaryDirectory = resolution.cleanupPaths[0]!;
      const invocations = (await readFile(logPath, 'utf8')).trim().split('\n')
        .map((line) => JSON.parse(line) as string[]);
      expect(invocations).toEqual([
        ['pack', '--json', '--ignore-scripts', '--pack-destination', temporaryDirectory, '--', `file:${sourceDirectory}`],
        [
          'install', '--prefix', join(temporaryDirectory, 'install'), '--no-save', '--ignore-scripts',
          '--no-audit', '--no-fund', '--package-lock=false', '--',
          join(temporaryDirectory, 'fixture-plugin-1.0.0.tgz'),
        ],
      ]);
      const entrypoint = join(temporaryDirectory, 'install', 'node_modules', 'fixture-plugin', 'index.js');
      expect(resolution.plugins).toEqual([{ name: pathToFileURL(entrypoint).href }]);
      expect(existsSync(entrypoint)).toBe(true);
    } finally {
      await resolution.dispose();
    }
    expect(existsSync(resolution.cleanupPaths[0]!)).toBe(false);
  });

  it.each([
    { failureMode: 'pack', stage: 'source' },
    { failureMode: 'install', stage: 'install' },
  ] as const)('keeps the $stage stage when the resolved npm command fails during $failureMode', async ({
    failureMode,
    stage,
  }) => {
    await writeFile(failureModePath, failureMode);
    npmCommand.responses.push({ command: process.execPath, argsPrefix: [fakeNpmCli] });
    npmCommand.responses.push({ command: process.execPath, argsPrefix: [fakeNpmCli] });

    await expect(resolveDeepSeekHarnessNpmPlugins([`npm:file:${sourceDirectory}`]))
      .rejects.toMatchObject({ name: 'DeepSeekHarnessNpmPluginResolutionError', stage });
    expect((await readdir(temporaryRoot)).filter((entry) => entry.startsWith('takt-deepseek-npm-plugin-')))
      .toEqual([]);
  });

  it('keeps classifying an unavailable npm command as the source stage', async () => {
    npmCommand.responses.push(new Error('npm was not found. Add npm to PATH, then rerun `takt install <provider>`.'));

    await expect(resolveDeepSeekHarnessNpmPlugins([`npm:file:${sourceDirectory}`]))
      .rejects.toMatchObject({ name: 'DeepSeekHarnessNpmPluginResolutionError', stage: 'source' });
    expect((await readdir(temporaryRoot)).filter((entry) => entry.startsWith('takt-deepseek-npm-plugin-')))
      .toEqual([]);
  });
});
