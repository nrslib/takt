import type { SettingsField } from '../../../../src/core/models/settings-yaml.js';
import { t } from '../../../public/i18n.js';

export function SettingHelp({ field }: { field: SettingsField }) {
  return <div className="settings-field-help">
    <p>{field.description}</p>
    {(field.defaultYaml !== undefined || field.defaultNote !== undefined || !field.required) && <div className="settings-field-reference">
      <span>{t('settings.fieldDefault')}</span>
      {field.defaultYaml !== undefined ? <code>{field.defaultYaml}</code> : <span>{field.defaultNote ?? t('settings.fieldNoFixedDefault')}</span>}
    </div>}
    <div className="settings-field-reference"><span>{t('settings.fieldExample')}</span><code>{field.exampleYaml}</code></div>
  </div>;
}
