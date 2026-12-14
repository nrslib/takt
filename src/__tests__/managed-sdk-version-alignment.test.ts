import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import {
  assertSupportedDeepSeekHarnessNodeVersion,
  DEEPSEEK_HARNESS_NODE_RANGE,
  DeepSeekHarnessUnsupportedNodeError,
  DEEPSEEK_HARNESS_RUNTIME_VERSION,
  DEEPSEEK_HARNESS_SDK_VERSION,
  isSupportedDeepSeekHarnessNodeVersion,
} from '../infra/deepseek-harness/constants.js';
import { MANAGED_MODULES, MANAGED_PROVIDERS } from '../infra/managed-providers/definitions.js';

interface PackageManifest {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  bin?: string | Record<string, string>;
  engines?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

interface CiWorkflow {
  jobs?: Record<string, {
    steps?: Array<{
      uses?: string;
      with?: Record<string, string | number>;
    }>;
  }>;
}

interface PackageLock {
  lockfileVersion?: number;
  packages: Record<string, {
    version?: string;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  }>;
}

const root = process.cwd();

function readJson<T>(...segments: string[]): T {
  return JSON.parse(readFileSync(join(root, ...segments), 'utf8')) as T;
}

const rootManifest = readJson<PackageManifest>('package.json');
const rootLock = readJson<PackageLock>('package-lock.json');

function rootDeclaredVersion(name: string): string | undefined {
  return rootManifest.devDependencies?.[name] ?? rootManifest.dependencies?.[name];
}

describe('managed SDK versions match their development or managed verification boundary', () => {
  it.each(MANAGED_PROVIDERS.filter((provider) => provider !== 'deepseek-harness'))('%s', (provider) => {
    const managed = readJson<Required<Pick<PackageManifest, 'dependencies'>>>('managed', provider, 'package.json');
    const sdkPackages = new Set<string>(MANAGED_MODULES[provider].map((module) => module.name));

    for (const [name, version] of Object.entries(managed.dependencies)) {
      const declared = rootDeclaredVersion(name);
      if (declared === undefined && !sdkPackages.has(name)) continue;
      expect(declared, `${name} in package.json`).toBe(version);
      expect(rootLock.packages[`node_modules/${name}`]?.version, `${name} in package-lock.json`).toBe(version);
    }
  });

  it('keeps DeepSeek manifest, lock, constants, and loaded SDK on the managed version', async () => {
    const managedRoot = join(root, 'managed', 'deepseek-harness');
    const managed = readJson<Required<Pick<PackageManifest, 'dependencies'>>>('managed', 'deepseek-harness', 'package.json');
    const lock = readJson<PackageLock>('managed', 'deepseek-harness', 'package-lock.json');

    for (const dependencies of [rootManifest.dependencies, rootManifest.devDependencies]) {
      expect(Object.keys(dependencies ?? {}).filter((name) => name.startsWith('@deepseek-ai/'))).toEqual([]);
    }
    expect(Object.keys(rootLock.packages).filter((path) => path.includes('node_modules/@deepseek-ai/'))).toEqual([]);
    expect(DEEPSEEK_HARNESS_SDK_VERSION).toBe('0.3.0-rc.2');
    expect(DEEPSEEK_HARNESS_RUNTIME_VERSION).toBe(DEEPSEEK_HARNESS_SDK_VERSION);
    expect(lock.lockfileVersion).toBe(3);
    expect(Object.keys(lock.packages).filter((path) => path.includes('dsh-cua-bundle'))).toEqual([]);
    expect(
      Object.entries(lock.packages).filter(([, entry]) => entry.version?.includes('0.3.0-rc.1')),
      'managed lock entries still resolved to 0.3.0-rc.1',
    ).toEqual([]);

    for (const [name, version] of Object.entries(managed.dependencies)) {
      if (name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-')) {
        expect(version, `${name} in managed package.json`).toBe(DEEPSEEK_HARNESS_SDK_VERSION);
      }
      expect(lock.packages['']?.dependencies?.[name], `${name} in managed lock root`).toBe(version);
      expect(lock.packages[`node_modules/${name}`]?.version, `${name} in managed lock`).toBe(version);
    }

    const requireFromManaged = createRequire(join(managedRoot, 'package.json'));
    const sdkPackagePath = requireFromManaged.resolve('@deepseek-ai/dsh-sdk-client/package.json');
    const llmPackagePath = requireFromManaged.resolve('@deepseek-ai/dsh-llm/package.json');
    const runtimePackagePath = requireFromManaged.resolve('@deepseek-ai/dsh/package.json');
    for (const packagePath of [sdkPackagePath, llmPackagePath, runtimePackagePath]) {
      expect((JSON.parse(readFileSync(packagePath, 'utf8')) as { version: string }).version)
        .toBe(DEEPSEEK_HARNESS_SDK_VERSION);
    }

    const sdkManifest = JSON.parse(readFileSync(sdkPackagePath, 'utf8')) as PackageManifest;
    for (const peerName of Object.keys(sdkManifest.peerDependencies ?? {})) {
      const expected = peerName === '@deepseek-ai/cordis'
        ? '4.2.0'
        : DEEPSEEK_HARNESS_SDK_VERSION;
      expect(managed.dependencies[peerName], `${peerName} SDK peer explicitly pinned in managed package.json`)
        .toBe(expected);
    }

    const runtimeManifest = JSON.parse(readFileSync(runtimePackagePath, 'utf8')) as PackageManifest;
    const declaredBin = typeof runtimeManifest.bin === 'string'
      ? runtimeManifest.bin
      : runtimeManifest.bin?.dsh;
    if (declaredBin === undefined) throw new Error('@deepseek-ai/dsh must declare a bin entrypoint');
    const runtimeBinPath = requireFromManaged.resolve(`@deepseek-ai/dsh/${declaredBin}`);
    const appBootManifestPath = createRequire(runtimeBinPath)
      .resolve('@deepseek-ai/dsh-app-boot/package.json');
    expect((JSON.parse(readFileSync(appBootManifestPath, 'utf8')) as { version: string }).version)
      .toBe(DEEPSEEK_HARNESS_SDK_VERSION);

    const sdkEntry = requireFromManaged.resolve('@deepseek-ai/dsh-sdk-client');
    const llmEntry = requireFromManaged.resolve('@deepseek-ai/dsh-llm');
    const [sdk, llmModule] = await Promise.all([
      import(pathToFileURL(sdkEntry).href) as Promise<Record<string, unknown>>,
      import(pathToFileURL(llmEntry).href) as Promise<Record<string, unknown>>,
    ]);
    expect(sdk.DeepSeekHarness).toBeTypeOf('function');
    expect(llmModule.ReasoningEffortId).toBeTypeOf('function');
  });

  it('states the managed DeepSeek Harness version in every configuration doc', () => {
    for (const doc of ['configuration.md', 'configuration.ja.md', 'configuration.zh-CN.md']) {
      const content = readFileSync(join(root, 'docs', doc), 'utf8');
      expect(content, doc).toContain(DEEPSEEK_HARNESS_SDK_VERSION);
    }
  });

  it('pins DeepSeek CI jobs to exact Node versions satisfying the managed runtime engines range', () => {
    const workflow = parseYaml(
      readFileSync(join(root, '.github', 'workflows', 'ci.yml'), 'utf8'),
    ) as CiWorkflow;
    for (const jobName of ['lint', 'deepseek-harness-cross-platform']) {
      const step = workflow.jobs?.[jobName]?.steps
        ?.find((candidate) => candidate.uses?.startsWith('actions/setup-node') === true);
      const version = step?.with?.['node-version'];
      expect(version, `${jobName} setup-node node-version`).toBeDefined();
      expect(isSupportedDeepSeekHarnessNodeVersion(String(version)), `${jobName} node-version`).toBe(true);
    }
  });

  it('keeps the TAKT root Node engine range at >=22.22.0', () => {
    expect(rootManifest.engines?.node).toBe('>=22.22.0');
  });

  it('asserts the DeepSeek Harness Node range with a typed error naming the range and current version', () => {
    expect(() => assertSupportedDeepSeekHarnessNodeVersion('v24.22.3')).not.toThrow();
    expect(() => assertSupportedDeepSeekHarnessNodeVersion('v26.13.1')).not.toThrow();
    let failure: unknown;
    try {
      assertSupportedDeepSeekHarnessNodeVersion('v22.22.0');
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(DeepSeekHarnessUnsupportedNodeError);
    expect((failure as Error).message).toContain(DEEPSEEK_HARNESS_NODE_RANGE);
    expect((failure as Error).message).toContain('v22.22.0');
  });

  it.each([
    ['v22.22.0', false],
    ['v24.22.2', false],
    ['v24.22.3', true],
    ['24.99.0', true],
    ['v25.0.0', false],
    ['v26.13.0', false],
    ['v26.13.1', true],
    ['v27.5.0', true],
    ['24', false],
    ['not-a-version', false],
  ] as const)('checks DeepSeek Harness Node version %s support as %s', (version, expected) => {
    expect(isSupportedDeepSeekHarnessNodeVersion(version)).toBe(expected);
  });
});
