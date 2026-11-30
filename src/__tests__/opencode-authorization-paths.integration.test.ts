import { afterEach, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDarwinAuthorizationPathProtected } from '../infra/opencode/authorization-paths.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

it.runIf(process.platform === 'darwin')('uses the actual volume for existing and uncreated authorization names', async () => {
  const root = mkdtempSync(join(tmpdir(), 'takt-volume-authorization-')); roots.push(root);
  const goals = join(root, '.takt/goals'); mkdirSync(goals, { recursive: true });
  const existing = join(goals, 'note.md'); writeFileSync(existing, 'protected');
  const alias = join(root, '.TAKT/goals/note.md');
  const aliases = existsSync(alias) && statSync(alias).ino === statSync(existing).ino;
  const tasks = join(root, '.takt/tasks.yaml');
  const upperTasks = join(root, '.TAKT/TASKS.YAML');
  expect(await isDarwinAuthorizationPathProtected(alias, [goals])).toBe(aliases);
  expect(await isDarwinAuthorizationPathProtected(upperTasks, [tasks])).toBe(aliases);
  expect(existsSync(tasks)).toBe(false);
  if (!aliases) mkdirSync(join(root, '.TAKT'), { recursive: true });
  writeFileSync(upperTasks, 'created');
  expect(existsSync(tasks)).toBe(aliases);
  expect(readFileSync(existing, 'utf8')).toBe('protected');
});
