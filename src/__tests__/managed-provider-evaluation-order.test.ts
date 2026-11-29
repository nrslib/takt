import { createHash } from 'node:crypto';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

const io = vi.hoisted(() => ({
  readFile: vi.fn(), open: vi.fn(), generation: vi.fn(), entryUrl: vi.fn(),
}));
vi.mock('node:fs/promises', async (original) => ({
  ...await original<typeof import('node:fs/promises')>(),
  readFile: io.readFile, open: io.open,
  realpath: async (path: string) => path,
  stat: async () => ({ isFile: () => true }),
}));
vi.mock('node:url', async (original) => {
  const url = await original<typeof import('node:url')>();
  return { ...url, pathToFileURL: (path: string) => io.entryUrl(path) ?? url.pathToFileURL(path) };
});
vi.mock('../infra/managed-providers/generation.js', () => ({ resolveManagedGeneration: io.generation }));
vi.mock('../infra/config/paths.js', () => ({ getGlobalConfigDir: () => '/managed' }));

import { claudeNativeExecutable, inspectManagedProvider } from '../infra/managed-providers/package.js';
import { loadManagedSdk } from '../infra/managed-providers/loader.js';

const evaluation = globalThis as { taktUnloadedManagedEntryEvaluated?: boolean };
afterEach(() => { delete evaluation.taktUnloadedManagedEntryEvaluated; });

it('inspects the recorded files without evaluating the SDK and then loads the verified entry', async () => {
  const directory = resolve('/managed/sdk');
  const entry = join(directory, 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'index.js');
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  const manifest = JSON.stringify({ name: 'fixture', dependencies: {} });
  const lock = '{}';
  const { glibcVersionRuntime } = (process.report.getReport() as { header: { glibcVersionRuntime?: string } }).header;
  const cli = join('node_modules', claudeNativeExecutable(process.platform, process.arch, glibcVersionRuntime));
  const record = JSON.stringify({
    manifestSha256: hash(manifest), lockSha256: hash(lock),
    files: { [relative(directory, entry)]: hash(''), [cli]: hash('') },
  });
  io.generation.mockResolvedValue(directory);
  io.readFile.mockImplementation(async (path: string) => {
    switch (basename(path)) {
      case 'package.json': return Buffer.from(dirname(path) === dirname(entry) ? '{}' : manifest);
      case 'package-lock.json': return Buffer.from(lock);
      case '.ready.json': return record;
      default: throw new Error(`Unexpected read: ${path}`);
    }
  });
  io.open.mockResolvedValue({ read: async () => ({ bytesRead: 0 }), close: async () => {} });
  io.entryUrl.mockImplementation((path: string) => {
    if (path !== entry) return undefined;
    return new URL('./helpers/managed-sdk-unloaded-entry.mjs', import.meta.url);
  });

  const installation = await inspectManagedProvider('claude-sdk');
  expect(installation.state).toBe('ready');
  expect(installation).toMatchObject({ entries: [entry], cliPath: join(directory, cli) });
  expect(evaluation.taktUnloadedManagedEntryEvaluated).toBeUndefined();
  const loaded = await loadManagedSdk('claude-sdk');
  expect(loaded.modules[0].query).toBeTypeOf('function');
  expect(evaluation.taktUnloadedManagedEntryEvaluated).toBe(true);
});
