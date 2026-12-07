import { lstatSync, realpathSync, type Stats } from 'node:fs';
import * as path from 'node:path';

export type PathPlatform = 'win32' | 'posix';

export interface ParsedCanonicalPath {
  readonly platform: PathPlatform;
  /** 正規化済みのルート識別子（POSIX: '/', Windows Drive: 'C:', Windows UNC: '\\\\host\\share'） */
  readonly rootKey: string;
  /** ルート配下のパスセグメント（ケース変換しない） */
  readonly segments: readonly string[];
}

export interface CanonicalizePathOptions {
  readonly platform?: PathPlatform;
  readonly realpathNative?: (targetPath: string) => string;
}

const WIN32_DRIVE_ROOT = /^[A-Za-z]:$/u;
const WIN32_DRIVE_ABSOLUTE = /^[A-Za-z]:\\/u;
const WIN32_RESERVED_DEVICE_NAME = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/u;

export function hasInvalidPathCharacter(value: string, platform: PathPlatform): boolean {
  if (platform === 'posix') {
    return value.includes('\0');
  }
  for (const character of value) {
    if (character.codePointAt(0)! <= 0x1f) return true;
  }
  return false;
}

export function defaultPathPlatform(): PathPlatform {
  return process.platform === 'win32' || path.sep === '\\' ? 'win32' : 'posix';
}

/** OS の実体解決（Windows では GetFinalPathNameByHandleW）を行う唯一の入口。 */
export function realpathNative(targetPath: string): string {
  return typeof realpathSync.native === 'function'
    ? realpathSync.native(targetPath)
    : realpathSync(targetPath);
}

interface AbsolutePathShape {
  readonly rootKey: string;
  /** 実パス解決へ渡すときに元の表記を保つルート部（ドライブレターの大小を維持する）。 */
  readonly rootText: string;
  readonly segments: readonly string[];
}

function parsePosixShape(input: string): AbsolutePathShape | null {
  if (!input.startsWith('/')) return null;
  const normalized = input.replace(/\/{2,}/gu, '/');
  const segments = normalized.split('/').filter((segment) => segment.length > 0);
  if (segments.some((segment) => segment === '.' || segment === '..')) return null;
  return { rootKey: '/', rootText: '/', segments };
}

function parseWin32Shape(input: string): AbsolutePathShape | null {
  let normalized = input.replace(/\//gu, '\\');

  const uncPrefix = '\\\\?\\UNC\\';
  if (normalized.toUpperCase().startsWith(uncPrefix.toUpperCase())) {
    normalized = `\\\\${normalized.slice(uncPrefix.length)}`;
  } else if (normalized.startsWith('\\\\?\\')) {
    const rest = normalized.slice(4);
    if (!WIN32_DRIVE_ABSOLUTE.test(rest)) return null;
    normalized = rest;
  }

  if (normalized.startsWith('\\\\.\\')) return null;

  if (normalized.startsWith('\\\\')) {
    normalized = `\\\\${normalized.slice(2).replace(/\\+/gu, '\\')}`;
    if (normalized.length > 2 && normalized.endsWith('\\')) {
      normalized = normalized.replace(/\\+$/u, '');
    }
    const match = /^\\\\([^\\]+)\\([^\\]+)(?:\\(.*))?$/u.exec(normalized);
    if (match === null) return null;
    const server = match[1]!;
    const share = match[2]!;
    const rest = match[3] ?? '';
    const segments = rest.split('\\').filter((segment) => segment.length > 0);
    if (segments.some((segment) => segment === '.' || segment === '..')) return null;
    return {
      rootKey: `\\\\${server.toLowerCase()}\\${share.toLowerCase()}`,
      rootText: `\\\\${server}\\${share}`,
      segments,
    };
  }

  const driveMatch = /^([A-Za-z]):\\(.*)$/u.exec(normalized);
  if (driveMatch === null) return null;
  const letter = driveMatch[1]!;
  const rest = driveMatch[2]!.replace(/\\+$/u, '');
  const segments = rest === '' ? [] : rest.split('\\');
  if (segments.some((segment) => segment === '.' || segment === '..')) return null;
  return { rootKey: `${letter.toUpperCase()}:`, rootText: `${letter}:`, segments };
}

function parseAbsolutePathShape(canonicalPath: string, platform: PathPlatform): AbsolutePathShape | null {
  if (canonicalPath.length === 0 || hasInvalidPathCharacter(canonicalPath, platform)) return null;
  return platform === 'win32' ? parseWin32Shape(canonicalPath) : parsePosixShape(canonicalPath);
}

function joinShape(rootText: string, segments: readonly string[], platform: PathPlatform): string {
  if (platform === 'posix') {
    return segments.length === 0 ? '/' : `/${segments.join('/')}`;
  }
  if (segments.length === 0) {
    return WIN32_DRIVE_ROOT.test(rootText) ? `${rootText}\\` : rootText;
  }
  return `${rootText}\\${segments.join('\\')}`;
}

function isSafeMissingSegment(segment: string, platform: PathPlatform): boolean {
  if (segment.length === 0) return false;
  if (segment === '.' || segment === '..') return false;
  if (hasInvalidPathCharacter(segment, platform)) return false;
  if (platform === 'win32') {
    if (segment.includes(':')) return false;
    if (/[<>"|?*]/u.test(segment)) return false;
    if (segment.endsWith('.') || segment.endsWith(' ')) return false;
    const baseName = segment.split('.')[0]!.toUpperCase();
    if (WIN32_RESERVED_DEVICE_NAME.test(baseName)) return false;
  }
  return true;
}

export function isMissingLikePathError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) return false;
  const code = error.code;
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'EINVAL' || code === 'ENAMETOOLONG';
}

/**
 * OS の実体解決（realpathSync.native / fs/promises.realpath）を経た正規化済み絶対パスを構造化する。
 * 不正形式・非絶対・未正規化（'.' / '..' 残存）・デバイス名前空間は null を返す。
 */
export function parseCanonicalPath(
  canonicalPath: string,
  platform: PathPlatform = defaultPathPlatform(),
): ParsedCanonicalPath | null {
  const shape = parseAbsolutePathShape(canonicalPath, platform);
  if (shape === null) return null;
  return { platform, rootKey: shape.rootKey, segments: shape.segments };
}

export function isCanonicalPathInside(
  canonicalTarget: string,
  canonicalRoot: string,
  platform: PathPlatform = defaultPathPlatform(),
): boolean {
  const parsedRoot = parseCanonicalPath(canonicalRoot, platform);
  const parsedTarget = parseCanonicalPath(canonicalTarget, platform);
  if (parsedRoot === null || parsedTarget === null) return false;
  if (parsedRoot.rootKey !== parsedTarget.rootKey) return false;
  if (parsedTarget.segments.length < parsedRoot.segments.length) return false;
  for (let index = 0; index < parsedRoot.segments.length; index += 1) {
    if (parsedTarget.segments[index] !== parsedRoot.segments[index]) return false;
  }
  return true;
}

export function isSameCanonicalPath(
  canonicalLeft: string,
  canonicalRight: string,
  platform: PathPlatform = defaultPathPlatform(),
): boolean {
  const parsedLeft = parseCanonicalPath(canonicalLeft, platform);
  const parsedRight = parseCanonicalPath(canonicalRight, platform);
  if (parsedLeft === null || parsedRight === null) return false;
  if (parsedLeft.rootKey !== parsedRight.rootKey) return false;
  if (parsedLeft.segments.length !== parsedRight.segments.length) return false;
  return parsedLeft.segments.every((segment, index) => segment === parsedRight.segments[index]);
}

/**
 * 存在する最長の祖先まで親を辿って OS 実体解決し、残余の未作成セグメントを検証付きで結合する。
 * 祖先が一切存在しない場合や残余セグメントが不正な場合は null（範囲外）を返す。
 */
export function canonicalizePathWithExistingAncestor(
  targetPath: string,
  options: CanonicalizePathOptions = {},
): string | null {
  const platform = options.platform ?? defaultPathPlatform();
  const realpath = options.realpathNative ?? realpathNative;
  const shape = parseAbsolutePathShape(targetPath, platform);
  if (shape === null) return null;

  for (let existingCount = shape.segments.length; existingCount >= 0; existingCount -= 1) {
    const candidate = joinShape(shape.rootText, shape.segments.slice(0, existingCount), platform);
    let resolved: string;
    try {
      resolved = realpath(candidate);
    } catch (error) {
      if (isMissingLikePathError(error)) continue;
      throw error;
    }
    const resolvedShape = parseAbsolutePathShape(resolved, platform);
    if (resolvedShape === null) return null;
    const remaining = shape.segments.slice(existingCount);
    if (!remaining.every((segment) => isSafeMissingSegment(segment, platform))) return null;
    return joinShape(resolvedShape.rootKey, [...resolvedShape.segments, ...remaining], platform);
  }
  return null;
}

export function isPathInside(basePath: string, candidatePath: string): boolean {
  const resolvedBase = path.resolve(basePath);
  const resolvedCandidate = path.resolve(candidatePath);

  return isCanonicalPathInside(resolvedCandidate, resolvedBase);
}

export function lstatIfExists(targetPath: string): Stats | null {
  try {
    return lstatSync(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw error;
  }
}

export function checkRealPathBoundary(
  basePath: string,
  candidatePath: string,
  options?: { readonly rejectSamePath?: boolean },
): 'inside' | 'outside' | 'unresolved' {
  const resolvedBase = path.resolve(basePath);
  const resolvedCandidate = path.resolve(candidatePath);
  let normalizedBase: string | null;
  let normalizedCandidate: string | null;
  try {
    normalizedBase = canonicalizePathWithExistingAncestor(resolvedBase);
    normalizedCandidate = canonicalizePathWithExistingAncestor(resolvedCandidate);
  } catch {
    return 'unresolved';
  }
  if (normalizedBase === null || normalizedCandidate === null) return 'outside';
  if (options?.rejectSamePath === true && isSameCanonicalPath(normalizedCandidate, normalizedBase)) {
    return 'outside';
  }
  return isCanonicalPathInside(normalizedCandidate, normalizedBase) ? 'inside' : 'outside';
}

export function isRealPathInside(
  basePath: string,
  candidatePath: string,
  options?: { readonly rejectSamePath?: boolean },
): boolean {
  return checkRealPathBoundary(basePath, candidatePath, options) === 'inside';
}

export type BoundaryViolation = 'outside' | 'symlink' | 'not_directory';

export interface SafePathSegmentInspection {
  readonly resolvedRoot: string;
  readonly resolvedTarget: string;
  readonly segments: readonly {
    readonly path: string;
    readonly stats: Stats | null;
  }[];
}

export function inspectSafePathSegments(
  rootDir: string,
  targetPath: string,
  buildError: (violation: BoundaryViolation, segmentPath: string) => Error,
  options?: { readonly rejectSamePath?: boolean },
): SafePathSegmentInspection {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  const platform = defaultPathPlatform();
  const parsedRoot = parseCanonicalPath(resolvedRoot, platform);
  const parsedTarget = parseCanonicalPath(resolvedTarget, platform);
  const inside = parsedRoot !== null && parsedTarget !== null
    && isCanonicalPathInside(resolvedTarget, resolvedRoot, platform);
  const same = parsedRoot !== null && parsedTarget !== null
    && isSameCanonicalPath(resolvedRoot, resolvedTarget, platform);
  if (!inside || (options?.rejectSamePath === true && same)) {
    throw buildError('outside', targetPath);
  }

  const segments = parsedRoot !== null && parsedTarget !== null && inside && !same
    ? parsedTarget.segments.slice(parsedRoot.segments.length)
    : [];

  let current = resolvedRoot;
  const inspectedSegments: Array<{ path: string; stats: Stats | null }> = [];
  for (const [index, segment] of segments.entries()) {
    current = path.join(current, segment);
    const stats = lstatIfExists(current);
    inspectedSegments.push({ path: current, stats });
    if (stats === null) {
      break;
    }
    if (stats.isSymbolicLink()) {
      throw buildError('symlink', current);
    }
    if (index < segments.length - 1 && !stats.isDirectory()) {
      throw buildError('not_directory', current);
    }
  }
  return {
    resolvedRoot,
    resolvedTarget,
    segments: inspectedSegments,
  };
}

export function assertPathSegmentsAreSafe(
  rootDir: string,
  targetPath: string,
  buildError: (violation: BoundaryViolation, segmentPath: string) => Error,
  options?: { readonly rejectSamePath?: boolean },
): Stats | null {
  const inspection = inspectSafePathSegments(rootDir, targetPath, buildError, options);
  return inspection.segments.at(-1)?.stats ?? null;
}
