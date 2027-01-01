import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

type ExitSyntax = 'exit' | 'exitCode';

interface ExitSite {
  readonly file: string;
  readonly enclosing: string;
  readonly syntax: ExitSyntax;
}

interface InventoryEntry extends ExitSite {
  readonly count: number;
  /** Where the user reads the failure that ends with this exit, or why none is owed. */
  readonly diagnostic: string;
}

// Every explicit non-zero exit in the .ts, .tsx, and .mjs sources under src/. A new or moved exit fails this test until
// its row says where the failure is printed with the running takt version, or
// why the exit is not a user-facing failure.
const inventory: readonly InventoryEntry[] = [
  { file: 'src/app/cli/commands.ts', enclosing: '<module>', syntax: 'exitCode', count: 8,
    diagnostic: 'worker token and facet type errors write stderr with the version; caccia, merge, and pipeline print through shared/ui error(); install/update 130/143 are signal exits' },
  { file: 'src/app/cli/commands.ts', enclosing: '<module>', syntax: 'exit', count: 1, diagnostic: 'shared/ui error()' },
  { file: 'src/app/cli/index.ts', enclosing: '<module>', syntax: 'exit', count: 3,
    diagnostic: 'shared/ui error() for removed commands and the top-level catch; Commander outputError for parse errors' },
  { file: 'src/app/cli/routing.ts', enclosing: 'executeDefaultAction', syntax: 'exit', count: 10,
    diagnostic: 'shared/ui error() before each exit; the pipeline exit code follows its own shared/ui error() output' },
  { file: 'src/app/daemon-turn/index.ts', enclosing: 'fatal', syntax: 'exitCode', count: 2, diagnostic: 'machine-facing daemon child; not a terminal error of the CLI' },
  { file: 'src/app/daemon-turn/index.ts', enclosing: 'exitAfter', syntax: 'exitCode', count: 2, diagnostic: 'machine-facing daemon child; not a terminal error of the CLI' },
  { file: 'src/app/mcp/index.ts', enclosing: '<module>', syntax: 'exitCode', count: 1, diagnostic: 'MCP server process; not a terminal error of the CLI' },
  { file: 'src/app/mcp/manager.ts', enclosing: '<module>', syntax: 'exitCode', count: 1, diagnostic: 'MCP server process; not a terminal error of the CLI' },
  { file: 'src/app/worker-pool-project/index.ts', enclosing: '<module>', syntax: 'exitCode', count: 2, diagnostic: 'machine-facing worker child; not a terminal error of the CLI' },
  { file: 'src/app/worker-pool-project/index.ts', enclosing: 'stop', syntax: 'exitCode', count: 1, diagnostic: 'machine-facing worker child; not a terminal error of the CLI' },
  { file: 'src/commands/analyze-usage.ts', enclosing: 'main', syntax: 'exitCode', count: 1, diagnostic: 'stderr with the version, then the usage text' },
  { file: 'src/features/daemon/lifecycle.ts', enclosing: 'runDaemonForeground', syntax: 'exitCode', count: 1,
    diagnostic: 'propagates the daemon child exit code; the child owns its diagnostics' },
  { file: 'src/features/interactive/aiCaller.ts', enclosing: 'onSigInt', syntax: 'exit', count: 2, diagnostic: 'SIGINT exit, not a failure' },
  { file: 'src/features/tasks/execute/forceShutdown.ts', enclosing: 'forceExitAfterOpenCodeCleanup', syntax: 'exit', count: 1, diagnostic: 'forced SIGINT exit, not a failure' },
  { file: 'src/features/tasks/execute/loopAnalysisWorker.ts', enclosing: 'main', syntax: 'exitCode', count: 2, diagnostic: 'machine-facing worker child' },
  { file: 'src/features/tasks/execute/selectAndExecute.ts', enclosing: 'selectAndExecuteTask', syntax: 'exit', count: 1,
    diagnostic: 'the workflow failure was already printed through shared/ui error()' },
  { file: 'src/features/tasks/list/listNonInteractive.ts', enclosing: 'deleteFilteredTasks', syntax: 'exit', count: 2,
    diagnostic: 'INFO failure lines with the version' },
  { file: 'src/features/tasks/list/listNonInteractive.ts', enclosing: 'listTasksNonInteractive', syntax: 'exit', count: 4,
    diagnostic: 'INFO failure lines with the version; sync failures print their cause through shared/ui error()' },
  { file: 'src/features/web-ui/worker-entry.ts', enclosing: '<module>', syntax: 'exitCode', count: 1, diagnostic: 'Web UI worker child; not a terminal error of the CLI' },
  { file: 'src/features/workflowMaker/command.ts', enclosing: 'runWorkflowMakerCommand', syntax: 'exitCode', count: 1, diagnostic: 'shared/ui error()' },
  { file: 'src/infra/deepseek-harness/runtime-diagnostic-observer.mjs', enclosing: '<module>', syntax: 'exit', count: 1,
    diagnostic: 'machine-facing DeepSeek runtime child' },
  { file: 'src/infra/deepseek-harness/runtime-supervisor.mjs', enclosing: '<module>', syntax: 'exit', count: 7,
    diagnostic: 'machine-facing DeepSeek runtime child' },
  { file: 'src/infra/deepseek-harness/runtime-supervisor.mjs', enclosing: '<module>', syntax: 'exitCode', count: 2,
    diagnostic: 'machine-facing DeepSeek runtime child' },
  { file: 'src/infra/pr-summary/capture-browser-worker.ts', enclosing: '<module>', syntax: 'exitCode', count: 1,
    diagnostic: 'browser capture child; the parent records why the screenshot was skipped in the summary' },
  { file: 'src/shared/prompt/confirm.ts', enclosing: 'promptTerminalLineWithCancel', syntax: 'exit', count: 1, diagnostic: 'SIGINT exit, not a failure' },
  { file: 'src/shared/prompt/select.ts', enclosing: 'processKey', syntax: 'exit', count: 1, diagnostic: 'Ctrl+C exit, not a failure' },
  { file: 'src/shared/utils/updateNotifierWorker.ts', enclosing: '<module>', syntax: 'exitCode', count: 1, diagnostic: 'machine-facing update-check child' },
];

function isProcessMember(node: ts.Node, name: string): boolean {
  return ts.isPropertyAccessExpression(node) && node.name.text === name
    && ts.isIdentifier(node.expression) && node.expression.text === 'process';
}

function isZero(node: ts.Node | undefined): boolean {
  return node !== undefined && ts.isNumericLiteral(node) && node.text === '0';
}

function enclosingName(node: ts.Node): string {
  for (let current = node.parent; current !== undefined; current = current.parent) {
    if ((ts.isFunctionDeclaration(current) || ts.isMethodDeclaration(current)) && current.name !== undefined) {
      return current.name.getText();
    }
    if ((ts.isArrowFunction(current) || ts.isFunctionExpression(current)) && ts.isVariableDeclaration(current.parent)) {
      return current.parent.name.getText();
    }
  }
  return '<module>';
}

function findExitSites(file: string, source: string): ExitSite[] {
  const sites: ExitSite[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && isProcessMember(node.expression, 'exit')
      && node.arguments.length > 0 && !isZero(node.arguments[0])) {
      sites.push({ file, enclosing: enclosingName(node), syntax: 'exit' });
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && isProcessMember(node.left, 'exitCode') && !isZero(node.right)) {
      sites.push({ file, enclosing: enclosingName(node), syntax: 'exitCode' });
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true));
  return sites;
}

function countSites(sites: readonly ExitSite[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const site of sites) {
    const key = `${site.file} ${site.enclosing} ${site.syntax}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function sourceFiles(): string[] {
  return execFileSync('git', [
    'ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', 'src/*.ts', 'src/*.tsx', 'src/*.mjs',
  ], { encoding: 'utf8' })
    .split('\0')
    .filter((file) => file !== '' && !file.startsWith('src/__tests__/') && existsSync(file));
}

describe('explicit non-zero exits', () => {
  it('match the reviewed inventory of where each failure is reported', () => {
    const found = countSites(sourceFiles().flatMap((file) => findExitSites(file, readFileSync(file, 'utf8'))));
    const expected = new Map(inventory.map((entry) => [`${entry.file} ${entry.enclosing} ${entry.syntax}`, entry.count]));

    expect(Object.fromEntries(found)).toEqual(Object.fromEntries(expected));
  });

  it('flags an exit after an INFO failure and a variable exit code, and ignores zero exits', () => {
    const source = [
      "import { info } from './ui.js';",
      'export function run(code: number): void {',
      "  info('Branch not found');",
      '  process.exit(1);',
      '}',
      'export function finish(code: number): void { process.exitCode = code; process.exit(0); process.exitCode = 0; }',
      "console.log(JSON.stringify({ tasks: [] }));",
    ].join('\n');

    expect(findExitSites('src/sample.ts', source)).toEqual([
      { file: 'src/sample.ts', enclosing: 'run', syntax: 'exit' },
      { file: 'src/sample.ts', enclosing: 'finish', syntax: 'exitCode' },
    ]);
  });
});
