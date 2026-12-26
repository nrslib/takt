import { randomBytes } from 'node:crypto';
import { MAX_SETTINGS_YAML_BYTES, type SettingsYamlTarget } from '../../infra/config/settingsYaml.js';
import { ProtectedSettingsError, redactSettingsText, type SettingsDraftBindings } from './settings-privacy.js';

const maxDocuments = 32;
const maxAliasBytes = 2 * MAX_SETTINGS_YAML_BYTES;

export class SettingsDraftAliases {
  private readonly documents = new Map<string, SettingsDraftBindings>();

  private key(target: SettingsYamlTarget, revision: string): string {
    return JSON.stringify([target.directory, target.scope, target.file, revision]);
  }

  get(target: SettingsYamlTarget, revision: string): SettingsDraftBindings | undefined {
    return this.documents.get(this.key(target, revision));
  }

  remember(target: SettingsYamlTarget, revision: string, bindings: SettingsDraftBindings): void {
    const key = this.key(target, revision);
    // Another consultation may have completed for this revision while the agent was running.
    const previous = this.documents.get(key);
    const names = new Map([...previous?.names ?? [], ...bindings.names]);
    const values = new Map([...previous?.values ?? [], ...bindings.values]);
    const nameBytes = [...names].reduce((total, [alias, name]) => total + Buffer.byteLength(alias) + Buffer.byteLength(name), 0);
    const valueBytes = [...values].reduce((total, [alias, { path, value }]) =>
      total + Buffer.byteLength(alias) + Buffer.byteLength(path) + Buffer.byteLength(value), 0);
    if (nameBytes + valueBytes > maxAliasBytes) throw new ProtectedSettingsError();
    this.documents.delete(key);
    this.documents.set(key, { names, values });
    if (this.documents.size > maxDocuments) this.documents.delete(this.documents.keys().next().value!);
  }

  forget(target: SettingsYamlTarget, revision: string): void {
    this.documents.delete(this.key(target, revision));
  }
}

export function newSettingsDraftAlias(values: ReadonlySet<string>, occupied: ReadonlySet<string>): string {
  return allocateAlias('[REDACTED]:', values, occupied);
}

export function newSettingsDraftValueAlias(values: ReadonlySet<string>, occupied: ReadonlySet<string>): string {
  return allocateAlias('[REDACTED]:value:', values, occupied);
}

function allocateAlias(prefix: string, values: ReadonlySet<string>, occupied: ReadonlySet<string>): string {
  for (let attempt = 0; attempt < 8; attempt++) {
    const alias = `${prefix}${randomBytes(16).toString('hex')}`;
    if (!occupied.has(alias) && redactSettingsText(alias, values, false) === alias) return alias;
  }
  throw new ProtectedSettingsError();
}
