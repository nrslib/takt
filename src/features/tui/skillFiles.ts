import { lstat, readFile, readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isPathInside } from '../../shared/utils/pathBoundary.js';
import { isValidSkillName, type SkillTool } from './skillInput.js';

const SKILL_FILE = 'SKILL.md';
const SKILL_ROOTS: Readonly<Record<SkillTool, readonly string[]>> = {
  claude: ['.claude/skills'],
  codex: ['.agents/skills', '.codex/skills'],
  opencode: ['.config/opencode/skills'],
};

export class SkillReadError extends Error {
  constructor(readonly paths: readonly string[], cause: unknown) {
    super('Unable to read the requested skill', { cause });
    this.name = 'SkillReadError';
  }
}

export interface LoadedSkill {
  readonly directory: string;
  readonly content: string;
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function resolveRoot(home: string, relativeRoot: string): Promise<string | null> {
  const root = join(home, relativeRoot);
  if (!await exists(root)) return null;
  const resolved = await realpath(root);
  const expected = join(await realpath(home), relativeRoot);
  if (resolved !== expected || !(await stat(resolved)).isDirectory()) {
    throw new Error('Skill root resolves outside its fixed location or is not a directory');
  }
  return resolved;
}

async function resolveSkill(root: string, name: string): Promise<{ directory: string; path: string } | null> {
  const candidate = join(root, name);
  if (!await exists(candidate)) return null;
  const directory = await realpath(candidate);
  if (!isPathInside(root, directory) || directory === root || !(await stat(directory)).isDirectory()) {
    throw new Error('Skill directory is outside its root or is not a directory');
  }
  const candidateFile = join(directory, SKILL_FILE);
  if (!await exists(candidateFile)) return null;
  const path = await realpath(candidateFile);
  if (!isPathInside(root, path) || !(await stat(path)).isFile()) {
    throw new Error('Skill file is outside its root or is not a regular file');
  }
  return { directory, path };
}

export async function loadSkill(tool: SkillTool, name: string): Promise<LoadedSkill> {
  const home = homedir();
  const roots = SKILL_ROOTS[tool];
  const paths = roots.map((root) => join(home, root, name, SKILL_FILE));
  try {
    if (!isValidSkillName(name)) throw new Error('Invalid skill name');
    for (const relativeRoot of roots) {
      const root = await resolveRoot(home, relativeRoot);
      if (root === null) continue;
      const skill = await resolveSkill(root, name);
      if (skill !== null) return { directory: skill.directory, content: await readFile(skill.path, 'utf8') };
    }
    throw new Error('Skill does not exist in its fixed locations');
  } catch (cause) {
    throw new SkillReadError(paths, cause);
  }
}

export async function listSkillNames(tool: SkillTool): Promise<readonly string[]> {
  const home = homedir();
  const names = new Set<string>();
  for (const relativeRoot of SKILL_ROOTS[tool]) {
    try {
      const root = await resolveRoot(home, relativeRoot);
      if (root === null) continue;
      const entries = await readdir(root, { withFileTypes: true });
      for (const entry of entries) {
        if (!isValidSkillName(entry.name) || (!entry.isDirectory() && !entry.isSymbolicLink())) continue;
        try {
          if (await resolveSkill(root, entry.name) !== null) names.add(entry.name);
        } catch {
          // Unsafe or inaccessible entries cannot be offered for completion.
        }
      }
    } catch {
      // Completion remains available from other fixed roots when one cannot be listed.
    }
  }
  return [...names].sort();
}
