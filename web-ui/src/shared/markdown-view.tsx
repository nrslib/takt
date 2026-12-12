import { useLayoutEffect, useRef } from 'react';
import { markdownTitle, renderMarkdown } from '../../public/markdown-view.js';

const PREVIEW_LIMIT = 160;

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n?/gu, '\n');
}

export function markdownPreview(text: string): string {
  const title = markdownTitle(normalizeNewlines(text));
  const characters = [...(renderMarkdown(title).textContent ?? '')];
  return characters.length > PREVIEW_LIMIT ? `${characters.slice(0, PREVIEW_LIMIT - 1).join('')}…` : characters.join('');
}

export function MarkdownView({ text }: { text: string }) {
  const content = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    content.current?.replaceChildren(renderMarkdown(normalizeNewlines(text), { preserveLineBreaks: true }));
  }, [text]);
  return <div ref={content} />;
}
