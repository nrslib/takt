import { useLayoutEffect, useMemo, useRef } from 'react';

export function WorkflowYamlEditor({ content, readOnly, disabled, onChange }: {
  content: string;
  readOnly: boolean;
  disabled: boolean;
  onChange: (content: string) => void;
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

  return <div className="workflow-yaml-editor">
    <div className="workflow-yaml-gutter" aria-hidden="true"><pre ref={gutter}>{lineNumbers}</pre></div>
    <textarea ref={input} className="workflow-editor-yaml" aria-label="Workflow YAML" spellCheck={false} wrap="off"
      value={content} disabled={disabled} readOnly={readOnly} onChange={(event) => onChange(event.target.value)}
      onScroll={(event) => alignLineNumbers(event.currentTarget.scrollTop)} />
  </div>;
}
