import type { GlobalConfig } from '../../../core/models/config-types.js';
import { buildChildProcessEnv } from '../../../shared/utils/child-process-env.js';
import { envVarNameFromPath } from '../env/config-env-overrides.js';
import { loadGlobalConfig, validateCliPath } from './globalConfigCore.js';

import { CredentialFileContentError, PROVIDER_CREDENTIAL_FIELDS } from '../credentials.js';
import { CredentialFileReadError, createCredentialFileResolver } from '../credentials-file-sync.js';
import { getGlobalConfigDir, getProjectConfigDir } from '../paths.js';

const COPILOT_READ_FAILURE_TOKEN_ENV = ['COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN'] as const;

function resolveProviderCredential(provider: keyof typeof PROVIDER_CREDENTIAL_FIELDS, projectCwd: string | undefined): string | undefined {
  const [key, field, nativeEnv] = PROVIDER_CREDENTIAL_FIELDS[provider];
  const envKey = process.env[envVarNameFromPath(key)];
  if (envKey) return envKey;

  const nativeKey = provider === 'openai' ? process.env.CODEX_API_KEY || process.env[nativeEnv] : process.env[nativeEnv];
  const projectDir = projectCwd === undefined ? undefined : getProjectConfigDir(projectCwd);
  let fileValue: string | undefined;
  try {
    fileValue = createCredentialFileResolver(getGlobalConfigDir(), projectDir)([key]);
  } catch (error) {
    if (error instanceof CredentialFileContentError || error instanceof CredentialFileReadError) {
      let fallback = nativeKey;
      if (provider === 'copilot') {
        const env = buildChildProcessEnv();
        fallback = COPILOT_READ_FAILURE_TOKEN_ENV.map((name) => env[name]).find(Boolean);
      }
      if (fallback) return fallback;
    }
    throw error;
  }
  if (fileValue === undefined) return loadGlobalConfig()[field];
  // Preserve each provider's legacy fallback when there is no file value.
  // When a file participates, its value has lower priority than native environment authentication.
  return nativeKey || fileValue;
}

export function resolveAnthropicApiKey(projectCwd?: string): string | undefined {
  return resolveProviderCredential('anthropic', projectCwd);
}

export function resolveOpenaiApiKey(projectCwd?: string): string | undefined {
  return resolveProviderCredential('openai', projectCwd);
}

export function resolveCodexCliPath(): string | undefined {
  const envPath = process.env[envVarNameFromPath('codex_cli_path')];
  if (envPath !== undefined) {
    return validateCliPath(envPath, 'TAKT_CODEX_CLI_PATH');
  }

  const config: GlobalConfig = loadGlobalConfig();
  if (config.codexCliPath === undefined) {
    return undefined;
  }
  return validateCliPath(config.codexCliPath, 'codex_cli_path');
}

export function resolveClaudeCliPath(): string | undefined {
  const envPath = process.env[envVarNameFromPath('claude_cli_path')];
  if (envPath !== undefined) {
    return validateCliPath(envPath, 'TAKT_CLAUDE_CLI_PATH');
  }

  const config: GlobalConfig = loadGlobalConfig();
  if (config.claudeCliPath === undefined) {
    return undefined;
  }
  return validateCliPath(config.claudeCliPath, 'claude_cli_path');
}

export function resolveCursorCliPath(): string | undefined {
  const envPath = process.env[envVarNameFromPath('cursor_cli_path')];
  if (envPath !== undefined) {
    return validateCliPath(envPath, 'TAKT_CURSOR_CLI_PATH');
  }

  const config: GlobalConfig = loadGlobalConfig();
  if (config.cursorCliPath === undefined) {
    return undefined;
  }
  return validateCliPath(config.cursorCliPath, 'cursor_cli_path');
}

export function resolveOpencodeApiKey(projectCwd?: string): string | undefined {
  return resolveProviderCredential('opencode', projectCwd);
}

export function resolveCursorApiKey(projectCwd?: string): string | undefined {
  return resolveProviderCredential('cursor', projectCwd);
}

export function resolveCopilotCliPath(): string | undefined {
  const envPath = process.env[envVarNameFromPath('copilot_cli_path')];
  if (envPath !== undefined) {
    return validateCliPath(envPath, 'TAKT_COPILOT_CLI_PATH');
  }

  const config: GlobalConfig = loadGlobalConfig();
  if (config.copilotCliPath === undefined) {
    return undefined;
  }
  return validateCliPath(config.copilotCliPath, 'copilot_cli_path');
}

export function resolveKiroCliPath(): string | undefined {
  const envPath = process.env[envVarNameFromPath('kiro_cli_path')];
  if (envPath !== undefined) {
    return validateCliPath(envPath, 'TAKT_KIRO_CLI_PATH');
  }

  const config: GlobalConfig = loadGlobalConfig();
  if (config.kiroCliPath === undefined) {
    return undefined;
  }
  return validateCliPath(config.kiroCliPath, 'kiro_cli_path');
}

export function resolveDevinCliPath(): string | undefined {
  const envPath = process.env[envVarNameFromPath('devin_cli_path')];
  if (envPath !== undefined) {
    return validateCliPath(envPath, 'TAKT_DEVIN_CLI_PATH');
  }

  const config: GlobalConfig = loadGlobalConfig();
  if (config.devinCliPath === undefined) {
    return undefined;
  }
  return validateCliPath(config.devinCliPath, 'devin_cli_path');
}

export function resolveCopilotGithubToken(projectCwd?: string): string | undefined {
  return resolveProviderCredential('copilot', projectCwd);
}

export function resolveKiroApiKey(projectCwd?: string): string | undefined {
  return resolveProviderCredential('kiro', projectCwd) || process.env.KIRO_API_KEY;
}
