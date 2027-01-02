import { useState } from 'react';
import type { SettingsField } from '../../../../src/core/models/settings-yaml.js';
import { t } from '../../../public/i18n.js';
import { SettingHelp } from './setting-help.js';
import { SettingsDialog } from './settings-dialog.js';
import { settingsErrorMessage } from './settings-language.js';
import { emptyYamlSetting, yamlSetting } from './yaml-fields.js';

export function SettingValueDialog({ field, name, current, onCancel, onApply }: {
  field: SettingsField | undefined;
  name: string;
  current?: string;
  onCancel: () => void;
  onApply: (yaml: string) => void;
}) {
  const kind = current !== undefined ? 'yaml' : field?.kind;
  const [input, setInput] = useState(current ?? (kind === 'yaml' ? emptyYamlSetting(name) : ''));
  const [error, setError] = useState<{ cause: unknown }>();
  const choices = kind === 'boolean' ? [true, false] : kind === 'choice' ? field?.choices : undefined;
  const choice = input === '' ? undefined : choices?.[Number(input)];
  const number = input === '' ? undefined : Number(input);
  const validNumber = number !== undefined && Number.isFinite(number) && (!field?.integer || Number.isInteger(number))
    && (field?.minimum === undefined || number >= field.minimum) && (field?.maximum === undefined || number <= field.maximum);
  const canApply = choices !== undefined ? choice !== undefined : kind !== 'number' || validNumber;

  function apply() {
    if (!canApply) return;
    const content = kind === 'yaml' ? input : yamlSetting(name, choice !== undefined ? choice : kind === 'number' && number !== undefined ? number : input);
    try { onApply(content); }
    catch (cause) { setError({ cause }); }
  }

  return <SettingsDialog title={t(current === undefined ? 'settings.addField' : 'settings.editNamedFieldYaml', { name })} onCancel={onCancel}>
    {field !== undefined && <SettingHelp field={field} />}
    {kind === 'yaml' ? <label className="settings-dialog-field">{t('settings.fieldYaml')}
      <textarea data-initial-focus spellCheck={false} rows={8} value={input} onChange={(event) => setInput(event.target.value)} />
    </label>
      : choices !== undefined ? <label className="settings-dialog-field">{t('settings.fieldValue')}
        <select data-initial-focus value={input} onChange={(event) => setInput(event.target.value)}>
          <option value="">{t('settings.chooseFieldValue')}</option>
          {choices.map((value, index) => <option key={index} value={index}>{String(value)}</option>)}
        </select>
      </label> : <label className="settings-dialog-field">{t('settings.fieldValue')}
        <input data-initial-focus type={kind === 'number' ? 'number' : 'text'} autoComplete="off" spellCheck={false}
          min={field?.minimum} max={field?.maximum} step={field?.integer ? 1 : 'any'} value={input}
          onChange={(event) => setInput(event.target.value)} />
      </label>}
    {kind === 'yaml' && field !== undefined && field.nestedKeys.length > 0 && <details>
      <summary>{t('settings.allowedKeys')}</summary>
      <ul className="settings-dialog-schema">{field.nestedKeys.map((key) => <li key={key}><code>{key}</code></li>)}</ul>
    </details>}
    {error !== undefined && <p className="settings-feedback" data-error="" role="alert">{settingsErrorMessage(error.cause, 'settings.editFieldFailed')}</p>}
    <div className="scope settings-dialog-actions">
      <button type="button" onClick={onCancel}>{t('settings.cancel')}</button>
      <button type="button" className="primary" disabled={!canApply} onClick={apply}>{t('settings.applyField')}</button>
    </div>
  </SettingsDialog>;
}
