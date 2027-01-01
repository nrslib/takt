// @ts-check
import ts from 'typescript';
import {
  normalizeJavaScriptLineBreaks,
  parseJavaScriptSource,
  parseJavaScriptSyntax,
} from '../../../../javascript-source.mjs';

/** @typedef {import('./check.mjs').SourceComparison} SourceComparison */

/** @param {ts.SourceFile} sourceFile */
function emptyCatchClauses(sourceFile) {
  /** @type {ts.CatchClause[]} */
  const clauses = [];
  /** @param {ts.Node} node */
  const visit = (node) => {
    if (ts.isCatchClause(node) && node.block.statements.length === 0) {
      const start = node.block.getStart(sourceFile);
      const end = node.block.end;
      if (sourceFile.text[start] === '{' && sourceFile.text[end - 1] === '}'
        && sourceFile.text.slice(start + 1, end - 1).trim() === '') {
        clauses.push(node);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return clauses;
}

/** @typedef {SourceComparison['hunks'][number]} DiffHunk */
/** @typedef {{ line: number, endLine: number, character: number, endCharacter: number, unchanged?: string, replacement?: number, offset?: string }} SourceLocation */

/** @param {DiffHunk['before']} range */
function lastLine(range) {
  // For an insertion or deletion, Git gives the preceding unchanged line on the empty side.
  return range.start + Math.max(0, range.count - 1);
}

/**
 * @param {ts.SourceFile} source
 * @param {readonly DiffHunk[]} hunks
 * @param {'before' | 'after'} side
 */
function sourceLocations(source, hunks, side) {
  /** @type {WeakMap<ts.Node, SourceLocation>} */
  const locations = new WeakMap();

  /** @param {ts.Node} node @returns {SourceLocation} */
  function locate(node) {
    const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
    const { line: endLine, character: endCharacter } = source.getLineAndCharacterOfPosition(node.end);
    const location = { line, endLine, character, endCharacter };
    const lineNumber = line + 1;
    let first = 0;
    let end = hunks.length;
    while (first < end) {
      const middle = Math.floor((first + end) / 2);
      const hunk = /** @type {DiffHunk} */ (hunks[middle]);
      if (lastLine(hunk[side]) < lineNumber) first = middle + 1;
      else end = middle;
    }

    const hunk = hunks[first];
    if (hunk !== undefined && hunk[side].count > 0 && lineNumber >= hunk[side].start) {
      if (hunk.before.count === 0 || hunk.after.count === 0) return location;
      return { ...location, replacement: first, offset: `${lineNumber - hunk[side].start}:${character}` };
    }

    const preceding = hunks[first - 1];
    const offset = side === 'after' && preceding !== undefined
      ? lastLine(preceding.before) - lastLine(preceding.after)
      : 0;
    return { ...location, unchanged: `${lineNumber + offset}:${character}` };
  }

  /** @param {ts.Node} node */
  return (node) => {
    const cached = locations.get(node);
    if (cached !== undefined) return cached;
    const location = locate(node);
    locations.set(node, location);
    return location;
  };
}

/** @param {ts.BindingName} name @returns {string[]} */
function bindingNames(name) {
  if (ts.isIdentifier(name)) return [name.text];
  return name.elements.flatMap((element) => ts.isBindingElement(element) ? bindingNames(element.name) : []);
}

/** @param {ts.Node} node */
function declarationBindings(node) {
  return ts.isVariableStatement(node)
    ? node.declarationList.declarations.flatMap(({ name }) => bindingNames(name))
    : [];
}

/** @param {ts.Node} node */
function retainedSyntax(node) {
  /** @type {(number | [number, string])[]} */
  const tokens = [];
  /** @param {ts.Node} child */
  function visit(child) {
    if (ts.isLiteralExpression(child)) {
      tokens.push(child.kind);
      return;
    }
    const children = child.getChildren();
    if (children.length === 0) {
      tokens.push([child.kind, normalizeJavaScriptLineBreaks(child.getText())]);
      return;
    }
    for (const part of children) visit(part);
  }
  visit(node);
  return JSON.stringify(tokens);
}

/**
 * @template K, V
 * @param {Map<K, V | undefined>} entries
 * @param {K} key
 * @param {V} value
 */
function recordUnique(entries, key, value) {
  entries.set(key, !entries.has(key) || entries.get(key) === value ? value : undefined);
}

/**
 * @param {Iterable<ts.Node>} nodes
 * @param {(node: ts.Node) => readonly string[]} keysFor
 */
function uniqueNodes(nodes, keysFor) {
  /** @type {Map<string, ts.Node | undefined>} */
  const byKey = new Map();
  for (const node of nodes) {
    for (const key of keysFor(node)) recordUnique(byKey, key, node);
  }
  return byKey;
}

/**
 * @param {readonly ts.Node[]} siblings
 * @param {(node: ts.Node) => number | undefined} anchorFor
 * @param {(node: ts.Node) => SourceLocation} locate
 */
function replacementContexts(siblings, anchorFor, locate) {
  /** @type {Map<ts.Node, { key: string, siblingPosition: string, sameLine: string | undefined, position: string | undefined }>} */
  const contexts = new Map();
  let start = 0;
  let precedingAnchor;
  for (let end = 0; end <= siblings.length; end += 1) {
    const next = siblings[end];
    const followingAnchor = next === undefined ? undefined : anchorFor(next);
    if (next !== undefined && followingAnchor === undefined) continue;

    const preceding = siblings[start - 1];
    const precedingLocation = preceding === undefined ? undefined : locate(preceding);
    const followingLocation = next === undefined ? undefined : locate(next);
    for (const [index, node] of siblings.slice(start, end).entries()) {
      const { line, endLine, character, endCharacter, replacement, offset } = locate(node);
      if (replacement === undefined) continue;
      const precedingDistance = precedingLocation?.endLine === line ? character - precedingLocation.endCharacter : undefined;
      const followingDistance = followingLocation?.line === endLine ? followingLocation.character - endCharacter : undefined;
      const sharesLine = precedingDistance !== undefined || followingDistance !== undefined;
      const anchors = [replacement, precedingAnchor, followingAnchor];
      contexts.set(node, {
        key: JSON.stringify([...anchors, retainedSyntax(node)]),
        siblingPosition: JSON.stringify([...anchors, index]),
        sameLine: sharesLine ? JSON.stringify([precedingDistance !== undefined, followingDistance !== undefined]) : undefined,
        // Distances to matched siblings survive edits that shift the whole line.
        position: sharesLine ? JSON.stringify([precedingDistance, followingDistance]) : offset,
      });
    }
    precedingAnchor = followingAnchor;
    start = end + 1;
  }
  return contexts;
}

/** @param {ReturnType<typeof replacementContexts>} contexts */
function groupByContext(contexts) {
  /** @type {Map<string, ts.Node[]>} */
  const groups = new Map();
  for (const [node, { key }] of contexts) {
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [node]);
    else group.push(node);
  }
  return groups;
}

/**
 * @param {readonly ts.Node[]} before
 * @param {readonly ts.Node[]} after
 * @param {(node: ts.Node) => SourceLocation} beforeLocation
 * @param {(node: ts.Node) => SourceLocation} afterLocation
 */
function matchSiblings(before, after, beforeLocation, afterLocation) {
  const remainingBefore = new Set(before);
  const remainingAfter = new Set(after);
  /** @type {Map<ts.Node, ts.Node>} */
  const matches = new Map();
  const beforeIndexes = new Map(before.map((node, index) => [node, index]));

  /** @param {ts.Node} node @param {ts.Node} previous */
  function pair(node, previous) {
    matches.set(node, previous);
    remainingAfter.delete(node);
    remainingBefore.delete(previous);
  }

  /** @param {(node: ts.Node, location: SourceLocation) => string | undefined} keyFor */
  function matchUnique(keyFor) {
    /** @param {ts.Node} node @param {SourceLocation} location */
    function keysFor(node, location) {
      const key = keyFor(node, location);
      return key === undefined ? [] : [key];
    }
    const base = uniqueNodes(remainingBefore, (node) => keysFor(node, beforeLocation(node)));
    const current = uniqueNodes(remainingAfter, (node) => keysFor(node, afterLocation(node)));
    for (const [key, node] of current) {
      const previous = base.get(key);
      if (node !== undefined && previous !== undefined) pair(node, previous);
    }
  }

  function matchContinuingBindings() {
    const base = uniqueNodes(remainingBefore, declarationBindings);
    const current = uniqueNodes(remainingAfter, declarationBindings);
    /** @type {Map<ts.Node, ts.Node | undefined>} */
    const previousByNode = new Map();
    /** @type {Map<ts.Node, ts.Node | undefined>} */
    const nodeByPrevious = new Map();
    for (const [binding, node] of current) {
      const previous = base.get(binding);
      if (node === undefined || previous === undefined) continue;
      recordUnique(previousByNode, node, previous);
      recordUnique(nodeByPrevious, previous, node);
    }
    for (const [node, previous] of previousByNode) {
      if (previous !== undefined && nodeByPrevious.get(previous) === node) pair(node, previous);
    }
  }

  /** @param {(node: ts.Node) => string | undefined} keyFor */
  function matchReplacements(keyFor) {
    matchUnique((node, { replacement }) => {
      if (replacement === undefined) return undefined;
      const key = keyFor(node);
      return key === undefined ? undefined : `${replacement}:${node.kind}:${key}`;
    });
  }

  matchUnique((node, { unchanged }) => unchanged === undefined ? undefined : `${node.kind}:${unchanged}`);
  matchContinuingBindings();
  matchUnique((node) => {
    const name = (/** @type {ts.NamedDeclaration} */ (node)).name?.getText();
    return name === undefined ? undefined : `${node.kind}:${name}`;
  });
  matchReplacements((node) => normalizeJavaScriptLineBreaks(node.getText()));
  matchReplacements((node) => {
    if (ts.isTryStatement(node)) return normalizeJavaScriptLineBreaks(node.tryBlock.getText());
    if (ts.isIfStatement(node)) return normalizeJavaScriptLineBreaks(node.expression.getText());
    if (ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)) {
      return normalizeJavaScriptLineBreaks(node.expression.expression.getText());
    }
    return undefined;
  });
  // A single replacement declaration provides an ordering anchor even if none of its bindings survived.
  matchReplacements((node) => ts.isVariableStatement(node) ? '' : undefined);

  const beforeContexts = replacementContexts(before, (node) => (
    remainingBefore.has(node) ? undefined : beforeIndexes.get(node)
  ), beforeLocation);
  const afterContexts = replacementContexts(after, (node) => {
    const previous = matches.get(node);
    return previous === undefined ? undefined : beforeIndexes.get(previous);
  }, afterLocation);
  const beforeGroups = groupByContext(beforeContexts);
  for (const [key, nodes] of groupByContext(afterContexts)) {
    const previous = beforeGroups.get(key);
    if (previous?.length !== nodes.length) continue;
    nodes.forEach((node, index) => pair(node, /** @type {ts.Node} */ (previous[index])));
  }

  // Duplicate text on a different line can be an insertion even when it shares both ordering anchors.
  matchUnique((node) => {
    const context = beforeContexts.get(node) ?? afterContexts.get(node);
    return context?.sameLine === undefined ? undefined : JSON.stringify([context.key, context.sameLine]);
  });
  matchUnique((node) => {
    const context = beforeContexts.get(node) ?? afterContexts.get(node);
    return context?.position === undefined ? undefined
      : JSON.stringify([context.key, context.position, normalizeJavaScriptLineBreaks(node.getText())]);
  });

  // A changed header can retain a body at the same sibling and child positions.
  matchUnique((node) => {
    const context = beforeContexts.get(node) ?? afterContexts.get(node);
    if (context === undefined) return undefined;
    const statements = [...childSlots(node)].flatMap(([slot, child]) => (
      !isChildList(child) && ts.isStatement(child) ? [[slot, normalizeJavaScriptLineBreaks(child.getText())]] : []
    ));
    return statements.length === 0 ? undefined : JSON.stringify([context.siblingPosition, node.kind, statements]);
  });

  // An insertion shifts indices but does not reverse the order of corresponding siblings.
  const ordered = after.flatMap((node) => {
    const previous = matches.get(node);
    const index = previous === undefined ? undefined : beforeIndexes.get(previous);
    return index === undefined ? [] : [{ node, index }];
  });

  let latest = -1;
  for (const { node, index } of ordered) {
    if (index < latest) matches.delete(node);
    latest = Math.max(latest, index);
  }
  let earliest = before.length;
  for (const { node, index } of ordered.reverse()) {
    if (index > earliest) matches.delete(node);
    earliest = Math.min(earliest, index);
  }
  return matches;
}

/** @param {ts.Node} parent */
function childSlots(parent) {
  /** @type {Set<ts.Node | ts.NodeArray<ts.Node>>} */
  const children = new Set();
  ts.forEachChild(parent, (node) => { children.add(node); }, (nodes) => { children.add(nodes); });

  // Restrict property names to actual syntax children so distinct slots (e.g. then and else) stay distinct.
  /** @type {Map<string, ts.Node | readonly ts.Node[]>} */
  const slots = new Map();
  for (const [key, value] of Object.entries(parent)) {
    if (children.has(value)) slots.set(key, value);
  }
  return slots;
}

/** @param {ts.Node | readonly ts.Node[]} child @returns {child is readonly ts.Node[]} */
function isChildList(child) {
  return Array.isArray(child);
}

/**
 * @param {ts.SourceFile} base
 * @param {ts.SourceFile} current
 * @param {readonly DiffHunk[]} hunks
 */
function matchSourceStructure(base, current, hunks) {
  const beforeLocation = sourceLocations(base, hunks, 'before');
  const afterLocation = sourceLocations(current, hunks, 'after');
  /** @type {Map<ts.Node, ts.Node>} */
  const matches = new Map([[current, base]]);
  /** @type {Set<ts.Node>} */
  const visited = new Set();

  /** @param {ts.Node} parent @param {ts.Node} previousParent */
  function matchChildren(parent, previousParent) {
    visited.add(parent);
    const previousSlots = childSlots(previousParent);
    for (const [key, child] of childSlots(parent)) {
      const previous = previousSlots.get(key);
      if (previous === undefined) continue;
      if (isChildList(child)) {
        if (!isChildList(previous)) continue;
        for (const [node, baseNode] of matchSiblings(previous, child, beforeLocation, afterLocation)) {
          matches.set(node, baseNode);
        }
      } else if (!isChildList(previous) && child.kind === previous.kind) {
        matches.set(child, previous);
      }
    }
  }

  /** @param {ts.Node} node @returns {ts.Node | undefined} */
  function correspondingNode(node) {
    const previous = matches.get(node);
    if (previous !== undefined || visited.has(node.parent)) return previous;
    const previousParent = correspondingNode(node.parent);
    if (previousParent !== undefined) {
      matchChildren(node.parent, previousParent);
    }
    return matches.get(node);
  }

  /** @param {ts.Node} previous @param {ts.Node} node */
  function correspondingPosition(previous, node) {
    const before = beforeLocation(previous);
    const after = afterLocation(node);
    return (before.unchanged !== undefined && before.unchanged === after.unchanged)
      || (before.replacement !== undefined && before.replacement === after.replacement);
  }

  return { correspondingNode, correspondingPosition };
}

/** @param {ts.Node} node @returns {true | undefined} */
function hasParseError(node) {
  if ((node.flags & ts.NodeFlags.ThisNodeHasError) !== 0) return true;
  return ts.forEachChild(node, hasParseError);
}

/**
 * @param {ts.TryStatement} owner
 * @param {ts.SourceFile} source
 * @param {readonly ts.Diagnostic[]} diagnostics
 */
function canMatchOwner(owner, source, diagnostics) {
  if (diagnostics.length === 0) return true;
  const start = owner.getStart(source);
  return !hasParseError(owner) && !diagnostics.some((diagnostic) => {
    if (diagnostic.start === undefined || diagnostic.length === undefined) return true;
    return diagnostic.start < owner.end && diagnostic.start + Math.max(diagnostic.length, 1) > start;
  });
}

/**
 * @param {ts.SourceFile} sourceFile
 * @param {ts.CatchClause[]} clauses
 * @param {SourceComparison} comparison
 */
function changedCatchClauses(sourceFile, clauses, { before, hunks }) {
  if (hunks.length === 0) return [];
  const { sourceFile: base, diagnostics } = parseJavaScriptSyntax(sourceFile.fileName, before);
  const { correspondingNode, correspondingPosition } = matchSourceStructure(base, sourceFile, hunks);
  const previousClauses = new Set(
    emptyCatchClauses(base).filter((clause) => canMatchOwner(clause.parent, base, diagnostics)),
  );
  return clauses.filter((clause) => {
    const owner = correspondingNode(clause.parent);
    const previous = owner !== undefined && ts.isTryStatement(owner) ? owner.catchClause : undefined;
    return previous === undefined
      || !previousClauses.has(previous)
      || !correspondingPosition(previous, clause)
      || normalizeJavaScriptLineBreaks(previous.getText(base)) !== normalizeJavaScriptLineBreaks(clause.getText(sourceFile));
  });
}

/** @type {typeof import('./check.mjs').inspectSource} */
export const inspectSource = (path, contents, compareSource) => {
  const sourceFile = parseJavaScriptSource(path, contents);
  const clauses = emptyCatchClauses(sourceFile);
  if (clauses.length === 0) return [];
  const comparison = compareSource?.(sourceFile.text);
  const reportable = comparison === undefined ? clauses : changedCatchClauses(sourceFile, clauses, comparison);
  return reportable.map((clause) => ({
    path,
    line: sourceFile.getLineAndCharacterOfPosition(clause.getStart(sourceFile)).line + 1,
    message: 'Empty catch block has no statements or comments.',
  }));
};
