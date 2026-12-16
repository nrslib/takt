import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { parse as parseYaml } from 'yaml';
import { afterEach, describe, expect, it } from 'vitest';
import { TaskStore } from '../infra/task/store.js';
import { withFileLock } from '../infra/fs/file-lock.js';
import { getSelfProcessIdentity } from '../infra/task/process.js';
import { TaskRunner } from '../infra/task/runner.js';
import { TSX_ESM_LOADER } from './helpers/typescript-source.js';

const fileLockModuleUrl = new URL('../infra/fs/file-lock.ts', import.meta.url).href;
const contendedLockSource = `
  import fs from 'node:fs';
  import { dirname, join } from 'node:path';
  import { syncBuiltinESMExports } from 'node:module';
  const [lockPath, role, scenario, moduleUrl] = process.argv.slice(1);
  const directory = dirname(lockPath);
  const marker = (name) => join(directory, name);
  const buffer = new Int32Array(new SharedArrayBuffer(4));
  const events = [];
  const record = (phase) => events.push({ phase, at: Date.now(), locked: fs.existsSync(lockPath) });
  const waitFor = (name) => {
    const deadline = Date.now() + 10_000;
    while (!fs.existsSync(marker(name))) {
      if (Date.now() >= deadline) throw new Error('Timed out waiting for ' + name);
      Atomics.wait(buffer, 0, 0, 10);
    }
  };
  let scans = 0;
  let inspected = 0;
  const startScan = () => {
    record('scan');
    if (role === 'owner' && scenario === 'owner cleanup' && scans++ === 0) {
      fs.writeFileSync(marker('owner-scan'), 'ready');
      waitFor('waiter-start');
    }
  };
  const opendir = fs.opendirSync;
  fs.opendirSync = (path, ...args) => {
    if (String(path) === directory) startScan();
    return opendir(path, ...args);
  };
  const lstat = fs.lstatSync;
  fs.lstatSync = (path, ...args) => {
    if (String(path).startsWith(lockPath + '.' + process.ppid + '.') && String(path).endsWith('.tmp')) {
      inspected++;
      if ((role === 'owner') === (scenario === 'owner cleanup')) Atomics.wait(buffer, 0, 0, 50);
    }
    return lstat(path, ...args);
  };
  const link = fs.linkSync;
  fs.linkSync = (source, destination) => {
    try {
      const result = link(source, destination);
      if (destination === lockPath) record('publish');
      return result;
    } catch (error) {
      if (role === 'waiter' && error.code === 'EEXIST') {
        record('EEXIST');
        fs.writeFileSync(marker('waiter-contended'), 'ready');
      }
      throw error;
    }
  };
  const unlink = fs.unlinkSync;
  fs.unlinkSync = (path) => {
    const result = unlink(path);
    if (path === lockPath) record('release');
    return result;
  };
  syncBuiltinESMExports();
  const { withFileLock } = await import(moduleUrl);
  if (role === 'waiter') fs.writeFileSync(marker('waiter-start'), 'ready');
  const startedAt = Date.now();
  try {
    const value = withFileLock(lockPath, () => {
      record('action');
      if (role === 'owner' && scenario === 'waiter recovery') {
        fs.writeFileSync(marker('owner-action'), 'ready');
        waitFor('waiter-contended');
      }
      return process.pid;
    });
    process.stdout.write(JSON.stringify({ value, startedAt, events, inspected }));
  } catch (error) {
    record('error');
    process.stdout.write(JSON.stringify({ error: String(error), startedAt, events, inspected }));
    process.exitCode = 1;
  }
`;

function startContendedLockWorker(lockPath: string, role: 'owner' | 'waiter', scenario: string) {
  const child = spawn(process.execPath, [
    '--import', TSX_ESM_LOADER, '--input-type=module', '--eval', contendedLockSource,
    lockPath, role, scenario, fileLockModuleUrl,
  ], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000, killSignal: 'SIGKILL' });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  child.on('error', (error) => { stderr += String(error); });
  const completed = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    child.once('close', (code) => resolve({ code, stdout, stderr }));
  });
  return { child, completed };
}

const pausedWriterSource = `
  import fs from 'node:fs';
  import { syncBuiltinESMExports } from 'node:module';
  const [lockPath, readyFile, moduleUrl] = process.argv.slice(1);
  const link = fs.linkSync;
  fs.linkSync = (source, destination) => {
    if (destination === lockPath) {
      fs.writeFileSync(readyFile + '.tmp', String(source));
      fs.renameSync(readyFile + '.tmp', readyFile);
      const deadline = Date.now() + 10_000;
      const buffer = new Int32Array(new SharedArrayBuffer(4));
      while (Date.now() < deadline) Atomics.wait(buffer, 0, 0, 25);
      throw new Error('Timed out waiting for the parent to kill the unpublished writer');
    }
    return link(source, destination);
  };
  syncBuiltinESMExports();
  const { withFileLock } = await import(moduleUrl);
  withFileLock(lockPath, () => { throw new Error('The paused writer published its lock'); });
`;

function startUnpublishedLockWriter(lockPath: string, readyFile: string) {
  const child = spawn(process.execPath, [
    '--import', TSX_ESM_LOADER, '--input-type=module', '--eval', pausedWriterSource,
    lockPath, readyFile, fileLockModuleUrl,
  ], { stdio: ['ignore', 'ignore', 'pipe'], timeout: 15_000, killSignal: 'SIGKILL' });
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  child.on('error', (error) => { stderr += String(error); });
  const completed = new Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }>((resolve) => {
    child.once('close', (code, signal) => resolve({ code, signal, stderr }));
  });
  const waitUntilReady = async () => {
    const deadline = Date.now() + 10_000;
    while (!existsSync(readyFile)) {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`Unpublished writer exited before becoming ready: ${stderr}`);
      }
      if (Date.now() >= deadline) throw new Error(`Unpublished writer did not become ready: ${stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return readFileSync(readyFile, 'utf8');
  };
  return { child, completed, waitUntilReady };
}

const fixturePath = join(
  dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'task-store-concurrent-add.ts',
);

function runWorker(
  projectDir: string,
  workerId: number,
  readyFile: string,
  releaseFile: string,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      '--import',
      TSX_ESM_LOADER,
      fixturePath,
      projectDir,
      String(workerId),
      readyFile,
      releaseFile,
    ], {
      cwd: process.cwd(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve(stdout);
      } else {
        reject(new Error(`Worker ${workerId} exited with ${String(code)}: ${stderr}`));
      }
    });
  });
}

async function waitUntilAllWorkersReady(readyFiles: string[]): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (readyFiles.some((file) => !existsSync(file))) {
    if (Date.now() >= deadline) {
      throw new Error('Timed out waiting for task-store workers');
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function runDeletionRaceWorker(projectDir: string, role: 'delete' | 'claim', taskName: string) {
  const child = spawn(process.execPath, [
    '--import',
    TSX_ESM_LOADER,
    join(dirname(fixturePath), 'task-delete-claim.ts'),
    projectDir, role, taskName,
  ], {
    cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000, killSignal: 'SIGKILL',
  });
  let stderr = '';
  child.stdout.resume();
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  const completed = new Promise<{ code: number | null; stderr: string }>((resolve) => {
    child.on('error', (error) => { stderr += String(error); });
    child.on('close', (code) => { resolve({ code, stderr }); });
  });
  return { child, completed };
}

describe('TaskStore process lock', () => {
  const testDirs: string[] = [];

  afterEach(() => {
    for (const testDir of testDirs) {
      rmSync(testDir, { recursive: true, force: true });
    }
    testDirs.length = 0;
  });

  it.each([
    ['owner cleanup', 0], ['owner cleanup', 128], ['waiter recovery', 0], ['waiter recovery', 128],
  ] as const)('acquires during %s with %i candidates before the default deadline', async (scenario, count) => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-lock-scan-contention-'));
    testDirs.push(directory);
    const canonical = join(directory, 'task.lock');
    const candidates = Array.from({ length: count }, () => `${canonical}.${process.pid}.${randomUUID()}.tmp`);
    for (const path of candidates) writeFileSync(path, '');
    const owner = startContendedLockWorker(canonical, 'owner', scenario);
    let waiter: ReturnType<typeof startContendedLockWorker> | undefined;
    try {
      await waitUntilAllWorkersReady([join(directory, scenario === 'owner cleanup' ? 'owner-scan' : 'owner-action')]);
      waiter = startContendedLockWorker(canonical, 'waiter', scenario);
      const [ownerExit, waiterExit] = await Promise.all([owner.completed, waiter.completed]);
      console.info(JSON.stringify({ scenario, count, owner: ownerExit, waiter: waiterExit }));
      expect(ownerExit.code, ownerExit.stderr).toBe(0);
      expect(waiterExit.code, waiterExit.stdout + waiterExit.stderr).toBe(0);
      type Outcome = { value: number; startedAt: number; events: { phase: string; at: number; locked: boolean }[]; inspected: number };
      const ownerResult = JSON.parse(ownerExit.stdout) as Outcome;
      const waiterResult = JSON.parse(waiterExit.stdout) as Outcome;
      expect(ownerResult.value).toBe(owner.child.pid);
      expect(waiterResult.value).toBe(waiter.child.pid);
      const action = waiterResult.events.find((event) => event.phase === 'action')!;
      expect(action.at - waiterResult.startedAt).toBeLessThan(5_000);
      if (scenario === 'waiter recovery') {
        expect(waiterResult.events.some((event) => event.phase === 'EEXIST')).toBe(true);
      }
      const slowResult = scenario === 'owner cleanup' ? ownerResult : waiterResult;
      expect(slowResult.inspected).toBe(count);
      expect(slowResult.events.filter((event) => event.phase === 'scan').every((event) => !event.locked)).toBe(true);
      for (const path of candidates) expect(readFileSync(path, 'utf8')).toBe('');
      expect(existsSync(canonical)).toBe(false);
    } finally {
      for (const worker of [owner, waiter]) {
        if (worker === undefined) continue;
        if (worker.child.exitCode === null && worker.child.signalCode === null) worker.child.kill('SIGKILL');
        await worker.completed;
      }
    }
  }, 30_000);

  it.each(['normal acquisition', 'ENOSPC recovery'] as const)(
    'reclaims an unpublished candidate after SIGKILL during %s', async (condition) => {
      const directory = mkdtempSync(join(tmpdir(), 'takt-unpublished-lock-'));
      testDirs.push(directory);
      const canonical = join(directory, 'task.lock');
      const writer = startUnpublishedLockWriter(canonical, join(directory, 'ready'));
      try {
        const temporaryPath = await writer.waitUntilReady();
        const owner = JSON.parse(readFileSync(temporaryPath, 'utf8')) as { pid: number };
        expect(owner.pid).toBe(writer.child.pid);
        expect(existsSync(canonical)).toBe(false);
        expect(writer.child.kill('SIGKILL')).toBe(true);
        expect(await writer.completed).toMatchObject({ code: null, signal: 'SIGKILL' });
        expect(existsSync(temporaryPath)).toBe(true);

        if (condition === 'normal acquisition') {
          expect(withFileLock(canonical, () => JSON.parse(readFileSync(canonical, 'utf8')).pid)).toBe(process.pid);
        } else {
          const source = `
            import fs from 'node:fs';
            import { syncBuiltinESMExports } from 'node:module';
            const [lockPath, orphanPath, moduleUrl] = process.argv.slice(1);
            const open = fs.openSync;
            fs.openSync = (path, flags, mode) => {
              if (flags === 'wx' && fs.existsSync(orphanPath)) {
                throw Object.assign(new Error('no free inode'), { code: 'ENOSPC' });
              }
              return open(path, flags, mode);
            };
            syncBuiltinESMExports();
            const { withFileLock } = await import(moduleUrl);
            const result = withFileLock(lockPath, () => JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid);
            if (result !== process.pid) throw new Error('The recovered lock has the wrong owner');
            process.stdout.write('acquired');
          `;
          const recovered = spawnSync(process.execPath, [
            '--import', TSX_ESM_LOADER, '--input-type=module', '--eval', source,
            canonical, temporaryPath, fileLockModuleUrl,
          ], { encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL' });
          expect(recovered.error).toBeUndefined();
          expect(recovered.status, recovered.stderr).toBe(0);
          expect(recovered.stdout).toBe('acquired');
        }

        expect(existsSync(temporaryPath)).toBe(false);
        expect(existsSync(canonical)).toBe(false);
      } finally {
        if (writer.child.exitCode === null && writer.child.signalCode === null) writer.child.kill('SIGKILL');
        await writer.completed;
      }
    }, 20_000,
  );

  it('preserves an old live unpublished writer and files outside the temporary candidate format', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-live-unpublished-lock-'));
    testDirs.push(directory);
    const canonical = join(directory, 'task.lock');
    const writer = startUnpublishedLockWriter(canonical, join(directory, 'ready'));
    try {
      const temporaryPath = await writer.waitUntilReady();
      const original = readFileSync(temporaryPath, 'utf8');
      const liveFiles: [string, string][] = [
        [temporaryPath, original],
        [`${canonical}.${writer.child.pid}.${randomUUID()}.tmp`, ''],
        [`${canonical}.${writer.child.pid}.${randomUUID()}.tmp`, '{'],
        [`${canonical}.${writer.child.pid}.${randomUUID()}.tmp`, JSON.stringify({ pid: writer.child.pid })],
      ];
      const old = new Date(Date.now() - 60_000);
      for (const [path, body] of liveFiles) {
        writeFileSync(path, body);
        utimesSync(path, old, old);
      }

      const probe = spawnSync(process.execPath, ['-e', ''], { timeout: 5_000 });
      expect(probe.status).toBe(0);
      const deadContent = JSON.stringify({ pid: probe.pid });
      const excludedFiles = [
        join(directory, `other.lock.${probe.pid}.${randomUUID()}.tmp`),
        `${canonical}.${probe.pid}.${randomUUID()}.tmp.bak`,
        `${canonical}.${probe.pid}.not-a-uuid.tmp`,
      ];
      for (const path of excludedFiles) writeFileSync(path, deadContent);
      const candidateDirectory = `${canonical}.${probe.pid}.${randomUUID()}.tmp`;
      mkdirSync(candidateDirectory);
      const target = join(directory, 'protected.txt');
      const candidateSymlink = `${canonical}.${probe.pid}.${randomUUID()}.tmp`;
      writeFileSync(target, deadContent);
      symlinkSync(target, candidateSymlink);

      expect(withFileLock(canonical, () => JSON.parse(readFileSync(canonical, 'utf8')).pid)).toBe(process.pid);

      for (const [path, body] of liveFiles) expect(readFileSync(path, 'utf8')).toBe(body);
      for (const path of excludedFiles) expect(readFileSync(path, 'utf8')).toBe(deadContent);
      expect(lstatSync(candidateDirectory).isDirectory()).toBe(true);
      expect(lstatSync(candidateSymlink).isSymbolicLink()).toBe(true);
      expect(readFileSync(target, 'utf8')).toBe(deadContent);
      expect(writer.child.exitCode).toBeNull();
      expect(writer.child.signalCode).toBeNull();
      expect(existsSync(canonical)).toBe(false);
    } finally {
      if (writer.child.exitCode === null && writer.child.signalCode === null) writer.child.kill('SIGKILL');
      await writer.completed;
    }
  }, 20_000);

  it.each(['delete', 'claim'] as const)('protects cleanup from concurrent claim when %s acquires first', async (first) => {
    const projectDir = mkdtempSync(join(tmpdir(), 'takt-delete-claim-'));
    testDirs.push(projectDir);
    const worktreePath = join(projectDir, 'worktree');
    mkdirSync(worktreePath);
    const marker = join(worktreePath, 'work.txt');
    writeFileSync(marker, 'keep work');
    const runner = new TaskRunner(projectDir);
    const target = runner.addTask('delete claim race', { branch: 'takt/race', worktree_path: worktreePath });
    const deletion = runDeletionRaceWorker(projectDir, 'delete', target.name);
    const claim = runDeletionRaceWorker(projectDir, 'claim', target.name);
    const start = (role: 'delete' | 'claim') => writeFileSync(join(projectDir, `${role}-start`), 'go');
    try {
      await waitUntilAllWorkersReady(['delete', 'claim'].map((role) => join(projectDir, `${role}-ready`)));
      start(first);
      if (first === 'delete') {
        await waitUntilAllWorkersReady([join(projectDir, 'cleanup-started')]);
        const lockFile = join(projectDir, '.takt', 'tasks.yaml.lock');
        expect(existsSync(lockFile)).toBe(false);
        start('claim');
        await waitUntilAllWorkersReady([
          join(projectDir, 'claim-attempt'),
          join(projectDir, 'claim-result'),
        ]);
        expect(existsSync(lockFile)).toBe(false);
        expect(JSON.parse(readFileSync(join(projectDir, 'claim-result'), 'utf8'))).toEqual([]);
        expect(parseYaml(readFileSync(runner.getTasksFilePath(), 'utf8'))).toMatchObject({
          tasks: [{ name: target.name, status: 'pending' }],
        });
        writeFileSync(join(projectDir, 'cleanup-release'), 'go');
      } else {
        expect(await claim.completed).toMatchObject({ code: 0 });
        start('delete');
      }

      expect(await deletion.completed).toMatchObject({ code: 0 });
      expect(await claim.completed).toMatchObject({ code: 0 });
      expect(JSON.parse(readFileSync(join(projectDir, 'delete-result'), 'utf8'))).toEqual({ deleted: first === 'delete' });
      expect(JSON.parse(readFileSync(join(projectDir, 'claim-result'), 'utf8'))).toEqual(first === 'claim' ? [target.name] : []);
      expect(existsSync(marker)).toBe(first === 'claim');
      expect(existsSync(join(projectDir, 'cleanup-started'))).toBe(first === 'delete');
      expect(runner.listAllTaskItems()).toMatchObject(first === 'claim'
        ? [{ name: target.name, kind: 'running', worktreePath }] : []);
      expect(runner.listAllTaskItems()).toHaveLength(first === 'claim' ? 1 : 0);
    } finally {
      writeFileSync(join(projectDir, 'cleanup-release'), 'go');
      for (const worker of [deletion, claim]) {
        if (worker.child.exitCode === null && worker.child.signalCode === null) worker.child.kill('SIGKILL');
      }
      await Promise.all([deletion.completed, claim.completed]);
    }
  }, 30_000);

  it('serializes simultaneous automatic same-target additions across processes without lost updates', async () => {
    const projectDir = mkdtempSync(join(tmpdir(), 'takt-task-store-process-lock-'));
    testDirs.push(projectDir);
    const releaseFile = join(projectDir, 'release');
    const readyFiles = Array.from(
      { length: 12 },
      (_, workerId) => join(projectDir, `ready-${workerId}`),
    );
    const workers = readyFiles.map((readyFile, workerId) => (
      runWorker(projectDir, workerId, readyFile, releaseFile)
    ));

    await waitUntilAllWorkersReady(readyFiles);
    writeFileSync(releaseFile, 'go', 'utf-8');
    const results = await Promise.all(workers);

    expect(results.filter((result) => result === 'created')).toHaveLength(1);
    expect(results.filter((result) => result === 'duplicate')).toHaveLength(11);
    const tasksFile = readFileSync(join(projectDir, '.takt', 'tasks.yaml'), 'utf-8');
    const parsed = parseYaml(tasksFile) as { tasks: Array<{ issue?: number }> };
    expect(parsed.tasks).toHaveLength(1);
    expect(parsed.tasks[0]?.issue).toBe(42);
  }, 20_000);

  it('steals a lock left by a dead process immediately', async () => {
    const projectDir = mkdtempSync(join(tmpdir(), 'takt-task-store-dead-lock-'));
    testDirs.push(projectDir);
    mkdirSync(join(projectDir, '.takt'), { recursive: true });

    const probe = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    const deadPid = probe.pid;
    await new Promise((resolve) => probe.once('close', resolve));
    expect(deadPid).toBeTypeOf('number');

    const lockFile = join(projectDir, '.takt', 'tasks.yaml.lock');
    writeFileSync(lockFile, JSON.stringify({ pid: deadPid, processIdentity: { startTime: 'terminated-process-start' } }), 'utf-8');

    const store = new TaskStore(projectDir);
    const startedAt = Date.now();
    const data = store.read();
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(data.tasks).toEqual([]);
    expect(existsSync(lockFile)).toBe(false);
  });

  it('ignores a leftover legacy guard directory while recovering a dead owner', async () => {
    const projectDir = mkdtempSync(join(tmpdir(), 'takt-task-store-dead-guard-'));
    testDirs.push(projectDir);
    mkdirSync(join(projectDir, '.takt'), { recursive: true });
    const probe = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    const deadPid = probe.pid;
    await new Promise((resolve) => probe.once('close', resolve));
    expect(deadPid).toBeTypeOf('number');
    const lockFile = join(projectDir, '.takt', 'tasks.yaml.lock');
    writeFileSync(lockFile, JSON.stringify({ pid: deadPid, processIdentity: { startTime: 'terminated-process-start' } }));
    mkdirSync(`${lockFile}.guard`);
    const guardOwner = join(`${lockFile}.guard`, `owner-${String(deadPid)}-00000000-0000-0000-0000-000000000000`);
    writeFileSync(guardOwner, '');

    expect(new TaskStore(projectDir).read()).toEqual({ tasks: [] });
    expect(existsSync(lockFile)).toBe(false);
    expect(existsSync(guardOwner)).toBe(true);
  });

  it('does not steal a lock held by a live process', () => {
    const projectDir = mkdtempSync(join(tmpdir(), 'takt-task-store-live-lock-'));
    testDirs.push(projectDir);
    mkdirSync(join(projectDir, '.takt'), { recursive: true });
    const lockFile = join(projectDir, '.takt', 'tasks.yaml.lock');
    writeFileSync(lockFile, JSON.stringify({ pid: process.pid, processIdentity: getSelfProcessIdentity() }), 'utf-8');
    const olderThanStaleThreshold = new Date(Date.now() - 60_000);
    utimesSync(lockFile, olderThanStaleThreshold, olderThanStaleThreshold);

    const store = new TaskStore(projectDir);
    expect(() => store.read()).toThrow(/timed out waiting for lock/);
    expect(existsSync(lockFile)).toBe(true);
  }, 10_000);
});
