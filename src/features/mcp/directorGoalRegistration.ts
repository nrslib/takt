import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod/v4';
import { DirectorRegistrationDecisionSchema, type DirectorRegistrationContext } from '../../core/daemon/goalRegistration.js';
import type { ManagerAssignment } from '../manager/startupResolution.js';
import { registerDirectorGoal } from '../manager/directorGoalRegistration.js';
import { jsonResult } from './response.js';
import { errorResult } from './operations.js';

export const DIRECTOR_REGISTRATION_TOOL = 'takt_register_director_goal';

export function registerDirectorGoalTool(server: McpServer, options: {
  configDirectory: string;
  currentAssignment(): Promise<ManagerAssignment>;
  currentProposal(): DirectorRegistrationContext | undefined;
  withTurn(action: () => Promise<CallToolResult>): Promise<CallToolResult>;
  turnSignal(signal: AbortSignal): AbortSignal;
}): void {
  server.registerTool(DIRECTOR_REGISTRATION_TOOL, {
    title: 'Register the human-approved director proposal',
    description: 'Only the current approved director proposal can be registered. Choose goal, epic with assigned repository members and zero-based acceptanceCriteriaIndices covering every criterion, or return with reason as the required explanation for returning the original proposal to the director when the agreement cannot be preserved. Returning creates no human inquiry, goal, or Epic and ends this handoff without resuming or retrying it. Content is read from the durable original. Failure never retries automatically. Returns the saved decision, terminal state, and created IDs.',
    inputSchema: z.object({ decision: DirectorRegistrationDecisionSchema }).strict(),
  }, async ({ decision }, extra) => {
    try {
      return await options.withTurn(async () => jsonResult(await registerDirectorGoal(options.configDirectory,
        await options.currentAssignment(), options.currentProposal(), decision, options.turnSignal(extra.signal))));
    } catch (error) { return errorResult('Director goal registration failed', error); }
  });
}
