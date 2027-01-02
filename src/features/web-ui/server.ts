import { readSummaryPresentation } from '../../infra/pr-summary/media.js';
import { listSummaryPages, MAX_SUMMARY_PAGE_SIZE, readSummaryPage } from '../../infra/pr-summary/store.js';
import { DIRECTOR_COMMAND_BYTE_LIMIT, DIRECTOR_IMAGE_REQUEST_BYTE_LIMIT } from '../../shared/types/director-command-limits.js';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, watch, type FSWatcher } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { isAbsolute, join } from 'node:path';
import type { SettingsYamlTarget } from '../../infra/config/settingsYaml.js';
import { DashboardSettingsError, SETTINGS_YAML_REQUEST_BYTE_LIMIT, readDashboardSettings, readDashboardSettingsYaml,
  restartDashboardDaemon, saveDashboardSettings, saveDashboardSettingsYaml } from './dashboard-settings.js';
import { DirectorDashboard, DirectorDashboardError } from './director-dashboard.js';
import { createSettingsChatConsultant, SettingsChatHistoryProtectionError, SETTINGS_CHAT_REQUEST_BYTES } from './settings-edit-chat.js';
import { settingsFieldCatalog } from './settings-fields.js';
import { getProjectWorkflowsDir } from '../../infra/config/paths.js';
import { proposeWorkflowEdit, WORKFLOW_CHAT_REQUEST_BYTES } from './workflow-edit-chat.js';
import { WorkflowEditorError, WORKFLOW_EDITOR_REQUEST_BYTES, listEditableWorkflows, openEditableWorkflow,
  resolveWorkflowDraftSteps, saveEditableWorkflow, workflowEditorDirectory } from './workflow-editor.js';
import { builtinWorkflowDirectory, resolveWorkflowCallPreview, WORKFLOW_PREVIEW_REQUEST_BYTES } from './workflow-preview.js';
import { sanitizeSensitiveText } from '../../shared/utils/sensitive-text.js';
import {
  readProjectRegistry,
  registerProject,
  resolveRegisteredProject,
  type RegisteredProject,
} from '../../infra/config/global/projectRegistry.js';
import {
  readRunCollection,
  readRunDetail,
  readRunOccurrenceArtifacts,
  RunOccurrenceNotFoundError,
  resolveRunWatchDirectories,
} from './run-store.js';
import { parseLaunchRequest, type LaunchRequest, type LaunchResult } from './launcher.js';
import {
  createWebChatService,
  parseCreateWebChatRequest,
  parseWebChatMessageRequest,
  WebChatInputError,
  type WebChatService,
  type WebTaskActionContext,
  type WebTaskActionClaim,
} from './chat.js';
import { readWorkflowCatalog, type WebWorkflowCatalog } from './workflow-catalog.js';
import { browseDirectory, parseDirectoryBrowseRequest } from './directory-browser.js';
import {
  NativeDirectoryPickerUnavailableError,
  pickNativeDirectoryOnHost,
  type NativeDirectoryPickerResult,
} from './native-directory-picker.js';
import { resolveStatePaths } from '../../core/execution/locations.js';
import {
  CentralTaskBusyError,
  CentralTaskCasError,
  CentralTaskRepository,
  CentralTaskRequeueError,
  type CentralTaskRecord,
  parseCentralTasks,
} from '../../infra/task/centralStateRepository.js';
import {
  CentralTaskActionError,
  getCentralTaskActions,
  parseCentralTaskAction,
  projectCentralTaskStatus,
  type CentralTaskAction,
  type CentralTaskActionResult,
} from './task-actions.js';

const MAX_REQUEST_BYTES = 128 * 1024;
const MAX_GLOBAL_TASKS = 100;
const STREAM_RECONCILE_INTERVAL_MS = 2_000;
const STREAM_HEARTBEAT_INTERVAL_MS = 15_000;

interface StaticAsset {
  readonly content: Buffer;
  readonly contentType: string;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly detail?: DashboardSettingsError['detail'] | { readonly reprotectHistory: true },
  ) {
    super(message);
  }
}

function setSecurityHeaders(response: ServerResponse, directorPage = false): void {
  response.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
      + (directorPage ? "; img-src 'self' blob:" : ''),
  );
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('X-Frame-Options', 'DENY');
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  setSecurityHeaders(response);
  response.writeHead(status, {
    'Cache-Control': 'no-store',
    'Content-Type': 'application/json; charset=utf-8',
  });
  response.end(JSON.stringify(value));
}

function writeSnapshotEvent(
  response: ServerResponse,
  id: number,
  serialized: string,
): void {
  response.write(`id: ${id}\nevent: snapshot\ndata: ${serialized}\n\n`);
}

async function streamSnapshots(
  response: ServerResponse,
  readSnapshot: () => Promise<unknown>,
  watchDirectories: readonly string[],
): Promise<void> {
  const initial = JSON.stringify(await readSnapshot());
  setSecurityHeaders(response);
  response.writeHead(200, {
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'Content-Type': 'text/event-stream; charset=utf-8',
  });
  let eventId = 1;
  let lastSnapshot = initial;
  let reading = false;
  let closed = false;
  writeSnapshotEvent(response, eventId, initial);

  const publish = async (): Promise<void> => {
    if (reading || closed) return;
    reading = true;
    try {
      const next = JSON.stringify(await readSnapshot());
      if (!closed && next !== lastSnapshot) {
        lastSnapshot = next;
        eventId += 1;
        writeSnapshotEvent(response, eventId, next);
      }
    } catch (error) {
      if (!closed) {
        response.write(`event: snapshot-error\ndata: ${JSON.stringify({ error: errorMessage(error) })}\n\n`);
      }
    } finally {
      reading = false;
    }
  };

  const watchers: FSWatcher[] = [];
  for (const directory of watchDirectories) {
    try {
      watchers.push(watch(directory, () => void publish()));
    } catch {
      // Periodic reconciliation below remains the source of correctness.
    }
  }
  const reconcileTimer = setInterval(() => void publish(), STREAM_RECONCILE_INTERVAL_MS);
  const heartbeatTimer = setInterval(() => {
    if (!closed) response.write(': keep-alive\n\n');
  }, STREAM_HEARTBEAT_INTERVAL_MS);

  await new Promise<void>((resolvePromise) => {
    response.once('close', () => {
      closed = true;
      clearInterval(reconcileTimer);
      clearInterval(heartbeatTimer);
      for (const watcher of watchers) watcher.close();
      resolvePromise();
    });
  });
}

function writeChatStreamRecord(response: ServerResponse, value: unknown): void {
  if (!response.headersSent) {
    setSecurityHeaders(response);
    response.writeHead(200, {
      'Cache-Control': 'no-store',
      'Content-Type': 'application/x-ndjson; charset=utf-8',
    });
  }
  if (!response.writableEnded && !response.destroyed) {
    response.write(`${JSON.stringify(value)}\n`);
  }
}

async function streamChatReply(
  response: ServerResponse,
  send: (onThinking: (content: string) => void) => Promise<unknown>,
): Promise<void> {
  try {
    const reply = await send((content) => {
      writeChatStreamRecord(response, { type: 'thinking', content });
    });
    writeChatStreamRecord(response, { type: 'reply', reply });
    if (!response.writableEnded && !response.destroyed) response.end();
  } catch (error) {
    if (!response.headersSent) throw error;
    writeChatStreamRecord(response, { type: 'error', message: asHttpError(error).message });
    if (!response.writableEnded && !response.destroyed) response.end();
  }
}

function sendStatic(
  response: ServerResponse,
  asset: StaticAsset,
  directorPage: boolean,
): void {
  setSecurityHeaders(response, directorPage);
  response.writeHead(200, {
    'Cache-Control': 'no-cache',
    'Content-Type': asset.contentType,
  });
  response.end(asset.content);
}

async function readJsonBody(request: IncomingMessage, maxBytes = MAX_REQUEST_BYTES): Promise<unknown> {
  const contentType = request.headers['content-type'];
  if (typeof contentType !== 'string' || !contentType.startsWith('application/json')) {
    throw new HttpError(415, 'Content-Type must be application/json');
  }
  if (Number(request.headers['content-length']) > maxBytes) {
    request.resume();
    throw new HttpError(413, 'Request body is too large');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBytes) {
      request.resume();
      throw new HttpError(413, 'Request body is too large');
    }
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    throw new HttpError(400, 'Request body must be valid JSON');
  }
}

function requireSessionToken(request: IncomingMessage, sessionToken: string): void {
  const candidate = request.headers['x-takt-web-token'];
  if (
    typeof candidate !== 'string'
    || candidate.length !== sessionToken.length
    || !timingSafeEqual(Buffer.from(candidate), Buffer.from(sessionToken))
  ) {
    throw new HttpError(403, 'Session token is invalid');
  }
}

function requireControlToken(request: IncomingMessage, controlToken: string): void {
  const candidate = request.headers['x-takt-web-control-token'];
  if (
    typeof candidate !== 'string'
    || candidate.length !== controlToken.length
    || !timingSafeEqual(Buffer.from(candidate), Buffer.from(controlToken))
  ) {
    throw new HttpError(403, 'Control token is invalid');
  }
}

function requireLoopbackOrigin(request: IncomingMessage): void {
  const host = request.headers.host;
  if (typeof host !== 'string' || host.length === 0) {
    throw new HttpError(403, 'Host header is missing');
  }
  let parsedHost: URL;
  try {
    parsedHost = new URL(`http://${host}`);
  } catch {
    throw new HttpError(403, 'Host header is invalid');
  }
  const hostname = parsedHost.hostname.toLowerCase();
  if (!new Set(['127.0.0.1', 'localhost', '[::1]', '::1']).has(hostname)) {
    throw new HttpError(403, 'Host header is not allowed');
  }
  const localPort = request.socket.localPort;
  if (localPort !== undefined && parsedHost.port !== '' && Number(parsedHost.port) !== localPort) {
    throw new HttpError(403, 'Host port is not allowed');
  }
  const origin = request.headers.origin;
  if (origin !== undefined) {
    let parsedOrigin: URL;
    try {
      parsedOrigin = new URL(origin);
    } catch {
      throw new HttpError(403, 'Origin is not allowed');
    }
    if (
      parsedOrigin.protocol !== 'http:'
      || parsedOrigin.hostname.toLowerCase() !== hostname
      || (localPort !== undefined && parsedOrigin.port !== '' && Number(parsedOrigin.port) !== localPort)
    ) {
      throw new HttpError(403, 'Origin is not allowed');
    }
  }
}

async function loadAssets() {
  const directorPage = '../../../web-ui/public/director.html';
  const definitions = [
    ['/', directorPage, 'text/html; charset=utf-8'],
    ['/director', directorPage, 'text/html; charset=utf-8'],
    ['/viewer', '../../../web-ui/public/index.html', 'text/html; charset=utf-8'],
    ['/director/logo-light.svg', '../../../docs/assets/takt-logo.svg', 'image/svg+xml'],
    ['/director.css', '../../../web-ui/public/director.css', 'text/css; charset=utf-8'],
    ['/director.js', '../../../dist/web-ui/director.js', 'text/javascript; charset=utf-8'],
    ['/app.js', '../../../web-ui/public/app.js', 'text/javascript; charset=utf-8'],
    ['/speech-input.js', '../../../web-ui/public/speech-input.js', 'text/javascript; charset=utf-8'],
    ['/i18n.js', '../../../web-ui/public/i18n.js', 'text/javascript; charset=utf-8'],
    ['/api.js', '../../../web-ui/public/api.js', 'text/javascript; charset=utf-8'],
    ['/execution-model.js', '../../../web-ui/public/execution-model.js', 'text/javascript; charset=utf-8'],
    ['/execution-map.js', '../../../web-ui/public/execution-map.js', 'text/javascript; charset=utf-8'],
    ['/execution-view.js', '../../../web-ui/public/execution-view.js', 'text/javascript; charset=utf-8'],
    ['/summary-media.js', '../../../web-ui/public/summary-media.js', 'text/javascript; charset=utf-8'],
    ['/markdown-view.js', '../../../web-ui/public/markdown-view.js', 'text/javascript; charset=utf-8'],
    ['/live-stream.js', '../../../web-ui/public/live-stream.js', 'text/javascript; charset=utf-8'],
    ['/task-action-ui.js', '../../../web-ui/public/task-action-ui.js', 'text/javascript; charset=utf-8'],
    ['/task-navigator.js', '../../../web-ui/public/task-navigator.js', 'text/javascript; charset=utf-8'],
    ['/ui-state.js', '../../../web-ui/public/ui-state.js', 'text/javascript; charset=utf-8'],
    ['/styles.css', '../../../web-ui/public/styles.css', 'text/css; charset=utf-8'],
    ['/takt-logo.svg', '../../../docs/assets/takt-logo-dark.svg', 'image/svg+xml'],
  ] as const;
  const assets = await Promise.all(definitions.map(async ([route, path, contentType]) => [
    route,
    { content: await readFile(new URL(path, import.meta.url)), contentType },
  ] as const));
  return new Map<string, StaticAsset>(assets);
}

function routeRunSlug(pathname: string): string | null {
  const match = pathname.match(/^\/api\/runs\/([A-Za-z0-9][A-Za-z0-9._-]*)$/);
  return match?.[1] ?? null;
}

function routeRunStreamSlug(pathname: string): string | null {
  const match = pathname.match(/^\/api\/runs\/([A-Za-z0-9][A-Za-z0-9._-]*)\/events$/);
  return match?.[1] ?? null;
}

function routeRunOccurrenceArtifactsSlug(pathname: string): string | null {
  const match = pathname.match(/^\/api\/runs\/([A-Za-z0-9][A-Za-z0-9._-]*)\/occurrence-artifacts$/);
  return match?.[1] ?? null;
}

function routeTaskRequeueId(pathname: string): string | null {
  const match = pathname.match(/^\/api\/tasks\/([0-9a-f-]{36})\/requeue$/u);
  return match?.[1] ?? null;
}

function routeTaskAction(pathname: string): { taskId: string; action: string } | null {
  const match = pathname.match(/^\/api\/tasks\/([0-9a-f-]{36})\/actions\/([A-Za-z0-9_-]+)$/u);
  return match === null ? null : { taskId: match[1]!, action: match[2]! };
}

function routeChatSessionId(
  pathname: string,
  action: 'messages' | 'settings' | 'restart' | 'continue' | 'cancel',
): string | null {
  const match = pathname.match(
    new RegExp(`^/api/chat/sessions/([A-Za-z0-9_-]+)/${action}$`, 'u'),
  );
  return match?.[1] ?? null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function asHttpError(error: unknown): HttpError {
  if (error instanceof HttpError) return error;
  if (error instanceof WebChatInputError) return new HttpError(error.status, error.message);
  if (error instanceof NativeDirectoryPickerUnavailableError) {
    return new HttpError(501, error.message);
  }
  if (error instanceof CentralTaskBusyError) {
    return new HttpError(409, error.message);
  }
  if (error instanceof CentralTaskRequeueError) {
    return new HttpError(409, error.message);
  }
  if (error instanceof CentralTaskActionError) {
    return new HttpError(error.status, error.message);
  }
  if (error instanceof CentralTaskCasError) {
    return new HttpError(409, error.message);
  }
  if (error instanceof RunOccurrenceNotFoundError) {
    return new HttpError(404, error.message);
  }
  if (error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
    return new HttpError(404, 'Run not found');
  }
  return new HttpError(500, errorMessage(error));
}

function parseLaunchBody(value: unknown): LaunchRequest {
  try {
    return parseLaunchRequest(value);
  } catch (error) {
    throw new HttpError(400, errorMessage(error));
  }
}

function projectIdFromBody(value: unknown): string {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'Request body must be an object');
  }
  const projectId = (value as Readonly<Record<string, unknown>>).projectId;
  if (typeof projectId !== 'string' || projectId.length === 0) {
    throw new HttpError(400, 'projectId is required');
  }
  return projectId;
}

function optionalActionInput(value: unknown): string | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'Request body must be an object');
  }
  const input = (value as Readonly<Record<string, unknown>>).input;
  if (input === undefined) return undefined;
  if (typeof input !== 'string') throw new HttpError(400, 'input must be a string');
  return input;
}

function optionalConversationId(value: unknown): string | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'Request body must be an object');
  }
  const conversationId = (value as Readonly<Record<string, unknown>>).conversationId;
  if (conversationId === undefined) return undefined;
  if (
    typeof conversationId !== 'string'
    || conversationId.length === 0
    || conversationId.length > 256
    || conversationId.includes('\0')
  ) {
    throw new HttpError(400, 'conversationId is invalid');
  }
  return conversationId;
}

function optionalTaskActionOptionId(value: unknown): string | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'Request body must be an object');
  }
  const optionId = (value as Readonly<Record<string, unknown>>).taskActionOptionId;
  if (optionId === undefined) return undefined;
  if (
    typeof optionId !== 'string'
    || optionId.trim().length === 0
    || optionId.length > 256
    || optionId.includes('\0')
  ) {
    throw new HttpError(400, 'taskActionOptionId is invalid');
  }
  return optionId;
}

function projectDirectoryFromBody(value: unknown): string {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'Request body must be an object');
  }
  const projectDirectory = (value as Readonly<Record<string, unknown>>).projectDirectory;
  if (
    typeof projectDirectory !== 'string'
    || projectDirectory.length === 0
    || projectDirectory.includes('\0')
    || !isAbsolute(projectDirectory)
  ) {
    throw new HttpError(400, 'projectDirectory must be an absolute path');
  }
  return projectDirectory;
}

function parseBrowseBody(value: unknown): string {
  try {
    return parseDirectoryBrowseRequest(value);
  } catch (error) {
    throw new HttpError(400, errorMessage(error));
  }
}

async function browseRequestedDirectory(value: unknown) {
  try {
    return await browseDirectory(parseBrowseBody(value));
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, errorMessage(error));
  }
}

async function registerSelectedProject(
  globalConfigDirectory: string,
  value: unknown,
): Promise<RegisteredProject> {
  try {
    return await registerProject({
      globalConfigDirectory,
      projectDirectory: projectDirectoryFromBody(value),
      command: 'ui',
    });
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, errorMessage(error));
  }
}

function projectIdFromQuery(url: URL): string {
  const projectId = url.searchParams.get('project');
  if (projectId === null || projectId.length === 0) {
    throw new HttpError(400, 'project query parameter is required');
  }
  return projectId;
}

async function resolveProject(globalConfigDirectory: string, id: string): Promise<RegisteredProject> {
  try {
    return await resolveRegisteredProject(globalConfigDirectory, id);
  } catch (error) {
    throw new HttpError(400, errorMessage(error));
  }
}

async function verifyTaskActionAvailability(
  globalConfigDirectory: string,
  project: RegisteredProject,
  taskId: string,
  action: CentralTaskAction,
): Promise<CentralTaskRecord> {
  const repository = await CentralTaskRepository.openByState({
    globalConfigDirectory,
    stateId: project.stateId,
  });
  await repository.reconcile();
  const task = (await repository.recoverLegacyWorktreeContexts())
    .find((candidate) => candidate.taskId === taskId);
  if (task === undefined) {
    throw new CentralTaskActionError('Central task was not found', 404);
  }
  if (!getCentralTaskActions(task).includes(action)) {
    throw new CentralTaskActionError(`Action ${action} is not available for task ${taskId}`);
  }
  return task;
}

function assertTaskActionSnapshot(
  context: WebTaskActionContext,
  project: RegisteredProject,
  task: CentralTaskRecord,
  action: CentralTaskAction,
): void {
  if (
    context.taskId !== task.taskId
    || context.action !== action
    || context.projectId !== project.id
    || context.stateId !== project.stateId
    || context.projectDirectory !== project.canonicalDirectory
    || context.generation !== task.generation
    || context.sourceRunId !== task.runId
    || context.runId !== task.runId
    || context.worktreePath !== task.worktreePath
    || context.status !== projectCentralTaskStatus(task)
    || context.runIds.length !== task.runIds.length
    || context.runIds.some((runId, index) => runId !== task.runIds[index])
  ) {
    throw new CentralTaskActionError('Task action conversation is stale', 409);
  }
}

function assertTaskActionConversationAvailable(
  actionInFlight: ReadonlyMap<string, Promise<unknown>>,
  chat: WebChatService,
  sessionId: string,
): void {
  const context = chat.getTaskActionContext?.(sessionId);
  if (context?.projectId === undefined) return;
  if (actionInFlight.has(`${context.projectId}:${context.taskId}`)) {
    throw new HttpError(409, 'This task action is already running');
  }
}

function releaseTaskActionReservation(
  chat: WebChatService,
  conversationId: string | undefined,
  reservationToken: string,
  originalError: unknown,
): void {
  if (conversationId === undefined) return;
  try {
    chat.releaseTaskAction(conversationId, reservationToken);
  } catch (releaseError) {
    // Preserve the action error and retain the cleanup failure for diagnostics.
    if (originalError instanceof Error && originalError.cause === undefined) {
      originalError.cause = releaseError;
    }
  }
}

async function readGlobalTasks(globalConfigDirectory: string) {
  const registry = await readProjectRegistry(globalConfigDirectory);
  const results = await Promise.all(registry.projects.map(async (project) => {
    if (!project.available) {
      return { tasks: [], warnings: [`${project.projectDirectory}: project directory is unavailable`] };
    }
    try {
      const statePaths = resolveStatePaths(globalConfigDirectory, project.stateId);
      if (!existsSync(statePaths.runsDirectory) || !existsSync(statePaths.stateFile)) {
        return { tasks: [], warnings: [] };
      }
      const repository = await CentralTaskRepository.openByState({
        globalConfigDirectory,
        stateId: project.stateId,
      });
      const collection = await readRunCollection(repository.paths);
      const runsBySlug = new Map(collection.runs.map((run) => [run.slug, run]));
      const tasks = (await repository.recoverLegacyWorktreeContexts()).map((task) => {
        const status = projectCentralTaskStatus(task);
        const actions = getCentralTaskActions(task);
        return {
          taskId: task.taskId,
          status,
          task: task.task,
          workflow: task.workflow,
          attempt: task.attempt,
          createdAt: task.createdAt,
          updatedAt: task.updatedAt,
          worktree: task.worktree,
          ...(task.branch === undefined ? {} : { branch: task.branch }),
          ...(task.baseBranch === undefined ? {} : { baseBranch: task.baseBranch }),
          ...(task.worktreePath === undefined ? {} : { worktreePath: task.worktreePath }),
          autoPr: task.autoPr === true,
          draftPr: task.draftPr === true,
          ...(task.failure === undefined ? {} : { failure: task.failure }),
          ...(task.prUrl === undefined ? {} : { prUrl: task.prUrl }),
          actions: Object.fromEntries(actions.map((action) => [action, true])),
          actionList: actions,
          projectId: project.id,
          locationId: project.locationId,
          stateId: project.stateId,
          projectName: project.displayName,
          projectDirectory: project.projectDirectory,
          runs: task.runIds.flatMap((runId, index) => {
            const run = runsBySlug.get(runId);
            if (run === undefined) return [];
            const isLatest = index === task.runIds.length - 1;
            return [{
              ...run,
              attempt: index + 1,
              ...(isLatest ? { status } : {}),
            }];
          }),
        };
      });
      return {
        tasks,
        warnings: collection.warnings.map((warning) => `${project.displayName}: ${warning}`),
      };
    } catch (error) {
      return {
        tasks: [],
        warnings: [`${project.projectDirectory}: ${errorMessage(error)}`],
      };
    }
  }));
  return {
    tasks: results
      .flatMap((result) => result.tasks)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
      .slice(0, MAX_GLOBAL_TASKS),
    warnings: [...registry.warnings, ...results.flatMap((result) => result.warnings)],
  };
}

async function readRunView(
  globalConfigDirectory: string,
  project: RegisteredProject,
  slug: string,
) {
  const repository = await CentralTaskRepository.openByState({
    globalConfigDirectory,
    stateId: project.stateId,
  });
  const detail = await readRunDetail(repository.paths, slug);
  const task = (await repository.readTasks()).find((candidate) => candidate.runIds.includes(slug));
  const isLatestTaskRun = task?.runIds.at(-1) === slug;
  return {
    project,
    ...detail,
    warnings: [
      ...detail.warnings,
      ...(task?.runWarnings ?? []).filter((warning) => warning.runId === slug).map((warning) => warning.message),
    ],
    ...(task === undefined
      ? {}
      : {
          taskId: task.taskId,
          meta: {
            ...detail.meta,
            ...(isLatestTaskRun
              ? { status: projectCentralTaskStatus(task) }
              : {}),
            ...(isLatestTaskRun && task.failure !== undefined
              ? { reason: task.failure.message }
              : {}),
          },
          ...(task.prUrl === undefined ? {} : { prUrl: task.prUrl }),
        }),
  };
}

async function readProjectDiscovery(globalConfigDirectory: string) {
  const registry = await readProjectRegistry(globalConfigDirectory);
  const warnings = [...registry.warnings];
  const projects = await Promise.all(registry.projects.map(async (project) => {
    const statePaths = resolveStatePaths(globalConfigDirectory, project.stateId);
    // Discovery is read-only: do not create a central state namespace merely
    // to report that no UI task has ever run for this project.
    if (!existsSync(statePaths.tasksFile)) return project;
    try {
      const tasks = parseCentralTasks(JSON.parse(await readFile(statePaths.tasksFile, 'utf8')) as unknown);
      const active = tasks.find((task) => (
        task.activeExecution !== undefined || task.drainingExecution !== undefined
      ));
      if (active?.activeExecution !== undefined) {
        return {
          ...project,
          state: {
            stateId: project.stateId,
            status: active.status,
            activeExecution: active.activeExecution,
          },
        };
      }
      return active?.drainingExecution === undefined
        ? project
        : {
            ...project,
            state: {
              stateId: project.stateId,
              status: active.status,
              drainingExecution: active.drainingExecution,
            },
          };
    } catch (error) {
      warnings.push(`${project.projectDirectory}: central state is unavailable (${errorMessage(error)})`);
      return project;
    }
  }));
  return { projects, warnings };
}

export async function createWebUiServer(options: {
  readonly globalConfigDirectory: string;
  readonly launch: (
    projectDirectory: string,
    request: LaunchRequest,
    project?: RegisteredProject,
  ) => Promise<LaunchResult>;
  readonly requeue?: (
    projectDirectory: string,
    taskId: string,
    project?: RegisteredProject,
  ) => Promise<LaunchResult>;
  readonly taskAction?: (
    projectDirectory: string,
    taskId: string,
    action: CentralTaskAction,
    input: string | undefined,
    conversationId: string | undefined,
    project?: RegisteredProject,
    taskActionClaim?: WebTaskActionClaim,
  ) => Promise<CentralTaskActionResult>;
  readonly taskActionConversation?: (
    projectDirectory: string,
    taskId: string,
    action: 'retry' | 'instruct',
    project?: RegisteredProject,
  ) => Promise<CentralTaskActionResult>;
  readonly getWorkflowCatalog?: (
    projectDirectory: string,
  ) => WebWorkflowCatalog | Promise<WebWorkflowCatalog>;
  readonly chat?: WebChatService;
  readonly pickNativeDirectory?: () => Promise<NativeDirectoryPickerResult>;
  readonly control?: {
    readonly token: string;
    readonly onStopRequested: () => void;
  };
}): Promise<Server> {
  const assets = await loadAssets();
  const sessionToken = randomBytes(24).toString('base64url');
  const settingsConsultations = createSettingsChatConsultant(options.globalConfigDirectory);
  const chat = options.chat ?? createWebChatService();
  const pickNativeDirectory = options.pickNativeDirectory ?? pickNativeDirectoryOnHost;
  const actionInFlight = new Map<string, Promise<unknown>>();
  const director = new DirectorDashboard(options.globalConfigDirectory);

  const server = createServer(async (request, response) => {
    try {
      const method = request.method;
      const requestUrl = request.url;
      if (requestUrl === undefined) throw new HttpError(400, 'Request URL is missing');
      requireLoopbackOrigin(request);
      const url = new URL(requestUrl, 'http://127.0.0.1');
      const asset = method === 'GET' ? assets.get(url.pathname) : undefined;
      if (asset !== undefined) {
        sendStatic(response, asset, url.pathname === '/' || url.pathname === '/director');
        return;
      }
      if (method === 'POST' && url.pathname === '/api/control/stop' && options.control !== undefined) {
        requireControlToken(request, options.control.token);
        response.once('finish', options.control.onStopRequested);
        sendJson(response, 202, { stopping: true });
        return;
      }
      if (method === 'GET' && url.pathname === '/api/session') {
        sendJson(response, 200, {
          token: sessionToken,
          capabilities: { nativeDirectoryPicker: process.platform === 'darwin' },
        });
        return;
      }
      const workflowChat = url.pathname === '/api/workflow-editor/chat' && method === 'POST';
      const workflowSteps = url.pathname === '/api/workflow-editor/steps' && method === 'POST';
      const workflowCall = url.pathname === '/api/workflow-editor/call' && method === 'POST';
      if (workflowChat || workflowSteps || workflowCall || (url.pathname === '/api/workflow-editor' && (method === 'GET' || method === 'POST'))) {
        requireSessionToken(request, sessionToken);
        try {
          const scope = url.searchParams.get('scope');
          const configDirectory = options.globalConfigDirectory;
          const file = url.searchParams.get('file');
          if (scope !== 'global' && scope !== 'project' && scope !== 'builtin') throw new HttpError(400, 'Workflow の場所を選択してください。');
          const draft = url.searchParams.get('draft') === '1';
          if (scope === 'builtin' && (draft || (method !== 'GET' && !workflowSteps && !workflowCall))) {
            throw new HttpError(403, '同梱の Workflow は閲覧専用です。');
          }
          const projectDirectory = scope === 'project' ? (await resolveProject(configDirectory, projectIdFromQuery(url))).canonicalDirectory : undefined;
          const editorScope = { globalConfigDirectory: configDirectory, projectDirectory };
          const parent = projectDirectory ?? configDirectory;
          const location = scope === 'builtin' ? await realpath(builtinWorkflowDirectory(editorScope))
            : await workflowEditorDirectory(parent, projectDirectory === undefined ? join(parent, 'workflows') : getProjectWorkflowsDir(parent));
          if (workflowChat) {
            if (file === null) throw new HttpError(400, '編集する Workflow を選択してください。');
            const body = await readJsonBody(request, WORKFLOW_CHAT_REQUEST_BYTES);
            const controller = new AbortController();
            const stop = () => controller.abort();
            response.once('close', stop);
            try {
              const proposal = await proposeWorkflowEdit(location, file, body, editorScope, AbortSignal.any([controller.signal, AbortSignal.timeout(180_000)]));
              if (!response.destroyed) sendJson(response, 200, proposal);
            } finally { response.removeListener('close', stop); }
          } else if (workflowSteps) {
            if (file === null) throw new HttpError(400, '表示する Workflow を選択してください。');
            const body = await readJsonBody(request, WORKFLOW_EDITOR_REQUEST_BYTES);
            const input = scope === 'builtin' ? { content: (await openEditableWorkflow(location, file, false)).content } : body;
            sendJson(response, 200, await resolveWorkflowDraftSteps(location, file, input, editorScope));
          } else if (workflowCall) {
            if (file === null) throw new HttpError(400, '呼び出し元の Workflow を選択してください。');
            const body = await readJsonBody(request, WORKFLOW_PREVIEW_REQUEST_BYTES);
            sendJson(response, 200, await resolveWorkflowCallPreview(location, file, body, editorScope, scope === 'builtin'));
          } else if (method === 'GET') {
            sendJson(response, 200, file === null ? { files: await listEditableWorkflows(location) }
              : await openEditableWorkflow(location, file, draft));
          } else {
            if (file === null) throw new HttpError(400, '保存する Workflow を選択してください。');
            sendJson(response, 200, await saveEditableWorkflow(location, file, await readJsonBody(request, WORKFLOW_EDITOR_REQUEST_BYTES), editorScope));
          }
        } catch (error) {
          if (error instanceof WorkflowEditorError) throw new HttpError(error.status, error.message);
          throw error;
        }
        return;
      }
      if (url.pathname.startsWith('/api/settings/')) {
        requireSessionToken(request, sessionToken);
        let reprotectHistory: true | undefined;
        try {
          const directory = options.globalConfigDirectory;
          const settingsChat = method === 'POST' && url.pathname === '/api/settings/chat';
          const settingsConsultation = url.pathname === '/api/settings/chat/consultations';
          const startConsultation = method === 'POST' && settingsConsultation;
          if (method === 'DELETE' && settingsConsultation) {
            settingsConsultations.release(await readJsonBody(request, 512));
            sendJson(response, 200, { released: true });
          } else if (method === 'GET' && url.pathname === '/api/settings/projects') {
            const { projects } = await readProjectRegistry(directory);
            sendJson(response, 200, { projects: projects.filter(({ available }) => available)
              .map(({ id, displayName }) => ({ id, name: displayName })) });
          } else if ((method === 'GET' || method === 'POST') && url.pathname === '/api/settings/concurrency') {
            const project = await resolveProject(directory, projectIdFromQuery(url));
            const result = method === 'GET' ? await readDashboardSettings(directory, project.canonicalDirectory)
              : await saveDashboardSettings(directory, project.canonicalDirectory, await readJsonBody(request, 512));
            sendJson(response, 200, result);
          } else if (startConsultation || settingsChat || (method === 'GET' && url.pathname === '/api/settings/fields') ||
            ((method === 'GET' || method === 'POST') && url.pathname === '/api/settings/yaml')) {
            const scope = url.searchParams.get('scope');
            const file = url.searchParams.get('file');
            if (scope !== 'global' && scope !== 'project') throw new HttpError(400, '設定の保存先を選択してください。');
            if (file !== 'config.yaml' && file !== 'runtime.yaml') throw new HttpError(400, '編集する YAML を選択してください。');
            const target: SettingsYamlTarget = { scope, file, directory: scope === 'global'
              ? directory : (await resolveProject(directory, projectIdFromQuery(url))).canonicalDirectory };
            if (startConsultation) {
              await readJsonBody(request, 512);
              if (response.destroyed) return;
              const conversationId = settingsConsultations.start(target);
              response.once('close', () => {
                if (!response.writableFinished) settingsConsultations.release({ conversationId });
              });
              sendJson(response, 200, { conversationId });
            } else if (settingsChat) {
              const body = await readJsonBody(request, SETTINGS_CHAT_REQUEST_BYTES);
              if (response.destroyed) return;
              const controller = new AbortController();
              const stop = () => controller.abort();
              const timeout = AbortSignal.timeout(180_000);
              response.once('close', stop);
              try {
                const reply = await settingsConsultations.consult(target, body, AbortSignal.any([controller.signal, timeout]));
                if (!response.destroyed) sendJson(response, 200, reply);
              } catch (error) {
                if (controller.signal.aborted) return;
                if (error instanceof SettingsChatHistoryProtectionError) reprotectHistory = true;
                if (timeout.aborted) throw new HttpError(504, 'AI の応答が時間内に届きませんでした。', { key: 'settings.chatTimeout' });
                throw error instanceof SettingsChatHistoryProtectionError ? error.cause : error;
              } finally { response.removeListener('close', stop); }
            } else {
              const result = url.pathname === '/api/settings/fields' ? settingsFieldCatalog(target.file, target.scope)
                : method === 'GET' ? await readDashboardSettingsYaml(directory, target)
                : await saveDashboardSettingsYaml(directory, target, await readJsonBody(request, SETTINGS_YAML_REQUEST_BYTE_LIMIT));
              sendJson(response, 200, result);
            }
          } else if (method === 'POST' && url.pathname === '/api/settings/daemon/restart') {
            await readJsonBody(request, 512);
            sendJson(response, 200, await restartDashboardDaemon(directory));
          } else {
            sendJson(response, 404, { error: 'Not found' });
          }
        } catch (error) {
          let failure = error;
          if (reprotectHistory && !(failure instanceof DashboardSettingsError || failure instanceof HttpError)) {
            failure = new HttpError(500, 'AI の応答を取得できませんでした。', { key: 'settings.chatFailed' });
          }
          if (failure instanceof DashboardSettingsError || (reprotectHistory && failure instanceof HttpError)) {
            const detail = reprotectHistory ? { ...failure.detail, reprotectHistory } : failure.detail;
            throw new HttpError(failure.status, failure.message, detail);
          }
          throw failure;
        }
        return;
      }
      if (url.pathname.startsWith('/api/director/')) {
        requireSessionToken(request, sessionToken);
        try {
          if (method === 'GET' && url.pathname === '/api/director/state') {
            sendJson(response, 200, await director.read(url.searchParams));
          } else if (method === 'GET' && url.pathname === '/api/director/goal-specifications') {
            sendJson(response, 200, await director.goalSpecifications(url.searchParams));
          } else if (method === 'GET' && url.pathname === '/api/director/goal-summary') {
            sendJson(response, 200, await director.goalSummary(url.searchParams));
          } else if (method === 'GET' && url.pathname === '/api/director/workers') {
            sendJson(response, 200, await director.workers());
          } else if (method === 'GET' && url.pathname === '/api/director/log') {
            sendJson(response, 200, await director.log(url.searchParams));
          } else if (method === 'GET' && url.pathname === '/api/director/worker-workflow') {
            const controller = new AbortController();
            const stop = () => controller.abort();
            response.once('close', stop);
            try {
              const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]);
              const workflow = await director.workflowForWorkerRun(url.searchParams, signal);
              if (!response.destroyed) sendJson(response, 200, workflow);
            } catch (error) {
              if (!response.destroyed) throw error;
            } finally {
              response.removeListener('close', stop);
            }
          } else if (method === 'GET' && url.pathname === '/api/director/operation') {
            sendJson(response, 200, await director.operation(url.searchParams));
          } else if (method === 'GET' && url.pathname === '/api/director/acceptance') {
            sendJson(response, 200, await director.acceptance(url.searchParams));
          } else if (method === 'POST' && url.pathname === '/api/director/commands') {
            sendJson(response, 202, await director.send(await readJsonBody(request, DIRECTOR_COMMAND_BYTE_LIMIT)));
          } else if (method === 'POST' && url.pathname === '/api/director/image-message') {
            sendJson(response, 202, await director.sendImageMessage(await readJsonBody(request, DIRECTOR_IMAGE_REQUEST_BYTE_LIMIT)));
          } else {
            sendJson(response, 404, { error: 'Not found' });
          }
        } catch (error) {
          if (error instanceof HttpError) throw error;
          const { status, code } = error instanceof DirectorDashboardError ? error : { status: 503, code: undefined };
          sendJson(response, status, { error: sanitizeSensitiveText(errorMessage(error)), ...(code === undefined ? {} : { code }) });
        }
        return;
      }
      if (method === 'GET' && url.pathname === '/api/summaries') {
        requireSessionToken(request, sessionToken);
        const { canonicalDirectory } = await resolveProject(options.globalConfigDirectory, projectIdFromQuery(url));
        const key = url.searchParams.get('key');
        if (key === null) {
          const after = url.searchParams.get('after') ?? undefined;
          const rawLimit = url.searchParams.get('limit');
          const limit = rawLimit === null ? MAX_SUMMARY_PAGE_SIZE : Number(rawLimit);
          if ((rawLimit !== null && !/^\d+$/u.test(rawLimit))
            || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_SUMMARY_PAGE_SIZE
            || (after !== undefined && !/^(?:pr|run|goal)-[0-9a-f]{64}$/u.test(after))) {
            throw new HttpError(400, 'Invalid summary page range');
          }
          sendJson(response, 200, await listSummaryPages(canonicalDirectory, { after, limit }));
        } else {
          if (!/^(?:pr|run|goal)-[0-9a-f]{64}$/u.test(key)) throw new HttpError(404, 'Summary not found');
          const page = await readSummaryPage(canonicalDirectory, key);
          if (page === undefined) throw new HttpError(404, 'Summary not found');
          sendJson(response, 200, readSummaryPresentation(page));
        }
        return;
      }
      if (method === 'GET' && url.pathname === '/api/projects') {
        sendJson(response, 200, await readProjectDiscovery(options.globalConfigDirectory));
        return;
      }
      if (method === 'POST' && url.pathname === '/api/directories/browse') {
        requireSessionToken(request, sessionToken);
        sendJson(response, 200, await browseRequestedDirectory(await readJsonBody(request)));
        return;
      }
      if (method === 'POST' && url.pathname === '/api/directories/native-picker') {
        requireSessionToken(request, sessionToken);
        const result = await pickNativeDirectory();
        sendJson(response, 200, result.cancelled
          ? result
          : { cancelled: false, directory: await browseDirectory(result.path) });
        return;
      }
      if (method === 'POST' && url.pathname === '/api/projects') {
        requireSessionToken(request, sessionToken);
        sendJson(response, 201, await registerSelectedProject(
          options.globalConfigDirectory,
          await readJsonBody(request),
        ));
        return;
      }
      if (method === 'GET' && url.pathname === '/api/tasks') {
        sendJson(response, 200, await readGlobalTasks(options.globalConfigDirectory));
        return;
      }
      if (method === 'GET' && url.pathname === '/api/tasks/events') {
        await streamSnapshots(
          response,
          () => readGlobalTasks(options.globalConfigDirectory),
          [],
        );
        return;
      }
      const taskActionRoute = method === 'POST' ? routeTaskAction(url.pathname) : null;
      if (taskActionRoute !== null) {
        requireSessionToken(request, sessionToken);
        const body = await readJsonBody(request);
        const project = await resolveProject(
          options.globalConfigDirectory,
          projectIdFromBody(body),
        );
        const action = parseCentralTaskAction(taskActionRoute.action);
        const input = optionalActionInput(body);
        const conversationId = optionalConversationId(body);
        const taskActionOptionId = optionalTaskActionOptionId(body);
        const startsConversation = (action === 'retry' || action === 'instruct')
          && input === undefined;
        if (startsConversation && taskActionOptionId !== undefined) {
          throw new HttpError(400, 'taskActionOptionId is only valid when completing a task conversation');
        }
        if (!startsConversation && options.taskAction === undefined) {
          throw new HttpError(501, 'Task actions are unavailable');
        }
        if (startsConversation && options.taskActionConversation === undefined) {
          throw new HttpError(501, 'Task action conversation is unavailable');
        }
        if (!startsConversation && (action === 'retry' || action === 'instruct') && conversationId === undefined) {
          throw new HttpError(409, `${action} must be completed from its task conversation`);
        }
        if (!startsConversation && action !== 'retry' && action !== 'instruct' && taskActionOptionId !== undefined) {
          throw new HttpError(400, 'taskActionOptionId is only valid for retry or instruct');
        }
        const key = `${project.id}:${taskActionRoute.taskId}`;
        if (actionInFlight.has(key)) {
          throw new HttpError(409, 'This task action is already running');
        }
        // Reserve the task key before any asynchronous snapshot validation so
        // different actions cannot pass the check concurrently.
        const reservation = new Promise<CentralTaskActionResult>(() => undefined);
        actionInFlight.set(key, reservation);
        let pending: Promise<CentralTaskActionResult> = reservation;
        let taskActionClaim: WebTaskActionClaim | undefined;
        let taskActionCommitted = false;
        try {
          const task = await verifyTaskActionAvailability(
            options.globalConfigDirectory,
            project,
            taskActionRoute.taskId,
            action,
          );
          if (startsConversation) {
            const startConversation = options.taskActionConversation;
            if (startConversation === undefined) {
              throw new HttpError(501, 'Task action conversation is unavailable');
            }
            pending = startConversation(
              project.projectDirectory,
              taskActionRoute.taskId,
              action,
              project,
            );
          } else {
            if (action === 'retry' || action === 'instruct') {
              if (chat.claimTaskAction === undefined || conversationId === undefined) {
                throw new HttpError(501, 'Task action conversation finalization is unavailable');
              }
              if (action === 'retry') {
                if (chat.getTaskActionDraft === undefined) {
                  throw new HttpError(501, 'Retry task-action draft validation is unavailable');
                }
                if (chat.getTaskActionDraft(conversationId) === undefined) {
                  throw new HttpError(409, 'Retry must be finalized from the instruction shown for confirmation');
                }
              }
              taskActionClaim = chat.claimTaskAction(conversationId, taskActionOptionId);
              assertTaskActionSnapshot(taskActionClaim.context, project, task, action);
              // Availability was checked before claiming the process-local
              // session. Re-read after the claim so a stale terminal record
              // cannot be requeued by a conversation that raced a worker.
              const currentTask = await verifyTaskActionAvailability(
                options.globalConfigDirectory,
                project,
                taskActionRoute.taskId,
                action,
              );
              assertTaskActionSnapshot(taskActionClaim.context, project, currentTask, action);
            }
            if (options.taskAction === undefined) throw new HttpError(501, 'Task actions are unavailable');
            pending = options.taskAction(
              project.projectDirectory,
              taskActionRoute.taskId,
              action,
              input,
              conversationId,
              project,
              taskActionClaim,
            );
          }
          actionInFlight.set(key, pending);
          const result = await pending;
          if (taskActionClaim !== undefined) {
            if (conversationId === undefined) {
              throw new HttpError(500, 'Task action conversation id is missing');
            }
            chat.commitTaskAction(conversationId, taskActionClaim.reservationToken);
            taskActionCommitted = true;
          }
          sendJson(response, result.status === 'accepted' ? 202 : 200, result);
        } catch (error) {
          if (taskActionClaim !== undefined && !taskActionCommitted) {
            releaseTaskActionReservation(
              chat,
              conversationId,
              taskActionClaim.reservationToken,
              error,
            );
          }
          throw error;
        } finally {
          if (actionInFlight.get(key) === pending || actionInFlight.get(key) === reservation) {
            actionInFlight.delete(key);
          }
        }
        return;
      }
      if (method === 'GET' && url.pathname === '/api/workflows') {
        const project = await resolveProject(
          options.globalConfigDirectory,
          projectIdFromQuery(url),
        );
        sendJson(
          response,
          200,
          await (
            options.getWorkflowCatalog?.(project.projectDirectory)
            ?? readWorkflowCatalog(project.projectDirectory)
          ),
        );
        return;
      }
      const streamSlug = method === 'GET' ? routeRunStreamSlug(url.pathname) : null;
      if (streamSlug !== null) {
        const project = await resolveProject(
          options.globalConfigDirectory,
          projectIdFromQuery(url),
        );
        const repository = await CentralTaskRepository.openByState({
          globalConfigDirectory: options.globalConfigDirectory,
          stateId: project.stateId,
        });
        await streamSnapshots(
          response,
          () => readRunView(options.globalConfigDirectory, project, streamSlug),
          await resolveRunWatchDirectories(repository.paths, streamSlug),
        );
        return;
      }
      const occurrenceArtifactsSlug = method === 'GET'
        ? routeRunOccurrenceArtifactsSlug(url.pathname)
        : null;
      if (occurrenceArtifactsSlug !== null) {
        const occurrenceId = url.searchParams.get('occurrence');
        if (occurrenceId === null || occurrenceId.length === 0) {
          throw new HttpError(400, 'occurrence is required');
        }
        const project = await resolveProject(
          options.globalConfigDirectory,
          projectIdFromQuery(url),
        );
        const repository = await CentralTaskRepository.openByState({
          globalConfigDirectory: options.globalConfigDirectory,
          stateId: project.stateId,
        });
        sendJson(
          response,
          200,
          await readRunOccurrenceArtifacts(repository.paths, occurrenceArtifactsSlug, occurrenceId),
        );
        return;
      }
      const slug = method === 'GET' ? routeRunSlug(url.pathname) : null;
      if (slug !== null) {
        const project = await resolveProject(
          options.globalConfigDirectory,
          projectIdFromQuery(url),
        );
        sendJson(
          response,
          200,
          await readRunView(options.globalConfigDirectory, project, slug),
        );
        return;
      }
      const requeueTaskId = method === 'POST' ? routeTaskRequeueId(url.pathname) : null;
      if (requeueTaskId !== null) {
        requireSessionToken(request, sessionToken);
        if (options.requeue === undefined) throw new HttpError(501, 'Task requeue is unavailable');
        const body = await readJsonBody(request);
        const project = await resolveProject(
          options.globalConfigDirectory,
          projectIdFromBody(body),
        );
        const key = `${project.id}:${requeueTaskId}`;
        if (actionInFlight.has(key)) {
          throw new HttpError(409, 'This task action is already running');
        }
        const pending = options.requeue(project.projectDirectory, requeueTaskId, project);
        actionInFlight.set(key, pending);
        try {
          sendJson(response, 202, await pending);
        } finally {
          if (actionInFlight.get(key) === pending) actionInFlight.delete(key);
        }
        return;
      }
      if (method === 'POST' && url.pathname === '/api/tasks') {
        requireSessionToken(request, sessionToken);
        const body = await readJsonBody(request);
        const project = await resolveProject(
          options.globalConfigDirectory,
          projectIdFromBody(body),
        );
        const launch = parseLaunchBody(body);
        sendJson(response, 202, await options.launch(project.projectDirectory, launch, project));
        return;
      }
      if (method === 'POST' && url.pathname === '/api/chat/sessions') {
        requireSessionToken(request, sessionToken);
        const body = await readJsonBody(request);
        const project = await resolveProject(
          options.globalConfigDirectory,
          projectIdFromBody(body),
        );
        sendJson(
          response,
          201,
          chat.create(project.projectDirectory, parseCreateWebChatRequest(body)),
        );
        return;
      }
      const chatSettingsSessionId = method === 'POST'
        ? routeChatSessionId(url.pathname, 'settings')
        : null;
      if (chatSettingsSessionId !== null) {
        requireSessionToken(request, sessionToken);
        sendJson(
          response,
          200,
          chat.reconfigure(
            chatSettingsSessionId,
            parseCreateWebChatRequest(await readJsonBody(request)),
          ),
        );
        return;
      }
      const chatRestartSessionId = method === 'POST'
        ? routeChatSessionId(url.pathname, 'restart')
        : null;
      if (chatRestartSessionId !== null) {
        requireSessionToken(request, sessionToken);
        await readJsonBody(request);
        sendJson(response, 200, chat.restart(chatRestartSessionId));
        return;
      }
      const chatContinueSessionId = method === 'POST'
        ? routeChatSessionId(url.pathname, 'continue')
        : null;
      if (chatContinueSessionId !== null) {
        requireSessionToken(request, sessionToken);
        await readJsonBody(request);
        assertTaskActionConversationAvailable(actionInFlight, chat, chatContinueSessionId);
        if (chat.continueTaskAction === undefined) {
          throw new HttpError(501, 'Task action continuation is unavailable');
        }
        sendJson(response, 200, {
          status: 'continued',
          draft: chat.continueTaskAction(chatContinueSessionId),
        });
        return;
      }
      const chatCancelSessionId = method === 'POST'
        ? routeChatSessionId(url.pathname, 'cancel')
        : null;
      if (chatCancelSessionId !== null) {
        requireSessionToken(request, sessionToken);
        await readJsonBody(request);
        assertTaskActionConversationAvailable(actionInFlight, chat, chatCancelSessionId);
        if (chat.cancelTaskAction === undefined) {
          throw new HttpError(501, 'Task action cancellation is unavailable');
        }
        chat.cancelTaskAction(chatCancelSessionId);
        sendJson(response, 200, { status: 'cancelled' });
        return;
      }
      const chatMessageSessionId = method === 'POST'
        ? routeChatSessionId(url.pathname, 'messages')
        : null;
      if (chatMessageSessionId !== null) {
        requireSessionToken(request, sessionToken);
        const message = parseWebChatMessageRequest(await readJsonBody(request));
        assertTaskActionConversationAvailable(actionInFlight, chat, chatMessageSessionId);
        if (
          message.taskActionOptionId !== undefined
          && chat.getTaskActionContext !== undefined
          && chat.getTaskActionContext(chatMessageSessionId) === undefined
        ) {
          throw new HttpError(400, 'taskActionOptionId is only valid for task action conversations');
        }
        await streamChatReply(
          response,
          (onThinking) => chat.send(
            chatMessageSessionId,
            message.text,
            onThinking,
            message.taskActionOptionId,
          ),
        );
        return;
      }
      sendJson(response, 404, { error: 'Not found' });
    } catch (error) {
      if (response.headersSent || response.writableEnded || response.destroyed) {
        if (!response.writableEnded && !response.destroyed) response.end();
        return;
      }
      const httpError = asHttpError(error);
      sendJson(response, httpError.status, { error: httpError.message, detail: httpError.detail });
    }
  });
  server.once('close', () => {
    settingsConsultations.clear();
    director.close();
  });
  return server;
}

export function listenWebUiServer(server: Server, port: number): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', rejectPromise);
      const address = server.address();
      if (address === null || typeof address === 'string') {
        rejectPromise(new Error('Web UI server did not expose a TCP address'));
        return;
      }
      resolvePromise(`http://127.0.0.1:${address.port}`);
    });
  });
}
