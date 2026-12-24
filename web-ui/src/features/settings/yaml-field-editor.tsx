import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { replaceSettingsYamlScalar, type SettingsField, type SettingsValue } from '../../../../src/core/models/settings-yaml.js';
import { t } from '../../../public/i18n.js';
import { TooltipHint } from '../../shared/tooltip-hint.js';
import { SettingHelp } from './setting-help.js';
import { SettingValueDialog } from './setting-value-dialog.js';
import { settingsErrorMessage, SettingsInputError } from './settings-language.js';
import {
  fieldId, inspectYamlFields, readYamlSetting, writeYamlSetting, yamlSetting,
  type YamlEntry, type YamlField,
} from './yaml-fields.js';

export function YamlFieldEditor({ source, original, activeId, disabled, raw, catalog, concurrency, revision, onBeginEdit, onSelect, onChange }: {
  source: string;
  original: string;
  activeId: string | undefined;
  disabled: boolean;
  raw: boolean;
  catalog: { fields: readonly SettingsField[] } | { error: unknown } | undefined;
  concurrency: { value: number } | { error: unknown } | undefined;
  revision: string;
  onBeginEdit: () => void;
  onSelect: (id: string) => void;
  onChange: (source: string) => void;
}) {
  const document = useMemo(() => inspectYamlFields(source), [source]);
  const before = useMemo(() => inspectYamlFields(original), [original]);
  const catalogFields = catalog !== undefined && 'fields' in catalog ? catalog.fields : [];
  const metadata = new Map(catalogFields.map((field) => [field.name, field]));
  const available = catalogFields.filter((field) => document?.roots.has(field.name) === false);
  const locked = disabled || raw;
  const [editing, setEditing] = useState<{ name: string; current?: string; revision: string }>();
  const [error, setError] = useState<{ cause: unknown }>();
  const changedLines = new Set<number>();
  for (const field of document?.fields.values() ?? []) {
    if (Object.is(field.value, before?.fields.get(field.id)?.value)) continue;
    for (let line = field.line; line <= field.endLine; line++) changedLines.add(line);
  }
  for (const entry of document?.entries ?? []) {
    if (document?.roots.get(entry.label) !== before?.roots.get(entry.label)) changedLines.add(entry.line);
  }
  const view = useRef<HTMLPreElement>(null);
  const rawEditor = useRef<HTMLTextAreaElement>(null);
  const active = findEntry(document?.entries ?? [], activeId);
  const activeLine = active?.line;
  const showConcurrency = document !== undefined && !document.roots.has('concurrency') && concurrency !== undefined;

  useEffect(() => {
    if (raw) rawEditor.current?.focus();
  }, [raw]);

  useEffect(() => {
    if (view.current === null || activeLine === undefined) return;
    const line = view.current.children.item(activeLine - 1);
    if (!(line instanceof HTMLElement)) return;
    const bounds = view.current.getBoundingClientRect();
    const lineBounds = line.getBoundingClientRect();
    if (lineBounds.top >= bounds.top && lineBounds.bottom <= bounds.bottom) return;
    view.current.scrollTop += lineBounds.top - bounds.top - view.current.clientHeight / 3;
  }, [activeLine, raw]);

  function update(field: YamlField, value: SettingsValue) {
    onSelect(field.id);
    onChange(replaceSettingsYamlScalar(source, field, value));
    setError(undefined);
  }

  function apply(name: string, replacement: string | undefined) {
    onChange(writeYamlSetting(source, name, replacement));
    onSelect(fieldId(name));
    setError(undefined);
    setEditing(undefined);
  }

  function beginEdit(name: string, current?: string) {
    onBeginEdit();
    setEditing({ name, current, revision });
  }

  function editOrRemove(name: string, action: 'edit' | 'remove') {
    try {
      if (action === 'edit') beginEdit(name, readYamlSetting(source, name));
      else apply(name, undefined);
    } catch (cause) { setError({ cause }); }
  }

  return <div className="settings-yaml-split">
    <section className="settings-yaml-pane" aria-label={t('settings.fields')}>
      <h2>{t('settings.fields')}</h2>
      <div className="settings-yaml-fields">
        {document === undefined ? <p>{t('settings.checkYamlInRawEditor')}</p> : <>
          <div className="settings-yaml-field-list">
            {document.entries.map((entry) => {
              const field = metadata.get(entry.label);
              return <div className="settings-yaml-configured" key={entry.id}>
                <YamlEntryEditor entry={entry} field={field} disabled={locked} onSelect={onSelect}
                  onChange={update} onEditRaw={() => editOrRemove(entry.label, 'edit')} />
                <div className="settings-field-controls">
                  {field !== undefined && <TooltipHint label={t('settings.fieldHelp', { name: field.name })} hoverText={field.description}>
                    {field.description}
                  </TooltipHint>}
                  <details className="settings-yaml-field-actions">
                    <summary aria-label={t('settings.fieldActions', { name: entry.label })}>…</summary>
                    <div className="scope">
                      {entry.kind !== 'raw' && <button type="button" disabled={locked} onClick={() => editOrRemove(entry.label, 'edit')}>{t('settings.editFieldYaml')}</button>}
                      <button type="button" disabled={locked} onClick={() => editOrRemove(entry.label, 'remove')}>{t('settings.removeField')}</button>
                    </div>
                  </details>
                </div>
              </div>;
            })}
          </div>
          {showConcurrency && ('value' in concurrency
            ? <div className="scope settings-yaml-inherited">
                <span>{t('settings.effectiveConcurrency', { value: concurrency.value })}</span>
                <button type="button" disabled={locked} onClick={() => apply('concurrency', yamlSetting('concurrency', concurrency.value))}>{t('settings.addConcurrency')}</button>
              </div>
            : <p className="settings-feedback" data-error="" role="alert">{settingsErrorMessage(concurrency.error, 'settings.loadConcurrencyFailed', false)}</p>)}
          {available.length > 0 && <AvailableSettings fields={available} disabled={locked}
            onAdd={beginEdit} />}
        </>}
        {catalog !== undefined && 'error' in catalog && <p className="settings-feedback" data-error="" role="alert">{settingsErrorMessage(catalog.error, 'settings.loadFieldsFailed', false)}</p>}
        {error !== undefined && <p className="settings-feedback" data-error="" role="alert">{settingsErrorMessage(error.cause, 'settings.editFieldFailed')}</p>}
      </div>
    </section>
    <section className="settings-yaml-pane" aria-label="YAML">
      <h2>YAML</h2>
      {raw ? <textarea ref={rawEditor} className="settings-yaml-raw" aria-label={t('settings.yamlEditor')} spellCheck={false}
        value={source} disabled={disabled} onChange={(event) => onChange(event.target.value)} />
        : <pre ref={view} className="settings-yaml-preview" tabIndex={0} aria-label={t('settings.yamlPreview')}>
            {source.split(/\r?\n/u).map((line, index) => {
              const number = index + 1;
              return <span key={index} className="settings-yaml-line"
                data-active={active !== undefined && number >= active.line && number <= active.endLine ? '' : undefined}
                data-modified={changedLines.has(number) ? '' : undefined}>
                <span aria-hidden="true" className="settings-yaml-line-number">{number}</span>
                <code>{line || ' '}</code>
              </span>;
            })}
          </pre>}
    </section>
    {editing !== undefined && <SettingValueDialog name={editing.name} field={metadata.get(editing.name)} current={editing.current}
      onCancel={() => setEditing(undefined)} onApply={(content) => {
        if (editing.revision !== revision) throw new SettingsInputError('settings.fieldChanged');
        apply(editing.name, content);
      }} />}
  </div>;
}

function AvailableSettings({ fields, disabled, onAdd }: {
  fields: readonly SettingsField[];
  disabled: boolean;
  onAdd: (name: string) => void;
}) {
  const [query, setQuery] = useState('');
  const needle = query.trim().toLowerCase();
  const required = fields.filter(({ required }) => required);
  const optional = fields.filter((field) => !field.required && (needle === '' || field.name.toLowerCase().includes(needle)
    || field.description.toLowerCase().includes(needle) || field.nestedKeys.some((key) => key.toLowerCase().includes(needle))));
  const add = (field: SettingsField) => <li key={field.name}>
    <div className="scope settings-available-heading">
      <code>{field.name}</code>
      {field.required && <span className="small">{t('settings.requiredField')}</span>}
      <button type="button" aria-label={t('settings.addField', { name: field.name })} disabled={disabled} onClick={() => onAdd(field.name)}>{t('settings.addFieldAction')}</button>
    </div>
    <SettingHelp field={field} />
  </li>;

  return <div className="settings-yaml-available">
    {required.length > 0 && <ul>{required.map(add)}</ul>}
    {fields.length > required.length && <details>
      <summary>{t('settings.addUnsetFields')}</summary>
      <input type="search" aria-label={t('settings.searchUnsetFields')} placeholder={t('settings.searchFieldsPlaceholder')} value={query}
        onChange={(event) => setQuery(event.target.value)} />
      {optional.length > 0 ? <ul>{optional.map(add)}</ul> : <p className="small">{t('settings.noMatchingFields')}</p>}
    </details>}
  </div>;
}

function findEntry(entries: readonly YamlEntry[], id: string | undefined): YamlEntry | undefined {
  for (const entry of entries) {
    if (entry.id === id) return entry;
    if (entry.kind === 'group') {
      const found = findEntry(entry.children, id);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

interface YamlEntryEditorProps {
  entry: YamlEntry;
  field?: SettingsField;
  disabled: boolean;
  onSelect: (id: string) => void;
  onChange: (field: YamlField, value: SettingsValue) => void;
  onEditRaw: () => void;
}

function YamlEntryEditor({ entry, field, ...controls }: YamlEntryEditorProps) {
  const label = entry.itemNumber === undefined ? entry.label : t('settings.sequenceItem', { number: entry.itemNumber });
  if (entry.kind === 'group') {
    return <details>
      <summary onFocus={() => controls.onSelect(entry.id)} onClick={() => controls.onSelect(entry.id)}>{label}</summary>
      <div className="settings-yaml-field-list">{entry.children.map((child) => <YamlEntryEditor key={child.id} entry={child} {...controls} />)}</div>
    </details>;
  }
  if (entry.kind === 'raw') {
    return <button type="button" className="settings-yaml-raw-field" disabled={controls.disabled}
      onClick={controls.onEditRaw}>{label}<span>{t('settings.editRawField')}</span></button>;
  }
  return <YamlFieldInput entry={entry} field={field} label={label} {...controls} />;
}

function YamlFieldInput({ entry, field, label, disabled, onSelect, onChange }: Omit<YamlEntryEditorProps, 'entry' | 'onEditRaw'> & { entry: YamlField; label: string }) {
  const id = useId();
  const { value } = entry;
  const shared = { id, disabled, onFocus: () => onSelect(entry.id) };
  const options = field?.choices;
  const selected = options?.findIndex((candidate) => Object.is(candidate, value));

  return <div className="settings-yaml-field">
    <label htmlFor={id}>{label}</label>
    {options !== undefined ? <select {...shared} value={selected} onChange={(event) => {
      const choice = options[Number(event.target.value)];
      if (choice !== undefined) onChange(entry, choice);
    }}>
      {selected === -1 && <option value={-1} disabled>{String(value)}</option>}
      {options.map((choice, index) => <option key={index} value={index}>{String(choice)}</option>)}
    </select>
      : typeof value === 'boolean' ? <input {...shared} type="checkbox" checked={value}
        onChange={(event) => onChange(entry, event.target.checked)} />
        : typeof value === 'number' ? <input {...shared} type="number" value={value} min={field?.minimum} max={field?.maximum}
          step={field?.integer ? 1 : 'any'} onChange={(event) => {
            const next = event.target.valueAsNumber;
            if (Number.isFinite(next)) onChange(entry, next);
          }} />
          : value.includes('\n') ? <textarea {...shared} value={value} rows={3}
            onChange={(event) => onChange(entry, event.target.value)} />
            : <input {...shared} type="text" value={value} spellCheck={false} autoComplete="off"
              onChange={(event) => onChange(entry, event.target.value)} />}
  </div>;
}
