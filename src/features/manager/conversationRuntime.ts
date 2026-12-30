import { TurnToolScope } from '../daemonTurn/toolScope.js';
import { createHash } from 'node:crypto';
import { invalidateGlobalConfigCache } from '../../infra/config/global/globalConfig.js';
import { createWorkspaceManagerContext } from './startupResolution.js';
import { conversationId } from '../../infra/conversations/identity.js';
import type { ConversationAssignment } from '../../infra/conversations/schema.js';
import { createManagerConversationPlan } from './conversationPlan.js';
import { connectManagerMcp } from './managerMcp.js';
import { getManagerOutputSchema } from './turnResponse.js';
import { createManagerTurnExecutor, type ManagerTurnInput } from './turnExecutor.js';
import type { ProviderType } from '../../infra/providers/types.js';
import type { AssistantCliOverrides } from '../../core/config/provider-resolution.js';
import type { ConversationDisplayAssignment } from './conversationPort.js';
import { CODEX_SESSION_CONTRACT } from '../../shared/codex-session-contract.js';
import { closeOpenCodeWorkspaceServers } from '../../infra/opencode/server-pool.js';
import { withManagerGithubAccountAsync } from './githubAccount.js';
import { registerExecutionSecrets } from '../../shared/utils/execution-env.js';
import type { DirectorProposalAction } from '../director/turnResponse.js';

type ManagerTurnOutput = Awaited<ReturnType<ReturnType<typeof createManagerTurnExecutor>['execute']>>;
type ConversationTurnOutput = Omit<ManagerTurnOutput, 'summary' | 'proposalAction'> & {
  summary: (NonNullable<ManagerTurnOutput['summary']> & { managerId?: string }) | null;
  proposalAction?: DirectorProposalAction | null;
};

export interface PreparedConversationRuntime {
  provider: ProviderType;
  model: string | null;
  language: 'ja' | 'en';
  contextKey: string;
  executor: {
    execute(input: ManagerTurnInput): Promise<ConversationTurnOutput>;
  };
  release?(): Promise<void>;
}
export interface ConversationRuntime {
  resolve(assignment: ConversationDisplayAssignment, signal: AbortSignal, agentOverrides?: AssistantCliOverrides): Promise<PreparedConversationRuntime>;
  close(): Promise<void>;
}

export function createConversationRuntime(configDirectory: string): ConversationRuntime {
  const entries = new Map<string, PreparedConversationRuntime & { dispose(): Promise<void> }>();
  return {
    async resolve(assignment, signal, agentOverrides) {
      if (assignment.kind === 'daemon') throw new Error('Director runtime is required for daemon conversations');
      const identity: ConversationAssignment = assignment.kind === 'workspace'
        ? { kind: 'workspace', workspaceId: assignment.workspaceId }
        : { kind: 'repository', repositoryDirectory: assignment.repositoryDirectory };
      const cwd = assignment.kind === 'repository' ? assignment.repositoryDirectory
        : createWorkspaceManagerContext({ id: assignment.workspaceId, name: assignment.name, repositoryDirectories: assignment.repositoryDirectories }, configDirectory).cwd;
      invalidateGlobalConfigCache();
      const plan = createManagerConversationPlan(cwd, { ...agentOverrides,
        ...(assignment.kind === 'workspace' ? { repositoryDirectories: assignment.repositoryDirectories } : {}),
      });
      const contextKey = createHash('sha256').update(JSON.stringify({
        provider: plan.ctx.providerType, model: plan.ctx.model, options: plan.ctx.providerOptions,
        mcp: plan.ctx.mcpServers, prompt: plan.strategy.systemPrompt, assignment,
        language: plan.ctx.lang,
        aiReviewPermissions: plan.ctx.aiReviewPermissions,
        ...(plan.ctx.providerType === 'codex' ? { sessionContract: CODEX_SESSION_CONTRACT } : {}),
      })).digest('hex');
      const id = conversationId(identity);
      const existing = entries.get(id);
      if (existing?.contextKey === contextKey) return existing;
      if (existing !== undefined) { await existing.dispose(); entries.delete(id); }
      const turnScope = new TurnToolScope();
      let activeTurn: { patrol: boolean; signal: AbortSignal; requestDaemon: ManagerTurnInput['requestDaemon'];
        directorRegistration?: ManagerTurnInput['directorRegistration'] } | undefined;
      const mcp = await connectManagerMcp(cwd, identity, plan.ctx.mcpServers, {
        turnScope,
        requestDaemon: (request) => {
          if (activeTurn?.requestDaemon === undefined || activeTurn.signal.aborted) throw new Error('Active daemon turn required');
          return activeTurn.requestDaemon(request);
        },
        conversationTurn: () => activeTurn === undefined || activeTurn.signal.aborted ? undefined
          : { patrol: activeTurn.patrol, ...(activeTurn.directorRegistration === undefined ? {} : { directorRegistration: activeTurn.directorRegistration }) },
      });
      try {
        await withManagerGithubAccountAsync(configDirectory, id, async () => plan.ctx.provider.preflight?.({
          cwd, abortSignal: signal, model: plan.ctx.model, providerOptions: plan.ctx.providerOptions,
          permissionMode: 'full', mcpServers: mcp.servers, outputSchema: getManagerOutputSchema(plan.ctx.providerType),
          aiReviewPermissions: plan.ctx.aiReviewPermissions,
        }), signal);
        const executor = createManagerTurnExecutor(cwd, { ...plan, ctx: { ...plan.ctx, mcpServers: mcp.servers } });
        const entry = { provider: plan.ctx.providerType, model: plan.ctx.model ?? null, language: plan.ctx.lang,
          contextKey, executor: { async execute(turn: Parameters<typeof executor.execute>[0]) {
            turnScope.begin(turn.abortSignal, turn.operationId);
            activeTurn = { patrol: turn.patrol === true, signal: turn.abortSignal, requestDaemon: turn.requestDaemon,
              ...(turn.directorRegistration === undefined ? {} : { directorRegistration: turn.directorRegistration }) };
            try {
              turn.abortSignal.throwIfAborted();
              return await withManagerGithubAccountAsync(configDirectory, id, () => {
                registerExecutionSecrets([process.env.GH_TOKEN, process.env.GITHUB_TOKEN]);
                return executor.execute(turn);
              }, turn.abortSignal);
            }
            finally { await turnScope.end(); activeTurn = undefined; }
          } }, async dispose() {
            const results = await Promise.allSettled([
              mcp.dispose(),
              ...(plan.ctx.providerType === 'opencode' ? [closeOpenCodeWorkspaceServers(id)] : []),
            ]);
            const errors = results.flatMap((result) => result.status === 'rejected' ? [result.reason] : []);
            if (errors.length > 0) throw new AggregateError(errors, 'Manager runtime cleanup failed');
          } };
        entries.set(id, entry);
        return entry;
      } catch (error) { await mcp.dispose(); throw error; }
    },
    async close() {
      const results = await Promise.allSettled([...entries.values()].map((entry) => entry.dispose()));
      entries.clear();
      const errors = results.filter((result) => result.status === 'rejected').map((result) => result.reason);
      if (errors.length > 0) throw new AggregateError(errors, 'Conversation runtime cleanup failed');
    },
  };
}
