// @ts-check
import ts from 'typescript';
import { parseJavaScriptSource } from '../../../../javascript-source.mjs';

/** @type {typeof import('./check.mjs').inspectSource} */
export const inspectSource = (path, contents) => {
  const sourceFile = parseJavaScriptSource(path, contents);
  /** @type {ReturnType<typeof inspectSource>} */
  const findings = [];
  /** @param {ts.Node} node */
  const visit = (node) => {
    if (ts.isCatchClause(node) && node.block.statements.length === 0) {
      const start = node.block.getStart(sourceFile);
      if (sourceFile.text.slice(start + 1, node.block.end - 1).trim() === '') {
        findings.push({
          path,
          line: sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1,
          message: 'Empty catch block has no statements or comments.',
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return findings;
};
