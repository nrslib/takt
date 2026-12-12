import { useId, useRef, useState } from 'react';
import { isMap, isScalar, isSeq, type Document } from 'yaml';

type Key = string | number;
type Change = (update: (document: Document) => void) => void;
const labels: Record<string, string> = {
  name: '名前', description: '説明', initial_step: '開始ステップ', max_steps: '最大ステップ数',
  steps: 'ステップ', rules: 'ルール', condition: '条件', next: '次のステップ',
  instruction: '指示', persona: 'ペルソナ', parallel: '並列処理', all_steps: '全ステップ共通',
  subworkflow: 'サブ Workflow', output_contracts: '出力', join: '合流', loop_monitors: 'ループ監視',
};

function fieldLabel(key: Key | undefined): string {
  if (key === undefined) return 'Workflow';
  if (typeof key === 'number') return `項目 ${key + 1}`;
  return Object.hasOwn(labels, key) ? labels[key]! : key;
}

export function WorkflowTree({ document, change, disabled, path = [] }: {
  document: Document;
  change: Change;
  disabled: boolean;
  path?: readonly Key[];
}) {
  const label = fieldLabel(path.at(-1));
  const node = path.length === 0 ? document.contents : document.getIn(path, true);
  const controlId = useId();
  if (isMap(node)) {
    return <div className="workflow-tree">
      {node.items.map((entry, index) => {
        if (!isScalar(entry.key) || typeof entry.key.value !== 'string') return <p key={index}>複雑なキーは YAML から編集できます。</p>;
        const key = entry.key.value;
        const nested = isMap(entry.value) || isSeq(entry.value);
        const child = <WorkflowTree document={document} change={change} disabled={disabled} path={[...path, key]} />;
        return nested ? <details key={key} className="workflow-field-group" open={path.length === 0 && key === 'steps'}>
          <summary>{fieldLabel(key)}</summary>
          {child}
        </details> : <div key={key}>{child}</div>;
      })}
      <AddWorkflowField disabled={disabled} onAdd={(key, value) => {
        if (node.has(key)) return false;
        change((draft) => draft.setIn([...path, key], value));
        return true;
      }} />
    </div>;
  }
  if (isSeq(node)) return <WorkflowSequence items={node.items} document={document} change={change} disabled={disabled} path={path} />;
  if (!isScalar(node)) return <p>{label} は YAML から編集できます。</p>;
  const value = node.value;
  const setValue = (value: unknown) => change((draft) => draft.setIn(path, value));
  return <div className="workflow-scalar">
    <label htmlFor={controlId}>{label}</label>
    {typeof value === 'boolean'
      ? <input type="checkbox" id={controlId} checked={value} disabled={disabled} onChange={(event) => setValue(event.target.checked)} />
      : typeof value === 'number'
        ? <input type="number" id={controlId} value={value} disabled={disabled} onChange={(event) => {
          if (Number.isFinite(event.target.valueAsNumber)) setValue(event.target.valueAsNumber);
        }} />
        : typeof value === 'string' && (value.includes('\n') || path.at(-1) === 'instruction' || path.at(-1) === 'description')
          ? <textarea id={controlId} value={value} disabled={disabled} onChange={(event) => setValue(event.target.value)} />
          : <input id={controlId} type="text" value={value === null ? '' : String(value)} disabled={disabled} onChange={(event) => setValue(event.target.value)} />}
  </div>;
}

function WorkflowSequence({ items, document, change, disabled, path }: {
  items: readonly unknown[];
  document: Document;
  change: Change;
  disabled: boolean;
  path: readonly Key[];
}) {
  const kind = path.at(-1);
  // Keep the initial open prop fixed at the row's identity so native toggles survive reordering.
  const [rows, setRows] = useState(() => items.map((_, index) => ({ key: index, initiallyOpen: kind === 'steps' && index === 0 })));
  const nextKey = useRef(items.length);

  function remove(index: number) {
    change((draft) => draft.deleteIn([...path, index]));
    setRows((current) => current.filter((_, position) => position !== index));
  }

  function move(from: number, direction: -1 | 1) {
    const to = from + direction;
    change((draft) => {
      const sequence = draft.getIn(path, true);
      if (isSeq(sequence)) moveRow(sequence.items, from, to);
    });
    setRows((current) => {
      const reordered = [...current];
      moveRow(reordered, from, to);
      return reordered;
    });
  }

  const label = fieldLabel(kind);
  return <div className="workflow-list">
    {items.map((item, index) => {
      const title = isMap(item) ? item.get('name') ?? item.get('condition') : undefined;
      const next = kind === 'rules' && isMap(item) ? item.get('next') : undefined;
      return <details className="workflow-list-item" key={rows[index]?.key} open={rows[index]?.initiallyOpen}>
        <summary>{typeof title === 'string' && title.trim() !== '' ? title : `${label} ${index + 1}`}
          {typeof next === 'string' && <span className="small"> → {next}</span>}
        </summary>
        <div className="scope workflow-list-actions">
          <button type="button" disabled={disabled || index === 0} onClick={() => move(index, -1)}>上へ</button>
          <button type="button" disabled={disabled || index === items.length - 1} onClick={() => move(index, 1)}>下へ</button>
          <button type="button" disabled={disabled} onClick={() => remove(index)}>削除</button>
        </div>
        <WorkflowTree document={document} change={change} disabled={disabled} path={[...path, index]} />
      </details>;
    })}
    <div className="scope">
      <button type="button" disabled={disabled} onClick={() => {
        const existingNames = new Set(items.map((item) => isMap(item) ? item.get('name') : undefined));
        let number = items.length + 1;
        while (existingNames.has(`step${number}`)) number++;
        const rule = { condition: '', next: 'COMPLETE' };
        const entry = kind === 'steps' ? { name: `step${number}`, rules: [rule] }
          : kind === 'parallel' ? { name: `step${number}`, instruction: '' }
            : kind === 'rules' ? rule : isMap(items.at(-1)) ? {} : isSeq(items.at(-1)) ? [] : '';
        change((draft) => draft.addIn(path, entry));
        const key = nextKey.current++;
        setRows((current) => [...current, { key, initiallyOpen: false }]);
      }}>{kind === 'steps' ? 'ステップを追加' : kind === 'rules' ? 'ルールを追加' : '項目を追加'}</button>
    </div>
  </div>;
}

function moveRow<T>(items: T[], from: number, to: number) {
  items.splice(to, 0, ...items.splice(from, 1));
}

type FieldType = 'text' | 'number' | 'boolean' | 'list' | 'map';
const defaults: Record<FieldType, unknown> = { text: '', number: 0, boolean: false, list: [], map: {} };

function AddWorkflowField({ disabled, onAdd }: { disabled: boolean; onAdd: (key: string, value: unknown) => boolean }) {
  const [key, setKey] = useState('');
  const [type, setType] = useState<FieldType>('text');
  const [duplicate, setDuplicate] = useState(false);
  return <details className="workflow-add-field">
    <summary>設定項目を追加</summary>
    <div className="scope">
      <input type="text" aria-label="設定項目のキー" placeholder="例 instruction" value={key} disabled={disabled}
        onChange={(event) => { setKey(event.target.value); setDuplicate(false); }} />
      <select aria-label="設定項目の型" value={type} disabled={disabled} onChange={(event) => setType(event.target.value as FieldType)}>
        <option value="text">文字列</option><option value="number">数値</option><option value="boolean">真偽値</option>
        <option value="list">リスト</option><option value="map">設定グループ</option>
      </select>
      <button type="button" disabled={disabled || key.trim() === ''} onClick={() => {
        if (onAdd(key.trim(), defaults[type])) setKey('');
        else setDuplicate(true);
      }}>追加</button>
    </div>
    {duplicate && <p role="alert">同じキーがあります。</p>}
  </details>;
}
