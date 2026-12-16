function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className !== '') node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function externalLink(label, href) {
  const link = element('a', '', label);
  if (/^https?:\/\//iu.test(href)) {
    link.href = href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
  }
  return link;
}

function bareUrl(candidate) {
  let parentheses = 0;
  let brackets = 0;
  let end = 0;
  for (; end < candidate.length; end += 1) {
    const character = candidate[end];
    if (character === '(') parentheses += 1;
    if (character === '[') brackets += 1;
    if (character === ')') parentheses -= 1;
    if (character === ']') brackets -= 1;
    if (parentheses < 0 || brackets < 0) break;
  }
  return candidate.slice(0, end).replace(/[.,!?;:]+$/u, '');
}

function appendTextWithLinks(parent, text) {
  const pattern = /(?<![\w:/])https?:\/\/[^\s<>"'`\\、。！？；：「」『』（）【】]+/giu;
  let cursor = 0;
  for (const match of text.matchAll(pattern)) {
    const href = bareUrl(match[0]);
    if (!globalThis.URL.canParse(href)) continue;
    parent.append(document.createTextNode(text.slice(cursor, match.index)), externalLink(href, href));
    cursor = match.index + href.length;
  }
  if (cursor < text.length) parent.append(document.createTextNode(text.slice(cursor)));
}

function appendInline(parent, source) {
  // A single asterisk can be part of the strong text, including just before its closing delimiter.
  const pattern = /(`[^`]+`|\*\*[^*](?:[^*]|\*(?!\*))*\*?\*\*(?!\*)|\[[^\]]+\]\([^)]+\))/g;
  let cursor = 0;
  for (const match of source.matchAll(pattern)) {
    appendTextWithLinks(parent, source.slice(cursor, match.index));
    const token = match[0];
    if (token.startsWith('`')) {
      parent.append(element('code', '', token.slice(1, -1)));
    } else if (token.startsWith('**')) {
      const strong = element('strong', '');
      appendTextWithLinks(strong, token.slice(2, -2));
      parent.append(strong);
    } else {
      const separator = token.lastIndexOf('](');
      parent.append(externalLink(token.slice(1, separator), token.slice(separator + 2, -1)));
    }
    cursor = match.index + token.length;
  }
  appendTextWithLinks(parent, source.slice(cursor));
}

function appendParagraph(container, lines, preserveLineBreaks) {
  if (lines.length === 0) return;
  const paragraph = element('p', '');
  lines.forEach((line, index) => {
    if (index > 0) paragraph.append(preserveLineBreaks ? element('br', '') : document.createTextNode(' '));
    appendInline(paragraph, line);
  });
  container.append(paragraph);
}

function removeFenceIndent(line, indent) {
  let length = 0;
  while (length < indent.length && line[length] === indent[length]) length += 1;
  return line.slice(length);
}

function countColumns(prefix) {
  const tabWidth = 4;
  let columns = 0;
  for (const character of prefix) columns += character === '\t' ? tabWidth - columns % tabWidth : 1;
  return columns;
}

export function renderMarkdown(source, { preserveLineBreaks = false } = {}) {
  const container = element('div', 'markdown-view');
  const lines = source.replaceAll('\r\n', '\n').split('\n');
  let paragraph = [];
  let list = null;
  let listContentIndent = 0;
  let code = null;

  const flushParagraph = () => {
    appendParagraph(container, paragraph, preserveLineBreaks);
    paragraph = [];
  };
  const flushList = () => {
    if (list !== null) container.append(list);
    list = null;
  };
  const flushCode = () => {
    if (code === null) return;
    const pre = element('pre', '');
    pre.append(element('code', '', code.lines.join('\n')));
    container.append(pre);
    code = null;
  };

  for (const line of lines) {
    const fence = line.match(/^([ \t]*)(`{3,})([^`]*)$/u);
    if (code !== null) {
      if (fence !== null
        && (code.indent.startsWith(fence[1]) || countColumns(fence[1]) <= code.closingIndentLimit)
        && fence[2].length >= code.fenceLength
        && /^[ \t]*$/u.test(fence[3])) {
        flushCode();
      } else {
        code.lines.push(removeFenceIndent(line, code.indent));
      }
      continue;
    }
    if (/^\s*$/u.test(line)) {
      flushParagraph();
      flushList();
      // A blank line can separate blocks within the same list item.
      continue;
    }
    if (listContentIndent > 0 && countColumns(line.match(/^[ \t]*/u)[0]) < listContentIndent) {
      listContentIndent = 0;
    }
    if (fence !== null) {
      flushParagraph();
      flushList();
      code = { indent: fence[1], closingIndentLimit: listContentIndent + 3, fenceLength: fence[2].length, lines: [] };
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.+)$/u);
    if (heading !== null) {
      flushParagraph();
      flushList();
      const node = element(`h${heading[1].length}`, '');
      appendInline(node, heading[2]);
      container.append(node);
      continue;
    }
    const item = line.match(/^(\s*(?:([-*+])|\d+\.)\s+)(.+)$/u);
    if (item !== null) {
      flushParagraph();
      listContentIndent = countColumns(item[1]);
      const tag = item[2] === undefined ? 'ol' : 'ul';
      if (list?.tagName.toLowerCase() !== tag) {
        flushList();
        list = element(tag, '');
      }
      const listItem = element('li', '');
      appendInline(listItem, item[3]);
      list.append(listItem);
      continue;
    }
    flushList();
    paragraph.push(line.trim());
  }
  flushParagraph();
  flushList();
  flushCode();
  return container;
}

export function markdownTitle(source) {
  const firstContentLine = source
    .replaceAll('\r\n', '\n')
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line !== '' && !line.startsWith('```'));
  if (firstContentLine === undefined) return '';
  return firstContentLine
    .replace(/^#{1,6}\s+/u, '')
    .replace(/^(?:タスク指示書|Task instructions)\s*[:：]\s*/iu, '')
    .trim();
}
