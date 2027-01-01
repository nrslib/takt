#!/usr/bin/env node

import '../environment.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createTaktMcpServer } from './server.js';
import { isDirectEntrypoint } from '../../shared/utils/entrypoint.js';

import { TurnToolScope } from '../../features/daemonTurn/toolScope.js';
import { MANAGER_ASSIGNMENT_ENV, managerAssignmentSchema } from '../../features/manager/assignment.js';
import { getGlobalConfigDir } from '../../infra/config/paths.js';
import { openDaemonStorageDiagnostics } from '../../infra/daemon/diagnostics.js';
import { resolveGitRepositoryDirectory } from '../../infra/task/repositoryDirectory.js';

function resolveToolSet(argv: readonly string[]): 'all' | 'read-only' | 'manager' {
  const index = argv.indexOf('--tool-set');
  if (index === -1) {
    return 'all';
  }
  const value = argv[index + 1];
  if (value === 'all' || value === 'read-only' || value === 'manager') {
    return value;
  }
  throw new Error('--tool-set must be "all", "read-only" or "manager"');
}

function shouldIncludeReferenceMarkers(argv: readonly string[]): boolean {
  return argv.includes('--include-reference-markers');
}

function reportStdioError(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}

async function connectManagerStdio(server: ReturnType<typeof createTaktMcpServer>,
  transport: StdioServerTransport, turnScope: TurnToolScope): Promise<void> {
  const stdin = process.stdin;
  const closeDiagnostics = openDaemonStorageDiagnostics(getGlobalConfigDir());
  let draining: Promise<void> | undefined;
  let closing: Promise<void> | undefined;

  const drain = () => {
    stdin.off('end', onEnd);
    // Accepted tools may still write diagnostics after the client closes stdin.
    return draining ??= turnScope.end().finally(closeDiagnostics);
  };
  const close = () => closing ??= drain().finally(() => server.close());
  const onEnd = () => { void close().catch(reportStdioError); };
  transport.onclose = () => { void drain().catch(reportStdioError); };
  stdin.once('end', onEnd);
  try {
    await server.connect(transport);
  } catch (error) {
    await close().catch(reportStdioError);
    throw error;
  }
}

export async function connectTaktMcpServerToStdio(): Promise<void> {
  const argv = process.argv.slice(2);
  const toolSet = resolveToolSet(argv);
  const rawAssignment = process.env[MANAGER_ASSIGNMENT_ENV];
  const managerAssignment = toolSet !== 'manager' ? undefined
    : rawAssignment === undefined
      ? { kind: 'repository' as const, repositoryDirectory: await resolveGitRepositoryDirectory(process.cwd()) }
      : managerAssignmentSchema.parse(JSON.parse(rawAssignment));
  const turnScope = toolSet === 'manager' ? new TurnToolScope() : undefined;
  turnScope?.begin(new AbortController().signal);
  const server = createTaktMcpServer({}, {
    toolSet, managerAssignment, turnScope,
    includeReferenceMarkers: shouldIncludeReferenceMarkers(argv),
  });
  const transport = new StdioServerTransport();
  if (turnScope === undefined) return server.connect(transport);
  await connectManagerStdio(server, transport, turnScope);
}

if (isDirectEntrypoint(import.meta.url)) {
  void connectTaktMcpServerToStdio().catch(reportStdioError);
}
