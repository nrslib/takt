import type { SettingsField } from '../../../../src/core/models/settings-yaml.js';

export function SettingHelp({ field }: { field: SettingsField }) {
  return <div className="settings-field-help">
    <p>{field.description}</p>
    {(field.defaultYaml !== undefined || field.defaultNote !== undefined || !field.required) && <div className="settings-field-reference">
      <span>既定値</span>
      {field.defaultYaml !== undefined ? <code>{field.defaultYaml}</code> : <span>{field.defaultNote ?? '固定値なし'}</span>}
    </div>}
    <div className="settings-field-reference"><span>入力例</span><code>{field.exampleYaml}</code></div>
  </div>;
}
