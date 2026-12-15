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

function addCodeCopyButtons(markdown: HTMLElement): void {
  let blockNumber = 0;
  for (const block of markdown.querySelectorAll('pre')) {
    const code = block.textContent;
    if (code === null || code.trim() === '') continue;
    blockNumber += 1;

    const actions = document.createElement('div');
    actions.className = 'markdown-code-actions';
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'コードをコピー';
    button.setAttribute('aria-label', `コードをコピー（ブロック${blockNumber}）`);
    const status = document.createElement('span');
    status.className = 'small';
    status.setAttribute('role', 'status');
    button.addEventListener('click', async () => {
      if (button.hasAttribute('aria-disabled')) return;
      button.setAttribute('aria-disabled', 'true');
      status.textContent = '';
      try {
        await navigator.clipboard.writeText(code);
        status.textContent = 'コピーしました。';
      } catch {
        status.textContent = 'コピーできませんでした。コードを選択してコピーしてください。';
      } finally {
        button.removeAttribute('aria-disabled');
      }
    });
    actions.append(status, button);
    const container = document.createElement('div');
    container.className = 'markdown-copyable-code';
    block.replaceWith(container);
    container.append(block, actions);
  }
}

export function MarkdownView({ text, copyCodeBlocks = false }: { text: string; copyCodeBlocks?: boolean }) {
  const content = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const markdown = renderMarkdown(normalizeNewlines(text), { preserveLineBreaks: true });
    if (copyCodeBlocks) addCodeCopyButtons(markdown);
    content.current?.replaceChildren(markdown);
  }, [text, copyCodeBlocks]);
  return <div ref={content} className={copyCodeBlocks ? 'markdown-with-copy' : undefined} />;
}
