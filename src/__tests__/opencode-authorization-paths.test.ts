import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { isDarwinAuthorizationPathProtected } from '../infra/opencode/authorization-paths.js';

const doubles = vi.hoisted(() => ({ native: vi.fn(), exec: vi.fn() }));
vi.mock('node:fs', () => ({ realpathSync: { native: doubles.native } }));
vi.mock('node:child_process', () => ({ execFile: doubles.exec }));

let sensitive: boolean;
let populated: boolean;
beforeEach(() => {
  vi.resetAllMocks(); sensitive = true; populated = true;
  doubles.native.mockImplementation((value: string) => {
    const entries = ['/', '/repo'];
    if (populated) entries.push('/repo/.takt', '/repo/.takt/goals', '/repo/.takt/goals/note.md', '/repo/.git', '/repo/.git/config');
    if (populated && sensitive) entries.push('/repo/.TAKT', '/repo/.TAKT/goals', '/repo/.TAKT/goals/note.md', '/repo/.GIT', '/repo/.GIT/config');
    const found = entries.find(entry => sensitive ? entry === value : entry.toLowerCase() === value.toLowerCase());
    if (found === undefined) throw Object.assign(new Error('Missing fixture path'), { code: 'ENOENT' });
    return found;
  });
  doubles.exec.mockImplementation((_command: string, _args: string[], _options: unknown, callback: (error: Error | null, stdout: string) => void) => {
    callback(null, JSON.stringify(sensitive));
  });
});
afterEach(() => vi.restoreAllMocks());

it.each([true, false].flatMap(caseSensitive => [true, false].flatMap(exists => [
  { caseSensitive, exists, root: '/repo/.takt/goals', target: '/repo/.TAKT/goals/note.md' },
  { caseSensitive, exists, root: '/repo/.takt/goals', target: '/repo/.TAKT/GOALS/new/goal.json' },
  { caseSensitive, exists, root: '/repo/.git', target: '/repo/.GIT/config' },
])) )('uses the filesystem for $target (sensitive=$caseSensitive, populated=$exists)', async ({ caseSensitive, exists, root, target }) => {
  sensitive = caseSensitive; populated = exists;
  expect(await isDarwinAuthorizationPathProtected(target, [root])).toBe(!caseSensitive);
  expect(await isDarwinAuthorizationPathProtected(root + '/new', [root])).toBe(true);
});

it.each([true, false])('protects an uncreated tasks file only when its spelling aliases the record (sensitive=%s)', async caseSensitive => {
  sensitive = caseSensitive;
  expect(await isDarwinAuthorizationPathProtected('/repo/.TAKT/TASKS.YAML', ['/repo/.takt/tasks.yaml'])).toBe(!caseSensitive);
  if (!caseSensitive) expect(doubles.exec).toHaveBeenCalledWith('/usr/bin/osascript', expect.arrayContaining(['-l', 'JavaScript', '/repo/.takt']),
    expect.objectContaining({ timeout: 10_000, maxBuffer: 4096 }), expect.any(Function));
});

it('does not query a volume for an unrelated path or a definite protected path', async () => {
  doubles.exec.mockImplementation(() => { throw new Error('Unavailable volume lookup'); });
  expect(await isDarwinAuthorizationPathProtected('/repo/main.ts', ['/repo/.takt/tasks.yaml', '/repo/.takt/goals'])).toBe(false);
  expect(await isDarwinAuthorizationPathProtected('/repo/.takt/goals/new.json', ['/repo/.takt/goals'])).toBe(true);
  expect(await isDarwinAuthorizationPathProtected('/repo/.takt/tasks.yaml-other', ['/repo/.takt/tasks.yaml'])).toBe(false);
  expect(doubles.exec).not.toHaveBeenCalled();
});

it('uses each existing ancestor volume instead of reusing the first volume result', async () => {
  doubles.native.mockImplementation((value: string) => {
    if (['/', '/sensitive', '/insensitive'].includes(value)) return value;
    throw Object.assign(new Error('Missing path'), { code: 'ENOENT' });
  });
  doubles.exec.mockImplementation((_cmd: string, args: string[], _options: unknown, callback: (error: Error | null, stdout: string) => void) => {
    callback(null, JSON.stringify(args.at(-1) === '/sensitive'));
  });
  for (const [root, expected] of [['/insensitive', true], ['/sensitive', false]] as const) {
    expect(await isDarwinAuthorizationPathProtected(root + '/.TAKT/TASKS.YAML', [root + '/.takt/tasks.yaml'])).toBe(expected);
  }
});

it.each(['null', '{}', '0', '', 'unavailable'])('rejects an absent or invalid volume attribute %j', async output => {
  populated = false;
  doubles.exec.mockImplementation((_cmd: string, _args: string[], _options: unknown, callback: (error: Error | null, stdout: string) => void) => callback(null, output));
  await expect(isDarwinAuthorizationPathProtected('/repo/.TAKT/TASKS.YAML', ['/repo/.takt/tasks.yaml'])).rejects.toThrow();
});

it('propagates a failed volume lookup and filesystem errors', async () => {
  populated = false;
  const error = new Error('Volume lookup failed');
  doubles.exec.mockImplementation((_cmd: string, _args: string[], _options: unknown, callback: (error: Error | null, stdout: string) => void) => callback(error, 'false'));
  await expect(isDarwinAuthorizationPathProtected('/repo/.TAKT/TASKS.YAML', ['/repo/.takt/tasks.yaml'])).rejects.toBe(error);
  doubles.native.mockImplementation(() => { throw Object.assign(error, { code: 'EACCES' }); });
  await expect(isDarwinAuthorizationPathProtected('/repo/main.ts', ['/repo/.takt/goals'])).rejects.toBe(error);
});
