export type SettingsYamlFile = 'config.yaml' | 'runtime.yaml';

export interface SettingsYamlSnapshot {
  readonly content: string;
  readonly revision: string;
}
