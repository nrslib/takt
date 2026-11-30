import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const doubles = vi.hoisted(() => ({ inspect: vi.fn(), modulePath: vi.fn() }));
// Only the inspection and the entry resolution are replaced: loading stays the production code.
vi.mock('../infra/managed-providers/package.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../infra/managed-providers/package.js')>(),
  inspectManagedProvider: doubles.inspect,
  managedModulePath: doubles.modulePath,
}));

import { loadManagedSdk, ManagedProviderInstallRequiredError } from '../infra/managed-providers/loader.js';

const fixture = (name: string): string => fileURLToPath(new URL(`./helpers/${name}`, import.meta.url));
const verifiedEntry = fixture('managed-sdk-verified-entry.mjs');
const resolvedAgainEntry = fixture('managed-sdk-resolved-entry.mjs');
const unloadedEntry = fixture('managed-sdk-unloaded-entry.mjs');

const NO_VERIFIED_PATH_MESSAGE = 'Managed SDK integrity check returned no verified path.';

describe('managed SDK loading from the integrity check result', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  async function expectRefusedBeforeLoading(): Promise<void> {
    const outcome = await loadManagedSdk('claude-sdk').then(() => 'loaded', (error: unknown) => error);

    expect(outcome).toBeInstanceOf(ManagedProviderInstallRequiredError);
    expect((outcome as Error).message).toContain('Run `takt install claude-sdk`.');
    expect(((outcome as Error).cause as Error).message).toBe(NO_VERIFIED_PATH_MESSAGE);
    expect((globalThis as { taktUnloadedManagedEntryEvaluated?: boolean }).taktUnloadedManagedEntryEvaluated)
      .toBeUndefined();
  }

  it('refuses a claude-sdk inspection without a verified CLI path before loading', async () => {
    doubles.inspect.mockResolvedValue({ state: 'ready', directory: '/managed/sdk', entries: [unloadedEntry] });
    doubles.modulePath.mockResolvedValue(unloadedEntry);

    await expectRefusedBeforeLoading();
  });

  it('refuses a claude-sdk inspection without verified entry paths before loading', async () => {
    doubles.inspect.mockResolvedValue({ state: 'ready', directory: '/managed/sdk', cliPath: '/managed/claude' });
    doubles.modulePath.mockResolvedValue(unloadedEntry);

    await expectRefusedBeforeLoading();
  });

  it('imports the entry paths returned by the integrity check', async () => {
    doubles.inspect.mockResolvedValue({
      state: 'ready', directory: '/managed/sdk', entries: [verifiedEntry], cliPath: '/managed/claude',
    });
    doubles.modulePath.mockResolvedValue(resolvedAgainEntry);

    const loaded = await loadManagedSdk('claude-sdk');

    expect((loaded.modules[0] as unknown as { fixtureName?: string }).fixtureName).toBe('verified');
    expect(doubles.modulePath).not.toHaveBeenCalled();
  });
});
