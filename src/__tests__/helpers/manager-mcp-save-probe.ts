import { AsyncLocalStorage } from 'node:async_hooks';
import { once } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { FileAsyncLock } from '../../infra/daemon/lock.js';

const workspaceFile = process.env.TAKT_TEST_WORKSPACE_FILE;
const logDirectory = process.env.TAKT_TEST_LOG_DIRECTORY;
const assignmentLock = process.env.TAKT_TEST_CONTENDED_ASSIGNMENT_LOCK;
const releaseRequest = process.env.TAKT_TEST_ASSIGNMENT_RELEASE_REQUEST;
const waitMs = Number(process.env.TAKT_TEST_EPIC_LOCK_WAIT_MS);
const publicationLog = process.env.TAKT_TEST_WORKSPACE_PUBLICATIONS;
const saveAwaitingEof = process.env.TAKT_TEST_SAVE_AWAITING_EOF;
if (workspaceFile === undefined || logDirectory === undefined || publicationLog === undefined || !Number.isFinite(waitMs)) {
  throw new Error('Missing Manager MCP save probe paths or clock');
}

let elapsed = 0;
Object.defineProperty(performance, 'now', { value: () => elapsed });
const epicLock = join(dirname(workspaceFile), 'epics.lock');

const acquire = FileAsyncLock.prototype.acquire;
FileAsyncLock.prototype.acquire = async function (path, options) {
  const release = await acquire.call(this, path, options);
  if (path === epicLock) elapsed += waitMs;
  return release;
};

const linkSync = fs.linkSync;
const renameSync = fs.renameSync;
fs.linkSync = (source, destination) => {
  linkSync(source, destination);
  if (basename(String(destination)) === 'epic.json') elapsed += 2_000;
};
fs.renameSync = (source, destination) => {
  renameSync(source, destination);
  if (basename(String(destination)) === 'epic.json') elapsed += 2_000;
};
const rename = fs.promises.rename;
fs.promises.rename = async (source, destination) => {
  if (dirname(String(destination)) === logDirectory && process.env.TAKT_TEST_FAIL_DIAGNOSTIC === '1') {
    throw Object.assign(new Error('Injected diagnostic publication failure'), { code: 'EIO' });
  }
  if (destination === workspaceFile && saveAwaitingEof !== undefined) {
    const eof = once(process.stdin, 'end');
    fs.writeFileSync(saveAwaitingEof, '');
    await eof;
  }
  await rename(source, destination);
  if (destination === workspaceFile) {
    elapsed += 2_000;
    fs.appendFileSync(publicationLog, 'published\n');
  }
};

if (assignmentLock !== undefined) {
  if (releaseRequest === undefined) throw new Error('Missing assignment lock release request path');
  const attempts = new AsyncLocalStorage<{ deadline?: () => void; expired?: true }>();
  const save = FileAsyncLock.prototype.save;
  FileAsyncLock.prototype.save = function (this: FileAsyncLock, paths, options, action) {
    const invoke = () => save.call(this, paths, options, action);
    return paths.includes(assignmentLock) ? attempts.run({}, invoke) : invoke();
  } as typeof save;

  const schedule = globalThis.setTimeout;
  globalThis.setTimeout = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    const attempt = attempts.getStore();
    if (delay === 30_000 && attempt !== undefined) attempt.deadline ??= () => callback(...args);
    if (delay === 1_000 && attempt?.expired === true) {
      const afterRelease = () => {
        if (fs.existsSync(assignmentLock)) {
          schedule(afterRelease, 5);
          return;
        }
        elapsed += delay;
        callback(...args);
      };
      return schedule(afterRelease, 0);
    }
    return schedule(callback, delay, ...args);
  }) as typeof schedule;

  const open = fs.promises.open;
  fs.promises.open = async (path, ...args) => {
    try { return await open(path, ...args); } catch (error) {
      const attempt = attempts.getStore();
      if (path === assignmentLock && attempt !== undefined && attempt.expired !== true
        && error instanceof Error && 'code' in error && error.code === 'EEXIST') {
        if (attempt.deadline === undefined) throw new Error('Assignment save deadline was not armed');
        attempt.expired = true;
        elapsed += 30_000;
        attempt.deadline();
        fs.writeFileSync(releaseRequest, '');
      }
      throw error;
    }
  };
}

syncBuiltinESMExports();
