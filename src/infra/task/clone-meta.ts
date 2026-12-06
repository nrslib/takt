import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createLogger } from '../../shared/utils/index.js';

const log = createLogger('clone');

const CLONE_META_DIR = 'clone-meta';

function encodeBranchName(branch: string): string {
  return branch.replace(/\//g, '--');
}

export function getCloneMetaPath(projectDir: string, branch: string, metadataDirectory?: string): string {
  return metadataDirectory === undefined
    ? path.join(projectDir, '.takt', CLONE_META_DIR, `${encodeBranchName(branch)}.json`)
    : path.join(metadataDirectory, `${encodeBranchName(branch)}.json`);
}

export function readCloneMetadata(filePath: string): { branch: string | undefined; clonePath: string } | undefined {
  let content: string;
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  if (typeof value !== 'object' || value === null || !('clonePath' in value)
    || typeof value.clonePath !== 'string' || !path.isAbsolute(value.clonePath) || value.clonePath.includes('\0')) {
    return undefined;
  }
  return { branch: 'branch' in value && typeof value.branch === 'string' ? value.branch : undefined, clonePath: value.clonePath };
}

export function readClonePathInventory(projectDir: string): { paths: string[]; hasUnknownPath: boolean } {
  const directory = path.join(projectDir, '.takt', CLONE_META_DIR);
  let files: string[];
  try {
    files = fs.readdirSync(directory);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return { paths: [], hasUnknownPath: false };
    throw error;
  }
  const paths: string[] = [];
  let hasUnknownPath = false;
  for (const file of files) {
    if (!file.endsWith('.json')) continue;
    const metadata = readCloneMetadata(path.join(directory, file));
    if (metadata !== undefined) paths.push(metadata.clonePath);
    else hasUnknownPath = true;
  }
  return { paths, hasUnknownPath };
}

export function saveCloneMeta(projectDir: string, branch: string, clonePath: string, metadataDirectory?: string): void {
  writeCloneMeta(projectDir, branch, clonePath, metadataDirectory, true);
}

export function saveGeneratedCloneMeta(projectDir: string, branch: string, clonePath: string, metadataDirectory?: string): boolean {
  return writeCloneMeta(projectDir, branch, clonePath, metadataDirectory, false);
}

function writeCloneMeta(
  projectDir: string,
  branch: string,
  clonePath: string,
  metadataDirectory: string | undefined,
  replace: boolean,
): boolean {
  const filePath = getCloneMetaPath(projectDir, branch, metadataDirectory);
  const directory = path.dirname(filePath);
  const mode = metadataDirectory === undefined ? 0o644 : 0o600;
  fs.mkdirSync(directory, { recursive: true, mode: metadataDirectory === undefined ? 0o755 : 0o700 });
  if (metadataDirectory !== undefined) fs.chmodSync(directory, 0o700);
  const temporary = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify({ branch, clonePath }), { encoding: 'utf8', mode, flag: 'wx' });
    fs.chmodSync(temporary, mode);
    if (replace) {
      fs.renameSync(temporary, filePath);
    } else {
      try {
        fs.linkSync(temporary, filePath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
        throw error;
      }
    }
  } finally {
    try {
      fs.unlinkSync(temporary);
    } catch {
      // The temporary file was already renamed or did not get created.
    }
  }
  log.info('Clone meta saved', { branch, clonePath });
  return true;
}

export function removeCloneMeta(projectDir: string, branch: string, metadataDirectory?: string): void {
  const filePath = getCloneMetaPath(projectDir, branch, metadataDirectory);
  if (!fs.existsSync(filePath)) {
    return;
  }
  fs.unlinkSync(filePath);
  log.info('Clone meta removed', { branch });
}

export function loadCloneMeta(projectDir: string, branch: string, metadataDirectory?: string): { clonePath: string } | null {
  const filePath = getCloneMetaPath(projectDir, branch, metadataDirectory);
  if (!fs.existsSync(filePath)) {
    return null;
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    return JSON.parse(raw) as { clonePath: string };
  } catch (err) {
    log.debug('Failed to load clone meta', { branch, error: String(err) });
    return null;
  }
}
