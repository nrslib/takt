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

const hostnameEndingWithJapanesePeriod = /^https?:\/{2,}[^/?#]*。$/iu;
const trailingUrlPunctuation = /[.,!?;:]+$/u;

function isValidInferredUrl(href) {
  if (hostnameEndingWithJapanesePeriod.test(href)) return false;
  try {
    new globalThis.URL(href);
    return true;
  } catch {
    return false;
  }
}

function bareUrl(source, start, end) {
  const boundary = /[\s<>"'`\\、。！？；：「」『』（）【】]/u;
  let parentheses = 0;
  let brackets = 0;
  let authorityEnd;
  let authorityValidated = false;
  // The URL parser also accepts extra leading slashes before the host.
  while (source[end] === '/') end += 1;
  for (; end < source.length; end += 1) {
    const character = source[end];
    if (boundary.test(character)) break;
    if (character === '(') parentheses += 1;
    if (character === '[') brackets += 1;
    if (character === ')') parentheses -= 1;
    if (character === ']') brackets -= 1;
    if (parentheses < 0 || brackets < 0) break;
    if (!authorityValidated) {
      if (authorityEnd === undefined && '/?#'.includes(character)) authorityEnd = end;
      // A trailing question mark can be prose. Check once the suffix cannot be trimmed away.
      if (authorityEnd !== undefined && !trailingUrlPunctuation.test(character)) {
        if (!isValidInferredUrl(source.slice(start, authorityEnd))) return undefined;
        authorityValidated = true;
      }
    }
  }
  // U+3002 can separate hostname labels. Never make the truncated host clickable.
  if (source[end] === '。' && hostnameEndingWithJapanesePeriod.test(source.slice(start, end + 1))) return undefined;
  return source.slice(start, end).replace(trailingUrlPunctuation, '');
}

const codeSpan = /(?<!`)(?<ticks>`+)(?!`)(?<code>.+?)(?<!`)\k<ticks>(?!`)/u;
const urlCharacter = /[^\s<>"'`\\]/u.source;
// A closing marker before a separator and another URL opener takes priority over URL wildcards.
const nextEmphasizedUrl = /[^\s*]*\*{1,2}https?:\/\//u.source;
const inlineToken = new RegExp([
  codeSpan.source,
  `\\*\\*(?<strongUrl>https?://(?:(?!\\*\\*${nextEmphasizedUrl})${urlCharacter})+)\\*\\*(?!\\*)`,
  /(?<strongStart>\*\*)/.source,
  `(?<!\\*)\\*(?<italicUrl>https?://(?:(?!\\*${nextEmphasizedUrl})${urlCharacter})+)\\*(?:(?=${nextEmphasizedUrl})|(?![\\w*]))`,
  /\[[^\]]+\]\([^)]+\)/.source,
  /(?<scheme>(?<![\w:/])https?:\/\/)/.source,
].join('|'), 'giu');

function readStrongText(source, start) {
  const boundary = new RegExp(`${codeSpan.source}|\\*`, 'gu');
  boundary.lastIndex = start;
  let match = boundary.exec(source);
  while (match?.groups.code !== undefined) match = boundary.exec(source);
  if (match === null || match.index === start || !source.startsWith('**', match.index) || source[match.index + 2] === '*') {
    return undefined;
  }
  return source.slice(start, match.index);
}

function appendInline(parent, source) {
  const pattern = new RegExp(inlineToken);
  let cursor = 0;
  let match;
  while ((match = pattern.exec(source)) !== null) {
    const [token] = match;
    let node;
    if (match.groups.scheme !== undefined) {
      const href = bareUrl(source, match.index, pattern.lastIndex);
      if (href === undefined || !isValidInferredUrl(href)) continue;
      node = externalLink(href, href);
      pattern.lastIndex = match.index + href.length;
    } else if (match.groups.code !== undefined) {
      node = element('code', '', match.groups.code);
    } else if (match.groups.strongUrl !== undefined || match.groups.strongStart !== undefined) {
      const content = match.groups.strongUrl ?? readStrongText(source, pattern.lastIndex);
      if (content === undefined) {
        pattern.lastIndex = match.index + 1;
        continue;
      }
      node = element('strong', '');
      appendInline(node, content);
      pattern.lastIndex = match.index + content.length + 4;
    } else if (match.groups.italicUrl !== undefined) {
      const href = match.groups.italicUrl;
      if (!isValidInferredUrl(href)) continue;
      node = element('em', '');
      node.append(externalLink(href, href));
    } else {
      const separator = token.lastIndexOf('](');
      node = externalLink(token.slice(1, separator), token.slice(separator + 2, -1));
    }
    if (match.index > cursor) parent.append(document.createTextNode(source.slice(cursor, match.index)));
    parent.append(node);
    cursor = pattern.lastIndex;
  }
  if (cursor < source.length) parent.append(document.createTextNode(source.slice(cursor)));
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
