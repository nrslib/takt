import * as fs from 'node:fs';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, rmdir, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanupOrphanedClone, saveCloneMeta } from '../infra/task/clone.js';
import { getCloneMetaPath, saveGeneratedCloneMeta } from '../infra/task/clone-meta.js';
import { assertCentralWorktreeOwnership } from '../infra/task/centralWorktreeOwnership.js';

vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs')>();
  return { ...original, linkSync: vi.fn(original.linkSync), writeFileSync: vi.fn(original.writeFileSync) };
});

const temporaryDirectories = new Set<string>();

beforeEach(async () => {
  vi.clearAllMocks();
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  vi.mocked(fs.linkSync).mockImplementation(actual.linkSync);
  vi.mocked(fs.writeFileSync).mockImplementation(actual.writeFileSync);
});

async function createTemporaryDirectory(prefix: string): Promise<string> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  temporaryDirectories.add(directory);
  return directory;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all([...temporaryDirectories].map((directory) => rm(directory, { recursive: true, force: true })));
  temporaryDirectories.clear();
});

describe('generated clone metadata publication', () => {
  it.each(['default', 'central'] as const)('publishes complete metadata without replacing an owner in %s storage', async (storage) => {
    const root = await createTemporaryDirectory('takt-clone-publication-');
    const project = join(root, 'project');
    const directory = storage === 'central' ? join(root, 'state', 'clone-meta') : undefined;
    const branch = 'takt/1465/fix-login-bug';
    const clonePath = join(root, 'first-clone');
    const filePath = getCloneMetaPath(project, branch, directory);

    expect(saveGeneratedCloneMeta(project, branch, clonePath, directory)).toBe(true);
    const first = fs.readFileSync(filePath, 'utf8');
    expect(JSON.parse(first)).toEqual({ branch, clonePath });
    expect(fs.statSync(filePath).mode & 0o777).toBe(storage === 'central' ? 0o600 : 0o644);
    expect(fs.statSync(dirname(filePath)).mode & 0o777).toBe(storage === 'central' ? 0o700 : 0o755);
    expect(saveGeneratedCloneMeta(project, branch, join(root, 'second-clone'), directory)).toBe(false);
    expect(fs.readFileSync(filePath, 'utf8')).toBe(first);
    expect(fs.readdirSync(dirname(filePath))).toEqual([basename(filePath)]);

    saveCloneMeta(project, branch, join(root, 'explicit-clone'), directory);
    expect(JSON.parse(fs.readFileSync(filePath, 'utf8'))).toEqual({ branch, clonePath: join(root, 'explicit-clone') });
  });

  it.each(['EACCES', 'EIO'])('propagates publication %s and removes only its temporary file', async (code) => {
    const root = await createTemporaryDirectory('takt-clone-publication-error-');
    const branch = 'takt/1465/fix-login-bug';
    const failure = Object.assign(new Error('publication failed'), { code });
    vi.spyOn(fs, 'linkSync').mockImplementation(() => { throw failure; });

    expect(() => saveGeneratedCloneMeta(root, branch, join(root, 'clone'))).toThrow(failure);

    expect(fs.readdirSync(join(root, '.takt', 'clone-meta'))).toEqual([]);
  });

  it('does not classify an EEXIST while writing the temporary file as an ownership conflict', async () => {
    const root = await createTemporaryDirectory('takt-clone-write-error-');
    const failure = Object.assign(new Error('temporary file exists'), { code: 'EEXIST' });
    vi.spyOn(fs, 'writeFileSync').mockImplementation(() => { throw failure; });
    const publish = vi.spyOn(fs, 'linkSync');

    expect(() => saveGeneratedCloneMeta(root, 'takt/1465/fix-login-bug', join(root, 'clone'))).toThrow(failure);
    expect(publish).not.toHaveBeenCalled();
  });
});

describe('central clone metadata cleanup', () => {
  describe.each(['directory link', 'drive-letter case'])('project identity via %s', (alias) => {
    it.skipIf(alias === 'drive-letter case' && process.platform !== 'win32')('refuses ownership of the project as a central worktree', async () => {
      const root = await createTemporaryDirectory('takt-central-project-identity-');
      const project = join(root, 'project');
      const config = join(root, 'config');
      const stateId = 'project-state';
      const branch = 'takt/task';
      const metadataDirectory = join(config, 'state', 'projects', stateId, 'worktree-metadata');
      await mkdir(project);

      let projectDirectory = project;
      let worktreePath = project;
      if (alias === 'directory link') {
        projectDirectory = join(root, 'project-alias');
        await symlink(project, projectDirectory, 'junction');
      } else {
        expect(project).toMatch(/^[A-Za-z]:/u);
        const drive = project.charAt(0);
        const alternate = drive === drive.toUpperCase() ? drive.toLowerCase() : drive.toUpperCase();
        worktreePath = `${alternate}${project.slice(1)}`;
      }
      saveCloneMeta(projectDirectory, branch, worktreePath, metadataDirectory);

      expect(() => assertCentralWorktreeOwnership(projectDirectory, config, stateId, {
        branch, worktree: projectDirectory, worktreePath,
      })).toThrow('Refusing to use the project directory as a task worktree');
    });
  });

  it('accepts a separate central worktree inside the configured project root', async () => {
    const root = await createTemporaryDirectory('takt-central-distinct-worktree-');
    const project = join(root, 'project');
    const worktreePath = join(project, 'task');
    const config = join(root, 'config');
    const stateId = 'project-state';
    const branch = 'takt/task';
    const metadataDirectory = join(config, 'state', 'projects', stateId, 'worktree-metadata');
    await mkdir(worktreePath, { recursive: true });
    saveCloneMeta(project, branch, worktreePath, metadataDirectory);

    expect(assertCentralWorktreeOwnership(project, config, stateId, {
      branch, worktree: project, worktreePath,
    })).toEqual({ branch, worktreePath, metadataDirectory });
  });

  it('removes the clone and metadata from their central state roots', async () => {
    const root = await createTemporaryDirectory('takt-clone-central-');
    const projectDirectory = join(root, 'project');
    const worktreeBaseDirectory = join(root, 'worktrees');
    const metadataDirectory = join(root, 'state', 'worktree-metadata');
    const clonePath = join(worktreeBaseDirectory, 'task-clone');
    await mkdir(clonePath, { recursive: true });

    saveCloneMeta(projectDirectory, 'takt/task', clonePath, metadataDirectory);
    cleanupOrphanedClone(projectDirectory, 'takt/task', {
      worktreeBaseDirectory,
      metadataDirectory,
    });

    expect(existsSync(clonePath)).toBe(false);
    expect(existsSync(join(metadataDirectory, 'takt--task.json'))).toBe(false);
  });

  it('refuses to remove the worktree root when metadata points at that root', async () => {
    const root = await createTemporaryDirectory('takt-clone-central-root-');
    const projectDirectory = join(root, 'project');
    const worktreeBaseDirectory = join(root, 'worktrees');
    const metadataDirectory = join(root, 'state', 'worktree-metadata');
    await mkdir(worktreeBaseDirectory, { recursive: true });

    saveCloneMeta(projectDirectory, 'takt/root', worktreeBaseDirectory, metadataDirectory);
    cleanupOrphanedClone(projectDirectory, 'takt/root', {
      worktreeBaseDirectory,
      metadataDirectory,
    });

    expect(existsSync(worktreeBaseDirectory)).toBe(true);
    expect(existsSync(join(metadataDirectory, 'takt--root.json'))).toBe(true);
  });

  it.runIf(process.platform !== 'win32')('clears stale metadata for a symlink cycle under the worktree root', async () => {
    const root = await createTemporaryDirectory('takt-clone-central-cycle-');
    const projectDirectory = join(root, 'project');
    const worktreeBaseDirectory = join(root, 'worktrees');
    const metadataDirectory = join(root, 'metadata');
    const clonePath = join(worktreeBaseDirectory, 'cycle');
    const branch = 'takt/cycle';
    await mkdir(worktreeBaseDirectory);
    await symlink(clonePath, clonePath);
    saveCloneMeta(projectDirectory, branch, clonePath, metadataDirectory);

    expect(() => cleanupOrphanedClone(projectDirectory, branch, {
      worktreeBaseDirectory, metadataDirectory, throwOnError: true,
    })).not.toThrow();
    expect(existsSync(getCloneMetaPath(projectDirectory, branch, metadataDirectory))).toBe(false);
    expect(fs.lstatSync(clonePath).isSymbolicLink()).toBe(true);
  });

  it.each(['ELOOP', 'EACCES', 'EPERM'])('clears only stale metadata when clone realpath fails with %s', async (code) => {
    const root = await createTemporaryDirectory('takt-clone-central-inaccessible-');
    const projectDirectory = join(root, 'project');
    const worktreeBaseDirectory = join(root, 'worktrees');
    const metadataDirectory = join(root, 'metadata');
    const branch = 'takt/inaccessible';
    const clonePath = join(worktreeBaseDirectory, 'clone');
    const options = { worktreeBaseDirectory, metadataDirectory, throwOnError: true };
    const metadata = getCloneMetaPath(projectDirectory, branch, metadataDirectory);
    const failure = Object.assign(new Error('realpath failed'), { code });
    await mkdir(clonePath, { recursive: true });
    saveCloneMeta(projectDirectory, branch, clonePath, metadataDirectory);

    const realpath = vi.spyOn(fs.realpathSync, 'native');
    const failCloneLookup = () => realpath
      .mockImplementationOnce(() => worktreeBaseDirectory)
      .mockImplementationOnce(() => { throw failure; });

    failCloneLookup();
    expect(() => cleanupOrphanedClone(projectDirectory, branch, options))
      .toThrow('Refusing to remove clone outside of clone base directory');
    expect(existsSync(clonePath)).toBe(true);
    expect(existsSync(metadata)).toBe(true);

    await rmdir(clonePath);
    failCloneLookup();
    expect(() => cleanupOrphanedClone(projectDirectory, branch, options)).not.toThrow();
    expect(existsSync(metadata)).toBe(false);
  });

  it.each(['EACCES', 'EPERM'])('retains metadata when a clone under an aliased base is inaccessible with %s', async (code) => {
    const root = await createTemporaryDirectory('takt-clone-central-denied-');
    const projectDirectory = join(root, 'project');
    const realBase = join(root, 'worktrees');
    const worktreeBaseDirectory = join(root, 'alias');
    const metadataDirectory = join(root, 'metadata');
    const branch = 'takt/denied';
    const clonePath = join(worktreeBaseDirectory, 'clone');
    const realClone = join(realBase, 'clone');
    const failure = Object.assign(new Error('permission denied'), { code });
    await mkdir(realClone, { recursive: true });
    await symlink(realBase, worktreeBaseDirectory, 'junction');
    saveCloneMeta(projectDirectory, branch, clonePath, metadataDirectory);

    const originalExists = fs.existsSync;
    vi.spyOn(fs.realpathSync, 'native')
      .mockImplementationOnce(() => realBase)
      .mockImplementationOnce(() => { throw failure; });
    vi.spyOn(fs, 'existsSync').mockImplementation((target) => target !== clonePath && originalExists(target));
    const stat = vi.spyOn(fs, 'statSync').mockImplementationOnce(() => { throw failure; });

    expect(() => cleanupOrphanedClone(projectDirectory, branch, {
      worktreeBaseDirectory, metadataDirectory, throwOnError: true,
    })).toThrow('Refusing to remove clone outside of clone base directory');
    expect(stat).toHaveBeenCalledWith(clonePath);
    expect(existsSync(realClone)).toBe(true);
    expect(existsSync(getCloneMetaPath(projectDirectory, branch, metadataDirectory))).toBe(true);
  });

  describe.each(['directory link', 'drive-letter case'])('canonical alias via %s', (alias) => {
    it.skipIf(alias === 'drive-letter case' && process.platform !== 'win32')('refuses to remove the worktree root', async () => {
      const root = await createTemporaryDirectory('takt-clone-central-alias-');
      const projectDirectory = join(root, 'project');
      const worktreeBaseDirectory = join(root, 'worktrees');
      const metadataDirectory = join(root, 'state', 'worktree-metadata');
      await mkdir(worktreeBaseDirectory, { recursive: true });

      let clonePath = join(root, 'alias');
      if (alias === 'directory link') {
        await symlink(worktreeBaseDirectory, clonePath, 'junction');
      } else {
        expect(worktreeBaseDirectory).toMatch(/^[A-Za-z]:/u);
        const drive = worktreeBaseDirectory.charAt(0);
        const alternate = drive === drive.toUpperCase() ? drive.toLowerCase() : drive.toUpperCase();
        clonePath = `${alternate}${worktreeBaseDirectory.slice(1)}`;
      }

      saveCloneMeta(projectDirectory, 'takt/alias', clonePath, metadataDirectory);
      expect(() => cleanupOrphanedClone(projectDirectory, 'takt/alias', {
        worktreeBaseDirectory,
        metadataDirectory,
        throwOnError: true,
      })).toThrow('Refusing to remove clone outside of clone base directory');
      expect(existsSync(clonePath)).toBe(true);
      expect(existsSync(join(metadataDirectory, 'takt--alias.json'))).toBe(true);
    });
  });
});
