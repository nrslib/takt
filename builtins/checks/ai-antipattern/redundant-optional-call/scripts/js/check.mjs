// @ts-check
import ts from 'typescript';

/** @typedef {{readonly call: ts.CallExpression, readonly awaited: boolean}} BranchCall */
/** @typedef {import('../../../../../../src/core/models/machine-check-types.js').MachineCheckFinding} MachineCheckFinding */

/** @param {ts.Statement} statement @returns {BranchCall | undefined} */
function getSingleBranchCall(statement) {
  const onlyStatement = ts.isBlock(statement)
    ? statement.statements.length === 1 ? statement.statements[0] : undefined
    : statement;
  if (onlyStatement === undefined || !ts.isExpressionStatement(onlyStatement)) return undefined;
  const expression = onlyStatement.expression;
  const awaited = ts.isAwaitExpression(expression);
  const call = awaited ? expression.expression : expression;
  if (!ts.isCallExpression(call) || call.questionDotToken !== undefined) return undefined;
  return { call, awaited };
}

/** @param {ts.Expression} expression @returns {boolean} */
function isComparableCallee(expression) {
  if (ts.isIdentifier(expression) || expression.kind === ts.SyntaxKind.ThisKeyword) return true;
  return ts.isPropertyAccessExpression(expression)
    && expression.questionDotToken === undefined
    && isComparableCallee(expression.expression);
}

/**
 * @param {ts.Node} node
 * @param {ts.SourceFile} sourceFile
 * @param {ts.Printer} printer
 */
function printNode(node, sourceFile, printer) {
  return printer.printNode(ts.EmitHint.Unspecified, node, sourceFile);
}

/**
 * @param {ts.Expression} left
 * @param {ts.Expression} right
 * @param {ts.SourceFile} sourceFile
 * @param {ts.Printer} printer
 */
function sameCallee(left, right, sourceFile, printer) {
  return isComparableCallee(left)
    && isComparableCallee(right)
    && printNode(left, sourceFile, printer) === printNode(right, sourceFile, printer);
}

/**
 * @param {ts.CallExpression} left
 * @param {ts.CallExpression} right
 * @param {ts.SourceFile} sourceFile
 * @param {ts.Printer} printer
 */
function sameTypeArguments(left, right, sourceFile, printer) {
  const leftTypes = left.typeArguments ?? [];
  const rightTypes = right.typeArguments ?? [];
  return leftTypes.length === rightTypes.length && leftTypes.every((type, index) => (
    printNode(type, sourceFile, printer) === printNode(/** @type {ts.TypeNode} */ (rightTypes[index]), sourceFile, printer)
  ));
}

/**
 * @param {ts.Expression} condition
 * @param {'then' | 'else'} longerBranch
 * @returns {ts.Expression | undefined}
 */
function getConditionValue(condition, longerBranch) {
  while (ts.isParenthesizedExpression(condition)) condition = condition.expression;
  if (longerBranch === 'then' && !ts.isBinaryExpression(condition)) return condition;
  if (!ts.isBinaryExpression(condition)) return undefined;
  const expectedOperator = longerBranch === 'then'
    ? ts.SyntaxKind.ExclamationEqualsEqualsToken
    : ts.SyntaxKind.EqualsEqualsEqualsToken;
  if (condition.operatorToken.kind !== expectedOperator) return undefined;
  if (ts.isIdentifier(condition.right) && condition.right.text === 'undefined') return condition.left;
  if (ts.isIdentifier(condition.left) && condition.left.text === 'undefined') return condition.right;
  return undefined;
}

/**
 * @param {ts.IfStatement} statement
 * @param {ts.SourceFile} sourceFile
 * @param {ts.Printer} printer
 */
function matchesRedundantOptionalCall(statement, sourceFile, printer) {
  if (statement.elseStatement === undefined) return false;
  const thenCall = getSingleBranchCall(statement.thenStatement);
  const elseCall = getSingleBranchCall(statement.elseStatement);
  if (thenCall === undefined || elseCall === undefined || thenCall.awaited !== elseCall.awaited) return false;
  const longerBranch = thenCall.call.arguments.length > elseCall.call.arguments.length
    ? 'then'
    : elseCall.call.arguments.length > thenCall.call.arguments.length
      ? 'else'
      : undefined;
  if (longerBranch === undefined) return false;
  const longer = longerBranch === 'then' ? thenCall.call : elseCall.call;
  const shorter = longerBranch === 'then' ? elseCall.call : thenCall.call;
  if (longer.arguments.length !== shorter.arguments.length + 1) return false;
  if (!sameCallee(longer.expression, shorter.expression, sourceFile, printer)) return false;
  if (!sameTypeArguments(longer, shorter, sourceFile, printer)) return false;
  if ([...longer.arguments, ...shorter.arguments].some(ts.isSpreadElement)) return false;
  if (!shorter.arguments.every((argument, index) => (
    printNode(argument, sourceFile, printer) === printNode(/** @type {ts.Expression} */ (longer.arguments[index]), sourceFile, printer)
  ))) return false;

  const option = longer.arguments.at(-1);
  if (option === undefined || !ts.isObjectLiteralExpression(option) || option.properties.length !== 1) return false;
  const property = option.properties[0];
  if (property === undefined || (!ts.isPropertyAssignment(property) && !ts.isShorthandPropertyAssignment(property))) return false;
  if (ts.isShorthandPropertyAssignment(property) && property.objectAssignmentInitializer !== undefined) return false;
  if (!ts.isIdentifier(property.name) && !ts.isStringLiteral(property.name)) return false;
  const conditionValue = getConditionValue(statement.expression, longerBranch);
  if (conditionValue === undefined
    || (!ts.isIdentifier(conditionValue) && !ts.isPropertyAccessExpression(conditionValue))) return false;
  const propertyValue = ts.isPropertyAssignment(property) ? property.initializer : property.name;
  return printNode(propertyValue, sourceFile, printer) === printNode(conditionValue, sourceFile, printer);
}

/** @param {ts.SourceFile} sourceFile @returns {MachineCheckFinding[]} */
function inspectSyntaxTree(sourceFile) {
  const parseDiagnostics = /** @type {ts.SourceFile & {readonly parseDiagnostics?: readonly ts.Diagnostic[]}} */ (
    sourceFile
  ).parseDiagnostics;
  if (parseDiagnostics === undefined || parseDiagnostics.length > 0) {
    throw new Error(`Could not parse ${sourceFile.fileName}`);
  }
  const printer = ts.createPrinter();
  /** @type {MachineCheckFinding[]} */
  const findings = [];
  /** @param {ts.Node} node */
  const visit = (node) => {
    if (ts.isIfStatement(node) && matchesRedundantOptionalCall(node, sourceFile, printer)) {
      findings.push({
        path: sourceFile.fileName,
        line: sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1,
        message: 'Redundant optional-call branches match the ai-antipattern policy; this is a syntactic policy match, not proof of a semantic bug.',
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return findings;
}

/**
 * @param {string} sourceText
 * @param {string} [fileName]
 */
export function findRedundantOptionalCalls(sourceText, fileName = 'source.ts') {
  const sourceFile = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true);
  return inspectSyntaxTree(sourceFile);
}

/** @param {Buffer} contents */
function decodeSource(contents) {
  if (contents[0] === 0xff && contents[1] === 0xfe) return contents.toString('utf16le', 2);
  if (contents[0] === 0xfe && contents[1] === 0xff) {
    const end = contents.length - contents.length % 2;
    return Buffer.from(contents.subarray(2, end)).swap16().toString('utf16le');
  }
  const hasUtf8Bom = contents[0] === 0xef && contents[1] === 0xbb && contents[2] === 0xbf;
  return contents.toString('utf8', hasUtf8Bom ? 3 : 0);
}

/** @type {typeof import('./check.mjs').inspectSource} */
export const inspectSource = (path, contents) => findRedundantOptionalCalls(decodeSource(contents), path);
