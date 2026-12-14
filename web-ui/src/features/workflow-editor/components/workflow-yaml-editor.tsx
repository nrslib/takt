import { useLayoutEffect, useMemo, useRef } from 'react';

export function WorkflowYamlEditor({ content, readOnly, disabled, jump, onChange }: {
  content: string;
  readOnly: boolean;
  disabled: boolean;
  jump: { offset: number } | undefined;
  onChange?: (content: string) => void;
}) {
  const gutter = useRef<HTMLPreElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const lineCount = content.split('\n').length;
  const lineNumbers = useMemo(() => Array.from({ length: lineCount }, (_, index) => index + 1).join('\n'), [lineCount]);

  function alignLineNumbers(scrollTop: number) {
    if (gutter.current !== null) gutter.current.style.transform = `translateY(${-scrollTop}px)`;
  }

  useLayoutEffect(() => {
    if (input.current !== null) alignLineNumbers(input.current.scrollTop);
  }, [content]);

  useLayoutEffect(() => {
    const editor = input.current;
    if (editor === null || jump === undefined) return;
    const line = editor.value.slice(0, jump.offset).split('\n').length - 1;
    const lineHeight = Number.parseFloat(getComputedStyle(editor).lineHeight);
    editor.focus({ preventScroll: true });
    editor.setSelectionRange(jump.offset, jump.offset);
    editor.scrollTop = Math.max(0, line * lineHeight - editor.clientHeight / 3);
    alignLineNumbers(editor.scrollTop);
  }, [jump]);

  return <div className="workflow-yaml-editor">
    <div className="workflow-yaml-gutter" aria-hidden="true"><pre ref={gutter}>{lineNumbers}</pre></div>
    <textarea ref={input} className="workflow-editor-yaml" aria-label="Workflow YAML" spellCheck={false} wrap="off"
      value={content} disabled={disabled} readOnly={readOnly} onChange={(event) => onChange?.(event.target.value)}
      onScroll={(event) => alignLineNumbers(event.currentTarget.scrollTop)} />
  </div>;
}
