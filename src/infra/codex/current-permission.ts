import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { z } from 'zod/v4';

const sandboxSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('readOnly'), networkAccess: z.literal(false) }),
  z.object({ type: z.literal('dangerFullAccess') }),
  z.object({
    type: z.literal('workspaceWrite'), writableRoots: z.array(z.string()),
    networkAccess: z.boolean(), excludeTmpdirEnvVar: z.boolean(), excludeSlashTmp: z.boolean(),
  }),
]);
export type CodexCurrentPermission =
  | { kind: 'profile'; name: string }
  | { kind: 'sandbox'; policy: z.infer<typeof sandboxSchema> };

interface CurrentPermissionInput {
  executablePath: string;
  cwd: string;
  env: Record<string, string>;
  configOverrides: readonly string[];
  abortSignal?: AbortSignal;
}

function terminatePermissionProcess(child: ChildProcess): void {
  if (process.platform !== 'win32' && child.pid !== undefined) {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  } else {
    child.kill('SIGKILL');
  }
}

/** Resolve defaults and project trust in Codex, without a model turn or persistent thread. */
export async function readCodexCurrentPermission(input: CurrentPermissionInput): Promise<CodexCurrentPermission> {
  input.abortSignal?.throwIfAborted();
  const child = spawn(input.executablePath, [
    ...input.configOverrides.flatMap((value) => ['-c', value]), 'app-server', '--stdio',
  ], { cwd: input.cwd, env: input.env, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
  const lines = createInterface({ input: child.stdout });
  child.stderr.resume();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  try {
    return await new Promise<CodexCurrentPermission>((resolve, reject) => {
      const fail = () => reject(new Error('Failed to resolve current Codex permissions'));
      child.once('error', fail);
      child.once('close', fail);
      child.stdin.on('error', fail);
      abort = () => reject(input.abortSignal?.reason);
      input.abortSignal?.addEventListener('abort', abort, { once: true });
      timer = setTimeout(fail, 30_000);
      let bytes = 0;
      let expectedId = 1;
      const send = (message: unknown) => child.stdin.write(JSON.stringify(message) + '\n');
      lines.on('line', (line) => {
        try {
          bytes += Buffer.byteLength(line);
          if (bytes > 4 * 1024 * 1024) throw new Error('Codex permission response exceeds limit');
          const message = z.object({
            id: z.number().optional(), result: z.unknown().optional(), error: z.unknown().optional(),
          }).parse(JSON.parse(line) as unknown);
          if (message.id === undefined) return;
          if (message.id !== expectedId || message.error !== undefined) throw new Error('Invalid Codex permission response');
          if (expectedId === 1) {
            expectedId = 2;
            send({ method: 'initialized' });
            send({ id: 2, method: 'config/read', params: { cwd: input.cwd, includeLayers: false } });
          } else if (expectedId === 2) {
            const { config } = z.object({ config: z.object({
              default_permissions: z.string().min(1).nullable(),
              mcp_servers: z.record(z.string(), z.unknown()).nullable().optional(),
            }) }).parse(message.result);
            if (config.default_permissions !== null) {
              resolve({ kind: 'profile', name: config.default_permissions });
              return;
            }
            expectedId = 3;
            send({ id: 3, method: 'thread/start', params: {
              cwd: input.cwd, ephemeral: true, approvalPolicy: 'never',
              // Resolving permissions must not execute startup hooks or launch MCP servers.
              config: {
                mcp_servers: Object.fromEntries(Object.keys(config.mcp_servers ?? {}).map((name) => [name, { enabled: false }])),
                features: { hooks: false },
              },
            } });
          } else {
            const current = z.object({
              sandbox: sandboxSchema,
              activePermissionProfile: z.object({ id: z.string().min(1) }).nullable(),
              thread: z.object({ ephemeral: z.literal(true) }),
            }).parse(message.result);
            resolve(current.activePermissionProfile === null
              ? { kind: 'sandbox', policy: current.sandbox }
              : { kind: 'profile', name: current.activePermissionProfile.id });
          }
        } catch { fail(); }
      });
      send({ id: 1, method: 'initialize', params: {
        clientInfo: { name: 'takt-permission-resolver', version: '1.0' },
        capabilities: { experimentalApi: true },
      } });
      if (input.abortSignal?.aborted) abort();
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (abort !== undefined) input.abortSignal?.removeEventListener('abort', abort);
    lines.close();
    terminatePermissionProcess(child);
    await closed;
  }
}

