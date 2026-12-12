import { useEffect, useId, useMemo, useRef } from 'react';
import { addYamlConcurrency, inspectYamlFields, replaceYamlField, type YamlEntry, type YamlField } from './yaml-fields.js';

export function YamlFieldEditor({ source, original, activeId, disabled, raw, concurrency, onSelect, onChange, onEditRaw }: {
  source: string;
  original: string;
  activeId: string | undefined;
  disabled: boolean;
  raw: boolean;
  concurrency: { value: number } | { error: string } | undefined;
  onSelect: (id: string) => void;
  onChange: (source: string) => void;
  onEditRaw: () => void;
}) {
  const document = useMemo(() => inspectYamlFields(source), [source]);
  const originalFields = useMemo(() => inspectYamlFields(original)?.fields, [original]);
  const changedLines = new Set<number>();
  for (const field of document?.fields.values() ?? []) {
    const originalField = originalFields?.get(field.id);
    if (originalField !== undefined && Object.is(field.value, originalField.value)) continue;
    for (let line = field.line; line <= field.endLine; line++) changedLines.add(line);
  }
  const view = useRef<HTMLPreElement>(null);
  const rawEditor = useRef<HTMLTextAreaElement>(null);
  const focusedLine = (entryList: readonly YamlEntry[]): YamlEntry | undefined => {
    for (const entry of entryList) {
      if (entry.id === activeId) return entry;
      if (entry.kind === 'group') {
        const active = focusedLine(entry.children);
        if (active !== undefined) return active;
      }
    }
    return undefined;
  };
  const active = document === undefined ? undefined : focusedLine(document.entries);
  const activeLine = active?.line;
  const concurrencyId = JSON.stringify(['concurrency']);
  const canAddConcurrency = document !== undefined && !document.entries.some(({ id }) => id === concurrencyId);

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

  function update(field: YamlField, value: YamlField['value']) {
    onSelect(field.id);
    onChange(replaceYamlField(source, field, value));
  }

  return <div className="settings-yaml-split">
    <section className="settings-yaml-pane" aria-label="設定項目">
      <h2>設定項目</h2>
      <div className="settings-yaml-fields">
        {document === undefined ? <p>YAML の構文を直接編集で確認してください。</p>
          : document.entries.length === 0 ? <p>YAML を直接編集して設定項目を追加できます。</p>
            : <YamlFieldList entries={document.entries} disabled={disabled || raw} onSelect={onSelect} onChange={update} onEditRaw={onEditRaw} />}
        {canAddConcurrency && concurrency !== undefined && ('value' in concurrency
          ? <div className="scope settings-yaml-inherited">
              <span>並列実行数の適用値 {concurrency.value}</span>
              <button type="button" disabled={disabled || raw} onClick={() => {
                onSelect(concurrencyId);
                onChange(addYamlConcurrency(source, concurrency.value));
              }}>並列実行数を追加</button>
            </div>
          : <p className="settings-feedback" data-error="" role="alert">{concurrency.error}</p>)}
      </div>
    </section>
    <section className="settings-yaml-pane" aria-label="YAML">
      <h2>YAML</h2>
      {raw ? <textarea ref={rawEditor} className="settings-yaml-raw" aria-label="設定 YAML" spellCheck={false}
        value={source} disabled={disabled} onChange={(event) => onChange(event.target.value)} />
        : <pre ref={view} className="settings-yaml-preview" tabIndex={0} aria-label="YAML プレビュー">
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
  </div>;
}

interface YamlFieldListProps {
  entries: readonly YamlEntry[];
  disabled: boolean;
  onSelect: (id: string) => void;
  onChange: (field: YamlField, value: YamlField['value']) => void;
  onEditRaw: () => void;
}

function YamlFieldList({ entries, disabled, onSelect, onChange, onEditRaw }: YamlFieldListProps) {
  return <div className="settings-yaml-field-list">
    {entries.map((entry) => entry.kind === 'group'
      ? <details key={entry.id}>
        <summary onFocus={() => onSelect(entry.id)} onClick={() => onSelect(entry.id)}>{entry.label}</summary>
        <YamlFieldList entries={entry.children} disabled={disabled} onSelect={onSelect} onChange={onChange} onEditRaw={onEditRaw} />
      </details>
      : entry.kind === 'raw'
        ? <button key={entry.id} type="button" className="settings-yaml-raw-field"
          disabled={disabled} onClick={onEditRaw}>{entry.label}<span>YAML で編集</span></button>
        : <YamlFieldInput key={entry.id} field={entry} disabled={disabled} onSelect={onSelect} onChange={onChange} />)}
  </div>;
}

function YamlFieldInput({ field, disabled, onSelect, onChange }: {
  field: YamlField;
  disabled: boolean;
  onSelect: YamlFieldListProps['onSelect'];
  onChange: YamlFieldListProps['onChange'];
}) {
  const id = useId();
  const { value } = field;
  const shared = { id, disabled, onFocus: () => onSelect(field.id) };

  return <div className="settings-yaml-field">
    <label htmlFor={id}>{field.label}</label>
    {typeof value === 'boolean' ? <input {...shared} type="checkbox" checked={value}
      onChange={(event) => onChange(field, event.target.checked)} />
      : typeof value === 'number' ? <input {...shared} type="number" value={value} step="any"
        onChange={(event) => {
          const next = event.target.valueAsNumber;
          if (Number.isFinite(next)) onChange(field, next);
        }} />
        : value.includes('\n') ? <textarea {...shared} value={value} rows={3}
          onChange={(event) => onChange(field, event.target.value)} />
          : <input {...shared} type="text" value={value} spellCheck={false} autoComplete="off"
            onChange={(event) => onChange(field, event.target.value)} />}
  </div>;
}
