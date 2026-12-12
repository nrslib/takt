import { useState } from 'react';
import type { SettingsField } from '../../../../src/core/models/settings-yaml.js';
import { SettingHelp } from './setting-help.js';
import { SettingsDialog } from './settings-dialog.js';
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
  const [error, setError] = useState<string>();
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
    catch (cause) { setError(cause instanceof Error ? cause.message : '設定項目を編集できませんでした。'); }
  }

  return <SettingsDialog title={current === undefined ? `${name} を追加` : `${name} の YAML を編集`} onCancel={onCancel}>
    {field !== undefined && <SettingHelp field={field} />}
    {kind === 'yaml' ? <label className="settings-dialog-field">項目の YAML
      <textarea data-initial-focus spellCheck={false} rows={8} value={input} onChange={(event) => setInput(event.target.value)} />
    </label>
      : choices !== undefined ? <label className="settings-dialog-field">値
        <select data-initial-focus value={input} onChange={(event) => setInput(event.target.value)}>
          <option value="">選択してください</option>
          {choices.map((value, index) => <option key={index} value={index}>{String(value)}</option>)}
        </select>
      </label> : <label className="settings-dialog-field">値
        <input data-initial-focus type={kind === 'number' ? 'number' : 'text'} autoComplete="off" spellCheck={false}
          min={field?.minimum} max={field?.maximum} step={field?.integer ? 1 : 'any'} value={input}
          onChange={(event) => setInput(event.target.value)} />
      </label>}
    {kind === 'yaml' && field !== undefined && field.nestedKeys.length > 0 && <details>
      <summary>指定できるキー</summary>
      <ul className="settings-dialog-schema">{field.nestedKeys.map((key) => <li key={key}><code>{key}</code></li>)}</ul>
    </details>}
    {error !== undefined && <p className="settings-feedback" data-error="" role="alert">{error}</p>}
    <div className="scope settings-dialog-actions">
      <button type="button" onClick={onCancel}>キャンセル</button>
      <button type="button" className="primary" disabled={!canApply} onClick={apply}>適用</button>
    </div>
  </SettingsDialog>;
}
