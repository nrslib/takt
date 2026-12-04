import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { isPathAllowedByMcpRoot } from '../features/mcp/operations.js';
import * as pathBoundary from '../shared/utils/pathBoundary.js';
import {
  McpPathScopeError,
  createMcpPathScope,
  type McpPathScopeViolationReason,
} from '../features/mcp/scope/pathScope.js';

function createEnoentError(targetPath: string): NodeJS.ErrnoException {
  const error = new Error(`ENOENT: no such file or directory, realpath '${targetPath}'`) as NodeJS.ErrnoException;
  error.code = 'ENOENT';
  return error;
}

describe('MCP single-gate path scope', () => {
  it.each(['lexical path', 'native path'])('rejects cwd when its %s resolves outside the root', (outside) => {
    const root = '/mock/project';
    const cwd = `${root}/alias/../..`;
    const scope = createMcpPathScope(root, {
      platform: 'posix',
      realpathNative: (targetPath) => {
        if (targetPath === root) return root;
        const native = targetPath === cwd;
        return native === (outside === 'native path') ? '/mock' : root;
      },
    });

    expect(() => scope.assertCwdAllowed(cwd)).toThrow(McpPathScopeError);
  });

  it('returns false for a missing target', () => {
    const root = '/mock/project';
    const scope = createMcpPathScope(root, {
      platform: 'posix',
      realpathNative: (targetPath) => {
        if (targetPath === root) return root;
        throw createEnoentError(targetPath);
      },
    });

    expect(scope.isPathInside(`${root}/missing`)).toBe(false);
  });

  it.each(['EACCES', 'EIO'])('propagates %s when resolving a target', (code) => {
    const root = '/mock/project';
    const failure = Object.assign(new Error('realpath failed'), { code });
    const scope = createMcpPathScope(root, {
      platform: 'posix',
      realpathNative: (targetPath) => {
        if (targetPath === root) return root;
        throw failure;
      },
    });

    expect(() => scope.isPathInside(`${root}/target`)).toThrow(failure);
  });

  it.each(['root', 'target'])('propagates a %s realpath error through the operation boundary', (location) => {
    const root = resolve('mock-project');
    const target = resolve(root, 'target');
    const failure = Object.assign(new Error('realpath failed'), { code: 'EACCES' });
    const realpath = vi.spyOn(pathBoundary, 'realpathNative').mockImplementation((targetPath) => {
      if (location === 'target' && targetPath === root) return root;
      throw failure;
    });

    try {
      expect(() => isPathAllowedByMcpRoot(target, root)).toThrow(failure);
    } finally {
      realpath.mockRestore();
    }
  });

  it('allows normal Windows case-insensitive paths whose realpathNative converges to the allowed root', () => {
    const realpathNative = vi.fn((targetPath: string): string => {
      if (targetPath === 'C:\\Work\\Repo') return 'C:\\Work\\Repo';
      if (targetPath === 'c:\\work\\repo\\sub') return 'C:\\Work\\Repo\\sub';
      throw createEnoentError(targetPath);
    });

    const scope = createMcpPathScope('C:\\Work\\Repo', {
      platform: 'win32',
      realpathNative,
    });

    expect(scope.allowedRoot).toBe('C:\\Work\\Repo');
    expect(scope.isPathInside('c:\\work\\repo\\sub')).toBe(true);
    expect(scope.assertCwdAllowed('c:\\work\\repo\\sub')).toBe('C:\\Work\\Repo\\sub');
  });

  it('rejects NTFS case-sensitive distinct directory with outside_root diagnostic reason', () => {
    const realpathNative = vi.fn((targetPath: string): string => {
      if (targetPath === 'C:\\cs\\Repo') return 'C:\\cs\\Repo';
      if (targetPath === 'C:\\cs\\repo\\secret') return 'C:\\cs\\repo\\secret';
      throw createEnoentError(targetPath);
    });

    const scope = createMcpPathScope('C:\\cs\\Repo', {
      platform: 'win32',
      realpathNative,
    });

    expect(scope.isPathInside('C:\\cs\\repo\\secret')).toBe(false);

    let caught: unknown;
    try {
      scope.assertCwdAllowed('C:\\cs\\repo\\secret');
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(McpPathScopeError);
    expect((caught as McpPathScopeError).reason).toBe('outside_root');
    expect((caught as McpPathScopeError).message).toMatch(/outside the allowed project root/i);
  });

  it('distinguishes invalid_path and not_found diagnostic error reasons', () => {
    const realpathNative = vi.fn((targetPath: string): string => {
      if (targetPath === 'C:\\cs\\Repo') return 'C:\\cs\\Repo';
      throw createEnoentError(targetPath);
    });

    const scope = createMcpPathScope('C:\\cs\\Repo', {
      platform: 'win32',
      realpathNative,
    });

    const expectReason = (fn: () => unknown, expectedReason: McpPathScopeViolationReason): void => {
      let caught: unknown;
      try {
        fn();
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(McpPathScopeError);
      expect((caught as McpPathScopeError).reason).toBe(expectedReason);
    };

    expectReason(() => scope.assertCwdAllowed('\\\\.\\C:\\cs\\Repo'), 'invalid_path');
    expectReason(() => scope.assertCwdAllowed('C:\\cs\\Repo\n'), 'invalid_path');
    expectReason(() => scope.assertCwdAllowed('C:\\cs\\Repo\0'), 'invalid_path');
    expectReason(() => scope.assertCwdAllowed('C:\\cs\\Repo\\missing'), 'not_found');
    expectReason(() => createMcpPathScope('C:\\missing\\root', { platform: 'win32', realpathNative }), 'not_found');
  });

  it('evaluates non-existent workspace member via longest existing ancestor and rejects unsafe trailing segments', () => {
    const realpathNative = vi.fn((targetPath: string): string => {
      if (targetPath === 'C:\\cs\\Repo') return 'C:\\cs\\Repo';
      if (targetPath === 'C:\\cs\\repo') return 'C:\\cs\\repo';
      throw createEnoentError(targetPath);
    });

    const scope = createMcpPathScope('C:\\cs\\Repo', {
      platform: 'win32',
      realpathNative,
    });

    expect(scope.isPathWithExistingAncestorInside('C:\\cs\\repo\\missing')).toBe(false);
    expect(scope.isPathWithExistingAncestorInside('C:\\cs\\Repo\\new-dir')).toBe(true);
    expect(scope.isPathWithExistingAncestorInside('C:\\cs\\Repo\\file.txt:stream')).toBe(false);
    expect(scope.isPathWithExistingAncestorInside('C:\\cs\\Repo\\CON')).toBe(false);
  });

  it('compares canonical path equality without folding segment case', () => {
    const scope = createMcpPathScope('C:\\cs\\Repo', {
      platform: 'win32',
      realpathNative: (targetPath) => targetPath,
    });

    expect(scope.isSamePath('c:\\cs\\Repo', 'C:\\cs\\Repo')).toBe(true);
    expect(scope.isSamePath('\\\\?\\C:\\cs\\Repo', 'C:\\cs\\Repo')).toBe(true);
    expect(scope.isSamePath('C:\\cs\\repo', 'C:\\cs\\Repo')).toBe(false);
  });

  it('allows non-NUL control characters in POSIX paths while still rejecting NUL', () => {
    const posixRoot = '/work/line\nbreak';
    const posixSub = '/work/line\nbreak/unsafe\x07dir';
    const scope = createMcpPathScope(posixRoot, {
      platform: 'posix',
      realpathNative: (targetPath) => targetPath,
    });

    expect(scope.isPathInside(posixSub)).toBe(true);
    expect(scope.assertCwdAllowed(posixSub)).toBe(posixSub);
    expect(scope.isPathWithExistingAncestorInside(`${posixRoot}/missing\x07leaf`)).toBe(true);

    expect(() => scope.assertCwdAllowed(`${posixRoot}/bad\0child`)).toThrow(McpPathScopeError);
  });
});
