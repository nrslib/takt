import { posix, win32 } from 'node:path';
import {
  canonicalizePathWithExistingAncestor,
  defaultPathPlatform,
  hasInvalidPathCharacter,
  isCanonicalPathInside,
  isMissingLikePathError,
  isSameCanonicalPath,
  parseCanonicalPath,
  realpathNative,
  type PathPlatform,
} from '../../../shared/utils/pathBoundary.js';

/**
 * takt-mcp の許可範囲の単一関所。
 *
 * 起動根と cwd などの包含と同一性をこの一実装だけで判定する。
 * OS の実体解決は Windows では GetFinalPathNameByHandleW を呼ぶ
 * realpathSync.native（fs/promises.realpath と同一の native 実装）に統一し、
 * 比較は path.win32.relative を使わずセグメント単位の厳密比較で行う。
 */

export type McpPathScopeViolationReason = 'invalid_path' | 'outside_root' | 'not_found';

export class McpPathScopeError extends Error {
  readonly reason: McpPathScopeViolationReason;
  readonly targetPath: string;

  constructor(reason: McpPathScopeViolationReason, targetPath: string, message: string) {
    super(message);
    this.name = 'McpPathScopeError';
    this.reason = reason;
    this.targetPath = targetPath;
  }
}

export interface McpPathScopeOptions {
  readonly platform?: PathPlatform;
  readonly realpathNative?: (targetPath: string) => string;
}

export interface McpPathScope {
  readonly allowedRoot: string;
  readonly platform: PathPlatform;
  isPathInside(targetPath: string): boolean;
  isSamePath(leftPath: string, rightPath: string): boolean;
  assertCwdAllowed(cwd: string): string;
  isPathWithExistingAncestorInside(targetPath: string): boolean;
}

const WIN32_DRIVE_ABSOLUTE = /^[A-Za-z]:\\/u;
const WIN32_DEVICE_NAMESPACE = /^\\\\\.\\/u;
const WIN32_VOLUME_GUID = /^\\\\\?\\Volume\{/iu;
const WIN32_EXTENDED_DRIVE = /^\\\\\?\\[A-Za-z]:\\/u;
const WIN32_EXTENDED_UNC = /^\\\\\?\\UNC\\/iu;

function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

/**
 * 実体解決の前に、明らかな不正形式だけを診断する。'.' や '..' を含むパスは
 * 実体解決に渡してよい（実在パスの表記ゆれを許可するため）。未作成残余の
 * '.' / '..' は canonicalizePathWithExistingAncestor が拒否する。
 */
function hasInvalidInputForm(targetPath: string, platform: PathPlatform): boolean {
  if (targetPath.length === 0 || hasInvalidPathCharacter(targetPath, platform)) return true;
  if (platform === 'posix') return !targetPath.startsWith('/');

  const normalized = targetPath.replace(/\//gu, '\\');
  if (WIN32_DEVICE_NAMESPACE.test(normalized)) return true;
  if (WIN32_VOLUME_GUID.test(normalized)) return true;
  if (normalized.startsWith('\\\\?\\')) {
    return !WIN32_EXTENDED_DRIVE.test(normalized) && !WIN32_EXTENDED_UNC.test(normalized);
  }
  if (WIN32_DRIVE_ABSOLUTE.test(normalized)) return false;
  return !normalized.startsWith('\\\\');
}

function isCanonicalAbsolutePath(targetPath: string, platform: PathPlatform): boolean {
  return parseCanonicalPath(targetPath, platform) !== null;
}

function errorForInvalidPath(targetPath: string): McpPathScopeError {
  return new McpPathScopeError(
    'invalid_path',
    targetPath,
    `MCP path is not a valid absolute path: ${targetPath}`,
  );
}

function errorForMissingPath(targetPath: string): McpPathScopeError {
  return new McpPathScopeError(
    'not_found',
    targetPath,
    `MCP path does not exist: ${targetPath}`,
  );
}

function outsideRootError(targetPath: string): McpPathScopeError {
  return new McpPathScopeError(
    'outside_root',
    targetPath,
    `MCP cwd is outside the allowed project root: ${targetPath}`,
  );
}

export function createMcpPathScope(
  allowedRoot: string,
  options: McpPathScopeOptions = {},
): McpPathScope {
  const platform = options.platform ?? defaultPathPlatform();
  const resolveRealPath = options.realpathNative ?? realpathNative;

  if (hasInvalidInputForm(allowedRoot, platform)) throw errorForInvalidPath(allowedRoot);

  let canonicalRoot: string;
  try {
    canonicalRoot = resolveRealPath(allowedRoot);
  } catch (error) {
    if (isEnoent(error)) throw errorForMissingPath(allowedRoot);
    throw error;
  }
  if (!isCanonicalAbsolutePath(canonicalRoot, platform)) throw errorForInvalidPath(allowedRoot);

  const resolveInside = (targetPath: string): string | null => {
    if (hasInvalidInputForm(targetPath, platform)) return null;
    try {
      const resolved = resolveRealPath(targetPath);
      return isCanonicalAbsolutePath(resolved, platform) ? resolved : null;
    } catch (error) {
      if (isMissingLikePathError(error)) return null;
      throw error;
    }
  };

  return {
    allowedRoot: canonicalRoot,
    platform,
    isPathInside(targetPath: string): boolean {
      const resolved = resolveInside(targetPath);
      return resolved !== null && isCanonicalPathInside(resolved, canonicalRoot, platform);
    },
    isSamePath(leftPath: string, rightPath: string): boolean {
      const resolveForComparison = (targetPath: string): string | null => {
        if (hasInvalidInputForm(targetPath, platform)) return null;
        try {
          return resolveRealPath(targetPath);
        } catch {
          return targetPath;
        }
      };
      const left = resolveForComparison(leftPath);
      const right = resolveForComparison(rightPath);
      if (left === null || right === null) return false;
      return isSameCanonicalPath(left, right, platform);
    },
    assertCwdAllowed(cwd: string): string {
      if (hasInvalidInputForm(cwd, platform)) throw errorForInvalidPath(cwd);
      const assertInside = (targetPath: string): string => {
        let resolved: string;
        try {
          resolved = resolveRealPath(targetPath);
        } catch (error) {
          if (isEnoent(error)) throw errorForMissingPath(cwd);
          throw error;
        }
        if (!isCanonicalAbsolutePath(resolved, platform)) throw errorForInvalidPath(cwd);
        if (!isCanonicalPathInside(resolved, canonicalRoot, platform)) throw outsideRootError(cwd);
        return resolved;
      };
      const normalized = (platform === 'win32' ? win32 : posix).normalize(cwd);
      const resolved = assertInside(normalized);
      // Callers use cwd both directly and in paths built with path.join.
      if (cwd !== normalized) assertInside(cwd);
      return resolved;
    },
    isPathWithExistingAncestorInside(targetPath: string): boolean {
      const canonical = canonicalizePathWithExistingAncestor(targetPath, {
        platform,
        realpathNative: resolveRealPath,
      });
      return canonical !== null && isCanonicalPathInside(canonical, canonicalRoot, platform);
    },
  };
}
