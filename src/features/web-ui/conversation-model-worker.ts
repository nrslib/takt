import { parentPort, type MessagePort } from 'node:worker_threads';
import { invalidateGlobalConfigCache } from '../../infra/config/global/globalConfig.js';
import { resolveAssistantProviderModel } from '../interactive/assistantConfig.js';
import { conversationDirectory } from '../manager/startupResolution.js';
import type { ConversationModel } from '../../shared/types/conversation-model.js';
import type { ConversationModelInput } from './conversation-model-reader.js';

function resolveConversationModel({ assignment, configDirectory, overrides }: ConversationModelInput): ConversationModel {
  try {
    // Only this worker's private environment is changed. An absent daemon value must clear a Web override.
    if (overrides.provider === undefined) delete process.env.TAKT_PROVIDER;
    else process.env.TAKT_PROVIDER = overrides.provider;
    if (overrides.model === undefined) delete process.env.TAKT_MODEL;
    else process.env.TAKT_MODEL = overrides.model;
    invalidateGlobalConfigCache();
    const cwd = conversationDirectory(assignment, configDirectory);
    const { provider, model } = resolveAssistantProviderModel(cwd, overrides.agent);
    return provider === undefined ? null : { provider, model: model ?? null };
  } catch {
    // Invalid configuration must leave the conversation and its recovery controls accessible.
    return null;
  }
}

if (parentPort === null) throw new Error('Conversation model reader requires a worker port');
parentPort.on('message', ({ input, port }: { input: ConversationModelInput; port: MessagePort }) => {
  port.postMessage(resolveConversationModel(input));
  port.close();
});
parentPort.postMessage('ready');
