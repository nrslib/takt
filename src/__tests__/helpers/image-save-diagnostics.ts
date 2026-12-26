import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export type ImageSaveProbe = 'quiet' | 'read' | 'metadata' | 'task-metadata' | 'copy' | 'copy-error' | 'log-error' | 'retry';

export function writeImageSaveProbe(directory: string, processName: 'daemon-turn' | 'worker-pool-project' | 'cli' | 'mcp',
  probe: ImageSaveProbe, imagePath: string): string {
  const modules = (path: string) => JSON.stringify(pathToFileURL(join(process.cwd(), 'dist', path)).href);
  const preload = join(directory, 'image-save-probe.mjs');
  writeFileSync(preload, `
import fs from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join, sep } from 'node:path';
import { FileAsyncLock } from ${modules('infra/daemon/lock.js')};

if (process.argv[1]?.endsWith(${JSON.stringify(join('app', processName, 'index.js'))})) {
  const mode = ${JSON.stringify(probe)};
  const original = ${JSON.stringify(imagePath)};
  const imageDirectory = dirname(dirname(original));
  const imageLock = join(imageDirectory, '.lock');
  const imageMetadata = join(imageDirectory, 'images.json');
  const logDirectory = ${JSON.stringify(join(directory, 'daemon-logs'))};
  let elapsed = 0;
  Object.defineProperty(performance, 'now', { value: () => elapsed });
  const advance = () => {
    elapsed += 6000;
    fs.appendFileSync(join(logDirectory, '..', 'image-save-probed'), mode + '\\n');
  };

  const open = fs.promises.open;
  const rename = fs.promises.rename;
  const openSync = fs.openSync;
  const fsyncSync = fs.fsyncSync;
  const closeSync = fs.closeSync;
  const taskFiles = new Map();
  const attempts = new AsyncLocalStorage();
  const schedule = globalThis.setTimeout;

  if (mode === 'retry') {
    const save = FileAsyncLock.prototype.save;
    FileAsyncLock.prototype.save = function(paths, options, action) {
      const invoke = () => save.call(this, paths, options, action);
      return paths.includes(imageLock) ? attempts.run({}, invoke) : invoke();
    };
    globalThis.setTimeout = (callback, delay, ...args) => {
      const trial = attempts.getStore();
      if (trial && delay === 30000 && !trial.deadline) trial.deadline = () => callback(...args);
      if (trial?.expired && delay === 1000) {
        const poll = () => {
          if (fs.existsSync(imageLock)) schedule(poll, 5);
          else { elapsed += 1000; callback(...args); }
        };
        return schedule(poll, 0);
      }
      return schedule(callback, delay, ...args);
    };
  }
  fs.promises.open = async (path, ...args) => {
    if (mode === 'read' && path === original) advance();
    try { return await open(path, ...args); }
    catch (error) {
      const trial = attempts.getStore();
      if (mode === 'retry' && path === imageLock && error.code === 'EEXIST' && trial && !trial.expired) {
        trial.expired = true;
        elapsed += 30000;
        trial.deadline();
      }
      throw error;
    }
  };
  fs.promises.rename = async (from, destination) => {
    if (mode === 'log-error' && dirname(destination) === logDirectory) {
      fs.writeFileSync(join(logDirectory, '..', 'image-save-log-failed'), '');
      throw Object.assign(new Error('Injected diagnostic write failure'), { code: 'EIO' });
    }
    await rename(from, destination);
    if (['metadata', 'log-error'].includes(mode) && destination === imageMetadata) advance();
  };
  fs.openSync = (file, ...args) => {
    const descriptor = openSync(file, ...args);
    if (typeof file === 'string' && file.includes(sep + 'tasks' + sep)) {
      taskFiles.set(descriptor, basename(file));
    }
    return descriptor;
  };
  fs.fsyncSync = (descriptor) => {
    fsyncSync(descriptor);
    const file = taskFiles.get(descriptor);
    if (file === '.manager-images.json' && mode === 'task-metadata') advance();
    if (file === basename(original)) {
      if (mode === 'copy' || mode === 'copy-error') advance();
      if (mode === 'copy-error') throw Object.assign(new Error('Injected copy sync failure'), { code: 'EIO' });
    }
  };
  fs.closeSync = (descriptor) => {
    taskFiles.delete(descriptor);
    closeSync(descriptor);
  };
  syncBuiltinESMExports();
}
`);
  return pathToFileURL(preload).href;
}

export function readImageSaveDiagnostics(directory: string): string[] {
  const logs = join(directory, 'daemon-logs');
  if (!existsSync(logs)) return [];
  return readdirSync(logs).filter((file) => file.endsWith('.json'))
    .map((file) => JSON.parse(readFileSync(join(logs, file), 'utf8')) as { level: string; message: string })
    .filter(({ level, message }) => level === 'info' && message.startsWith('Daemon storage image-attachments '))
    .map(({ message }) => message).sort();
}
