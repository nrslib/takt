import { describe, expect, it } from 'vitest';
import {
  canonicalizePathWithExistingAncestor,
  isCanonicalPathInside,
  isSameCanonicalPath,
  parseCanonicalPath,
} from '../shared/utils/pathBoundary.js';

function createEnoentError(targetPath: string): NodeJS.ErrnoException {
  const error = new Error(`ENOENT: no such file or directory, realpath '${targetPath}'`) as NodeJS.ErrnoException;
  error.code = 'ENOENT';
  return error;
}

describe('canonical path boundary (Windows win32)', () => {
  it.each([
    { id: 'W-01', target: 'C:\\cs\\repo\\secret', root: 'C:\\cs\\Repo', expected: false, note: 'NTFS case-sensitive descendant mismatch' },
    { id: 'W-02', target: 'C:\\cs\\repo', root: 'C:\\cs\\Repo', expected: false, note: 'NTFS case-sensitive same-level mismatch' },
    { id: 'W-03', target: 'C:\\CS\\Repo\\sub', root: 'C:\\cs\\Repo', expected: false, note: 'NTFS case-sensitive parent segment mismatch' },
    { id: 'W-04', target: 'c:\\cs\\Repo\\sub', root: 'C:\\cs\\Repo', expected: true, note: 'drive letter case normalization for descendant' },
    { id: 'W-05', target: 'c:\\cs\\Repo', root: 'C:\\cs\\Repo', expected: true, note: 'drive letter case normalization for same path' },
    { id: 'W-06', target: 'D:\\cs\\Repo', root: 'C:\\cs\\Repo', expected: false, note: 'different drive letter' },
    { id: 'W-07', target: 'C:\\foo', root: 'C:\\', expected: true, note: 'direct child under drive root' },
    { id: 'W-08', target: 'C:\\cs\\Repo-other', root: 'C:\\cs\\Repo', expected: false, note: 'sibling prefix mismatch' },
    { id: 'W-09', target: 'C:\\cs\\Repo\\..hidden', root: 'C:\\cs\\Repo', expected: true, note: 'legitimate segment starting with two dots' },
    { id: 'W-10', target: 'C:\\cs\\Repo\\..\\repo\\secret', root: 'C:\\cs\\Repo', expected: false, note: 'unnormalized dot-dot segment rejected' },
    { id: 'W-11', target: '\\\\?\\C:\\cs\\Repo\\sub', root: 'C:\\cs\\Repo', expected: true, note: 'extended-length drive prefix normalized' },
    { id: 'W-12', target: '\\\\?\\C:\\cs\\repo\\secret', root: 'C:\\cs\\Repo', expected: false, note: 'extended-length drive prefix with case mismatch rejected' },
    { id: 'W-13', target: '\\\\.\\C:\\cs\\Repo', root: 'C:\\cs\\Repo', expected: false, note: 'Win32 device namespace rejected' },
    { id: 'W-14', target: '\\\\?\\Volume{12345678-1234-1234-1234-1234567890ab}\\cs\\Repo', root: 'C:\\cs\\Repo', expected: false, note: 'volume GUID path rejected' },
    { id: 'W-15a', target: 'C:cs\\Repo', root: 'C:\\cs\\Repo', expected: false, note: 'drive-relative path rejected' },
    { id: 'W-15b', target: '\\cs\\Repo', root: 'C:\\cs\\Repo', expected: false, note: 'root-relative path rejected' },
    { id: 'W-16', target: '\\\\HOST\\Share\\Repo\\sub', root: '\\\\host\\share\\Repo', expected: true, note: 'UNC host and share case normalization' },
    { id: 'W-17', target: '\\\\host\\share\\repo\\secret', root: '\\\\host\\share\\Repo', expected: false, note: 'UNC path segments under share stay case-sensitive' },
    { id: 'W-18', target: '\\\\?\\UNC\\HOST\\Share\\Repo\\sub', root: '\\\\host\\share\\Repo', expected: true, note: 'extended-length UNC prefix normalized' },
    { id: 'W-19', target: '\\\\host\\b\\x', root: '\\\\host\\a', expected: false, note: 'different UNC share rejected' },
    { id: 'W-20a', target: 'C:\\cs\\Repo\\sub\n', root: 'C:\\cs\\Repo', expected: false, note: 'newline control character rejected' },
    { id: 'W-20b', target: 'C:\\cs\\Repo\0', root: 'C:\\cs\\Repo', expected: false, note: 'NUL character rejected' },
  ])('$id: $note', ({ target, root, expected }) => {
    expect(isCanonicalPathInside(target, root, 'win32')).toBe(expected);
  });

  it('normalizes drive letter and extended-length prefix without folding segment case in isSameCanonicalPath', () => {
    expect(isSameCanonicalPath('c:\\cs\\Repo', 'C:\\cs\\Repo', 'win32')).toBe(true);
    expect(isSameCanonicalPath('\\\\?\\C:\\cs\\Repo', 'C:\\cs\\Repo', 'win32')).toBe(true);
    expect(isSameCanonicalPath('\\\\HOST\\Share\\Repo', '\\\\host\\share\\Repo', 'win32')).toBe(true);
    expect(isSameCanonicalPath('C:\\cs\\repo', 'C:\\cs\\Repo', 'win32')).toBe(false);
    expect(isSameCanonicalPath('\\\\host\\share\\repo', '\\\\host\\share\\Repo', 'win32')).toBe(false);
  });
});

describe('canonical path boundary (POSIX)', () => {
  it.each([
    { id: 'P-01a', target: '/work/root', root: '/work/root', expected: true, note: 'same path' },
    { id: 'P-01b', target: '/foo', root: '/', expected: true, note: 'direct child under POSIX root' },
    { id: 'P-01c', target: '/work/root/..hidden', root: '/work/root', expected: true, note: 'child starting with two dots' },
    { id: 'P-01d', target: '/work/unsafe\x07project/.takt', root: '/work/unsafe\x07project', expected: true, note: 'non-NUL control character BEL in POSIX path' },
    { id: 'P-01e', target: '/work/line\nbreak/sub', root: '/work/line\nbreak', expected: true, note: 'non-NUL control character LF in POSIX path' },
    { id: 'P-02a', target: '/work/Root', root: '/work/root', expected: false, note: 'case mismatch on POSIX' },
    { id: 'P-02b', target: '/work/root-other', root: '/work/root', expected: false, note: 'sibling prefix mismatch' },
    { id: 'P-02c', target: '/work', root: '/work/root', expected: false, note: 'parent directory' },
    { id: 'P-02d', target: '/work/root\0/sub', root: '/work/root', expected: false, note: 'NUL character rejected on POSIX' },
  ])('$id: $note', ({ target, root, expected }) => {
    expect(isCanonicalPathInside(target, root, 'posix')).toBe(expected);
  });
});

describe('parseCanonicalPath contract', () => {
  it('returns ParsedCanonicalPath for valid canonical Windows and POSIX paths', () => {
    expect(parseCanonicalPath('c:\\cs\\Repo\\sub', 'win32')).toEqual({
      platform: 'win32',
      rootKey: 'C:',
      segments: ['cs', 'Repo', 'sub'],
    });
    expect(parseCanonicalPath('\\\\?\\UNC\\HOST\\Share\\Repo', 'win32')).toEqual({
      platform: 'win32',
      rootKey: '\\\\host\\share',
      segments: ['Repo'],
    });
    expect(parseCanonicalPath('/', 'posix')).toEqual({
      platform: 'posix',
      rootKey: '/',
      segments: [],
    });
  });

  it.each([
    { label: 'empty string', input: '', platform: 'win32' as const },
    { label: 'relative Windows path', input: 'cs\\Repo', platform: 'win32' as const },
    { label: 'drive-relative Windows path', input: 'C:cs\\Repo', platform: 'win32' as const },
    { label: 'root-relative Windows path', input: '\\cs\\Repo', platform: 'win32' as const },
    { label: 'Win32 device namespace', input: '\\\\.\\C:\\cs\\Repo', platform: 'win32' as const },
    { label: 'Volume GUID path', input: '\\\\?\\Volume{12345678-1234-1234-1234-1234567890ab}\\cs\\Repo', platform: 'win32' as const },
    { label: 'UNC without share', input: '\\\\host', platform: 'win32' as const },
    { label: 'unnormalized dot-dot segment', input: 'C:\\cs\\Repo\\..\\repo', platform: 'win32' as const },
    { label: 'NUL character', input: 'C:\\cs\\Repo\0', platform: 'win32' as const },
    { label: 'CR/LF control character', input: 'C:\\cs\\Repo\r\n', platform: 'win32' as const },
    { label: 'relative POSIX path', input: 'work/root', platform: 'posix' as const },
    { label: 'POSIX dot-dot segment', input: '/work/../etc', platform: 'posix' as const },
    { label: 'POSIX NUL character', input: '/work/root\0', platform: 'posix' as const },
  ])('returns null for invalid path: $label', ({ input, platform }) => {
    expect(parseCanonicalPath(input, platform)).toBeNull();
  });
});

describe('canonicalizePathWithExistingAncestor', () => {
  it('resolves longest existing ancestor and appends safe missing segments on win32', () => {
    const realpathNative = (targetPath: string): string => {
      if (targetPath === 'C:\\cs\\repo') return 'C:\\cs\\repo';
      if (targetPath === 'c:\\work\\repo') return 'C:\\Work\\Repo';
      throw createEnoentError(targetPath);
    };

    const csMissing = canonicalizePathWithExistingAncestor('C:\\cs\\repo\\missing\\leaf', {
      platform: 'win32',
      realpathNative,
    });
    expect(csMissing).toBe('C:\\cs\\repo\\missing\\leaf');
    expect(isCanonicalPathInside(csMissing!, 'C:\\cs\\Repo', 'win32')).toBe(false);

    const normalMissing = canonicalizePathWithExistingAncestor('c:\\work\\repo\\missing\\leaf', {
      platform: 'win32',
      realpathNative,
    });
    expect(normalMissing).toBe('C:\\Work\\Repo\\missing\\leaf');
    expect(isCanonicalPathInside(normalMissing!, 'C:\\Work\\Repo', 'win32')).toBe(true);
  });

  it('returns null when no ancestor exists', () => {
    const result = canonicalizePathWithExistingAncestor('Z:\\nonexistent\\dir', {
      platform: 'win32',
      realpathNative: (targetPath) => {
        throw createEnoentError(targetPath);
      },
    });

    expect(result).toBeNull();
  });

  it.each([
    { label: 'ADS colon in missing segment', target: 'C:\\cs\\Repo\\file.txt:stream' },
    { label: 'trailing dot in missing segment', target: 'C:\\cs\\Repo\\dir.' },
    { label: 'trailing space in missing segment', target: 'C:\\cs\\Repo\\dir ' },
    { label: 'reserved device name CON', target: 'C:\\cs\\Repo\\CON' },
    { label: 'reserved device name NUL with extension', target: 'C:\\cs\\Repo\\nul.txt' },
    { label: 'reserved device name PRN', target: 'C:\\cs\\Repo\\PRN' },
    { label: 'reserved device name AUX', target: 'C:\\cs\\Repo\\aux.log' },
    { label: 'reserved device name COM1', target: 'C:\\cs\\Repo\\COM1' },
    { label: 'reserved device name LPT9', target: 'C:\\cs\\Repo\\lpt9.dat' },
    { label: 'invalid char <', target: 'C:\\cs\\Repo\\bad<name' },
    { label: 'invalid char >', target: 'C:\\cs\\Repo\\bad>name' },
    { label: 'invalid char "', target: 'C:\\cs\\Repo\\bad"name' },
    { label: 'invalid char |', target: 'C:\\cs\\Repo\\bad|name' },
    { label: 'invalid char ?', target: 'C:\\cs\\Repo\\bad?name' },
    { label: 'invalid char *', target: 'C:\\cs\\Repo\\bad*name' },
  ])('rejects invalid non-existent trailing segment on win32: $label', ({ target }) => {
    const result = canonicalizePathWithExistingAncestor(target, {
      platform: 'win32',
      realpathNative: (targetPath) => {
        if (targetPath === 'C:\\cs\\Repo') return 'C:\\cs\\Repo';
        throw createEnoentError(targetPath);
      },
    });

    expect(result).toBeNull();
  });

  it('allows non-NUL control characters in POSIX paths and missing segments while rejecting NUL', () => {
    const realpathNative = (targetPath: string): string => {
      if (targetPath === '/work/unsafe\x07project') return '/work/unsafe\x07project';
      if (targetPath === '/work/line\nbreak') return '/work/line\nbreak';
      throw createEnoentError(targetPath);
    };

    const belChild = canonicalizePathWithExistingAncestor('/work/unsafe\x07project/.takt/make\x07child', {
      platform: 'posix',
      realpathNative,
    });
    expect(belChild).toBe('/work/unsafe\x07project/.takt/make\x07child');
    expect(isCanonicalPathInside(belChild!, '/work/unsafe\x07project', 'posix')).toBe(true);

    const lfChild = canonicalizePathWithExistingAncestor('/work/line\nbreak/sub\ndir', {
      platform: 'posix',
      realpathNative,
    });
    expect(lfChild).toBe('/work/line\nbreak/sub\ndir');
    expect(isCanonicalPathInside(lfChild!, '/work/line\nbreak', 'posix')).toBe(true);

    expect(canonicalizePathWithExistingAncestor('/work/unsafe\x07project/bad\0child', {
      platform: 'posix',
      realpathNative,
    })).toBeNull();
  });
});
