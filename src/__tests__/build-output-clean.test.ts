import { execFileSync, spawnSync } from 'node:child_process';
import { rm } from 'node:fs/promises';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { cleanBuildOutput } from '../../scripts/clean-build-output.mjs';
import { resolveNpmInvocation } from '../../scripts/npm-invocation.mjs';

interface PackResult {
  readonly filename?: string;
}

const deepSeekHarnessAssetNames = [
  'runtime-state-lock.mjs',
  'runtime-supervisor.mjs',
  'runtime-diagnostic-observer.mjs',
] as const;

const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url));
const buildTimeoutMs = 60_000;
const packTimeoutMs = 30_000;
const isolatedProjectEntries = [
  'LICENSE',
  'README.md',
  'bin',
  'builtins',
  'docs/assets/takt-logo-dark.svg',
  'docs/assets/takt-logo.svg',
  'managed',
  'package-lock.json',
  'package.json',
  'scripts',
  'src',
  'tools/opencode-probe',
  'tsconfig.json',
  'tsconfig.opencode-probe.json',
  'vendor',
  'web-ui',
] as const;

function runNpm(
  projectRoot: string,
  npmCache: string,
  args: readonly string[],
  timeout: number,
): string {
  const invocation = resolveNpmInvocation(process.execPath, process.env.npm_execpath);
  const result = spawnSync(invocation.executable, [...invocation.args, ...args], {
    cwd: projectRoot,
    encoding: 'utf8',
    env: {
      ...process.env,
      npm_config_cache: npmCache,
    },
    maxBuffer: 16 * 1024 * 1024,
    timeout,
  });
  if (result.error !== undefined) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(
      `npm ${args.join(' ')} failed with status ${String(result.status)}:\n${result.stdout}\n${result.stderr}`,
    );
  }
  return result.stdout;
}

async function withTemporaryRoot<T>(
  prefix: string,
  run: (root: string) => T | Promise<T>,
): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), prefix));
  try {
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe('build output cleanup', () => {
  it('removes stale generated files without touching project sources', () =>
    withTemporaryRoot('takt-build-output-clean-', (root) => {
      mkdirSync(join(root, 'dist', 'core'), { recursive: true });
      writeFileSync(join(root, 'dist', 'core', 'removed-module.js'), 'stale output');
      writeFileSync(join(root, 'source.ts'), 'export const current = true;\n');

      cleanBuildOutput(root);

      expect(existsSync(join(root, 'dist'))).toBe(false);
      expect(readFileSync(join(root, 'source.ts'), 'utf8')).toBe('export const current = true;\n');
    }));

  it('packs the Director browser bundle and SDK runtime assets from a clean build', () =>
    withTemporaryRoot('takt-build-package-clean-', (root) => {
      const projectRoot = join(root, 'project');
      const npmCache = join(root, 'npm-cache');
      mkdirSync(projectRoot);
      mkdirSync(npmCache);
      for (const entry of isolatedProjectEntries) {
        cpSync(join(repositoryRoot, entry), join(projectRoot, entry), { recursive: true });
      }
      symlinkSync(join(repositoryRoot, 'node_modules'), join(projectRoot, 'node_modules'), 'junction');

      const staleArtifact = 'dist/core/stale-build-output.js';
      mkdirSync(join(projectRoot, 'dist', 'core'), { recursive: true });
      writeFileSync(join(projectRoot, staleArtifact), 'stale output');

      runNpm(projectRoot, npmCache, ['run', 'build'], buildTimeoutMs);
      const packOutput = runNpm(projectRoot, npmCache, [
        'pack',
        '--json',
        '--ignore-scripts',
        '--pack-destination',
        root,
        '--cache',
        npmCache,
      ], packTimeoutMs);
      const packResults = JSON.parse(packOutput) as readonly PackResult[];
      const packResult = packResults[0];
      const archiveName = packResult?.filename;
      if (archiveName === undefined) {
        throw new Error('npm pack did not produce an archive');
      }

      const packageExtractRoot = join(root, 'package-extract');
      mkdirSync(packageExtractRoot);
      const archivePath = isAbsolute(archiveName) ? archiveName : join(root, archiveName);
      const archiveEntries = execFileSync('tar', ['-tzf', archivePath], {
        encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
      }).split('\n');
      expect(archiveEntries).not.toContain(`package/${staleArtifact}`);
      expect(archiveEntries.some((entry) => /^package\/managed\/[^/]+\/node_modules\//u.test(entry))).toBe(false);
      // Verify actual archive contents without extracting unrelated bundled peers.
      const requiredAssets = [
        'package/dist/index.js',
        'package/dist/web-ui/director.js',
        'package/web-ui/public/director.html',
        'package/web-ui/public/director.css',
        'package/web-ui/public/index.html',
        'package/docs/assets/takt-logo-dark.svg',
        'package/docs/assets/takt-logo.svg',
        'package/managed/deepseek-harness/package.json',
        'package/managed/deepseek-harness/package-lock.json',
        ...deepSeekHarnessAssetNames.map(
          (name) => `package/dist/infra/deepseek-harness/${name}`,
        ),
      ];
      for (const asset of requiredAssets) expect(archiveEntries).toContain(asset);
      execFileSync('tar', ['-xzf', archivePath, '-C', packageExtractRoot, ...requiredAssets], {
        encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
      });

      const packagedRoot = join(packageExtractRoot, 'package');
      expect(existsSync(join(packagedRoot, 'dist', 'index.js'))).toBe(true);
      expect(readFileSync(join(packagedRoot, 'dist', 'web-ui', 'director.js'), 'utf8'))
        .toBe(readFileSync(join(projectRoot, 'dist', 'web-ui', 'director.js'), 'utf8'));
      const packagedHarnessRoot = join(
        packagedRoot,
        'dist',
        'infra',
        'deepseek-harness',
      );
      for (const assetName of deepSeekHarnessAssetNames) {
        expect(readFileSync(join(packagedHarnessRoot, assetName), 'utf8'))
          .toBe(readFileSync(join(projectRoot, 'src', 'infra', 'deepseek-harness', assetName), 'utf8'));
      }
      for (const assetName of ['package.json', 'package-lock.json']) {
        expect(readFileSync(join(packagedRoot, 'managed', 'deepseek-harness', assetName), 'utf8'))
          .toBe(readFileSync(join(projectRoot, 'managed', 'deepseek-harness', assetName), 'utf8'));
      }
      expect(existsSync(join(packagedRoot, staleArtifact))).toBe(false);
    }));
});
