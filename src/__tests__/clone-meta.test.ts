import { beforeEach, expect, it, vi } from 'vitest';
import { readClonePathInventory } from '../infra/task/clone-meta.js';

const doubles = vi.hoisted(() => ({ entries: vi.fn(), read: vi.fn() }));
vi.mock('node:fs', () => ({ readdirSync: doubles.entries, readFileSync: doubles.read }));
vi.mock('../shared/utils/index.js', () => ({ createLogger: () => ({ info: vi.fn(), debug: vi.fn() }) }));

beforeEach(() => {
  vi.resetAllMocks();
  doubles.entries.mockReturnValue(['branch.json', 'branch.json.tmp']);
  doubles.read.mockReturnValue(JSON.stringify({ branch: 'takt/owned', clonePath: '/repo/custom-clone' }));
});

it('reads persisted clone paths while excluding temporary publications', () => {
  expect(readClonePathInventory('/repo')).toEqual({ paths: ['/repo/custom-clone'], hasUnknownPath: false });
  expect(doubles.read).toHaveBeenCalledExactlyOnceWith('/repo/.takt/clone-meta/branch.json', 'utf8');
});

it('returns no paths when no clone metadata directory exists', () => {
  doubles.entries.mockImplementation(() => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); });
  expect(readClonePathInventory('/repo')).toEqual({ paths: [], hasUnknownPath: false });
});

it.each([null, {}, { clonePath: '../clone' }])('reports an unknown clone path for invalid metadata %j', (value) => {
  doubles.read.mockReturnValue(JSON.stringify(value));
  expect(readClonePathInventory('/repo')).toEqual({ paths: [], hasUnknownPath: true });
});

it('retains known paths when another clone metadata file has malformed JSON', () => {
  doubles.entries.mockReturnValue(['damaged.json', 'branch.json']);
  doubles.read.mockReturnValueOnce('{');
  expect(readClonePathInventory('/repo')).toEqual({ paths: ['/repo/custom-clone'], hasUnknownPath: true });
});

it.each(['directory', 'file'] as const)('propagates %s access errors', (source) => {
  const error = Object.assign(new Error('unreadable metadata'), { code: 'EACCES' });
  doubles[source === 'directory' ? 'entries' : 'read'].mockImplementation(() => { throw error; });
  expect(() => readClonePathInventory('/repo')).toThrow(error);
});
