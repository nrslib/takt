import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  assertPathSegmentsAreSafe,
  inspectSafePathSegments,
  isPathInside,
  isRealPathInside,
  realpathNative,
  type BoundaryViolation,
} from '../shared/utils/index.js';

function buildTestError(violation: BoundaryViolation, segmentPath: string): Error {
  return new Error(`${violation}: ${segmentPath}`);
}

describe('assertPathSegmentsAreSafe', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'takt-pathBoundary-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('should return stats for a safe file path', () => {
    const filePath = join(tmpDir, 'safe.txt');
    writeFileSync(filePath, 'content');

    const stats = assertPathSegmentsAreSafe(tmpDir, filePath, buildTestError);

    expect(stats).not.toBeNull();
    expect(stats?.isFile()).toBe(true);
  });

  it('should return null when target does not exist', () => {
    const stats = assertPathSegmentsAreSafe(tmpDir, join(tmpDir, 'missing.txt'), buildTestError);

    expect(stats).toBeNull();
  });

  it('should throw "outside" for path traversal', () => {
    expect(() =>
      assertPathSegmentsAreSafe(tmpDir, join(tmpDir, '..', 'outside.txt'), buildTestError)
    ).toThrow('outside');
  });

  it('should throw "symlink" when a segment is a symbolic link', () => {
    const realDir = join(tmpDir, 'real');
    mkdirSync(realDir);
    writeFileSync(join(realDir, 'target.txt'), 'content');
    const linkDir = join(tmpDir, 'linked');
    symlinkSync(realDir, linkDir);

    expect(() =>
      assertPathSegmentsAreSafe(tmpDir, join(linkDir, 'target.txt'), buildTestError)
    ).toThrow('symlink');
  });

  it('should throw "symlink" when the final segment is a symbolic link', () => {
    const target = join(tmpDir, 'real.txt');
    writeFileSync(target, 'content');
    const link = join(tmpDir, 'link.txt');
    symlinkSync(target, link);

    expect(() =>
      assertPathSegmentsAreSafe(tmpDir, link, buildTestError)
    ).toThrow('symlink');
  });

  it('should throw "not_directory" when an intermediate segment is not a directory', () => {
    const filePath = join(tmpDir, 'file.txt');
    writeFileSync(filePath, 'content');

    expect(() =>
      assertPathSegmentsAreSafe(tmpDir, join(filePath, 'child.txt'), buildTestError)
    ).toThrow('not_directory');
  });

  it('should reject same path when rejectSamePath is true', () => {
    expect(() =>
      assertPathSegmentsAreSafe(tmpDir, tmpDir, buildTestError, { rejectSamePath: true })
    ).toThrow('outside');
  });

  it('should allow same path when rejectSamePath is not set', () => {
    const stats = assertPathSegmentsAreSafe(tmpDir, tmpDir, buildTestError);

    expect(stats).toBeNull();
  });

  it('should return directory stats for a valid subdirectory', () => {
    const subDir = join(tmpDir, 'subdir');
    mkdirSync(subDir);

    const stats = assertPathSegmentsAreSafe(tmpDir, subDir, buildTestError);

    expect(stats).not.toBeNull();
    expect(stats?.isDirectory()).toBe(true);
  });

  it('should return non-symlink stats after passing all checks', () => {
    const nested = join(tmpDir, 'a', 'b');
    mkdirSync(join(tmpDir, 'a'));
    mkdirSync(nested);
    const filePath = join(nested, 'file.txt');
    writeFileSync(filePath, 'content');

    const stats = assertPathSegmentsAreSafe(tmpDir, filePath, buildTestError);

    expect(stats).not.toBeNull();
    expect(stats?.isSymbolicLink()).toBe(false);
    expect(stats?.isFile()).toBe(true);
  });

  it('inspectSafePathSegments rejects an intermediate symlink even when it points inside rootDir', () => {
    const innerRealDir = join(tmpDir, 'inner-real');
    mkdirSync(innerRealDir);
    writeFileSync(join(innerRealDir, 'child.txt'), 'content');
    const innerLink = join(tmpDir, 'inner-link');
    symlinkSync(innerRealDir, innerLink);

    expect(() =>
      inspectSafePathSegments(tmpDir, join(innerLink, 'child.txt'), buildTestError)
    ).toThrow('symlink');
  });
});

describe('isPathInside and isRealPathInside boundary contracts', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'takt-pathBoundary-real-'));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it.runIf(process.platform !== 'win32')('treats direct child under POSIX root "/" as inside', () => {
    expect(isPathInside('/', '/foo')).toBe(true);
  });

  it.runIf(process.platform !== 'win32')('allows POSIX paths containing non-NUL control characters in real boundary checks', () => {
    const belRoot = join(tmpDir, 'unsafe\u0007project');
    const belChild = join(belRoot, '.takt');
    mkdirSync(belChild, { recursive: true });

    expect(isPathInside(belRoot, belChild)).toBe(true);
    expect(isRealPathInside(belRoot, belChild)).toBe(true);

    const lfRoot = join(tmpDir, 'line\nbreak');
    const lfChild = join(lfRoot, 'sub');
    mkdirSync(lfChild, { recursive: true });

    expect(isPathInside(lfRoot, lfChild)).toBe(true);
    expect(isRealPathInside(lfRoot, lfChild)).toBe(true);
  });

  it('realpathNative uses fs.realpathSync.native when available', () => {
    const spy = vi.spyOn(realpathSync, 'native');
    try {
      const resolved = realpathNative(tmpDir);
      expect(spy).toHaveBeenCalledWith(tmpDir);
      expect(resolved).toBe(realpathSync.native(tmpDir));
    } finally {
      spy.mockRestore();
    }
  });

  it.runIf(process.platform !== 'win32')('returns false for a symbolic link cycle', () => {
    const cycle = join(tmpDir, 'cycle');
    symlinkSync(cycle, cycle);

    expect(() => realpathSync.native(cycle)).toThrow(expect.objectContaining({ code: 'ELOOP' }));
    expect(isRealPathInside(tmpDir, cycle)).toBe(false);
  });

  it.each(['ELOOP', 'EACCES', 'EPERM'])('returns false when the candidate realpath fails with %s', (code) => {
    const failure = Object.assign(new Error('realpath failed'), { code });
    const realpath = vi.spyOn(realpathSync, 'native')
      .mockImplementationOnce(() => tmpDir)
      .mockImplementationOnce(() => { throw failure; });
    try {
      expect(isRealPathInside(tmpDir, join(tmpDir, 'clone'))).toBe(false);
    } finally {
      realpath.mockRestore();
    }
  });

  it('rejects a non-existent path whose existing ancestor is a symlink escaping root', () => {
    const rootDir = join(tmpDir, 'root');
    const outsideDir = join(tmpDir, 'outside');
    mkdirSync(rootDir);
    mkdirSync(outsideDir);
    const escapingLink = join(rootDir, 'escape-link');
    symlinkSync(outsideDir, escapingLink);

    expect(isRealPathInside(rootDir, join(escapingLink, 'missing-child.txt'))).toBe(false);
  });

  it.runIf(process.platform === 'win32')(
    'rejects distinct-case NTFS directory while allowing normal case-insensitive directory',
    (ctx) => {
      const csParent = join(tmpDir, 'cs');
      mkdirSync(csParent);

      const fsutilResult = spawnSync(
        'fsutil.exe',
        ['file', 'setCaseSensitiveInfo', csParent, 'enable'],
        { encoding: 'utf8' },
      );

      if (fsutilResult.error !== undefined || fsutilResult.status !== 0) {
        const detail = fsutilResult.error?.message
          ?? `${fsutilResult.stdout ?? ''}${fsutilResult.stderr ?? ''}`.trim();
        if (process.env.CI === 'true' || process.env.TAKT_REQUIRE_WINDOWS_CS_TEST === '1') {
          throw new Error(`Windows case-sensitive NTFS test gate failed (fsutil): ${detail}`);
        }
        ctx.skip(`fsutil setCaseSensitiveInfo unavailable in local Windows environment: ${detail}`);
        return;
      }

      const upperRepo = join(csParent, 'Repo');
      const lowerRepo = join(csParent, 'repo');
      mkdirSync(upperRepo);
      mkdirSync(lowerRepo);
      const secretFile = join(lowerRepo, 'secret.txt');
      writeFileSync(secretFile, 'top-secret');

      const realUpper = realpathSync.native(upperRepo);
      const realLowerSecret = realpathSync.native(secretFile);
      expect(realUpper).not.toBe(realpathSync.native(lowerRepo));
      expect(isRealPathInside(upperRepo, lowerRepo)).toBe(false);
      expect(isRealPathInside(upperRepo, secretFile)).toBe(false);
      expect(realLowerSecret.endsWith('\\repo\\secret.txt')).toBe(true);

      const normalParent = join(tmpDir, 'normal');
      const normalUpper = join(normalParent, 'Repo');
      mkdirSync(normalUpper, { recursive: true });
      const normalLowerQuery = join(normalParent, 'repo');
      expect(isRealPathInside(normalUpper, normalLowerQuery)).toBe(true);
    },
  );
});
