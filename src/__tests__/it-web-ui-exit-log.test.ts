import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

const webUiModule = new URL('../../dist/features/web-ui/index.js', import.meta.url).href;
const stop = `
  const result = await stopWebUi();
  if (result.disposition !== 'stopped') throw new Error('Web UI did not stop');
`;
const syntheticFailure = 'diagnostic-test-failure';
let configDirectory: string;

beforeEach(() => {
  configDirectory = mkdtempSync(join(tmpdir(), 'takt-web-ui-exit-'));
});

afterEach(() => {
  rmSync(configDirectory, { recursive: true, force: true });
});

function runWebUi(action: string, expectedExit: number | NodeJS.Signals, startup = 'await startWebUi({ port: 0 });') {
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', `
    import { startWebUi, stopWebUi } from ${JSON.stringify(webUiModule)};
    ${startup}
    ${action}
  `], {
    cwd: configDirectory,
    env: { ...process.env, TAKT_CONFIG_DIR: configDirectory, NODE_OPTIONS: '' },
    encoding: 'utf8',
    timeout: 15_000,
    killSignal: 'SIGKILL',
  });
  expect(child.error).toBeUndefined();
  expect(child, child.stderr).toMatchObject(typeof expectedExit === 'number'
    ? { signal: null, status: expectedExit }
    : { signal: expectedExit, status: null });
  return child;
}

function duringEndpointPublication(action: string): string {
  return `
    const { default: fs } = await import('node:fs/promises');
    const { syncBuiltinESMExports } = await import('node:module');
    const { basename } = await import('node:path');
    const writeFile = fs.writeFile;
    fs.writeFile = async (path, ...args) => {
      if (basename(path).startsWith('endpoint.json.')) {
        ${action}
      }
      return writeFile(path, ...args);
    };
    syncBuiltinESMExports();
  `;
}

function logPath(): string {
  return join(configDirectory, 'logs', 'web-ui-exit.jsonl');
}

function readExitRecords(): unknown[] {
  return readFileSync(logPath(), 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line) as unknown);
}

const timestamp = expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u);

it('appends a stop request each time the Web UI is stopped', () => {
  const first = runWebUi(stop, 0);
  const second = runWebUi(stop, 0);

  expect(readExitRecords()).toEqual([
    { timestamp, pid: first.pid, reason: 'stop-request' },
    { timestamp, pid: second.pid, reason: 'stop-request' },
  ]);
  if (process.platform !== 'win32') expect(statSync(logPath()).mode & 0o077).toBe(0);
});

it('starts the next log record on its own line after an incomplete write', () => {
  const completeLine = '{"timestamp":"2026-01-01T00:00:00.000Z","pid":1,"reason":"stop-request"}';
  const incompleteLine = '{"timestamp":"2026-01-01T00:01:00.000Z","pid":';
  mkdirSync(join(configDirectory, 'logs'));
  writeFileSync(logPath(), `${completeLine}\n${incompleteLine}`);

  const child = runWebUi(stop, 0);

  const lines = readFileSync(logPath(), 'utf8').trimEnd().split('\n');
  expect(lines).toEqual([completeLine, incompleteLine, expect.any(String)]);
  expect(JSON.parse(lines[2]!)).toEqual({ timestamp, pid: child.pid, reason: 'stop-request' });
});

it.skipIf(process.platform === 'win32').each(['SIGINT', 'SIGTERM'])(
  'records %s and preserves graceful shutdown',
  (signal) => {
    const child = runWebUi(`process.kill(process.pid, ${JSON.stringify(signal)});`, 0);

    expect(readExitRecords()).toEqual([{ timestamp, pid: child.pid, reason: 'signal', signal }]);
  },
);

it.skipIf(process.platform === 'win32')('records SIGHUP and preserves termination by that signal', () => {
  const child = runWebUi("process.kill(process.pid, 'SIGHUP');", 'SIGHUP');

  expect(readExitRecords()).toEqual([{ timestamp, pid: child.pid, reason: 'signal', signal: 'SIGHUP' }]);
});

it.skipIf(process.platform === 'win32')('preserves an existing one-shot SIGHUP listener and the next signal', () => {
  const child = runWebUi(`
    process.kill(process.pid, 'SIGHUP');
    await handled;
    process.kill(process.pid, 'SIGHUP');
  `, 'SIGHUP', `
    const handled = new Promise((resolve) => process.once('SIGHUP', resolve));
    await startWebUi({ port: 0 });
  `);

  expect(readExitRecords()).toEqual([
    { timestamp, pid: child.pid, reason: 'signal', signal: 'SIGHUP' },
    { timestamp, pid: child.pid, reason: 'signal', signal: 'SIGHUP' },
  ]);
});

it.each([
  ['uncaughtException', `setImmediate(() => { throw failure; });`],
  ['unhandledRejection', `void Promise.reject(failure);`],
])('records %s without saving the original exception', (reason, action) => {
  const child = runWebUi(`
    const failure = new TypeError('${syntheticFailure}');
    failure.name = 'custom-diagnostic-test-name';
    failure.code = 'custom-diagnostic-test-code';
    ${action}
  `, 1);

  expect(child.stderr).toContain(syntheticFailure);
  expect(readExitRecords()).toEqual([{ timestamp, pid: child.pid, reason, exceptionType: 'TypeError' }]);
});

it('records the Node.js system error code for a failed file operation', () => {
  const child = runWebUi(`
    const { readFileSync } = await import('node:fs');
    setImmediate(() => readFileSync('missing-diagnostic-test-file'));
  `, 1);

  expect(readExitRecords()).toEqual([
    { timestamp, pid: child.pid, reason: 'uncaughtException', exceptionType: 'Error', errorCode: 'ENOENT' },
  ]);
});

it('does not evaluate an exception code getter', () => {
  const child = runWebUi(`
    const failure = new Error('${syntheticFailure}');
    Object.defineProperty(failure, 'code', { get: () => process.exit(23) });
    setImmediate(() => { throw failure; });
  `, 1);

  expect(child.stderr).toContain(syntheticFailure);
  expect(readExitRecords()).toEqual([{ timestamp, pid: child.pid, reason: 'uncaughtException', exceptionType: 'Error' }]);
});

it.skipIf(process.platform === 'win32')('reports interrupted startup and removes monitoring after SIGTERM during publication', () => {
  const child = runWebUi(`
    setImmediate(() => { throw new Error('${syntheticFailure}'); });
  `, 1, `
    const { default: assert } = await import('node:assert/strict');
    ${duringEndpointPublication(`
      const { once } = await import('node:events');
      const received = once(process, 'SIGTERM');
      process.kill(process.pid, 'SIGTERM');
      await received;
    `)}
    await assert.rejects(startWebUi({ port: 0 }), { name: 'WebUiStartupInterruptedError' });
    const { access } = await import('node:fs/promises');
    await assert.rejects(access('web-ui/instance.json'), { code: 'ENOENT' });
  `);

  expect(child.stderr).toContain(syntheticFailure);
  expect(readExitRecords()).toEqual([{ timestamp, pid: child.pid, reason: 'signal', signal: 'SIGTERM' }]);
});

it('lets a successor publish while the stopped instance is still preparing its endpoint', () => {
  const child = runWebUi('', 0, `
    const { default: assert } = await import('node:assert/strict');
    const { once } = await import('node:events');
    const { createServer } = await import('node:net');
    const { readFile, readdir } = await import('node:fs/promises');
    const reservation = createServer().listen(0, '127.0.0.1');
    await once(reservation, 'listening');
    const { port } = reservation.address();
    const closed = once(reservation, 'close');
    reservation.close();
    await closed;

    const preparing = Promise.withResolvers();
    const resume = Promise.withResolvers();
    let firstPublication = true;
    ${duringEndpointPublication(`
      if (firstPublication) {
        firstPublication = false;
        await writeFile(path, ...args);
        preparing.resolve();
        await resume.promise;
        return;
      }
    `)}
    const interrupted = assert.rejects(startWebUi({ port }), { name: 'WebUiStartupInterruptedError' });
    await preparing.promise;
    let endpoint;
    try {
      ${stop}
      await startWebUi({ port });
      endpoint = await readFile('web-ui/endpoint.json', 'utf8');
    } finally {
      resume.resolve();
    }

    await interrupted;
    assert.equal(await readFile('web-ui/endpoint.json', 'utf8'), endpoint);
    assert.ok(!(await readdir('web-ui')).some((name) => name.startsWith('endpoint.json.')));
    ${stop}
  `);

  expect(readExitRecords()).toEqual([
    { timestamp, pid: child.pid, reason: 'stop-request' },
    { timestamp, pid: child.pid, reason: 'stop-request' },
  ]);
});

it('tears down monitoring when endpoint publication fails', () => {
  const child = runWebUi(`
    setImmediate(() => { throw new Error('${syntheticFailure}'); });
  `, 1, `
    const publicationFailure = new Error('fixture publication failure');
    ${duringEndpointPublication('throw publicationFailure;')}
    try {
      await startWebUi({ port: 0 });
      throw new Error('Web UI startup succeeded despite the publication failure');
    } catch (error) {
      if (error !== publicationFailure) throw error;
    }
  `);

  expect(child.stderr).toContain(syntheticFailure);
  expect(existsSync(logPath())).toBe(false);
});

it('stops monitoring exceptions once the Web UI is closed', () => {
  const child = runWebUi(`
    ${stop}
    setImmediate(() => { throw new Error('${syntheticFailure}'); });
  `, 1);

  expect(child.stderr).toContain(syntheticFailure);
  expect(readExitRecords()).toEqual([{ timestamp, pid: child.pid, reason: 'stop-request' }]);
});

it('stops when the exit log cannot be written', () => {
  mkdirSync(logPath(), { recursive: true });

  runWebUi(stop, 0);
});
