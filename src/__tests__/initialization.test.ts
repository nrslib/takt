/**
 * Tests for initialization module
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, rmSync, existsSync, writeFileSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseDocument } from 'yaml';

// Mock the home directory to use a temp directory
const testHomeDir = join(tmpdir(), `takt-test-${Date.now()}`);
const testTaktDir = join(testHomeDir, '.takt');

vi.mock('node:os', async () => {
  const actual = await vi.importActual('node:os');
  return {
    ...actual,
    homedir: () => testHomeDir,
  };
});

// Mock the prompt to avoid interactive input
vi.mock('../shared/prompt/index.js', () => ({
  selectOptionWithDefault: vi.fn().mockResolvedValue('ja'),
}));

// Import after mocks are set up
const { initProjectDirs, needsLanguageSetup, promptProviderSelection } = await import('../infra/config/global/initialization.js');
const { getGlobalConfigDir, getGlobalConfigPath } = await import('../infra/config/paths.js');
const { copyProjectResourcesToDir, getLanguageResourcesDir, getProjectResourcesDir } = await import('../infra/resources/index.js');
const { selectOptionWithDefault } = await import('../shared/prompt/index.js');

describe('initialization', () => {
  beforeEach(() => {
    // Create test home directory
    mkdirSync(testHomeDir, { recursive: true });
  });

  afterEach(() => {
    // Clean up test directory
    if (existsSync(testHomeDir)) {
      rmSync(testHomeDir, { recursive: true });
    }
  });

  describe('needsLanguageSetup', () => {
    it('should return true when config.yaml does not exist', () => {
      expect(needsLanguageSetup()).toBe(true);
    });

    it('should return false when config.yaml exists', () => {
      mkdirSync(testTaktDir, { recursive: true });
      writeFileSync(getGlobalConfigPath(), 'language: en\n', 'utf-8');
      expect(needsLanguageSetup()).toBe(false);
    });
  });

  describe('promptProviderSelection', () => {
    it('should offer supported providers and return the selected provider', async () => {
      vi.mocked(selectOptionWithDefault).mockResolvedValueOnce('kiro');

      const result = await promptProviderSelection();

      expect(result).toBe('kiro');
      expect(selectOptionWithDefault).toHaveBeenCalledWith(
        expect.stringMatching(/\S/u),
        expect.arrayContaining([
          expect.objectContaining({ value: 'claude-sdk' }),
          expect.objectContaining({ value: 'claude-headless' }),
          expect.objectContaining({ value: 'claude-terminal' }),
          expect.objectContaining({ value: 'kiro' }),
          expect.objectContaining({ value: 'deepseek-harness' }),
        ]),
        'claude-sdk',
      );
    });
  });

});

describe('project credentials initialization', () => {
  const credentialsPath = '.takt/credentials.yaml';

  it.skipIf(process.platform === 'win32')('creates the project credentials file with mode 0600', () => {
    const project = join(getGlobalConfigDir(), 'project');
    mkdirSync(project);

    initProjectDirs(project);

    const stat = statSync(join(project, credentialsPath), { throwIfNoEntry: false });
    expect(stat?.isFile()).toBe(true);
    expect(stat && (stat.mode & 0o777)).toBe(0o600);
  });

  it('preserves a user-owned credentials file on repeated project initialization', () => {
    const project = join(getGlobalConfigDir(), 'project');
    mkdirSync(join(project, '.takt'), { recursive: true });
    const path = join(project, credentialsPath);
    const content = 'openai_api_key: fixture-existing-project-credential\n';
    writeFileSync(path, content, { mode: 0o640 });
    const beforeMode = statSync(path).mode & 0o777;

    initProjectDirs(project);
    initProjectDirs(project);

    expect(readFileSync(path, 'utf-8') === content).toBe(true);
    expect(statSync(path).mode & 0o777).toBe(beforeMode);
  });

  it('provides a repository credentials sample with names and only empty values', () => {
    const sample = new URL('../../.takt/credentials.sample.yaml', import.meta.url);
    expect(existsSync(sample)).toBe(true);
    const document = parseDocument(readFileSync(sample, 'utf-8'));
    expect(document.errors.length).toBe(0);
    const parsed: unknown = document.toJS();
    expect(parsed !== null && typeof parsed === 'object' && Object.hasOwn(parsed, 'openai_api_key')).toBe(true);
    expect(containsOnlyEmptyCredentialValues(parsed)).toBe(true);
  });
});

function containsOnlyEmptyCredentialValues(value: unknown): boolean {
  if (value === null || value === '') return true;
  if (typeof value !== 'object' || Array.isArray(value)) return false;
  const children: unknown[] = Object.values(value);
  return children.length > 0 && children.every(containsOnlyEmptyCredentialValues);
}

describe('copyProjectResourcesToDir', () => {
  const testProjectDir = join(tmpdir(), `takt-project-test-${Date.now()}`);

  beforeEach(() => {
    mkdirSync(testProjectDir, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(testProjectDir)) {
      rmSync(testProjectDir, { recursive: true });
    }
  });

  it('should rename dotgitignore to .gitignore during copy', () => {
    const resourcesDir = getProjectResourcesDir();
    if (!existsSync(join(resourcesDir, 'dotgitignore'))) {
      return; // Skip if resource file doesn't exist
    }

    copyProjectResourcesToDir(testProjectDir);

    expect(existsSync(join(testProjectDir, '.gitignore'))).toBe(true);
    expect(existsSync(join(testProjectDir, 'dotgitignore'))).toBe(false);
  });
});

describe('getLanguageResourcesDir', () => {
  it('should return correct path for English', () => {
    const path = getLanguageResourcesDir('en');
    expect(path).toContain(join('builtins', 'en'));
  });

  it('should return correct path for Japanese', () => {
    const path = getLanguageResourcesDir('ja');
    expect(path).toContain(join('builtins', 'ja'));
  });
});
