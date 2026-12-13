import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withWorkspaceEpicLock } from '../infra/epics/lock.js';
import { epicId, epicWorkspaceId } from './helpers/epic-fixtures.js';
import { deferred } from './helpers/daemon-turn.js';

let root: string;
let configDirectory: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'takt-epic-lock-'));
  configDirectory = join(root, 'repository', '.takt');
  await mkdir(configDirectory, { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('workspace Epic lock with real files', () => {
  it.skipIf(process.platform !== 'darwin')('accepts the macOS filesystem root alias before creating the workspace', async () => {
    const aliasRoot = await mkdtemp('/var/tmp/takt-epic-lock-');
    try {
      expect(await withWorkspaceEpicLock(join(aliasRoot, '.takt'), epicWorkspaceId, async () => 'saved')).toBe('saved');
    } finally {
      await rm(aliasRoot, { recursive: true, force: true });
    }
  });

  it.each(['same path', 'trusted root alias'] as const)('serializes complete actions through the %s', async (pathKind) => {
    let otherConfigDirectory = configDirectory;
    if (pathKind === 'trusted root alias') {
      const alias = join(root, 'alias');
      await symlink(join(root, 'repository'), alias, process.platform === 'win32' ? 'junction' : 'dir');
      otherConfigDirectory = join(alias, '.takt');
    }
    const counter = join(configDirectory, 'counter');
    await writeFile(counter, '0');
    let active = 0;
    let maximumActive = 0;
    const increment = async () => {
      active++;
      maximumActive = Math.max(maximumActive, active);
      try {
        const value = Number(await readFile(counter, 'utf8')) + 1;
        await setImmediate();
        await writeFile(counter, String(value));
        return value;
      } finally {
        active--;
      }
    };

    const pending = [configDirectory, otherConfigDirectory, configDirectory]
      .map((directory) => withWorkspaceEpicLock(directory, epicWorkspaceId, increment));
    const results = await Promise.allSettled(pending);

    expect(results).toEqual(expect.arrayContaining([1, 2, 3].map((value) => ({ status: 'fulfilled', value }))));
    expect(maximumActive).toBe(1);
    expect(await readFile(counter, 'utf8')).toBe('3');
  });

  it('allows another workspace to finish while the first workspace is locked', async () => {
    const started = deferred<void>();
    const complete = deferred<void>();
    let firstFinished = false;
    const first = withWorkspaceEpicLock(configDirectory, epicWorkspaceId, async () => {
      started.resolve();
      await complete.promise;
      firstFinished = true;
    });
    let other: Promise<PromiseSettledResult<string>[]> | undefined;
    try {
      await Promise.race([started.promise, first]);
      const action = vi.fn(async () => 'other saved');
      other = Promise.allSettled([withWorkspaceEpicLock(configDirectory, epicId, action)]);
      await vi.waitFor(() => expect(action).toHaveBeenCalledOnce());
      expect(await other).toEqual([{ status: 'fulfilled', value: 'other saved' }]);
      expect(firstFinished).toBe(false);
    } finally {
      complete.resolve();
      await first;
      await other;
    }
  });

  it('propagates an action failure and releases the workspace for a later action', async () => {
    const failure = new Error('Cannot save revision');
    await expect(withWorkspaceEpicLock(configDirectory, epicWorkspaceId, async () => { throw failure; }))
      .rejects.toBe(failure);
    expect(await withWorkspaceEpicLock(configDirectory, epicWorkspaceId, async () => 'retried')).toBe('retried');
  });

  it.each(['.takt', 'workspaces', 'workspace'] as const)('rejects a symlink at %s before starting the action', async (component) => {
    const outside = join(root, 'outside');
    await mkdir(outside);
    const outsideMode = (await stat(outside)).mode;
    const path = component === '.takt' ? configDirectory
      : component === 'workspaces' ? join(configDirectory, 'workspaces')
        : join(configDirectory, 'workspaces', epicWorkspaceId);
    await rm(configDirectory, { recursive: true });
    await mkdir(join(path, '..'), { recursive: true });
    await symlink(outside, path, process.platform === 'win32' ? 'junction' : 'dir');
    const action = vi.fn(async () => undefined);

    await expect(withWorkspaceEpicLock(configDirectory, epicWorkspaceId, action)).rejects.toThrow();

    expect(action).not.toHaveBeenCalled();
    expect(await readdir(outside)).toEqual([]);
    expect((await stat(outside)).mode).toBe(outsideMode);
  });

  it.each(['workspaces', 'workspace'] as const)('rejects a regular file at %s before starting the action', async (component) => {
    const path = component === 'workspaces' ? join(configDirectory, 'workspaces')
      : join(configDirectory, 'workspaces', epicWorkspaceId);
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, 'keep');
    const action = vi.fn(async () => undefined);

    await expect(withWorkspaceEpicLock(configDirectory, epicWorkspaceId, action)).rejects.toThrow();

    expect(action).not.toHaveBeenCalled();
    expect(await readFile(path, 'utf8')).toBe('keep');
  });

  it('rejects a configuration alias without a .takt trust boundary', async () => {
    const outside = join(root, 'outside');
    const alias = join(root, 'configuration-alias');
    await mkdir(outside);
    await symlink(outside, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const action = vi.fn(async () => undefined);

    await expect(withWorkspaceEpicLock(alias, epicWorkspaceId, action)).rejects.toThrow();

    expect(action).not.toHaveBeenCalled();
    expect(await readdir(outside)).toEqual([]);
  });

  it.skipIf(process.platform === 'win32').each(['new', 'existing'] as const)(
    'keeps the %s workspace directory private', async (directoryKind) => {
      const workspace = join(configDirectory, 'workspaces', epicWorkspaceId);
      if (directoryKind === 'existing') {
        await mkdir(workspace, { recursive: true });
        await chmod(workspace, 0o755);
      }

      await withWorkspaceEpicLock(configDirectory, epicWorkspaceId, async () => {
        expect((await stat(workspace)).mode & 0o777).toBe(0o700);
      });

      expect((await stat(workspace)).mode & 0o777).toBe(0o700);
    },
  );
});
