import { join } from 'node:path';
import { parseDocument } from 'yaml';
import { diagnosticLoggingSuppressed } from '../../shared/utils/diagnostic-context.js';
import { readPrivateFile } from '../daemon/privateFile.js';

export const CREDENTIALS_FILENAME = 'credentials.yaml';

export const PROVIDER_CREDENTIAL_FIELDS = {
  anthropic: ['anthropic_api_key', 'anthropicApiKey', 'ANTHROPIC_API_KEY'],
  openai: ['openai_api_key', 'openaiApiKey', 'OPENAI_API_KEY'],
  gemini: ['gemini_api_key', 'geminiApiKey', 'GEMINI_API_KEY'],
  google: ['google_api_key', 'googleApiKey', 'GOOGLE_API_KEY'],
  groq: ['groq_api_key', 'groqApiKey', 'GROQ_API_KEY'],
  openrouter: ['openrouter_api_key', 'openrouterApiKey', 'OPENROUTER_API_KEY'],
  copilot: ['copilot_github_token', 'copilotGithubToken', 'COPILOT_GITHUB_TOKEN'],
  kiro: ['kiro_api_key', 'kiroApiKey', 'KIRO_API_KEY'],
  opencode: ['opencode_api_key', 'opencodeApiKey', 'OPENCODE_API_KEY'],
  cursor: ['cursor_api_key', 'cursorApiKey', 'CURSOR_API_KEY'],
} as const;

type CredentialPath = readonly string[];
export const MAX_CREDENTIAL_BYTES = 256 * 1024;

export function parseCredentialAwareYaml(source: string, path: string): unknown {
  const document = parseDocument(source, { logLevel: 'silent' });
  const error = document.errors[0];
  if (error !== undefined) {
    const position = error.linePos?.[0];
    const location = position === undefined ? '' : ` at line ${position.line}, column ${position.col}`;
    const reason = error.code === 'DUPLICATE_KEY' ? 'Map keys must be unique' : error.code;
    throw new Error(`Configuration error: failed to parse ${path}${location} (${reason})`);
  }
  try {
    return document.toJS() as unknown;
  } catch {
    throw new Error(`Configuration error: failed to resolve YAML aliases in ${path}`);
  }
}

export function credentialAt(source: unknown, path: CredentialPath): unknown {
  let value = source;
  for (const key of path) {
    if (typeof value !== 'object' || value === null || Array.isArray(value) || !Object.hasOwn(value, key)) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

export class CredentialFileContentError extends Error {}

export function parseCredentialFile(source: string, filename: string): unknown {
  let raw: unknown;
  try {
    raw = parseCredentialAwareYaml(source, filename);
  } catch (error) {
    // The YAML parser boundary supplies a diagnostic without excerpts of the file.
    if (!(error instanceof Error)) throw error;
    throw new CredentialFileContentError(error.message);
  }
  if (raw != null && (typeof raw !== 'object' || Array.isArray(raw))) {
    throw new CredentialFileContentError(`Credentials file must contain a YAML mapping: ${filename}`);
  }
  return raw;
}

export function credentialFileValue(source: unknown, path: CredentialPath, filename: string): string | undefined {
  const value = credentialAt(source, path);
  if (typeof value === 'string') return value.trim().length > 0 ? value : undefined;
  if (value != null) throw new CredentialFileContentError(`Expected a string for ${JSON.stringify(path.join('.'))} in ${filename}`);
  return undefined;
}

export function createAsyncCredentialFileResolver(globalDir: string, projectDir: string): (path: CredentialPath) => Promise<string | undefined> {
  const files = new Set([projectDir, globalDir].map((directory) => join(directory, CREDENTIALS_FILENAME)));
  const sources = new Map<string, unknown>();
  return async (path) => {
    for (const filename of files) {
      if (!sources.has(filename)) {
        const bytes = await readPrivateFile(filename, MAX_CREDENTIAL_BYTES, { nonBlocking: true });
        sources.set(filename, bytes === undefined ? undefined : parseCredentialFile(bytes.toString('utf8'), filename));
      }
      const value = credentialFileValue(sources.get(filename), path, filename);
      if (value !== undefined) return value;
    }
    return undefined;
  };
}

export function warnLegacyCredentials(path: string, keys: readonly string[]): void {
  if (keys.length === 0 || diagnosticLoggingSuppressed()) return;
  process.emitWarning(
    `${JSON.stringify(path)} contains credentials in ${keys.map((key) => JSON.stringify(key)).join(', ')}. Move them to ${CREDENTIALS_FILENAME} or environment variables. These settings will be an error in the next release.`,
    { code: 'TAKT_LEGACY_CREDENTIALS' },
  );
}

export function warnLegacyConfigCredentials(path: string, raw: unknown): void {
  const keys = Object.values(PROVIDER_CREDENTIAL_FIELDS).flatMap(([key]) => {
    const value = credentialAt(raw, [key]);
    return typeof value === 'string' && value.trim().length > 0 ? [key] : [];
  });
  warnLegacyCredentials(path, keys);
}
