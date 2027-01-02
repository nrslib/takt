import { parseDocument } from 'yaml';
import { DaemonConfigSchema } from '../../../core/models/daemon-config-schema.js';

export const managerGithubConfigFilename = 'config.yaml';
export const managerGithubConfigLockFilename = 'manager-github-accounts.lock';
export const managerGithubConfigRecoveryLockFilename = 'manager-github-accounts.recovery.lock';
export const maxManagerGithubConfigBytes = 256 * 1024;

export function parseManagerGithubConfig(content: string) {
  const document = parseDocument(content);
  if (document.errors.length > 0) throw new Error('Invalid daemon configuration YAML');
  const value: unknown = document.toJS() ?? {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid daemon configuration');
  const raw = (value as Record<string, unknown>).daemon;
  return { document, raw: value as Record<string, unknown>, daemon: DaemonConfigSchema.parse(raw === undefined ? {} : raw) };
}
