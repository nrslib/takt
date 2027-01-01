/**
 * Tests for API key authentication feature
 *
 * Tests the resolution logic for Anthropic/OpenAI/OpenCode/Cursor API keys:
 * - Environment variable priority over config.yaml
 * - Config.yaml fallback when env var is not set
 * - Undefined when neither is set
 * - Schema validation for API key fields
 * - existing API keys survive unrelated config updates
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, rmSync, writeFileSync, readFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { GlobalConfigSchema } from '../core/models/index.js';
import { parseCredentialAwareYaml } from '../infra/config/credentials.js';

// Mock paths module to redirect config to temp directory
const testId = randomUUID();
const testDir = join(tmpdir(), `takt-api-key-test-${testId}`);
const taktDir = join(testDir, '.takt');
const configPath = join(taktDir, 'config.yaml');

function createExecutableFile(filename: string): string {
  const filePath = join(testDir, filename);
  writeFileSync(filePath, '#!/bin/sh\necho codex\n', 'utf-8');
  chmodSync(filePath, 0o755);
  return filePath;
}

function createNonExecutableFile(filename: string): string {
  const filePath = join(testDir, filename);
  writeFileSync(filePath, '#!/bin/sh\necho codex\n', 'utf-8');
  chmodSync(filePath, 0o644);
  return filePath;
}

vi.mock('../infra/config/paths.js', async (importOriginal) => {
  const original = await importOriginal() as Record<string, unknown>;
  return {
    ...original,
    getGlobalConfigPath: () => configPath,
    getGlobalConfigDir: () => taktDir,
    getTaktDir: () => taktDir,
  };
});

// Import after mocking
const {
  loadGlobalConfig,
  saveGlobalConfig,
  resolveAnthropicApiKey,
  resolveOpenaiApiKey,
  resolveCodexCliPath,
  resolveClaudeCliPath,
  resolveCursorCliPath,
  resolveCopilotCliPath,
  resolveCopilotGithubToken,
  resolveDevinCliPath,
  resolveOpencodeApiKey,
  resolveCursorApiKey,
  validateCliPath,
  invalidateGlobalConfigCache,
} = await import('../infra/config/global/globalConfig.js');
const { resolveConfigValue, resolveConfigValueWithSource } = await import('../infra/config/resolveConfigValue.js');

describe('credential-aware YAML parsing', () => {
  it('rejects multiple YAML documents without including document values in the error', () => {
    const source = 'openai_api_key: fixture-first-secret\n---\nopenai_api_key: fixture-second-secret\n';

    let message = '';
    try {
      parseCredentialAwareYaml(source, 'credentials.yaml');
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }

    expect(message).toContain('failed to parse credentials.yaml');
    expect(message).not.toContain('fixture-first-secret');
    expect(message).not.toContain('fixture-second-secret');
  });
});

describe('credential files in typed config resolution', () => {
  beforeEach(() => {
    mkdirSync(taktDir, { recursive: true });
    vi.stubEnv('TAKT_CONFIG_DIR', taktDir);
    invalidateGlobalConfigCache();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    invalidateGlobalConfigCache();
    rmSync(testDir, { recursive: true, force: true });
  });

  it.each([
    ['gemini', 'geminiApiKey', 'gemini_api_key', 'GEMINI_API_KEY'],
    ['google', 'googleApiKey', 'google_api_key', 'GOOGLE_API_KEY'],
    ['groq', 'groqApiKey', 'groq_api_key', 'GROQ_API_KEY'],
    ['openrouter', 'openrouterApiKey', 'openrouter_api_key', 'OPENROUTER_API_KEY'],
  ] as const)('resolves the %s key and reports the source after removing each higher-priority value', (provider, field, yamlKey, nativeEnv) => {
    const taktEnv = `TAKT_${nativeEnv}`;
    const project = join(testDir, 'project');
    const local = join(project, '.takt');
    mkdirSync(local, { recursive: true });
    const projectFile = join(local, 'credentials.yaml');
    const globalFile = join(taktDir, 'credentials.yaml');
    const legacy = 'fixture-legacy-credential';
    const nodeWarning = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    const consoleWarning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    function expectResolution(value: string | undefined, source: 'env' | 'project' | 'global' | 'default'): void {
      const resolved = resolveConfigValueWithSource(project, field);
      expect(resolved.source).toBe(source);
      expect(resolved.value === value).toBe(true);
      expect(resolveConfigValue(project, field) === value).toBe(true);
    }

    vi.stubEnv(taktEnv, 'fixture-takt-credential');
    vi.stubEnv(nativeEnv, 'fixture-native-credential');
    writeFileSync(projectFile, `${yamlKey}: fixture-project-credential\n`);
    writeFileSync(globalFile, `${yamlKey}: fixture-global-credential\n`);
    writeFileSync(configPath, `${yamlKey}: ${legacy}\n`);

    expectResolution('fixture-takt-credential', 'env');
    vi.stubEnv(taktEnv, undefined);
    expectResolution('fixture-native-credential', 'env');
    vi.stubEnv(nativeEnv, undefined);
    expectResolution('fixture-project-credential', 'project');
    writeFileSync(projectFile, `daemon: { remote_worker: { credentials: { providers: { ${provider}: fixture-worker-credential } } } }\n`);
    expectResolution('fixture-global-credential', 'global');

    const messages = [...nodeWarning.mock.calls, ...consoleWarning.mock.calls].map((args) => args.map(String).join(' '));
    expect(messages.some((message) =>
      message.includes('config.yaml') && message.includes(yamlKey) && message.includes('credentials.yaml')
      && /next (?:release|version)/iu.test(message) && /error|reject/iu.test(message))).toBe(true);
    expect(messages.some((message) => message.includes(legacy))).toBe(false);

    rmSync(globalFile);
    expectResolution(legacy, 'global');
    invalidateGlobalConfigCache();
    expect(loadGlobalConfig()[field] === legacy).toBe(true);
    writeFileSync(configPath, '{}\n');
    invalidateGlobalConfigCache();
    expectResolution(undefined, 'default');
  });
});

describe('GlobalConfigSchema API key fields', () => {
  it('should accept config without API keys', () => {
    const result = GlobalConfigSchema.parse({
      language: 'en',
    });
    expect(result.anthropic_api_key).toBeUndefined();
    expect(result.openai_api_key).toBeUndefined();
    expect(result.gemini_api_key).toBeUndefined();
    expect(result.google_api_key).toBeUndefined();
    expect(result.groq_api_key).toBeUndefined();
    expect(result.openrouter_api_key).toBeUndefined();
  });

  it('should accept config with anthropic_api_key', () => {
    const result = GlobalConfigSchema.parse({
      language: 'en',
      anthropic_api_key: 'sk-ant-test-key',
    });
    expect(result.anthropic_api_key).toBe('sk-ant-test-key');
  });

  it('should accept config with openai_api_key', () => {
    const result = GlobalConfigSchema.parse({
      language: 'en',
      openai_api_key: 'sk-openai-test-key',
    });
    expect(result.openai_api_key).toBe('sk-openai-test-key');
  });

  it('should accept config with both API keys', () => {
    const result = GlobalConfigSchema.parse({
      language: 'en',
      anthropic_api_key: 'sk-ant-key',
      openai_api_key: 'sk-openai-key',
    });
    expect(result.anthropic_api_key).toBe('sk-ant-key');
    expect(result.openai_api_key).toBe('sk-openai-key');
  });

  it('should accept config with global API key fields', () => {
    const result = GlobalConfigSchema.parse({
      language: 'en',
      gemini_api_key: 'gemini-test-key',
      google_api_key: 'google-test-key',
      groq_api_key: 'groq-test-key',
      openrouter_api_key: 'openrouter-test-key',
    });
    expect(result.gemini_api_key).toBe('gemini-test-key');
    expect(result.google_api_key).toBe('google-test-key');
    expect(result.groq_api_key).toBe('groq-test-key');
    expect(result.openrouter_api_key).toBe('openrouter-test-key');
  });

  it('should accept config with cursor_api_key', () => {
    const result = GlobalConfigSchema.parse({
      language: 'en',
      cursor_api_key: 'cursor-key',
    });
    expect(result.cursor_api_key).toBe('cursor-key');
  });
});

describe('GlobalConfig load/save with API keys', () => {
  beforeEach(() => {
    invalidateGlobalConfigCache();
    mkdirSync(taktDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  it('should load config with API keys from YAML', () => {
    const yaml = [
      'language: en',
      'provider: claude',
      'anthropic_api_key: sk-ant-from-yaml',
      'openai_api_key: sk-openai-from-yaml',
      'gemini_api_key: gemini-from-yaml',
      'google_api_key: google-from-yaml',
      'groq_api_key: groq-from-yaml',
      'openrouter_api_key: openrouter-from-yaml',
      'cursor_api_key: cursor-from-yaml',
    ].join('\n');
    writeFileSync(configPath, yaml, 'utf-8');

    const config = loadGlobalConfig();
    expect(config.anthropicApiKey).toBe('sk-ant-from-yaml');
    expect(config.openaiApiKey).toBe('sk-openai-from-yaml');
    expect(config.geminiApiKey).toBe('gemini-from-yaml');
    expect(config.googleApiKey).toBe('google-from-yaml');
    expect(config.groqApiKey).toBe('groq-from-yaml');
    expect(config.openrouterApiKey).toBe('openrouter-from-yaml');
    expect(config.cursorApiKey).toBe('cursor-from-yaml');
  });

  it('should load config without API keys', () => {
    const yaml = [
      'language: en',
      'provider: claude',
    ].join('\n');
    writeFileSync(configPath, yaml, 'utf-8');

    const config = loadGlobalConfig();
    expect(config.anthropicApiKey).toBeUndefined();
    expect(config.openaiApiKey).toBeUndefined();
    expect(config.geminiApiKey).toBeUndefined();
    expect(config.googleApiKey).toBeUndefined();
    expect(config.groqApiKey).toBeUndefined();
    expect(config.openrouterApiKey).toBeUndefined();
  });

  it('should omit new API keys when saving config', () => {
    // Write initial config
    const yaml = [
      'language: en',
      'provider: claude',
    ].join('\n');
    writeFileSync(configPath, yaml, 'utf-8');

    const config = loadGlobalConfig();
    config.anthropicApiKey = 'sk-ant-saved';
    config.openaiApiKey = 'sk-openai-saved';
    config.geminiApiKey = 'gemini-saved';
    config.googleApiKey = 'google-saved';
    config.groqApiKey = 'groq-saved';
    config.openrouterApiKey = 'openrouter-saved';
    config.cursorApiKey = 'cursor-saved';
    saveGlobalConfig(config);

    const reloaded = loadGlobalConfig();
    for (const key of ['anthropicApiKey', 'openaiApiKey', 'geminiApiKey', 'googleApiKey', 'groqApiKey', 'openrouterApiKey', 'cursorApiKey'] as const) {
      expect(reloaded[key] === undefined).toBe(true);
    }
  });

  it('should not persist API keys when not set', () => {
    const yaml = [
      'language: en',
      'provider: claude',
    ].join('\n');
    writeFileSync(configPath, yaml, 'utf-8');

    const config = loadGlobalConfig();
    saveGlobalConfig(config);

    const content = readFileSync(configPath, 'utf-8');
    expect(content).not.toContain('anthropic_api_key');
    expect(content).not.toContain('openai_api_key');
    expect(content).not.toContain('gemini_api_key');
    expect(content).not.toContain('google_api_key');
    expect(content).not.toContain('groq_api_key');
    expect(content).not.toContain('openrouter_api_key');
    expect(content).not.toContain('cursor_api_key');
  });
});

describe('resolveAnthropicApiKey', () => {
  const originalEnv = process.env['TAKT_ANTHROPIC_API_KEY'];

  beforeEach(() => {
    invalidateGlobalConfigCache();
    mkdirSync(taktDir, { recursive: true });
  });

  afterEach(() => {
    if (originalEnv !== undefined) {
      process.env['TAKT_ANTHROPIC_API_KEY'] = originalEnv;
    } else {
      delete process.env['TAKT_ANTHROPIC_API_KEY'];
    }
    rmSync(testDir, { recursive: true, force: true });
  });

  it('should return env var when set', () => {
    process.env['TAKT_ANTHROPIC_API_KEY'] = 'sk-ant-from-env';
    const yaml = [
      'language: en',
      'provider: claude',
      'anthropic_api_key: sk-ant-from-yaml',
    ].join('\n');
    writeFileSync(configPath, yaml, 'utf-8');

    const key = resolveAnthropicApiKey();
    expect(key).toBe('sk-ant-from-env');
  });

  it('should fall back to config when env var is not set', () => {
    delete process.env['TAKT_ANTHROPIC_API_KEY'];
    const yaml = [
      'language: en',
      'provider: claude',
      'anthropic_api_key: sk-ant-from-yaml',
    ].join('\n');
    writeFileSync(configPath, yaml, 'utf-8');

    const key = resolveAnthropicApiKey();
    expect(key).toBe('sk-ant-from-yaml');
  });

  it('should return undefined when neither env var nor config is set', () => {
    delete process.env['TAKT_ANTHROPIC_API_KEY'];
    const yaml = [
      'language: en',
      'provider: claude',
    ].join('\n');
    writeFileSync(configPath, yaml, 'utf-8');

    const key = resolveAnthropicApiKey();
    expect(key).toBeUndefined();
  });

  it('should return undefined when config file does not exist', () => {
    delete process.env['TAKT_ANTHROPIC_API_KEY'];
    // No config file created
    rmSync(testDir, { recursive: true, force: true });

    const key = resolveAnthropicApiKey();
    expect(key).toBeUndefined();
  });

  it('should throw when config yaml is invalid', () => {
    delete process.env['TAKT_ANTHROPIC_API_KEY'];
    writeFileSync(configPath, 'language: [\n', 'utf-8');

    expect(() => resolveAnthropicApiKey()).toThrow();
  });
});

describe('resolveOpenaiApiKey', () => {
  const originalEnv = process.env['TAKT_OPENAI_API_KEY'];

  beforeEach(() => {
    invalidateGlobalConfigCache();
    mkdirSync(taktDir, { recursive: true });
  });

  afterEach(() => {
    if (originalEnv !== undefined) {
      process.env['TAKT_OPENAI_API_KEY'] = originalEnv;
    } else {
      delete process.env['TAKT_OPENAI_API_KEY'];
    }
    rmSync(testDir, { recursive: true, force: true });
  });

  it('should return env var when set', () => {
    process.env['TAKT_OPENAI_API_KEY'] = 'sk-openai-from-env';
    const yaml = [
      'language: en',
      'provider: claude',
      'openai_api_key: sk-openai-from-yaml',
    ].join('\n');
    writeFileSync(configPath, yaml, 'utf-8');

    const key = resolveOpenaiApiKey();
    expect(key).toBe('sk-openai-from-env');
  });

  it('should fall back to config when env var is not set', () => {
    delete process.env['TAKT_OPENAI_API_KEY'];
    const yaml = [
      'language: en',
      'provider: claude',
      'openai_api_key: sk-openai-from-yaml',
    ].join('\n');
    writeFileSync(configPath, yaml, 'utf-8');

    const key = resolveOpenaiApiKey();
    expect(key).toBe('sk-openai-from-yaml');
  });

  it('should return undefined when neither env var nor config is set', () => {
    delete process.env['TAKT_OPENAI_API_KEY'];
    const yaml = [
      'language: en',
      'provider: claude',
    ].join('\n');
    writeFileSync(configPath, yaml, 'utf-8');

    const key = resolveOpenaiApiKey();
    expect(key).toBeUndefined();
  });

  it('should throw when config yaml is invalid', () => {
    delete process.env['TAKT_OPENAI_API_KEY'];
    writeFileSync(configPath, 'language: [\n', 'utf-8');

    expect(() => resolveOpenaiApiKey()).toThrow();
  });

  it.each([
    ['openai_api_key: [\n', /credentials\.yaml/],
    ['openai_api_key: 123\n', /Expected a string/],
  ] as const)('uses Codex native auth when a lower-priority file is invalid (%#)', (yaml, diagnostic) => {
    const codex = process.env.CODEX_API_KEY;
    const openai = process.env.OPENAI_API_KEY;
    delete process.env.TAKT_OPENAI_API_KEY;
    writeFileSync(join(taktDir, 'credentials.yaml'), yaml);
    try {
      process.env.CODEX_API_KEY = 'fixture-codex-auth';
      process.env.OPENAI_API_KEY = 'fixture-openai-auth';
      expect(resolveOpenaiApiKey() === 'fixture-codex-auth').toBe(true);
      delete process.env.CODEX_API_KEY;
      expect(resolveOpenaiApiKey() === 'fixture-openai-auth').toBe(true);
      delete process.env.OPENAI_API_KEY;
      expect(() => resolveOpenaiApiKey()).toThrow(diagnostic);
    } finally {
      if (codex === undefined) delete process.env.CODEX_API_KEY;
      else process.env.CODEX_API_KEY = codex;
      if (openai === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = openai;
    }
  });
});

describe('resolveCodexCliPath', () => {
  const originalEnv = process.env['TAKT_CODEX_CLI_PATH'];

  beforeEach(() => {
    invalidateGlobalConfigCache();
    mkdirSync(taktDir, { recursive: true });
  });

  afterEach(() => {
    if (originalEnv !== undefined) {
      process.env['TAKT_CODEX_CLI_PATH'] = originalEnv;
    } else {
      delete process.env['TAKT_CODEX_CLI_PATH'];
    }
    rmSync(testDir, { recursive: true, force: true });
  });

  it('should return env var path when set', () => {
    const envCodexPath = createExecutableFile('env-codex');
    const configCodexPath = createExecutableFile('config-codex');
    process.env['TAKT_CODEX_CLI_PATH'] = envCodexPath;
    const yaml = [
      'language: en',
      'provider: codex',
      `codex_cli_path: ${configCodexPath}`,
    ].join('\n');
    writeFileSync(configPath, yaml, 'utf-8');

    const path = resolveCodexCliPath();
    expect(path).toBe(envCodexPath);
  });

  it('should fall back to config path when env var is not set', () => {
    delete process.env['TAKT_CODEX_CLI_PATH'];
    const configCodexPath = createExecutableFile('config-codex');
    const yaml = [
      'language: en',
      'provider: codex',
      `codex_cli_path: ${configCodexPath}`,
    ].join('\n');
    writeFileSync(configPath, yaml, 'utf-8');

    const path = resolveCodexCliPath();
    expect(path).toBe(configCodexPath);
  });

  it('should return undefined when neither env var nor config is set', () => {
    delete process.env['TAKT_CODEX_CLI_PATH'];
    const yaml = [
      'language: en',
      'provider: codex',
    ].join('\n');
    writeFileSync(configPath, yaml, 'utf-8');

    const path = resolveCodexCliPath();
    expect(path).toBeUndefined();
  });

  it('should throw when env path is empty', () => {
    process.env['TAKT_CODEX_CLI_PATH'] = '';
    expect(() => resolveCodexCliPath()).toThrow(/must not be empty/i);
  });

  it('should throw when env path does not exist', () => {
    process.env['TAKT_CODEX_CLI_PATH'] = join(testDir, 'missing-codex');
    expect(() => resolveCodexCliPath()).toThrow(/does not exist/i);
  });

  it('should throw when env path points to a directory', () => {
    const dirPath = join(testDir, 'codex-dir');
    mkdirSync(dirPath, { recursive: true });
    process.env['TAKT_CODEX_CLI_PATH'] = dirPath;
    expect(() => resolveCodexCliPath()).toThrow(/executable file/i);
  });

  it('should throw when env path points to a non-executable file', () => {
    process.env['TAKT_CODEX_CLI_PATH'] = createNonExecutableFile('non-executable-codex');
    expect(() => resolveCodexCliPath()).toThrow(/not executable/i);
  });

  it('should throw when env path is relative', () => {
    process.env['TAKT_CODEX_CLI_PATH'] = 'bin/codex';
    expect(() => resolveCodexCliPath()).toThrow(/absolute path/i);
  });

  it('should throw when env path contains control characters', () => {
    process.env['TAKT_CODEX_CLI_PATH'] = '/tmp/codex\nbad';
    expect(() => resolveCodexCliPath()).toThrow(/control characters/i);
  });

  it('should throw when config path is invalid', () => {
    delete process.env['TAKT_CODEX_CLI_PATH'];
    const yaml = [
      'language: en',
      'provider: codex',
      `codex_cli_path: ${join(testDir, 'missing-codex-from-config')}`,
    ].join('\n');
    writeFileSync(configPath, yaml, 'utf-8');

    expect(() => resolveCodexCliPath()).toThrow(/does not exist/i);
  });
});

describe('resolveOpencodeApiKey', () => {
  const originalEnv = process.env['TAKT_OPENCODE_API_KEY'];

  beforeEach(() => {
    invalidateGlobalConfigCache();
    mkdirSync(taktDir, { recursive: true });
  });

  afterEach(() => {
    if (originalEnv !== undefined) {
      process.env['TAKT_OPENCODE_API_KEY'] = originalEnv;
    } else {
      delete process.env['TAKT_OPENCODE_API_KEY'];
    }
    rmSync(testDir, { recursive: true, force: true });
  });

  it('should return env var when set', () => {
    process.env['TAKT_OPENCODE_API_KEY'] = 'sk-opencode-from-env';
    const yaml = [
      'language: en',
      'provider: claude',
      'opencode_api_key: sk-opencode-from-yaml',
    ].join('\n');
    writeFileSync(configPath, yaml, 'utf-8');

    const key = resolveOpencodeApiKey();
    expect(key).toBe('sk-opencode-from-env');
  });

  it('should fall back to config when env var is not set', () => {
    delete process.env['TAKT_OPENCODE_API_KEY'];
    const yaml = [
      'language: en',
      'provider: claude',
      'opencode_api_key: sk-opencode-from-yaml',
    ].join('\n');
    writeFileSync(configPath, yaml, 'utf-8');

    const key = resolveOpencodeApiKey();
    expect(key).toBe('sk-opencode-from-yaml');
  });

  it('should return undefined when neither env var nor config is set', () => {
    delete process.env['TAKT_OPENCODE_API_KEY'];
    const yaml = [
      'language: en',
      'provider: claude',
    ].join('\n');
    writeFileSync(configPath, yaml, 'utf-8');

    const key = resolveOpencodeApiKey();
    expect(key).toBeUndefined();
  });

  it('should throw when config yaml is invalid', () => {
    delete process.env['TAKT_OPENCODE_API_KEY'];
    writeFileSync(configPath, 'language: [\n', 'utf-8');

    expect(() => resolveOpencodeApiKey()).toThrow();
  });
});

describe('resolveCursorApiKey', () => {
  const originalEnv = process.env['TAKT_CURSOR_API_KEY'];

  beforeEach(() => {
    invalidateGlobalConfigCache();
    mkdirSync(taktDir, { recursive: true });
  });

  afterEach(() => {
    if (originalEnv !== undefined) {
      process.env['TAKT_CURSOR_API_KEY'] = originalEnv;
    } else {
      delete process.env['TAKT_CURSOR_API_KEY'];
    }
    rmSync(testDir, { recursive: true, force: true });
  });

  it('should return env var when set', () => {
    process.env['TAKT_CURSOR_API_KEY'] = 'cursor-from-env';
    const yaml = [
      'language: en',
      'provider: cursor',
      'cursor_api_key: cursor-from-yaml',
    ].join('\n');
    writeFileSync(configPath, yaml, 'utf-8');

    const key = resolveCursorApiKey();
    expect(key).toBe('cursor-from-env');
  });

  it('should fall back to config when env var is not set', () => {
    delete process.env['TAKT_CURSOR_API_KEY'];
    const yaml = [
      'language: en',
      'provider: cursor',
      'cursor_api_key: cursor-from-yaml',
    ].join('\n');
    writeFileSync(configPath, yaml, 'utf-8');

    const key = resolveCursorApiKey();
    expect(key).toBe('cursor-from-yaml');
  });

  it('should return undefined when neither env var nor config is set', () => {
    delete process.env['TAKT_CURSOR_API_KEY'];
    const yaml = [
      'language: en',
      'provider: cursor',
    ].join('\n');
    writeFileSync(configPath, yaml, 'utf-8');

    const key = resolveCursorApiKey();
    expect(key).toBeUndefined();
  });

  it('should throw when config yaml is invalid', () => {
    delete process.env['TAKT_CURSOR_API_KEY'];
    writeFileSync(configPath, 'language: [\n', 'utf-8');

    expect(() => resolveCursorApiKey()).toThrow();
  });
});

// ============================================================
// Task 6.1 — validateCliPath unit tests
// ============================================================

describe('validateCliPath', () => {
  beforeEach(() => {
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  it('should return trimmed path for a valid executable', () => {
    const exePath = createExecutableFile('valid-cli');
    const result = validateCliPath(exePath, 'test_cli_path');
    expect(result).toBe(exePath);
  });

  it('should trim whitespace from the path', () => {
    const exePath = createExecutableFile('valid-cli');
    const result = validateCliPath(`  ${exePath}  `, 'test_cli_path');
    expect(result).toBe(exePath);
  });

  it('should throw when path is empty', () => {
    expect(() => validateCliPath('', 'test_cli_path')).toThrow(/must not be empty/i);
  });

  it('should throw when path is only whitespace', () => {
    expect(() => validateCliPath('   ', 'test_cli_path')).toThrow(/must not be empty/i);
  });

  it('should throw when path contains control characters', () => {
    expect(() => validateCliPath('/tmp/cli\nbad', 'test_cli_path')).toThrow(/control characters/i);
  });

  it('should throw when path is relative', () => {
    expect(() => validateCliPath('bin/cli', 'test_cli_path')).toThrow(/absolute path/i);
  });

  it('should throw when path does not exist', () => {
    expect(() => validateCliPath(join(testDir, 'missing'), 'test_cli_path')).toThrow(/does not exist/i);
  });

  it('should throw when path points to a directory', () => {
    const dirPath = join(testDir, 'a-dir');
    mkdirSync(dirPath, { recursive: true });
    expect(() => validateCliPath(dirPath, 'test_cli_path')).toThrow(/executable file/i);
  });

  it('should throw when path points to a non-executable file', () => {
    const filePath = createNonExecutableFile('non-exec');
    expect(() => validateCliPath(filePath, 'test_cli_path')).toThrow(/not executable/i);
  });

  it('should include source name in error messages', () => {
    expect(() => validateCliPath('', 'MY_CUSTOM_SOURCE')).toThrow(/MY_CUSTOM_SOURCE/);
  });
});

// ============================================================
// Task 6.2 — resolveClaudeCliPath / resolveCursorCliPath tests
// ============================================================

describe('resolveClaudeCliPath', () => {
  const originalEnv = process.env['TAKT_CLAUDE_CLI_PATH'];

  beforeEach(() => {
    invalidateGlobalConfigCache();
    mkdirSync(taktDir, { recursive: true });
  });

  afterEach(() => {
    if (originalEnv !== undefined) {
      process.env['TAKT_CLAUDE_CLI_PATH'] = originalEnv;
    } else {
      delete process.env['TAKT_CLAUDE_CLI_PATH'];
    }
    rmSync(testDir, { recursive: true, force: true });
  });

  it('should return env var path when set (highest priority)', () => {
    const envPath = createExecutableFile('env-claude');
    const configPath2 = createExecutableFile('config-claude');
    process.env['TAKT_CLAUDE_CLI_PATH'] = envPath;
    const yaml = [
      'language: en',
      'provider: claude',
      `claude_cli_path: ${configPath2}`,
    ].join('\n');
    writeFileSync(configPath, yaml, 'utf-8');

    const path = resolveClaudeCliPath();
    expect(path).toBe(envPath);
  });

  it('should use global config when env var is not set', () => {
    delete process.env['TAKT_CLAUDE_CLI_PATH'];
    const globalPath = createExecutableFile('global-claude');
    const yaml = [
      'language: en',
      'provider: claude',
      `claude_cli_path: ${globalPath}`,
    ].join('\n');
    writeFileSync(configPath, yaml, 'utf-8');

    const path = resolveClaudeCliPath();
    expect(path).toBe(globalPath);
  });

  it('should return undefined when nothing is set', () => {
    delete process.env['TAKT_CLAUDE_CLI_PATH'];
    const yaml = [
      'language: en',
      'provider: claude',
    ].join('\n');
    writeFileSync(configPath, yaml, 'utf-8');

    const path = resolveClaudeCliPath();
    expect(path).toBeUndefined();
  });

  it('should throw when env path is invalid', () => {
    process.env['TAKT_CLAUDE_CLI_PATH'] = join(testDir, 'missing-claude');
    expect(() => resolveClaudeCliPath()).toThrow(/does not exist/i);
  });
});

describe('resolveCursorCliPath', () => {
  const originalEnv = process.env['TAKT_CURSOR_CLI_PATH'];

  beforeEach(() => {
    invalidateGlobalConfigCache();
    mkdirSync(taktDir, { recursive: true });
  });

  afterEach(() => {
    if (originalEnv !== undefined) {
      process.env['TAKT_CURSOR_CLI_PATH'] = originalEnv;
    } else {
      delete process.env['TAKT_CURSOR_CLI_PATH'];
    }
    rmSync(testDir, { recursive: true, force: true });
  });

  it('should return env var path when set (highest priority)', () => {
    const envPath = createExecutableFile('env-cursor');
    const configPath2 = createExecutableFile('config-cursor');
    process.env['TAKT_CURSOR_CLI_PATH'] = envPath;
    const yaml = [
      'language: en',
      'provider: cursor',
      `cursor_cli_path: ${configPath2}`,
    ].join('\n');
    writeFileSync(configPath, yaml, 'utf-8');

    const path = resolveCursorCliPath();
    expect(path).toBe(envPath);
  });

  it('should use global config when env var is not set', () => {
    delete process.env['TAKT_CURSOR_CLI_PATH'];
    const globalPath = createExecutableFile('global-cursor');
    const yaml = [
      'language: en',
      'provider: cursor',
      `cursor_cli_path: ${globalPath}`,
    ].join('\n');
    writeFileSync(configPath, yaml, 'utf-8');

    const path = resolveCursorCliPath();
    expect(path).toBe(globalPath);
  });

  it('should return undefined when nothing is set', () => {
    delete process.env['TAKT_CURSOR_CLI_PATH'];
    const yaml = [
      'language: en',
      'provider: cursor',
    ].join('\n');
    writeFileSync(configPath, yaml, 'utf-8');

    const path = resolveCursorCliPath();
    expect(path).toBeUndefined();
  });

  it('should throw when env path is invalid', () => {
    process.env['TAKT_CURSOR_CLI_PATH'] = join(testDir, 'missing-cursor');
    expect(() => resolveCursorCliPath()).toThrow(/does not exist/i);
  });
});

describe('resolveCopilotCliPath', () => {
  const originalEnv = process.env['TAKT_COPILOT_CLI_PATH'];

  beforeEach(() => {
    invalidateGlobalConfigCache();
    mkdirSync(taktDir, { recursive: true });
  });

  afterEach(() => {
    if (originalEnv !== undefined) {
      process.env['TAKT_COPILOT_CLI_PATH'] = originalEnv;
    } else {
      delete process.env['TAKT_COPILOT_CLI_PATH'];
    }
    rmSync(testDir, { recursive: true, force: true });
  });

  it('should return env var path when set (highest priority)', () => {
    const envPath = createExecutableFile('env-copilot');
    const configPath2 = createExecutableFile('config-copilot');
    process.env['TAKT_COPILOT_CLI_PATH'] = envPath;
    const yaml = [
      'language: en',
      'provider: copilot',
      `copilot_cli_path: ${configPath2}`,
    ].join('\n');
    writeFileSync(configPath, yaml, 'utf-8');

    const path = resolveCopilotCliPath();
    expect(path).toBe(envPath);
  });

  it('should use global config when env var is not set', () => {
    delete process.env['TAKT_COPILOT_CLI_PATH'];
    const globalPath = createExecutableFile('global-copilot');
    const yaml = [
      'language: en',
      'provider: copilot',
      `copilot_cli_path: ${globalPath}`,
    ].join('\n');
    writeFileSync(configPath, yaml, 'utf-8');

    const path = resolveCopilotCliPath();
    expect(path).toBe(globalPath);
  });

  it('should return undefined when nothing is set', () => {
    delete process.env['TAKT_COPILOT_CLI_PATH'];
    const yaml = [
      'language: en',
      'provider: copilot',
    ].join('\n');
    writeFileSync(configPath, yaml, 'utf-8');

    const path = resolveCopilotCliPath();
    expect(path).toBeUndefined();
  });

  it('should throw when env path is invalid', () => {
    process.env['TAKT_COPILOT_CLI_PATH'] = join(testDir, 'missing-copilot');
    expect(() => resolveCopilotCliPath()).toThrow(/does not exist/i);
  });
});

describe('resolveDevinCliPath', () => {
  const originalEnv = process.env['TAKT_DEVIN_CLI_PATH'];

  beforeEach(() => {
    invalidateGlobalConfigCache();
    mkdirSync(taktDir, { recursive: true });
  });

  afterEach(() => {
    if (originalEnv !== undefined) {
      process.env['TAKT_DEVIN_CLI_PATH'] = originalEnv;
    } else {
      delete process.env['TAKT_DEVIN_CLI_PATH'];
    }
    rmSync(testDir, { recursive: true, force: true });
  });

  it('should return env var path when set (highest priority)', () => {
    const envPath = createExecutableFile('env-devin');
    const configPath2 = createExecutableFile('config-devin');
    process.env['TAKT_DEVIN_CLI_PATH'] = envPath;
    const yaml = [
      'language: en',
      'provider: devin',
      `devin_cli_path: ${configPath2}`,
    ].join('\n');
    writeFileSync(configPath, yaml, 'utf-8');

    const path = resolveDevinCliPath();
    expect(path).toBe(envPath);
  });

  it('should use global config when env var is not set', () => {
    delete process.env['TAKT_DEVIN_CLI_PATH'];
    const globalPath = createExecutableFile('global-devin');
    const yaml = [
      'language: en',
      'provider: devin',
      `devin_cli_path: ${globalPath}`,
    ].join('\n');
    writeFileSync(configPath, yaml, 'utf-8');

    const path = resolveDevinCliPath();
    expect(path).toBe(globalPath);
  });

  it('should return undefined when nothing is set', () => {
    delete process.env['TAKT_DEVIN_CLI_PATH'];
    const yaml = [
      'language: en',
      'provider: devin',
    ].join('\n');
    writeFileSync(configPath, yaml, 'utf-8');

    const path = resolveDevinCliPath();
    expect(path).toBeUndefined();
  });

  it('should throw when env path is invalid', () => {
    process.env['TAKT_DEVIN_CLI_PATH'] = join(testDir, 'missing-devin');
    expect(() => resolveDevinCliPath()).toThrow(/does not exist/i);
  });

  it('should throw when global config path is invalid', () => {
    delete process.env['TAKT_DEVIN_CLI_PATH'];
    const yaml = [
      'language: en',
      'provider: devin',
      `devin_cli_path: ${join(testDir, 'missing-devin')}`,
    ].join('\n');
    writeFileSync(configPath, yaml, 'utf-8');

    expect(() => resolveDevinCliPath()).toThrow(/does not exist/i);
  });
});

describe('resolveCopilotGithubToken', () => {
  const originalEnv = process.env['TAKT_COPILOT_GITHUB_TOKEN'];

  beforeEach(() => {
    invalidateGlobalConfigCache();
    mkdirSync(taktDir, { recursive: true });
  });

  afterEach(() => {
    if (originalEnv !== undefined) {
      process.env['TAKT_COPILOT_GITHUB_TOKEN'] = originalEnv;
    } else {
      delete process.env['TAKT_COPILOT_GITHUB_TOKEN'];
    }
    rmSync(testDir, { recursive: true, force: true });
  });

  it('should return env var when set', () => {
    process.env['TAKT_COPILOT_GITHUB_TOKEN'] = 'ghu-from-env';
    const yaml = [
      'language: en',
      'provider: copilot',
      'copilot_github_token: ghu-from-yaml',
    ].join('\n');
    writeFileSync(configPath, yaml, 'utf-8');

    const token = resolveCopilotGithubToken();
    expect(token).toBe('ghu-from-env');
  });

  it('should fall back to config when env var is not set', () => {
    delete process.env['TAKT_COPILOT_GITHUB_TOKEN'];
    const yaml = [
      'language: en',
      'provider: copilot',
      'copilot_github_token: ghu-from-yaml',
    ].join('\n');
    writeFileSync(configPath, yaml, 'utf-8');

    const token = resolveCopilotGithubToken();
    expect(token).toBe('ghu-from-yaml');
  });

  it('should return undefined when neither env var nor config is set', () => {
    delete process.env['TAKT_COPILOT_GITHUB_TOKEN'];
    const yaml = [
      'language: en',
      'provider: copilot',
    ].join('\n');
    writeFileSync(configPath, yaml, 'utf-8');

    const token = resolveCopilotGithubToken();
    expect(token).toBeUndefined();
  });

  it('should throw when config yaml is invalid', () => {
    delete process.env['TAKT_COPILOT_GITHUB_TOKEN'];
    writeFileSync(configPath, 'language: [\n', 'utf-8');

    expect(() => resolveCopilotGithubToken()).toThrow();
  });
});
