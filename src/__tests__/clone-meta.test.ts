import { beforeEach, expect, it, vi } from 'vitest';
import { readClonePaths } from '../infra/task/clone-meta.js';

const doubles = vi.hoisted(() => ({ entries: vi.fn(), read: vi.fn() }));
vi.mock('node:fs', () => ({ readdirSync: doubles.entries, readFileSync: doubles.read }));
vi.mock('../shared/utils/index.js', () => ({ createLogger: () => ({ info: vi.fn(), debug: vi.fn() }) }));

beforeEach(() => {
  vi.resetAllMocks();
  doubles.entries.mockReturnValue(['branch.json', 'branch.json.tmp']);
  doubles.read.mockReturnValue(JSON.stringify({ branch: 'takt/owned', clonePath: '/repo/custom-clone' }));
});

it('reads persisted clone paths while excluding temporary publications', () => {
  expect(readClonePaths('/repo')).toEqual(['/repo/custom-clone']);
  expect(doubles.read).toHaveBeenCalledExactlyOnceWith('/repo/.takt/clone-meta/branch.json', 'utf8');
});

it('returns no paths when no clone metadata directory exists', () => {
  doubles.entries.mockImplementation(() => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); });
  expect(readClonePaths('/repo')).toEqual([]);
});

it.each([null, {}, { clonePath: '../clone' }])('rejects invalid metadata %j', (value) => {
  doubles.read.mockReturnValue(JSON.stringify(value));
  expect(() => readClonePaths('/repo')).toThrow();
});

it('propagates malformed JSON instead of treating a clone as workspace content', () => {
  doubles.read.mockReturnValue('{');
  expect(() => readClonePaths('/repo')).toThrow();
});

it.each(['directory', 'file'] as const)('propagates %s access errors', (source) => {
  const error = Object.assign(new Error('unreadable metadata'), { code: 'EACCES' });
  doubles[source === 'directory' ? 'entries' : 'read'].mockImplementation(() => { throw error; });
  expect(() => readClonePaths('/repo')).toThrow(error);
});
