import { buildTaskActionRequest } from './task-action-ui.js';

async function readJsonOrNull(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function responseErrorMessage(response, body) {
  return typeof body?.error === 'string'
    ? body.error
    : `Request failed: ${response.status}`;
}

function responseError(response, body) {
  const error = new Error(responseErrorMessage(response, body));
  error.status = response.status;
  if (typeof body?.detail?.key === 'string' || body?.detail?.reason === 'protectedSettingsDraft'
    || body?.detail?.reprotectHistory === true) error.detail = body.detail;
  if (typeof body?.code === 'string') error.code = body.code;
  return error;
}

async function requestJson(path, options) {
  const response = await fetch(path, options);
  return readJsonResponse(response);
}

async function readJsonResponse(response) {
  const body = await readJsonOrNull(response);
  if (!response.ok) {
    throw responseError(response, body);
  }
  if (body === null) throw new Error(`Invalid response: ${response.status}`);
  return body;
}

let sessionToken;

function requireSessionToken() {
  if (sessionToken === undefined) throw new Error('Web session is not initialized');
  return sessionToken;
}

async function refreshSession(signal) {
  const session = await requestJson('/api/session', signal === undefined ? undefined : { signal });
  if (typeof session?.token !== 'string' || session.token === '') {
    throw new Error('Web session token is missing');
  }
  sessionToken = session.token;
  return session;
}

async function fetchMutation(path, body, signal, options = {}) {
  const requestOptions = () => ({ ...mutationOptions(requireSessionToken(), body), ...options, signal });
  const response = await fetch(path, requestOptions());
  if (response.status !== 403) return response;

  const errorBody = await readJsonOrNull(response);
  if (errorBody?.error !== 'Session token is invalid') {
    throw responseError(response, errorBody);
  }

  await refreshSession(signal);
  return fetch(path, requestOptions());
}

async function requestMutation(path, body, signal, options) {
  return readJsonResponse(await fetchMutation(path, body, signal, options));
}

async function sessionQuery(path, signal) {
  const options = () => ({ signal, headers: { 'X-TAKT-Web-Token': requireSessionToken() } });
  try {
    return await requestJson(path, options());
  } catch (error) {
    if (error.status !== 403 || error.message !== 'Session token is invalid') throw error;
    await refreshSession(signal);
    return requestJson(path, options());
  }
}

function workflowEditorPath(scope, file, draft, route = '/api/workflow-editor') {
  const params = new URLSearchParams(scope);
  if (file !== undefined) params.set('file', file);
  if (draft) params.set('draft', '1');
  return `${route}?${params}`;
}

export function listEditableWorkflows(scope, signal) {
  return sessionQuery(workflowEditorPath(scope), signal);
}

export function openEditableWorkflow(scope, file, draft, signal) {
  return sessionQuery(workflowEditorPath(scope, file, draft), signal);
}

export function saveEditableWorkflow(scope, file, edit) {
  return requestMutation(workflowEditorPath(scope, file), edit);
}

export function getWorkflowDraftSteps(scope, file, content, signal) {
  return requestMutation(workflowEditorPath(scope, file, false, '/api/workflow-editor/steps'), { content }, signal);
}

export function getWorkflowCallPreview(scope, file, request, signal) {
  return requestMutation(workflowEditorPath(scope, file, false, '/api/workflow-editor/call'), request, signal);
}

export function requestWorkflowEdit(scope, file, request, signal) {
  const path = workflowEditorPath(scope, file, false, '/api/workflow-editor/chat');
  return requestMutation(path, request, signal);
}

export function getDashboardSettingsProjects(signal) {
  return sessionQuery('/api/settings/projects', signal);
}

export function getDashboardConcurrency(project, signal) {
  return sessionQuery(`/api/settings/concurrency?${new URLSearchParams({ project })}`, signal);
}

function settingsFileUrl(resource, file, project) {
  const params = new URLSearchParams({ file, scope: project === null ? 'global' : 'project' });
  if (project !== null) params.set('project', project);
  return `/api/settings/${resource}?${params}`;
}

export function getDashboardSettingsYaml(file, project, signal) {
  return sessionQuery(settingsFileUrl('yaml', file, project), signal);
}

export function getDashboardSettingsFields(file, project, signal) {
  return sessionQuery(settingsFileUrl('fields', file, project), signal);
}

export function saveDashboardSettingsYaml(file, project, edit) {
  return requestMutation(settingsFileUrl('yaml', file, project), edit);
}

export function requestSettingsChat(file, project, request, signal) {
  return requestMutation(settingsFileUrl('chat', file, project), request, signal);
}

export function startSettingsChat(file, project) {
  return requestMutation(settingsFileUrl('chat/consultations', file, project), {});
}

export function releaseSettingsChat(conversationId) {
  return requestMutation('/api/settings/chat/consultations', { conversationId }, undefined, { method: 'DELETE', keepalive: true });
}

export function restartDashboardDaemon() {
  return requestMutation('/api/settings/daemon/restart', {});
}

export function getDirectorState(target, before, signal, board = false, goals = false) {
  const params = new URLSearchParams();
  if (board) params.set('board', '1');
  if (goals) params.set('goals', '1');
  if (target !== null) params.set('target', target);
  if (before !== null) {
    params.set('beforeSequence', String(before.sequence));
    params.set('beforeRole', before.reply ? 'assistant' : 'user');
  }
  return sessionQuery(`/api/director/state?${params}`, signal);
}

export function getDirectorSavedGoalDetails(goal, signal, acceptanceCriteriaVersion) {
  const query = new URLSearchParams({ goal });
  if (acceptanceCriteriaVersion !== undefined) query.set('acceptanceCriteriaVersion', String(acceptanceCriteriaVersion));
  return sessionQuery(`/api/director/goal-specifications?${query}`, signal);
}

export function getGoalSummary(goal, acceptanceCriteriaVersion, signal) {
  const query = new URLSearchParams({ goal });
  if (acceptanceCriteriaVersion !== undefined) query.set('acceptanceCriteriaVersion', String(acceptanceCriteriaVersion));
  return sessionQuery(`/api/director/goal-summary?${query}`, signal);
}

export function getSummaryPages(project, signal, after) {
  const query = new URLSearchParams({ project });
  if (after != null) query.set('after', after);
  return sessionQuery(`/api/summaries?${query}`, signal);
}

export function getSummaryPage(project, key, signal) {
  return sessionQuery(`/api/summaries?${new URLSearchParams({ project, key })}`, signal);
}

export function getDirectorWorkers(signal) {
  return sessionQuery('/api/director/workers', signal);
}

export function getDirectorLog(subject, signal) {
  return sessionQuery(`/api/director/log?${new URLSearchParams(subject)}`, signal);
}

export function getDirectorWorkerWorkflow(task, signal) {
  return sessionQuery(`/api/director/worker-workflow?${new URLSearchParams({ task })}`, signal);
}

export function getDirectorOperation({ operationId, eventId, target }, signal) {
  return sessionQuery(`/api/director/operation?${new URLSearchParams({ id: operationId, eventId, target })}`, signal);
}

export function getDirectorAcceptance({ id, target }, signal) {
  const params = new URLSearchParams({ id });
  if (target !== undefined) params.set('target', target);
  return sessionQuery(`/api/director/acceptance?${params}`, signal);
}

export async function sendDirectorCommand(command, images) {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), 60_000);
  try {
    return await (images === undefined
      ? requestMutation('/api/director/commands', command, deadline.signal)
      : requestMutation('/api/director/image-message', { command, images }, deadline.signal));
  } catch (error) {
    deadline.signal.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export function getSession(signal) {
  return refreshSession(signal);
}

export function getTasks() {
  return requestJson('/api/tasks');
}

export function getProjects() {
  return requestJson('/api/projects');
}

export function getWorkflows(projectId) {
  return requestJson(`/api/workflows?project=${encodeURIComponent(projectId)}`);
}

export function getRun(projectId, slug) {
  return requestJson(
    `/api/runs/${encodeURIComponent(slug)}?project=${encodeURIComponent(projectId)}`,
  );
}

export function getRunOccurrenceArtifacts(projectId, slug, occurrenceId, signal) {
  return requestJson(
    `/api/runs/${encodeURIComponent(slug)}/occurrence-artifacts?project=${encodeURIComponent(projectId)}&occurrence=${encodeURIComponent(occurrenceId)}`,
    signal === undefined ? undefined : { signal },
  );
}

export function browseDirectories(path) {
  return requestMutation('/api/directories/browse', path === null ? {} : { path });
}

export function pickNativeDirectory() {
  return requestMutation('/api/directories/native-picker', {});
}

export function registerProject(projectDirectory) {
  return requestMutation('/api/projects', { projectDirectory });
}

export function startTask(request) {
  return requestMutation('/api/tasks', request);
}

export function requeueTask(projectId, taskId) {
  return requestMutation(`/api/tasks/${encodeURIComponent(taskId)}/requeue`, { projectId });
}

export function runTaskAction(projectId, taskId, action, input, conversationId, taskActionOptionId) {
  const request = buildTaskActionRequest(
    projectId,
    taskId,
    action,
    input,
    conversationId,
    taskActionOptionId,
  );
  return requestMutation(
    request.path,
    request.body,
  );
}

function mutationOptions(token, body) {
  return {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-TAKT-Web-Token': token,
    },
    body: JSON.stringify(body),
  };
}

export function createChatSession(request) {
  return requestMutation('/api/chat/sessions', request);
}

export function reconfigureChatSession(sessionId, request) {
  return requestMutation(
    `/api/chat/sessions/${encodeURIComponent(sessionId)}/settings`,
    request,
  );
}

export function restartChatSession(sessionId) {
  return requestMutation(`/api/chat/sessions/${encodeURIComponent(sessionId)}/restart`, {});
}

export function continueTaskAction(sessionId) {
  return requestMutation(`/api/chat/sessions/${encodeURIComponent(sessionId)}/continue`, {});
}

export function cancelTaskAction(sessionId) {
  return requestMutation(`/api/chat/sessions/${encodeURIComponent(sessionId)}/cancel`, {});
}

function parseChatStreamRecord(line) {
  let record;
  try {
    record = JSON.parse(line);
  } catch {
    throw new Error('Invalid chat stream response');
  }
  if (record === null || typeof record !== 'object' || typeof record.type !== 'string') {
    throw new Error('Invalid chat stream response');
  }
  return record;
}

async function readChatStream(response, onThinking) {
  if (response.body === null) throw new Error(`Invalid response: ${response.status}`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  let reply;

  function consumeLine(line) {
    if (line.trim() === '') return;
    const record = parseChatStreamRecord(line);
    if (record.type === 'thinking' && typeof record.content === 'string') {
      onThinking(record.content);
      return;
    }
    if (record.type === 'reply' && record.reply !== undefined) {
      reply = record.reply;
      return;
    }
    if (record.type === 'error' && typeof record.message === 'string') {
      throw new Error(record.message);
    }
    throw new Error('Invalid chat stream response');
  }

  while (true) {
    const { done, value } = await reader.read();
    pending += decoder.decode(value, { stream: !done });
    const lines = pending.split('\n');
    pending = lines.pop() ?? '';
    for (const line of lines) consumeLine(line);
    if (done) break;
  }
  consumeLine(pending);
  if (reply === undefined) throw new Error('Chat stream ended without a reply');
  return reply;
}

export async function sendChatMessage(sessionId, text, onThinking, taskActionOptionId) {
  const response = await fetchMutation(
    `/api/chat/sessions/${encodeURIComponent(sessionId)}/messages`,
    {
      text,
      ...(taskActionOptionId === undefined ? {} : { taskActionOptionId }),
    },
  );
  if (!response.ok) {
    throw responseError(response, await readJsonOrNull(response));
  }
  return readChatStream(response, onThinking);
}
