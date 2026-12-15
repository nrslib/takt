import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createSlackClient, type SlackEvent } from '../infra/slack/client.js';
import type { MarkdownBlock } from '@slack/types';
import { WebAPIPlatformError, WebAPIRateLimitedError, WebAPIRequestError } from '@slack/web-api';

const sdk = vi.hoisted(() => ({ start: vi.fn(), disconnect: vi.fn(), post: vi.fn(), update: vi.fn(), on: vi.fn(), socket: vi.fn(), web: vi.fn(), error: vi.fn() }));
vi.mock('@slack/socket-mode', () => ({ LogLevel: { ERROR: 'error' }, SocketModeClient: class {
  constructor(options: unknown) { sdk.socket(options); }
  on = sdk.on;
  start = sdk.start;
  disconnect = sdk.disconnect;
} }));
vi.mock('@slack/web-api', async (importOriginal) => ({ ...await importOriginal<typeof import('@slack/web-api')>(), WebClient: class {
  constructor(token: string, options: unknown) { sdk.web(token, options); }
  chat = { postMessage: sdk.post, update: sdk.update };
} }));
vi.mock('../shared/utils/debug.js', () => ({ createLogger: () => ({ error: sdk.error }) }));
beforeEach(() => { vi.resetAllMocks(); sdk.start.mockResolvedValue({ ok: true }); sdk.disconnect.mockResolvedValue(undefined); sdk.post.mockResolvedValue({ ok: true }); });
afterEach(() => vi.useRealTimers());

it('updates an existing inquiry and removes its old buttons through chat.update', async () => {
  const client = createSlackClient({ appToken: 'app', botToken: 'bot' });
  sdk.update.mockResolvedValue({ ok: true });
  expect(await client.updateMessage({ channelId: 'C0123', parentTs: '1.000001' }, 'Current recipient: director', []))
    .toEqual({ kind: 'delivered' });
  expect(sdk.update).toHaveBeenCalledExactlyOnceWith({ channel: 'C0123', ts: '1.000001', text: 'Current recipient: director', blocks: [] });
  expect(sdk.post).not.toHaveBeenCalled();
  await client.close();
});

it.each(['rejected', 'failed'] as const)('contains update diagnostics when an existing message update is %s', async (failure) => {
  const client = createSlackClient({ appToken: 'xapp-private', botToken: 'xoxb-private' });
  if (failure === 'rejected') sdk.update.mockRejectedValue(new Error('xapp-private xoxb-private'));
  else sdk.update.mockResolvedValue({ ok: false });
  const result = await client.updateMessage({ channelId: 'C0123', parentTs: '1.000001' }, 'Question', []);
  expect(result.kind).toBe('unavailable');
  expect(sdk.update).toHaveBeenCalledOnce();
  expect(JSON.stringify([result, sdk.error.mock.calls])).not.toMatch(/xapp-private|xoxb-private/);
  await client.close();
});

it('posts a channel parent with blocks and preserves the returned timestamp as a string', async () => {
  const client = createSlackClient({ appToken: 'app', botToken: 'bot' });
  sdk.post.mockResolvedValueOnce({ ok: true, ts: '1700000000.000001', response_metadata: { warnings: ['message_truncated'] } });
  const blocks = [{ type: 'section' as const, text: { type: 'plain_text' as const, text: 'Question' } }];
  expect(await client.postMessage('C0123', 'Question', blocks)).toEqual({ kind: 'delivered', parentTs: '1700000000.000001' });
  expect(sdk.post).toHaveBeenCalledExactlyOnceWith({ channel: 'C0123', text: 'Question', blocks, unfurl_links: false, unfurl_media: false });
  await client.close();
});

it('passes the original Markdown block and fallback text to chat.postMessage in the reply thread', async () => {
  const client = createSlackClient({ appToken: 'app', botToken: 'bot' });
  const thread = { channelId: 'C0123', parentTs: '1700000000.000001' };
  const text = '## 結果\n**説明** [手順 > 詳細](https://example.test)\n`**/*.ts`';
  const block: MarkdownBlock = { type: 'markdown', text };
  try {
    expect(await client.postThreadMessage(thread, text, [block])).toEqual({ kind: 'delivered' });
    expect(sdk.post).toHaveBeenCalledExactlyOnceWith({ channel: thread.channelId, thread_ts: thread.parentTs,
      text, blocks: [block], unfurl_links: false, unfurl_media: false });
  } finally { await client.close(); }
});

it.each([{ ok: true }, { ok: false }, { ok: true, ts: 123 }])('does not claim a parent binding for an invalid post response %j', async (response) => {
  const client = createSlackClient({ appToken: 'app', botToken: 'bot' });
  sdk.post.mockResolvedValueOnce(response);
  expect(await client.postMessage('C0123', 'Question', [])).toEqual({ kind: 'unavailable', reason: 'Slack inquiry unavailable' });
  expect(sdk.post).toHaveBeenCalledOnce();
  await client.close();
});

it('contains credentials in a failed post without retrying', async () => {
  const client = createSlackClient({ appToken: 'xapp-test-1', botToken: 'xoxb-test-2' });
  sdk.post.mockRejectedValueOnce(new Error('xapp-test-1 xoxb-test-2'));
  const result = await client.postMessage('C0123', 'Question', []);
  expect(result.kind).toBe('unavailable');
  expect(sdk.post).toHaveBeenCalledOnce();
  for (const value of [result, ...sdk.error.mock.calls]) {
    expect(JSON.stringify(value)).not.toContain('xapp-test-1');
    expect(JSON.stringify(value)).not.toContain('xoxb-test-2');
  }
  await client.close();
});

it.each([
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
])('classifies the structured %s rejection without exposing SDK data', async (error) => {
  const client = createSlackClient({ appToken: 'xapp-private', botToken: 'xoxb-private' });
  sdk.post.mockRejectedValueOnce(new WebAPIPlatformError({ ok: false, error, response_metadata: { warnings: ['xoxb-private'] } }));
  expect(await client.postMessage('C0123', 'Question', [])).toEqual({
    kind: 'unavailable', reason: 'Slack inquiry unavailable', rejection: {},
  });
  expect(sdk.post).toHaveBeenCalledOnce();
  await client.close();
});

it.each([new WebAPIPlatformError({ ok: false, error: 'internal_error' }),
  new WebAPIPlatformError({ ok: false, error: 'fatal_error' }),
  new WebAPIPlatformError({ ok: false, error: 'draft_already_sent' }),
  new WebAPIPlatformError({ ok: false, error: 'service_unavailable' }),
  new WebAPIPlatformError({ ok: false, error: 'team_added_to_org' }),
  new WebAPIPlatformError({ ok: false, error: 'unknown_error' }),
  new Error('not_in_channel xoxb-private'), new Error('ekm_access_denied')])('keeps an uncertain post failure uncertain: %j', async (error) => {
  const client = createSlackClient({ appToken: 'app', botToken: 'bot' });
  sdk.post.mockRejectedValueOnce(error);
  expect(await client.postMessage('C0123', 'Question', [])).toEqual({ kind: 'unavailable', reason: 'Slack inquiry unavailable' });
  expect(sdk.post).toHaveBeenCalledOnce();
  await client.close();
});

it('preserves the SDK rate limit deadline without automatically retrying', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_700_000_000_000);
  const client = createSlackClient({ appToken: 'app', botToken: 'bot' });
  sdk.post.mockRejectedValueOnce(new WebAPIRateLimitedError(30));
  expect(await client.postMessage('C0123', 'Question', [])).toEqual({
    kind: 'unavailable', reason: 'Slack inquiry unavailable', rejection: { retryAt: 1_700_000_030_000 },
  });
  expect(sdk.post).toHaveBeenCalledOnce();
  await client.close();
});

it.each(['rate_limited', 'ratelimited'])('preserves Retry-After metadata on a structured %s response', async (error) => {
  vi.useFakeTimers();
  vi.setSystemTime(1_700_000_000_000);
  const client = createSlackClient({ appToken: 'app', botToken: 'bot' });
  sdk.post.mockRejectedValueOnce(new WebAPIPlatformError({ ok: false, error, response_metadata: { retryAfter: 30 } }));
  expect(await client.postMessage('C0123', 'Question', [])).toEqual({ kind: 'unavailable', reason: 'Slack inquiry unavailable',
    rejection: { retryAt: 1_700_000_030_000 } });
  expect(sdk.post).toHaveBeenCalledOnce();
  await client.close();
});

it('does not classify a timed-out parent post as a definite rejection', async () => {
  vi.useFakeTimers();
  const client = createSlackClient({ appToken: 'app', botToken: 'bot' });
  sdk.post.mockImplementationOnce(() => new Promise(() => {}));
  const posting = client.postMessage('C0123', 'Question', []);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(await posting).toEqual({ kind: 'unavailable', reason: 'Slack inquiry unavailable' });
  expect(sdk.post).toHaveBeenCalledOnce();
  await client.close();
});

it.each(['events_api', 'interactive'])('acknowledges %s before dispatch and posts the eventual reply to its exact string timestamp', async (type) => {
  const client = createSlackClient({ appToken: 'xapp-test-1', botToken: 'xoxb-test-2' });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const thread = { channelId: 'C0123', parentTs: '1700000000.000001' };
  const receive = vi.fn(async () => { await gate; await client.postThreadMessage(thread, 'reply'); });
  await client.start(receive);
  const listener = sdk.on.mock.calls.find(([event]) => event === 'slack_event')![1] as (event: SlackEvent & { ack(): Promise<void> }) => Promise<void>;
  const ack = vi.fn(async () => {});
  const pending = listener({ type, body: {}, ack });
  try {
    await vi.waitFor(() => expect(receive).toHaveBeenCalledOnce());
    expect(ack).toHaveBeenCalledOnce();
    expect(ack.mock.invocationCallOrder[0]).toBeLessThan(receive.mock.invocationCallOrder[0]!);
    expect(sdk.post).not.toHaveBeenCalled();
  } finally { release(); await pending; await client.close(); }
  expect(sdk.post).toHaveBeenCalledExactlyOnceWith({ channel: thread.channelId, thread_ts: thread.parentTs,
    text: 'reply', unfurl_links: false, unfurl_media: false });
  expect(sdk.socket.mock.calls[0]![0]).toMatchObject({ appToken: 'xapp-test-1' });
  expect(sdk.web.mock.calls[0]![0]).toBe('xoxb-test-2');
  expect(sdk.disconnect).toHaveBeenCalledOnce();
});

it('acknowledges but stops dispatching after admission closes', async () => {
  const client = createSlackClient({ appToken: 'app', botToken: 'bot' });
  const receive = vi.fn();
  await client.start(receive);
  client.stopAccepting();
  const listener = sdk.on.mock.calls.find(([event]) => event === 'slack_event')![1] as (event: SlackEvent & { ack(): Promise<void> }) => Promise<void>;
  const ack = vi.fn(async () => {});
  await listener({ type: 'interactive', body: {}, ack });
  expect(ack).toHaveBeenCalledOnce();
  expect(receive).not.toHaveBeenCalled();
  await client.close();
});

it('contains SDK diagnostics and returns unavailable without retrying a failed post', async () => {
  const client = createSlackClient({ appToken: 'xapp-test-1', botToken: 'xoxb-test-2' });
  sdk.post.mockRejectedValue(new Error('xapp-test-1 xoxb-test-2'));
  const result = await client.postThreadMessage({ channelId: 'C0123', parentTs: '1.000001' }, 'reply');
  expect(result.kind).toBe('unavailable');
  expect(sdk.post).toHaveBeenCalledOnce();
  const logger = sdk.web.mock.calls[0]![1].logger;
  for (const level of ['debug', 'info', 'warn', 'error']) logger[level]('xapp-test-1 xoxb-test-2');
  for (const value of [result, ...sdk.error.mock.calls]) {
    expect(JSON.stringify(value)).not.toContain('xapp-test-1');
    expect(JSON.stringify(value)).not.toContain('xoxb-test-2');
  }
  await client.close();
});

it('replaces connection failures with a credential-free error', async () => {
  const client = createSlackClient({ appToken: 'xapp-test-1', botToken: 'xoxb-test-2' });
  sdk.start.mockRejectedValue(new Error('xapp-test-1 xoxb-test-2'));
  await expect(client.start(vi.fn())).rejects.toThrow('Cannot connect to Slack');
  await client.close();
});

it('bounds connection, post and shutdown waits', async () => {
  vi.useFakeTimers();
  sdk.start.mockImplementation(() => new Promise(() => {}));
  sdk.post.mockImplementation(() => new Promise(() => {}));
  sdk.disconnect.mockImplementation(() => new Promise(() => {}));
  const client = createSlackClient({ appToken: 'app', botToken: 'bot' });
  const started = expect(client.start(vi.fn())).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(10_000); await started;
  const posted = client.postThreadMessage({ channelId: 'C', parentTs: '1' }, 'text');
  await vi.advanceTimersByTimeAsync(10_000); expect((await posted).kind).toBe('unavailable');
  const closed = client.close();
  await vi.advanceTimersByTimeAsync(10_000); await closed;
});

it('disconnects a socket that opens after startup timed out and the listener closed', async () => {
  vi.useFakeTimers();
  sdk.start.mockReturnValue(new Promise(() => {}));
  const client = createSlackClient({ appToken: 'app', botToken: 'bot' });
  const starting = expect(client.start(vi.fn())).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(10_000);
  await starting;
  await client.close();
  expect(sdk.disconnect).toHaveBeenCalledOnce();
  const connecting = sdk.on.mock.calls.find(([name]) => name === 'connecting')![1] as () => void;
  connecting();
  expect(sdk.disconnect).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(0);
  expect(sdk.disconnect).toHaveBeenCalledTimes(2);
});

it('reconnects after a temporary Socket Mode failure without dispatching through the disconnected socket', async () => {
  vi.useFakeTimers();
  const client = createSlackClient({ appToken: 'app', botToken: 'bot' });
  const receive = vi.fn();
  await client.start(receive);
  expect(sdk.socket).toHaveBeenCalledWith(expect.objectContaining({ autoReconnectEnabled: false }));
  const socketEvents = sdk.on.mock.calls;
  const disconnected = socketEvents.find(([event]) => event === 'disconnected')![1] as () => void;
  const oldEvent = socketEvents.find(([event]) => event === 'slack_event')![1] as (event: SlackEvent & { ack(): Promise<void> }) => Promise<void>;
  sdk.start.mockRejectedValueOnce(new WebAPIRequestError(new DOMException('Request timed out', 'TimeoutError')));
  disconnected();
  disconnected();

  await vi.advanceTimersByTimeAsync(5_000);
  expect(sdk.start).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(sdk.start).toHaveBeenCalledTimes(3);
  const event = { type: 'events_api', body: {}, ack: vi.fn(async () => {}) };
  await oldEvent(event);
  expect(receive).not.toHaveBeenCalled();
  const nextEvent = socketEvents.filter(([name]) => name === 'slack_event').at(-1)![1] as typeof oldEvent;
  await nextEvent(event);
  expect(receive).toHaveBeenCalledExactlyOnceWith({ type: event.type, body: event.body });

  const laterDisconnect = socketEvents.filter(([name]) => name === 'disconnected').at(-1)![1] as () => void;
  laterDisconnect();
  await client.close();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(sdk.start).toHaveBeenCalledTimes(3);
});

it('honors the Slack rate limit when reconnecting Socket Mode', async () => {
  vi.useFakeTimers();
  const client = createSlackClient({ appToken: 'app', botToken: 'bot' });
  await client.start(vi.fn());
  const disconnected = sdk.on.mock.calls.find(([event]) => event === 'disconnected')![1] as () => void;
  sdk.start.mockRejectedValueOnce(new WebAPIRateLimitedError(30));
  disconnected();

  await vi.advanceTimersByTimeAsync(5_000);
  expect(sdk.start).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(29_999);
  expect(sdk.start).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(sdk.start).toHaveBeenCalledTimes(3);
  await client.close();
});
