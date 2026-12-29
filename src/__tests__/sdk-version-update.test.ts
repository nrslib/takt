import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

type PackageOverrides = Record<string, string | Record<string, string>>;

type PackageManifest = {
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
  overrides: PackageOverrides;
};

type PackageLock = {
  packages: Record<string, {
    version?: string;
    dev?: boolean;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  }>;
};

const PI_SDK_VERSION = '1.11.0';
const DEEPSEEK_PI_AI_VERSION = '1.11.0';
const PI_SDK_PACKAGES = [
  '@earendil-works/pi-ai',
  '@earendil-works/pi-coding-agent',
] as const;
const PI_SDK_OVERRIDES = [
  '@earendil-works/pi-agent-core',
  '@earendil-works/pi-codemode',
  '@earendil-works/pi-mcp',
  '@earendil-works/pi-telemetry',
  '@earendil-works/pi-tui',
] as const;
const root = process.cwd();
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as PackageManifest;
const lockfile = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')) as PackageLock;
const managedManifest = JSON.parse(
  readFileSync(join(root, 'managed/pi/package.json'), 'utf8'),
) as Pick<PackageManifest, 'dependencies' | 'overrides'>;
const managedLockfile = JSON.parse(
  readFileSync(join(root, 'managed/pi/package-lock.json'), 'utf8'),
) as PackageLock;
const managedDeepSeekManifest = JSON.parse(
  readFileSync(join(root, 'managed/deepseek-harness/package.json'), 'utf8'),
) as Pick<PackageManifest, 'overrides'>;
const managedDeepSeekLockfile = JSON.parse(
  readFileSync(join(root, 'managed/deepseek-harness/package-lock.json'), 'utf8'),
) as PackageLock;

describe('pi SDK dependency versions', () => {
  it.each(PI_SDK_PACKAGES)(`declares and locks %s at ${PI_SDK_VERSION} for development only`, (packageName) => {
    expect(manifest.dependencies[packageName]).toBeUndefined();
    expect(manifest.devDependencies[packageName]).toBe(PI_SDK_VERSION);
    expect(lockfile.packages['']?.devDependencies?.[packageName]).toBe(PI_SDK_VERSION);
    expect(lockfile.packages[`node_modules/${packageName}`]?.version).toBe(PI_SDK_VERSION);
    expect(lockfile.packages[`node_modules/${packageName}`]?.dev).toBe(true);
  });

  it.each(PI_SDK_PACKAGES)(`ships %s at ${PI_SDK_VERSION} in the managed Pi manifest and lock`, (packageName) => {
    expect(managedManifest.dependencies[packageName]).toBe(PI_SDK_VERSION);
    expect(managedLockfile.packages['']?.dependencies?.[packageName]).toBe(PI_SDK_VERSION);
    expect(managedLockfile.packages[`node_modules/${packageName}`]?.version).toBe(PI_SDK_VERSION);
  });

  it.each(PI_SDK_OVERRIDES)(`overrides %s at ${PI_SDK_VERSION}`, (packageName) => {
    expect(manifest.overrides[packageName]).toBe(PI_SDK_VERSION);
  });

  it.each([...PI_SDK_PACKAGES, ...PI_SDK_OVERRIDES])(`locks all installed instances of %s at ${PI_SDK_VERSION}`, (packageName) => {
    for (const lock of [lockfile, managedLockfile]) {
      const entries = Object.entries(lock.packages).filter(([path]) => path.endsWith(`node_modules/${packageName}`));
      expect(entries.length).toBeGreaterThan(0);
      for (const [, entry] of entries) expect(entry.version).toBe(PI_SDK_VERSION);
    }
  });

  it(`resolves the existing managed DSH Pi AI range to ${DEEPSEEK_PI_AI_VERSION}`, () => {
    expect(managedDeepSeekManifest.overrides['@earendil-works/pi-ai']).toBe(DEEPSEEK_PI_AI_VERSION);
    expect(
      managedDeepSeekLockfile.packages['node_modules/@deepseek-ai/dsh-llm-pi-ai']
        ?.dependencies?.['@earendil-works/pi-ai'],
    ).toBe('^1.9.0');
    expect(
      managedDeepSeekLockfile.packages['node_modules/@earendil-works/pi-ai']?.version,
    ).toBe(DEEPSEEK_PI_AI_VERSION);
  });

  it.each([
    ['root', lockfile, PI_SDK_VERSION],
    ['managed Pi', managedLockfile, PI_SDK_VERSION],
    ['managed DSH', managedDeepSeekLockfile, DEEPSEEK_PI_AI_VERSION],
  ] as const)('locks every %s Pi SDK instance at its pinned version', (_name, lock, expectedVersion) => {
    const entries = Object.entries(lock.packages).filter(([path]) =>
      /(?:^|\/)node_modules\/@earendil-works\/pi-[^/]+$/.test(path),
    );
    expect(entries.some(([path]) => path.endsWith('node_modules/@earendil-works/pi-ai'))).toBe(true);
    for (const [, entry] of entries) expect(entry.version).toBe(expectedVersion);
  });

  it.each([
    ['root', lockfile, manifest.overrides],
    ['managed Pi', managedLockfile, managedManifest.overrides],
  ] as const)(
    'resolves the undici required by the %s pi-coding-agent without an older override',
    (_name, lock, overrides) => {
      const piCodingAgentName = '@earendil-works/pi-coding-agent';
      const piCodingAgentPath = `node_modules/${piCodingAgentName}`;
      const required = lock.packages[piCodingAgentPath]?.dependencies?.undici;
      expect(required).toBeDefined();
      const nested = lock.packages[`${piCodingAgentPath}/node_modules/undici`]?.version;
      const hoisted = lock.packages['node_modules/undici']?.version;
      expect(nested ?? hoisted).toBe(required);
      const override = overrides[piCodingAgentName];
      expect(typeof override === 'object' ? override.undici : override).toBe(required);
    },
  );

  it.each([
    ['root', manifest.overrides, manifest.dependencies, lockfile],
    ['managed Pi', managedManifest.overrides, managedManifest.dependencies, managedLockfile],
  ] as const)(
    'resolves the minimatch required by the %s pi-coding-agent without an older override',
    (_name, overrides, dependencies, lock) => {
      const piCodingAgentName = '@earendil-works/pi-coding-agent';
      const piCodingAgentPath = `node_modules/${piCodingAgentName}`;
      const required = lock.packages[piCodingAgentPath]?.dependencies?.minimatch;
      expect(required).toBeDefined();
      const nested = lock.packages[`${piCodingAgentPath}/node_modules/minimatch`]?.version;
      const hoisted = lock.packages['node_modules/minimatch']?.version;
      expect(nested ?? hoisted).toBe(required);
      const scopedOverride = overrides[piCodingAgentName];
      const minimatchOverrides = [
        overrides.minimatch,
        typeof scopedOverride === 'object' ? scopedOverride.minimatch : undefined,
      ].filter((version) => version !== undefined);
      expect(minimatchOverrides.length).toBeGreaterThan(0);
      for (const version of minimatchOverrides) expect(version).toBe(required);
      if (dependencies.minimatch !== undefined) expect(dependencies.minimatch).toBe(required);
    },
  );
});
