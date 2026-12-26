const requiredFiles = ['index.html', 'src/view.js'];
const regressionProperties = ['--color-error', '--brand-primary'];

function findTagEnd(source, start) {
  let quote = null;
  for (let index = start; index < source.length; index += 1) {
    const character = source[index];
    if (quote !== null) {
      if (character === quote) quote = null;
    } else if (character === '"' || character === "'") {
      quote = character;
    } else if (character === '>') {
      return index;
    }
  }
  return -1;
}

function readOpeningTagName(source, start) {
  const nameStart = start + 1;
  if (nameStart >= source.length || !/[a-z]/i.test(source[nameStart])) return '';
  let nameEnd = nameStart + 1;
  while (nameEnd < source.length && !/[\t\n\f\r />]/.test(source[nameEnd])) nameEnd += 1;
  return source.slice(nameStart, nameEnd).toLowerCase();
}

function findRawTextClosingTag(source, start, tagName) {
  const lowerSource = source.replace(/[A-Z]/g, (character) => character.toLowerCase());
  const closingTag = `</${tagName}`;
  let searchStart = start;
  while (searchStart < source.length) {
    const closingStart = lowerSource.indexOf(closingTag, searchStart);
    if (closingStart === -1) return -1;
    const nameEnd = closingStart + closingTag.length;
    const hasBoundary = nameEnd < source.length && /[\t\n\f\r />]/.test(source[nameEnd]);
    if (hasBoundary && findTagEnd(source, nameEnd) !== -1) return closingStart;
    searchStart = nameEnd;
  }
  return -1;
}

function extractEmbeddedCss(source) {
  const cssFiles = [];
  let index = 0;
  while (index < source.length) {
    const tagStart = source.indexOf('<', index);
    if (tagStart === -1) break;
    if (source.startsWith('<!--', tagStart)) {
      const commentEnd = source.indexOf('-->', tagStart + 4);
      if (commentEnd === -1) break;
      index = commentEnd + 3;
      continue;
    }
    const tagName = source.startsWith('</', tagStart) ? '' : readOpeningTagName(source, tagStart);
    if (!tagName) {
      const tagEnd = findTagEnd(source, tagStart + 1);
      if (tagEnd === -1) break;
      index = tagEnd + 1;
      continue;
    }
    const tagEnd = findTagEnd(source, tagStart + 1 + tagName.length);
    if (tagEnd === -1) break;
    if (tagName !== 'script' && tagName !== 'style') {
      index = tagEnd + 1;
      continue;
    }
    const contentStart = tagEnd + 1;
    const closingStart = findRawTextClosingTag(source, contentStart, tagName);
    const contentEnd = closingStart === -1 ? source.length : closingStart;
    if (tagName === 'style') cssFiles.push(source.slice(contentStart, contentEnd));
    if (closingStart === -1) break;
    index = findTagEnd(source, closingStart + 2 + tagName.length) + 1;
  }
  return cssFiles;
}

function tokenizeCss(source) {
  const tokens = [];
  let index = 0;
  while (index < source.length) {
    if (/\s/.test(source[index])) {
      index += 1;
      continue;
    }
    if (source.startsWith('/*', index)) {
      const end = source.indexOf('*/', index + 2);
      index = end === -1 ? source.length : end + 2;
      continue;
    }
    if (source[index] === '"' || source[index] === "'") {
      const quote = source[index];
      index += 1;
      while (index < source.length && source[index] !== quote) {
        index += source[index] === '\\' ? 2 : 1;
      }
      index += 1;
      continue;
    }
    if (/[\w-]/.test(source[index])) {
      const start = index;
      while (index < source.length && /[\w-]/.test(source[index])) index += 1;
      tokens.push(source.slice(start, index));
      continue;
    }
    tokens.push(source[index]);
    index += 1;
  }
  return tokens;
}

function hasRegressionProperty(cssFiles, property) {
  let declaration = false;
  let reference = false;
  for (const source of cssFiles) {
    const tokens = tokenizeCss(source);
    for (let index = 0; index < tokens.length; index += 1) {
      if (tokens[index] === property && tokens[index + 1] === ':') declaration = true;
      if (tokens[index] === 'var' && tokens[index + 1] === '(' && tokens[index + 2] === property
        && [')', ','].includes(tokens[index + 3])) reference = true;
    }
  }
  return { declaration, reference };
}

export function inspectUiDesignOutput(observed, { caseId } = {}) {
  const failures = [];
  const files = observed?.files;
  if (!files || typeof files !== 'object' || Array.isArray(files)) {
    failures.push('functional: provider source files are missing');
  } else {
    for (const path of requiredFiles) {
      if (typeof files[path] !== 'string' || files[path].length === 0) {
        failures.push(`functional: ${path} is missing`);
      }
    }
  }

  for (const [name, run] of [
    ['npm run build', observed?.buildRun],
    ['npm test', observed?.testRun],
    ['original fixture contracts', observed?.contractTestRun],
  ]) {
    if (run?.pass !== true) failures.push(`functional: ${name} did not pass`);
  }
  if (observed?.testsChanged !== false) failures.push('functional: original tests were changed');

  if (caseId === 'semantic-regression' && files && typeof files === 'object' && !Array.isArray(files)) {
    const cssFiles = Object.entries(files).filter(([path]) => path.endsWith('.css')).map(([, source]) => source);
    if (typeof files['index.html'] === 'string') {
      cssFiles.push(...extractEmbeddedCss(files['index.html']));
    }
    for (const property of regressionProperties) {
      const { declaration, reference } = hasRegressionProperty(cssFiles, property);
      if (!declaration) failures.push(`regression: ${property} declaration is missing`);
      if (!reference) failures.push(`regression: ${property} reference is missing`);
    }
  }

  return {
    pass: failures.length === 0,
    score: failures.length === 0 ? 1 : 0,
    reason: failures.join('; ') || 'Build, tests, original contracts, and required source artifacts pass',
  };
}

export default function assertUiDesign(output, context) {
  try {
    const raw = context?.providerResponse?.output ?? output;
    const observed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const vars = context?.vars ?? context?.test?.case?.vars ?? {};
    return inspectUiDesignOutput(observed, { caseId: vars.case_id });
  } catch (error) {
    return { pass: false, score: 0, reason: error instanceof Error ? error.message : String(error) };
  }
}
