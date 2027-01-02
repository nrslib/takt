import type { OpenCodeWorkspaceAccess } from '../providers/types.js';

type RequestOptions = { signal?: AbortSignal };
type SessionRequest = { sessionID: string; directory: string; validateSession?: () => void };
type Result<T> = { data?: T; error?: unknown };

export class OpenCodeMcpConnectionError extends Error {
  override readonly name = 'OpenCodeMcpConnectionError';
}

export class OpenCodeCancelledSessionCleanupError extends Error {
  override readonly name = 'OpenCodeCancelledSessionCleanupError';

  constructor() {
    super('Failed to remove the cancelled OpenCode session');
  }
}

export interface OpenCodeSdkState {
  readonly directory: string;
  readonly stale: boolean;
}

export interface ManagedOpenCodeTransport extends OpenCodeTransport {
  readonly sdkState: OpenCodeSdkState;
}

export interface OpenCodeResolvedModel {
  providerID: string;
  modelID: string;
  variant?: string;
}

export interface OpenCodeMessage {
  info: { id: string; role: string; error?: unknown; summary?: unknown; time: { created: number; completed?: number } };
  parts: Array<{ type: string; [key: string]: unknown }>;
}

/** The operations used by TAKT's attempt and compaction runners. */
export interface OpenCodeTransport {
  resolveModel?(input: { directory: string; sessionID?: string; agent?: string; validateSession?: () => void }, options?: RequestOptions): Promise<OpenCodeResolvedModel>;
  session: {
    create(input: { directory: string }, options?: RequestOptions): Promise<Result<{ id: string }>>;
    get(input: SessionRequest, options?: RequestOptions): Promise<Result<{ id: string }>>;
    messages(input: SessionRequest, options?: RequestOptions): Promise<Result<OpenCodeMessage[]>>;
    promptAsync(input: SessionRequest & {
      agent: string;
      model: OpenCodeResolvedModel;
      parts: readonly { type: 'text'; text: string }[];
      tools: Record<string, boolean>;
      system?: string;
      variant?: string;
      allowConfiguredMcpTools?: boolean;
      allowedMcpServers?: readonly string[];
      allowedMcpToolServers?: readonly string[];
      externalDirectoryAllowlist?: readonly string[];
      readonlyDirectories?: readonly string[];
      workspaceAccess?: OpenCodeWorkspaceAccess;
      onPromptDispatch?: () => void;
    }, options?: RequestOptions): Promise<unknown>;
    abort(input: SessionRequest, options: RequestOptions): Promise<Result<boolean>>;
    summarize(input: SessionRequest & { providerID: string; modelID: string }, options?: RequestOptions): Promise<unknown>;
  };
  event: {
    subscribe(input: { directory: string; sessionID: string }, options: RequestOptions): Promise<{ stream: AsyncIterable<unknown> }>;
  };
  permission: {
    reply(input: { sessionID: string; requestID: string; directory: string; reply: 'once' | 'always' | 'reject' }, options: RequestOptions): Promise<unknown>;
  };
  question: {
    reply(input: { requestID: string; directory: string; answers: string[][] }, options: RequestOptions): Promise<unknown>;
    reject(input: { requestID: string; directory: string }, options: RequestOptions): Promise<unknown>;
  };
}
