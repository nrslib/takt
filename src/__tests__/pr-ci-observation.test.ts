import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { observePrCi } from '../infra/git/pr-ci-observation.js';
import * as privateFile from '../infra/daemon/privateFile.js';

describe('PR CI observation persistence', () => {
  let cwd: string;
  const head = 'a'.repeat(40);
  const other = 'b'.repeat(40);
  const identity = ['github', 'github.com', 'org', 'repo', 123];
  const start = 1_800_000_000_000;
  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'takt-ci-observation-'));
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(start);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    rmSync(cwd, { recursive: true, force: true });
  });
  const observe = (sha = head, eligible = true) => observePrCi(cwd, identity, sha, eligible);

  it('restores the same observation from disk at the exact time boundary', async () => {
    expect(await observe()).toBe(0);
    vi.setSystemTime(start + 179_999);
    expect(await observe()).toBe(179_999);
    vi.setSystemTime(start + 180_000);
    expect(await observe()).toBe(180_000);
  });
  it('restores the observation in a separate process', async () => {
    expect(await observe()).toBe(0);
    const script = [
      "import { observePrCi } from './src/infra/git/pr-ci-observation.ts';",
      'Date.now = () => Number(process.argv[4]);',
      'process.stdout.write(String(await observePrCi(process.argv[1], JSON.parse(process.argv[2]), process.argv[3], true)));',
    ].join('\n');
    const result = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', script,
      cwd, JSON.stringify(identity), head, String(start + 180_000)], {
      cwd: process.cwd(), encoding: 'utf8', timeout: 10_000,
    });
    expect(result).toBe('180000');
  });
  it('starts over after switching heads, including returning to an old SHA', async () => {
    await observe();
    vi.setSystemTime(start + 180_000);
    expect(await observe(other)).toBe(0);
    vi.setSystemTime(start + 360_000);
    expect(await observe()).toBe(0);
  });
  it('resets a continuous eligible period when mergeability is lost', async () => {
    await observe();
    vi.setSystemTime(start + 180_000);
    expect(await observe(head, false)).toBeUndefined();
    expect(await observe()).toBe(0);
  });
  it('does not restore an eligible period from an observation delayed past a newer ineligible one', async () => {
    let resume!: () => void;
    const paused = new Promise<void>((resolve) => { resume = resolve; });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    vi.spyOn(privateFile, 'ensurePrivateDirectory').mockImplementationOnce(async () => {
      entered();
      await paused;
    });
    const older = observe();
    await started;
    try {
      vi.setSystemTime(start + 100);
      expect(await observe(head, false)).toBeUndefined();
    } finally {
      resume();
      await older;
    }

    vi.setSystemTime(start + 180_000);
    expect(await observe()).toBe(0);
    vi.setSystemTime(start + 359_999);
    expect(await observe()).toBe(179_999);
    vi.setSystemTime(start + 360_000);
    expect(await observe()).toBe(180_000);
  });
  it.each([
    { change: 'ineligible', sha: head, eligible: false },
    { change: 'different head', sha: other, eligible: true },
  ])('restarts the current period when an older $change observation completes late', async ({ sha, eligible }) => {
    await observe();
    let resume!: () => void;
    const paused = new Promise<void>((resolve) => { resume = resolve; });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    vi.spyOn(privateFile, 'ensurePrivateDirectory').mockImplementationOnce(async () => {
      entered();
      await paused;
    });
    vi.setSystemTime(start + 100);
    const older = observe(sha, eligible);
    await started;
    try {
      vi.setSystemTime(start + 200);
      await observe();
    } finally {
      resume();
      await older;
    }

    vi.setSystemTime(start + 180_000);
    expect(await observe()).toBe(179_800);
    vi.setSystemTime(start + 180_200);
    expect(await observe()).toBe(180_000);
  });
  it.each(['missing', 'invalid-json', 'invalid-time', 'future'])('does not reuse a %s observation', async (kind) => {
    await observe();
    const directory = join(cwd, '.takt', 'pr-ci-observations');
    const file = join(directory, readdirSync(directory).find((name) => name.endsWith('.json'))!);
    if (kind === 'missing') rmSync(file);
    else writeFileSync(file, kind === 'invalid-json' ? '{' : JSON.stringify({
      headSha: head, firstObservedAt: kind === 'future' ? start + 1_000_000 : 'old',
      lastObservedAt: kind === 'future' ? start + 1_000_000 : start,
    }));
    vi.setSystemTime(start + 180_000);
    expect(await observe()).toBe(0);
    vi.setSystemTime(start + 360_000);
    expect(await observe()).toBe(180_000);
  });
  it('does not infer elapsed time when publication fails and can retry', async () => {
    await observe();
    vi.setSystemTime(start + 180_000);
    const write = vi.spyOn(privateFile, 'writePrivateFile').mockRejectedValueOnce(new Error('disk full'));
    expect(await observe()).toBeUndefined();
    write.mockRestore();
    expect(await observe()).toBe(180_000);
  });
  it.each([
    { change: 'eligibility loss', invalidate: () => observe(head, false), resume: () => observe() },
    { change: 'head change', invalidate: () => observe(other), resume: () => observe() },
  ])('does not reuse an old period after a failed $change reset', async ({ invalidate, resume }) => {
    await observe();
    vi.setSystemTime(start + 120_000);
    const originalWrite = privateFile.writePrivateFile;
    let failed = false;
    vi.spyOn(privateFile, 'writePrivateFile').mockImplementation(async (path, content, signal, options) => {
      if (!failed && path.endsWith('.json')) {
        failed = true;
        throw new Error('disk full');
      }
      return originalWrite(path, content, signal, options);
    });
    expect(await invalidate()).toBeUndefined();
    expect(failed).toBe(true);

    const script = [
      "import { observePrCi } from './src/infra/git/pr-ci-observation.ts';",
      'Date.now = () => Number(process.argv[4]);',
      'process.stdout.write(String(await observePrCi(process.argv[1], JSON.parse(process.argv[2]), process.argv[3], true)));',
    ].join('\n');
    const result = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', script,
      cwd, JSON.stringify(identity), head, String(start + 180_000)], {
      cwd: process.cwd(), encoding: 'utf8', timeout: 10_000,
    });
    expect(result).toBe('0');

    vi.setSystemTime(start + 180_000);
    expect(await resume()).toBe(0);
    vi.setSystemTime(start + 360_000);
    expect(await resume()).toBe(180_000);
  });
  it('does not restore an old period when a delayed reset publication fails', async () => {
    await observe();
    let resume!: () => void;
    const paused = new Promise<void>((resolve) => { resume = resolve; });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    vi.spyOn(privateFile, 'ensurePrivateDirectory').mockImplementationOnce(async () => {
      entered();
      await paused;
    });
    vi.setSystemTime(start + 100);
    const older = observe(head, false);
    await started;

    const originalWrite = privateFile.writePrivateFile;
    let failNextObservationWrite = false;
    vi.spyOn(privateFile, 'writePrivateFile').mockImplementation(async (path, content, signal, options) => {
      if (failNextObservationWrite && path.endsWith('.json')) {
        failNextObservationWrite = false;
        throw new Error('disk full');
      }
      return originalWrite(path, content, signal, options);
    });
    try {
      vi.setSystemTime(start + 200);
      await observe();
      failNextObservationWrite = true;
    } finally {
      resume();
      await older;
    }
    expect(failNextObservationWrite).toBe(false);

    vi.setSystemTime(start + 180_000);
    expect(await observe()).toBe(0);
    vi.setSystemTime(start + 360_000);
    expect(await observe()).toBe(180_000);
  });
  it('preserves last-observed ordering when reset-marker cleanup fails', async () => {
    await observe();
    let resume!: () => void;
    const paused = new Promise<void>((resolve) => { resume = resolve; });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    vi.spyOn(privateFile, 'ensurePrivateDirectory').mockImplementationOnce(async () => {
      entered();
      await paused;
    });
    vi.setSystemTime(start + 100);
    const older = observe();
    await started;

    const sync = vi.spyOn(privateFile, 'syncPrivateDirectory').mockRejectedValueOnce(new Error('directory sync failed'));
    try {
      vi.setSystemTime(start + 200);
      expect(await observe(head, false)).toBeUndefined();
      expect(sync).toHaveBeenCalledOnce();
    } finally {
      sync.mockRestore();
      resume();
      expect(await older).toBeUndefined();
    }

    vi.setSystemTime(start + 180_000);
    expect(await observe()).toBe(0);
    vi.setSystemTime(start + 360_000);
    expect(await observe()).toBe(180_000);
  });
  it('rejects a symlinked observation directory without writing outside it', async () => {
    const outside = join(cwd, 'outside');
    mkdirSync(outside);
    mkdirSync(join(cwd, '.takt'));
    symlinkSync(outside, join(cwd, '.takt', 'pr-ci-observations'), 'junction');

    expect(await observe()).toBeUndefined();
    expect(readdirSync(outside)).toEqual([]);
  });
  it('isolates VCS, host, repository and PR identities', async () => {
    await observe();
    vi.setSystemTime(start + 180_000);
    for (const key of [['gitlab', ...identity.slice(1)], ['github', 'other.example', ...identity.slice(2)],
      ['github', 'github.com', 'org', 'other', 123], ['github', 'github.com', 'org', 'repo', 456]]) {
      expect(await observePrCi(cwd, key, head, true)).toBe(0);
    }
    expect(await observe()).toBe(180_000);
  });
});
