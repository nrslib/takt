import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectTaktMcpServerToStdio } from '../app/mcp/index.js';
import { MANAGER_ASSIGNMENT_ENV } from '../features/manager/assignment.js';
import { installDaemonErrorLog, writeDaemonDiagnostic } from '../infra/daemon/diagnostics.js';

const doubles = vi.hoisted(() => ({ read: vi.fn(), server: vi.fn() }));
vi.mock('node:fs', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:fs')>(),
  readFileSync: doubles.read,
}));
vi.mock('../app/mcp/server.js', () => ({ createTaktMcpServer: doubles.server }));
vi.mock('../shared/utils/entrypoint.js', () => ({ isDirectEntrypoint: () => false }));
vi.mock('@modelcontextprotocol/sdk/server/stdio.js', () => ({ StdioServerTransport: InMemoryTransport }));

describe('Goal MCP startup configuration', () => {
  const originalArgv = process.argv;
  let server: McpServer;
  beforeEach(() => {
    vi.resetAllMocks();
    server = new McpServer({ name: 'test', version: '1' });
    doubles.server.mockReturnValue(server);
    vi.stubEnv(MANAGER_ASSIGNMENT_ENV, JSON.stringify({ kind: 'repository', repositoryDirectory: process.cwd() }));
    process.argv = ['node', 'takt-mcp'];
  });
  afterEach(async () => {
    await server.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    process.argv = originalArgv;
  });

  it.each(['all', 'manager', 'read-only'])('starts the requested %s tool set', async (toolSet) => {
    const connect = vi.spyOn(server, 'connect');
    process.argv.push('--tool-set', toolSet);
    await connectTaktMcpServerToStdio();
    expect(doubles.read).not.toHaveBeenCalled();
    expect(doubles.server).toHaveBeenCalledWith({}, expect.objectContaining({ toolSet }));
    expect(connect).toHaveBeenCalledOnce();
  });

  it('restores the diagnostic writer and removes the EOF listener when connection start fails', async () => {
    const write = vi.fn().mockResolvedValue(undefined);
    const restore = installDaemonErrorLog(async () => {}, write);
    const endListeners = process.stdin.listenerCount('end');
    const failure = new Error('Test transport cannot start');
    vi.spyOn(InMemoryTransport.prototype, 'start').mockRejectedValueOnce(failure);
    process.argv.push('--tool-set', 'manager');
    try {
      await expect(connectTaktMcpServerToStdio()).rejects.toBe(failure);
      expect(process.stdin.listenerCount('end')).toBe(endListeners);
      writeDaemonDiagnostic('info', 'after startup failure');
      expect(write).toHaveBeenCalledWith('after startup failure');
    } finally { restore(); }
  });
});
