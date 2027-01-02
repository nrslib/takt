import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cancelTaskAction,
  continueTaskAction,
  getDirectorOperation,
  getSession,
  requestSettingsChat,
  runTaskAction,
  saveDashboardSettingsYaml,
  sendChatMessage,
  sendDirectorCommand,
  startTask,
} from '../../web-ui/public/api.js';

describe('Web UI public API response handling', () => {
  const fetchMock = vi.fn();

  async function initializeSession(token = 'web-token'): Promise<void> {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ token, capabilities: { nativeDirectoryPicker: false } }),
    });
    await getSession();
  }

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    fetchMock.mockReset();
  });

  it('preserves a server-provided JSON error', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 409,
      json: async () => ({ error: 'run already exists' }),
    });

    const error = await getSession().then(() => null, (caught: unknown) => caught);
    expect(error).toMatchObject({
      message: 'run already exists',
      status: 409,
    });
  });

  it('preserves the settings draft rejection reason and the server reload guidance', async () => {
    await initializeSession();
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      error: 'Reload the settings.',
      detail: { reason: 'protectedSettingsDraft' },
    }), { status: 409 }));

    await expect(saveDashboardSettingsYaml('config.yaml', null, { content: '', revision: 'revision' })).rejects.toMatchObject({
      message: 'Reload the settings.',
      status: 409,
      detail: { reason: 'protectedSettingsDraft' },
    });
  });

  it('preserves a history protection signal without a localization key', async () => {
    await initializeSession();
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      error: 'Proposal rejected.', detail: { reprotectHistory: true },
    }), { status: 422 }));

    await expect(requestSettingsChat('config.yaml', null, {
      content: '', revision: 'revision', message: 'Review settings.', history: [],
    }, new AbortController().signal)).rejects.toMatchObject({
      message: 'Proposal rejected.', status: 422, detail: { reprotectHistory: true },
    });
  });

  it('uses HTTP status when an error response is not JSON', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 502,
      json: async () => { throw new SyntaxError('not JSON'); },
    });

    await expect(getSession()).rejects.toThrow('Request failed: 502');
  });

  it('retains the Director error code separately from the response message', async () => {
    await initializeSession();
    const code = 'unsupported_goal_proposal_request';
    fetchMock.mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({ error: 'Update the daemon', code }) })
      .mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({ error: code }) });
    const command = { kind: 'create-proposal', mode: 'single' } as const;
    await expect(sendDirectorCommand(command)).rejects.toMatchObject({ status: 409, message: 'Update the daemon', code });
    const textOnly = await sendDirectorCommand(command).catch((error: unknown) => error);
    expect(textOnly).toMatchObject({ status: 409, message: code });
    expect(textOnly).not.toHaveProperty('code');
  });

  it('rejects a successful response without a JSON body', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 204,
      json: async () => null,
    });

    await expect(getSession()).rejects.toThrow('Invalid response: 204');
  });

  it('uses the shared mutation options for starting a task', async () => {
    await initializeSession();
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ started: true }),
    });

    await expect(startTask({ projectId: 'project', workflow: 'default' }))
      .resolves.toEqual({ started: true });
    expect(fetchMock).toHaveBeenLastCalledWith('/api/tasks', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-TAKT-Web-Token': 'web-token',
      },
      body: JSON.stringify({ projectId: 'project', workflow: 'default' }),
    });
  });

  it('refreshes an invalid session token and retries a mutation once', async () => {
    await initializeSession('expired-token');
    fetchMock
      .mockResolvedValueOnce({
        ok: false,
        status: 403,
        json: async () => ({ error: 'Session token is invalid' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ token: 'fresh-token', capabilities: { nativeDirectoryPicker: false } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ started: true }),
      });

    await expect(startTask({ projectId: 'project', workflow: 'default' }))
      .resolves.toEqual({ started: true });
    expect(fetchMock).toHaveBeenNthCalledWith(2, '/api/tasks', expect.objectContaining({
      headers: expect.objectContaining({ 'X-TAKT-Web-Token': 'expired-token' }),
    }));
    expect(fetchMock).toHaveBeenNthCalledWith(3, '/api/session', undefined);
    expect(fetchMock).toHaveBeenNthCalledWith(4, '/api/tasks', expect.objectContaining({
      headers: expect.objectContaining({ 'X-TAKT-Web-Token': 'fresh-token' }),
    }));
  });

  it('keeps the operation confirmation signal on session refresh and the retried lookup', async () => {
    await initializeSession('expired-token');
    const { signal } = new AbortController();
    const operation = { operationId: 'operation', eventId: 'event', target: 'director' };
    const path = '/api/director/operation?id=operation&eventId=event&target=director';
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'Session token is invalid' }), { status: 403 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ token: 'fresh-token' })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ status: 'pending' })));

    await expect(getDirectorOperation(operation, signal)).resolves.toEqual({ status: 'pending' });
    expect(fetchMock).toHaveBeenNthCalledWith(2, path, { signal, headers: { 'X-TAKT-Web-Token': 'expired-token' } });
    expect(fetchMock).toHaveBeenNthCalledWith(3, '/api/session', { signal });
    expect(fetchMock).toHaveBeenNthCalledWith(4, path, { signal, headers: { 'X-TAKT-Web-Token': 'fresh-token' } });
  });

  it('streams thinking chunks before returning the final chat reply', async () => {
    await initializeSession();
    const payload = [
      JSON.stringify({ type: 'thinking', content: '調査中' }),
      JSON.stringify({ type: 'thinking', content: 'です。' }),
      JSON.stringify({
        type: 'reply',
        reply: { kind: 'assistant_response', content: '回答です。' },
      }),
      '',
    ].join('\n');
    const encoded = new TextEncoder().encode(payload);
    fetchMock.mockResolvedValue(new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(encoded.subarray(0, 31));
        controller.enqueue(encoded.subarray(31));
        controller.close();
      },
    }), { status: 200 }));
    const thinking: string[] = [];

    await expect(sendChatMessage('session-1', '相談', (content) => {
      thinking.push(content);
    })).resolves.toEqual({ kind: 'assistant_response', content: '回答です。' });
    expect(thinking).toEqual(['調査中', 'です。']);
  });

  it('sends only the selected task-action option id with a chat message', async () => {
    await initializeSession();
    const payload = [
      JSON.stringify({
        type: 'reply',
        reply: {
          kind: 'task_instruction',
          task: 'revised task',
          taskActionOptionId: 'resume:plan',
        },
      }),
      '',
    ].join('\n');
    fetchMock.mockResolvedValue(new Response(payload, { status: 200 }));

    await sendChatMessage('session/1', '/go', () => {}, 'resume:plan');

    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/chat/sessions/session%2F1/messages',
      expect.objectContaining({
        body: JSON.stringify({ text: '/go', taskActionOptionId: 'resume:plan' }),
      }),
    );
  });

  it('sends the task-action finalize payload without raw checkpoints', async () => {
    await initializeSession();
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 202,
      json: async () => ({ action: 'retry', status: 'accepted' }),
    });

    await runTaskAction(
      'project-1',
      'task/1',
      'retry',
      'revised task',
      'conversation-1',
      'resume:plan',
    );

    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/tasks/task%2F1/actions/retry',
      expect.objectContaining({
        body: JSON.stringify({
          projectId: 'project-1',
          input: 'revised task',
          conversationId: 'conversation-1',
          taskActionOptionId: 'resume:plan',
        }),
      }),
    );
    const body = JSON.parse(fetchMock.mock.calls.at(-1)?.[1]?.body as string) as Record<string, unknown>;
    expect(body).not.toHaveProperty('startStep');
    expect(body).not.toHaveProperty('resumePoint');
    expect(body).not.toHaveProperty('restartPoint');
  });

  it('routes Retry review choices to their session endpoints', async () => {
    await initializeSession();
    fetchMock
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ status: 'continued' }) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ status: 'cancelled' }) });

    await expect(continueTaskAction('session/1')).resolves.toEqual({ status: 'continued' });
    await expect(cancelTaskAction('session/1')).resolves.toEqual({ status: 'cancelled' });

    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      '/api/chat/sessions/session%2F1/continue',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      '/api/chat/sessions/session%2F1/cancel',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('preserves HTTP status for a chat request rejected before streaming', async () => {
    await initializeSession();
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 409,
      json: async () => ({ error: 'Task action was already accepted' }),
    });

    const error = await sendChatMessage('session-1', '/go', () => {})
      .then(() => null, (caught: unknown) => caught);
    expect(error).toMatchObject({
      message: 'Task action was already accepted',
      status: 409,
    });
  });

  it('surfaces an error emitted after chat streaming starts', async () => {
    await initializeSession();
    const payload = [
      JSON.stringify({ type: 'thinking', content: '確認中' }),
      JSON.stringify({ type: 'error', message: 'provider failed' }),
      '',
    ].join('\n');
    fetchMock.mockResolvedValue(new Response(payload, { status: 200 }));

    await expect(sendChatMessage('session-1', '相談', () => {}))
      .rejects.toThrow('provider failed');
  });
});
