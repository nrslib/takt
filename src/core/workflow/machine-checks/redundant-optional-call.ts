import { readFileSync, realpathSync, statSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import ts from 'typescript';
import type { MachineCheckFinding } from '../../models/machine-check-types.js';
import { isRealPathInside } from '../../../shared/utils/index.js';

const SUPPORTED_SCRIPT_KINDS: Readonly<Record<string, ts.ScriptKind>> = {
  '.js': ts.ScriptKind.JS,
  '.jsx': ts.ScriptKind.JSX,
  '.mjs': ts.ScriptKind.JS,
  '.cjs': ts.ScriptKind.JS,
  '.ts': ts.ScriptKind.TS,
  '.tsx': ts.ScriptKind.TSX,
  '.mts': ts.ScriptKind.TS,
  '.cts': ts.ScriptKind.TS,
};

interface BranchCall {
  readonly call: ts.CallExpression;
  readonly awaited: boolean;
}

function getSingleBranchCall(statement: ts.Statement): BranchCall | undefined {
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

function isComparableCallee(expression: ts.Expression): boolean {
  if (ts.isIdentifier(expression) || expression.kind === ts.SyntaxKind.ThisKeyword) return true;
  return ts.isPropertyAccessExpression(expression)
    && expression.questionDotToken === undefined
    && isComparableCallee(expression.expression);
}

function printNode(node: ts.Node, sourceFile: ts.SourceFile, printer: ts.Printer): string {
  return printer.printNode(ts.EmitHint.Unspecified, node, sourceFile);
}

function sameCallee(
  left: ts.Expression,
  right: ts.Expression,
  sourceFile: ts.SourceFile,
  printer: ts.Printer,
): boolean {
  return isComparableCallee(left)
    && isComparableCallee(right)
    && printNode(left, sourceFile, printer) === printNode(right, sourceFile, printer);
}

function sameTypeArguments(
  left: ts.CallExpression,
  right: ts.CallExpression,
  sourceFile: ts.SourceFile,
  printer: ts.Printer,
): boolean {
  const leftTypes = left.typeArguments ?? [];
  const rightTypes = right.typeArguments ?? [];
  return leftTypes.length === rightTypes.length && leftTypes.every((type, index) => (
    printNode(type, sourceFile, printer) === printNode(rightTypes[index]!, sourceFile, printer)
  ));
}

function getOptionPropertyName(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name)) return name.text;
  return undefined;
}

function getConditionValue(
  condition: ts.Expression,
  longerBranch: 'then' | 'else',
): ts.Expression | undefined {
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

function matchesRedundantOptionalCall(
  statement: ts.IfStatement,
  sourceFile: ts.SourceFile,
  printer: ts.Printer,
): boolean {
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
    printNode(argument, sourceFile, printer) === printNode(longer.arguments[index]!, sourceFile, printer)
  ))) return false;

  const option = longer.arguments.at(-1)!;
  if (!ts.isObjectLiteralExpression(option) || option.properties.length !== 1) return false;
  const property = option.properties[0]!;
  if (!ts.isPropertyAssignment(property) && !ts.isShorthandPropertyAssignment(property)) return false;
  if (ts.isShorthandPropertyAssignment(property) && property.objectAssignmentInitializer !== undefined) return false;
  const propertyName = getOptionPropertyName(property.name);
  const conditionValue = getConditionValue(statement.expression, longerBranch);
  if (propertyName === undefined || conditionValue === undefined) return false;
  const propertyValue = ts.isPropertyAssignment(property) ? property.initializer : property.name;
  if (printNode(propertyValue, sourceFile, printer) !== printNode(conditionValue, sourceFile, printer)) return false;
  if (ts.isIdentifier(conditionValue)) return propertyName === conditionValue.text;
  return ts.isPropertyAccessExpression(conditionValue) && propertyName === conditionValue.name.text;
}

function inspectSource(sourceFile: ts.SourceFile): MachineCheckFinding[] {
  const parseDiagnostics = (sourceFile as ts.SourceFile & {
    readonly parseDiagnostics?: readonly ts.Diagnostic[];
  }).parseDiagnostics;
  if (parseDiagnostics !== undefined && parseDiagnostics.length > 0) {
    throw new Error(`Could not parse ${sourceFile.fileName}`);
  }
  const printer = ts.createPrinter();
  const findings: MachineCheckFinding[] = [];
  const visit = (node: ts.Node): void => {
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

export function findRedundantOptionalCalls(
  sourceText: string,
  fileName = 'source.ts',
): MachineCheckFinding[] {
  const sourceFile = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  return inspectSource(sourceFile);
}

export function runRedundantOptionalCallCheck(input: {
  readonly repositoryRoot: string;
  readonly changedFiles: readonly string[];
}): MachineCheckFinding[] {
  const findings: MachineCheckFinding[] = [];
  for (const changedFile of input.changedFiles) {
    const scriptKind = SUPPORTED_SCRIPT_KINDS[extname(changedFile)];
    if (scriptKind === undefined) continue;
    const absolutePath = resolve(input.repositoryRoot, changedFile);
    let canonicalPath: string;
    try {
      canonicalPath = realpathSync(absolutePath);
      if (!isRealPathInside(input.repositoryRoot, canonicalPath) || !statSync(canonicalPath).isFile()) {
        throw new Error(`Machine check source must be a file inside the repository: ${changedFile}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR') continue;
      throw error;
    }
    const sourceText = readFileSync(canonicalPath, 'utf8');
    const sourceFile = ts.createSourceFile(changedFile, sourceText, ts.ScriptTarget.Latest, true, scriptKind);
    findings.push(...inspectSource(sourceFile));
  }
  return findings;
}
