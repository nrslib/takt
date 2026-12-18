import { SocketModeClient, LogLevel, type Logger } from '@slack/socket-mode';
import { WebClient, WebAPIPlatformError, WebAPIRateLimitedError } from '@slack/web-api';
import type { KnownBlock } from '@slack/types';
import { reportDaemonError } from '../daemon/diagnostics.js';

export interface SlackEvent { type: string; body: unknown }
export interface SlackThread { channelId: string; parentTs: string }
export type SlackDeliveryResult = { kind: 'delivered' } | { kind: 'unavailable'; reason: string };
export type SlackPostResult = { kind: 'delivered'; parentTs: string }
  | { kind: 'unavailable'; reason: string; rejection?: { retryAt?: number } };
export interface SlackClient {
  start(receive: (event: SlackEvent) => Promise<void>): Promise<void>;
  postThreadMessage(thread: SlackThread, text: string, blocks?: KnownBlock[]): Promise<SlackDeliveryResult>;
  postMessage(channelId: string, text: string, blocks: KnownBlock[]): Promise<SlackPostResult>;
  updateMessage(thread: SlackThread, text: string, blocks: KnownBlock[]): Promise<SlackDeliveryResult>;
  stopAccepting(): void;
  close(): Promise<void>;
}


// SDK diagnostics may contain credentials, payloads or connection URLs.
const sdkLogger: Logger = {
  debug() {}, info() {}, warn() {}, error() {}, setLevel() {}, setName() {},
  getLevel: () => LogLevel.ERROR,
};
const REQUEST_TIMEOUT_MS = 10_000;
const RECONNECT_DELAY_MS = 5_000;
const MAX_RECONNECT_DELAY_MS = 60_000;
const REJECTED_POST_ERRORS = new Set([
  'access_denied',
  'accesslimited',
  'account_inactive',
  'agent_prompt_display_not_allowed',
  'app_access_restricted',
  'as_user_not_supported',
  'attachment_payload_limit_exceeded',
  'cannot_reply_to_message',
  'channel_not_found',
  'deprecated_endpoint',
  'draft_already_deleted',
  'draft_has_conflict',
  'draft_not_found',
  'duplicate_channel_not_found',
  'duplicate_message_not_found',
  'ekm_access_denied',
  'enterprise_is_restricted',
  'invalid_arg_name',
  'invalid_arguments',
  'invalid_array_arg',
  'invalid_auth',
  'invalid_blocks',
  'invalid_blocks_format',
  'invalid_charset',
  'invalid_form_data',
  'invalid_metadata_format',
  'invalid_metadata_schema',
  'invalid_post_type',
  'is_archived',
  'markdown_text_conflict',
  'message_limit_exceeded',
  'messages_tab_disabled',
  'metadata_must_be_sent_from_app',
  'metadata_too_large',
  'method_deprecated',
  'missing_argument',
  'missing_file_data',
  'missing_post_type',
  'missing_scope',
  'msg_blocks_too_long',
  'no_permission',
  'no_text',
  'not_allowed_token_type',
  'not_authed',
  'not_in_channel',
  'org_login_required',
  'posting_to_channel_denied',
  'rate_limited',
  'ratelimited',
  'request_timeout',
  'restricted_action',
  'restricted_action_non_threadable_channel',
  'restricted_action_read_only_channel',
  'restricted_action_thread_locked',
  'restricted_action_thread_only_channel',
  'send_on_behalf_not_allowed',
  'slack_connect_canvas_sharing_blocked',
  'slack_connect_file_link_sharing_blocked',
  'slack_connect_lists_sharing_blocked',
  'team_access_not_granted',
  'team_not_found',
  'token_expired',
  'token_revoked',
  'too_many_attachments',
  'too_many_contact_cards',
  'two_factor_setup_required',
]);
const RATE_LIMIT_POST_ERRORS = new Set(['rate_limited', 'ratelimited']);
function postFailure(error: unknown): SlackPostResult {
  const failure = { kind: 'unavailable' as const, reason: 'Slack inquiry unavailable' };
  let retryAfter: number | undefined;
  if (error instanceof WebAPIPlatformError && error.data.ok === false && REJECTED_POST_ERRORS.has(error.data.error)) {
    if (RATE_LIMIT_POST_ERRORS.has(error.data.error)) retryAfter = error.data.response_metadata?.retryAfter;
  } else if (error instanceof WebAPIRateLimitedError) retryAfter = error.retryAfter;
  else return failure;
  if (retryAfter !== undefined && (!Number.isFinite(retryAfter) || retryAfter < 0)) return failure;
  return { ...failure, rejection: retryAfter === undefined ? {} : { retryAt: Date.now() + retryAfter * 1000 } };
}
async function bounded<T>(pending: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Slack operation timed out')), REQUEST_TIMEOUT_MS);
    })]);
  } finally { clearTimeout(timer); }
}

export function createSlackClient(tokens: { appToken: string; botToken: string }): SlackClient {
  const options = { logger: sdkLogger, timeout: REQUEST_TIMEOUT_MS, retryConfig: { retries: 0 }, rejectRateLimitedCalls: true };
  const web = new WebClient(tokens.botToken, options);
  let active: SocketModeClient | undefined;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let accepting = true;

  async function disconnect(socket: SocketModeClient): Promise<void> {
    try { await bounded(socket.disconnect()); }
    catch { reportDaemonError('Cannot close Slack connection'); }
  }

  function stopAccepting(): void {
    accepting = false;
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
  }

  function scheduleReconnect(receive: (event: SlackEvent) => Promise<void>, delayMs: number, retryAfterMs = 0): void {
    if (!accepting || reconnectTimer !== undefined) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      void reconnect(receive, delayMs);
    }, Math.max(delayMs, retryAfterMs)).unref();
  }

  async function reconnect(receive: (event: SlackEvent) => Promise<void>, delayMs: number): Promise<void> {
    try { await connect(receive); }
    catch (error) {
      if (!accepting) return;
      reportDaemonError('Cannot reconnect to Slack');
      const failed = active;
      active = undefined;
      if (failed !== undefined) await disconnect(failed);
      const retryAfterMs = error instanceof WebAPIRateLimitedError && Number.isFinite(error.retryAfter)
        ? Math.min(error.retryAfter * 1000, 2_147_483_647) : 0;
      scheduleReconnect(receive, Math.min(delayMs * 2, MAX_RECONNECT_DELAY_MS), retryAfterMs);
    }
  }

  async function connect(receive: (event: SlackEvent) => Promise<void>): Promise<void> {
    // The SDK's reconnect timer does not handle a rejected reconnect promise.
    const socket = new SocketModeClient({ appToken: tokens.appToken, logger: sdkLogger, autoReconnectEnabled: false,
      clientOptions: { ...options } });
    active = socket;
    let ready = false;
    socket.on('error', () => reportDaemonError('Slack connection error'));
    socket.on('connecting', () => {
      // The SDK opens its WebSocket after emitting this event, even if the URL arrived after shutdown.
      if (active !== socket) queueMicrotask(() => { void disconnect(socket); });
    });
    socket.on('disconnected', () => {
      if (!ready || active !== socket) return;
      active = undefined;
      scheduleReconnect(receive, RECONNECT_DELAY_MS);
    });
    socket.on('slack_event', async (event: SlackEvent & { ack(): Promise<void> }) => {
      try {
        await event.ack();
        if (accepting && active === socket) await receive({ type: event.type, body: event.body });
      } catch { reportDaemonError('Cannot handle Slack event'); }
    });
    await bounded(socket.start());
    ready = true;
  }

  return {
    async start(receive) {
      try { await connect(receive); }
      catch { throw new Error('Cannot connect to Slack'); }
    },
    async postThreadMessage(thread, text, blocks) {
      try {
        await bounded(web.chat.postMessage({ channel: thread.channelId, thread_ts: thread.parentTs,
          text, ...(blocks === undefined ? {} : { blocks }), unfurl_links: false, unfurl_media: false }));
        return { kind: 'delivered' };
      } catch {
        reportDaemonError('Cannot post Slack reply');
        return { kind: 'unavailable', reason: 'Slack reply unavailable' };
      }
    },
    async postMessage(channelId, text, blocks) {
      try {
        const response = await bounded(web.chat.postMessage({ channel: channelId, text, blocks,
          unfurl_links: false, unfurl_media: false }));
        if (!response.ok || typeof response.ts !== 'string' || response.ts.length === 0) throw new Error('Missing Slack timestamp');
        return { kind: 'delivered', parentTs: response.ts };
      } catch (error) {
        reportDaemonError('Cannot post Slack inquiry');
        return postFailure(error);
      }
    },
    async updateMessage(thread, text, blocks) {
      try {
        const response = await bounded(web.chat.update({ channel: thread.channelId, ts: thread.parentTs, text, blocks }));
        if (!response.ok) throw new Error('Slack update failed');
        return { kind: 'delivered' };
      } catch {
        reportDaemonError('Cannot update Slack inquiry');
        return { kind: 'unavailable', reason: 'Slack inquiry update unavailable' };
      }
    },
    stopAccepting,
    async close() {
      stopAccepting();
      const socket = active;
      active = undefined;
      if (socket !== undefined) await disconnect(socket);
    },
  };
}
