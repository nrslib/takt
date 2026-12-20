import { useState, type RefObject } from 'react';
import type { DisplaySpecifications } from '../../../src/features/web-ui/director-api.js';
import { GherkinCode } from './gherkin-code.js';
import { ModalDialog } from './modal-dialog.js';

const NOTATIONS = [
  { key: 'gherkin', label: 'Gherkin' },
  { key: 'quint', label: 'Quint' },
  { key: 'alloy', label: 'Alloy' },
] as const;
type Notation = (typeof NOTATIONS)[number];

export function SpecificationButtons({ specifications, fallbackFocus }: {
  specifications: DisplaySpecifications;
  fallbackFocus: RefObject<HTMLElement | null>;
}) {
  const [selected, setSelected] = useState<{ notation: Notation; trigger: HTMLButtonElement }>();
  const text = selected === undefined ? undefined : specifications[selected.notation.key];
  const close = () => setSelected(undefined);
  return <>
    <div className="scope">
      {NOTATIONS.map((notation) => {
        const { key, label } = notation;
        return specifications[key] === undefined ? null : <button type="button" key={key} aria-haspopup="dialog"
          onClick={({ currentTarget }) => setSelected({ notation, trigger: currentTarget })}>{label}を表示</button>;
      })}
    </div>
    {selected !== undefined && text !== undefined && <ModalDialog title={selected.notation.label} className="proposal-specification-dialog"
      onCancel={close} restoreFocusTo={selected.trigger} fallbackFocus={fallbackFocus}>
      <pre tabIndex={0}>{selected.notation.key === 'gherkin' ? <GherkinCode text={text} /> : <code>{text}</code>}</pre>
      <div className="scope modal-dialog-actions">
        <button type="button" data-initial-focus onClick={close}>閉じる</button>
      </div>
    </ModalDialog>}
  </>;
}
