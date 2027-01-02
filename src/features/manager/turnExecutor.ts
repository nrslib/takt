import type { DaemonStateRequest, DaemonStateReply } from '../../core/daemon/processProtocol.js';
import type { ManagerConversationPlan } from './conversationPlan.js';
import type { ManagerAssignmentIdentity } from './assignment.js';
import { withManagerAssignment } from './assignment.js';
import { TAKT_MANAGER_MCP_SERVER_NAME } from './managerMcp.js';
import { TAKT_MCP_MANAGER_TOOL_NAMES } from '../mcp/server.js';
import { createMcpAdapter } from '../../infra/providers/mcp/index.js';
import { buildMcpServerSetIdentity } from '../../infra/config/runtime-provider/mcp-schema.js';
import { getManagerOutputSchema, parseManagerResponse } from './turnResponse.js';
import { withoutDiagnosticLogging } from '../../shared/utils/diagnostic-context.js';
import type { ConversationActivity } from '../../shared/types/conversation-activity.js';
import { verifyManagerConversation } from './formalSpecVerification.js';
import type { ResolvedFormalSpecConfiguration } from '../interactive/taskInstructionFormat.js';
import { createToolEventIdentifier, createTurnActivityReporter, reportTurnStream } from './turnActivity.js';
import { callWithManagerSessionRecovery } from './sessionRecovery.js';
import type { ToolActivityEvent } from '../../shared/tool-activity/types.js';
import type { ImageAttachmentReference } from '../../shared/types/image-attachments.js';
import { expandImageAttachmentPlaceholders } from '../../infra/providers/imageAttachmentPrompt.js';
import { withProgressNotesGuidance } from '../../shared/prompts/progress-notes.js';
import { withNoninteractiveChildCliGuidance } from '../../shared/prompts/noninteractive-child-cli.js';
import { getLabel } from '../../shared/i18n/index.js';
import type { DirectorRegistrationContext } from '../../core/daemon/goalRegistration.js';
import { redactExecutionValue } from '../../shared/utils/execution-secrets.js';
import { mcpExecutionCredentials } from '../../infra/config/runtime-provider/mcp-credentials.js';
import { withProviderCredentialRedaction } from '../../infra/provider-credential-redaction.js';

const managerToolNames = [
  ...TAKT_MCP_MANAGER_TOOL_NAMES, 'takt_pause_goal', 'takt_resume_goal', 'takt_abort_goal',
];

const addRepositoryTools = new Set([
  'takt_add_workspace_repository',
  `mcp__${TAKT_MANAGER_MCP_SERVER_NAME}__takt_add_workspace_repository`,
  `${TAKT_MANAGER_MCP_SERVER_NAME}__takt_add_workspace_repository`,
  `${TAKT_MANAGER_MCP_SERVER_NAME}_takt_add_workspace_repository`,
]);

export interface ManagerTurnInput {
  directorRegistration?: DirectorRegistrationContext;
  openCodeWorkspaceAccess?: import('../../infra/providers/types.js').OpenCodeWorkspaceAccess;
  requestDaemon?: (request: DaemonStateRequest) => Promise<DaemonStateReply>;
  operationId?: string;
  prompt: string;
  imageAttachments?: ImageAttachmentReference[];
  sessionId: string | undefined;
  abortSignal: AbortSignal;
  assignment: ManagerAssignmentIdentity | undefined;
  eventTurn?: true;
  directorProposalBatch?: true;
  managerProposalBatch?: true;
  proposalActions?: true;
  patrol?: boolean;
  verify?: ResolvedFormalSpecConfiguration & { repositoryDirectory: string };
  onProviderOutput?: () => void;
  onActivity?: (activity: ConversationActivity) => void;
  onText?: (message: string) => void;
  onToolEvent?: (event: ToolActivityEvent) => void;
  recovery?: { context: string; invalidateSession(): Promise<void> };
}

export function createManagerTurnExecutor(cwd: string, plan: ManagerConversationPlan) {
  const agent = plan.ctx.provider.setup({ name: 'manager', systemPrompt: withProgressNotesGuidance(plan.strategy.systemPrompt, plan.ctx.lang) });
  return {
    execute(input: ManagerTurnInput) {
      const run = async () => {
        const signal = input.abortSignal;
        signal.throwIfAborted();
        const identify = createToolEventIdentifier();
        if (input.verify !== undefined) return verifyManagerConversation(cwd, plan, input, input.verify, identify);
        let assignment = input.assignment;
        const reporter = createTurnActivityReporter((activity) => input.onActivity?.(activity), (message) => input.onText?.(message),
          plan.ctx.provider.nativeStructuredOutputToolName);
        const servers = plan.ctx.mcpServers === undefined ? undefined : Object.fromEntries(
          Object.entries(plan.ctx.mcpServers).map(([name, config]) => [name,
            assignment === undefined || name !== TAKT_MANAGER_MCP_SERVER_NAME ? config : withManagerAssignment(config, assignment)]),
        );
        let prepared: Awaited<ReturnType<ReturnType<typeof createMcpAdapter>['prepare']>> | undefined;
        try {
          if (servers !== undefined) {
            const adapter = createMcpAdapter(plan.ctx.providerType);
            const resolved = { enabled: true, servers, serverNames: Object.keys(servers).sort(), identity: buildMcpServerSetIdentity(servers) };
            adapter.validate(resolved);
            prepared = await adapter.prepare(resolved, {
              cwd, abortSignal: signal, permissionMode: 'full',
              ...(plan.ctx.providerType === 'codex'
                ? { toolApprovalAllowlist: { [TAKT_MANAGER_MCP_SERVER_NAME]: managerToolNames } } : {}),
            });
          }
          signal.throwIfAborted();
          const additions = new Set<string>();
          const native = plan.ctx.provider.supportsNativeImageInput;
          const turnPrompt = native ? input.prompt : expandImageAttachmentPlaceholders(input.prompt, input.imageAttachments);
          const basePrompt = withNoninteractiveChildCliGuidance(turnPrompt, plan.ctx.lang);
          const prompt = plan.ctx.providerType === 'opencode' && input.openCodeWorkspaceAccess !== undefined
            ? `${basePrompt}\n\n${getLabel('manager.workspaceAccessTiming', plan.ctx.lang)}` : basePrompt;
          if (!native && input.imageAttachments?.length) input.onText?.(`Provider "${plan.ctx.providerType}" does not support native image input; image paths were added to the prompt.`);
          const credentials = mcpExecutionCredentials(servers ?? {}).values;
          const providerAgent: typeof agent = {
            ...agent,
            call: (prompt, options) => withProviderCredentialRedaction(credentials, options,
              (resolved) => agent.call(prompt, resolved)),
          };
          const response = await callWithManagerSessionRecovery(providerAgent, {
            resume: prompt,
            fresh: input.recovery === undefined || input.recovery.context.length === 0
              ? prompt : `${prompt}\n\nBusiness context (not approval): ${input.recovery.context}`,
          }, {
            cwd, model: plan.ctx.model, sessionId: input.patrol ? undefined : input.sessionId, abortSignal: signal,
            providerOptions: plan.ctx.providerOptions, permissionMode: 'full',
            ...(plan.ctx.providerType === 'opencode' && input.openCodeWorkspaceAccess !== undefined
              ? { openCodeWorkspaceAccess: input.openCodeWorkspaceAccess } : {}),
            aiReviewPermissions: plan.ctx.aiReviewPermissions,
            ...(native && input.imageAttachments?.length ? { imageAttachments: input.imageAttachments } : {}),
            ...(servers?.[TAKT_MANAGER_MCP_SERVER_NAME] !== undefined
              && (plan.ctx.providerType === 'claude' || plan.ctx.providerType === 'claude-sdk')
              ? { allowedTools: managerToolNames.map((name) => `mcp__${TAKT_MANAGER_MCP_SERVER_NAME}__${name}`) }
              : {}),
            outputSchema: getManagerOutputSchema(plan.ctx.providerType, input.proposalActions, input.managerProposalBatch), language: plan.ctx.lang,
            ...(input.recovery === undefined ? {} : { callerManagedSession: true as const }),
            mcpServers: servers, preparedMcp: prepared, callerManagedMcp: true,
            onStream: (raw) => {
              const event = reportTurnStream(raw, identify, reporter, input);
              if (event.type === 'tool_use') {
                if (addRepositoryTools.has(event.data.tool)) additions.add(event.data.id);
              }
              if (event.type === 'tool_result' && event.data.id !== undefined
                && additions.delete(event.data.id) && !event.data.isError) {
                try {
                  const content: unknown = JSON.parse(event.data.content);
                  const value = (Array.isArray(content)
                    ? JSON.parse(content.find((block) => block.type === 'text')?.text) : content) as { workspace?: { id?: string } } | null;
                  if (value?.workspace?.id) assignment = { kind: 'workspace', workspaceId: value.workspace.id };
                } catch { return; }
              }
            },
          }, input.patrol ? undefined : input.recovery?.invalidateSession, reporter.discard, input.directorRegistration === undefined);
          signal.throwIfAborted();
          return { ...redactExecutionValue(parseManagerResponse(redactExecutionValue(response), plan.ctx.providerType, input.proposalActions, input.managerProposalBatch)),
            sessionId: response.sessionId, assignment };
        } finally {
          reporter.discard();
          await prepared?.dispose();
        }
      };
      return input.recovery === undefined ? run() : withoutDiagnosticLogging(run);
    },
  };
}
