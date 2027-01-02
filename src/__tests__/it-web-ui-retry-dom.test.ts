import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readSummaryPresentation } from '../infra/pr-summary/media.js';
import { summaryKey } from '../infra/pr-summary/store.js';
import { summaryBrowserFixture, verifySummaryWithBrowser } from './helpers/summary-browser.js';
import { stripVTControlCharacters } from 'node:util';
import chalk from 'chalk';
import { parseDocument, stringify as stringifyYaml } from 'yaml';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chromium, type APIResponse, type Browser, type BrowserServer, type Locator, type Page, type Request } from 'playwright';
import * as agentUsecases from '../agents/agent-usecases.js';
import { compileRuntimeProviderEnvironment } from '../infra/config/runtime-provider/environment.js';
import { loadRuntimeProviderFileAt } from '../infra/config/runtime-provider/loader.js';
import * as settingsYaml from '../infra/config/settingsYaml.js';
import type { WebChatService, WebChatSessionDescription } from '../features/web-ui/chat.js';
import type { BoardProposal, DashboardState, DirectorCommand, Goal, HistoryEntry, Inquiry, PreparedNotice, Proposal, Worker } from '../features/web-ui/director-api.js';
import { directorCommand } from '../features/web-ui/director-api.js';
import { getLabel } from '../shared/i18n/index.js';
import { registerProject } from '../infra/config/global/projectRegistry.js';
import { CentralTaskRepository } from '../infra/task/centralStateRepository.js';
import { createWebUiServer, listenWebUiServer } from '../features/web-ui/server.js';
import type { WebWorkflowCatalog } from '../features/web-ui/workflow-catalog.js';
import type { WorkflowResumePoint } from '../core/models/index.js';
import type { SettingsChatMessage, SettingsChatRequest } from '../core/models/settings-yaml.js';
import { buildWorkflowResumePointEntry } from '../core/workflow/workflow-reference.js';
import { loadWorkflowByIdentifier, invalidateAllResolvedConfigCache } from '../infra/config/index.js';
import { selectTaskRetryStart } from '../features/tasks/list/taskRetryStartSelection.js';
import { selectOptionWithDefault } from '../shared/prompt/index.js';
import { deferred } from './helpers/daemon-turn.js';
import { restoreStdin, setupRawStdin } from './helpers/stdinSimulator.js';

interface FakeEvent {
  readonly type: string;
  readonly target?: FakeNode;
  readonly button?: number;
  readonly key?: string;
  readonly metaKey?: boolean;
  readonly ctrlKey?: boolean;
  preventDefault: () => void;
  composedPath?: () => FakeNode[];
}

type Listener = (event: FakeEvent) => void;

class FakeNode {
  readonly children: FakeNode[] = [];
  readonly dataset: Record<string, string> = {};
  readonly attributes: Record<string, string> = {};
  readonly listeners = new Map<string, Listener[]>();
  readonly style = {
    height: '',
    overflowY: '',
    setProperty: (property: string, value: string) => {
      (this.style as unknown as Record<string, string>)[property] = value;
    },
    getPropertyValue: (_property: string) => '',
  };
  parent: FakeNode | null = null;
  className = '';
  private ownTextContent = '';
  value = '';
  placeholder = '';
  title = '';
  type = '';
  name = '';
  id = '';
  hidden = false;
  disabled = false;
  selected = false;
  open = false;
  inert = false;
  checked = false;
  scrollHeight = 24;
  scrollTop = 0;
  clientWidth = 900;
  offsetWidth = 344;
  offsetHeight = 600;

  constructor(
    readonly tagName: string,
    private readonly ownerDocument: FakeDocument,
  ) {}

  get options() {
    return this.children.filter((child) => child.tagName === 'OPTION');
  }

  get textContent() {
    return this.ownTextContent + this.children.map((child) => child.textContent).join('');
  }

  set textContent(value: string) {
    this.ownTextContent = value;
  }

  get selectedOptions() {
    return this.options.filter((option) => option.selected);
  }

  get classList() {
    return {
      toggle: (name: string, force?: boolean) => {
        const names = new Set(this.className.split(/\s+/u).filter(Boolean));
        const enabled = force ?? !names.has(name);
        if (enabled) names.add(name);
        else names.delete(name);
        this.className = [...names].join(' ');
        return enabled;
      },
      contains: (name: string) => this.className.split(/\s+/u).includes(name),
    };
  }

  append(...nodes: FakeNode[]) {
    for (const node of nodes.flat()) {
      node.parent = this;
      this.children.push(node);
    }
  }

  after(node: FakeNode) {
    const parent = this.parent;
    if (parent === null) return;
    node.remove();
    node.parent = parent;
    parent.children.splice(parent.children.indexOf(this) + 1, 0, node);
  }

  replaceChildren(...nodes: FakeNode[]) {
    for (const child of this.children) child.parent = null;
    this.children.length = 0;
    this.append(...nodes);
  }

  remove() {
    if (this.parent === null) return;
    this.parent.children.splice(this.parent.children.indexOf(this), 1);
    this.parent = null;
  }

  addEventListener(type: string, listener: unknown) {
    if (typeof listener !== 'function') return;
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener as Listener]);
  }

  dispatchEvent(eventOrType: FakeEvent | string) {
    const event: FakeEvent = typeof eventOrType === 'string'
      ? { type: eventOrType, target: this, preventDefault: () => {} }
      : eventOrType;
    for (const listener of this.listeners.get(event.type) ?? []) listener(event);
    return true;
  }

  requestSubmit() {
    this.dispatchEvent({ type: 'submit', target: this, preventDefault: () => {} });
  }

  focus() {
    if (!this.disabled && this.ownerDocument.body.contains(this)) {
      this.ownerDocument.activeElement = this;
    }
  }

  contains(target: unknown): boolean {
    return target === this || this.children.some((child) => child.contains(target));
  }

  setAttribute(name: string, value: string) {
    this.attributes[name] = value;
    if (name === 'id') this.id = value;
    if (name === 'class') this.className = value;
    if (name.startsWith('data-')) {
      const key = name.slice(5).replace(/-([a-z])/gu, (_match, character: string) => character.toUpperCase());
      this.dataset[key] = value;
    }
  }

  removeAttribute(name: string) {
    delete this.attributes[name];
  }

  getAttribute(name: string) {
    return this.attributes[name] ?? null;
  }

  matches(selector: string): boolean {
    if (selector.includes(',')) return selector.split(',').some((part) => this.matches(part.trim()));
    const dataAttribute = selector.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/u);
    if (dataAttribute !== null) {
      const name = dataAttribute[1]!;
      const expected = dataAttribute[2];
      const actual = name.startsWith('data-')
        ? this.dataset[name.slice(5).replace(/-([a-z])/gu, (_match, character: string) => character.toUpperCase())]
        : this.attributes[name];
      return actual !== undefined && (expected === undefined || actual === expected);
    }
    const id = selector.match(/^#([\w-]+)$/u);
    if (id !== null) return this.id === id[1];
    const classMatch = selector.match(/^(?:([a-z]+))?\.([\w-]+)$/iu);
    if (classMatch !== null) {
      return (classMatch[1] === undefined || this.tagName === classMatch[1].toUpperCase())
        && this.classList.contains(classMatch[2]!);
    }
    return selector === this.tagName.toLowerCase();
  }

  querySelectorAll(selector: string): FakeNode[] {
    return this.children.flatMap((child) => [
      ...(child.matches(selector) ? [child] : []),
      ...child.querySelectorAll(selector),
    ]);
  }

  querySelector(selector: string) {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  showModal() {
    this.open = true;
  }

  close() {
    this.open = false;
    this.dispatchEvent({ type: 'close', target: this, preventDefault: () => {} });
  }

  getBoundingClientRect() {
    return { left: 0, top: 0, right: 900, bottom: 600, width: 900, height: 600 };
  }
}

class FakeDocument {
  readonly body = new FakeNode('BODY', this);
  readonly documentElement = new FakeNode('HTML', this);
  readonly nodes = new Map<string, FakeNode>();
  readonly listeners = new Map<string, Listener[]>();
  activeElement: FakeNode | null = null;
  visibilityState = 'visible';

  addElement(selector: string, node: FakeNode) {
    this.nodes.set(selector, node);
    this.body.append(node);
    return node;
  }

  createElement(tagName: string) {
    return new FakeNode(tagName.toUpperCase(), this);
  }

  createElementNS(_namespace: string, tagName: string) {
    return this.createElement(tagName);
  }

  createTextNode(text: string) {
    const node = this.createElement('#text');
    node.textContent = text;
    return node;
  }

  querySelector(selector: string) {
    if (selector === '#execution-context > summary') return this.nodes.get('#execution-context-summary') ?? null;
    return this.nodes.get(selector) ?? this.body.querySelector(selector);
  }

  querySelectorAll(selector: string) {
    return this.body.querySelectorAll(selector);
  }

  addEventListener(type: string, listener: unknown) {
    if (typeof listener !== 'function') return;
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener as Listener]);
  }

  dispatchEvent(event: FakeEvent) {
    for (const listener of this.listeners.get(event.type) ?? []) listener(event);
    return true;
  }
}

interface RequestRecord {
  readonly path: string;
  readonly options?: RequestInit;
}

const harness = vi.hoisted(() => ({
  executionViewOptions: undefined as Record<string, unknown> | undefined,
}));

vi.mock('../../web-ui/public/execution-view.js', () => ({
  createExecutionView: (options: Record<string, unknown>) => {
    harness.executionViewOptions = options;
    return {
      prepareRunSelection: vi.fn(),
      refreshLocale: vi.fn(),
      renderDetail: vi.fn(),
      renderPlaceholder: vi.fn(),
      renderTaskList: vi.fn(),
      setLiveState: vi.fn(),
    };
  },
}));

vi.mock('../../web-ui/public/live-stream.js', () => ({
  subscribeRun: vi.fn(() => () => {}),
  subscribeTasks: vi.fn(() => () => {}),
}));

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    body: null,
  };
}

function streamResponse(reply: unknown) {
  const payload = new TextEncoder().encode(`${JSON.stringify({ type: 'reply', reply })}\n`);
  let read = false;
  return {
    ok: true,
    status: 200,
    json: async () => null,
    body: {
      getReader: () => ({
        read: async () => {
          if (read) return { done: true, value: undefined };
          read = true;
          return { done: false, value: payload };
        },
      }),
    },
  };
}

const assistantMarkdown = [
  '# 見出し',
  '',
  '- 箇条書き',
  '- 二つ目',
  '',
  '1. 番号付き',
  '2. 二つ目',
  '',
  '**Bold**text と `インライン` と [リンク](https://example.com)',
  '続き',
  '',
  '```js',
  'const value = 1;',
  '```',
].join('\n');

const fencedCodeCases = [
  ['言語名付き', '```js\n# 見出し\n- 項目\n**太字**\n```'],
  ['言語名なし', '```\n# 見出し\n- 項目\n**太字**\n```'],
  ['閉じられていない', '```\n# 見出し\n- 項目\n**太字**'],
] as const;

const literalMessage = '# 通知\n**原文**\n- 項目\n次の行';

const BROWSER_CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const BROWSER_EXECUTABLE_CANDIDATES = [
  BROWSER_CHROME_PATH,
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
] as const;
const BROWSER_LITERAL_USER_MESSAGE = '# user\n**raw**\n- item\nnext line';
const BROWSER_LITERAL_SYSTEM_MESSAGE = '# system\n**raw**\n- item\nnext line';
const BROWSER_LITERAL_RETRY_MESSAGE = [
  '# retry',
  '**raw**',
  '- item',
  'next line with a deliberately long unbroken token: retry-instruction-wrap-check-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
].join('\n');
const BROWSER_ASSISTANT_MARKDOWN = '# assistant\n\n**rendered**\nsecond line';

interface BrowserLiteralRange {
  setStart(node: object, offset: number): void;
  setEnd(node: object, offset: number): void;
  getBoundingClientRect(): { readonly top: number };
}

interface BrowserLiteralElement {
  readonly textContent: string | null;
  readonly firstChild: object | null;
  readonly ownerDocument: {
    readonly defaultView: {
      getComputedStyle(node: BrowserLiteralElement): {
        readonly whiteSpace: string;
        readonly overflowWrap: string;
      };
    } | null;
    createRange(): BrowserLiteralRange;
  };
}

interface BrowserLiteralObservation {
  readonly textContent: string;
  readonly whiteSpace: string;
  readonly overflowWrap: string;
  readonly lineTops: readonly number[];
}

function readBrowserWhiteSpace(node: unknown): string {
  const element = node as BrowserLiteralElement;
  const defaultView = element.ownerDocument.defaultView;
  if (defaultView === null) throw new Error('Markdown paragraph has no measurable document');
  return defaultView.getComputedStyle(element).whiteSpace;
}

function measureBrowserLiteralParagraph(node: unknown): BrowserLiteralObservation {
  const element = node as BrowserLiteralElement;
  const text = element.textContent;
  const textNode = element.firstChild;
  const defaultView = element.ownerDocument.defaultView;
  if (text === null || textNode === null || defaultView === null) {
    throw new Error('Literal paragraph has no measurable text node');
  }
  const style = defaultView.getComputedStyle(element);
  const lineTops: number[] = [];
  let offset = 0;
  for (const line of text.split('\n')) {
    const range = element.ownerDocument.createRange();
    range.setStart(textNode, offset);
    range.setEnd(textNode, offset + line.length);
    lineTops.push(Math.round(range.getBoundingClientRect().top));
    offset += line.length + 1;
  }
  return {
    textContent: text,
    whiteSpace: style.whiteSpace,
    overflowWrap: style.overflowWrap,
    lineTops,
  };
}

function browserExecutablePath(): string | undefined {
  const configuredPath = process.env.TAKT_BROWSER_EXECUTABLE_PATH;
  if (configuredPath !== undefined) return configuredPath;
  const hostBrowser = BROWSER_EXECUTABLE_CANDIDATES.find((path) => existsSync(path));
  if (hostBrowser !== undefined) return hostBrowser;
  const bundledPath = chromium.executablePath();
  return existsSync(bundledPath) ? bundledPath : undefined;
}

async function pauseBrowserClock(page: Page): Promise<void> {
  const start = Date.parse('2026-12-09T00:00:00Z');
  await page.clock.install({ time: start });
  await page.clock.pauseAt(start + 60_000);
}

function workflowPicker(page: Page) {
  return page.getByRole('button', { name: /^.+ \/ .+ を選択$/u });
}

async function clickDialogBackdrop(page: Page, dialog: Locator): Promise<void> {
  await dialog.waitFor();
  const bounds = (await dialog.boundingBox())!;
  await page.mouse.click(bounds.x - 8, bounds.y + 20);
}

async function closeBrowserFixture(
  page: Page | undefined,
  server: Awaited<ReturnType<typeof createWebUiServer>> | undefined,
): Promise<void> {
  await page?.close();
  if (server?.listening === true) {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error === undefined ? resolve() : reject(error));
    });
  }
}

function createDocument() {
  const document = new FakeDocument();
  const selectors = [
    '#connection-status', '#category', '#chat-form', '#chat-go-button', '#chat-setup-button',
    '#chat-collapse-button', '#chat-surface', '#chat-surface-description', '#chat-surface-label',
    '#chat-task-action-context', '#chat-task-action-options', '#chat-title', '#chat-message',
    '#chat-mode', '#chat-new-button', '#chat-send-button', '#chat-session-meta',
    '#chat-message-status', '#chat-thinking', '#chat-thinking-content', '#chat-thinking-label',
    '#chat-voice-button', '#chat-voice-status',
    '#chat-thinking-state', '#chat-transcript', '#directory-cancel-button', '#directory-close-button',
    '#directory-current-path', '#directory-dialog', '#directory-go-button', '#directory-list',
    '#directory-message', '#directory-native-picker-button', '#directory-parent-button',
    '#directory-picker-button', '#directory-select-button', '#execution-context',
    '#execution-context-summary', '#language-toggle', '#new-task-button', '#viewer-nav',
    '#viewer-screen', '#mobile-task-list-button', '#mobile-inspector-button', '#task-count',
    '#task-sidebar-toggle',
    '#project', '#project-help', '#refresh-button', '#run-detail', '#run-inspector',
    '#inspector-resizer', '#run-status-live', '#run-list', '#run-list-empty', '#run-warning',
    '#watch-button', '#workflow',
  ];
  for (const selector of selectors) document.addElement(selector, document.createElement(
    selector === '#chat-form' ? 'form' : selector === '#chat-message' ? 'textarea' : 'div',
  ));
  const summaryDialog = document.addElement('#project-summaries', document.createElement('dialog'));
  for (const [selector, tag] of [
    ['#project-summaries-status', 'p'], ['#project-summaries-list', 'ul'],
    ['#project-summary-status', 'p'], ['#project-summary-page', 'iframe'], ['#project-summaries-more', 'button'],
  ] as const) {
    const node = document.addElement(selector, document.createElement(tag));
    node.remove();
    summaryDialog.append(node);
  }
  document.addElement('#open-project-summaries', document.createElement('button'));
  document.addElement('.task-sidebar', document.createElement('aside'));
  const summary = document.nodes.get('#execution-context-summary');
  const context = document.nodes.get('#execution-context');
  if (summary !== undefined && context !== undefined) context.append(summary);
  const chatMode = document.nodes.get('#chat-mode');
  if (chatMode !== undefined) {
    const option = document.createElement('option');
    option.value = 'assistant';
    option.selected = true;
    chatMode.append(option);
  }
  const viewerScreen = document.nodes.get('#viewer-screen');
  if (viewerScreen !== undefined) viewerScreen.style.getPropertyValue = (property: string) => {
    if (property === '--sidebar-width') return '292px';
    if (property === '--inspector-resizer-width') return '8px';
    if (property === '--inspector-min-width') return '280px';
    return '';
  };
  const taskSidebar = document.nodes.get('.task-sidebar');
  if (taskSidebar !== undefined) taskSidebar.style.getPropertyValue = () => '292px';
  return document;
}

function flush() {
  return new Promise<void>((resolve) => setTimeout(resolve, 0));
}

function deferResponse() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

function waitForSettingsModelRequest(page: Page, message: string) {
  return page.waitForRequest((request) => {
    if (new URL(request.url()).pathname !== '/api/settings/chat') return false;
    const body = request.postDataJSON();
    return body?.message === message && body.historyToProtect === undefined;
  });
}

async function settingsTranscriptTurns(log: Locator) {
  const turns = await log.locator('[data-role]').all();
  return Promise.all(turns.map(async (turn) => ({
    role: await turn.getAttribute('data-role'), text: (await turn.innerText()).trim(),
  })));
}

function retryChatSession() {
  return {
    id: 'retry-session',
    workflow: 'default',
    mode: 'assistant',
    intro: '',
    provider: 'mock',
    taskAction: {
      sessionId: 'retry-session',
      taskId: 'task-1',
      action: 'retry',
      generation: 1,
      retryStartOptions: {
        defaultId: 'restart:plan',
        options: [{ id: 'restart:plan', label: 'plan', path: '"default" > "plan"', selectable: true }],
      },
    },
  } satisfies WebChatSessionDescription;
}

describe('Web UI Retry 本番 DOM 経路', () => {
  let nextSummaryPage: Promise<void> | undefined;
  let workflowCatalogGate: Promise<void> | undefined;
  let summaryProjectAvailable: boolean;
  const summaryWorkflowCatalog: WebWorkflowCatalog = {
    categories: [{ id: 'default', label: 'Default', workflows: [{ id: 'default', description: 'Summary verification', source: 'builtin' }] }],
    warnings: [],
  };
  const requests: RequestRecord[] = [];
  let document: FakeDocument;
  let messageRequests = 0;
  let goRequests = 0;
  let cancelRequests = 0;
  let failNextQueueRequest = false;
  let continueRequestGate: Promise<void> | undefined;
  let cancelRequestGate: Promise<void> | undefined;
  let nextAssistantReply = assistantMarkdown;
  let retrySession: WebChatSessionDescription;
  const task = {
    projectId: 'project-1',
    taskId: 'task-1',
    task: 'original order',
    status: 'failed',
    workflow: 'default',
    runs: [],
  };

  async function startRetry() {
    const options = harness.executionViewOptions;
    if (options === undefined) throw new Error('execution view was not initialized');
    const button = document.createElement('button');
    const onAction = options.onAction as (targetTask: typeof task, action: string, button: FakeNode) => void;
    onAction(task, 'retry', button);
    await flush();
  }

  beforeEach(async () => {
    vi.resetModules();
    nextSummaryPage = undefined;
    workflowCatalogGate = undefined;
    summaryProjectAvailable = false;
    requests.length = 0;
    messageRequests = 0;
    goRequests = 0;
    cancelRequests = 0;
    failNextQueueRequest = false;
    continueRequestGate = undefined;
    cancelRequestGate = undefined;
    nextAssistantReply = assistantMarkdown;
    retrySession = retryChatSession();
    document = createDocument();
    const window = {
      addEventListener: vi.fn(),
      clearTimeout,
      innerWidth: 1200,
      matchMedia: () => ({ matches: true }),
      setTimeout,
    };
    vi.stubGlobal('document', document);
    vi.stubGlobal('window', window);
    vi.stubGlobal('getComputedStyle', () => ({
      minHeight: '24px',
      maxHeight: '320px',
      getPropertyValue: (property: string) => property === '--inspector-min-width' ? '280px' : '',
    }));
    vi.stubGlobal('requestAnimationFrame', (callback: (time: number) => void) => callback(0));
    vi.stubGlobal('fetch', async (input: string | URL | Request, options?: RequestInit) => {
      const path = String(input);
      requests.push({ path, options });
      if (path === '/api/session') {
        return jsonResponse({ token: 'web-token', capabilities: { nativeDirectoryPicker: false } });
      }
      if (path === '/api/summaries?project=project-1') {
        return jsonResponse({ pages: [{ key: 'first', title: 'First summary' }], next: 'first' });
      }
      if (path === '/api/summaries?project=project-1&after=first') {
        await nextSummaryPage;
        return jsonResponse({ pages: [{ key: 'second', title: 'Second summary' }], next: null });
      }
      if (path === '/api/summaries?project=project-1&key=first') return jsonResponse({ error: 'Unavailable' }, 503);
      if (path === '/api/projects') return jsonResponse({
        projects: summaryProjectAvailable ? [{ id: 'project-1', displayName: 'Project', projectDirectory: '/project', available: true }] : [],
        warnings: [],
      });
      if (path === '/api/workflows?project=project-1') {
        await workflowCatalogGate;
        return jsonResponse(summaryWorkflowCatalog);
      }
      if (path === '/api/tasks') {
        return jsonResponse({ tasks: [task], warnings: [] });
      }
      if (path === '/api/tasks/task-1/actions/retry') {
        const body = JSON.parse(String(options?.body ?? '{}')) as { input?: string };
        if (body.input === undefined) {
          return jsonResponse({
            status: 'conversation',
            taskStatus: 'failed',
            chatSession: retrySession,
          });
        }
        if (failNextQueueRequest) {
          failNextQueueRequest = false;
          return jsonResponse({ error: 'queue failed' }, 500);
        }
        return jsonResponse({ status: 'accepted', taskStatus: 'pending' });
      }
      if (path === '/api/chat/sessions/retry-session/messages') {
        messageRequests += 1;
        const body = JSON.parse(String(options?.body ?? '{}')) as { text?: string };
        if (body.text === '/retry' || body.text === '/replay') {
          return streamResponse({ kind: 'assistant_response', content: `${body.text} handled in chat` });
        }
        if (body.text === '/system') {
          return streamResponse({ kind: 'error', message: literalMessage });
        }
        if (body.text === '/markdown' || body.text === '/code' || body.text === '/inline-code') {
          return streamResponse({ kind: 'assistant_response', content: nextAssistantReply });
        }
        if (body.text !== '/go') {
          return streamResponse({ kind: 'assistant_response', content: 'additional response' });
        }
        goRequests += 1;
        const task = goRequests === 1 ? 'updated order' : 'updated order again';
        return streamResponse({
          kind: 'task_instruction',
          task,
          taskAction: { sessionId: 'retry-session', taskId: 'task-1', action: 'retry' },
          taskActionOptionId: 'restart:plan',
        });
      }
      if (path === '/api/chat/sessions/retry-session/restart') return jsonResponse(retrySession);
      if (path === '/api/chat/sessions/retry-session/continue') {
        if (continueRequestGate !== undefined) await continueRequestGate;
        return jsonResponse({ status: 'continued' });
      }
      if (path === '/api/chat/sessions/retry-session/cancel') {
        cancelRequests += 1;
        if (cancelRequestGate !== undefined) await cancelRequestGate;
        return cancelRequests === 1
          ? jsonResponse({ error: 'cancel failed' }, 409)
          : jsonResponse({ status: 'cancelled' });
      }
      throw new Error(`Unexpected Web UI request: ${path}`);
    });
    await import('../../web-ui/public/app.js');
    await flush();
  });

  async function submitChat(text: string) {
    const message = document.nodes.get('#chat-message');
    const form = document.nodes.get('#chat-form');
    if (message === undefined || form === undefined) {
      throw new Error('Chat DOM elements were not initialized');
    }
    message.value = text;
    form.requestSubmit();
    await flush();
  }

  function chatTranscript() {
    const transcript = document.nodes.get('#chat-transcript');
    if (transcript === undefined) throw new Error('Chat transcript was not initialized');
    return transcript;
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('loads summary pages only when requested and appends the next page', async () => {
    const project = document.nodes.get('#project')!;
    const workspace = document.nodes.get('#execution-context')!;
    summaryProjectAvailable = true;
    document.nodes.get('#refresh-button')!.dispatchEvent('click');
    await flush();
    expect(project.options.map(({ value }) => value)).toContain('project-1');
    document.nodes.get('#new-task-button')!.dispatchEvent('click');
    expect(document.nodes.get('#chat-surface')?.dataset.transition).toBe('entered');
    expect(workspace.open).toBe(true);
    const catalog = deferResponse();
    workflowCatalogGate = catalog.promise;
    project.value = 'project-1';
    project.dispatchEvent('change');
    expect(document.nodes.get('#workflow')?.disabled).toBe(true);
    catalog.release();
    await flush();
    expect(document.nodes.get('#workflow')).toMatchObject({ value: 'default', disabled: false });
    expect(workspace.open).toBe(true);
    expect(requests.some(({ path }) => path.startsWith('/api/summaries?'))).toBe(false);
    const list = document.nodes.get('#project-summaries-list')!;
    const more = document.nodes.get('#project-summaries-more')!;

    document.nodes.get('#open-project-summaries')!.dispatchEvent('click');
    await flush();
    expect(list.children.map((item) => item.textContent)).toEqual(['First summary']);
    expect(more.hidden).toBe(false);
    expect(requests.some(({ path }) => path.includes('&after='))).toBe(false);

    more.dispatchEvent('click');
    await flush();
    expect(list.children.map((item) => item.textContent)).toEqual(['First summary', 'Second summary']);
    expect(more.hidden).toBe(true);
  });

  it('keeps a summary detail error after the pending next page arrives', async () => {
    document.nodes.get('#project')!.value = 'project-1';
    const list = document.nodes.get('#project-summaries-list')!;
    const dialog = document.nodes.get('#project-summaries')!;
    let resolvePage!: () => void;
    nextSummaryPage = new Promise<void>((resolve) => { resolvePage = resolve; });

    document.nodes.get('#open-project-summaries')!.dispatchEvent('click');
    await flush();
    document.nodes.get('#project-summaries-more')!.dispatchEvent('click');
    list.children[0]!.querySelector('button')!.dispatchEvent('click');
    await flush();
    expect(dialog.textContent).toMatch(/成果のまとめを読み込めませんでした|Could not load the result summary/u);

    resolvePage();
    await flush();
    expect(list.children.map((item) => item.textContent)).toEqual(['First summary', 'Second summary']);
    expect(dialog.textContent).toMatch(/成果のまとめを読み込めませんでした|Could not load the result summary/u);
  });

  it('leaves the task surface open when Escape dismisses the summary dialog', async () => {
    await startRetry();
    const dialog = document.nodes.get('#project-summaries')!;
    const escape = { type: 'keydown', key: 'Escape', target: dialog, preventDefault: vi.fn() };

    dialog.showModal();
    document.dispatchEvent(escape);
    expect(escape.preventDefault).not.toHaveBeenCalled();
    dialog.close();
    expect(document.nodes.get('#chat-surface')?.inert).toBe(false);

    document.dispatchEvent(escape);
    expect(escape.preventDefault).toHaveBeenCalledOnce();
  });

  it('renders the full Resume label and description in the retry option while preserving plain options', async () => {
    const label = 'Resume failed position: review';
    const description = 'takt-default > develop → development-core > peer-review → peer-review > initial-reviewers → takt-development-review > review';
    retrySession = {
      ...retryChatSession(),
      taskAction: {
        ...retryChatSession().taskAction,
        retryStartOptions: {
          defaultId: 'resume-checkpoint',
          options: [
            { id: 'resume-checkpoint', label, path: description, description, selectable: true },
            { id: 'restart:plan', label: 'plan', path: '"default" > "plan"', selectable: true },
          ],
        },
      },
    };

    await startRetry();

    const select = document.nodes.get('#chat-task-action-options')?.querySelector('select');
    if (select === undefined || select === null) throw new Error('Retry option select was not rendered');
    const resume = select.options.find((option) => option.value === 'resume-checkpoint');
    const plan = select.options.find((option) => option.value === 'restart:plan');
    expect(resume?.textContent).toContain(label);
    expect(resume?.textContent).toContain(description);
    expect(resume?.selected).toBe(true);
    expect(plan?.textContent).toBe('plan');
  });

  it('renders assistant responses with the existing Markdown elements', async () => {
    await startRetry();
    await submitChat('/markdown');

    const entry = chatTranscript().querySelector('article.chat-entry-assistant');
    if (entry === null) throw new Error('Assistant chat entry was not rendered');
    const markdown = entry.querySelector('.markdown-view');
    if (markdown === null) throw new Error('Assistant Markdown view was not rendered');

    expect(markdown.querySelector('h1')?.textContent).toBe('見出し');
    expect(markdown.querySelector('ul')?.querySelectorAll('li').map((item) => item.textContent))
      .toEqual(['箇条書き', '二つ目']);
    expect(markdown.querySelector('ol')?.querySelectorAll('li').map((item) => item.textContent))
      .toEqual(['番号付き', '二つ目']);
    expect(markdown.querySelector('strong')?.textContent).toBe('Bold');
    expect(markdown.querySelectorAll('code')[0]?.textContent).toBe('インライン');
    const link = markdown.querySelector('a');
    if (link === null) throw new Error('Markdown link was not rendered');
    expect(link.textContent).toBe('リンク');
    expect(Reflect.get(link, 'href')).toBe('https://example.com');
    expect(markdown.querySelector('p')?.textContent).toBe('Boldtext と インライン と リンク 続き');
    expect(markdown.querySelector('pre')?.querySelector('code')?.textContent)
      .toBe('const value = 1;');
  });

  it.each(fencedCodeCases)('keeps Markdown syntax inside %s fenced code', async (_caseName, source) => {
    nextAssistantReply = source;
    await startRetry();
    await submitChat('/code');

    const entry = chatTranscript().querySelector('article.chat-entry-assistant');
    if (entry === null) throw new Error('Assistant chat entry was not rendered');
    const markdown = entry.querySelector('.markdown-view');
    if (markdown === null) throw new Error('Assistant Markdown view was not rendered');

    expect(markdown.querySelectorAll('h1')).toHaveLength(0);
    expect(markdown.querySelectorAll('ul')).toHaveLength(0);
    expect(markdown.querySelectorAll('strong')).toHaveLength(0);
    expect(markdown.querySelector('pre')?.querySelector('code')?.textContent)
      .toBe('# 見出し\n- 項目\n**太字**');
  });

  it('keeps emphasis syntax inside inline code as code text', async () => {
    nextAssistantReply = '`**太字**`';
    await startRetry();
    await submitChat('/inline-code');

    const entry = chatTranscript().querySelector('article.chat-entry-assistant');
    if (entry === null) throw new Error('Assistant chat entry was not rendered');
    const markdown = entry.querySelector('.markdown-view');
    if (markdown === null) throw new Error('Assistant Markdown view was not rendered');

    expect(markdown.querySelectorAll('strong')).toHaveLength(0);
    expect(markdown.querySelector('code')?.textContent).toBe('**太字**');
  });

  it('keeps Markdown syntax and line breaks literal for user messages', async () => {
    await startRetry();
    await submitChat(literalMessage);

    const entry = chatTranscript().querySelector('article.chat-entry-user');
    if (entry === null) throw new Error('User chat entry was not rendered');
    expect(entry.querySelector('.markdown-view')).toBeNull();
    expect(entry.querySelector('p')?.textContent).toBe(literalMessage);
    expect(entry.querySelectorAll('h1')).toHaveLength(0);
    expect(entry.querySelectorAll('strong')).toHaveLength(0);
    expect(entry.querySelectorAll('ul')).toHaveLength(0);
  });

  it('keeps Markdown syntax and line breaks literal for system messages', async () => {
    await startRetry();
    await submitChat('/system');

    const entries = chatTranscript().querySelectorAll('article.chat-entry-system');
    const entry = entries.at(-1);
    if (entry === undefined) throw new Error('System chat entry was not rendered');
    expect(entry.querySelector('.markdown-view')).toBeNull();
    expect(entry.querySelector('p')?.textContent).toBe(literalMessage);
    expect(entry.querySelectorAll('h1')).toHaveLength(0);
    expect(entry.querySelectorAll('strong')).toHaveLength(0);
    expect(entry.querySelectorAll('ul')).toHaveLength(0);
  });

  // The shared setup clears TAKT_* variables before each test.
  const executablePath = browserExecutablePath();
  const browserRegressionTest = process.env.CI === undefined
    ? it.skipIf(executablePath === undefined)
    : it;

  let browser: Browser | undefined;
  let browserServer: BrowserServer | undefined;

  async function getBrowser(): Promise<Browser> {
    if (browser === undefined) {
      if (executablePath === undefined) throw new Error('A Chrome or Playwright browser executable is required for this regression test');
      const launched = await chromium.launchServer({ executablePath, headless: true, host: '127.0.0.1' });
      try {
        browser = await chromium.connect(launched.wsEndpoint());
        browserServer = launched;
      } catch (error) {
        await launched.kill();
        throw error;
      }
    }
    return browser;
  }

  async function openBrowserPage(options?: Parameters<Browser['newPage']>[0]): Promise<Page> {
    return (await getBrowser()).newPage(options);
  }

  afterAll(async () => {
    // Pages are closed by their fixtures. Reap the test-owned process without waiting for Chromium's graceful shutdown.
    await browserServer?.kill();
  });

  browserRegressionTest.each(['Viewer', 'Director'] as const)('opens saved summary media from %s', async (surface) => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-summary-'));
    const summaryTitle = 'Saved verification';
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let page: Page | undefined;
    try {
      const projectDirectory = join(directory, 'project');
      const summaries = join(projectDirectory, '.takt', 'summaries');
      mkdirSync(summaries, { recursive: true });
      const globalConfigDirectory = join(directory, 'config');
      const project = await registerProject({ globalConfigDirectory, projectDirectory, command: 'ui' });
      const key = summaryKey('run', 'browser-summary');
      const html = summaryBrowserFixture();
      writeFileSync(join(summaries, `${key}.html`), html);
      writeFileSync(join(summaries, `${key}.json`), JSON.stringify({ title: summaryTitle }));

      server = await createWebUiServer({
        globalConfigDirectory,
        launch: async () => { throw new Error('Unexpected task launch'); },
        getWorkflowCatalog: () => summaryWorkflowCatalog,
      });
      const origin = await listenWebUiServer(server, 0);
      page = await openBrowserPage({ viewport: { width: 1280, height: 800 } });
      page.setDefaultTimeout(7_000);
      if (surface === 'Viewer') {
        await verifySummaryWithBrowser(page, origin, '/viewer', async (viewer) => {
          await viewer.locator(`#project option[value="${project.id}"]`).waitFor({ state: 'attached' });
          await viewer.locator('#new-task-button').click();
          const workspace = viewer.locator('#chat-surface[data-transition="entered"] #execution-context[open]');
          await workspace.locator('#project').selectOption(project.id);
          await workspace.locator('#workflow:enabled option[value="default"]').waitFor({ state: 'attached' });
          await workspace.locator('#open-project-summaries').click();
          await viewer.getByRole('button', { name: summaryTitle, exact: true }).click();
        }, '#project-summary-page');
      } else {
        const manager = { id: `manager-${'a'.repeat(64)}`, name: 'Project Manager', repositories: [{ id: project.id, name: 'Project' }] };
        const goal: Goal = { id: 'b'.repeat(64), goalId: randomUUID(), title: summaryTitle, objective: summaryTitle,
          managerId: manager.id, repository: 'Project', repositoryId: project.id, acceptanceCriteriaVersion: 1,
          lane: 'work', executionStatus: 'active' };
        const state: DashboardState = { inventory: { managers: [manager], goals: [goal], inquiries: [],
          running: false, incomplete: false } };
        await page.route(/\/api\/director\/state(?:\?|$)/u, (route) => route.fulfill({ json: state }));
        await page.route(/\/api\/director\/goal-specifications\?/u, (route) => route.fulfill({ json: { hasSummary: true } }));
        await page.route(/\/api\/director\/goal-summary\?/u, (route) =>
          route.fulfill({ json: readSummaryPresentation(Buffer.from(html)) }));
        await verifySummaryWithBrowser(page, origin, '/director', async (director) => {
          await director.getByRole('button', { name: 'Goals', exact: true }).click();
          await director.locator('#sidebar-goals .drawer-card button').filter({ hasText: summaryTitle }).click();
          await director.locator('#goal-popup summary').filter({ hasText: '成果のまとめ' }).click();
        }, '#goal-popup iframe');
      }
    } finally {
      await closeBrowserFixture(page, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('confirms a context reset for the displayed conversation without submitting its draft', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-clear-context-'));
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage({ viewport: { width: 1280, height: 800 } });
      openedPage = page;
      page.setDefaultTimeout(7000);
      const manager = { id: `manager-${'a'.repeat(64)}`, name: 'Workspace', repositories: [{ id: 'repo', name: 'Project' }] };
      const commands: unknown[] = [];
      let loading = true;
      await page.route(/\/api\/director\/state(?:\?|$)/u, (route) => {
        const target = new URL(route.request().url()).searchParams.get('target');
        const state: DashboardState = {
          webOperationIds: true,
          inventory: { managers: [manager], goals: [], inquiries: [], incomplete: false, running: false },
          conversation: { messages: [], next: null, incomplete: false, running: false, proposals: [],
            conversationModel: loading ? 'loading' : { provider: 'mock', model: target === manager.id ? 'manager-model' : 'director-model' } },
        };
        loading = false;
        return route.fulfill({ json: state });
      });
      await page.route('**/api/director/commands', (route) => {
        commands.push(route.request().postDataJSON());
        if (commands.length === 1) return route.fulfill({ status: 409, json: { error: 'Conversation busy' } });
        return route.fulfill({ status: 202, json: { operationId: randomUUID() } });
      });
      await page.goto(origin);
      const clear = page.getByRole('button', { name: 'コンテキストをクリア', exact: true });
      const model = page.getByText('モデル · mock · director-model', { exact: true });
      await model.waitFor();
      const title = (await page.getByRole('heading', { name: 'Director', exact: true }).boundingBox())!;
      const label = (await model.boundingBox())!;
      const button = (await clear.boundingBox())!;
      expect(label.x).toBeGreaterThan(title.x + title.width);
      expect(button.x).toBeGreaterThan(label.x + label.width);
      expect(label.y + label.height / 2).toBeCloseTo(title.y + title.height / 2, 0);
      expect(button.y + button.height / 2).toBeCloseTo(title.y + title.height / 2, 0);
      page.once('dialog', (dialog) => dialog.dismiss());
      await clear.click();
      expect(commands).toEqual([]);

      await page.getByRole('button', { name: 'Manager | Workspace', exact: true }).click();
      await page.getByText('モデル · mock · manager-model', { exact: true }).waitFor();
      const input = page.getByRole('textbox', { name: 'メッセージ', exact: true });
      await input.fill('unsent draft');
      page.once('dialog', (dialog) => dialog.accept());
      await clear.click();
      await page.getByText('Conversation busy', { exact: true }).waitFor();
      expect(await input.inputValue()).toBe('unsent draft');
      page.once('dialog', (dialog) => dialog.accept());
      await clear.click();
      await page.getByText('Conversation busy', { exact: true }).waitFor({ state: 'hidden' });
      await vi.waitFor(() => expect(commands).toHaveLength(2));
      expect(commands[1]).toEqual({ kind: 'message', text: '/clear', target: manager.id, clientOperationId: expect.any(String) });
      await vi.waitFor(async () => expect(await clear.isEnabled()).toBe(true));
      expect(await input.inputValue()).toBe('unsent draft');
    } finally {
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('resizes the chat input from its top edge', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-composer-resize-'));
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage({ viewport: { width: 390, height: 800 }, isMobile: true, hasTouch: true });
      openedPage = page;
      page.setDefaultTimeout(10_000);
      const manager = { id: `manager-${'a'.repeat(64)}`, name: 'Workspace', repositories: [{ id: 'repo', name: 'Project' }] };
      const goalTitle = 'Resize the Board conversation';
      const goal: Goal = { id: 'a'.repeat(64), goalId: 'resize', title: goalTitle, objective: 'Test the short composer',
        managerId: manager.id, lane: 'work', repository: 'Project', repositoryId: 'repo', executionStatus: 'active' };
      await page.route(/\/api\/director\/state(?:\?|$)/u, (route) => {
        const state: DashboardState = {
          inventory: { managers: [manager], goals: [goal], inquiries: [], incomplete: false, running: false },
          conversation: { messages: [], next: null, incomplete: false, running: false, proposals: [] },
        };
        return route.fulfill({ json: state });
      });
      await page.goto(origin);
      const handle = page.getByRole('button', { name: '入力欄の高さを調整（上下キー）', exact: true });
      const input = page.getByRole('textbox', { name: 'メッセージ', exact: true });
      await handle.waitFor();
      const grip = (await handle.boundingBox())!;
      const composer = (await page.locator('#composer').boundingBox())!;
      const initial = (await input.boundingBox())!;
      expect(grip.y).toBeCloseTo(composer.y + 1, 0);
      expect(grip.x + grip.width / 2).toBeCloseTo(composer.x + composer.width / 2, 0);
      expect(grip.height).toBeGreaterThanOrEqual(24);
      expect(grip.y + grip.height).toBeLessThanOrEqual(initial.y);
      const send = (await page.getByRole('button', { name: '送信', exact: true }).boundingBox())!;
      expect(grip.y + grip.height).toBeLessThan(send.y);
      const x = grip.x + grip.width / 2;
      const y = grip.y + grip.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x, y - 32);
      await page.mouse.up();
      await vi.waitFor(async () => expect((await input.boundingBox())!.height).toBeCloseTo(initial.height + 32, 0));
      await handle.press('ArrowDown');
      expect((await input.boundingBox())!.height).toBeCloseTo(initial.height + 16, 0);
      await handle.press('ArrowUp');
      expect((await input.boundingBox())!.height).toBeCloseTo(initial.height + 32, 0);

      const movedGrip = (await handle.boundingBox())!;
      const finger = { x: movedGrip.x + movedGrip.width / 2, y: movedGrip.y + movedGrip.height / 2 };
      const session = await page.context().newCDPSession(page);
      try {
        await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [finger] });
        await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: finger.x, y: finger.y - 24 }] });
        await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      } finally {
        await session.detach();
      }
      await vi.waitFor(async () => expect((await input.boundingBox())!.height).toBeCloseTo(initial.height + 56, 0));

      await page.setViewportSize({ width: 390, height: 460 });
      await page.getByRole('button', { name: 'Board', exact: true }).click();
      await page.locator('#board').getByRole('button').filter({
        has: page.locator('.goal-card-title').getByText(goalTitle, { exact: true }),
      }).click();
      await page.getByRole('dialog', { name: 'ゴールの詳細', exact: true }).getByRole('button', { name: 'Managerと会話', exact: true }).click();
      const attachment = page.locator('#composer .composer-attachment');
      await attachment.waitFor();
      const boardGrip = (await handle.boundingBox())!;
      const boardComposer = (await page.locator('#composer').boundingBox())!;
      expect(boardGrip.y).toBeCloseTo(boardComposer.y + 1, 0);
      expect(boardGrip.x + boardGrip.width / 2).toBeCloseTo(boardComposer.x + boardComposer.width / 2, 0);
      expect(boardGrip.y + boardGrip.height).toBeLessThanOrEqual((await attachment.boundingBox())!.y);
    } finally {
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('opens builtin call previews and returns to the Workflow that opened them', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-workflow-'));
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage({ viewport: { width: 1360, height: 860 } });
      openedPage = page;
      page.setDefaultTimeout(7_000);
      await page.route('**/api/settings/projects', (route) => route.fulfill({ status: 503, json: { error: 'プロジェクト一覧を取得できません。' } }));
      await page.goto(origin);
      await page.getByRole('button', { name: 'Workflow', exact: true }).click();
      await page.getByRole('alert').getByText('プロジェクト一覧を取得できません。', { exact: true }).waitFor();
      await page.getByLabel('場所', { exact: true }).selectOption({ label: '同梱' });
      const stepsResponse = (file: string) => page.waitForResponse((response) => {
        const url = new URL(response.url());
        return url.pathname === '/api/workflow-editor/steps' && url.searchParams.get('file') === file;
      });
      const simple = stepsResponse('simple.yaml');
      await page.getByRole('button', { name: 'simple.yaml', exact: true }).click();
      expect((await simple).status()).toBe(200);
      expect(await page.getByRole('button', { name: 'AIと作る', exact: true }).count()).toBe(0);

      const dynamic = stepsResponse('development-review.yaml');
      await workflowPicker(page).click();
      await page.getByRole('button', { name: 'development-review.yaml', exact: true }).click();
      expect((await dynamic).status()).toBe(200);
      await page.getByRole('button', { name: 'review のステップを開く', exact: true }).getByText('動的並列', { exact: true }).waitFor();

      await workflowPicker(page).click();
      await page.getByRole('button', { name: 'review.yaml', exact: true }).click();
      await page.getByRole('button', { name: 'サブ Workflow development-review を開く', exact: true }).click();
      const dynamicPreview = page.getByRole('dialog', { name: 'サブ Workflow', exact: true });
      await dynamicPreview.getByRole('button', { name: 'review のステップを開く', exact: true }).getByText('動的並列', { exact: true }).waitFor();
      await dynamicPreview.getByRole('button', { name: '‹ review.yaml に戻る', exact: true }).click();

      await workflowPicker(page).click();
      await page.getByRole('button', { name: 'backend.yaml', exact: true }).click();
      const child = page.getByRole('button', { name: 'サブ Workflow development-core を開く', exact: true });
      const preview = page.getByRole('dialog', { name: 'サブ Workflow', exact: true });
      const opening = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/workflow-editor/call');
      await child.click();
      const result = await opening;
      expect(result.ok(), `サブ Workflow の読み込み結果 ${result.status()}`).toBe(true);
      await preview.getByRole('heading', { name: 'development-core', exact: true }).waitFor();
      const implementation = preview.getByRole('button', { name: 'サブ Workflow development-implement を開く', exact: true });
      await implementation.click();
      await preview.getByRole('heading', { name: 'development-implement', exact: true }).waitFor();
      await preview.getByRole('button', { name: '‹ development-core に戻る', exact: true }).click();
      await implementation.and(page.locator(':focus')).waitFor();
      await preview.getByRole('button', { name: '‹ backend.yaml に戻る', exact: true }).click();
      await child.and(page.locator(':focus')).waitFor();

      await child.click();
      await preview.getByRole('heading', { name: 'development-core', exact: true }).waitFor();
      await implementation.click();
      const nested = preview.getByRole('heading', { name: 'development-implement', exact: true });
      await nested.waitFor();
      await page.keyboard.press('Escape');
      await implementation.and(page.locator(':focus')).waitFor();
      await implementation.click();
      await nested.waitFor();
      const bounds = (await preview.boundingBox())!;
      const padding = { x: bounds.x + 8, y: bounds.y + 8 };
      const backdrop = { x: bounds.x - 8, y: bounds.y + 20 };
      await page.mouse.click(padding.x, padding.y);
      expect(await nested.isVisible()).toBe(true);
      await page.mouse.move(padding.x, padding.y);
      await page.mouse.down();
      await page.mouse.move(backdrop.x, backdrop.y, { steps: 5 });
      await page.mouse.up();
      expect(await nested.isVisible()).toBe(true);
      await page.mouse.click(backdrop.x, backdrop.y);
      await preview.waitFor({ state: 'hidden' });
      await child.and(page.locator(':focus')).waitFor();

      await workflowPicker(page).click();
      await page.getByRole('button', { name: 'cli.yaml', exact: true }).click();
      await child.click();
      await preview.getByRole('heading', { name: 'development-core', exact: true }).waitFor();
      await preview.getByRole('button', { name: '‹ cli.yaml に戻る', exact: true }).click();
      await child.and(page.locator(':focus')).waitFor();

      await workflowPicker(page).click();
      await page.getByRole('button', { name: 'development-core.yaml', exact: true }).click();
      await page.getByRole('button', { name: 'peer-review のステップを開く', exact: true }).click();
      const callDetails = page.getByRole('dialog', { name: 'ステップの詳細', exact: true });
      const openPeerReview = callDetails.getByRole('button', { name: 'peer-review を開く', exact: true });
      await openPeerReview.click();
      await preview.getByRole('heading', { name: 'peer-review', exact: true }).waitFor();
      const childFlow = preview.getByRole('region', { name: 'Workflow のフロー', exact: true });
      const adjudication = childFlow.getByRole('button', { name: 'review-adjudication のステップを開く', exact: true });
      const childDetails = preview.getByRole('dialog', { name: 'ステップの詳細', exact: true });
      const childTransitions = childDetails.getByRole('region', { name: '遷移', exact: true });
      await adjudication.press('Enter');
      const returned = childTransitions.getByRole('button', { name: '親へ返す · need_replan', exact: true });
      await returned.click();
      await childDetails.waitFor({ state: 'hidden' });
      await childFlow.locator(':focus').getByText('need_replan', { exact: true }).waitFor();
      await adjudication.press('Enter');
      const finalGate = childFlow.getByRole('button', { name: 'final-gate のステップを開く', exact: true });
      await childTransitions.getByRole('button', { name: 'final-gate', exact: true }).press('Enter');
      await finalGate.and(page.locator(':focus')).waitFor();
      await childDetails.waitFor({ state: 'hidden' });
      expect(await preview.getByRole('region', { name: '遷移', exact: true }).count()).toBe(0);
      await finalGate.press('Enter');
      await childDetails.getByRole('heading', { name: 'final-gate', exact: true }).waitFor();
      const canvas = (await childFlow.boundingBox())!;
      const background = { x: canvas.x + 8, y: canvas.y + 8 };
      await page.mouse.move(background.x, background.y);
      await page.mouse.down();
      await page.mouse.move(background.x + 48, background.y + 24, { steps: 6 });
      await page.mouse.up();
      expect(await childDetails.isVisible()).toBe(true);
      await page.mouse.click(background.x, background.y);
      await childDetails.waitFor({ state: 'hidden' });
      await finalGate.and(page.locator(':focus')).waitFor();
      await finalGate.press('Enter');
      await childDetails.getByRole('heading', { name: 'final-gate', exact: true }).waitFor();
      const yamlButton = preview.getByRole('button', { name: 'YAML を表示', exact: true });
      await yamlButton.press('Escape');
      await childDetails.waitFor({ state: 'hidden' });
      await finalGate.and(page.locator(':focus')).waitFor();
      await finalGate.press('Enter');
      await yamlButton.press('Enter');
      const returnToFlow = preview.getByRole('button', { name: 'フローを表示', exact: true });
      await returnToFlow.press('Enter');
      await finalGate.waitFor();
      await preview.getByRole('button', { name: 'YAML を表示', exact: true }).and(page.locator(':focus')).waitFor();
      await childDetails.waitFor({ state: 'hidden' });
      await preview.getByRole('button', { name: '‹ development-core.yaml に戻る', exact: true }).click();
      await openPeerReview.and(page.locator(':focus')).waitFor();
      await page.getByRole('button', { name: 'YAML を表示', exact: true }).click();
      const yaml = page.getByRole('textbox', { name: 'Workflow YAML', exact: true });
      expect(await yaml.inputValue()).toContain('name: development-core');
      expect(await yaml.getAttribute('readonly')).not.toBeNull();
      expect(await preview.count()).toBe(0);
      expect(await page.getByRole('button', { name: '新規作成', exact: true }).count()).toBe(0);
    } finally {
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('moves the start and terminal Workflow cards with their arrows', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-workflow-cards-'));
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage({ viewport: { width: 1440, height: 900 } });
      openedPage = page;
      await page.goto(origin);
      await page.getByRole('button', { name: 'Workflow', exact: true }).click();
      await page.getByLabel('場所', { exact: true }).selectOption({ label: '同梱' });
      await page.getByRole('button', { name: 'backend.yaml', exact: true }).click();
      const flow = page.getByRole('region', { name: 'Workflow のフロー', exact: true });
      const reset = page.getByRole('button', { name: '自動配置に戻す', exact: true });
      for (const kind of ['start', 'complete', 'abort']) {
        const card = flow.locator(`[data-kind="${kind}"].workflow-diagram-card`);
        await card.waitFor();
        const initialStyle = await card.getAttribute('style');
        const before = (await card.boundingBox())!;
        const x = before.x + before.width / 2;
        const y = before.y + before.height / 2;
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(x + 32, y + 42, { steps: 4 });
        await page.mouse.up();
        await reset.waitFor();
        const after = (await card.boundingBox())!;
        expect(after.x - before.x).toBeCloseTo(32, 0);
        expect(after.y - before.y).toBeCloseTo(42, 0);
        const attached = await page.evaluate<boolean>(String.raw`((kind) => {
          const panel = document.querySelector('.workflow-card-viewport');
          const node = panel.querySelector('.workflow-diagram-card[data-kind="' + kind + '"]');
          const bounds = node.getBoundingClientRect();
          return [...panel.querySelectorAll('.workflow-card-edge path:first-child')]
            .some((path) => {
              const point = path.getPointAtLength(kind === 'start' ? 0 : path.getTotalLength()).matrixTransform(path.getScreenCTM());
              const onHorizontal = Math.min(Math.abs(point.y - bounds.top), Math.abs(point.y - bounds.bottom)) < 2
                && point.x >= bounds.left && point.x <= bounds.right;
              const onVertical = Math.min(Math.abs(point.x - bounds.left), Math.abs(point.x - bounds.right)) < 2
                && point.y >= bounds.top && point.y <= bounds.bottom;
              return onHorizontal || onVertical;
            });
        })(${JSON.stringify(kind)})`);
        expect(attached).toBe(true);
        await reset.click();
        await reset.waitFor({ state: 'hidden' });
        expect(await card.getAttribute('style')).toBe(initialStyle);
      }
    } finally {
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('keeps Workflow drafts and selection until a discard is confirmed', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-workflow-'));
    const projectDirectory = join(directory, 'example-project');
    const globalWorkflows = join(directory, 'workflows');
    const projectWorkflows = join(projectDirectory, '.takt', 'workflows');
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      mkdirSync(globalWorkflows, { recursive: true });
      mkdirSync(projectWorkflows, { recursive: true });
      writeFileSync(join(globalWorkflows, 'alpha.yaml'), 'name: alpha\n');
      writeFileSync(join(globalWorkflows, 'beta.yaml'), 'name: beta\n');
      writeFileSync(join(projectWorkflows, 'project.yaml'), 'name: project\n');
      const project = await registerProject({ globalConfigDirectory: directory, projectDirectory, command: 'ui' });
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage();
      openedPage = page;
      page.setDefaultTimeout(10_000);
      await page.goto(origin);
      await page.getByRole('button', { name: 'Workflow', exact: true }).click();
      const configuration = page.getByRole('group', { name: '設定', exact: true });
      expect(await configuration.getByRole('button').allTextContents()).toEqual(['Workflow', '設定']);
      const picker = page.getByRole('complementary', { name: 'Workflow 一覧', exact: true })
        .getByRole('combobox', { name: '場所', exact: true });
      const alpha = page.getByRole('button', { name: 'alpha.yaml', exact: true });
      const beta = page.getByRole('button', { name: 'beta.yaml', exact: true });
      const editYaml = page.getByRole('button', { name: 'YAML を編集', exact: true });
      const yaml = page.getByRole('textbox', { name: 'Workflow YAML', exact: true });
      const confirmation = page.getByRole('dialog', { name: '未保存の変更があります', exact: true });
      const cancel = confirmation.getByRole('button', { name: 'キャンセル', exact: true });
      const discardSwitch = confirmation.getByRole('button', { name: '破棄して切り替える', exact: true });

      await page.getByRole('button', { name: 'グローバル / Workflow を選択', exact: true }).waitFor();
      await alpha.click();
      await page.getByRole('button', { name: 'グローバル / alpha.yaml を選択', exact: true }).waitFor();
      await editYaml.click();
      const cancelYaml = page.getByRole('button', { name: '編集を取り消す', exact: true });
      await yaml.fill('name: [\n');
      await cancelYaml.click();
      await yaml.waitFor({ state: 'hidden' });
      await editYaml.and(page.locator(':focus')).waitFor();
      await editYaml.click();
      expect(await yaml.inputValue()).toBe('name: alpha\n');
      await yaml.fill('name: alpha\n# unsaved alpha\n');
      const inboxTab = page.getByRole('button', { name: 'Inbox を開く', exact: true });
      await inboxTab.click();
      const inbox = page.getByRole('complementary', { name: 'Inbox', exact: true });
      await inbox.waitFor();
      expect(await page.getByRole('button', { name: 'Goals', exact: true }).count()).toBe(0);
      await inbox.getByRole('button', { name: '詳細を閉じる', exact: true }).click();
      await inboxTab.and(page.locator(':focus')).waitFor();
      await inbox.waitFor({ state: 'hidden' });
      expect(await yaml.inputValue()).toBe('name: alpha\n# unsaved alpha\n');
      await workflowPicker(page).press('Enter');
      await picker.and(page.locator(':focus')).waitFor();
      await beta.click();
      await confirmation.waitFor();
      expect(await alpha.getAttribute('aria-pressed')).toBe('true');
      expect(await beta.getAttribute('aria-pressed')).toBe('false');
      expect(await yaml.inputValue()).toBe('name: alpha\n# unsaved alpha\n');
      await page.keyboard.press('Escape');
      await beta.and(page.locator(':focus')).waitFor();
      await beta.click();
      await clickDialogBackdrop(page, confirmation);
      await confirmation.waitFor({ state: 'hidden' });
      await beta.and(page.locator(':focus')).waitFor();
      expect(await alpha.getAttribute('aria-pressed')).toBe('true');
      expect(await yaml.inputValue()).toBe('name: alpha\n# unsaved alpha\n');
      await beta.click();
      await discardSwitch.click();
      await page.getByRole('heading', { name: 'beta.yaml', exact: true }).waitFor();
      expect(readFileSync(join(globalWorkflows, 'alpha.yaml'), 'utf8')).toBe('name: alpha\n');

      await editYaml.click();
      await yaml.fill('name: beta\n# unsaved beta\n');
      await workflowPicker(page).click();
      await picker.selectOption(project.id);
      await confirmation.waitFor();
      expect(await picker.inputValue()).toBe('');
      expect(await yaml.inputValue()).toBe('name: beta\n# unsaved beta\n');
      await cancel.click();
      await picker.and(page.locator(':focus')).waitFor();
      await picker.selectOption(project.id);
      await discardSwitch.click();
      expect(await picker.inputValue()).toBe(project.id);

      await page.getByRole('button', { name: 'project.yaml', exact: true }).click();
      await page.getByRole('button', { name: 'example-project / project.yaml を選択', exact: true }).waitFor();
      await editYaml.click();
      await yaml.fill('name: project\n# unsaved project\n');
      await workflowPicker(page).click();
      const name = page.getByRole('textbox', { name: '新しい Workflow の名前', exact: true });
      await name.fill('candidate');
      await name.press('Enter');
      await confirmation.waitFor();
      expect(await name.inputValue()).toBe('candidate');
      expect(await yaml.inputValue()).toBe('name: project\n# unsaved project\n');
      await cancel.click();
      await name.and(page.locator(':focus')).waitFor();
      await page.getByRole('button', { name: '新規作成', exact: true }).click();
      await confirmation.getByRole('button', { name: '破棄して作成', exact: true }).click();
      const candidate = page.getByRole('heading', { name: 'candidate.yaml', exact: true });
      await candidate.waitFor();
      await workflowPicker(page).and(page.locator(':focus')).waitFor();
      await editYaml.click();
      const external = '# created externally\n' + await yaml.inputValue();
      const freshDraft = await yaml.inputValue() + '# unsaved candidate\n';
      await yaml.fill(freshDraft);
      writeFileSync(join(projectWorkflows, 'candidate.yaml'), external);
      await page.getByRole('button', { name: '保存', exact: true }).click();
      const reload = page.getByRole('button', { name: '読み直す', exact: true });
      await reload.click();
      await confirmation.waitFor();
      expect(await yaml.inputValue()).toBe(freshDraft);
      await page.keyboard.press('Escape');
      await reload.and(page.locator(':focus')).waitFor();
      await reload.click();
      await confirmation.getByRole('button', { name: '破棄して読み直す', exact: true }).click();
      await candidate.waitFor();
      await workflowPicker(page).and(page.locator(':focus')).waitFor();
      await editYaml.click();
      expect(await yaml.inputValue()).toBe(external);
      await workflowPicker(page).click();
      await page.getByRole('button', { name: 'candidate.yaml', exact: true }).waitFor();
    } finally {
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('opens Workflow from the compact navigation and returns keyboard focus', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-workflow-'));
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage({ viewport: { width: 320, height: 321 } });
      openedPage = page;
      page.setDefaultTimeout(10_000);
      await page.goto(origin);
      const compactMenu = page.getByText('会話先', { exact: true });
      const compactWorkflow = page.getByRole('button', { name: 'Workflow', exact: true });
      await compactMenu.click();
      await compactWorkflow.click();
      await page.getByRole('heading', { name: 'Workflow', exact: true }).and(page.locator(':focus')).waitFor();
      await compactMenu.click();
      await compactWorkflow.press('Enter');
      await compactWorkflow.waitFor({ state: 'hidden' });
      await compactMenu.and(page.locator(':focus')).waitFor();
    } finally {
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('can open an existing Workflow after a duplicate creation attempt', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-workflow-'));
    const path = join(directory, 'workflows', 'review.yaml');
    const original = 'name: review\n';
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      mkdirSync(join(directory, 'workflows'));
      writeFileSync(path, original);
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage();
      openedPage = page;
      page.setDefaultTimeout(10_000);
      await page.goto(origin);
      await page.getByRole('button', { name: 'Workflow', exact: true }).click();
      const create = page.getByRole('textbox', { name: '新しい Workflow の名前', exact: true });
      const existing = page.getByRole('button', { name: 'review.yaml', exact: true });
      const conflict = page.getByRole('alert').getByText('同じ名前の Workflow が存在します。', { exact: true });
      await existing.waitFor();
      await create.fill('review');
      await create.press('Enter');
      await conflict.waitFor();
      await workflowPicker(page).click();
      expect(await existing.getAttribute('aria-pressed')).toBe('false');
      await existing.click();
      await page.getByRole('button', { name: 'YAML を編集', exact: true }).click();
      expect(await page.getByRole('textbox', { name: 'Workflow YAML', exact: true }).inputValue()).toBe(original);
      expect(readFileSync(path, 'utf8')).toBe(original);
    } finally {
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('keeps a Workflow draft when the requested or selected project disappears', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-workflow-'));
    const projectDirectory = join(directory, 'project-b');
    const unavailableDirectory = join(directory, 'unavailable-project');
    const projectWorkflows = join(projectDirectory, '.takt', 'workflows');
    const globalWorkflows = join(directory, 'workflows');
    const path = join(globalWorkflows, 'alpha.yaml');
    const original = 'name: alpha\n';
    const draft = original + '# unsaved\n';
    const refresh = deferResponse();
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      mkdirSync(projectWorkflows, { recursive: true });
      mkdirSync(globalWorkflows, { recursive: true });
      writeFileSync(path, original);
      writeFileSync(join(projectWorkflows, 'project.yaml'), 'name: project\n');
      const project = await registerProject({ globalConfigDirectory: directory, projectDirectory, command: 'ui' });
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage();
      openedPage = page;
      page.setDefaultTimeout(10_000);
      await page.goto(origin);
      const workflow = page.getByRole('button', { name: 'Workflow', exact: true });
      const picker = page.getByLabel('場所', { exact: true });
      const yaml = page.getByRole('textbox', { name: 'Workflow YAML', exact: true });
      const unloadAllowed = () => page.evaluate(() =>
        (globalThis as typeof globalThis & EventTarget).dispatchEvent(new Event('beforeunload', { cancelable: true })));

      await workflow.click();
      await picker.locator(`option[value="${project.id}"]`).waitFor({ state: 'attached' });
      await picker.selectOption(project.id);
      await page.getByRole('button', { name: 'project.yaml', exact: true }).waitFor();
      await page.getByRole('button', { name: 'Chat', exact: true }).click();
      await page.route('**/api/settings/projects', (route) => route.fulfill({ status: 503, json: { error: 'プロジェクト一覧を取得できませんでした。' } }), { times: 1 });
      await workflow.click();
      await workflowPicker(page).click();
      const projectError = page.getByRole('alert').getByText('プロジェクト一覧を取得できませんでした。', { exact: true });
      await projectError.waitFor();
      await picker.selectOption('');
      await page.getByRole('button', { name: 'alpha.yaml', exact: true }).waitFor();
      expect(await projectError.isVisible()).toBe(true);
      await page.getByRole('complementary', { name: 'Workflow 一覧' }).getByRole('button', { name: '再試行', exact: true }).click();
      await projectError.waitFor({ state: 'hidden' });

      await page.getByRole('button', { name: 'alpha.yaml', exact: true }).click();
      await page.getByRole('button', { name: 'YAML を編集', exact: true }).click();
      expect(await unloadAllowed()).toBe(true);
      await yaml.fill(draft);
      await vi.waitFor(async () => expect(await unloadAllowed()).toBe(false));
      await page.getByRole('button', { name: 'Chat', exact: true }).click();
      expect(await unloadAllowed()).toBe(false);

      await page.route('**/api/settings/projects', async (route) => {
        await refresh.promise;
        await route.continue();
      }, { times: 1 });
      const refreshing = page.waitForRequest((request) => new URL(request.url()).pathname === '/api/settings/projects');
      await workflow.click();
      await refreshing;
      expect(await yaml.inputValue()).toBe(draft);
      await workflowPicker(page).click();
      const pendingProject = picker.locator(`option[value="${project.id}"]:disabled`);
      await pendingProject.waitFor({ state: 'attached' });
      await picker.locator('option:enabled').filter({ hasText: 'グローバル' }).waitFor({ state: 'attached' });
      await picker.selectOption({ label: '同梱' });
      const confirmation = page.getByRole('dialog', { name: '未保存の変更があります', exact: true });
      await confirmation.waitFor();
      const discard = confirmation.getByRole('button', { name: '破棄して切り替える', exact: true });
      expect(await discard.isEnabled()).toBe(true);
      await confirmation.getByRole('button', { name: 'キャンセル', exact: true }).click();
      await picker.and(page.locator(':focus')).waitFor();
      expect(await picker.inputValue()).toBe('');
      expect(await yaml.inputValue()).toBe(draft);
      renameSync(projectDirectory, unavailableDirectory);
      refresh.release();
      await picker.locator(`option[value="${project.id}"]`).waitFor({ state: 'detached' });

      await yaml.fill(original);
      await vi.waitFor(async () => expect(await unloadAllowed()).toBe(true));
      expect(readFileSync(path, 'utf8')).toBe(original);

      renameSync(unavailableDirectory, projectDirectory);
      const chat = page.getByRole('button', { name: 'Chat', exact: true });
      await chat.click();
      await workflow.click();
      await workflowPicker(page).click();
      await picker.selectOption(project.id);
      await page.getByRole('button', { name: 'project.yaml', exact: true }).click();
      await page.getByRole('button', { name: 'YAML を編集', exact: true }).click();
      const projectDraft = 'name: project\n# unsaved project\n';
      const external = 'name: project\n# saved externally\n';
      await yaml.fill(projectDraft);
      writeFileSync(join(projectWorkflows, 'project.yaml'), external);
      await page.getByRole('button', { name: '保存', exact: true }).click();
      const reload = page.getByRole('button', { name: '読み直す', exact: true });
      await reload.waitFor();
      expect(await reload.isEnabled()).toBe(true);
      await chat.click();
      renameSync(projectDirectory, unavailableDirectory);
      await workflow.click();
      await workflowPicker(page).click();
      const unavailable = picker.locator('option:checked').filter({ hasText: 'project-b（利用不可）' });
      await unavailable.waitFor({ state: 'attached' });
      expect(await picker.inputValue()).toBe(project.id);
      expect(await unavailable.isDisabled()).toBe(true);
      expect(await reload.isDisabled()).toBe(true);
      await page.getByRole('textbox', { name: '新しい Workflow の名前' }).fill('offline-workflow');
      expect(await page.getByRole('button', { name: '新規作成', exact: true }).isDisabled()).toBe(true);
      await page.getByRole('complementary', { name: 'Workflow 一覧' }).getByRole('alert')
        .getByText('選んだ保存先は現在利用できません。', { exact: true }).waitFor();
      await picker.selectOption('');
      await confirmation.waitFor();
      expect(await picker.inputValue()).toBe(project.id);
      expect(await yaml.inputValue()).toBe(projectDraft);
      await confirmation.getByRole('button', { name: 'キャンセル', exact: true }).click();
      expect(await yaml.inputValue()).toBe(projectDraft);
      await picker.selectOption('');
      await discard.click();
      expect(await picker.inputValue()).toBe('');
      await page.getByRole('button', { name: 'alpha.yaml', exact: true }).waitFor();
      expect(readFileSync(join(unavailableDirectory, '.takt', 'workflows', 'project.yaml'), 'utf8')).toBe(external);
    } finally {
      refresh.release();
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('opens the Workflow chat drawer with shared motion and preserves its contents when closed', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-workflow-drawer-'));
    const original = 'name: drawer\nsteps:\n  - name: review\n    rules:\n      - condition: review\n        next: COMPLETE\n';
    const revised = original.replace('name: review\n', 'name: review\n    instruction: Review the diff.\n')
      + '# Review context\n'.repeat(60);
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      mkdirSync(join(directory, 'workflows'));
      writeFileSync(join(directory, 'workflows', 'drawer.yaml'), original);
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage({ viewport: { width: 1480, height: 900 }, reducedMotion: 'no-preference' });
      openedPage = page;
      page.setDefaultTimeout(10_000);
      await page.route('**/api/workflow-editor/chat?*', (route) => {
        const request = route.request().postDataJSON();
        expect(request).toMatchObject({ step: 'review', content: original });
        if (request.message === 'レビュー対象を変えたい') {
          return route.fulfill({ json: { message: '変更差分と全体のどちらをレビューしますか？', content: null } });
        }
        expect(request.history).toContainEqual({ role: 'user', text: 'レビュー対象を変えたい' });
        return route.fulfill({ json: {
          message: 'レビューの指示を具体化しました。\n\n' + '変更内容と確認手順を説明します。'.repeat(100),
          content: revised,
        } });
      });

      await page.goto(origin);
      await page.getByRole('button', { name: 'Goals', exact: true }).waitFor();
      const drawerMotion = (selector: string) => page.evaluate<{ duration: string; timing: string }>(`(() => {
        const style = getComputedStyle(document.querySelector(${JSON.stringify(selector)}));
        return { duration: style.transitionDuration, timing: style.transitionTimingFunction };
      })()`);
      const goalsMotion = await drawerMotion('.goals-drawer');
      await page.getByRole('button', { name: 'Workflow', exact: true }).click();
      await page.getByRole('button', { name: 'drawer.yaml', exact: true }).click();

      const input = page.getByRole('textbox', { name: 'AI へのメッセージ', exact: true });
      const chat = page.getByRole('complementary', { name: 'AIと作る', exact: true });
      const chatToggle = page.getByRole('button', { name: 'AIと作る', exact: true });
      const flow = page.getByRole('region', { name: 'Workflow のフロー', exact: true });
      const canvas = (await flow.boundingBox())!;
      const aiButton = (await chatToggle.boundingBox())!;
      const zoomGroup = (await page.getByRole('group', { name: 'フローの表示操作', exact: true }).boundingBox())!;
      expect(Math.min(aiButton.width, aiButton.height)).toBeGreaterThanOrEqual(44);
      expect(aiButton.x).toBeGreaterThan(zoomGroup.x + zoomGroup.width);
      expect(aiButton.x + aiButton.width).toBeLessThan(canvas.x + canvas.width);
      expect(aiButton.y + aiButton.height).toBeLessThan(canvas.y + canvas.height);
      expect(await chatToggle.getAttribute('title')).toBe('AIと作る');
      expect(await chatToggle.getAttribute('aria-expanded')).toBe('false');
      expect(await drawerMotion('.workflow-chat-drawer')).toEqual(goalsMotion);
      expect(goalsMotion.duration.split(',').map((value) => value.trim())).toContain('0.16s');
      expect(goalsMotion.timing.split(',').map((value) => value.trim())).toContain('ease-out');
      await page.emulateMedia({ reducedMotion: 'reduce' });
      expect((await drawerMotion('.workflow-chat-drawer')).duration).toBe('0s');
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      const flowHeight = async () => (await flow.boundingBox())!.height;
      const desktop = page.viewportSize()!;
      const shortViewport = { width: 1024, height: 400 };
      await page.setViewportSize(shortViewport);
      const heightBeforeChat = await flowHeight();
      await page.setViewportSize(desktop);

      const attachedStep = chat.locator('.composer-attachment').getByText('review', { exact: true });
      await page.getByRole('button', { name: 'review のステップを開く', exact: true }).click();
      await page.getByRole('button', { name: 'review についてAIに相談', exact: true }).click();
      await input.and(page.locator(':focus')).waitFor();
      await chatToggle.waitFor({ state: 'hidden' });
      await input.fill('レビュー対象を変えたい');
      await input.press('Enter');
      await chat.getByRole('log').getByText('変更差分と全体のどちらをレビューしますか？', { exact: true }).waitFor();
      await input.fill('レビュー対象を差分にして');
      await input.press('Escape');
      await chat.waitFor({ state: 'hidden' });
      await chatToggle.and(page.locator(':focus')).waitFor();
      await page.getByRole('button', { name: 'フローを拡大', exact: true }).click();
      await chatToggle.press('Enter');
      await input.and(page.locator(':focus')).waitFor();
      await page.getByRole('button', { name: '元の表示', exact: true }).waitFor({ state: 'hidden' });
      await chat.getByRole('log').getByText('レビュー対象を変えたい', { exact: true }).waitFor();
      await attachedStep.waitFor();
      expect(await input.inputValue()).toBe('レビュー対象を差分にして');
      await input.press('Enter');
      const proposal = chat.getByRole('region', { name: 'Workflow の変更案' });
      await proposal.getByText(/instruction: Review the diff\./u).waitFor();
      await page.setViewportSize(shortViewport);
      await chat.getByRole('button', { name: 'AIと作るを閉じる', exact: true }).click();
      await chatToggle.and(page.locator(':focus')).waitFor();
      await vi.waitFor(async () => expect(await flowHeight()).toBe(heightBeforeChat));
      await chatToggle.click();
      await proposal.getByText(/instruction: Review the diff\./u).waitFor();
    } finally {
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('reviews a Workflow chat diff before applying and saving it', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-workflow-'));
    const file = join(directory, 'workflows', 'chat.yaml');
    const original = 'name: chat\nmax_steps: infinite\nsteps:\n  - uses: review-rule\n    rules:\n      - condition: &entry review\n        next: &destination COMPLETE\n      - condition: fallback\n        next: *destination\ninitial_step: *entry\n';
    const revised = original.replace('uses: review-rule\n', 'uses: review-rule\n    instruction: Review the diff.\n');
    const renameSource = `name: rename
steps:
  - name: plan
    rules:
      - condition: planned
        next: implement
  - name: implement
    rules:
      - condition: done
        next: COMPLETE
`;
    const renamed = renameSource.replaceAll('implement', 'execute');
    const clarification = deferResponse();
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      mkdirSync(join(directory, 'workflows'));
      mkdirSync(join(directory, 'steps'));
      writeFileSync(join(directory, 'steps', 'review-rule.yaml'), 'name: review\ninstruction: Review.\n');
      writeFileSync(file, original);
      writeFileSync(join(directory, 'workflows', 'rename.yaml'), renameSource);
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage({ viewport: { width: 1480, height: 900 }, reducedMotion: 'no-preference' });
      openedPage = page;
      page.setDefaultTimeout(10_000);
      await page.route('**/api/workflow-editor/chat?*', async (route) => {
        const request = route.request().postDataJSON();
        if (request.message === '実装ステップの名前を変更') {
          expect(request.content).toBe(renameSource);
          await route.fulfill({ json: { message: '実装ステップ名を変更しました。', content: renamed } });
          return;
        }
        expect(request).toMatchObject({ step: 'review', content: original });
        if (request.message === 'レビュー対象を変えたい') {
          await clarification.promise;
          await route.fulfill({ json: { message: '変更差分と全体のどちらをレビューしますか？', content: null } });
          return;
        }
        expect(request.history).toContainEqual({ role: 'user', text: 'レビュー対象を変えたい' });
        await route.fulfill({ json: {
          message: 'レビューの指示を具体化しました。',
          content: revised,
        } });
      });
      await page.goto(origin);
      await page.getByRole('button', { name: 'Workflow', exact: true }).click();
      await page.getByRole('button', { name: 'chat.yaml', exact: true }).click();
      await page.getByRole('button', { name: 'Workflow の設定', exact: true }).click();
      const settings = page.getByRole('dialog', { name: 'Workflow の設定', exact: true });
      const facts = settings.locator('.workflow-facts');
      await facts.getByText('review', { exact: true }).waitFor();
      await facts.getByText('無制限', { exact: true }).waitFor();
      await settings.getByRole('button', { name: '閉じる', exact: true }).click();
      const reviewStep = page.getByRole('button', { name: 'review のステップを開く', exact: true });
      await reviewStep.click();
      const reviewDetails = page.getByRole('dialog', { name: 'ステップの詳細', exact: true });
      const finishes = reviewDetails.getByRole('region', { name: '遷移', exact: true }).getByRole('button', { name: '完了', exact: true });
      await vi.waitFor(async () => expect(await finishes.count()).toBe(2));
      await reviewDetails.getByRole('button', { name: '閉じる', exact: true }).click();
      const consultStep = async () => {
        await page.getByRole('button', { name: 'review のステップを開く', exact: true }).click();
        await page.getByRole('button', { name: 'review についてAIに相談', exact: true }).click();
      };
      const input = page.getByRole('textbox', { name: 'AI へのメッセージ', exact: true });
      const chat = page.getByRole('complementary', { name: 'AIと作る', exact: true });
      const chatToggle = page.getByRole('button', { name: 'AIと作る', exact: true });
      const attachedStep = chat.locator('.composer-attachment').getByText('review', { exact: true });
      const removeStep = chat.getByRole('button', { name: '添付を外す', exact: true });
      await consultStep();
      await input.and(page.locator(':focus')).waitFor();
      await attachedStep.waitFor();
      expect(await removeStep.textContent()).toBe('×');
      await removeStep.click();
      await removeStep.waitFor({ state: 'hidden' });
      await consultStep();
      const proposal = page.getByRole('region', { name: 'Workflow の変更案' });
      await input.fill('レビュー対象を変えたい');
      await input.press('Enter');
      await page.getByRole('log').getByText('レビュー対象を変えたい', { exact: true }).waitFor();
      await page.getByRole('status').getByText('AIの応答を待っています', { exact: true }).waitFor();
      await page.locator('.workflow-chat-elapsed').filter({ hasText: /^[1-9]\d*秒$/u }).waitFor();
      expect(await proposal.count()).toBe(0);
      clarification.release();
      await page.getByText('変更差分と全体のどちらをレビューしますか？', { exact: true }).waitFor();
      expect(await proposal.count()).toBe(0);
      await input.fill('レビュー対象を差分にして');
      await input.press('Enter');
      await proposal.getByText(/instruction: Review the diff\./u).waitFor();
      expect(readFileSync(file, 'utf8')).toBe(original);
      const apply = proposal.getByRole('button', { name: '下書きに反映' });
      const editYaml = page.getByRole('button', { name: 'YAML を編集', exact: true });
      const cancelYaml = page.getByRole('button', { name: '編集を取り消す', exact: true });
      await editYaml.click();
      await chatToggle.waitFor({ state: 'hidden' });
      const yaml = page.getByRole('textbox', { name: 'Workflow YAML' });
      const draftWithUnknownStep = original.replace('next: *destination', 'next: unknown-step');
      const nameResolution = page.waitForResponse((response) => response.url().includes('/api/workflow-editor/steps?')
        && response.request().postDataJSON().content === draftWithUnknownStep);
      await yaml.fill(draftWithUnknownStep);
      await expect((await nameResolution).json()).resolves.toMatchObject({ steps: [{ name: 'review' }] });
      await attachedStep.waitFor({ state: 'hidden' });
      expect(await apply.isDisabled()).toBe(true);
      await cancelYaml.click();
      await consultStep();
      await editYaml.click();
      await yaml.fill(original.replace('uses: review-rule', 'name: other'));
      await attachedStep.waitFor({ state: 'hidden' });
      await yaml.fill(original);
      await apply.click();
      expect(readFileSync(file, 'utf8')).toBe(original);
      expect(await yaml.inputValue()).toBe(revised);
      await yaml.fill(revised + '# discard this manual edit\n');
      await cancelYaml.click();
      await yaml.waitFor({ state: 'hidden' });
      await page.getByRole('button', { name: '保存', exact: true }).click();
      await page.getByText('保存しました。', { exact: true }).waitFor();
      expect(readFileSync(file, 'utf8')).toBe(revised);

      await workflowPicker(page).click();
      await page.getByRole('button', { name: 'rename.yaml', exact: true }).click();
      const implement = page.getByRole('button', { name: 'implement のステップを開く', exact: true });
      await implement.waitFor();
      await chatToggle.click();
      await input.fill('実装ステップの名前を変更');
      await input.press('Enter');
      await apply.waitFor();
      await implement.click();
      const detail = page.getByRole('dialog', { name: 'ステップの詳細', exact: true });
      await detail.getByRole('heading', { name: 'implement', exact: true }).waitFor();
      await apply.click();
      await page.getByRole('button', { name: 'execute のステップを開く', exact: true }).waitFor();
      expect(await detail.count()).toBe(0);
      await input.and(page.locator(':focus')).waitFor();
    } finally {
      clarification.release();
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('keeps the editor panes full-height and the line-number gutter aligned while scrolling YAML', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-workflow-'));
    const content = 'name: scroll\n' + '# comment\n'.repeat(70);
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      mkdirSync(join(directory, 'workflows'));
      writeFileSync(join(directory, 'workflows', 'scroll.yaml'), content);
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage({ viewport: { width: 1480, height: 900 } });
      openedPage = page;
      page.setDefaultTimeout(10_000);
      await page.goto(origin);
      await page.getByRole('button', { name: 'Workflow', exact: true }).click();
      await page.getByRole('button', { name: 'scroll.yaml', exact: true }).click();
      await page.locator('.workflow-editor-toolbar').getByRole('button', { name: 'AIと作る', exact: true }).waitFor();
      await page.getByRole('button', { name: 'YAML を編集', exact: true }).click();
      const yaml = page.getByRole('textbox', { name: 'Workflow YAML' });
      const gutter = page.locator('.workflow-yaml-gutter pre');
      const chatToggle = page.getByRole('button', { name: 'AIと作る', exact: true });
      await chatToggle.click();
      const editorBounds = await yaml.boundingBox();
      const chatBounds = await page.getByRole('complementary', { name: 'AIと作る', exact: true }).boundingBox();
      if (editorBounds === null || chatBounds === null) throw new Error('Expected the YAML editor and AI panel');
      expect(editorBounds.height).toBeGreaterThan(650);
      expect(editorBounds.y + editorBounds.height).toBeGreaterThan(860);
      expect(chatBounds.y + chatBounds.height).toBeCloseTo(900, 0);
      expect((await gutter.textContent())?.split('\n')).toHaveLength(content.split('\n').length);
      const lineCenters = () => page.evaluate<{ content: number; gutter: number }>(String.raw`(() => {
        const input = document.querySelector('.workflow-editor-yaml');
        const numbers = document.querySelector('.workflow-yaml-gutter pre').firstChild;
        const lines = numbers.textContent.split('\n');
        const index = 16;
        const start = lines.slice(0, index).join('\n').length + 1;
        const range = document.createRange();
        range.setStart(numbers, start);
        range.setEnd(numbers, start + lines[index].length);
        const number = range.getBoundingClientRect();
        const style = getComputedStyle(input);
        return {
          content: input.getBoundingClientRect().top + input.clientTop + parseFloat(style.paddingTop)
            + (index + 0.5) * parseFloat(style.lineHeight) - input.scrollTop,
          gutter: number.top + number.height / 2,
        };
      })()`);
      const checkLineAlignment = async () => {
        const centers = await lineCenters();
        expect(Math.abs(centers.content - centers.gutter)).toBeLessThan(2);
      };
      const before = await yaml.evaluate((input: { scrollTop: number }) => {
        input.scrollTop = 0;
        return input.scrollTop;
      });
      await vi.waitFor(checkLineAlignment);
      const after = await yaml.evaluate((input: { scrollTop: number }) => {
        input.scrollTop = 240;
        return input.scrollTop;
      });
      expect(after).toBeGreaterThan(before);
      await vi.waitFor(checkLineAlignment);

      await page.getByRole('button', { name: 'AIと作るを閉じる', exact: true }).click();
      await chatToggle.and(page.locator(':focus')).waitFor();
      await page.setViewportSize({ width: 390, height: 500 });
      const heading = page.locator('.workflow-editor-heading');
      const navigation = page.locator('.dashboard-navigation');
      await page.evaluate('window.scrollTo(0, document.documentElement.scrollHeight)');
      await vi.waitFor(async () => {
        expect(await page.evaluate<number>('window.scrollY')).toBeGreaterThan(0);
        const toolbar = (await heading.boundingBox())!;
        const header = (await navigation.boundingBox())!;
        expect(toolbar.y).toBeCloseTo(header.y + header.height, 0);
      });
      await page.getByRole('button', { name: '編集を取り消す', exact: true }).click({ trial: true });
      const input = page.getByRole('textbox', { name: 'AI へのメッセージ', exact: true });
      for (const reducedMotion of ['no-preference', 'reduce'] as const) {
        await page.emulateMedia({ reducedMotion });
        await chatToggle.click();
        await input.and(page.locator(':focus')).waitFor();
        await vi.waitFor(async () => {
          const inputBounds = (await input.boundingBox())!;
          expect(inputBounds.y, reducedMotion).toBeGreaterThanOrEqual(0);
          expect(inputBounds.y + inputBounds.height, reducedMotion).toBeLessThanOrEqual(500);
        });
        await input.press('Escape');
        await chatToggle.and(page.locator(':focus')).waitFor();
      }
    } finally {
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('keeps the Workflow flow visible while navigating steps and editing YAML', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-workflow-'));
    const stepsResponse = deferResponse();
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      mkdirSync(join(directory, 'workflows'));
      mkdirSync(join(directory, 'steps'));
      writeFileSync(join(directory, 'steps', 'implement-step.yaml'), 'name: implement\nparallel:\n  - name: work\n    instruction: Implement the change.\n');
      const blockedCondition = 'The review cannot proceed until the required evidence is available and all outstanding review questions have been answered.\nThen confirm the change with the requester.';
      writeFileSync(join(directory, 'workflows', 'flow.yaml'), `name: flow
initial_step: plan
steps:
  - name: plan
    rules:
      - condition: planned
        next: implement
      - condition: skip implementation
        next: review
  - uses: implement-step
    rules:
      self:
        - condition: all("implemented")
          next: review
      parallel:
        work:
          - condition: implemented
  - name: review
    rules:
      - condition: approved
        next: COMPLETE
      - condition: needs fix
        next: implement
      - condition: |-
          ${blockedCondition.replaceAll('\n', '\n          ')}
        next: ABORT
  - name: independent
    rules:
      - condition: done
        next: COMPLETE
  - name: wait_local
    mode: system
    system_inputs:
      - type: pr_status
        source: current_pr
        as: status
    wait:
      until: 'when(context.wait_local.status.ci.finished == true)'
      on_timeout: review
    rules:
      - condition: 'when(true)'
        next: COMPLETE
`.replaceAll('\n', '\r\n'));
      const longSteps = Array.from({ length: 27 }, (_unused, index) => {
        const next = (index + 1) % 27;
        return `  - name: step-${index}\n    rules:\n      - condition: continue\n        next: step-${next}\n` +
          (next === 0 ? '      - condition: alternate cycle\n        next: step-0\n' : '');
      });
      writeFileSync(join(directory, 'workflows', 'long-flow.yaml'), `name: long-flow\nsteps:\n${longSteps.join('')}`);
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage({ viewport: { width: 1480, height: 820 }, hasTouch: true });
      openedPage = page;
      page.setDefaultTimeout(10_000);
      await page.route('**/api/workflow-editor/steps?*', async (route) => {
        await stepsResponse.promise;
        await route.continue();
      });
      await page.goto(origin);
      await page.getByRole('button', { name: 'Workflow', exact: true }).click();
      await page.getByRole('button', { name: 'flow.yaml', exact: true }).click();
      const flow = page.getByRole('region', { name: 'Workflow のフロー', exact: true });
      const detail = page.getByRole('dialog', { name: 'ステップの詳細', exact: true });
      const transitions = detail.getByRole('region', { name: '遷移', exact: true });
      const card = (name: string) => flow.getByRole('button', { name: `${name} のステップを開く`, exact: true });
      const plan = card('plan');
      const implement = card('implement');
      const review = card('review');
      const closeDetails = detail.getByRole('button', { name: '閉じる', exact: true });
      await card('wait_local').click();
      await detail.getByRole('heading', { name: 'wait_local', exact: true }).waitFor();
      await transitions.getByRole('listitem').filter({ hasText: 'タイムアウト' })
        .getByRole('button', { name: 'review', exact: true }).waitFor();
      await closeDetails.and(page.locator(':focus')).waitFor();
      await page.keyboard.press('Escape');
      await card('wait_local').and(page.locator(':focus')).waitFor();
      await detail.waitFor({ state: 'hidden' });

      await card('implement-step').click();
      await detail.getByRole('heading', { name: 'implement-step', exact: true }).waitFor();
      const resolution = page.waitForResponse((response) => response.url().includes('/api/workflow-editor/steps?'));
      stepsResponse.release();
      await expect((await resolution).json()).resolves.toMatchObject({ steps: expect.arrayContaining([expect.objectContaining({ name: 'implement' })]) });
      await detail.getByRole('heading', { name: 'implement', exact: true }).waitFor();
      await implement.getByText('並列', { exact: true }).waitFor();
      await closeDetails.click();
      await implement.and(page.locator(':focus')).waitFor();

      const initialFlow = (await flow.boundingBox())!;
      const picker = page.getByRole('complementary', { name: 'Workflow 一覧', exact: true });
      await workflowPicker(page).press('Enter');
      const listBounds = (await picker.boundingBox())!;
      expect(listBounds.x).toBeCloseTo(initialFlow.x, 0);
      expect((await flow.boundingBox())!.width).toBe(initialFlow.width);
      await page.keyboard.press('Escape');
      await picker.waitFor({ state: 'hidden' });
      await workflowPicker(page).and(page.locator(':focus')).waitFor();
      expect((await implement.boundingBox())!.x).toBeGreaterThan((await plan.boundingBox())!.x);
      expect(await review.count()).toBe(1);
      await plan.press('Enter');
      await detail.getByRole('heading', { name: 'plan', exact: true }).waitFor();
      await transitions.getByRole('listitem').filter({ hasText: 'skip implementation' })
        .getByRole('button', { name: 'review', exact: true }).click();
      await detail.waitFor({ state: 'hidden' });
      await review.and(page.locator(':focus')).waitFor();
      expect(await flow.locator('.workflow-card-edge[data-active][data-returning]').count()).toBe(1);
      expect(await page.getByRole('region', { name: '遷移', exact: true }).count()).toBe(0);
      await review.press('Enter');
      const blocked = transitions.getByRole('listitem').filter({ has: page.getByRole('button', { name: '中止', exact: true }) });
      const fullCondition = blocked.getByText(blockedCondition, { exact: true });
      expect(await fullCondition.isVisible()).toBe(false);
      await blocked.getByText('条件を表示', { exact: true }).press('Enter');
      await fullCondition.waitFor();
      expect(await fullCondition.textContent()).toBe(blockedCondition);
      await transitions.getByText('needs fix', { exact: true }).waitFor();
      await transitions.getByRole('button', { name: 'implement に戻る', exact: true }).press('Enter');
      await implement.and(page.locator(':focus')).waitFor();
      expect(await implement.getAttribute('aria-current')).toBe('step');
      expect(await flow.locator('.workflow-card-edge[data-active][data-returning]').count()).toBe(1);

      const selectedReturn = flow.locator('.workflow-card-edge[data-active][data-returning]');
      const controls = page.getByRole('group', { name: 'フローの表示操作', exact: true });
      const controlBounds = (await controls.boundingBox())!;
      expect(controlBounds.x).toBeGreaterThan(initialFlow.x);
      expect(controlBounds.y + controlBounds.height).toBeLessThan(initialFlow.y + initialFlow.height);
      await page.getByRole('button', { name: 'Workflow の設定', exact: true }).click();
      const settings = page.getByRole('dialog', { name: 'Workflow の設定', exact: true });
      await settings.waitFor();
      await controls.getByRole('button', { name: 'フローを拡大', exact: true }).press('Enter');
      await settings.waitFor({ state: 'hidden' });
      await controls.getByRole('button', { name: '元の表示', exact: true }).and(page.locator(':focus')).waitFor();
      const expandedFlow = (await flow.boundingBox())!;
      expect(expandedFlow.width).toBeGreaterThan(initialFlow.width);
      expect(expandedFlow.height).toBeGreaterThan(initialFlow.height);
      const inboxTab = page.getByRole('button', { name: 'Inbox を開く', exact: true });
      await inboxTab.click();
      await page.getByRole('complementary', { name: 'Inbox', exact: true }).waitFor();
      await page.keyboard.press('Escape');
      await inboxTab.and(page.locator(':focus')).waitFor();
      await selectedReturn.waitFor();
      await page.getByRole('button', { name: '元の表示', exact: true }).click();
      await selectedReturn.waitFor();

      const desktop = page.viewportSize()!;
      await page.setViewportSize({ width: 900, height: 760 });
      const ai = page.getByRole('button', { name: 'AIと作る', exact: true });
      await ai.click();
      await page.getByRole('button', { name: 'Workflow の設定', exact: true }).click();
      await settings.waitFor();
      await controls.getByRole('button', { name: 'フローを拡大', exact: true }).click();
      await settings.waitFor({ state: 'hidden' });
      await controls.getByRole('button', { name: '元の表示', exact: true }).click();
      await plan.press('Enter');
      await detail.waitFor();
      await controls.getByRole('button', { name: '全体を表示', exact: true }).click();
      await page.getByRole('button', { name: 'AIと作るを閉じる', exact: true }).click();
      await ai.and(page.locator(':focus')).waitFor();
      await page.getByRole('complementary', { name: 'AIと作る', exact: true }).waitFor({ state: 'hidden' });
      await closeDetails.click();
      await page.setViewportSize(desktop);

      await page.getByRole('button', { name: 'フローを拡大', exact: true }).click();
      await plan.click();
      const restoreFlow = page.getByRole('button', { name: '元の表示', exact: true });
      await restoreFlow.press('Escape');
      await detail.waitFor({ state: 'hidden' });
      await plan.and(page.locator(':focus')).waitFor();
      await restoreFlow.waitFor();
      await plan.press('Escape');
      await restoreFlow.waitFor({ state: 'hidden' });
      await page.getByRole('button', { name: 'フローを拡大', exact: true }).click();
      await page.getByRole('button', { name: '全体を表示', exact: true }).click();
      const originCard = (await plan.boundingBox())!;
      const originalReview = (await review.boundingBox())!;
      const moveX = originCard.x + originCard.width / 2 + 12;
      const moveY = originCard.y + originCard.height + 55 + originalReview.height / 2;
      const paths = flow.locator('.workflow-card-edge[data-active] path:first-child');
      const pathShapes = () => paths.evaluateAll((elements) =>
        elements.map((element) => Reflect.apply(Reflect.get(element, 'getAttribute'), element, ['d'])));
      const beforePaths = await pathShapes();
      await page.mouse.move(originalReview.x + originalReview.width / 2, originalReview.y + originalReview.height / 2);
      await page.mouse.down();
      await page.mouse.move(moveX, moveY, { steps: 8 });
      expect(await pathShapes()).not.toEqual(beforePaths);
      await page.mouse.up();
      const movedReview = (await review.boundingBox())!;
      expect(movedReview.x + movedReview.width / 2).toBeCloseTo(moveX, 0);
      expect(movedReview.y + movedReview.height / 2).toBeCloseTo(moveY, 0);
      expect(await detail.count()).toBe(0);
      expect(await page.getByRole('button', { name: '保存', exact: true }).count()).toBe(0);
      const vertical = await page.evaluate<boolean>(String.raw`(() => {
        const graph = document.querySelector('.workflow-card-viewport');
        const source = graph.querySelector('[aria-label="plan のステップを開く"]').getBoundingClientRect();
        const destination = graph.querySelector('[aria-label="review のステップを開く"]').getBoundingClientRect();
        const inside = (point, bounds) => point.x > bounds.left + 1 && point.x < bounds.right - 1
          && point.y > bounds.top + 1 && point.y < bounds.bottom - 1;
        return [...graph.querySelectorAll('.workflow-card-edge[data-active] path:first-child')].some((path) => {
          const matrix = path.getScreenCTM();
          const length = path.getTotalLength();
          const begin = path.getPointAtLength(0).matrixTransform(matrix);
          const end = path.getPointAtLength(length).matrixTransform(matrix);
          if (!(begin.x > source.left && begin.x < source.right && Math.abs(begin.y - source.bottom) < 2
            && end.x > destination.left && end.x < destination.right && Math.abs(end.y - destination.top) < 2)) return false;
          for (let distance = 0; distance <= length; distance += 2) {
            const point = path.getPointAtLength(distance).matrixTransform(matrix);
            if (inside(point, source) || inside(point, destination)) return false;
          }
          return true;
        });
      })()`);
      expect(vertical).toBe(true);
      const scrollPosition = () => flow.evaluate((panel) => ['scrollTop', 'scrollLeft'].map((key) => Number(Reflect.get(panel, key))));
      await review.click();
      await detail.getByRole('heading', { name: 'review', exact: true }).waitFor();
      const beforeClosing = await scrollPosition();
      await page.keyboard.press('Escape');
      await review.and(page.locator(':focus')).waitFor();
      expect(await scrollPosition()).toEqual(beforeClosing);
      const fit = page.getByRole('button', { name: '全体を表示', exact: true });
      const reset = page.getByRole('button', { name: '自動配置に戻す', exact: true });
      await reset.press('Enter');
      await reset.waitFor({ state: 'hidden' });
      expect.soft(await fit.and(page.locator(':focus')).count()).toBe(1);
      expect((await review.boundingBox())!.x).toBeCloseTo(originalReview.x, 0);

      await plan.click();
      await closeDetails.click();
      for (const side of ['left', 'right', 'below'] as const) {
        const source = (await plan.boundingBox())!;
        const target = (await implement.boundingBox())!;
        const x = side === 'below' ? target.x + target.width / 2
          : side === 'left' ? target.x - source.width / 2 - 10 : target.x + target.width + source.width / 2 + 10;
        const y = target.y + (side === 'below' ? target.height + source.height / 2 + 10 : target.height / 2);
        await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
        await page.mouse.down();
        await page.mouse.move(x, y, { steps: 8 });
        await page.mouse.up();
        const movedPlan = (await plan.boundingBox())!;
        expect(movedPlan.x + movedPlan.width / 2).toBeCloseTo(x, 0);
        expect(movedPlan.y + movedPlan.height / 2).toBeCloseTo(y, 0);
        const avoidsCards = await page.evaluate<boolean>(String.raw`(() => {
          const graph = document.querySelector('.workflow-card-viewport');
          const source = graph.querySelector('[aria-label="plan のステップを開く"]').getBoundingClientRect();
          const destination = graph.querySelector('[aria-label="implement のステップを開く"]').getBoundingClientRect();
          const vertical = source.top > destination.bottom;
          const forward = source.x < destination.x;
          const startX = forward ? source.right : source.left;
          const endX = forward ? destination.left : destination.right;
          const inside = (point, bounds) => point.x > bounds.left + 1 && point.x < bounds.right - 1
            && point.y > bounds.top + 1 && point.y < bounds.bottom - 1;
          return [...graph.querySelectorAll('.workflow-card-edge[data-active] path:first-child')].some((path) => {
            const matrix = path.getScreenCTM();
            const length = path.getTotalLength();
            const begin = path.getPointAtLength(0).matrixTransform(matrix);
            const end = path.getPointAtLength(length).matrixTransform(matrix);
            const connects = vertical
              ? Math.abs(begin.y - source.top) < 2 && Math.abs(end.y - destination.bottom) < 2
                && begin.x > source.left && begin.x < source.right && end.x > destination.left && end.x < destination.right
              : Math.abs(begin.x - startX) < 2 && Math.abs(end.x - endX) < 2
                && begin.y > source.top && begin.y < source.bottom && end.y > destination.top && end.y < destination.bottom;
            if (!connects) return false;
            for (let distance = 0; distance <= length; distance += 2) {
              const point = path.getPointAtLength(distance).matrixTransform(matrix);
              if (inside(point, source) || inside(point, destination)) return false;
            }
            return true;
          });
        })()`);
        expect.soft(avoidsCards).toBe(true);
        await reset.click();
      }
      await plan.click();
      await transitions.getByRole('listitem').filter({ hasText: 'skip implementation' })
        .getByRole('button', { name: 'review', exact: true }).click();
      await page.getByRole('button', { name: '元の表示', exact: true }).click();

      await page.getByRole('button', { name: 'YAML を編集', exact: true }).click();
      const yaml = page.getByRole('textbox', { name: 'Workflow YAML', exact: true });
      const source = await yaml.inputValue();
      await yaml.and(page.locator(':focus')).waitFor();
      expect(await yaml.evaluate((editor) => Reflect.get(editor, 'selectionStart'))).toBe(source.indexOf('name: review'));
      const stepPicker = page.getByRole('combobox', { name: 'YAML でステップへ移動' });
      await stepPicker.selectOption({ label: 'implement' });
      await yaml.and(page.locator(':focus')).waitFor();
      expect(await yaml.evaluate((editor) => Reflect.get(editor, 'selectionStart'))).toBe(source.indexOf('uses: implement-step'));
      await yaml.fill('name: [');
      expect(await stepPicker.isDisabled()).toBe(true);
      await page.getByRole('button', { name: '編集を取り消す', exact: true }).click();
      expect(await implement.getAttribute('aria-current')).toBe('step');

      await workflowPicker(page).click();
      await page.getByRole('button', { name: 'long-flow.yaml', exact: true }).click();
      await page.getByRole('button', { name: 'フローを拡大', exact: true }).click();
      const board = (await flow.boundingBox())!;
      const beforePan = await scrollPosition();
      await page.mouse.move(board.x + 30, board.y + 12);
      await page.mouse.down();
      await page.mouse.move(board.x + 5, board.y + 12);
      await page.mouse.up();
      expect((await scrollPosition())[1]).toBeGreaterThan(beforePan[1]!);
      const zoom = page.getByRole('button', { name: '拡大', exact: true });
      const originalWidth = (await card('step-0').boundingBox())!.width;
      await zoom.click();
      expect((await card('step-0').boundingBox())!.width).toBeGreaterThan(originalWidth);
      await page.getByRole('button', { name: '全体を表示', exact: true }).click();
      const deepEnd = card('step-26');
      const viewportRight = await flow.evaluate((element: { getBoundingClientRect: () => { x: number }; clientLeft: number; clientWidth: number }) =>
        element.getBoundingClientRect().x + element.clientLeft + element.clientWidth);
      const lastCard = (await deepEnd.boundingBox())!;
      expect(lastCard.x + lastCard.width).toBeLessThanOrEqual(viewportRight);
      await deepEnd.click();
      expect(await flow.locator('.workflow-card-edge[data-active][data-returning]').count()).toBe(1);
      await flow.getByText('条件 2 件', { exact: true }).waitFor();
      const continuing = transitions.getByRole('listitem').filter({ hasText: 'continue' });
      const backToStart = continuing.getByRole('button', { name: 'step-0 に戻る', exact: true });
      await transitions.getByRole('listitem').filter({ hasText: 'alternate cycle' })
        .getByRole('button', { name: 'step-0 に戻る', exact: true }).waitFor();
      await backToStart.click();
      await card('step-0').and(page.locator(':focus')).waitFor();
      await page.getByRole('button', { name: '元の表示', exact: true }).click();

      await page.setViewportSize({ width: 650, height: 650 });
      await page.getByRole('button', { name: '全体を表示', exact: true }).click();
      await deepEnd.click();
      await backToStart.click();
      const start = card('step-0');
      await start.and(page.locator(':focus')).waitFor();
      const visibleStart = (await start.boundingBox())!;
      const navigation = (await page.locator('.dashboard-navigation').boundingBox())!;
      expect(visibleStart.y + visibleStart.height / 2).toBeGreaterThan(navigation.y + navigation.height);
      expect(visibleStart.y + visibleStart.height).toBeLessThanOrEqual(650);

      await page.setViewportSize({ width: 390, height: 760 });
      await workflowPicker(page).click();
      await page.getByRole('button', { name: 'flow.yaml', exact: true }).click();
      await page.getByRole('button', { name: '全体を表示', exact: true }).click();
      await review.scrollIntoViewIfNeeded();
      const touchStart = (await review.boundingBox())!;
      const finger = { x: touchStart.x + touchStart.width / 2, y: touchStart.y + touchStart.height / 2 };
      const session = await page.context().newCDPSession(page);
      await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [finger] });
      await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: finger.x, y: finger.y + 35 }] });
      await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await session.detach();
      await page.getByRole('button', { name: '自動配置に戻す', exact: true }).waitFor();
      const touchEnd = (await review.boundingBox())!;
      expect(touchEnd.y - touchStart.y).toBeCloseTo(35, 0);
      expect(await detail.count()).toBe(0);
      await review.tap();
      await detail.getByRole('heading', { name: 'review', exact: true }).waitFor();
      const mobileDetails = (await detail.boundingBox())!;
      const mobileNavigation = (await page.locator('.dashboard-navigation').boundingBox())!;
      expect(mobileDetails.y).toBeGreaterThanOrEqual(mobileNavigation.y + mobileNavigation.height);
      expect(mobileDetails.y + mobileDetails.height).toBeLessThanOrEqual(760);
      const beforeMobileClose = await scrollPosition();
      await closeDetails.tap();
      await review.and(page.locator(':focus')).waitFor();
      expect(await scrollPosition()).toEqual(beforeMobileClose);
      expect(await page.evaluate(() => Number(Reflect.get(document.documentElement, 'scrollWidth')))).toBeLessThanOrEqual(390);
      await workflowPicker(page).click();
      await page.getByRole('button', { name: 'long-flow.yaml', exact: true }).click();
      await card('step-0').waitFor();
      expect(await page.getByRole('button', { name: '自動配置に戻す', exact: true }).count()).toBe(0);
    } finally {
      stepsResponse.release();
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('zooms the Workflow diagram around the pointer with Cmd and wheel', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-workflow-wheel-'));
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      mkdirSync(join(directory, 'workflows'));
      const routes = Array.from({ length: 8 }, (_unused, index) => `      - condition: Choice ${index}\n        next: branch-${index}\n`);
      const branches = Array.from({ length: 8 }, (_unused, index) => `  - name: branch-${index}\n    rules:\n      - condition: Next\n        next: branch-end\n`);
      writeFileSync(join(directory, 'workflows', 'wheel.yaml'), `name: wheel\nsteps:\n  - name: plan\n    rules:\n${routes.join('')}${branches.join('')}  - name: branch-end\n`);
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage({ viewport: { width: 1280, height: 850 } });
      openedPage = page;
      page.setDefaultTimeout(10_000);
      await page.goto(origin);
      await page.getByRole('button', { name: 'Workflow', exact: true }).click();
      await page.getByRole('button', { name: 'wheel.yaml', exact: true }).click();
      const flow = page.getByRole('region', { name: 'Workflow のフロー', exact: true });
      await flow.getByRole('button', { name: 'plan のステップを開く', exact: true }).waitFor();
      const bounds = (await flow.boundingBox())!;
      const pointer = { x: bounds.x + 210, y: bounds.y + 130 };
      await page.mouse.move(pointer.x, pointer.y);
      await page.mouse.wheel(0, 170);
      const scene = () => page.evaluate<{ scale: number; top: number; x: number; y: number }>(
        String.raw`((pointer) => {
          const panel = document.querySelector('.workflow-card-viewport');
          const map = panel.querySelector('.workflow-card-map');
          const scale = new DOMMatrixReadOnly(getComputedStyle(map).transform).a;
          const { left, top } = map.getBoundingClientRect();
          return { scale, top: panel.scrollTop, x: (pointer.x - left) / scale, y: (pointer.y - top) / scale };
        })(${JSON.stringify(pointer)})`);
      await expect.poll(async () => (await scene()).top).toBeGreaterThan(140);
      const before = await scene();
      expect(before.scale).toBe(1);

      await page.keyboard.down('Meta');
      await page.mouse.wheel(0, -110);
      await page.keyboard.up('Meta');
      await expect.poll(async () => (await scene()).scale).toBeGreaterThan(before.scale);
      const zoomed = await scene();
      expect(Math.abs(zoomed.x - before.x)).toBeLessThan(1);
      expect(Math.abs(zoomed.y - before.y)).toBeLessThan(1);

      const ignored = await page.evaluate<boolean[]>(String.raw`(() => {
        const panel = document.querySelector('.workflow-card-viewport');
        return [
          [panel, { deltaX: 30, metaKey: true }],
          [panel, { deltaY: -30, ctrlKey: true }],
          [panel, { deltaY: -30, ctrlKey: true, metaKey: true }],
          [document.body, { deltaY: -30, metaKey: true }],
        ].map(([target, options]) => target.dispatchEvent(new WheelEvent('wheel', {
          bubbles: true, cancelable: true, ...options,
        })));
      })()`);
      expect(ignored).toEqual([true, true, true, true]);
      expect((await scene()).scale).toBe(zoomed.scale);

      const handled = await page.evaluate<boolean>(String.raw`(async (pointer) => {
        const panel = document.querySelector('.workflow-card-viewport');
        let allHandled = true;
        for (let frame = 0; frame < 6; frame++) {
          await new Promise((resolve) => requestAnimationFrame(resolve));
          for (let tick = 0; tick < 10; tick++) {
            const uncancelled = panel.dispatchEvent(new WheelEvent('wheel', {
              bubbles: true, cancelable: true, metaKey: true, deltaY: 0.6, clientX: pointer.x, clientY: pointer.y,
            }));
            allHandled &&= !uncancelled;
          }
        }
        return allHandled;
      })(${JSON.stringify(pointer)})`);
      expect(handled).toBe(true);
      await expect.poll(async () => (await scene()).scale).toBeLessThan(zoomed.scale);
      const shrunk = await scene();
      expect(zoomed.scale - shrunk.scale).toBeGreaterThan(0.05);
      expect(Math.abs(shrunk.x - before.x)).toBeLessThan(1);
      expect(Math.abs(shrunk.y - before.y)).toBeLessThan(1);
      await page.getByRole('button', { name: '拡大', exact: true }).click();
      await expect.poll(async () => (await scene()).scale).toBeGreaterThan(shrunk.scale);
      await page.getByRole('button', { name: '全体を表示', exact: true }).click();
      await expect.poll(async () => {
        const fit = await scene();
        return { fits: fit.scale < 1, top: fit.top };
      }).toEqual({ fits: true, top: 0 });

      const plan = flow.getByRole('button', { name: 'plan のステップを開く', exact: true });
      const card = (await plan.boundingBox())!;
      const start = { x: card.x + card.width / 2, y: card.y + card.height / 2 };
      const scale = (await scene()).scale;
      await page.mouse.move(start.x, start.y);
      await page.mouse.down();
      await page.mouse.move(start.x + 28, start.y);
      await page.keyboard.down('Meta');
      await page.mouse.wheel(0, -110);
      await page.keyboard.up('Meta');
      await page.evaluate('new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      await page.mouse.move(start.x + 34, start.y);
      await page.mouse.up();

      expect((await scene()).scale).toBe(scale);
      expect((await plan.boundingBox())!.x - card.x).toBeCloseTo(34, 0);
    } finally {
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('keeps Workflow condition labels clear of each other and nearby arrows', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-workflow-labels-'));
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      mkdirSync(join(directory, 'workflows'));
      writeFileSync(join(directory, 'workflows', 'condition-labels.yaml'), `name: condition-labels
steps:
  - name: start
    rules:
      - condition: repeat this step
        next: start
      - condition: proceed to finish
        next: select
  - name: select
    rules:
      - condition: finished
        next: COMPLETE
`);
      writeFileSync(join(directory, 'workflows', 'return-labels.yaml'), `name: return-labels
steps:
  - name: plan
    rules:
      - condition: normal workflow
        next: normal
      - condition: repair is needed
        next: repair
  - name: normal
    rules:
      - condition: done
        next: COMPLETE
  - name: repair
    rules:
      - condition: repair is ready
        next: verify
  - name: verify
    rules:
      - condition: start again
        next: plan
      - condition: retry the repair
        next: repair
`);
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage({ viewport: { width: 1280, height: 850 } });
      openedPage = page;
      page.setDefaultTimeout(10_000);
      await page.goto(origin);
      await page.getByRole('button', { name: 'Workflow', exact: true }).click();
      await page.getByRole('button', { name: 'condition-labels.yaml', exact: true }).click();
      const graph = page.getByRole('region', { name: 'Workflow のフロー', exact: true });
      const start = graph.getByRole('button', { name: 'start のステップを開く', exact: true });
      const select = graph.getByRole('button', { name: 'select のステップを開く', exact: true });
      const repeatCondition = graph.getByText('repeat this step', { exact: true });
      const forwardCondition = graph.getByText('proceed to finish', { exact: true });
      await repeatCondition.waitFor();
      await forwardCondition.waitFor();
      const repeat = (await repeatCondition.boundingBox())!;
      const forward = (await forwardCondition.boundingBox())!;
      type Bounds = typeof repeat;
      const overlaps = (a: Bounds, b: Bounds) =>
        a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
      expect(overlaps(repeat, forward)).toBe(false);
      for (const step of [start, select]) {
        const bounds = (await step.boundingBox())!;
        expect(overlaps(repeat, bounds)).toBe(false);
        expect(overlaps(forward, bounds)).toBe(false);
      }

      await workflowPicker(page).click();
      await page.getByRole('button', { name: 'return-labels.yaml', exact: true }).click();
      await page.getByRole('button', { name: 'フローを拡大', exact: true }).click();
      await graph.getByRole('button', { name: 'verify のステップを開く', exact: true }).click();
      await page.keyboard.press('Escape');
      await graph.getByText('retry the repair', { exact: true }).waitFor();
      expect(await graph.locator('.workflow-card-edge[data-active][data-returning]').count()).toBe(2);
      const labelCoversLine = await page.evaluate<boolean>(String.raw`(() => {
        const graph = document.querySelector('.workflow-card-viewport');
        const label = [...graph.querySelectorAll('.workflow-card-condition')]
          .find((element) => element.textContent.trim() === 'retry the repair');
        const bounds = label.getBoundingClientRect();
        return [...graph.querySelectorAll('.workflow-card-edge[data-active] path:first-child')].some((path) => {
          const length = path.getTotalLength();
          const transform = path.getScreenCTM();
          for (let distance = 0; distance <= length; distance += 2) {
            const { x, y } = path.getPointAtLength(distance).matrixTransform(transform);
            if (x > bounds.left && x < bounds.right && y > bounds.top && y < bounds.bottom) return true;
          }
          return false;
        });
      })()`);
      expect(labelCoversLine).toBe(false);
    } finally {
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('reflects a settings field edit in the adjacent YAML pane before saving', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-settings-'));
    const path = join(directory, 'config.yaml');
    const original = 'language: ja  # the display language\n';
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      writeFileSync(path, original);
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage({ viewport: { width: 1440, height: 900 } });
      openedPage = page;
      page.setDefaultTimeout(10_000);
      await page.goto(origin);
      await page.getByRole('button', { name: '設定', exact: true }).click();
      const fields = page.getByRole('region', { name: '設定項目', exact: true });
      const yaml = page.getByRole('region', { name: 'YAML', exact: true });
      const language = fields.getByRole('combobox', { name: 'language', exact: true });
      await language.waitFor();
      const left = (await fields.boundingBox())!;
      const right = (await yaml.boundingBox())!;
      expect(left.x).toBeLessThan(right.x);
      expect(left.y).toBeCloseTo(right.y, 0);

      await language.selectOption({ label: 'en' });
      const changed = yaml.getByLabel('YAML プレビュー').locator('[data-active][data-modified] code');
      expect(await changed.textContent()).toBe('language: "en"  # the display language');
      expect(readFileSync(path, 'utf8')).toBe(original);

      await page.getByRole('button', { name: '保存', exact: true }).click();
      await page.getByRole('status').getByText('保存しました。', { exact: true }).waitFor();
      expect(readFileSync(path, 'utf8')).toBe('language: "en"  # the display language\n');
    } finally {
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('preserves the selected project and draft when its directory becomes unavailable', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-settings-'));
    const projectDirectory = join(directory, 'example-project');
    const offlineDirectory = join(directory, 'offline-project');
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let context: Awaited<ReturnType<Browser['newContext']>> | undefined;
    try {
      mkdirSync(join(projectDirectory, '.takt'), { recursive: true });
      writeFileSync(join(projectDirectory, '.takt', 'config.yaml'), 'concurrency: 2\n');
      const project = await registerProject({ globalConfigDirectory: directory, projectDirectory, command: 'ui' });
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      context = await (await getBrowser()).newContext();
      const page = await context.newPage();
      page.setDefaultTimeout(10_000);
      await page.goto(origin);
      const settings = page.getByRole('button', { name: '設定', exact: true });
      const agents = page.getByRole('button', { name: 'Agents', exact: true });
      const scope = page.getByLabel('設定の対象', { exact: true });
      const concurrency = page.getByRole('region', { name: '設定項目', exact: true }).getByLabel('concurrency', { exact: true });
      const save = page.getByRole('button', { name: '保存', exact: true });
      await settings.click();
      await scope.selectOption(project.id);
      await concurrency.fill('4');
      await agents.click();
      renameSync(projectDirectory, offlineDirectory);
      await settings.click();
      await page.getByRole('alert').getByText('このプロジェクトの設定は現在保存できません。').waitFor();
      expect(await scope.inputValue()).toBe(project.id);
      expect(await scope.locator('option:checked').textContent()).toBe('example-project（利用不可）');
      expect(await concurrency.inputValue()).toBe('4');
      expect(await save.isDisabled()).toBe(true);
      expect(readFileSync(join(offlineDirectory, '.takt', 'config.yaml'), 'utf8')).toBe('concurrency: 2\n');

      const localePage = await context.newPage();
      await localePage.goto(`${origin}/viewer`);
      await localePage.getByRole('button', { name: '表示言語を英語に切り替え', exact: true }).click();
      await page.getByRole('alert').getByText('Settings for this project cannot be saved right now.', { exact: true }).waitFor();
      const englishScope = page.getByLabel('Settings scope', { exact: true });
      expect(await englishScope.inputValue()).toBe(project.id);
      expect(await englishScope.locator('option:checked').textContent()).toBe('example-project (unavailable)');
      expect(await page.getByRole('region', { name: 'Settings fields', exact: true }).getByLabel('concurrency', { exact: true }).inputValue()).toBe('4');
      await localePage.getByRole('button', { name: 'Switch display language to Japanese', exact: true }).click();
      await page.getByRole('alert').getByText('このプロジェクトの設定は現在保存できません。', { exact: true }).waitFor();

      await scope.selectOption('');
      const confirmation = page.getByRole('dialog', { name: '未保存の変更があります', exact: true });
      await confirmation.waitFor();
      expect(await scope.inputValue()).toBe(project.id);
      await confirmation.getByRole('button', { name: 'キャンセル', exact: true }).click();
      expect(await scope.evaluate((element) => element === document.activeElement)).toBe(true);
      await agents.click();
      renameSync(offlineDirectory, projectDirectory);
      await settings.click();
      await page.getByRole('alert').getByText('このプロジェクトの設定は現在保存できません。').waitFor({ state: 'hidden' });
      expect(await concurrency.inputValue()).toBe('4');
      await save.click();
      await page.getByRole('status').getByText('保存しました。', { exact: true }).waitFor();
      expect(readFileSync(join(projectDirectory, '.takt', 'config.yaml'), 'utf8')).toBe('concurrency: 4\n');
    } finally {
      await context?.close();
      await closeBrowserFixture(undefined, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('translates settings fields and editing controls without resetting the YAML draft', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-settings-editor-language-'));
    const path = join(directory, 'config.yaml');
    const original = 'concurrency: 2\n';
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let context: Awaited<ReturnType<Browser['newContext']>> | undefined;
    let releaseYaml!: () => void;
    const pendingYaml = new Promise<void>((resolve) => { releaseYaml = resolve; });
    try {
      writeFileSync(path, original);
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      context = await (await getBrowser()).newContext();
      const localePage = await context.newPage();
      await localePage.goto(`${origin}/viewer`);
      const english = localePage.getByRole('button', { name: '表示言語を英語に切り替え', exact: true });
      const japanese = localePage.getByRole('button', { name: 'Switch display language to Japanese', exact: true });
      await english.click();
      const page = await context.newPage();
      page.setDefaultTimeout(5_000);
      await page.route('**/api/settings/yaml?*', async (route) => {
        await pendingYaml;
        await route.continue();
      }, { times: 1 });
      await page.goto(origin);
      await page.getByRole('button', { name: /^(?:Settings|設定)$/u }).click();
      await page.getByRole('region', { name: 'Settings fields', exact: true }).getByRole('status').getByText('Loading YAML…', { exact: true }).waitFor();

      await japanese.click();
      const japaneseFields = page.getByRole('region', { name: '設定項目', exact: true });
      await japaneseFields.getByRole('status').getByText('YAML を読み込んでいます…', { exact: true }).waitFor();
      releaseYaml();
      await japaneseFields.getByLabel('concurrency', { exact: true }).fill('4');
      await page.getByLabel('YAML プレビュー', { exact: true }).getByText('concurrency: 4', { exact: true }).waitFor();

      await english.click();
      const fields = page.getByRole('region', { name: 'Settings fields', exact: true });
      const preview = page.getByLabel('YAML preview', { exact: true });
      await preview.getByText('concurrency: 4', { exact: true }).waitFor();
      expect(await fields.getByLabel('concurrency', { exact: true }).inputValue()).toBe('4');
      const englishHelp = fields.getByLabel('Help for concurrency', { exact: true });
      await englishHelp.click();
      await fields.getByText(/maximum number of tasks that can run concurrently/u).waitFor();
      expect(await englishHelp.getAttribute('title')).toContain('maximum number of tasks');
      await japanese.click();
      const japaneseHelp = japaneseFields.getByLabel('concurrency の説明', { exact: true });
      await japaneseFields.getByText(/同時に実行できるタスクの上限/u).waitFor();
      expect(await japaneseHelp.getAttribute('title')).toContain('同時に実行できるタスクの上限');
      expect(await japaneseFields.getByLabel('concurrency', { exact: true }).inputValue()).toBe('4');
      await japaneseHelp.click();
      await english.click();
      await fields.getByLabel('Actions for concurrency', { exact: true }).click();
      await fields.getByRole('button', { name: 'Remove from settings', exact: true }).waitFor();
      await fields.getByRole('button', { name: 'Edit YAML', exact: true }).click();
      const edit = page.getByRole('dialog', { name: 'Edit YAML for concurrency', exact: true });
      expect(await edit.getByRole('textbox', { name: 'Field YAML', exact: true }).inputValue()).toContain('concurrency: 4');
      await edit.getByText(/maximum number of tasks/u).waitFor();
      await japanese.click();
      const japaneseEdit = page.getByRole('dialog', { name: 'concurrency の YAML を編集', exact: true });
      expect(await japaneseEdit.getByRole('textbox', { name: '項目の YAML', exact: true }).inputValue()).toContain('concurrency: 4');
      await japaneseEdit.getByText(/同時に実行できるタスクの上限/u).waitFor();
      await japaneseEdit.getByRole('button', { name: 'キャンセル', exact: true }).click();

      await english.click();
      await fields.getByText('Add unset fields', { exact: true }).click();
      const search = fields.getByRole('searchbox', { name: 'Search unset fields', exact: true });
      const japaneseSearch = japaneseFields.getByRole('searchbox', { name: '未設定の項目を検索', exact: true });
      await search.fill('language');
      await fields.getByRole('listitem').filter({ has: page.getByRole('button', { name: 'Add language', exact: true }) })
        .getByText(/interface and built-in prompts/u).waitFor();
      await japanese.click();
      await japaneseFields.getByRole('listitem').filter({ has: page.getByRole('button', { name: 'language を追加', exact: true }) })
        .getByText(/画面と組み込みプロンプト/u).waitFor();
      await english.click();
      await fields.getByRole('button', { name: 'Add language', exact: true }).click();
      const add = page.getByRole('dialog', { name: 'Add language', exact: true });
      await add.getByRole('combobox', { name: 'Value', exact: true }).waitFor();
      await add.getByText(/interface and built-in prompts/u).waitFor();
      await add.getByText('Default', { exact: true }).waitFor();
      await add.getByText('en', { exact: true }).and(add.locator('code')).waitFor();
      await add.getByText('Example', { exact: true }).waitFor();
      await add.getByRole('button', { name: 'Apply', exact: true }).waitFor();
      await japanese.click();
      const japaneseAdd = page.getByRole('dialog', { name: 'language を追加', exact: true });
      await japaneseAdd.getByText(/画面と組み込みプロンプト/u).waitFor();
      await japaneseAdd.getByText('既定値', { exact: true }).waitFor();
      await japaneseAdd.getByText('en', { exact: true }).and(japaneseAdd.locator('code')).waitFor();
      await japaneseAdd.getByRole('button', { name: 'キャンセル', exact: true }).click();

      await english.click();
      await search.fill('starting point');
      await fields.getByRole('button', { name: 'Add base_branch', exact: true }).waitFor();
      await japanese.click();
      await japaneseFields.getByText('一致する設定項目はありません。', { exact: true }).waitFor();
      expect(await japaneseSearch.inputValue()).toBe('starting point');
      await english.click();
      await fields.getByRole('button', { name: 'Add base_branch', exact: true }).click();
      const branch = page.getByRole('dialog', { name: 'Add base_branch', exact: true });
      await branch.getByText(/remote default branch/u).waitFor();
      await branch.getByText('base_branch: main', { exact: true }).waitFor();
      await branch.getByRole('textbox', { name: 'Value', exact: true }).fill('develop');
      await japanese.click();
      const japaneseBranch = page.getByRole('dialog', { name: 'base_branch を追加', exact: true });
      await japaneseBranch.getByText(/リモートの既定ブランチ/u).waitFor();
      await japaneseBranch.getByText('base_branch: main', { exact: true }).waitFor();
      expect(await japaneseBranch.getByRole('textbox', { name: '値', exact: true }).inputValue()).toBe('develop');
      await japaneseBranch.getByRole('button', { name: 'キャンセル', exact: true }).click();
      await english.click();
      expect(await fields.getByLabel('concurrency', { exact: true }).inputValue()).toBe('4');
      expect(await page.getByRole('button', { name: 'config.yaml', exact: true }).getAttribute('aria-pressed')).toBe('true');
      expect(readFileSync(path, 'utf8')).toBe(original);
    } finally {
      releaseYaml();
      await context?.close();
      await closeBrowserFixture(undefined, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('translates the auto-routing and Manager YAML examples without editing the saved values', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-settings-examples-'));
    const configPath = join(directory, 'config.yaml');
    const runtimePath = join(directory, 'runtime.yaml');
    const config = [
      'auto_routing:',
      '  strategy: balanced',
      '  router: {provider: codex, model: gpt-5.6-luna}',
      '  candidates:',
      '    - {name: coding, description: 実装とテスト, provider: codex, model: gpt-5.6-sol, routing_tier: medium}',
      '  default_pool: general',
      '  candidate_pools: {general: {candidates: [coding], fallback: coding}}',
      '',
    ].join('\n');
    const runtime = 'version: 1\n';
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let context: Awaited<ReturnType<Browser['newContext']>> | undefined;
    try {
      writeFileSync(configPath, config);
      writeFileSync(runtimePath, runtime);
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      context = await (await getBrowser()).newContext();
      const localePage = await context.newPage();
      await localePage.goto(`${origin}/viewer`);
      const english = localePage.getByRole('button', { name: '表示言語を英語に切り替え', exact: true });
      const japanese = localePage.getByRole('button', { name: 'Switch display language to Japanese', exact: true });
      const page = await context.newPage();
      page.setDefaultTimeout(5_000);
      await page.goto(origin);
      await page.getByRole('button', { name: '設定', exact: true }).click();
      const japaneseFields = page.getByRole('region', { name: '設定項目', exact: true });
      await japaneseFields.getByLabel('auto_routing の操作', { exact: true }).click();
      await japaneseFields.getByRole('button', { name: 'YAML を編集', exact: true }).click();
      const japaneseEdit = page.getByRole('dialog', { name: 'auto_routing の YAML を編集', exact: true });
      await japaneseEdit.locator('code').filter({ hasText: 'description: 実装とテスト' }).waitFor();
      const draft = await japaneseEdit.getByRole('textbox', { name: '項目の YAML', exact: true }).inputValue();
      await english.click();
      const edit = page.getByRole('dialog', { name: 'Edit YAML for auto_routing', exact: true });
      await edit.locator('code').filter({ hasText: 'description: Implementation and testing' }).filter({ hasText: 'name: coding' }).waitFor();
      expect(await edit.getByRole('textbox', { name: 'Field YAML', exact: true }).inputValue()).toBe(draft);
      await edit.getByRole('button', { name: 'Cancel', exact: true }).click();
      await page.getByRole('button', { name: 'runtime.yaml', exact: true }).click();
      const fields = page.getByRole('region', { name: 'Settings fields', exact: true });
      await fields.getByText('Add unset fields', { exact: true }).click();
      const manager = fields.getByRole('listitem').filter({ has: page.getByRole('button', { name: 'Add manager', exact: true }) });
      await manager.locator('code').filter({ hasText: 'step-end:' }).filter({ hasText: 'Correct clear departures' }).waitFor();
      await japanese.click();
      const japaneseManager = japaneseFields.getByRole('listitem').filter({ has: page.getByRole('button', { name: 'manager を追加', exact: true }) });
      await japaneseManager.locator('code').filter({ hasText: 'step-end:' }).filter({ hasText: '合意と担当タスクからの明白な逸脱' }).waitFor();
      expect(readFileSync(configPath, 'utf8')).toBe(config);
      expect(readFileSync(runtimePath, 'utf8')).toBe(runtime);
    } finally {
      await context?.close();
      await closeBrowserFixture(undefined, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('keeps the current target and YAML until discarding a settings draft', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-settings-'));
    const path = join(directory, 'config.yaml');
    const original = 'concurrency: 2\n';
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      writeFileSync(path, original);
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage();
      openedPage = page;
      page.setDefaultTimeout(10_000);
      await page.goto(origin);
      await page.getByRole('button', { name: '設定', exact: true }).click();
      const fields = page.getByRole('region', { name: '設定項目', exact: true });
      const concurrency = fields.getByLabel('concurrency', { exact: true });
      const config = page.getByRole('button', { name: 'config.yaml', exact: true });
      const runtime = page.getByRole('button', { name: 'runtime.yaml', exact: true });
      const confirmation = page.getByRole('dialog', { name: '未保存の変更があります', exact: true });
      await concurrency.fill('4');
      const desktop = page.viewportSize()!;
      const inboxTab = page.getByRole('button', { name: 'Inbox を開く', exact: true });
      const inbox = page.getByRole('complementary', { name: 'Inbox', exact: true });
      for (const width of [desktop.width, 390]) {
        await page.setViewportSize({ width, height: desktop.height });
        await inboxTab.click();
        await inbox.getByRole('heading', { name: 'Inbox', exact: true }).and(page.locator(':focus')).waitFor();
        expect(await page.getByRole('button', { name: 'Goals', exact: true }).count()).toBe(0);
        await page.keyboard.press('Escape');
        await inboxTab.and(page.locator(':focus')).waitFor();
        await inbox.waitFor({ state: 'hidden' });
        expect(await concurrency.inputValue()).toBe('4');
        expect(await config.getAttribute('aria-pressed')).toBe('true');
      }
      await page.setViewportSize(desktop);
      await runtime.click();
      await confirmation.waitFor();
      expect(await config.getAttribute('aria-pressed')).toBe('true');
      expect(await concurrency.inputValue()).toBe('4');
      await page.keyboard.press('Escape');
      await confirmation.waitFor({ state: 'hidden' });
      expect(await runtime.evaluate((element) => element === document.activeElement)).toBe(true);
      expect(await concurrency.inputValue()).toBe('4');

      await runtime.click();
      await clickDialogBackdrop(page, confirmation);
      await confirmation.waitFor({ state: 'hidden' });
      await runtime.and(page.locator(':focus')).waitFor();
      expect(await concurrency.inputValue()).toBe('4');

      await runtime.click();
      await confirmation.getByRole('button', { name: '破棄して切り替える', exact: true }).click();
      await fields.getByRole('button', { name: 'version を追加', exact: true }).waitFor();
      expect(await runtime.getAttribute('aria-pressed')).toBe('true');
      await config.click();
      await concurrency.waitFor();
      expect(await concurrency.inputValue()).toBe('2');
      expect(readFileSync(path, 'utf8')).toBe(original);
    } finally {
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('adds required and complex runtime settings through the catalog and removes a value', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-settings-'));
    const path = join(directory, 'runtime.yaml');
    const header = '---\r\n# runtime notes\r\n';
    const footer = '... # end notes\r\n';
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let context: Awaited<ReturnType<Browser['newContext']>> | undefined;
    try {
      writeFileSync(path, header + footer);
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      context = await (await getBrowser()).newContext();
      const page = await context.newPage();
      page.setDefaultTimeout(10_000);
      await page.goto(origin);
      await page.getByRole('button', { name: '設定', exact: true }).click();
      await page.getByRole('button', { name: 'runtime.yaml', exact: true }).click();
      const fields = page.getByRole('region', { name: '設定項目', exact: true });
      const save = page.getByRole('button', { name: '保存', exact: true });
      const saved = page.getByRole('status').getByText('保存しました。', { exact: true });
      await fields.getByRole('button', { name: 'version を追加', exact: true }).click();
      const version = page.getByRole('dialog', { name: 'version を追加', exact: true });
      await version.getByRole('combobox', { name: '値', exact: true }).selectOption({ label: '1' });
      await version.getByRole('button', { name: '適用', exact: true }).click();
      await fields.getByText('未設定の項目を追加', { exact: true }).click();
      await fields.getByRole('searchbox', { name: '未設定の項目を検索', exact: true }).fill('provider');
      await fields.getByRole('button', { name: 'provider を追加', exact: true }).click();
      const provider = page.getByRole('dialog', { name: 'provider を追加', exact: true });
      await provider.getByText(/プロファイルと、ステップや内部エージェントへの割り当て/u).waitFor();
      await provider.getByText('固定値なし', { exact: true }).waitFor();
      const providerYaml = 'provider:\n  profiles: {}\n';
      await provider.getByRole('textbox', { name: '項目の YAML', exact: true }).fill(providerYaml);
      const localePage = await context.newPage();
      await localePage.goto(`${origin}/viewer`);
      await localePage.getByRole('button', { name: '表示言語を英語に切り替え', exact: true }).click();
      const englishProvider = page.getByRole('dialog', { name: 'Add provider', exact: true });
      await englishProvider.getByText(/AI profiles and their assignments/u).waitFor();
      await englishProvider.getByText('No fixed default', { exact: true }).waitFor();
      expect(await englishProvider.getByRole('textbox', { name: 'Field YAML', exact: true }).inputValue()).toBe(providerYaml);
      expect(await page.getByRole('button', { name: 'runtime.yaml', exact: true }).getAttribute('aria-pressed')).toBe('true');
      await localePage.getByRole('button', { name: 'Switch display language to Japanese', exact: true }).click();
      await provider.getByRole('button', { name: 'キャンセル', exact: true }).click();
      await fields.getByRole('searchbox', { name: '未設定の項目を検索', exact: true }).fill('companion');
      await fields.getByRole('button', { name: 'companion を追加', exact: true }).click();
      const companion = page.getByRole('dialog', { name: 'companion を追加', exact: true });
      await companion.getByRole('textbox', { name: '項目の YAML', exact: true }).fill('companion:\n  enabled: false  # keep this note\n');
      await companion.getByRole('button', { name: '適用', exact: true }).click();
      await save.click();
      await saved.waitFor();
      expect(readFileSync(path, 'utf8')).toBe(header + 'version: 1\r\ncompanion:\r\n  enabled: false  # keep this note\r\n' + footer);

      await fields.getByLabel('companion の操作', { exact: true }).click();
      await fields.getByRole('button', { name: '設定から削除', exact: true }).click();
      await save.click();
      await saved.waitFor();
      expect(readFileSync(path, 'utf8')).toBe(header + 'version: 1\r\n' + footer);

      await fields.getByLabel('version の操作', { exact: true }).click();
      await fields.getByRole('button', { name: '設定から削除', exact: true }).click();
      await save.click();
      await saved.waitFor();
      expect(readFileSync(path, 'utf8')).toBe(header + footer);
    } finally {
      await context?.close();
      await closeBrowserFixture(undefined, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest.each(['', '  '])('preserves the YAML BOM, neighboring keys and comments at indentation %j', async (indent) => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-settings-'));
    const path = join(directory, 'config.yaml');
    const prefix = indent === '' ? '\uFEFF' : '\uFEFF---\r\n';
    const rootLines = (...lines: string[]) => lines.map((line) => `${indent}${line}\r\n`).join('');
    const managerLines = ['manager:', '  auto_run: true', '  # manager trailing comment'];
    const manager = rootLines(...managerLines);
    const baseBranch = '\r\n' + rootLines('# Base branch rationale') + '\r\n' + rootLines('base_branch: main');
    const footer = '... # end notes\r\n';
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      writeFileSync(path, prefix + rootLines('language: ja') + manager + baseBranch + footer);
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage();
      openedPage = page;
      page.setDefaultTimeout(10_000);
      await page.goto(origin);
      await page.getByRole('button', { name: '設定', exact: true }).click();
      const fields = page.getByRole('region', { name: '設定項目', exact: true });
      const save = page.getByRole('button', { name: '保存', exact: true });
      const saved = page.getByRole('status').getByText('保存しました。', { exact: true });
      await fields.getByText('未設定の項目を追加', { exact: true }).click();
      const search = fields.getByRole('searchbox', { name: '未設定の項目を検索', exact: true });
      await search.fill('AI');
      await fields.getByRole('button', { name: 'model を追加', exact: true }).waitFor();
      await search.fill('concurrency');
      await fields.getByRole('button', { name: 'concurrency を追加', exact: true }).click();
      const adding = page.getByRole('dialog', { name: 'concurrency を追加', exact: true });
      await adding.getByText('同時に実行できるタスクの上限です。', { exact: false }).waitFor();
      await adding.getByText('既定値', { exact: true }).locator('..').getByText('1', { exact: true }).waitFor();
      await adding.getByText('concurrency: 2', { exact: true }).waitFor();
      await adding.getByRole('spinbutton', { name: '値', exact: true }).fill('2');
      await adding.getByRole('button', { name: '適用', exact: true }).click();
      const hint = fields.getByLabel('concurrency の説明', { exact: true });
      expect(await hint.getAttribute('title')).toContain('同時に実行できるタスクの上限');
      await page.setViewportSize({ width: 850, height: 800 });
      await hint.focus();
      await hint.press('Enter');
      const tooltip = fields.getByText('同時に実行できるタスクの上限です。', { exact: false });
      await tooltip.waitFor();
      const row = fields.locator('.settings-yaml-configured').filter({ has: page.getByLabel('concurrency の説明', { exact: true }) });
      const rowBounds = await row.boundingBox();
      const tooltipBounds = await tooltip.boundingBox();
      if (rowBounds === null || tooltipBounds === null) throw new Error('Expected the settings hint and row to be visible');
      expect(tooltipBounds.x).toBeGreaterThanOrEqual(rowBounds.x);
      await hint.press('Escape');
      await page.setViewportSize({ width: 1280, height: 720 });
      await fields.getByLabel('language の操作', { exact: true }).click();
      await fields.getByRole('button', { name: '設定から削除', exact: true }).click();

      await fields.getByLabel('manager の操作', { exact: true }).click();
      await fields.getByRole('button', { name: 'YAML を編集', exact: true }).click();
      const editing = page.getByRole('dialog', { name: 'manager の YAML を編集', exact: true });
      const fragment = editing.getByRole('textbox', { name: '項目の YAML', exact: true });
      const scopedManager = managerLines.join('\n') + '\n';
      expect(await fragment.inputValue()).toBe(scopedManager);
      await fragment.fill(scopedManager.replace('true', 'false'));
      await editing.getByRole('button', { name: '適用', exact: true }).click();
      await save.click();
      await saved.waitFor();
      expect(readFileSync(path, 'utf8')).toBe(prefix + manager.replace('true', 'false') + baseBranch + rootLines('concurrency: 2') + footer);

      await fields.getByRole('button', { name: '設定から削除', exact: true }).click();
      await save.click();
      await saved.waitFor();
      expect(readFileSync(path, 'utf8')).toBe(prefix + baseBranch + rootLines('concurrency: 2') + footer);
    } finally {
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('previews profile creation and both tag assignments before explicitly saving the runtime draft', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-runtime-chat-'));
    const configPath = join(directory, 'config.yaml');
    const path = join(directory, 'runtime.yaml');
    const config = 'language: ja\n';
    const original = [
      'version: 1', 'provider:',
      '  defaults: {profile: base}',
      '  profiles: {base: {provider: codex, model: base-model, options: {reasoning_effort: low}}}',
      '  targets: {tags: {coding: {profile: base}, review: {profile: base}}}',
      'loop_analysis: {enabled: true, output: file}', '',
    ].join('\n');
    const astra = { provider: 'codex', model: 'astra', options: { reasoning_effort: 'medium' } };
    const sol = { provider: 'codex', model: 'sol', options: { reasoning_effort: 'high' } };
    const target = { scope: 'global', file: 'runtime.yaml' };
    const agent = vi.spyOn(agentUsecases, 'executeIsolatedStructuredInternalAgent').mockResolvedValue({
      persona: 'settings-editor', content: '', status: 'done', timestamp: new Date(),
      structuredOutput: { message: 'コーディングとレビューの割り当てを変更します。', changes: [
        { ...target, op: 'add', path: ['provider', 'profiles', 'astra-medium'], valueJson: JSON.stringify(astra) },
        { ...target, op: 'add', path: ['provider', 'profiles', 'sol-high'], valueJson: JSON.stringify(sol) },
        { ...target, op: 'replace', path: ['provider', 'targets', 'tags', 'coding', 'profile'], valueJson: '"astra-medium"' },
        { ...target, op: 'replace', path: ['provider', 'targets', 'tags', 'review', 'profile'], valueJson: '"sol-high"' },
        { ...target, op: 'remove', path: ['loop_analysis', 'output'] },
      ] },
    });
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      writeFileSync(configPath, config);
      writeFileSync(path, original);
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage({ viewport: { width: 1480, height: 900 } });
      openedPage = page;
      page.setDefaultTimeout(5_000);
      await page.goto(origin);
      await page.getByRole('button', { name: '設定', exact: true }).click();
      await page.getByRole('button', { name: 'runtime.yaml', exact: true }).click();
      await page.getByRole('button', { name: 'YAML を直接編集', exact: true }).click();
      const yaml = page.getByRole('textbox', { name: '設定 YAML', exact: true });
      expect(await yaml.inputValue()).toBe(original);
      await page.getByRole('button', { name: 'AIに相談', exact: true }).click();
      const chat = page.getByRole('complementary', { name: 'AIに相談', exact: true });
      const input = chat.getByRole('textbox', { name: 'AI へのメッセージ', exact: true });
      await input.fill('コーディングに Astra medium、レビューに sol high を割り当てたい。ループ分析の出力先の上書きは削除して。');
      await input.press('Enter');
      await vi.waitFor(() => expect(agent).toHaveBeenCalledOnce());
      const [, prompt] = agent.mock.calls[0]!;
      expect(prompt.includes('base-model')).toBe(true);
      const proposal = chat.getByRole('region', { name: '設定の変更案', exact: true });
      await proposal.waitFor({ timeout: 3_000 });
      expect(await proposal.getByRole('listitem').count()).toBe(5);
      for (const key of ['provider.profiles.astra-medium', 'provider.profiles.sol-high']) {
        const row = proposal.getByRole('listitem').filter({ has: page.getByText(key, { exact: true }) });
        expect(await row.locator('ins').textContent()).toMatch(/(?:medium|high)/u);
      }
      for (const [tag, profile] of [['coding', 'astra-medium'], ['review', 'sol-high']]) {
        const row = proposal.getByRole('listitem').filter({
          has: page.getByText(`provider.targets.tags.${tag}.profile`, { exact: true }),
        });
        expect(await row.locator('del').textContent()).toMatch(/base/u);
        expect(await row.locator('ins').textContent()).toContain(profile);
      }
      const deletion = proposal.getByRole('listitem').filter({ has: page.getByText('loop_analysis.output', { exact: true }) });
      expect(await deletion.locator('del').textContent()).toMatch(/file/u);
      expect(await deletion.textContent()).toMatch(/削除/u);
      expect(readFileSync(path, 'utf8')).toBe(original);
      expect(await yaml.inputValue()).toBe(original);

      await proposal.getByRole('button', { name: '下書きに反映', exact: true }).click();
      const draft = await yaml.inputValue();
      expect(parseDocument(draft).toJS()).toMatchObject({
        provider: { profiles: { 'astra-medium': astra, 'sol-high': sol },
          targets: { tags: { coding: { profile: 'astra-medium' }, review: { profile: 'sol-high' } } } },
      });
      expect(readFileSync(path, 'utf8')).toBe(original);
      await page.getByRole('button', { name: '保存', exact: true }).click();
      await page.getByRole('status').getByText('保存しました。', { exact: true }).waitFor();
      expect(readFileSync(path, 'utf8')).toBe(draft);
      expect(readFileSync(configPath, 'utf8')).toBe(config);
      expect(compileRuntimeProviderEnvironment(loadRuntimeProviderFileAt(path)?.provider).providerRouting?.tags).toMatchObject({
        coding: { model: 'astra', providerOptions: { codex: { reasoningEffort: 'medium' } } },
        review: { model: 'sol', providerOptions: { codex: { reasoningEffort: 'high' } } },
      });
    } finally {
      agent.mockRestore();
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('hides saved credentials from Settings YAML, the chat transcript and the proposed diff', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-settings-credentials-'));
    const configPath = join(directory, 'config.yaml');
    const runtimePath = join(directory, 'runtime.yaml');
    // Use the same fake values and YAML forms as the HTTP privacy test.
    const configSecret = 'fixture-alpha';
    const runtimeSecret = 'fixture-beta';
    const config = `provider: mock\n"openai_api_key": |-\n  ${configSecret}\nmodel: "${runtimeSecret}"\n`;
    const beforeUrl = 'https://example.invalid/mcp';
    const afterUrl = 'https://example.invalid/new-mcp';
    const runtime = `version: 1\nmcp: {servers: {demo: {type: http, url: '${beforeUrl}', headers: {Authorization: 'Bearer ${runtimeSecret}'}}}}\n`;
    const agent = vi.spyOn(agentUsecases, 'executeIsolatedStructuredInternalAgent').mockResolvedValueOnce({
      persona: 'settings-editor', content: '', status: 'done', timestamp: new Date(),
      structuredOutput: {
        message: `MCP の接続先を更新します。${configSecret} ${runtimeSecret}`,
        changes: [{ scope: 'global', file: 'runtime.yaml', op: 'replace', path: ['mcp', 'servers', 'demo', 'url'], valueJson: JSON.stringify(afterUrl) }],
      },
    }).mockResolvedValueOnce({
      persona: 'settings-editor', content: '', status: 'done', timestamp: new Date(),
      structuredOutput: { message: '接続先の説明です。', changes: [] },
    });
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      writeFileSync(configPath, config);
      writeFileSync(runtimePath, runtime);
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage();
      openedPage = page;
      page.setDefaultTimeout(5_000);
      await page.goto(origin);
      await page.getByRole('button', { name: '設定', exact: true }).click();
      const rawButton = page.getByRole('button', { name: 'YAML を直接編集', exact: true });
      const yaml = page.getByRole('textbox', { name: '設定 YAML', exact: true });
      await rawButton.click();
      const configEditor = await yaml.inputValue();
      expect(configEditor).toContain('"openai_api_key": "[REDACTED]"');
      expect(configEditor.includes(configSecret)).toBe(false);
      expect.soft(parseDocument(configEditor).get('model')).not.toBe(runtimeSecret);

      await page.getByRole('button', { name: 'runtime.yaml', exact: true }).click();
      await rawButton.click();
      const runtimeEditor = await yaml.inputValue();
      expect(runtimeEditor).toContain('Authorization: "[REDACTED]"');
      expect(runtimeEditor.includes(runtimeSecret)).toBe(false);

      await page.getByRole('button', { name: 'AIに相談', exact: true }).click();
      const chat = page.getByRole('complementary', { name: 'AIに相談', exact: true });
      const input = chat.getByRole('textbox', { name: 'AI へのメッセージ', exact: true });
      const firstQuestion = 'MCP の接続先だけを更新して。';
      await input.fill(`${configSecret} と ${runtimeSecret} を見かけました。${firstQuestion}`);
      await input.press('Enter');
      const proposal = chat.getByRole('region', { name: '設定の変更案', exact: true });
      await proposal.waitFor();
      expect(await proposal.locator('del').textContent()).toContain(beforeUrl);
      expect(await proposal.locator('ins').textContent()).toContain(afterUrl);
      expect(await proposal.textContent()).toContain('mcp.servers.demo.url');
      const transcript = chat.getByRole('log');
      const userTurn = transcript.getByText(firstQuestion, { exact: false });
      const assistantTurn = transcript.getByText('MCP の接続先を更新します。', { exact: false });
      expect.soft(await userTurn.innerText()).not.toMatch(/fixture-alpha|fixture-beta/iu);
      expect.soft(await assistantTurn.innerText()).not.toMatch(/fixture-alpha|fixture-beta/iu);

      const followUp = '接続先を説明して。';
      const sent = waitForSettingsModelRequest(page, followUp);
      await input.fill(followUp);
      await input.press('Enter');
      const { history } = (await sent).postDataJSON() as { history: { role: string; text: string }[] };
      expect(history).toEqual([
        { role: 'user', text: expect.stringContaining(firstQuestion) },
        { role: 'assistant', text: expect.stringContaining('MCP の接続先を更新します。') },
      ]);
      for (const { role, text } of history) expect.soft(text, role).not.toMatch(/fixture-alpha|fixture-beta/iu);
      await transcript.getByText('接続先の説明です。', { exact: true }).waitFor();
      expect.soft(await userTurn.innerText()).not.toMatch(/fixture-alpha|fixture-beta/iu);
      expect.soft(await assistantTurn.innerText()).not.toMatch(/fixture-alpha|fixture-beta/iu);

      await proposal.getByRole('button', { name: '下書きに反映', exact: true }).click();
      expect((await yaml.inputValue()).includes(runtimeSecret)).toBe(false);
      expect(readFileSync(runtimePath, 'utf8')).toBe(runtime);
      await page.getByRole('button', { name: '保存', exact: true }).click();
      await page.getByRole('status').getByText('保存しました。', { exact: true }).waitFor();
      expect(parseDocument(readFileSync(runtimePath, 'utf8')).toJS()).toEqual(parseDocument(runtime.replace(beforeUrl, afterUrl)).toJS());
      expect(readFileSync(configPath, 'utf8')).toBe(config);
    } finally {
      agent.mockRestore();
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest.each([false, true])('shares a selected path for one turn when the next consultation fails=%s', async (fails) => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-settings-paths-'));
    const value = 'synthetic-path-credential';
    const shared = `/private/sample-project/${value}/worktree`;
    const maskedShared = '/private/sample-project/[REDACTED]/worktree';
    const other = '/private/other-project';
    const extension = '/private/demo.ts';
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    const response = (message: string) => ({
      persona: 'settings-editor', content: '', status: 'done' as const, timestamp: new Date(),
      structuredOutput: { message, changes: [] },
    });
    const agent = vi.spyOn(agentUsecases, 'executeIsolatedStructuredInternalAgent')
      .mockResolvedValueOnce(response('通常の相談です。'))
      .mockResolvedValueOnce(response(`共有されたパスは ${shared} と ${extension} です。`));
    if (fails) agent.mockResolvedValueOnce({ ...response(''), status: 'error' });
    agent.mockResolvedValueOnce(response('共有を終了しました。'));
    try {
      writeFileSync(join(directory, 'runtime.yaml'), [
        'version: 1', 'provider:',
        '  defaults: {profile: base}',
        '  profiles:',
        '    base: {provider: mock, model: local}',
        `    example: {provider: pi, options: {extensions: ['${extension}', '/private/other.ts', 'npm:@sample/demo', 'git:https://example.invalid/demo']}}`,
        '  assignments: {local: {defaults: {profile: base}}}',
        `  directories: {"${shared}": local, "${other}": local}`, '',
      ].join('\n'));
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage();
      openedPage = page;
      await page.goto(origin);
      await page.getByRole('button', { name: '設定', exact: true }).click();
      await page.getByRole('button', { name: 'runtime.yaml', exact: true }).click();
      await page.getByRole('button', { name: 'AIに相談', exact: true }).click();
      const chat = page.getByRole('complementary', { name: 'AIに相談', exact: true });
      const input = chat.getByRole('textbox', { name: 'AI へのメッセージ', exact: true });
      const transcript = chat.getByRole('log');
      async function consult(message: string, answer: string) {
        await input.fill(message);
        await input.press('Enter');
        await transcript.getByText(answer, { exact: true }).waitFor();
      }

      await consult('今のモデルは？', '通常の相談です。');
      await chat.getByText('この相談で共有するローカルパス', { exact: true }).click();
      const path = chat.getByRole('checkbox', { name: shared, exact: true });
      await path.check();
      const extensionPath = chat.getByRole('checkbox', { name: extension, exact: true });
      await extensionPath.check();
      await consult(`選択したディレクトリの割り当てと拡張は？ OPENAI_API_KEY="${value}"`,
        `共有されたパスは ${maskedShared} と ${extension} です。`);
      expect(await path.isChecked()).toBe(false);
      expect(await extensionPath.isChecked()).toBe(false);
      const followUp = 'モデルに関する相談に戻ります。';
      if (fails) {
        const failed = page.waitForResponse((reply) => new URL(reply.url()).pathname === '/api/settings/chat' && reply.status() === 502);
        await input.fill(followUp);
        await input.press('Enter');
        await failed;
        await chat.getByRole('alert').waitFor();
        expect(await input.inputValue()).toBe(followUp);
        const visible = await transcript.innerText();
        expect(visible).not.toContain('/private/sample-project');
        expect(visible).not.toContain('/worktree');
        expect(visible).not.toContain(extension);
      }
      const nextRequest = waitForSettingsModelRequest(page, followUp);
      await consult(followUp, '共有を終了しました。');

      expect(agent).toHaveBeenCalledTimes(fails ? 4 : 3);
      const [initial, selected, following] = agent.mock.calls.map(([, prompt]) => JSON.parse(prompt));
      const retried = JSON.parse(agent.mock.calls.at(-1)![1]);
      expect(initial.draft.provider.directories).toEqual({});
      expect(selected.draft.provider.directories).toEqual({ [maskedShared]: 'local' });
      expect(following.draft.provider.directories).toEqual({});
      const hiddenExtensions = ['[LOCAL PATH]', '[LOCAL PATH]', 'npm:@sample/demo', 'git:https://example.invalid/demo'];
      expect(initial.draft.provider.profiles.example.options.extensions).toEqual(hiddenExtensions);
      expect(selected.draft.provider.profiles.example.options.extensions).toEqual([extension, ...hiddenExtensions.slice(1)]);
      expect(following.draft.provider.profiles.example.options.extensions).toEqual(hiddenExtensions);
      expect(JSON.stringify(following.history)).not.toContain(shared);
      expect(JSON.stringify(following.history)).not.toContain('/private/sample-project');
      expect(JSON.stringify(following.history)).not.toContain('/worktree');
      expect(JSON.stringify(following.history)).not.toContain(extension);
      expect(retried.history).toEqual(following.history);
      const submittedHistory = JSON.stringify((await nextRequest).postDataJSON().history);
      expect(submittedHistory).not.toContain('/private/sample-project');
      expect(submittedHistory).not.toContain('/worktree');
      expect(submittedHistory).not.toContain(extension);
      expect(await transcript.innerText()).not.toContain('/private/sample-project');
      expect(await transcript.innerText()).not.toContain('/worktree');
      expect(JSON.stringify(selected)).not.toContain(value);
      expect(JSON.stringify(selected)).not.toContain(other);
    } finally {
      agent.mockRestore();
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('keeps both old and recent 4,000-character Settings turns when sharing is revoked', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-settings-long-path-'));
    const shared = '/tmp';
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let page: Page | undefined;
    let turn = 0;
    const agent = vi.spyOn(agentUsecases, 'executeIsolatedStructuredInternalAgent').mockImplementation(async () => ({
      persona: 'settings-editor', content: '', status: 'done' as const, timestamp: new Date(),
      structuredOutput: { message: `応答 ${++turn}`, changes: [] },
    }));
    try {
      writeFileSync(join(directory, 'config.yaml'), 'provider: mock\nworktree_dir: /tmp\n');
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const opened = await openBrowserPage();
      page = opened;
      const requests: SettingsChatRequest[] = [];
      page.on('request', (request) => {
        if (new URL(request.url()).pathname === '/api/settings/chat') requests.push(request.postDataJSON());
      });
      await page.goto(origin);
      await page.getByRole('button', { name: '設定', exact: true }).click();
      await page.getByRole('button', { name: 'AIに相談', exact: true }).click();
      const chat = page.getByRole('complementary', { name: 'AIに相談', exact: true });
      const input = chat.getByRole('textbox', { name: 'AI へのメッセージ', exact: true });
      const log = chat.getByRole('log');
      await chat.getByText('この相談で共有するローカルパス', { exact: true }).click();
      const checkbox = chat.getByRole('checkbox', { name: shared, exact: true });
      async function consult(message: string, share: boolean) {
        if (share) await checkbox.check();
        const next = turn + 1;
        await input.fill(message);
        await input.press('Enter');
        await log.getByText(`応答 ${next}`, { exact: true }).waitFor();
      }
      const long = (prefix: string) => `${prefix} ${shared} `.padEnd(3999, '字') + '尾';
      const first = long('古い発言');
      const recent = long('直近の発言');
      await consult(first, true);
      for (let index = 0; index < 6; index++) await consult(`設定を確認 ${index}`, true);
      await consult(recent, true);
      await consult('共有したパスを確認', true);
      expect(JSON.parse(agent.mock.lastCall![1]).history).toContainEqual({ role: 'user', text: recent });
      expect(await log.innerText()).toContain(first);
      expect(await log.innerText()).toContain(recent);

      requests.length = 0;
      await consult('共有せずに相談を続ける', false);
      const protectedText = (message: string) => message.replace(shared, '[LOCAL PATH]').slice(0, 4000);
      const texts = requests.flatMap((request) => [...request.history, ...(request.historyToProtect ?? [])]).map((entry) => entry.text);
      expect(texts).toContain(protectedText(first));
      expect(texts).toContain(protectedText(recent));
      expect(texts.every((value) => value.length <= 4000 && !value.includes(shared))).toBe(true);
      const sent = JSON.parse(agent.mock.lastCall![1]).history;
      expect(sent).toHaveLength(12);
      expect(sent).toContainEqual({ role: 'user', text: protectedText(recent) });
      expect(await log.innerText()).toContain(protectedText(first));
      expect(await log.innerText()).toContain(protectedText(recent));
      expect(await log.innerText()).not.toContain(shared);
      await consult('共有解除後の次の相談', false);
      expect(JSON.stringify(JSON.parse(agent.mock.lastCall![1]).history)).not.toContain(shared);
    } finally {
      agent.mockRestore();
      await closeBrowserFixture(page, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest.each(['success', 'failure', 'credential', 'credential failure', 'model credential', 'unsafe model proposal', 'cancelled protection'] as const)(
    'rechecks a displayed Settings proposal on a %s follow-up', async (outcome) => {
      const directory = mkdtempSync(join(tmpdir(), 'takt-browser-settings-proposal-privacy-'));
      const path = join(directory, 'config.yaml');
      const value = 'fixture-proposal-before';
      const source = `provider: mock\nmodel: ${value}\n`;
      let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
      let page: Page | undefined;
      const answer = (message: string, changes: readonly Record<string, unknown>[] = []) => ({
        persona: 'settings-editor', content: '', status: 'done' as const, timestamp: new Date(),
        structuredOutput: { message, changes },
      });
      const failed = outcome.includes('failure');
      const safe = outcome === 'success' || outcome === 'failure';
      const outputValue = 'fixture-proposal-output';
      const unsafeModelProposal = outcome === 'unsafe model proposal';
      const cancelled = outcome === 'cancelled protection';
      const oldResponseReady = deferResponse();
      const releaseOldResponse = deferResponse();
      const oldResponseHandled = deferResponse();
      const agent = vi.spyOn(agentUsecases, 'executeIsolatedStructuredInternalAgent')
        .mockResolvedValueOnce(answer('モデルの変更を提案します。', [
          { op: 'replace', scope: 'global', file: 'config.yaml', path: ['model'], valueJson: '"public-model"' },
        ]))
        .mockResolvedValueOnce({
          ...answer(outcome === 'model credential' ? `確認しました。OPENAI_API_KEY=${value}`
            : unsafeModelProposal ? `OPENAI_API_KEY=${outputValue}` : '確認しました。', unsafeModelProposal || cancelled
            ? [{ op: 'replace', scope: 'global', file: 'config.yaml', path: ['model'], valueJson: JSON.stringify(cancelled ? 'new-model' : outputValue) }] : []),
          status: failed ? 'error' : 'done',
        });
      try {
        writeFileSync(path, source);
        server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
        const origin = await listenWebUiServer(server, 0);
        page = await openBrowserPage();
        await page.goto(origin);
        await page.getByRole('button', { name: '設定', exact: true }).click();
        const toggle = page.getByRole('button', { name: 'AIに相談', exact: true });
        await toggle.click();
        const chat = page.getByRole('complementary', { name: 'AIに相談', exact: true });
        const input = chat.getByRole('textbox', { name: 'AI へのメッセージ', exact: true });
        const proposal = chat.getByRole('region', { name: '設定の変更案', exact: true });
        await input.fill('別のモデルを提案してください。');
        await input.press('Enter');
        await proposal.waitFor();
        expect(await proposal.locator('del').innerText()).toContain(value);
        const first = JSON.parse(agent.mock.calls[0]![1]);
        expect(first.draft.model).toBe(value);
        await input.press('Escape');
        await toggle.click();
        if (cancelled) {
          const oldMessage = `先の相談を中断します。 OPENAI_API_KEY=${value}`;
          await page.route('**/api/settings/chat?*', async (route) => {
            const body = route.request().postDataJSON() as SettingsChatRequest;
            if (body.message !== oldMessage || body.historyToProtect === undefined) return route.continue();
            const response = await route.fetch();
            expect(response.status()).toBe(200);
            oldResponseReady.release();
            await releaseOldResponse.promise;
            try { await route.fulfill({ response }); }
            finally { oldResponseHandled.release(); }
          });
          await input.fill(oldMessage);
          await input.press('Enter');
          await oldResponseReady.promise;
          expect(await proposal.count()).toBe(0);
          await chat.getByRole('button', { name: '中断', exact: true }).click();
          const retry = '別のモデルを再提案してください。';
          const sent = waitForSettingsModelRequest(page, retry);
          await input.fill(retry);
          await input.press('Enter');
          expect((await sent).postDataJSON().existingProposal).toBeUndefined();
          await proposal.getByText('new-model', { exact: false }).waitFor();
          releaseOldResponse.release();
          await oldResponseHandled.promise;
          expect(await proposal.locator('ins').innerText()).toContain('new-model');
          expect(await proposal.innerText()).not.toContain(value);
          expect(JSON.parse(agent.mock.calls[1]![1]).draft.model).toBe('[REDACTED]');
          expect(agent).toHaveBeenCalledTimes(2);
          expect(readFileSync(path, 'utf8')).toBe(source);
          return;
        }
        const message = outcome === 'credential' || outcome === 'credential failure'
          ? `現在の設定を確認してください。 OPENAI_API_KEY=${value}` : '現在の設定を確認してください。';
        const sent = waitForSettingsModelRequest(page, message);
        await input.fill(message);
        await input.press('Enter');
        const request = (await sent).postDataJSON() as SettingsChatRequest;
        expect(request.conversationId).toBeDefined();
        expect(request.existingProposal?.changes).toContainEqual({ op: 'replace', path: ['model'], before: value, after: 'public-model' });
        if (failed) await chat.getByRole('alert').waitFor();
        else if (unsafeModelProposal) await chat.getByRole('log').getByText('credentials.yaml', { exact: false }).waitFor();
        else await chat.getByRole('log').getByText('確認しました。', { exact: false }).waitFor();
        const apply = chat.getByRole('button', { name: '下書きに反映', exact: true });
        if (safe) {
          await apply.click();
          await chat.getByRole('status').getByText('下書きに反映しました。', { exact: false }).waitFor();
        } else {
          expect(await proposal.count()).toBe(0);
          expect(await apply.count()).toBe(0);
          expect(await chat.innerText()).not.toContain(unsafeModelProposal ? outputValue : value);
        }
        expect(agent).toHaveBeenCalledTimes(2);
        expect(readFileSync(path, 'utf8')).toBe(source);
      } finally {
        releaseOldResponse.release();
        agent.mockRestore();
        await closeBrowserFixture(page, server);
        rmSync(directory, { recursive: true, force: true });
      }
    });

  browserRegressionTest('keeps a Settings consultation when reopening its drawer and releases it on reload', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-settings-lifetime-'));
    const path = join(directory, 'config.yaml');
    const value = 'fixture-drawer-model';
    const source = `provider: mock\nmodel: ${value}\nconcurrency: 2\n`;
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let page: Page | undefined;
    const clock = vi.spyOn(Date, 'now');
    const agent = vi.spyOn(agentUsecases, 'executeIsolatedStructuredInternalAgent')
      .mockImplementation(async (_prompt, input) => ({
        persona: 'settings-editor', content: '', status: 'done', timestamp: new Date(),
        structuredOutput: { message: `回答 ${JSON.parse(input).message}`, changes: [] },
      }));
    try {
      writeFileSync(path, source);
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      page = await openBrowserPage();
      await page.goto(origin);
      await page.getByRole('button', { name: '設定', exact: true }).click();
      const toggle = page.getByRole('button', { name: 'AIに相談', exact: true });
      const chat = page.getByRole('complementary', { name: 'AIに相談', exact: true });
      const input = chat.getByRole('textbox', { name: 'AI へのメッセージ', exact: true });
      const transcript = chat.getByRole('log');
      await toggle.click();
      const initial = `設定を確認します。OPENAI_API_KEY=${value}`;
      const initialRequest = waitForSettingsModelRequest(page, initial);
      await input.fill(initial);
      await input.press('Enter');
      const { conversationId } = (await initialRequest).postDataJSON() as SettingsChatRequest;
      expect(conversationId).toBeDefined();
      await transcript.getByText(/回答/u).waitFor();
      await input.press('Escape');
      clock.mockReturnValue(Date.now() + 31 * 60_000);
      await toggle.click();
      expect(await transcript.innerText()).toContain('回答');
      const followUp = '引き続き設定を確認します。';
      const followUpRequest = waitForSettingsModelRequest(page, followUp);
      await input.fill(followUp);
      await input.press('Enter');
      expect((await followUpRequest).postDataJSON().conversationId).toBe(conversationId);
      await transcript.getByText(`回答 ${followUp}`, { exact: true }).waitFor();
      const prompt = JSON.parse(agent.mock.calls[1]![1]);
      expect(JSON.stringify(prompt.savedSettings['config.yaml'].fields.model)).not.toContain(value);
      expect(prompt.draft.model).toBe('[REDACTED]');
      expect(await transcript.innerText()).not.toContain(value);

      writeFileSync(path, source.replace('concurrency: 2', 'concurrency: 3'));
      await input.fill('変更後の設定を確認します。');
      await input.press('Enter');
      await chat.getByRole('alert').waitFor();
      const released = page.waitForResponse((response) => response.request().method() === 'DELETE'
        && new URL(response.url()).pathname === '/api/settings/chat/consultations');
      await chat.getByRole('button', { name: '読み直す', exact: true }).click();
      const releasedResponse = await released;
      expect(releasedResponse.status()).toBe(200);
      expect(releasedResponse.request().postDataJSON()).toEqual({ conversationId });
      await toggle.click();
      const renewed = '読み直した設定を確認します。';
      const newRequest = waitForSettingsModelRequest(page, renewed);
      await input.fill(renewed);
      await input.press('Enter');
      expect((await newRequest).postDataJSON().conversationId).not.toBe(conversationId);
      await transcript.getByText(`回答 ${renewed}`, { exact: true }).waitFor();
      expect(JSON.parse(agent.mock.calls[2]![1]).draft.model).toBe(value);
    } finally {
      clock.mockRestore();
      agent.mockRestore();
      await closeBrowserFixture(page, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('releases a Settings consultation whose opening response arrives after switching files', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-settings-opening-'));
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let page: Page | undefined;
    const opening = deferResponse();
    const finishOpening = deferResponse();
    const agent = vi.spyOn(agentUsecases, 'executeIsolatedStructuredInternalAgent');
    try {
      writeFileSync(join(directory, 'config.yaml'), 'provider: mock\nconcurrency: 2\n');
      writeFileSync(join(directory, 'runtime.yaml'), 'version: 1\n');
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      page = await openBrowserPage();
      let oldId: string | undefined;
      const chatRequests: SettingsChatRequest[] = [];
      page.on('request', (request) => {
        if (new URL(request.url()).pathname === '/api/settings/chat') chatRequests.push(request.postDataJSON());
      });
      await page.route('**/api/settings/chat/consultations?*', async (route) => {
        const response = await route.fetch();
        expect(response.status()).toBe(200);
        oldId = (await response.json()).conversationId;
        opening.release();
        await finishOpening.promise;
        await route.fulfill({ response });
      });
      await page.goto(origin);
      await page.getByRole('button', { name: '設定', exact: true }).click();
      const toggle = page.getByRole('button', { name: 'AIに相談', exact: true });
      await toggle.click();
      const chat = page.getByRole('complementary', { name: 'AIに相談', exact: true });
      const input = chat.getByRole('textbox', { name: 'AI へのメッセージ', exact: true });
      await input.fill('今の設定を確認します。');
      await input.press('Enter');
      await opening.promise;
      expect(oldId).toBeDefined();
      await page.getByRole('button', { name: 'runtime.yaml', exact: true }).click();
      await toggle.click();
      await chat.getByText('runtime.yaml', { exact: true }).waitFor();
      await input.fill('切り替え先の下書き');
      const released = page.waitForResponse((response) => response.request().method() === 'DELETE'
        && new URL(response.url()).pathname === '/api/settings/chat/consultations');
      finishOpening.release();
      const releasedResponse = await released;
      expect(releasedResponse.status()).toBe(200);
      expect(releasedResponse.request().postDataJSON()).toEqual({ conversationId: oldId });
      expect(chatRequests).toEqual([]);
      expect(agent).not.toHaveBeenCalled();
      expect(await input.inputValue()).toBe('切り替え先の下書き');
      expect(await chat.getByRole('log').textContent()).toBe('');
    } finally {
      finishOpening.release();
      agent.mockRestore();
      await closeBrowserFixture(page, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('keeps both spellings of an MCP query secret out of the Settings editor and proposal', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-settings-mcp-query-'));
    const path = join(directory, 'runtime.yaml');
    const encoded = 'fixture%2Bvalue';
    const decoded = 'fixture+value';
    const source = [
      'version: 1', 'provider: {defaults: {profile: base}, profiles: {base: {provider: mock}}}',
      `mcp: {servers: {demo: {type: http, url: "https://example.invalid/mcp?token=${encoded}"}}}`, '',
    ].join('\n');
    const config = `concurrency: 2\nworktree_dir: "/tmp/${decoded}"\n`;
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let page: Page | undefined;
    const agent = vi.spyOn(agentUsecases, 'executeIsolatedStructuredInternalAgent').mockResolvedValue({
      persona: 'settings-editor', content: '', status: 'done', timestamp: new Date(),
      structuredOutput: { message: '作業先を変更します。', changes: [
        { op: 'replace', scope: 'global', file: 'config.yaml', path: ['worktree_dir'], valueJson: '"/tmp/public"' },
      ] },
    });
    try {
      writeFileSync(path, source);
      writeFileSync(join(directory, 'config.yaml'), config);
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      page = await openBrowserPage();
      await page.goto(origin);
      await page.getByRole('button', { name: '設定', exact: true }).click();
      await page.getByRole('button', { name: 'YAML を直接編集', exact: true }).click();
      const yaml = page.getByRole('textbox', { name: '設定 YAML', exact: true });
      await yaml.waitFor();
      expect(await yaml.inputValue()).not.toContain(decoded);
      await page.getByRole('button', { name: 'AIに相談', exact: true }).click();
      const chat = page.getByRole('complementary', { name: 'AIに相談', exact: true });
      const input = chat.getByRole('textbox', { name: 'AI へのメッセージ', exact: true });
      await input.fill('作業先の変更を提案してください。');
      await input.press('Enter');
      const proposal = chat.getByRole('region', { name: '設定の変更案', exact: true });
      await proposal.waitFor();
      expect(await proposal.locator('ins').innerText()).toContain('/tmp/public');
      for (const published of [await proposal.innerText(), agent.mock.calls[0]![1]]) {
        expect(published).not.toContain(decoded);
        expect(published).not.toContain(encoded);
      }
      expect(readFileSync(path, 'utf8')).toBe(source);
      expect(readFileSync(join(directory, 'config.yaml'), 'utf8')).toBe(config);
    } finally {
      agent.mockRestore();
      await closeBrowserFixture(page, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest.each(['guidance', 'success', 'failure', 'ordinary value', 'model credential', 'ordinary response'] as const)(
    'updates old and recent Settings chat turns after a %s consultation', async (outcome) => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-settings-history-'));
    const config = join(directory, 'config.yaml');
    const source = 'provider: mock\nconcurrency: 2\n';
    const value = 'synthetic-old-turn';
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    const answer = (message: string) => ({
      persona: 'settings-editor', content: '', status: 'done' as const, timestamp: new Date(),
      structuredOutput: { message, changes: [] },
    });
    const agent = vi.spyOn(agentUsecases, 'executeIsolatedStructuredInternalAgent');
    for (let turn = 0; turn < 7; turn++) {
      agent.mockResolvedValueOnce(answer(turn === 0 ? `古い回答 ${value}` : turn === 6 ? `直近の回答 ${value}` : `通常回答 ${turn}`));
    }
    if (outcome === 'success') agent.mockResolvedValueOnce(answer('設定を確認しました。'));
    if (outcome === 'failure' || outcome === 'ordinary value') agent.mockResolvedValueOnce({ ...answer(''), status: 'error' });
    if (outcome === 'model credential') agent.mockResolvedValueOnce(answer(`OPENAI_API_KEY=${value}`));
    if (outcome === 'ordinary response') agent.mockResolvedValueOnce(answer(`モデル名は ${value}`));
    agent.mockResolvedValueOnce(answer('次の相談にも回答しました。'));
    try {
      writeFileSync(config, source);
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage();
      openedPage = page;
      await page.goto(origin);
      await page.getByRole('button', { name: '設定', exact: true }).click();
      await page.getByRole('button', { name: 'AIに相談', exact: true }).click();
      const chat = page.getByRole('complementary', { name: 'AIに相談', exact: true });
      const input = chat.getByRole('textbox', { name: 'AI へのメッセージ', exact: true });
      const transcript = chat.getByRole('log');
      async function consult(message: string, reply: string) {
        await input.fill(message);
        await input.press('Enter');
        await transcript.getByText(reply, { exact: true }).waitFor();
      }
      await consult(`古い質問 ${value}`, `古い回答 ${value}`);
      for (let turn = 1; turn < 6; turn++) await consult(`通常質問 ${turn}`, `通常回答 ${turn}`);
      await consult(`直近の質問 ${value}`, `直近の回答 ${value}`);
      expect(await transcript.getByText(new RegExp(value, 'u')).count()).toBe(4);

      const question = `並列実行数を確認したい。OPENAI_API_KEY=${value}`;
      const ordinaryQuestion = `モデル ${value} の並列実行数を確認したい。`;
      const modelQuestion = '設定をもう一度確認したい。';
      const modelRecognizes = outcome === 'model credential';
      const ordinaryResponse = outcome === 'ordinary response';
      if (outcome === 'guidance') {
        await consult(`API キーを設定に入れて。OPENAI_API_KEY=${value}`,
          '認証情報は credentials.yaml または環境変数に設定してください。');
      } else if (outcome === 'success') {
        await consult(question, '設定を確認しました。');
      } else if (modelRecognizes || ordinaryResponse) {
        const modelResponse = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/settings/chat'
          && response.request().postDataJSON()?.message === modelQuestion
          && response.request().postDataJSON()?.historyToProtect === undefined);
        await consult(modelQuestion, modelRecognizes ? 'OPENAI_API_KEY=[REDACTED]' : `モデル名は ${value}`);
        const reply = await (await modelResponse).json();
        const prompt = JSON.parse(agent.mock.calls[7]![1]);
        expect(prompt.message).toBe(modelQuestion);
        expect(prompt.history).toHaveLength(12);
        expect(prompt.history).not.toContainEqual({ role: 'user', text: `古い質問 ${value}` });
        if (modelRecognizes) expect(reply.history.slice(-2)).toEqual([
          { role: 'user', text: '直近の質問 [REDACTED]' }, { role: 'assistant', text: '直近の回答 [REDACTED]' },
        ]);
      } else {
        const failed = page.waitForResponse((reply) => new URL(reply.url()).pathname === '/api/settings/chat' && reply.status() === 502);
        await input.fill(outcome === 'ordinary value' ? ordinaryQuestion : question);
        await input.press('Enter');
        await failed;
        await chat.getByRole('alert').waitFor();
        expect(await chat.getByRole('region', { name: '設定の変更案' }).count()).toBe(0);
      }
      expect(await input.inputValue()).toBe(outcome === 'ordinary value' ? ordinaryQuestion : '');
      const expectedValue = outcome === 'ordinary value' || ordinaryResponse ? value : '[REDACTED]';
      const displayed = await transcript.innerText();
      let position = -1;
      for (const [turn, role] of [
        ['古い質問', 'user'], ['古い回答', 'assistant'], ['直近の質問', 'user'], ['直近の回答', 'assistant'],
      ] as const) {
        const index = displayed.indexOf(`${turn} ${expectedValue}`);
        expect(index, turn).toBeGreaterThan(position);
        expect(await transcript.locator(`[data-role="${role}"]`).getByText(`${turn} ${expectedValue}`, { exact: true }).count()).toBe(1);
        position = index;
      }
      if (expectedValue !== value) expect(displayed).not.toContain(value);

      const retry = '並列実行数の相談に戻ります。';
      const nextRequest = waitForSettingsModelRequest(page, retry);
      await consult(retry, '次の相談にも回答しました。');
      expect(agent).toHaveBeenCalledTimes(outcome === 'guidance' ? 8 : 9);
      const prompt = JSON.parse(agent.mock.calls.at(-1)![1]);
      expect(prompt.history).toHaveLength(12);
      expect(prompt.history).toContainEqual({ role: 'user', text: `直近の質問 ${expectedValue}` });
      expect(prompt.history).toContainEqual({ role: 'assistant', text: `直近の回答 ${expectedValue}` });
      const nextBody = (await nextRequest).postDataJSON();
      expect(nextBody.message).toBe(retry);
      expect(nextBody.history).toEqual(prompt.history);
      expect(prompt.message).toBe(retry);
      if (expectedValue !== value) expect(JSON.stringify(prompt)).not.toContain(value);
      expect(readFileSync(config, 'utf8')).toBe(source);
    } finally {
      agent.mockRestore();
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest.each(['boundary', 'guidance', 'wrong target', 'invalid JSON', 'save', 'batch failure', 'batch cancellation'] as const)(
    'handles model-triggered Settings history protection for %s', async (outcome) => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-settings-response-history-'));
    const path = join(directory, 'config.yaml');
    const source = 'provider: mock\nconcurrency: 2\n';
    const value = 'synthetic-response-history';
    const question = '今の設定を確認してください。';
    const retry = '改めて設定を確認してください。';
    const interrupted = outcome === 'batch failure' || outcome === 'batch cancellation';
    const turnCount = interrupted ? 13 : outcome === 'boundary' ? 6 : 7;
    const held = deferResponse();
    const release = deferResponse();
    const protectionBatches: number[] = [];
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let page: Page | undefined;
    const answer = (message: string, changes: readonly Record<string, unknown>[] = []) => ({
      persona: 'settings-editor', content: '', status: 'done' as const, timestamp: new Date(),
      structuredOutput: { message, changes },
    });
    const agent = vi.spyOn(agentUsecases, 'executeIsolatedStructuredInternalAgent')
      .mockResolvedValue(answer('再相談に回答しました。'));
    for (let turn = 0; turn < turnCount; turn++) {
      agent.mockResolvedValueOnce(answer(turn === 0 ? `最初の回答 ${value}`
        : turn === turnCount - 1 ? `直近の回答 ${value}` : `途中の回答 ${turn}`));
    }
    const change = outcome === 'guidance' ? [{ op: 'add', scope: 'global', file: 'config.yaml', path: ['model'], valueJson: JSON.stringify(value) }]
      : outcome === 'wrong target' ? [{ op: 'replace', scope: 'global', file: 'runtime.yaml', path: ['version'], valueJson: '1' }]
        : [{ op: 'replace', scope: 'global', file: 'config.yaml', path: ['concurrency'], valueJson: outcome === 'invalid JSON' ? '{' : '3' }];
    agent.mockResolvedValueOnce(answer(`OPENAI_API_KEY=${value}`, change));
    try {
      writeFileSync(path, source);
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const opened = await openBrowserPage();
      page = opened;
      let modelStarted = false;
      await page.route('**/api/settings/chat?*', async (route) => {
        const body = route.request().postDataJSON() as SettingsChatRequest;
        if (body.message !== question) return route.continue();
        if (body.historyToProtect === undefined) modelStarted = true;
        else if (modelStarted) {
          protectionBatches.push(body.historyToProtect.length);
          expect(body.history).toEqual([]);
          if (outcome === 'invalid JSON' && protectionBatches.length === 1) {
            held.release();
            await release.promise;
          }
          if (interrupted && protectionBatches.length === 2) {
            const protectedResponse = await route.fetch();
            expect(protectedResponse.status()).toBe(200);
            held.release();
            await release.promise;
            if (outcome === 'batch failure') return route.fulfill({ status: 503, json: { error: '履歴の保護に失敗しました。' } });
            return route.fulfill({ response: protectedResponse });
          }
        }
        return route.continue();
      });
      await page.goto(origin);
      await page.getByRole('button', { name: '設定', exact: true }).click();
      await page.getByRole('button', { name: 'AIに相談', exact: true }).click();
      const chat = page.getByRole('complementary', { name: 'AIに相談', exact: true });
      const input = chat.getByRole('textbox', { name: 'AI へのメッセージ', exact: true });
      const log = chat.getByRole('log');
      const proposal = chat.getByRole('region', { name: '設定の変更案', exact: true });
      async function submit(message: string) {
        await input.fill(message);
        await input.press('Enter');
      }
      const protectedHistory: SettingsChatMessage[] = [];
      for (let turn = 0; turn < turnCount; turn++) {
        const marker = turn === 0 ? '最初' : turn === turnCount - 1 ? '直近' : undefined;
        const questionText = marker === undefined ? `途中の質問 ${turn}` : `${marker}の質問 ${value}`;
        const answerText = marker === undefined ? `途中の回答 ${turn}` : `${marker}の回答 ${value}`;
        await submit(questionText);
        await log.getByText(answerText, { exact: true }).waitFor();
        protectedHistory.push(
          { role: 'user', text: questionText.replace(value, '[REDACTED]') },
          { role: 'assistant', text: answerText.replace(value, '[REDACTED]') },
        );
      }

      const modelResult = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/settings/chat'
        && response.request().postDataJSON()?.message === question
        && response.request().postDataJSON()?.historyToProtect === undefined);
      await submit(question);
      const result = await modelResult;
      const expectedStatus = outcome === 'wrong target' ? 422 : outcome === 'invalid JSON' ? 502 : 200;
      expect(result.status()).toBe(expectedStatus);
      expect(JSON.parse(agent.mock.calls[turnCount]![1]).history).toHaveLength(12);
      if (outcome === 'wrong target') {
        expect(await result.json()).toMatchObject({ detail: { key: 'settings.wrongTarget', reprotectHistory: true } });
        await chat.getByRole('alert').getByText('AI の変更案が現在の編集先と一致しません。').waitFor();
      } else if (outcome === 'invalid JSON') {
        expect(await result.json()).toMatchObject({ detail: { key: 'settings.chatFailed', reprotectHistory: true } });
        await held.promise;
        expect(await log.innerText()).not.toContain(value);
        expect(await proposal.count()).toBe(0);
        release.release();
        await log.getByText('直近の回答 [REDACTED]', { exact: true }).waitFor();
        await chat.getByRole('alert').waitFor();
      } else if (outcome === 'guidance') {
        expect(await result.json()).toMatchObject({ credentialGuidance: true, proposal: null, reprotectHistory: true });
        await log.getByText('認証情報は credentials.yaml または環境変数に設定してください。', { exact: true }).waitFor();
      } else if (interrupted) {
        await held.promise;
        expect(protectionBatches).toEqual([12, 2]);
        await log.getByText('最初の回答 [REDACTED]', { exact: true }).waitFor();
        if (outcome === 'batch cancellation') {
          await chat.getByRole('button', { name: '中断', exact: true }).click();
        } else {
          release.release();
          await chat.getByRole('alert').getByText('履歴の保護に失敗しました。').waitFor();
        }
        expect(await settingsTranscriptTurns(log)).toEqual([...protectedHistory.slice(0, 12), ...protectedHistory.slice(-12)]);
        expect(await proposal.count()).toBe(0);
        expect(await input.inputValue()).toBe('');
        expect(agent).toHaveBeenCalledTimes(turnCount + 1);
        const nextRequest = waitForSettingsModelRequest(page, retry);
        await submit(retry);
        await log.getByText('再相談に回答しました。', { exact: true }).waitFor();
        release.release();
        await page.unrouteAll({ behavior: 'wait' });
        expect(await settingsTranscriptTurns(log)).toEqual([
          ...protectedHistory, { role: 'user', text: retry }, { role: 'assistant', text: '再相談に回答しました。' },
        ]);
        const nextBody = (await nextRequest).postDataJSON() as SettingsChatRequest;
        expect(nextBody.conversationId).toEqual(expect.any(String));
        expect(nextBody.conversationId).toBe((result.request().postDataJSON() as SettingsChatRequest).conversationId);
        expect(nextBody.history).toEqual(protectedHistory.slice(-12));
        expect(await proposal.count()).toBe(0);
        expect(agent).toHaveBeenCalledTimes(turnCount + 2);
        expect(JSON.parse(agent.mock.calls.at(-1)![1]).history).toEqual(protectedHistory.slice(-12));
      } else {
        await log.getByText('OPENAI_API_KEY=[REDACTED]', { exact: true }).waitFor();
        await proposal.getByRole('button', { name: '下書きに反映', exact: true }).waitFor();
      }

      const visible = await log.innerText();
      expect(visible).not.toContain(value);
      for (const label of ['最初の質問', '最初の回答', '直近の質問', '直近の回答']) expect(visible).toContain(`${label} [REDACTED]`);
      if (!interrupted) expect(agent).toHaveBeenCalledTimes(turnCount + 1);
      if (outcome === 'boundary') expect(protectionBatches).toEqual([]);
      if (outcome === 'guidance' || outcome === 'wrong target' || outcome === 'invalid JSON') {
        expect(await proposal.count()).toBe(0);
        expect(protectionBatches).toEqual(outcome === 'guidance' ? [2] : [12, 2]);
      }
      expect(readFileSync(path, 'utf8')).toBe(source);
      if (outcome === 'save') {
        expect(protectionBatches).toEqual([2]);
        await proposal.getByRole('button', { name: '下書きに反映', exact: true }).click();
        expect(readFileSync(path, 'utf8')).toBe(source);
        await chat.getByRole('button', { name: 'AIに相談を閉じる', exact: true }).click();
        await page.getByRole('button', { name: '保存', exact: true }).click();
        await page.getByRole('status').getByText('保存しました。', { exact: true }).waitFor();
        expect(readFileSync(path, 'utf8')).toBe(source.replace('concurrency: 2', 'concurrency: 3'));
      }
    } finally {
      release.release();
      agent.mockRestore();
      await closeBrowserFixture(page, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest.each(['unchanged', 'target', 'ordinary value', 'related', 'related without proposal', 'fetch failure', 'second conflict',
    'batch failure', 'batch cancellation'] as const)(
    'handles a model response when Settings revisions are %s', async (scenario) => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-settings-response-conflict-'));
    const path = join(directory, 'config.yaml');
    const source = 'provider: mock\nconcurrency: 2\n';
    const value = 'synthetic-conflict-history';
    const question = '設定をもう一度確認したい。';
    const started = deferResponse();
    const release = deferResponse();
    const heldBatch = deferResponse();
    const releaseBatch = deferResponse();
    const interrupted = scenario === 'batch failure' || scenario === 'batch cancellation';
    const related = scenario === 'related' || scenario === 'related without proposal';
    const rechecks: SettingsChatRequest[] = [];
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let page: Page | undefined;
    const answer = (message: string, changes: readonly Record<string, unknown>[] = []) => ({
      persona: 'settings-editor', content: '', status: 'done' as const, timestamp: new Date(),
      structuredOutput: { message, changes },
    });
    const agent = vi.spyOn(agentUsecases, 'executeIsolatedStructuredInternalAgent').mockResolvedValue(answer('再相談に回答しました。'));
    for (let turn = 0; turn < 7; turn++) {
      agent.mockResolvedValueOnce(answer(turn === 0 ? `最初の回答 ${value}`
        : turn === 6 ? `直近の回答 ${value}` : `途中の回答 ${turn}`));
    }
    agent.mockImplementationOnce(async () => {
      started.release();
      await release.promise;
      return answer(scenario === 'ordinary value' ? `モデル名は ${value}` : `OPENAI_API_KEY=${value}`,
        scenario === 'related without proposal' ? []
          : [{ op: 'replace', scope: 'global', file: 'config.yaml', path: ['concurrency'], valueJson: '4' }]);
    });
    try {
      writeFileSync(path, source);
      writeFileSync(join(directory, 'runtime.yaml'), 'version: 1\n');
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const opened = await openBrowserPage();
      page = opened;
      const snapshotUrl = (file: string) => `${origin}/api/settings/yaml?scope=global&file=${file}`;
      const { token } = await (await page.request.get(`${origin}/api/session`)).json();
      const headers = { 'X-TAKT-Web-Token': token };
      async function save(file: string, content: string) {
        const before = await (await opened.request.get(snapshotUrl(file), { headers })).json();
        const response = await opened.request.post(snapshotUrl(file), { headers, data: { revision: before.revision, content } });
        expect(response.status()).toBe(200);
      }
      let modelIssued = false;
      let recoveryReads = 0;
      await page.route('**/api/settings/yaml?*', async (route) => {
        if (!modelIssued || route.request().method() !== 'GET') return route.continue();
        recoveryReads++;
        if (recoveryReads !== 1) return route.continue();
        if (scenario === 'fetch failure') return route.fulfill({ status: 503, json: { error: '再取得に失敗しました。' } });
        if (scenario === 'second conflict') {
          const fetched = await route.fetch();
          expect(fetched.status()).toBe(200);
          await save('config.yaml', source.replace('concurrency: 2', 'concurrency: 5'));
          return route.fulfill({ response: fetched });
        }
        return route.continue();
      });
      await page.route('**/api/settings/chat?*', async (route) => {
        const body = route.request().postDataJSON() as SettingsChatRequest;
        if (body.message !== question) return route.continue();
        if (body.historyToProtect === undefined) modelIssued = true;
        else if (modelIssued) {
          rechecks.push(body);
          if (scenario === 'second conflict') {
            const response = await route.fetch();
            expect(response.status()).toBe(409);
            return route.fulfill({ response });
          }
          if (interrupted && rechecks.length === 2) {
            const response = await route.fetch();
            expect(response.status()).toBe(200);
            heldBatch.release();
            await releaseBatch.promise;
            if (scenario === 'batch failure') return route.fulfill({ status: 503, json: { error: '再保護に失敗しました。' } });
            return route.fulfill({ response });
          }
        }
        return route.continue();
      });
      await page.goto(origin);
      await page.getByRole('button', { name: '設定', exact: true }).click();
      if (scenario === 'target') await page.getByRole('button', { name: 'YAML を直接編集', exact: true }).click();
      await page.getByRole('button', { name: 'AIに相談', exact: true }).click();
      const chat = page.getByRole('complementary', { name: 'AIに相談', exact: true });
      const input = chat.getByRole('textbox', { name: 'AI へのメッセージ', exact: true });
      const log = chat.getByRole('log');
      const proposal = chat.getByRole('region', { name: '設定の変更案', exact: true });
      async function submit(message: string) {
        await input.fill(message);
        await input.press('Enter');
      }
      for (let turn = 0; turn < 7; turn++) {
        const marker = turn === 0 ? '最初' : turn === 6 ? '直近' : undefined;
        await submit(marker === undefined ? `途中の質問 ${turn}` : `${marker}の質問 ${value}`);
        await log.getByText(marker === undefined ? `途中の回答 ${turn}` : `${marker}の回答 ${value}`, { exact: true }).waitFor();
      }
      const savedContent = source.replace('concurrency: 2', 'concurrency: 3');
      const modelResult = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/settings/chat'
        && response.request().postDataJSON()?.message === question
        && response.request().postDataJSON()?.historyToProtect === undefined);
      await submit(question);
      await started.promise;
      let latest: { content: string; revision: string } | undefined;
      if (scenario !== 'unchanged') {
        const file = related ? 'runtime.yaml' : 'config.yaml';
        await save(file, related ? 'version: 1\nloop_analysis: {enabled: false}\n' : savedContent);
        latest = await (await page.request.get(snapshotUrl('config.yaml'), { headers })).json();
      }
      release.release();
      const result = await modelResult;
      expect(result.status()).toBe(scenario === 'unchanged' ? 200 : 409);
      expect(JSON.parse(agent.mock.calls[7]![1]).history).toHaveLength(12);
      if (scenario === 'unchanged') {
        await log.getByText('OPENAI_API_KEY=[REDACTED]', { exact: true }).waitFor();
        await proposal.waitFor();
      } else {
        const reply = await result.json();
        expect(reply).toMatchObject({ detail: { key: 'settings.revisionConflict' } });
        expect(reply.detail.reprotectHistory).toBe(scenario === 'ordinary value' ? undefined : true);
        expect(reply).not.toHaveProperty('proposal');
        expect(JSON.stringify(reply)).not.toContain(value);
        const reloadNotice = '開いたあとにファイルが変更されました。読み直してから相談してください。';
        await chat.getByRole('alert').getByText(reloadNotice, { exact: true }).waitFor();
        if (interrupted) {
          await heldBatch.promise;
          expect(await log.innerText()).toContain('最初の質問 [REDACTED]');
          expect(await log.innerText()).not.toContain('直近の質問');
          if (scenario === 'batch cancellation') await chat.getByRole('button', { name: '中断', exact: true }).click();
          releaseBatch.release();
          await page.unrouteAll({ behavior: 'wait' });
        }
        await chat.getByRole('button', { name: '読み直す', exact: true }).waitFor();
        await chat.getByRole('button', { name: '中断', exact: true }).waitFor({ state: 'hidden' });
        expect(await chat.getByRole('alert').innerText()).toBe(reloadNotice);
        expect(await log.getByText(/OPENAI_API_KEY|モデル名は/u).count()).toBe(0);
        expect(await input.inputValue()).toBe('');
        expect(await proposal.count()).toBe(0);
        expect(recoveryReads).toBe(scenario === 'ordinary value' ? 0 : 1);
        expect(rechecks.map((entry) => entry.historyToProtect?.length)).toEqual(
          scenario === 'fetch failure' || scenario === 'ordinary value' ? [] : scenario === 'second conflict' ? [12] : [12, 2],
        );
        const modelRequest = result.request().postDataJSON() as SettingsChatRequest;
        for (const recheck of rechecks) {
          expect(recheck.revision).toBe(latest?.revision);
          expect(recheck.revision).not.toBe(modelRequest.revision);
          expect(recheck.content).toBe(latest?.content);
          expect(recheck.conversationId).toBe(modelRequest.conversationId);
          expect(recheck.history).toEqual([]);
        }
      }
      const expectedValue = scenario === 'ordinary value' ? value : '[REDACTED]';
      const turns = log.locator('[data-role]');
      const empty = scenario === 'fetch failure' || scenario === 'second conflict';
      expect(await turns.count()).toBe(empty ? 0 : interrupted ? 12 : scenario === 'unchanged' ? 16 : 14);
      if (!empty) {
        const indices = interrupted ? [0, 1] : [0, 1, 12, 13];
        const labels = ['最初の質問', '最初の回答', '直近の質問', '直近の回答'];
        for (const [offset, index] of indices.entries()) {
          expect(await turns.nth(index).innerText()).toContain(`${labels[offset]} ${expectedValue}`);
          expect(await turns.nth(index).getAttribute('data-role')).toBe(index % 2 === 0 ? 'user' : 'assistant');
        }
      }
      if (scenario !== 'ordinary value') expect(await log.innerText()).not.toContain(value);
      if (scenario === 'related without proposal') {
        for (let index = 2; index < 12; index++) {
          const role = index % 2 === 0 ? 'user' : 'assistant';
          const label = role === 'user' ? '質問' : '回答';
          expect(await turns.nth(index).getAttribute('data-role')).toBe(role);
          expect(await turns.nth(index).innerText()).toContain(`途中の${label} ${Math.floor(index / 2)}`);
        }
        expect(readFileSync(join(directory, 'runtime.yaml'), 'utf8')).toBe('version: 1\nloop_analysis: {enabled: false}\n');
      }
      expect(agent).toHaveBeenCalledTimes(8);
      expect(readFileSync(path, 'utf8')).toBe(scenario === 'unchanged' || related ? source
        : scenario === 'second conflict' ? source.replace('concurrency: 2', 'concurrency: 5') : savedContent);
      if (scenario === 'target') {
        expect(await page.getByRole('textbox', { name: '設定 YAML', exact: true }).inputValue()).toBe(source);
        await chat.getByRole('button', { name: '読み直す', exact: true }).click();
        await page.getByRole('button', { name: 'AIに相談', exact: true }).click();
        const retry = '読み直してから改めて確認してください。';
        const next = waitForSettingsModelRequest(page, retry);
        await submit(retry);
        await log.getByText('再相談に回答しました。', { exact: true }).waitFor();
        expect((await next).postDataJSON().history).toEqual([]);
        expect(agent).toHaveBeenCalledTimes(9);
      }
    } finally {
      release.release();
      releaseBatch.release();
      agent.mockRestore();
      await closeBrowserFixture(page, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest.each(['timeout', 'read failure', 'cancel'] as const)(
    'keeps newly identified credentials out of Settings chat after %s', async (outcome) => {
      const directory = mkdtempSync(join(tmpdir(), 'takt-browser-settings-response-end-'));
      const path = join(directory, 'config.yaml');
      const source = 'provider: mock\nconcurrency: 2\n';
      const oversized = `#${' '.repeat(settingsYaml.MAX_SETTINGS_YAML_BYTES)}\n`;
      const value = 'synthetic-response-end';
      const initial = `最初の質問 ${value}`;
      const question = `続けて設定を確認したい ${value}`;
      const started = deferResponse();
      const releaseModel = deferResponse();
      const releaseResponse = deferResponse();
      const heldResponse = deferred<APIResponse>();
      const deadline = new AbortController();
      const timeout = AbortSignal.timeout;
      let useDeadline = false;
      const timeoutSpy = outcome === 'timeout' ? vi.spyOn(AbortSignal, 'timeout').mockImplementation((milliseconds) => {
        if (!useDeadline || milliseconds !== 180_000) return timeout(milliseconds);
        useDeadline = false;
        return deadline.signal;
      }) : undefined;
      const readSettingsYaml = settingsYaml.readSettingsYaml;
      const readSpy = outcome === 'timeout' ? vi.spyOn(settingsYaml, 'readSettingsYaml') : undefined;
      const answer = (message: string, concurrency?: number) => ({
        persona: 'settings-editor', content: '', status: 'done' as const, timestamp: new Date(),
        structuredOutput: { message, changes: concurrency === undefined ? []
          : [{ op: 'replace', scope: 'global', file: 'config.yaml', path: ['concurrency'], valueJson: JSON.stringify(concurrency) }] },
      });
      const agent = vi.spyOn(agentUsecases, 'executeIsolatedStructuredInternalAgent')
        .mockResolvedValueOnce(answer(`最初の回答 ${value}`, 3))
        .mockImplementationOnce(async () => {
          started.release();
          await releaseModel.promise;
          readSpy?.mockImplementationOnce(async (target) => {
            const snapshot = await readSettingsYaml(target);
            deadline.abort(new DOMException('Settings response timed out', 'TimeoutError'));
            return snapshot;
          });
          return answer(`OPENAI_API_KEY=${value}`, 4);
        })
        .mockResolvedValue(answer('再相談に回答しました。'));
      let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
      let page: Page | undefined;
      try {
        writeFileSync(path, source);
        server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
        const origin = await listenWebUiServer(server, 0);
        const opened = await openBrowserPage();
        page = opened;
        const modelRequest = (request: Request) => {
          if (new URL(request.url()).pathname !== '/api/settings/chat') return false;
          const body = request.postDataJSON() as SettingsChatRequest;
          return body.message === question && body.historyToProtect === undefined;
        };
        await opened.route('**/api/settings/chat?*', async (route) => {
          if (!modelRequest(route.request())) return route.continue();
          if (outcome === 'timeout') useDeadline = true;
          if (outcome !== 'cancel') return route.continue();
          const response = await route.fetch();
          heldResponse.resolve(response);
          await releaseResponse.promise;
          await route.fulfill({ response });
        });
        await opened.goto(origin);
        await opened.getByRole('button', { name: '設定', exact: true }).click();
        const toggle = opened.getByRole('button', { name: 'AIに相談', exact: true });
        await toggle.click();
        const chat = opened.getByRole('complementary', { name: 'AIに相談', exact: true });
        const input = chat.getByRole('textbox', { name: 'AI へのメッセージ', exact: true });
        const log = chat.getByRole('log');
        const proposal = chat.getByRole('region', { name: '設定の変更案', exact: true });
        const stop = chat.getByRole('button', { name: '中断', exact: true });
        async function submit(message: string) {
          await input.fill(message);
          await input.press('Enter');
        }
        await submit(initial);
        await log.getByText(`最初の回答 ${value}`, { exact: true }).waitFor();
        await proposal.waitFor();
        const result = outcome === 'cancel' ? heldResponse.promise
          : opened.waitForResponse((response) => modelRequest(response.request()));
        const priorRequest = waitForSettingsModelRequest(opened, question);
        const recovery = outcome === 'cancel' ? undefined : opened.waitForResponse((response) =>
          new URL(response.url()).pathname === '/api/settings/yaml' && response.request().method() === 'GET');
        await submit(question);
        await started.promise;
        if (outcome === 'read failure') writeFileSync(path, oversized);
        releaseModel.release();
        const response = await result;
        const reply = await response.json();
        expect(JSON.parse(agent.mock.calls[1]![1]).history).toEqual([
          { role: 'user', text: initial }, { role: 'assistant', text: `最初の回答 ${value}` },
        ]);
        if (outcome === 'cancel') {
          expect(response.status()).toBe(200);
          expect(reply).toMatchObject({ reprotectHistory: true, proposal: { changes: [{ after: 4 }] } });
          expect(await log.locator('[data-role]').count()).toBe(0);
          await stop.click();
          expect(await input.inputValue()).toBe('');
          expect(await log.locator('[data-role]').count()).toBe(0);
          await toggle.click();
          await chat.waitFor({ state: 'hidden' });
          await toggle.click();
          await chat.waitFor();
          expect(await input.inputValue()).toBe('');
          expect(await log.locator('[data-role]').count()).toBe(0);
          expect(await proposal.count()).toBe(0);
          const retry = '設定の相談を続けます。';
          const nextRequest = waitForSettingsModelRequest(opened, retry);
          await submit(retry);
          await log.getByText('再相談に回答しました。', { exact: true }).waitFor();
          releaseResponse.release();
          await opened.unrouteAll({ behavior: 'wait' });
          const prior = (await priorRequest).postDataJSON() as SettingsChatRequest;
          const next = (await nextRequest).postDataJSON() as SettingsChatRequest;
          const protectedHistory = [
            { role: 'user', text: '最初の質問 [REDACTED]' },
            { role: 'assistant', text: '最初の回答 [REDACTED]' },
          ];
          expect(next.conversationId).toEqual(expect.any(String));
          expect(next.conversationId).toBe(prior.conversationId);
          expect(next.history).toEqual(protectedHistory);
          expect(agent).toHaveBeenCalledTimes(3);
          expect(JSON.parse(agent.mock.calls[2]![1]).history).toEqual(protectedHistory);
          expect(await settingsTranscriptTurns(log)).toEqual([
            ...protectedHistory, { role: 'user', text: retry }, { role: 'assistant', text: '再相談に回答しました。' },
          ]);
        } else {
          expect(response.status()).toBe(outcome === 'timeout' ? 504 : 500);
          expect(reply).toMatchObject({
            error: expect.any(String),
            detail: {
              key: outcome === 'timeout' ? 'settings.chatTimeout' : 'settings.loadFailed',
              reprotectHistory: true,
            },
          });
          expect((await recovery)?.status()).toBe(outcome === 'timeout' ? 200 : 422);
          await stop.waitFor({ state: 'hidden' });
          await chat.getByRole('alert').getByText(reply.error, { exact: true }).waitFor();
          if (outcome === 'timeout') {
            expect(deadline.signal.aborted).toBe(true);
            await log.locator('[data-role="user"]').getByText('最初の質問 [REDACTED]', { exact: true }).waitFor();
            await log.locator('[data-role="assistant"]').getByText('最初の回答 [REDACTED]', { exact: true }).waitFor();
          }
          expect(await log.locator('[data-role]').count()).toBe(outcome === 'timeout' ? 2 : 0);
        }
        expect(JSON.stringify(reply)).not.toContain(value);
        expect(await log.innerText()).not.toContain(value);
        expect(await log.getByText('OPENAI_API_KEY=[REDACTED]', { exact: true }).count()).toBe(0);
        expect(await proposal.count()).toBe(0);
        expect(await input.inputValue()).toBe('');
        expect(readFileSync(path, 'utf8')).toBe(outcome === 'read failure' ? oversized : source);
        if (outcome === 'read failure') {
          expect(agent).toHaveBeenCalledTimes(2);
          writeFileSync(path, source);
          const retry = '設定の相談を続けます。';
          const nextRequest = waitForSettingsModelRequest(opened, retry);
          await submit(retry);
          await log.getByText('再相談に回答しました。', { exact: true }).waitFor();
          const next = (await nextRequest).postDataJSON() as SettingsChatRequest;
          const protectedHistory = [
            { role: 'user', text: '最初の質問 [REDACTED]' },
            { role: 'assistant', text: '最初の回答 [REDACTED]' },
          ];
          expect(next.conversationId).toEqual(expect.any(String));
          expect(next.conversationId).toBe((await priorRequest).postDataJSON().conversationId);
          expect(next.history).toEqual(protectedHistory);
          expect(agent).toHaveBeenCalledTimes(3);
          expect(JSON.parse(agent.mock.calls[2]![1]).history).toEqual(protectedHistory);
          expect(await settingsTranscriptTurns(log)).toEqual([
            ...protectedHistory, { role: 'user', text: retry }, { role: 'assistant', text: '再相談に回答しました。' },
          ]);
          expect(await proposal.count()).toBe(0);
          expect(readFileSync(path, 'utf8')).toBe(source);
        }
      } finally {
        releaseModel.release();
        releaseResponse.release();
        timeoutSpy?.mockRestore();
        readSpy?.mockRestore();
        agent.mockRestore();
        await closeBrowserFixture(page, server);
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  browserRegressionTest('continues a cancelled Settings consultation after a history protection failure', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-settings-cancel-history-'));
    const file = join(directory, 'config.yaml');
    const source = 'provider: mock\nconcurrency: 2\n';
    const cancelled = '変更の候補を確認します。';
    const retry = '続けて現在の設定を確認します。';
    const started = deferResponse();
    const release = deferResponse();
    const agent = vi.spyOn(agentUsecases, 'executeIsolatedStructuredInternalAgent').mockImplementation(async (_system, prompt) => {
      const { message } = JSON.parse(prompt);
      if (message === cancelled) {
        started.release();
        await release.promise;
      }
      return { persona: 'settings-editor', content: '', status: 'done', timestamp: new Date(),
        structuredOutput: { message: `回答 ${message}`, changes: [] } };
    });
    let openedPage: Page | undefined;
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    try {
      writeFileSync(file, source);
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage();
      openedPage = page;
      let failedProtection: SettingsChatRequest | undefined;
      await page.route('**/api/settings/chat?*', async (route) => {
        const body = route.request().postDataJSON() as SettingsChatRequest;
        if (body.message === retry && body.historyToProtect !== undefined && failedProtection === undefined) {
          failedProtection = body;
          return route.fulfill({ status: 503, json: { error: '履歴の再保護に失敗しました。' } });
        }
        await route.continue();
      });
      await page.goto(origin);
      await page.getByRole('button', { name: '設定', exact: true }).click();
      await page.getByRole('button', { name: 'AIに相談', exact: true }).click();
      const chat = page.getByRole('complementary', { name: 'AIに相談', exact: true });
      const input = chat.getByRole('textbox', { name: 'AI へのメッセージ', exact: true });
      const log = chat.getByRole('log');
      async function submit(message: string) {
        await input.fill(message);
        await input.press('Enter');
      }
      const completed = Array.from({ length: 7 }, (_, index) => `設定項目 ${index + 1} を確認します。`)
        .flatMap((message) => [{ role: 'user', text: message }, { role: 'assistant', text: `回答 ${message}` }]);
      for (const turn of completed.filter(({ role }) => role === 'user')) {
        await submit(turn.text);
        await log.getByText(`回答 ${turn.text}`, { exact: true }).waitFor();
      }
      const cancelledRequest = waitForSettingsModelRequest(page, cancelled);
      await submit(cancelled);
      await started.promise;
      const cancelledBody = (await cancelledRequest).postDataJSON() as SettingsChatRequest;
      await chat.getByRole('button', { name: '中断', exact: true }).click();
      expect(await input.inputValue()).toBe('');
      expect(await log.locator('[data-role]').count()).toBe(0);

      await submit(retry);
      await chat.getByRole('alert').getByText('履歴の再保護に失敗しました。', { exact: true }).waitFor();
      expect(failedProtection?.conversationId).toBe(cancelledBody.conversationId);
      expect(failedProtection?.historyToProtect).toEqual(completed.slice(0, 2));
      expect(await log.locator('[data-role]').count()).toBe(0);
      expect(agent).toHaveBeenCalledTimes(8);

      const nextRequest = waitForSettingsModelRequest(page, retry);
      await submit(retry);
      await log.getByText(`回答 ${retry}`, { exact: true }).waitFor();
      release.release();
      const next = (await nextRequest).postDataJSON() as SettingsChatRequest;
      expect(next.conversationId).toEqual(expect.any(String));
      expect(next.conversationId).toBe(cancelledBody.conversationId);
      expect(next.history).toEqual(completed.slice(-12));
      expect(agent).toHaveBeenCalledTimes(9);
      expect(JSON.parse(agent.mock.calls[8]![1]).history).toEqual(next.history);
      expect(await settingsTranscriptTurns(log)).toEqual([
        ...completed, { role: 'user', text: retry }, { role: 'assistant', text: `回答 ${retry}` },
      ]);
      expect(readFileSync(file, 'utf8')).toBe(source);
    } finally {
      release.release();
      agent.mockRestore();
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest.each([false, true])('checks a first Settings message before a model error with a saved credential=%s', async (includesSecret) => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-settings-first-message-'));
    const file = join(directory, 'config.yaml');
    const value = 'synthetic-first-message-value';
    const source = `provider: mock\nconcurrency: 2\nopenai_api_key: ${value}\n`;
    const message = includesSecret ? `並列実行数と ${value} を確認したい。` : '並列実行数を確認したい。';
    const agent = vi.spyOn(agentUsecases, 'executeIsolatedStructuredInternalAgent').mockResolvedValueOnce({
      persona: 'settings-editor', content: '', status: 'error', timestamp: new Date(),
    });
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      writeFileSync(file, source);
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage();
      openedPage = page;
      await page.goto(origin);
      await page.getByRole('button', { name: '設定', exact: true }).click();
      await page.getByRole('button', { name: 'AIに相談', exact: true }).click();
      const chat = page.getByRole('complementary', { name: 'AIに相談', exact: true });
      const input = chat.getByRole('textbox', { name: 'AI へのメッセージ', exact: true });
      const protection = page.waitForRequest((request) => new URL(request.url()).pathname === '/api/settings/chat');
      await input.fill(message);
      await input.press('Enter');
      expect((await protection).postDataJSON()).toMatchObject({ historyToProtect: [], message });
      await chat.getByRole('alert').waitFor();
      expect(await input.inputValue()).toBe(includesSecret ? '' : message);
      expect(agent).toHaveBeenCalledTimes(1);
      expect(JSON.parse(agent.mock.calls[0]![1])).toMatchObject({
        message: includesSecret ? '並列実行数と [REDACTED] を確認したい。' : message, history: [],
      });
      expect(readFileSync(file, 'utf8')).toBe(source);
    } finally {
      agent.mockRestore();
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest.each(['network failure', 'revision conflict', 'cancel', 'switch'] as const)(
    'keeps confirmed Settings chat turns when later history protection ends in %s', async (outcome) => {
      const directory = mkdtempSync(join(tmpdir(), 'takt-browser-settings-history-interruption-'));
      const config = join(directory, 'config.yaml');
      const runtime = join(directory, 'runtime.yaml');
      const source = 'provider: mock\nconcurrency: 2\n';
      const value = 'synthetic-history-interruption';
      const question = `今の設定を説明して。OPENAI_API_KEY=${value}`;
      const laterBatch = deferResponse();
      const releaseLater = deferResponse();
      const agent = vi.spyOn(agentUsecases, 'executeIsolatedStructuredInternalAgent').mockImplementation(async (_system, prompt) => {
        const { message } = JSON.parse(prompt);
        return { persona: 'settings-editor', content: '', status: 'done', timestamp: new Date(),
          structuredOutput: { message: `回答 ${message}`, changes: [] } };
      });
      let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
      let openedPage: Page | undefined;
      try {
        writeFileSync(config, source);
        writeFileSync(runtime, 'version: 1\n');
        server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
        const origin = await listenWebUiServer(server, 0);
        const page = await openBrowserPage();
        openedPage = page;
        let batches = 0;
        let interruptedConversationId: string | undefined;
        await page.route('**/api/settings/chat?*', async (route) => {
          const request = route.request();
          const body = request.postDataJSON() as SettingsChatRequest;
          if (body.message === question && body.historyToProtect !== undefined && ++batches === 2) {
            interruptedConversationId = body.conversationId;
            const protectedResponse = outcome === 'cancel' || outcome === 'switch' ? await route.fetch() : undefined;
            laterBatch.release();
            await releaseLater.promise;
            if (protectedResponse !== undefined) return route.fulfill({ response: protectedResponse });
            if (outcome === 'network failure') return route.abort('connectionreset');
          }
          await route.continue();
        });
        await page.goto(origin);
        await page.getByRole('button', { name: '設定', exact: true }).click();
        const toggle = page.getByRole('button', { name: 'AIに相談', exact: true });
        await toggle.click();
        const chat = page.getByRole('complementary', { name: 'AIに相談', exact: true });
        const input = chat.getByRole('textbox', { name: 'AI へのメッセージ', exact: true });
        const transcript = chat.getByRole('log');
        async function submit(message: string) {
          await input.fill(message);
          await input.press('Enter');
        }
        const settled = (message: string) => transcript.getByText(`回答 ${message}`, { exact: true }).waitFor();
        const protectedHistory: SettingsChatMessage[] = [];
        for (let turn = 0; turn < 7; turn++) {
          const message = turn === 0 ? `最初の質問 ${value}` : `後続の質問 ${turn} ${value}`;
          await submit(message);
          await settled(message);
          const safeMessage = message.replace(value, '[REDACTED]');
          protectedHistory.push({ role: 'user', text: safeMessage }, { role: 'assistant', text: `回答 ${safeMessage}` });
        }
        await submit(question);
        await laterBatch.promise;
        await transcript.getByText('最初の質問 [REDACTED]', { exact: true }).waitFor();
        await transcript.getByText('回答 最初の質問 [REDACTED]', { exact: true }).waitFor();
        expect(await settingsTranscriptTurns(transcript)).toEqual(protectedHistory.slice(0, 2));
        expect(agent).toHaveBeenCalledTimes(7);

        if (outcome === 'network failure' || outcome === 'revision conflict') {
          const changed = source.replace('concurrency: 2', 'concurrency: 3');
          if (outcome === 'revision conflict') writeFileSync(config, changed);
          releaseLater.release();
          await chat.getByRole('alert').waitFor();
          expect(await input.inputValue()).toBe('');
          if (outcome === 'revision conflict') {
            await chat.getByRole('button', { name: '読み直す', exact: true }).waitFor();
            expect(await transcript.innerText()).not.toContain(value);
            expect(readFileSync(config, 'utf8')).toBe(changed);
            expect(agent).toHaveBeenCalledTimes(7);
            return;
          }
        } else {
          if (outcome === 'cancel') await chat.getByRole('button', { name: '中断', exact: true }).click();
          else await page.getByRole('button', { name: 'runtime.yaml', exact: true }).click();
          if (outcome === 'switch') await toggle.click();
        }

        expect(await input.inputValue()).toBe('');
        const retainedHistory = outcome === 'switch' ? [] : protectedHistory;
        expect(await settingsTranscriptTurns(transcript)).toEqual(retainedHistory.slice(0, 2));
        expect(agent).toHaveBeenCalledTimes(7);
        const retry = '設定の相談を続けます。';
        const nextRequest = waitForSettingsModelRequest(page, retry);
        await submit(retry);
        await settled(retry);
        releaseLater.release();
        await page.unrouteAll({ behavior: 'wait' });
        expect(agent).toHaveBeenCalledTimes(8);
        const prompt = JSON.parse(agent.mock.calls.at(-1)![1]);
        const nextBody = (await nextRequest).postDataJSON() as SettingsChatRequest;
        expect(interruptedConversationId).toEqual(expect.any(String));
        expect(nextBody.conversationId).toEqual(expect.any(String));
        if (outcome === 'switch') expect(nextBody.conversationId).not.toBe(interruptedConversationId);
        else expect(nextBody.conversationId).toBe(interruptedConversationId);
        expect(prompt.history).toEqual(retainedHistory.slice(-12));
        expect(nextBody.history).toEqual(retainedHistory.slice(-12));
        expect(await settingsTranscriptTurns(transcript)).toEqual([
          ...retainedHistory, { role: 'user', text: retry }, { role: 'assistant', text: `回答 ${retry}` },
        ]);
        expect(readFileSync(config, 'utf8')).toBe(source);
        expect(readFileSync(runtime, 'utf8')).toBe('version: 1\n');
      } finally {
        releaseLater.release();
        agent.mockRestore();
        await closeBrowserFixture(openedPage, server);
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  browserRegressionTest('shows the undefined runtime profile reason and keeps the saved file intact', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-runtime-save-'));
    const path = join(directory, 'runtime.yaml');
    const original = [
      'version: 1', 'provider:', '  defaults: {profile: base}',
      '  profiles: {base: {provider: mock, model: base-model}}',
      '  targets: {tags: {coding: {profile: base}}}', '',
    ].join('\n');
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      writeFileSync(path, original);
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage();
      openedPage = page;
      page.setDefaultTimeout(5_000);
      await page.goto(origin);
      await page.getByRole('button', { name: '設定', exact: true }).click();
      await page.getByRole('button', { name: 'runtime.yaml', exact: true }).click();
      await page.getByRole('button', { name: 'YAML を直接編集', exact: true }).click();
      const yaml = page.getByRole('textbox', { name: '設定 YAML', exact: true });
      const draft = original.replace('coding: {profile: base}', 'coding: {profile: unknown-coding}');
      await yaml.fill(draft);
      await page.getByRole('button', { name: '保存', exact: true }).click();
      await page.getByRole('alert').filter({ hasText: /unknown-coding/u }).waitFor({ timeout: 3_000 });
      expect(readFileSync(path, 'utf8')).toBe(original);
      expect(await yaml.inputValue()).toBe(draft);
    } finally {
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('protects registered project settings in global save alerts in Japanese and English', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-global-settings-alert-'));
    const configPath = join(directory, 'config.yaml');
    const projectName = 'registered-project';
    const projectDirectory = join(directory, projectName);
    const projectConfigDirectory = join(projectDirectory, '.takt');
    const projectRuntimePath = join(projectConfigDirectory, 'runtime.yaml');
    const marker = 'fixture-local-header-value';
    const original = 'manager: {final_review: {enabled: false}}\n';
    const draft = 'manager: {final_review: {enabled: true}}\n';
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      writeFileSync(configPath, original);
      mkdirSync(projectConfigDirectory, { recursive: true });
      await registerProject({ globalConfigDirectory: directory, projectDirectory, command: 'ui' });
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage();
      openedPage = page;
      page.setDefaultTimeout(5_000);

      const checkAlerts = async (locale: 'ja' | 'en', edit: string, textbox: string, save: string) => {
        await page.goto(origin);
        await page.getByRole('button', { name: /^(?:Settings|設定)$/u }).click();
        await page.getByRole('button', { name: edit, exact: true }).click();
        const yaml = page.getByRole('textbox', { name: textbox, exact: true });
        const alert = page.getByRole('alert');
        const saveButton = page.getByRole('button', { name: save, exact: true });
        await yaml.fill(draft);
        for (const [reference, expectedName] of [
          ['missing-ordinary', 'missing-ordinary'],
          [`missing-${marker}`, 'missing-[REDACTED]'],
        ] as const) {
          writeFileSync(projectRuntimePath, stringifyYaml({
            version: 1,
            mcp: { servers: { local: { type: 'http', url: 'https://example.invalid/mcp', headers: { Authorization: marker } } } },
            provider: {
              defaults: { profile: 'base' },
              profiles: { base: { provider: 'codex' } },
              targets: { internal_agents: { 'manager-final-review': { profile: reference } } },
            },
          }));
          const [rejected] = await Promise.all([
            page.waitForResponse((response) => new URL(response.url()).pathname === '/api/settings/yaml' && response.request().method() === 'POST'),
            saveButton.click(),
          ]);
          expect(rejected.status()).toBe(422);
          const reply = await rejected.json() as { error: string; detail: { key: string; variables: Record<string, string> } };
          expect(reply).toMatchObject({
            detail: { key: 'settings.unknownProfile', variables: { name: expectedName, project: projectName } },
          });
          expect(JSON.stringify(reply)).not.toContain(marker);
          const diagnostic = alert.filter({ hasText: expectedName });
          await diagnostic.waitFor();
          const message = await diagnostic.innerText();
          expect(message).toContain(projectName);
          expect(message).not.toContain(marker);
          const containsJapanese = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u.test(message);
          expect(containsJapanese, `Japanese text in the ${locale} alert: ${message}`).toBe(locale === 'ja');
          expect(readFileSync(configPath, 'utf8')).toBe(original);
          expect(await yaml.inputValue()).toBe(draft);
        }
      };

      await checkAlerts('ja', 'YAML を直接編集', '設定 YAML', '保存');
      await page.goto(`${origin}/viewer`);
      await page.getByRole('button', { name: '表示言語を英語に切り替え', exact: true }).click();
      await page.locator('html[lang="en"]').waitFor();
      await checkAlerts('en', 'Edit YAML directly', 'Settings YAML', 'Save');
    } finally {
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('shows runtime routing save errors in Japanese and English', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-runtime-routing-save-'));
    const path = join(directory, 'runtime.yaml');
    const original = [
      'version: 1', 'provider:', '  defaults: {profile: base}',
      '  profiles: {base: {provider: mock}, alt: {provider: mock}, codex: {provider: codex}, pi: {provider: pi}}',
      '  targets: {tags: {coding: {pool: p}}, internal_agents: {selector: {profile: base}, manager-final-review: {profile: codex}}}',
      '  assignments:',
      '    audit: {targets: {internal_agents: {assistant: {profile: base}}}}',
      '  auto_routing:', '    router_profile: base',
      '    pools:',
      '      p: {candidates: [{profile: base, tier: low}], fallback_profile: base}',
      '      q: {candidates: [{profile: base, tier: low}], fallback_profile: base}', '',
    ].join('\n');
    const cases = [
      {
        draft: original.replace('selector: {profile: base}', 'selector: {pool: p}'),
        ja: '内部エージェントにはプールを割り当てられません。profile または ladder を指定してください。',
        en: 'Internal agents cannot use a pool. Specify a profile or ladder.',
      },
      {
        draft: original.replace('fallback_profile: base', 'fallback_profile: alt'),
        ja: 'フォールバックには同じプールの候補に含まれるプロファイルを指定してください。',
        en: 'The fallback profile must be a candidate in the same pool.',
      },
      ...['selector', 'assistant'].map((name) => ({
        draft: original.replace(`${name}: {profile: base}`, 'reviewer: {profile: base}'),
        ja: /内部エージェント.*selector、assistant、loop-judge、manager-final-review、review-completion-judge/u,
        en: /Specify selector, assistant, loop-judge, manager-final-review, or review-completion-judge.*internal agent/u,
      })),
      {
        draft: original.replace('manager-final-review: {profile: codex}', 'manager-final-review: {profile: pi}'),
        ja: /最終レビュー.*隔離された構造化出力/u,
        en: /final review.*isolated structured output/u,
      },
      {
        draft: original.replace('    router_profile: base\n', ''),
        ja: '自動ルーティングには router_profile を指定してください。',
        en: 'Specify router_profile for auto routing.',
      },
      {
        draft: original.replace(', tier: low', ''),
        ja: '自動ルーティングの各候補には tier を指定してください。',
        en: 'Specify tier for each auto-routing candidate.',
      },
      {
        draft: original.replace(', fallback_profile: base', ''),
        ja: '自動ルーティングの各プールには fallback_profile を指定してください。',
        en: 'Specify fallback_profile for each auto-routing pool.',
      },
      {
        draft: original.replace('q: {candidates: [{profile: base, tier: low}]', 'q: {candidates: [{profile: base, tier: high}]'),
        ja: '同じプロファイルを使う自動ルーティングの候補には、同じ tier を指定してください。',
        en: 'Use the same tier for auto-routing candidates that use the same profile.',
      },
    ];
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      writeFileSync(join(directory, 'config.yaml'), 'manager: {final_review: {enabled: true}}\n');
      writeFileSync(path, original);
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage();
      openedPage = page;
      page.setDefaultTimeout(5_000);
      const checkAlerts = async (language: 'ja' | 'en', edit: string, textbox: string, save: string) => {
        await page.goto(origin);
        await page.getByRole('button', { name: '設定', exact: true }).click();
        await page.getByRole('button', { name: 'runtime.yaml', exact: true }).click();
        await page.getByRole('button', { name: edit, exact: true }).click();
        const yaml = page.getByRole('textbox', { name: textbox, exact: true });
        for (const example of cases) {
          await yaml.fill(example.draft);
          await page.getByRole('button', { name: save, exact: true }).click();
          const alert = page.getByRole('alert');
          await alert.waitFor();
          expect(readFileSync(path, 'utf8')).toBe(original);
          expect(await yaml.inputValue()).toBe(example.draft);
          const message = example[language];
          expect.soft(await alert.innerText(), `${language}: ${example.draft}`).toEqual(
            typeof message === 'string' ? message : expect.stringMatching(message),
          );
        }
      };

      await checkAlerts('ja', 'YAML を直接編集', '設定 YAML', '保存');
      await page.goto(`${origin}/viewer`);
      await page.getByRole('button', { name: '表示言語を英語に切り替え', exact: true }).click();
      await page.locator('html[lang="en"]').waitFor();
      await checkAlerts('en', 'Edit YAML directly', 'Settings YAML', 'Save');
    } finally {
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('shows a localized Settings chat alert when the saved runtime cannot be loaded', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-settings-runtime-error-'));
    const configPath = join(directory, 'config.yaml');
    const runtimePath = join(directory, 'runtime.yaml');
    const config = 'provider: mock\nconcurrency: 2\n';
    const invalidRuntime = 'version: [fixture-private-runtime-value\n';
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    const agent = vi.spyOn(agentUsecases, 'executeIsolatedStructuredInternalAgent')
      .mockRejectedValue(new Error('Unexpected model call'));
    try {
      writeFileSync(configPath, config);
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage();
      openedPage = page;
      page.setDefaultTimeout(5_000);
      const checkAlert = async (chatName: string, inputName: string, expectedAlert: string) => {
        await page.goto(origin);
        await page.getByRole('button', { name: '設定', exact: true }).click();
        await page.getByRole('button', { name: chatName, exact: true }).click();
        const chat = page.getByRole('complementary', { name: chatName, exact: true });
        const input = chat.getByRole('textbox', { name: inputName, exact: true });
        await input.fill('Explain the concurrency setting.');
        writeFileSync(runtimePath, invalidRuntime);
        await input.press('Enter');
        await chat.getByRole('alert').getByText(expectedAlert, { exact: true }).waitFor();
        expect(await chat.getByRole('alert').textContent()).toBe(expectedAlert);
        expect(readFileSync(configPath, 'utf8')).toBe(config);
        expect(readFileSync(runtimePath, 'utf8')).toBe(invalidRuntime);
      };

      await checkAlert('AIに相談', 'AI へのメッセージ', '設定を読み込めませんでした。設定ファイルを確認してください。');
      rmSync(runtimePath);
      await page.goto(origin + '/viewer');
      await page.getByRole('button', { name: '表示言語を英語に切り替え', exact: true }).click();
      await page.locator('html[lang="en"]').waitFor();
      await checkAlert('Ask AI', 'Message for AI', 'Could not load settings. Check your configuration files.');
      expect(agent).not.toHaveBeenCalled();
    } finally {
      agent.mockRestore();
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest.each([
    {
      language: 'ja', direct: 'YAML を直接編集', editor: '設定 YAML', save: '保存', saved: '保存しました。', replacement: /ファイル全体を置き換え/u,
      confirmEmpty: 'config.yaml を空の設定で置き換えますか？', cancel: 'キャンセル', replaceEmpty: '空の設定で置き換える',
    },
    {
      language: 'en', direct: 'Edit YAML directly', editor: 'Settings YAML', save: 'Save', saved: 'Saved.', replacement: /replaces the entire file/u,
      confirmEmpty: 'Replace config.yaml with empty settings?', cancel: 'Cancel', replaceEmpty: 'Replace with empty settings',
    },
  ])('repairs a malformed settings file using the direct editor in $language', async (labels) => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-settings-repair-'));
    const path = join(directory, 'config.yaml');
    const secret = 'fixture-recovery-private';
    const malformed = `openai_api_key: ${secret}\nmodel: *missing\nworktree_dir: [open\n`;
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage();
      openedPage = page;
      page.setDefaultTimeout(5_000);
      if (labels.language === 'en') {
        await page.goto(`${origin}/viewer`);
        await page.getByRole('button', { name: '表示言語を英語に切り替え', exact: true }).click();
        await page.locator('html[lang="en"]').waitFor();
      }
      writeFileSync(path, malformed);
      await page.goto(origin);
      const [loaded] = await Promise.all([
        page.waitForResponse((response) => new URL(response.url()).pathname === '/api/settings/yaml' && response.request().method() === 'GET'),
        page.getByRole('button', { name: /^(?:Settings|設定)$/u }).click(),
      ]);
      expect(loaded.status()).toBe(200);
      const recoveryNotice = page.getByRole('status').filter({ hasText: labels.replacement });
      await recoveryNotice.waitFor();
      expect(await recoveryNotice.innerText()).not.toContain(secret);
      await page.getByRole('button', { name: labels.direct, exact: true }).click();
      const yaml = page.getByRole('textbox', { name: labels.editor, exact: true });
      const save = page.getByRole('button', { name: labels.save, exact: true });
      const draft = await yaml.inputValue();
      expect(draft).not.toContain(secret);
      for (const alert of await page.getByRole('alert').allTextContents()) expect(alert).not.toContain(secret);
      expect(readFileSync(path, 'utf8')).toBe(malformed);

      const unrelatedLines = draft.split('\n').filter((line) => !line.startsWith('worktree_dir:')).join('\n');
      const repaired = `${unrelatedLines.trimEnd()}\nworktree_dir: "[open"\n`;
      for (const invalid of [repaired.replace('"[open"', '[still-open'), repaired + 'concurrency: invalid\n']) {
        await yaml.fill(invalid);
        const [rejected] = await Promise.all([
          page.waitForResponse((response) => new URL(response.url()).pathname === '/api/settings/yaml' && response.request().method() === 'POST'),
          save.click(),
        ]);
        expect(rejected.status()).toBe(422);
        const alert = page.getByRole('alert');
        await alert.waitFor();
        expect(await alert.innerText()).not.toContain(secret);
        expect(readFileSync(path, 'utf8')).toBe(malformed);
      }

      const isSettingsSave = (request: Request) => new URL(request.url()).pathname === '/api/settings/yaml' && request.method() === 'POST';
      let saveRequests = 0;
      page.on('request', (request) => { if (isSettingsSave(request)) saveRequests++; });
      const confirmation = page.getByRole('dialog', { name: labels.confirmEmpty, exact: true });
      await yaml.fill('   ');
      await save.click();
      await confirmation.waitFor();
      expect(saveRequests).toBe(0);
      expect(readFileSync(path, 'utf8')).toBe(malformed);
      await confirmation.getByRole('button', { name: labels.cancel, exact: true }).click();
      await confirmation.waitFor({ state: 'hidden' });
      expect(saveRequests).toBe(0);
      expect(readFileSync(path, 'utf8')).toBe(malformed);
      expect(await yaml.inputValue()).toBe('   ');
      expect(await save.evaluate((button) => button === document.activeElement)).toBe(true);

      await yaml.fill('');
      expect(readFileSync(path, 'utf8')).toBe(malformed);
      await save.click();
      await confirmation.waitFor();
      expect(saveRequests).toBe(0);
      expect(readFileSync(path, 'utf8')).toBe(malformed);
      const [replaced] = await Promise.all([
        page.waitForResponse((response) => isSettingsSave(response.request())),
        confirmation.getByRole('button', { name: labels.replaceEmpty, exact: true }).click(),
      ]);
      expect(replaced.status()).toBe(200);
      expect(saveRequests).toBe(1);
      await page.getByRole('status').getByText(labels.saved, { exact: true }).waitFor();
      expect(await recoveryNotice.count()).toBe(0);
      expect(readFileSync(path, 'utf8')).toBe('');
      expect(await save.isEnabled()).toBe(false);

      await yaml.fill(repaired);
      await save.click();
      await page.getByRole('status').getByText(labels.saved, { exact: true }).waitFor();
      expect(parseDocument(readFileSync(path, 'utf8')).get('worktree_dir')).toBe('[open');
      const recovered = await yaml.inputValue();
      expect(recovered).not.toContain(secret);
      await yaml.fill(`${recovered.trimEnd()}\nconcurrency: 3\n`);
      await save.click();
      await page.getByRole('status').getByText(labels.saved, { exact: true }).waitFor();
      expect(parseDocument(readFileSync(path, 'utf8')).toJS()).toMatchObject({ worktree_dir: '[open', concurrency: 3 });
    } finally {
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('shows Settings consultation controls in both supported display languages', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-settings-language-'));
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    const agent = vi.spyOn(agentUsecases, 'executeIsolatedStructuredInternalAgent').mockResolvedValue({
      persona: 'settings-editor', content: '', status: 'done', timestamp: new Date(),
      structuredOutput: { message: 'Increase the concurrency limit.', changes: [
        { scope: 'global', file: 'config.yaml', op: 'replace', path: ['concurrency'], valueJson: '4' },
      ] },
    });
    try {
      writeFileSync(join(directory, 'config.yaml'), 'provider: mock\nconcurrency: 2\n');
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage();
      openedPage = page;
      page.setDefaultTimeout(5_000);
      await page.goto(origin);
      await page.getByRole('button', { name: '設定', exact: true }).click();
      await page.getByRole('button', { name: 'AIに相談', exact: true }).click();
      const japanese = page.getByRole('complementary', { name: 'AIに相談', exact: true });
      await japanese.getByRole('textbox', { name: 'AI へのメッセージ', exact: true }).fill('並列実行数を説明して。');
      expect(await japanese.getByRole('button', { name: '送信', exact: true }).isEnabled()).toBe(true);

      await page.goto(`${origin}/viewer`);
      await page.getByRole('button', { name: '表示言語を英語に切り替え', exact: true }).click();
      await page.locator('html[lang="en"]').waitFor({ timeout: 3_000 });
      await page.goto(origin);
      await page.getByRole('button', { name: /^(?:Settings|設定)$/iu }).click();
      await page.getByRole('button', { name: /^(?:(?:ask|consult|chat with) ai|AIに相談)$/iu }).click();
      const english = page.getByRole('complementary', { name: /(?:ask|consult|chat with) ai/iu });
      const message = english.getByRole('textbox', { name: /message/iu });
      const send = english.getByRole('button', { name: 'Send', exact: true });
      await message.fill('Increase concurrency to four.');
      await send.click();
      const proposal = english.getByRole('region', { name: 'Settings proposal', exact: true });
      await proposal.getByRole('button', { name: 'Apply to draft', exact: true }).waitFor();

      await message.fill('Store an API key in config.yaml.');
      await send.click();
      await english.getByRole('log').getByText('Store credentials in credentials.yaml or an environment variable.', { exact: true }).waitFor();
      expect(await proposal.count()).toBe(0);
      expect(agent).toHaveBeenCalledOnce();

      await page.getByRole('button', { name: 'Edit YAML directly', exact: true }).click();
      await page.getByRole('textbox', { name: 'Settings YAML', exact: true }).fill('provider: mock\nconcurrency: invalid\n');
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await page.getByRole('alert').getByText('Check the YAML value for concurrency.', { exact: true }).waitFor();
    } finally {
      agent.mockRestore();
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('recovers from settings save and chat conflicts in the selected language', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-settings-conflicts-'));
    const config = join(directory, 'config.yaml');
    const source = (n: number) => `provider: mock\nconcurrency: ${n}\n`;
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let context: Awaited<ReturnType<Browser['newContext']>> | undefined;
    try {
      writeFileSync(config, source(2));
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      context = await (await getBrowser()).newContext();
      const page = await context.newPage();
      page.setDefaultTimeout(5_000);
      const localePage = await context.newPage();
      await localePage.goto(`${origin}/viewer`);
      await localePage.getByRole('button', { name: '表示言語を英語に切り替え', exact: true }).click();
      await page.goto(origin);
      await page.getByRole('button', { name: /^(?:Settings|設定)$/u }).click();
      const rawButton = page.getByRole('button', { name: 'Edit YAML directly', exact: true });
      const yaml = page.getByRole('textbox', { name: 'Settings YAML', exact: true });
      await rawButton.click();
      await yaml.fill(source(4));
      writeFileSync(config, source(5));
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await page.getByRole('alert').getByText(/Reload it before saving/u).waitFor();
      await yaml.fill(source(8));
      expect(await page.getByRole('button', { name: 'Save', exact: true }).isDisabled()).toBe(true);
      expect(readFileSync(config, 'utf8')).toBe(source(5));
      await page.getByRole('button', { name: 'Discard changes and reload', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'You have unsaved changes', exact: true });
      await dialog.getByText('Reload config.yaml?', { exact: true }).waitFor();

      await localePage.getByRole('button', { name: 'Switch display language to Japanese', exact: true }).click();
      const japanese = page.getByRole('dialog', { name: '未保存の変更があります', exact: true });
      await japanese.getByText('config.yaml を読み直しますか？', { exact: true }).waitFor();
      await japanese.getByRole('button', { name: '破棄して読み直す', exact: true }).waitFor();
      await localePage.getByRole('button', { name: '表示言語を英語に切り替え', exact: true }).click();
      await dialog.getByRole('button', { name: 'Discard and reload', exact: true }).click();
      await rawButton.click();
      expect(await yaml.inputValue()).toBe(source(5));

      for (const dirty of [false, true]) {
        const next = dirty ? 7 : 6;
        if (dirty) {
          await yaml.fill(source(3));
          await page.route('**/api/settings/chat?*', async (route) => {
            if (route.request().postDataJSON().historyToProtect === undefined) writeFileSync(config, source(next));
            await route.continue();
          });
        } else writeFileSync(config, source(next));
        await page.getByRole('button', { name: 'Ask AI', exact: true }).click();
        const chat = page.getByRole('complementary', { name: 'Ask AI', exact: true });
        const input = chat.getByRole('textbox', { name: 'Message for AI', exact: true });
        await input.fill('Explain concurrency.');
        await chat.getByRole('button', { name: 'Send', exact: true }).click();
        await chat.getByRole('alert').getByText(/Reload it before consulting/u).waitFor();
        expect(await input.inputValue()).toBe('');
        await chat.getByRole('button', { name: 'Reload', exact: true }).click();
        if (dirty) {
          await dialog.getByText('Reload config.yaml?', { exact: true }).waitFor();
          await dialog.getByRole('button', { name: 'Discard and reload', exact: true }).click();
        } else expect(await dialog.count()).toBe(0);
        await rawButton.click();
        expect(await yaml.inputValue()).toBe(source(next));
      }
    } finally {
      await context?.close();
      await closeBrowserFixture(undefined, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('reloads an unmasked settings draft and saves the edit on the same page', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-settings-legacy-draft-'));
    const config = join(directory, 'config.yaml');
    const secret = 'fixture-legacy-credential';
    const source = `provider: mock\nconcurrency: 2\nopenai_api_key: ${secret}\n`;
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      writeFileSync(config, source);
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage();
      openedPage = page;
      page.setDefaultTimeout(5_000);
      await page.route('**/api/settings/yaml?*', async (route) => {
        const response = await route.fetch();
        expect(response.status()).toBe(200);
        const snapshot = await response.json();
        expect(JSON.stringify(snapshot).includes(secret)).toBe(false);
        await route.fulfill({ response, json: { ...snapshot, content: source } });
      }, { times: 1 });
      await page.goto(origin);
      await page.getByRole('button', { name: '設定', exact: true }).click();
      const rawButton = page.getByRole('button', { name: 'YAML を直接編集', exact: true });
      const yaml = page.getByRole('textbox', { name: '設定 YAML', exact: true });
      const save = page.getByRole('button', { name: '保存', exact: true });
      await rawButton.click();
      expect(await yaml.inputValue() === source).toBe(true);
      await yaml.focus();
      await yaml.evaluate((textarea: { value: string; setSelectionRange: (start: number, end: number) => void }) => {
        const position = textarea.value.indexOf('concurrency: 2') + 'concurrency: '.length;
        textarea.setSelectionRange(position, position + 1);
      });
      await yaml.press('3');
      const edited = source.replace('concurrency: 2', 'concurrency: 3');
      expect(await yaml.inputValue() === edited).toBe(true);
      await save.click();
      const alert = page.getByRole('alert');
      await alert.waitFor();
      expect(readFileSync(config, 'utf8') === source).toBe(true);
      expect(/現在の認証情報の保護形式/u.test(String(await alert.textContent()))).toBe(true);

      await page.getByRole('button', { name: '変更を破棄して読み直す', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: '未保存の変更があります', exact: true });
      await dialog.getByRole('button', { name: '破棄して読み直す', exact: true }).click();
      await rawButton.click();
      const reloaded = await yaml.inputValue();
      expect(reloaded.includes(secret)).toBe(false);
      expect(reloaded.includes('concurrency: 2')).toBe(true);
      await yaml.fill(reloaded.replace('concurrency: 2', 'concurrency: 3'));
      await save.click();
      await page.getByRole('status').getByText('保存しました。', { exact: true }).waitFor();
      expect(readFileSync(config, 'utf8') === edited).toBe(true);
      expect((await yaml.inputValue()).includes(secret)).toBe(false);
    } finally {
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('reloads a legacy MCP draft and preserves its credential reference on save', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-settings-legacy-mcp-'));
    const runtime = join(directory, 'runtime.yaml');
    const config = 'provider: mock\n';
    const source = 'version: 1\nmcp: {servers: {demo: {type: http, url: "https://old.example.invalid", '
      + 'headers: {Authorization: "Bearer ${DEMO_TOKEN}"}}}}\n';
    const marker = '[REDACTED]:value:0123456789abcdef0123456789abcdef';
    const hash = (value: string) => createHash('sha256').update(value).digest('hex');
    const revision = hash(JSON.stringify(['global', 'runtime.yaml', hash(config), hash(source), null, null]));
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      writeFileSync(join(directory, 'config.yaml'), config);
      writeFileSync(runtime, source);
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage();
      openedPage = page;
      page.setDefaultTimeout(5_000);
      await page.route((url) => url.pathname === '/api/settings/yaml' && url.searchParams.get('file') === 'runtime.yaml',
        async (route) => {
          const response = await route.fetch();
          expect(response.status()).toBe(200);
          await route.fulfill({ response, json: { revision, content: source.replace('https://old.example.invalid', marker) } });
        }, { times: 1 });
      await page.goto(origin);
      await page.getByRole('button', { name: '設定', exact: true }).click();
      await page.getByRole('button', { name: 'runtime.yaml', exact: true }).click();
      const rawButton = page.getByRole('button', { name: 'YAML を直接編集', exact: true });
      const yaml = page.getByRole('textbox', { name: '設定 YAML', exact: true });
      const save = page.getByRole('button', { name: '保存', exact: true });
      await rawButton.click();
      const draft = await yaml.inputValue();
      expect(draft).toContain(marker);
      await yaml.fill(draft + '# update\n');
      await save.click();
      const alert = page.getByRole('alert');
      await alert.waitFor();
      expect(await alert.textContent()).toMatch(/現在の認証情報の保護形式/u);
      expect(readFileSync(runtime, 'utf8')).toBe(source);

      await page.getByRole('button', { name: '変更を破棄して読み直す', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: '未保存の変更があります', exact: true });
      await dialog.getByRole('button', { name: '破棄して読み直す', exact: true }).click();
      await rawButton.click();
      expect(await yaml.inputValue()).toBe(source);
      const edited = source.replace('https://old.example.invalid', 'https://new.example.invalid');
      await yaml.fill(edited);
      await save.click();
      await page.getByRole('status').getByText('保存しました。', { exact: true }).waitFor();
      expect(readFileSync(runtime, 'utf8')).toBe(edited);
      expect(await yaml.inputValue()).toContain('Bearer ${DEMO_TOKEN}');
    } finally {
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('saves corrected credential masking in the same settings page', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-settings-protection-'));
    const config = join(directory, 'config.yaml');
    const secret = 'fixture-settings-credential';
    const source = `provider: mock\nconcurrency: 2\nopenai_api_key: ${secret}\n`;
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let context: Awaited<ReturnType<Browser['newContext']>> | undefined;
    try {
      writeFileSync(config, source);
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      context = await (await getBrowser()).newContext();
      const localePage = await context.newPage();
      await localePage.goto(`${origin}/viewer`);
      await localePage.getByRole('button', { name: '表示言語を英語に切り替え', exact: true }).click();
      const page = await context.newPage();
      page.setDefaultTimeout(5_000);
      await page.goto(origin);
      await page.getByRole('button', { name: /^(?:Settings|設定)$/u }).click();
      await page.getByRole('button', { name: 'Edit YAML directly', exact: true }).click();
      const yaml = page.getByRole('textbox', { name: 'Settings YAML', exact: true });
      const save = page.getByRole('button', { name: 'Save', exact: true });
      const original = await yaml.inputValue();
      expect(original.includes(secret)).toBe(false);
      const edited = original.replace('concurrency: 2', 'concurrency: 3');
      await yaml.fill(edited.replace('[REDACTED]', 'fixture-invalid-draft'));
      await save.click();
      await page.getByRole('alert').getByText(/current credential protection format/u).waitFor();
      await page.getByRole('button', { name: 'Discard changes and reload', exact: true }).waitFor();
      expect(readFileSync(config, 'utf8') === source).toBe(true);

      await yaml.fill(edited);
      expect(await save.isEnabled()).toBe(true);
      await save.click();
      await page.getByRole('status').getByText('Saved.', { exact: true }).waitFor();
      expect(readFileSync(config, 'utf8') === source.replace('concurrency: 2', 'concurrency: 3')).toBe(true);
      expect((await yaml.inputValue()).includes(secret)).toBe(false);
    } finally {
      await context?.close();
      await closeBrowserFixture(undefined, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('keeps a current Settings chat proposal through a follow-up and applies it to the draft', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-settings-chat-'));
    const path = join(directory, 'config.yaml');
    const original = '# Runner settings\nconcurrency: 2\nminimal_output: false\n';
    const manual = original.replace('minimal_output: false', 'minimal_output: true');
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      writeFileSync(path, original);
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage({ viewport: { width: 1480, height: 900 }, colorScheme: 'dark' });
      openedPage = page;
      page.setDefaultTimeout(10_000);
      await page.route('**/api/settings/chat?*', async (route) => {
        const request = route.request().postDataJSON();
        if (request.historyToProtect !== undefined) {
          return route.fulfill({ json: { message: '', userMessage: request.message, history: request.historyToProtect, proposal: null,
            existingProposalSafe: request.existingProposal !== undefined } });
        }
        if (request.message === '並列実行数とは？') {
          expect(request.content).toBe(original);
          return route.fulfill({ json: { userMessage: request.message, message: '同時に実行できるタスク数です。', proposal: null } });
        }
        expect(request.history).toContainEqual({ role: 'assistant', text: '同時に実行できるタスク数です。' });
        if (request.message === '増やすと何に影響しますか？') {
          expect(request.content).toBe(manual);
          expect(request.existingProposal).toMatchObject({ changes: [{ before: 2, after: 4 }] });
          return route.fulfill({ json: { userMessage: request.message, message: '同時に動く処理が増えるため、メモリ使用量が増えることがあります。',
            proposal: null, existingProposalSafe: true } });
        }
        const refreshed = request.message === '現在の下書きで提案し直して';
        expect(request.content).toBe(refreshed ? manual : original);
        return route.fulfill({ json: { userMessage: request.message, message: '並列実行数を 2 から 4 に増やすと、複数のタスクを同時に進められます。', proposal: {
          content: (refreshed ? manual : original).replace('concurrency: 2', 'concurrency: 4'),
          changes: [{ op: 'replace', path: ['concurrency'], before: 2, after: 4 }],
        } } });
      });
      await page.goto(origin);
      await page.getByRole('button', { name: '設定', exact: true }).click();
      const toggle = page.getByRole('button', { name: 'AIに相談', exact: true });
      const chat = page.getByRole('complementary', { name: 'AIに相談', exact: true });
      const input = chat.getByRole('textbox', { name: 'AI へのメッセージ', exact: true });
      const proposal = chat.getByRole('region', { name: '設定の変更案', exact: true });
      await toggle.click();
      await input.and(page.locator(':focus')).waitFor();
      await input.fill('並列実行数とは？');
      await input.press('Enter');
      await chat.getByRole('log').getByText('同時に実行できるタスク数です。', { exact: true }).waitFor();
      expect(await proposal.count()).toBe(0);
      await input.fill('並列実行数を4にして');
      await input.press('Enter');
      const apply = proposal.getByRole('button', { name: '下書きに反映', exact: true });
      await apply.waitFor();
      await proposal.getByText('concurrency', { exact: true }).waitFor();
      expect(await proposal.locator('del').textContent()).toBe('2');
      expect(await proposal.locator('ins').textContent()).toBe('4');
      expect(readFileSync(path, 'utf8')).toBe(original);
      const log = chat.getByRole('log');
      await vi.waitFor(async () => {
        const transcript = await log.boundingBox();
        const question = await log.getByText('並列実行数を4にして', { exact: true }).boundingBox();
        const answer = await log.getByText('並列実行数を 2 から 4 に増やすと、複数のタスクを同時に進められます。', { exact: true }).boundingBox();
        if (transcript === null || question === null || answer === null) throw new Error('Settings chat is not visible');
        expect(question.y).toBeGreaterThanOrEqual(transcript.y);
        expect(answer.y + answer.height).toBeLessThanOrEqual(transcript.y + transcript.height);
      });

      await page.getByRole('button', { name: 'YAML を直接編集', exact: true }).click();
      const yaml = page.getByRole('textbox', { name: '設定 YAML', exact: true });
      await yaml.fill(manual);
      await proposal.getByRole('status').waitFor();
      expect(await apply.isDisabled()).toBe(true);
      await input.fill('現在の下書きで提案し直して');
      await input.press('Enter');
      await vi.waitFor(async () => expect(await apply.isEnabled()).toBe(true));
      await input.fill('増やすと何に影響しますか？');
      await input.press('Enter');
      await log.getByText('同時に動く処理が増えるため、メモリ使用量が増えることがあります。', { exact: true }).waitFor();
      await vi.waitFor(async () => expect(await apply.isEnabled()).toBe(true));
      await apply.click();
      await chat.getByRole('status').getByText('下書きに反映しました。', { exact: false }).waitFor();
      const edited = manual.replace('concurrency: 2', 'concurrency: 4');
      expect(await yaml.inputValue()).toBe(edited);
      expect(readFileSync(path, 'utf8')).toBe(original);

      await input.press('Escape');
      await toggle.and(page.locator(':focus')).waitFor();
      await page.getByRole('button', { name: '保存', exact: true }).click();
      await page.getByRole('status').getByText('保存しました。', { exact: true }).waitFor();
      expect(readFileSync(path, 'utf8')).toBe(edited);
    } finally {
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest.each(['protection', 'model'] as const)('cancels pending Settings chat during %s when stopped or switched to another file', async (stage) => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-settings-cancel-'));
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    const responseGate = deferResponse();
    try {
      writeFileSync(join(directory, 'config.yaml'), 'concurrency: 2\n');
      writeFileSync(join(directory, 'runtime.yaml'), 'version: 1\n');
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage({ viewport: { width: 390, height: 800 }, isMobile: true, hasTouch: true });
      openedPage = page;
      page.setDefaultTimeout(10_000);
      await page.route('**/api/settings/chat?*', async (route) => {
        const request = route.request().postDataJSON();
        if (stage === 'model' && request.historyToProtect !== undefined) return route.continue();
        await responseGate.promise;
        await route.fulfill({ json: request.historyToProtect === undefined
          ? { message: '遅れて届いた応答', userMessage: request.message, proposal: null }
          : { message: '', userMessage: request.message, history: request.historyToProtect, proposal: null } });
      });
      await page.goto(origin);
      await page.getByRole('button', { name: '設定', exact: true }).click();
      const toggle = page.getByRole('button', { name: 'AIに相談', exact: true });
      await toggle.click();
      const chat = page.getByRole('complementary', { name: 'AIに相談', exact: true });
      const input = chat.getByRole('textbox', { name: 'AI へのメッセージ', exact: true });
      await vi.waitFor(async () => {
        const drawer = await chat.boundingBox();
        const yaml = await page.getByRole('region', { name: 'YAML', exact: true }).boundingBox();
        if (drawer === null || yaml === null) throw new Error('Settings and chat are not visible');
        expect(drawer.y).toBeGreaterThanOrEqual(yaml.y + yaml.height);
        expect(drawer.x + drawer.width).toBeLessThanOrEqual(390);
      });
      const message = '設定を見直したい';
      await input.fill(message);
      const start = async () => {
        const sent = stage === 'model' ? waitForSettingsModelRequest(page, message) : page.waitForRequest((request) =>
          new URL(request.url()).pathname === '/api/settings/chat' && request.postDataJSON()?.historyToProtect !== undefined);
        await chat.getByRole('button', { name: '送信', exact: true }).click();
        const request = await sent;
        await chat.getByRole('status').getByText('AIの応答を待っています', { exact: true }).waitFor();
        expect(await input.inputValue()).toBe('');
        expect(await chat.getByRole('log').textContent()).toBe('');
        return request;
      };
      const stopped = await start();
      const stopResult = page.waitForEvent('requestfailed', { predicate: (request) => request === stopped });
      await chat.getByRole('button', { name: '中断', exact: true }).click();
      await stopResult;
      expect(await input.inputValue()).toBe('');

      await input.fill(message);
      const switched = await start();
      const switchResult = page.waitForEvent('requestfailed', { predicate: (request) => request === switched });
      await page.getByRole('button', { name: 'runtime.yaml', exact: true }).click();
      await switchResult;
      await toggle.click();
      await chat.getByText('runtime.yaml', { exact: true }).waitFor();
      expect(await input.inputValue()).toBe('');
      await input.fill('切り替え先で編集中');
      responseGate.release();
      await page.unrouteAll({ behavior: 'wait' });
      expect(await input.inputValue()).toBe('切り替え先で編集中');
      expect(await chat.getByRole('log').textContent()).toBe('');
      expect(readFileSync(join(directory, 'config.yaml'), 'utf8')).toBe('concurrency: 2\n');
      expect(readFileSync(join(directory, 'runtime.yaml'), 'utf8')).toBe('version: 1\n');
    } finally {
      responseGate.release();
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest.each(['inline', 'dialog'])('reloads clean settings and preserves a pending %s edit during the read', async (editMode) => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-settings-'));
    const projectDirectory = join(directory, 'example-project');
    const globalConfig = join(directory, 'config.yaml');
    const projectConfig = join(projectDirectory, '.takt', 'config.yaml');
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      mkdirSync(join(projectDirectory, '.takt'), { recursive: true });
      writeFileSync(globalConfig, 'concurrency: 2\n');
      writeFileSync(projectConfig, 'task_poll_interval_ms: 120\n');
      const project = await registerProject({ globalConfigDirectory: directory, projectDirectory, command: 'ui' });
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage();
      openedPage = page;
      page.setDefaultTimeout(10_000);
      await page.goto(origin);
      const settings = page.getByRole('button', { name: '設定', exact: true });
      const agents = page.getByRole('button', { name: 'Agents', exact: true });
      const scope = page.getByLabel('設定の対象', { exact: true });
      const fields = page.getByRole('region', { name: '設定項目', exact: true });
      const yaml = page.getByRole('region', { name: 'YAML', exact: true });
      const interval = fields.getByLabel('task_poll_interval_ms', { exact: true });
      await settings.click();
      await scope.selectOption(project.id);
      await fields.getByText('並列実行数の適用値 2', { exact: true }).waitFor();

      await agents.click();
      writeFileSync(projectConfig, 'task_poll_interval_ms: 150\n');
      await settings.click();
      await yaml.getByText('task_poll_interval_ms: 150', { exact: true }).waitFor();
      expect(await interval.inputValue()).toBe('150');

      await agents.click();
      writeFileSync(globalConfig, 'concurrency: 3\n');
      await settings.click();
      await fields.getByText('並列実行数の適用値 3', { exact: true }).waitFor();
      expect(await interval.inputValue()).toBe('150');

      await agents.click();
      writeFileSync(projectConfig, 'task_poll_interval_ms: 200\n');
      const gate = deferResponse();
      await page.route('**/api/settings/yaml?*', async (route) => {
        await gate.promise;
        if (route.request().failure() === null) await route.continue();
      }, { times: 1 });
      const opening = page.waitForRequest((request) => new URL(request.url()).pathname === '/api/settings/yaml');
      try {
        await settings.click();
        const request = await opening;
        const cancelled = page.waitForEvent('requestfailed', { predicate: (failed) => failed === request });
        if (editMode === 'inline') {
          await interval.fill('180');
          await cancelled;
        } else {
          await fields.getByLabel('task_poll_interval_ms の操作', { exact: true }).click();
          await fields.getByRole('button', { name: 'YAML を編集', exact: true }).click();
          await cancelled;
          gate.release();
          const dialog = page.getByRole('dialog', { name: 'task_poll_interval_ms の YAML を編集', exact: true });
          const fragment = dialog.getByRole('textbox', { name: '項目の YAML', exact: true });
          expect(await fragment.inputValue()).toContain('task_poll_interval_ms: 150');
          await fragment.fill('task_poll_interval_ms: 180\n');
          await dialog.getByRole('button', { name: '適用', exact: true }).click();
        }
        await yaml.getByText('task_poll_interval_ms: 180', { exact: true }).waitFor();
        await page.getByRole('button', { name: '保存', exact: true }).click();
        await page.getByRole('alert').getByText('開いたあとにファイルが変更されました。読み直してから保存してください。').waitFor();
        expect(readFileSync(projectConfig, 'utf8')).toBe('task_poll_interval_ms: 200\n');
      } finally {
        gate.release();
      }
    } finally {
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest(
    'preserves Markdown rendering and literal line breaks in the rendered browser',
    async () => {
      const globalConfigDirectory = mkdtempSync(join(tmpdir(), 'takt-browser-global-'));
      const projectDirectory = mkdtempSync(join(tmpdir(), 'takt-browser-project-'));
      let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
      let openedPage: Page | undefined;
      try {
        const project = await registerProject({
          globalConfigDirectory,
          projectDirectory,
          command: 'ui',
        });
        const repository = await CentralTaskRepository.open({
          globalConfigDirectory,
          stateId: project.stateId,
          locationId: project.locationId,
          canonicalDirectory: project.canonicalDirectory,
          displayName: project.displayName,
        });
        const handle = await repository.enqueueAndClaim({
          task: 'original order',
          workflow: 'default',
          worktree: true,
          branch: 'codex/browser-retry',
          baseBranch: 'main',
        });
        const runningTask = await repository.adopt({
          taskId: handle.task.taskId,
          generation: handle.task.generation,
          executionId: handle.executionId,
          ownerToken: handle.ownerToken,
          pid: process.pid,
        });
        const contextualTask = await repository.updateExecutionContext({
          taskId: runningTask.taskId,
          generation: runningTask.generation,
          executionId: handle.executionId,
          ownerToken: handle.ownerToken,
          worktreePath: join(projectDirectory, 'takt-worktree'),
        });
        const failedTask = await repository.terminal({
          taskId: contextualTask.taskId,
          generation: contextualTask.generation,
          executionId: handle.executionId,
          ownerToken: handle.ownerToken,
          status: 'failed',
          failure: { code: 'browser_fixture', message: 'browser fixture task' },
        });
        const session: WebChatSessionDescription = {
          id: 'browser-session',
          workflow: 'default',
          mode: 'assistant',
          intro: '',
          provider: 'mock',
        };
        const retrySession: WebChatSessionDescription = {
          id: 'browser-retry-session',
          workflow: 'default',
          mode: 'assistant',
          intro: '',
          provider: 'mock',
          taskAction: {
            sessionId: 'browser-retry-session',
            taskId: failedTask.taskId,
            action: 'retry',
            generation: failedTask.generation,
            retryStartOptions: {
              defaultId: 'restart:plan',
              options: [{ id: 'restart:plan', label: 'plan', path: '"default" > "plan"', selectable: true }],
            },
          },
        };
        const chat: WebChatService = {
          create: (_projectDirectory, _request) => session,
          reconfigure: (_sessionId, _request) => session,
          restart: (_sessionId) => session,
          send: async (sessionId, text) => {
            if (sessionId === retrySession.id && text === '/go') {
              return {
                kind: 'task_instruction',
                task: BROWSER_LITERAL_RETRY_MESSAGE,
                taskAction: {
                  sessionId: retrySession.id,
                  taskId: failedTask.taskId,
                  action: 'retry',
                },
                taskActionOptionId: 'restart:plan',
              };
            }
            if (text === '/system') return { kind: 'error', message: BROWSER_LITERAL_SYSTEM_MESSAGE };
            return { kind: 'assistant_response', content: BROWSER_ASSISTANT_MARKDOWN };
          },
          commitTaskAction: (_sessionId, _reservationToken) => undefined,
          releaseTaskAction: (_sessionId, _reservationToken) => undefined,
        };
        const catalog: WebWorkflowCatalog = {
          categories: [{
            id: 'default',
            label: 'Default',
            workflows: [{ id: 'default', description: 'Browser verification', source: 'builtin' }],
          }],
          warnings: [],
        };
        server = await createWebUiServer({
          globalConfigDirectory,
          launch: async () => ({ pid: 1, disposition: 'started' as const, mode: 'run' as const }),
          taskActionConversation: async (_projectDirectory, taskId, action) => {
            if (taskId !== failedTask.taskId || action !== 'retry') {
              throw new Error('Unexpected browser task action');
            }
            return {
              action: 'retry',
              taskId,
              status: 'conversation' as const,
              chatSession: retrySession,
            };
          },
          chat,
          getWorkflowCatalog: () => catalog,
        });
        const origin = await listenWebUiServer(server, 0);
        const page = await openBrowserPage({ viewport: { width: 1440, height: 1000 } });
        openedPage = page;
        const pageErrors: string[] = [];
        page.on('pageerror', (error) => pageErrors.push(error.message));

        await page.goto(`${origin}/viewer`, { waitUntil: 'domcontentloaded' });
        await page.selectOption('#project', project.id);
        await page.locator('#workflow option[value="default"]').waitFor({ state: 'attached', timeout: 5000 });
        await page.waitForFunction(
          '() => !document.querySelector("#chat-message")?.disabled',
          undefined,
          { timeout: 5000 },
        );
        await page.click('#new-task-button');

        const sendMessage = async (text: string): Promise<void> => {
          const messageInput = page.locator('#chat-message');
          await messageInput.click();
          await messageInput.fill(text);
          await page.click('#chat-send-button');
        };
        const waitForNextAssistantResponse = async (): Promise<void> => {
          await page.locator('article.chat-entry-assistant').last().waitFor();
          await page.waitForFunction(
            '() => !document.querySelector("#chat-send-button")?.disabled',
            undefined,
            { timeout: 5000 },
          );
        };

        await sendMessage(BROWSER_LITERAL_USER_MESSAGE);
        const userParagraph = page.locator('article.chat-entry-user').last().locator('p');
        await userParagraph.waitFor();
        await waitForNextAssistantResponse();
        const userObservation = await userParagraph.evaluate(measureBrowserLiteralParagraph);
        const assistantEntry = page.locator('article.chat-entry-assistant').last();
        const assistantMarkdown = assistantEntry.locator('.markdown-view');
        await assistantMarkdown.waitFor();
        expect(await assistantMarkdown.locator('h1').textContent()).toBe('assistant');
        expect(await assistantMarkdown.locator('strong').textContent()).toBe('rendered');
        expect(await assistantMarkdown.locator('p').evaluate(readBrowserWhiteSpace))
          .toBe('normal');

        await sendMessage('/system');
        const systemParagraph = page.locator('article.chat-entry-system').last().locator('p');
        await systemParagraph.waitFor();
        const systemObservation = await systemParagraph.evaluate(measureBrowserLiteralParagraph);

        expect(userObservation.textContent).toBe(BROWSER_LITERAL_USER_MESSAGE);
        expect(userObservation.whiteSpace).toBe('pre-wrap');
        expect(new Set(userObservation.lineTops).size)
          .toBe(BROWSER_LITERAL_USER_MESSAGE.split('\n').length);
        expect(systemObservation.textContent).toBe(BROWSER_LITERAL_SYSTEM_MESSAGE);
        expect(systemObservation.whiteSpace).toBe('pre-wrap');
        expect(new Set(systemObservation.lineTops).size)
          .toBe(BROWSER_LITERAL_SYSTEM_MESSAGE.split('\n').length);

        await page.click('#chat-collapse-button');
        await page.waitForFunction(
          '() => document.body.dataset.screen === "viewer"',
          undefined,
          { timeout: 5000 },
        );
        const taskCard = page.locator(`article.task-card[data-task-id="${failedTask.taskId}"]`);
        await taskCard.waitFor();
        await taskCard.locator('details.task-actions > summary').click();
        const retryButton = taskCard.locator('button.task-action-retry');
        await retryButton.click();
        await page.waitForFunction(
          '() => document.body.dataset.screen === "task"'
            + ' && document.querySelector("#chat-surface")?.dataset.open === "true"'
            + ' && document.querySelector("#chat-task-action-context")?.hidden === false',
          undefined,
          { timeout: 5000 },
        );
        const retryButtonSelector = `article.task-card[data-task-id="${failedTask.taskId}"] button.task-action-retry`;
        await page.waitForFunction(
          '(selector) => document.querySelector(selector)?.disabled === false',
          retryButtonSelector,
          { timeout: 5000 },
        );
        await page.waitForFunction(
          '() => !document.querySelector("#chat-message")?.disabled',
          undefined,
          { timeout: 5000 },
        );

        await sendMessage('/markdown');
        const retryAssistantEntry = page.locator('article.chat-entry-assistant').last();
        await retryAssistantEntry.locator('.markdown-view').waitFor();
        await waitForNextAssistantResponse();

        await sendMessage('/go');
        const retryParagraph = page.locator('article.chat-entry-assistant').last().locator(':scope > p');
        await retryParagraph.waitFor();
        const retryObservation = await retryParagraph.evaluate(measureBrowserLiteralParagraph);
        expect(retryObservation.textContent).toBe(BROWSER_LITERAL_RETRY_MESSAGE);
        expect(retryObservation.whiteSpace).toBe('pre-wrap');
        expect(retryObservation.overflowWrap).toBe('anywhere');
        expect(new Set(retryObservation.lineTops).size)
          .toBe(BROWSER_LITERAL_RETRY_MESSAGE.split('\n').length);
        expect(pageErrors).toEqual([]);
      } finally {
        await closeBrowserFixture(openedPage, server);
        rmSync(globalConfigDirectory, { recursive: true, force: true });
        rmSync(projectDirectory, { recursive: true, force: true });
      }
    },
  );

  browserRegressionTest.each([404, 409])(
    'reports an Inbox refresh failure and recovers with a Manager conversation returning HTTP %i',
    async (managerStatus) => {
      const globalConfigDirectory = mkdtempSync(join(tmpdir(), 'takt-browser-inbox-'));
      let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
      let openedPage: Page | undefined;
      try {
        server = await createWebUiServer({
          globalConfigDirectory,
          launch: async () => { throw new Error('The Inbox browser test does not launch tasks'); },
        });
        const origin = await listenWebUiServer(server, 0);
        const page = await openBrowserPage({ viewport: { width: 390, height: 760 }, isMobile: true, hasTouch: true });
        openedPage = page;
        page.setDefaultTimeout(10_000);
        await pauseBrowserClock(page);

        const manager = { id: `manager-${'a'.repeat(64)}`, name: 'Inbox test workspace', repositories: [] };
        const previousQuestion = { id: 'b'.repeat(64), kind: 'question', body: 'Question before refresh' } as const;
        const latestQuestion = { id: 'c'.repeat(64), kind: 'question', body: 'Question after recovery' } as const;
        const conversationError = `Manager conversation unavailable (${managerStatus})`;
        const inventoryError = 'Inventory request temporarily unavailable';
        const previousMessage = 'Previous Manager message';
        const managerProposal: Proposal = {
          proposalId: randomUUID(), revision: 1, repository: 'Example', title: 'Manager proposal', objective: 'Review this proposal',
          acceptanceCriteria: [], constraints: [], outOfScope: [],
        };
        const draft = 'Draft saved in the Manager conversation';
        let phase: 'initial' | 'failed' | 'recovered' = 'initial';
        let partialInventory = false;
        await page.route(/\/api\/director\/state(?:\?|$)/u, (route) => {
          const target = new URL(route.request().url()).searchParams.get('target');
          if (target === manager.id && phase !== 'initial') {
            return route.fulfill({ status: managerStatus, json: { error: conversationError } });
          }
          if (target === null && phase === 'failed') {
            return route.fulfill({ status: 503, json: { error: inventoryError } });
          }
          const state: DashboardState = {
            inventory: {
              managers: [manager], goals: [], inquiries: [phase === 'recovered' ? latestQuestion : previousQuestion],
              running: false, incomplete: partialInventory,
            },
            conversation: target === null ? undefined : {
              messages: [{ id: 'message-1', sequence: 1, role: 'assistant', text: target === manager.id ? previousMessage : 'Director message' }],
              next: null, running: false, incomplete: false, proposals: target === manager.id ? [managerProposal] : [],
            },
          };
          return route.fulfill({ json: state });
        });
        await page.route('**/api/director/workers', (route) => route.fulfill({ json: { workers: [] } }));
        await page.route(/\/api\/director\/log\?/u, (route) => route.fulfill({ json: { status: 'empty' } }));

        await page.goto(origin);
        await page.getByRole('button', { name: 'Agents', exact: true }).click();
        await page.getByRole('button', { name: /^Inbox test workspace /u }).click();
        await page.getByRole('button', { name: '会話を開く' }).click();
        const message = page.getByRole('log', { name: '会話ログ' }).getByText(previousMessage);
        await message.waitFor();
        const managerProposals = page.locator('#conversation #manager-proposal');
        await managerProposals.getByText('登録案 (1)', { exact: true }).click();
        await managerProposals.getByRole('button', { name: 'Manager proposal Example' }).click();
        await managerProposals.getByText(managerProposal.objective, { exact: true }).waitFor();
        const composer = page.getByRole('textbox', { name: 'メッセージ' });
        await composer.fill(draft);
        await page.getByRole('button', { name: /^Inbox を/u }).click();
        const inbox = page.getByRole('region', { name: 'Inbox', exact: true });
        const inboxError = inbox.getByRole('status').filter({ hasText: inventoryError });
        await inbox.getByText(previousQuestion.body).waitFor();
        expect(await inboxError.count()).toBe(0);

        const refresh = () => page.locator('html').dispatchEvent('visibilitychange', { bubbles: true });
        phase = 'failed';
        await refresh();
        await inboxError.waitFor();
        expect(await inbox.getByText(previousQuestion.body).isVisible()).toBe(true);

        phase = 'recovered';
        await refresh();
        await inbox.getByText(latestQuestion.body).waitFor();
        expect(await inboxError.count()).toBe(0);
        expect(await inbox.getByText(previousQuestion.body).count()).toBe(0);

        partialInventory = true;
        await refresh();
        const partial = inbox.getByRole('status').filter({ hasText: '問い合わせの一部を取得できませんでした。' });
        await partial.waitFor();
        expect(await inbox.getByText(latestQuestion.body).isVisible()).toBe(true);

        await page.keyboard.press('Escape');
        await inbox.waitFor({ state: 'hidden' });
        expect(await message.isVisible()).toBe(true);
        expect(await composer.inputValue()).toBe(draft);
        expect(await page.getByText(conversationError, { exact: true }).isVisible()).toBe(true);
        expect(await page.getByRole('button', { name: '送信', exact: true }).isDisabled()).toBe(true);
      } finally {
        await closeBrowserFixture(openedPage, server);
        rmSync(globalConfigDirectory, { recursive: true, force: true });
      }
    },
  );

  browserRegressionTest('keeps the selected goal history when a different goal send is accepted', async () => {
    const globalConfigDirectory = mkdtempSync(join(tmpdir(), 'takt-browser-goal-send-'));
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    let releaseFirstPost!: () => void;
    const pendingFirstPost = new Promise<void>((resolve) => { releaseFirstPost = resolve; });
    let releaseHistory!: () => void;
    const pendingHistory = new Promise<void>((resolve) => { releaseHistory = resolve; });
    let observeHistory!: () => void;
    const historyRequested = new Promise<void>((resolve) => { observeHistory = resolve; });
    try {
      server = await createWebUiServer({
        globalConfigDirectory,
        launch: async () => { throw new Error('The goal conversation test does not launch tasks'); },
      });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage({ viewport: { width: 1600, height: 900 }, reducedMotion: 'reduce' });
      openedPage = page;
      page.setDefaultTimeout(10_000);
      await pauseBrowserClock(page);
      const manager = { id: `manager-${'a'.repeat(64)}`, name: 'Goal test workspace', repositories: [{ id: 'repo', name: 'Project' }] };
      const goal = (id: string, title: string): Goal => ({
        id: id.repeat(64), goalId: id, managerId: manager.id, repository: 'Project', repositoryId: 'repo',
        title, objective: `Context for ${title}`, lane: 'work', executionStatus: 'active',
      });
      const first = goal('b', 'First goal');
      const second = goal('c', 'Second goal');
      const managerReads: Array<readonly [string | null, string | null]> = [];
      const posts: unknown[] = [];
      let accepted = 0;

      await page.route(/\/api\/director\/state(?:\?|$)/u, async (route) => {
        const params = new URL(route.request().url()).searchParams;
        const target = params.get('target');
        const before = params.get('beforeSequence');
        const older = before !== null;
        if (target === manager.id) managerReads.push([before, params.get('beforeRole')]);
        if (older) {
          if (target === manager.id) observeHistory();
          await pendingHistory;
        }
        const messages = Array.from({ length: older ? 1 : 10 }, (_, index) => ({
          id: `${target}-${older ? 1 : index + 2 + accepted}`, sequence: older ? 1 : index + 2 + accepted, role: 'assistant' as const,
          text: `${older ? 'Older response' : `Latest response ${accepted}`} message ${index}\n\n`
            + 'Scrollable conversation fixture. '.repeat(older ? 110 : 3),
        }));
        const state: DashboardState = {
          inventory: { managers: [manager], goals: [first, second], inquiries: [], running: false, incomplete: false },
          conversation: target === null ? undefined : {
            messages, next: older ? null : { sequence: messages[0]!.sequence, reply: true }, proposals: [], running: false, incomplete: false,
          },
        };
        return route.fulfill({ json: state });
      });
      await page.route('**/api/director/commands', async (route) => {
        posts.push(route.request().postDataJSON());
        if (posts.length === 1) await pendingFirstPost;
        accepted += 1;
        await route.fulfill({ status: 202, json: { operationId: `operation-${accepted}` } });
      });

      await page.goto(origin);
      await page.getByRole('button', { name: 'Board', exact: true }).click();
      const card = (title: string) => page.locator('#board').getByRole('button', { name: new RegExp(title, 'u') });
      const messages = page.getByRole('log', { name: '会話ログ' });
      const input = page.getByRole('textbox', { name: 'メッセージ' });
      const send = page.getByRole('button', { name: '送信', exact: true });
      const latest = page.getByRole('button', { name: '最新の発言へ戻る', exact: true });
      await card(first.title!).click();
      await page.getByRole('dialog', { name: 'ゴールの詳細', exact: true }).getByRole('button', { name: 'Managerと会話', exact: true }).click();
      await messages.getByText('Latest response 0 message 4').waitFor();
      await input.fill('Held first goal message');
      const firstPost = page.waitForRequest((request) => request.method() === 'POST' && request.url().endsWith('/api/director/commands'));
      await send.click();
      await firstPost;

      const readCount = managerReads.length;
      await card(second.title!).click();
      await page.getByRole('dialog', { name: 'ゴールの詳細', exact: true }).getByRole('button', { name: 'Managerと会話', exact: true }).click();
      const context = page.locator('#goal-details summary');
      await context.getByText(second.title!, { exact: true }).waitFor();
      await input.fill('Second goal draft');
      expect(await page.getByRole('button', { name: '前の10件', exact: true }).count()).toBe(0);
      expect(managerReads).toHaveLength(readCount);
      const feed = page.getByRole('region', { name: '会話と登録案' });
      const olderRequest = page.waitForRequest((request) => {
        const params = new URL(request.url()).searchParams;
        return params.get('target') === manager.id && params.has('beforeSequence');
      });
      await feed.press('Home');
      await olderRequest;
      await historyRequested;
      expect(managerReads.slice(readCount)).toEqual([['2', 'assistant']]);
      await page.getByText('履歴を読み込み中', { exact: true }).waitFor();
      const anchor = messages.getByText('Latest response 0 message 0', { exact: true });
      const anchorPosition = async () => (await anchor.boundingBox())!.y - (await feed.boundingBox())!.y;
      const beforePrepend = await anchorPosition();

      releaseFirstPost();
      await messages.getByText('Latest response 1 message 9', { exact: true }).waitFor();
      expect(await anchorPosition()).toBeCloseTo(beforePrepend, 0);
      expect(managerReads.filter(([before]) => before !== null)).toEqual([['2', 'assistant']]);
      releaseHistory();
      await messages.getByText('Older response message 0', { exact: true }).waitFor();
      expect(await anchorPosition()).toBeCloseTo(beforePrepend, 0);
      const readingOlder = await feed.evaluate((node: { scrollTop: number }) => node.scrollTop);
      expect(readingOlder).toBeGreaterThan(0);
      const arrow = (await latest.boundingBox())!;
      const viewport = (await feed.boundingBox())!;
      expect(arrow.y).toBeGreaterThan(viewport.y + viewport.height / 2);
      expect(arrow.y + arrow.height).toBeLessThanOrEqual(viewport.y + viewport.height);
      expect(arrow.y + arrow.height).toBeLessThan((await input.boundingBox())!.y);
      expect(await input.inputValue()).toBe('Second goal draft');
      expect(await context.getByText(second.title!, { exact: true }).isVisible()).toBe(true);

      await card(first.title!).click();
      await page.getByRole('dialog', { name: 'ゴールの詳細', exact: true }).getByRole('button', { name: 'Managerと会話', exact: true }).click();
      expect(await feed.evaluate((node: { scrollTop: number }) => node.scrollTop)).toBe(readingOlder);
      expect(await input.inputValue()).toBe('');
      await input.fill('Active first goal message');
      await send.click();
      await messages.getByText('Latest response 2 message 4').waitFor();
      expect(await latest.count()).toBe(0);
      expect(posts).toEqual([
        { kind: 'message', target: manager.id, goal: first.id, text: 'Held first goal message' },
        { kind: 'message', target: manager.id, goal: first.id, text: 'Active first goal message' },
      ]);
    } finally {
      releaseFirstPost();
      releaseHistory();
      await closeBrowserFixture(openedPage, server);
      rmSync(globalConfigDirectory, { recursive: true, force: true });
    }
  });

  browserRegressionTest.each([[320, 240], [320, 321], [360, 321]])('keeps a Board send check reachable by touch at %i×%i', async (width, height) => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-short-board-'));
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage({ viewport: { width, height }, isMobile: true, hasTouch: true });
      openedPage = page;
      page.setDefaultTimeout(10_000);
      await pauseBrowserClock(page);
      const manager = { id: `manager-${'a'.repeat(64)}`, name: 'Short Board workspace', repositories: [{ id: 'repo', name: 'Project' }] };
      const goal: Goal = { id: 'b'.repeat(64), goalId: 'short-board', managerId: manager.id, repository: 'Project',
        repositoryId: 'repo', title: 'Short Board goal', objective: 'Check the command after sending', lane: 'work', executionStatus: 'active' };
      const state: DashboardState = {
        inventory: { managers: [manager], goals: [goal], inquiries: [], running: false, incomplete: false },
        conversation: { messages: Array.from({ length: 10 }, (_, index) => ({
          id: `message-${index}`, sequence: index + 1, role: 'assistant',
          text: index === 9 ? 'Existing conversation' : `Earlier message ${index + 1}`,
        })),
          next: null, running: false, incomplete: false, proposals: [] },
        webOperationIds: true,
      };
      await page.route(/\/api\/director\/state(?:\?|$)/u, (route) => route.fulfill({ json: state }));
      await page.route('**/api/director/commands', (route) => route.abort('connectionreset'));
      await page.route(/\/api\/director\/acceptance\?/u, (route) =>
        route.fulfill({ json: { status: 'accepted', receipt: { operationId: randomUUID() } } }));

      await page.goto(origin);
      await page.getByRole('button', { name: 'Board', exact: true }).tap();
      await page.getByRole('button', { name: /Short Board goal/u }).tap();
      await page.getByRole('dialog', { name: 'ゴールの詳細', exact: true }).getByRole('button', { name: 'Managerと会話', exact: true }).tap();
      await page.getByText('Existing conversation', { exact: true }).waitFor();
      const feed = page.getByRole('region', { name: '会話と登録案' });
      const latest = page.getByRole('button', { name: '最新の発言へ戻る', exact: true });
      await feed.evaluate((node: { scrollTop: number; scrollHeight: number }) => { node.scrollTop = node.scrollHeight / 2; });
      await latest.waitFor();
      const arrow = (await latest.boundingBox())!;
      const viewport = (await feed.boundingBox())!;
      expect([arrow.width, arrow.height]).toEqual([44, 44]);
      expect(arrow.y).toBeGreaterThanOrEqual(viewport.y);
      expect(arrow.y + arrow.height).toBeLessThanOrEqual(viewport.y + viewport.height);
      expect(arrow.y + arrow.height).toBeLessThan((await page.locator('#composer').boundingBox())!.y);
      await latest.tap();
      await latest.waitFor({ state: 'hidden' });
      await page.getByRole('textbox', { name: 'メッセージ' }).fill('Check this send');
      await page.getByRole('button', { name: '送信', exact: true }).tap();

      const check = page.getByRole('button', { name: '送信の受付を確認' });
      await check.waitFor();
      const panel = page.locator('#surface .conversation');
      await panel.evaluate((node: { scrollTop: number }) => { node.scrollTop = 0; });
      const box = (await panel.boundingBox())!;
      const toolbar = (await page.locator('.toolbar').boundingBox())!;
      expect(box.y).toBeGreaterThanOrEqual(toolbar.y + toolbar.height);
      await page.mouse.move(box.x + box.width / 2, box.y + 12);
      await page.mouse.wheel(0, await panel.evaluate((node: { scrollHeight: number }) => node.scrollHeight));
      await vi.waitFor(async () => {
        expect(await panel.evaluate((node: { scrollTop: number }) => node.scrollTop)).toBeGreaterThan(0);
        const reachable = (await check.boundingBox())!;
        expect(reachable.y).toBeGreaterThanOrEqual(box.y);
        expect(reachable.y + reachable.height).toBeLessThanOrEqual(box.y + box.height);
      });
      await check.tap();
      await check.waitFor({ state: 'hidden' });
    } finally {
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('fills a short Director log and retries only after an older page fails', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-short-history-'));
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage({ viewport: { width: 1440, height: 1600 } });
      openedPage = page;
      await pauseBrowserClock(page);
      const cursors: Array<string | null> = [];
      await page.route(/\/api\/director\/state(?:\?|$)/u, (route) => {
        const before = new URL(route.request().url()).searchParams.get('beforeSequence');
        if (before !== null) {
          cursors.push(before);
          if (cursors.length === 1) return route.fulfill({ status: 503, json: { error: 'History unavailable' } });
        }
        const messages = Array.from({ length: before === null ? 10 : 1 }, (_, index) => ({
          id: before === null ? `recent-${index}` : 'older', role: 'assistant' as const,
          sequence: before === null ? 20 + index : 1, text: before === null ? `Recent ${index}` : 'Older result',
        }));
        const state: DashboardState = { inventory: { managers: [], goals: [], inquiries: [], running: false, incomplete: false },
          conversation: { messages, next: before === null ? { sequence: 20, reply: true } : null,
            running: false, incomplete: false, proposals: [] } };
        return route.fulfill({ json: state });
      });

      await page.goto(origin);
      const log = page.getByRole('log', { name: '会話ログ' });
      await log.getByText('Recent 0', { exact: true }).waitFor();
      const retry = page.getByRole('button', { name: '履歴を再試行' });
      await retry.waitFor();
      expect(cursors).toEqual(['20']);
      await page.clock.runFor(4000);
      expect(cursors).toEqual(['20']);
      await retry.click();
      await log.getByText('Older result', { exact: true }).waitFor();
      expect(cursors).toEqual(['20', '20']);
      expect(await log.getByText('Recent 9', { exact: true }).count()).toBe(1);
      expect(await page.getByRole('button', { name: '前の10件', exact: true }).count()).toBe(0);
    } finally {
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('anchors live history and drops gaps or stale pages across transcript clears', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-history-boundary-'));
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    let releaseStale!: () => void;
    const stale = new Promise<void>((resolve) => { releaseStale = resolve; });
    let observeStale!: () => void;
    const staleRequested = new Promise<void>((resolve) => { observeStale = resolve; });
    try {
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage({ viewport: { width: 1024, height: 720 }, reducedMotion: 'reduce' });
      openedPage = page;
      page.setDefaultTimeout(10000);
      await pauseBrowserClock(page);
      const requests: number[] = [];
      let nextLatest = 11;
      let beforeSlidingWindow = true;
      let replyArrived = false;
      let cleared = false;
      let incomplete = false;
      let historyStatus: NonNullable<DashboardState['conversation']>['historyStatus'];
      let rejectedClear = false;
      let unavailable = false;
      let afterClearLatest: number | null = null;
      const entries = (first: number, count = 10): HistoryEntry[] => Array.from({ length: count }, (_, index) => {
        const sequence = first + index;
        return { id: `sequence-${sequence}`, role: 'assistant' as const, sequence,
          text: `Message ${sequence}\n\n${'A long enough message to create a scrollable viewport. '.repeat(5)}` };
      });
      await page.route(/\/api\/director\/state(?:\?|$)/u, async (route) => {
        if (unavailable) return route.fulfill({ status: 503, json: { error: 'Conversation temporarily unavailable' } });
        const before = new URL(route.request().url()).searchParams.get('beforeSequence');
        const cursor = before === null ? null : Number(before);
        if (cursor !== null) requests.push(cursor);
        if (cursor === 30) {
          observeStale();
          await stale;
          // The client deliberately cancels this response when the latest page records a clear.
          await route.fulfill({ json: { conversation: { messages: entries(20), next: { sequence: 20, reply: true },
            running: false, incomplete: false, proposals: [] } } }).catch(() => {});
          return;
        }
        const first = cursor === null ? nextLatest : cursor - 10;
        const initialPage = beforeSlidingWindow && cursor === null;
        const messages: HistoryEntry[] = cleared && !incomplete
          ? afterClearLatest !== null && cursor === null ? entries(afterClearLatest) : [
            { id: 'clear', sequence: 60, role: 'user', text: '/clear' },
            { id: 'clear', sequence: 60, role: 'assistant', text: 'Conversation cleared.' },
          ] : entries(first, initialPage ? 9 : 10);
        if (initialPage) {
          const earlier = messages[1]!;
          messages[1] = { ...earlier, role: 'user' };
          if (replyArrived) messages.splice(2, 0, { ...earlier, text: 'Late reply to an earlier message' });
        }
        if (rejectedClear && cursor === null && !cleared) {
          messages[messages.length - 1] = { id: 'rejected-clear', sequence: first + 9, role: 'assistant', text: 'Clear rejected' };
        }
        const state: DashboardState = { inventory: { managers: [], goals: [], inquiries: [], running: false, incomplete: false },
          conversation: { messages: historyStatus === undefined ? messages : [], historyStatus,
            next: historyStatus !== undefined ? null : cleared ? afterClearLatest !== null && cursor === null && !incomplete ? { sequence: afterClearLatest, reply: true } : null
            : initialPage ? null : { sequence: first, reply: true },
            ...(cleared && !incomplete ? { clearedThrough: 60 } : {}), running: !cleared && nextLatest === 40, incomplete, proposals: [] } };
        return route.fulfill({ json: state });
      });
      await page.route('**/api/director/workers', (route) => route.fulfill({ json: { workers: [] } }));

      await page.goto(origin);
      const log = page.getByRole('log', { name: '会話ログ' });
      const message = (sequence: number) => log.getByText(`Message ${sequence}`, { exact: true });
      const refresh = () => page.locator('html').dispatchEvent('visibilitychange', { bubbles: true });
      await message(19).waitFor();
      historyStatus = 'preparing';
      await refresh();
      await log.getByText('履歴を読み込み中', { exact: true }).waitFor();
      expect(await message(19).count()).toBe(1);
      historyStatus = 'unavailable';
      await refresh();
      await log.getByText('履歴を取得できません。', { exact: true }).waitFor();
      expect(await message(19).count()).toBe(1);
      historyStatus = undefined;
      await refresh();
      const anchorY = async () => (await message(14).boundingBox())!.y - (await log.boundingBox())!.y;
      await log.evaluate((viewport: { scrollTop: number }, delta: number) => { viewport.scrollTop += delta; }, await anchorY() - 80);
      await page.getByRole('button', { name: '最新の発言へ戻る' }).waitFor();
      const originalPosition = await anchorY();
      replyArrived = true;
      await refresh();
      await log.getByText('Late reply to an earlier message', { exact: true }).waitFor();
      expect(await message(11).count()).toBe(1);
      expect(await anchorY()).toBeCloseTo(originalPosition, 0);

      beforeSlidingWindow = false;
      nextLatest = 12;
      await refresh();
      await message(21).waitFor();
      expect(await anchorY()).toBeCloseTo(originalPosition, 0);
      expect(await message(11).count()).toBe(0);

      unavailable = true;
      await refresh();
      await page.locator('main').getByText('Conversation temporarily unavailable', { exact: true }).waitFor();
      await log.press('Home');
      await vi.waitFor(async () => expect(await log.evaluate((viewport: { scrollTop: number }) => viewport.scrollTop)).toBe(0));
      expect(requests).toEqual([]);
      unavailable = false;
      await refresh();
      await message(2).waitFor();
      rejectedClear = true;
      await refresh();
      await log.getByText('Clear rejected', { exact: true }).waitFor();
      expect(await message(2).count()).toBe(1);

      rejectedClear = false;
      nextLatest = 40;
      await refresh();
      await page.getByText('応答中', { exact: true }).waitFor();
      expect(await message(2).count()).toBe(1);
      expect(await message(49).count()).toBe(0);
      const goToLatest = page.getByRole('button', { name: '最新の発言へ戻る', exact: true });
      expect(await goToLatest.getAttribute('title')).toBe('最新の発言へ戻る');
      const arrow = (await goToLatest.boundingBox())!;
      const viewport = (await log.boundingBox())!;
      expect(arrow.y).toBeGreaterThan(viewport.y + viewport.height / 2);
      expect(arrow.y + arrow.height).toBeLessThanOrEqual(viewport.y + viewport.height);
      await goToLatest.press('Enter');
      await log.and(page.locator(':focus')).waitFor();
      await goToLatest.waitFor({ state: 'hidden' });
      await message(49).waitFor();
      expect(await message(2).count()).toBe(0);
      expect(requests).toEqual([12]);
      await log.press('Home');
      await message(30).waitFor();
      expect(requests).toEqual([12, 40]);
      await vi.waitFor(async () => expect(await log.evaluate((viewport: { scrollTop: number }) => viewport.scrollTop)).toBeGreaterThan(1));
      await log.press('Home');
      await vi.waitFor(() => expect(requests).toEqual([12, 40, 30]));
      await staleRequested;
      cleared = true;
      historyStatus = 'preparing';
      await refresh();
      await log.getByText('履歴を読み込み中', { exact: true }).waitFor();
      expect(await message(30).count()).toBe(0);
      historyStatus = undefined;
      await refresh();
      await log.getByText('Conversation cleared.', { exact: true }).waitFor();
      expect(await log.getByText('/clear', { exact: true }).count()).toBe(1);
      releaseStale();
      expect(await message(30).count()).toBe(0);
      expect(await message(20).count()).toBe(0);
      expect(requests).toEqual([12, 40, 30]);

      incomplete = true;
      await refresh();
      await page.getByText('一部のデータを読み込めませんでした。', { exact: true }).waitFor();
      expect(await message(49).count()).toBe(0);
      expect(await message(30).count()).toBe(0);

      incomplete = false;
      afterClearLatest = 61;
      await refresh();
      await message(70).waitFor();
      const afterClearAnchorY = async () => (await message(63).boundingBox())!.y - (await log.boundingBox())!.y;
      await log.evaluate((viewport: { scrollTop: number }, delta: number) => { viewport.scrollTop += delta; }, await afterClearAnchorY() - 80);
      await page.getByRole('button', { name: '最新の発言へ戻る' }).waitFor();
      const savedPosition = await afterClearAnchorY();
      await page.getByRole('button', { name: 'Agents', exact: true }).click();
      await page.getByRole('button', { name: 'Chat', exact: true }).click();
      await message(70).waitFor();
      expect(await afterClearAnchorY()).toBeCloseTo(savedPosition, 0);

      await log.press('Home');
      await log.getByText('Conversation cleared.', { exact: true }).waitFor();
      await goToLatest.click();
      await goToLatest.waitFor({ state: 'hidden' });
      afterClearLatest = 71;
      await refresh();
      await message(80).waitFor();
      expect(await message(70).count()).toBe(0);
    } finally {
      releaseStale();
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('routes Goals decisions to the selected Manager while keeping the Director draft', async () => {
    const globalConfigDirectory = mkdtempSync(join(tmpdir(), 'takt-manager-proposals-'));
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      server = await createWebUiServer({
        globalConfigDirectory,
        launch: async () => { throw new Error('The proposal browser test does not launch tasks'); },
      });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage({ viewport: { width: 1280, height: 760 } });
      openedPage = page;
      page.setDefaultTimeout(10_000);
      await pauseBrowserClock(page);
      const managers = ['a', 'b'].map((name) => ({ id: `manager-${name.repeat(64)}`, name, repositories: [] }));
      const summary = { proposalId: randomUUID(), revision: 2, repository: 'docs', title: 'Shared title' };
      const commands: unknown[] = [];
      const decided = new Set<string>();
      let reassigned: string | undefined;
      let listIncomplete = false;
      let listPending = false;
      let conversationIncomplete = false;
      let missedDismissal: string | undefined;
      const acceptanceChecks: (string | null)[] = [];
      let unconfirmed = true;
      await page.route(/\/api\/director\/state(?:\?|$)/u, (route) => {
        const params = new URL(route.request().url()).searchParams;
        const target = params.get('target');
        const state: DashboardState = {
          inventory: { managers, goals: [], inquiries: [], running: false, incomplete: false },
          webOperationIds: true,
          managerProposals: params.has('goals') && !listPending ? {
            proposals: listIncomplete ? [] : managers.filter(({ id }) => id !== reassigned && !decided.has(id)).map(({ id }) => ({ ...summary, target: id })),
            incomplete: listIncomplete,
          } : undefined,
          conversation: target === null ? undefined : {
            messages: [], next: null, running: false, incomplete: false, proposalDiscussion: true,
            proposalListIncomplete: conversationIncomplete ? true : undefined,
            proposals: conversationIncomplete || decided.has(target) || target === reassigned ? []
              : [{ ...summary, objective: `Review ${target}`, acceptanceCriteria: [], constraints: [], outOfScope: [] }],
          },
        };
        return route.fulfill({ json: state });
      });
      await page.route('**/api/director/commands', (route) => {
        const command = route.request().postDataJSON();
        commands.push(command);
        if (!command.approve && missedDismissal === undefined) {
          missedDismissal = command.clientOperationId;
          return route.abort('connectionreset');
        }
        return route.fulfill({ status: 202, json: { operationId: randomUUID(), eventId: randomUUID(), target: command.target, status: 'pending' } });
      });
      await page.route(/\/api\/director\/acceptance\?/u, (route) => {
        acceptanceChecks.push(new URL(route.request().url()).searchParams.get('id'));
        return route.fulfill({ json: { status: 'unconfirmed' } });
      });
      await page.route(/\/api\/director\/operation\?/u, (route) => {
        const target = new URL(route.request().url()).searchParams.get('target');
        if (unconfirmed) {
          unconfirmed = false;
          return route.fulfill({ json: { status: 'unconfirmed', message: 'Awaiting confirmation' } });
        }
        if (target !== null) decided.add(target);
        return route.fulfill({ json: { status: 'completed' } });
      });

      await page.goto(origin);
      const composer = page.getByRole('textbox', { name: 'メッセージ' });
      await composer.fill('Director draft');
      await page.getByRole('button', { name: 'Goals', exact: true }).click();
      const goals = page.getByRole('region', { name: 'Goals', exact: true });
      const director = goals.getByRole('region', { name: 'Director', exact: true }).getByTitle(summary.title);
      const manager = goals.getByRole('region', { name: 'Manager', exact: true });
      const dialog = page.getByRole('dialog', { name: '登録案の詳細' });
      for (const { id, name } of managers) {
        const approve = name === 'a';
        const inline = page.locator('#manager-proposal');
        const row = manager.getByRole('button').filter({ hasText: `Manager | ${name}` });
        await row.click();
        await dialog.getByText(`Review ${id}`, { exact: true }).waitFor();
        if (approve) {
          reassigned = id;
          await page.locator('html').dispatchEvent('visibilitychange', { bubbles: true });
          await dialog.getByText('選択した登録案を取得できません。', { exact: true }).waitFor();
          expect(await dialog.getByRole('button', { name: /承認|見送る|Managerと相談/u }).count()).toBe(0);
          reassigned = undefined;
          await page.locator('html').dispatchEvent('visibilitychange', { bubbles: true });
          await dialog.getByRole('button', { name: 'Managerと相談', exact: true }).click();
          await page.getByRole('heading', { name: `Manager | ${name}`, exact: true }).waitFor();
          const goalsButton = page.getByRole('button', { name: 'Goals', exact: true });
          await goalsButton.click();
          await goals.waitFor({ state: 'hidden' });
          conversationIncomplete = true;
          await page.locator('html').dispatchEvent('visibilitychange', { bubbles: true });
          const warning = inline.getByText('一部の登録案の担当を確認できませんでした。', { exact: true });
          await warning.waitFor();
          expect(await inline.getByText('登録案 (1)', { exact: true }).count()).toBe(0);
          conversationIncomplete = false;
          await inline.getByRole('button', { name: '登録案を再取得', exact: true }).click();
          await warning.waitFor({ state: 'detached' });
          await inline.getByText('登録案 (1)', { exact: true }).waitFor();
          await composer.fill('Review before sending');
          const send = page.getByRole('button', { name: '送信', exact: true });
          await vi.waitFor(async () => expect(await send.isEnabled()).toBe(true));
          reassigned = id;
          await page.locator('html').dispatchEvent('visibilitychange', { bubbles: true });
          await page.locator('.attachment-status').getByText('選択した登録案を取得できません。').waitFor();
          expect(await send.isDisabled()).toBe(true);
          await composer.press('Enter');
          expect(commands).toHaveLength(0);
          reassigned = undefined;
          await page.locator('html').dispatchEvent('visibilitychange', { bubbles: true });
          await vi.waitFor(async () => expect(await send.isEnabled()).toBe(true));
          expect(await composer.inputValue()).toBe('Review before sending');
          listPending = true;
          await page.getByRole('button', { name: `登録案 ${summary.title} · 第${summary.revision}版`, exact: true }).click();
          await dialog.getByText('読み込み中', { exact: true }).waitFor();
          expect(await dialog.getByText('選択した登録案を取得できません。').count()).toBe(0);
          expect(await dialog.getByRole('button', { name: /承認|見送る|Managerと相談/u }).count()).toBe(0);
          listPending = false;
          await page.locator('html').dispatchEvent('visibilitychange', { bubbles: true });
          await dialog.getByText(`Review ${id}`, { exact: true }).waitFor();
          await page.keyboard.press('Escape');
          const toggle = inline.getByText('登録案 (1)', { exact: true });
          await toggle.click();
          await inline.getByRole('button', { name: 'Shared title docs', exact: true }).click();
          await inline.getByText(`Review ${id}`, { exact: true }).waitFor();
          await toggle.click();
          await goalsButton.click();
          await row.click();
        }
        await dialog.getByRole('button', { name: approve ? '承認' : '見送る', exact: true }).click();
        if (!approve) {
          const retry = dialog.getByRole('button', { name: /同じ操作を再試行/u });
          await retry.waitFor();
          listIncomplete = true;
          await page.locator('html').dispatchEvent('visibilitychange', { bubbles: true });
          await dialog.getByText(/担当を確認できないため再送できません/u).waitFor();
          expect(await retry.count()).toBe(0);
          listIncomplete = false;
          await dialog.getByRole('button', { name: '登録案を再取得' }).click();
          await retry.waitFor();
          reassigned = id;
          await page.locator('html').dispatchEvent('visibilitychange', { bubbles: true });
          const recheck = dialog.getByRole('button', { name: `${summary.title}の結果を確認`, exact: true });
          await recheck.waitFor();
          await dialog.getByText(/担当 Manager の登録案にないため再送できません/u).waitFor();
          expect(await retry.count()).toBe(0);
          await recheck.click();
          await vi.waitFor(() => expect(acceptanceChecks).toEqual([missedDismissal]));
          await recheck.waitFor();
          expect(await retry.count()).toBe(0);
          expect(commands).toHaveLength(2);
          reassigned = undefined;
          await page.locator('html').dispatchEvent('visibilitychange', { bubbles: true });
          await retry.click();
        }
        await dialog.getByRole('status').filter({ hasText: '処理結果を確認' }).waitFor();
        await page.clock.fastForward(4_001);
        if (approve) {
          await dialog.getByText('Awaiting confirmation', { exact: true }).waitFor();
          reassigned = id;
          await page.locator('html').dispatchEvent('visibilitychange', { bubbles: true });
          await dialog.getByRole('button', { name: `${summary.title}の結果を確認`, exact: true }).waitFor();
          expect(await dialog.getByRole('button', { name: /承認|見送る|Managerと相談/u }).count()).toBe(0);
          await page.keyboard.press('Escape');
          await inline.getByRole('button', { name: `${summary.title}の結果を確認`, exact: true }).click();
        }
        await row.waitFor({ state: 'detached' });
        expect(commands.at(-1)).toEqual({ kind: 'proposal', target: id, proposalId: summary.proposalId, revision: summary.revision, approve,
          clientOperationId: expect.any(String) });
        if (!approve) await page.keyboard.press('Escape');
        await dialog.waitFor({ state: 'hidden' });
      }
      await page.getByRole('button', { name: 'Director', exact: true }).click();
      await director.click();
      await dialog.getByText('Review director', { exact: true }).waitFor();
      await page.keyboard.press('Escape');
      expect(await composer.inputValue()).toBe('Director draft');
      expect(commands).toHaveLength(3);
      expect(commands[2]).toEqual(commands[1]);
    } finally {
      await closeBrowserFixture(openedPage, server);
      rmSync(globalConfigDirectory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('decides Director proposals with both Issue choices and preserves draft and history', async () => {
    const globalConfigDirectory = mkdtempSync(join(tmpdir(), 'takt-browser-proposals-'));
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      server = await createWebUiServer({
        globalConfigDirectory,
        launch: async () => { throw new Error('The proposal browser test does not launch tasks'); },
      });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage({ viewport: { width: 390, height: 760 }, isMobile: true, hasTouch: true });
      openedPage = page;
      page.setDefaultTimeout(10_000);
      await pauseBrowserClock(page);
      const first: Proposal = {
        proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 1, repository: 'docs', title: 'First proposal',
        objective: 'First detailed objective', acceptanceCriteria: [], constraints: [], outOfScope: [],
      };
      const second: Proposal = {
        ...first, proposalId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', repository: 'api', title: 'Second proposal',
        objective: 'Second detailed objective',
      };
      const remaining: Proposal = { ...first, proposalId: randomUUID(), title: 'Remaining proposal' };
      const withoutIssue: Proposal = { ...first, proposalId: randomUUID(), title: 'Approve without an issue' };
      const currentGoalTitle = 'Current goal before approval';
      const currentGoal: Goal = { id: 'c'.repeat(64), goalId: randomUUID(), managerId: `manager-${'a'.repeat(64)}`,
        repository: 'docs', repositoryId: 'docs', title: currentGoalTitle, lane: 'work', objective: 'Continue existing work', executionStatus: 'active' };
      let proposals = [first, second, remaining, withoutIssue];
      const commands: unknown[] = [];
      const consultations: unknown[] = [];
      const receipts = new Map<string, { eventId: string; target: string; proposalId: string }>();
      const lookups: string[] = [];
      await page.route(/\/api\/director\/state(?:\?|$)/u, (route) => {
        const params = new URL(route.request().url()).searchParams;
        const older = params.has('beforeSequence');
        const state: DashboardState = {
          inventory: { managers: [], goals: [currentGoal], inquiries: [], running: false, incomplete: false },
          boardProposals: proposals.map(({ proposalId, revision, title, repository }) => ({
            proposalId, revision, title, repository, repositoryId: repository,
          })),
          conversation: params.get('target') === null ? undefined : {
            messages: older ? [{ id: 'older', role: 'assistant', sequence: 20, text: 'Older message' }]
              : Array.from({ length: 10 }, (_, index) => ({
                id: `latest-${index}`, role: 'assistant' as const, sequence: 30 + index,
                text: index === 0 ? 'Latest message' : `Latest message ${index}`,
              })),
            next: older ? null : { sequence: 30, reply: true }, running: false, incomplete: false, proposals, proposalIssueChoice: true, proposalDiscussion: true,
          },
        };
        return route.fulfill({ json: state });
      });
      await page.route('**/api/director/commands', (route) => {
        const command = route.request().postDataJSON();
        if (command.kind === 'message') {
          consultations.push(command);
          return route.fulfill({ status: 202, json: { operationId: randomUUID() } });
        }
        commands.push(command);
        const operationId = randomUUID();
        const eventId = randomUUID();
        const target = 'director';
        receipts.set(operationId, { eventId, target, proposalId: command.proposalId });
        return route.fulfill({ status: 202, json: { operationId, eventId, target, status: 'pending' } });
      });
      await page.route(/\/api\/director\/operation\?/u, (route) => {
        const params = new URL(route.request().url()).searchParams;
        const id = params.get('id');
        const applied = id === null ? undefined : receipts.get(id);
        if (id === null || applied === undefined || params.get('target') !== applied.target || params.get('eventId') !== applied.eventId) {
          return route.fulfill({ status: 404, json: { error: 'No receipt' } });
        }
        lookups.push(id);
        proposals = proposals.filter(({ proposalId }) => proposalId !== applied.proposalId);
        return route.fulfill({ json: lookups.length === 1
          ? { status: 'unconfirmed', message: 'Receipt not yet confirmed' } : { status: 'completed' } });
      });

      await page.goto(origin);
      const log = page.getByRole('log', { name: '会話ログ' });
      const composer = page.getByRole('textbox', { name: 'メッセージ' });
      await log.getByText('Latest message', { exact: true }).waitFor();
      await composer.fill('Unsent Director draft');
      await log.press('Home');
      await log.getByText('Older message').waitFor();

      expect(await page.locator('#conversation #proposal').count()).toBe(0);
      const goalsButton = page.getByRole('button', { name: 'Goals', exact: true });
      await goalsButton.click();
      const goalsDrawer = page.getByRole('complementary', { name: 'Goals', exact: true });
      const proposalDialog = page.getByRole('dialog', { name: '登録案の詳細', exact: true });
      const proposalPanel = proposalDialog.locator('#proposal');
      const lookupPending = proposalPanel.getByRole('status').filter({ hasText: '処理結果を確認' });
      const firstChoice = page.locator('#sidebar-goals').getByTitle('First proposal', { exact: true });
      const secondChoice = page.locator('#sidebar-goals').getByTitle('Second proposal', { exact: true });
      await secondChoice.click();
      await proposalPanel.getByText(second.objective, { exact: true }).waitFor();
      expect(await proposalPanel.getByText(first.objective, { exact: true }).count()).toBe(0);
      const skipIssue = proposalPanel.getByRole('radio', { name: '作らない', exact: true });
      const createTrackingIssue = proposalPanel.getByRole('radio', { name: '作る', exact: true });
      expect(await skipIssue.isChecked()).toBe(true);
      await createTrackingIssue.check();
      await page.keyboard.press('Escape');
      await firstChoice.click();
      expect(await skipIssue.isChecked()).toBe(true);
      await page.keyboard.press('Escape');
      await secondChoice.click();
      expect(await skipIssue.isChecked()).toBe(true);
      await createTrackingIssue.check();
      const approve = proposalPanel.getByRole('button', { name: '承認', exact: true });
      const focusedApprove = approve.and(page.locator(':focus'));
      const consultProposal = proposalDialog.getByRole('button', { name: 'Directorと相談', exact: true });
      await consultProposal.click();
      await goalsDrawer.waitFor({ state: 'hidden' });
      await composer.fill('Draft about the attached revision');
      const conflict = page.getByRole('status').filter({ hasText: '切り替え先にも別の下書きがあります。' });
      await page.getByRole('button', { name: '添付を外す', exact: true }).click();
      await conflict.waitFor();
      expect(await composer.inputValue()).toBe('Draft about the attached revision');
      await goalsButton.click();
      await secondChoice.click();
      await createTrackingIssue.check();
      await approve.focus();
      expect(await focusedApprove.count()).toBe(1);
      const revised = { ...second, revision: second.revision + 1 };
      proposals = [first, revised, remaining, withoutIssue];
      await page.locator('html').dispatchEvent('visibilitychange', { bubbles: true });
      const updateAttachment = page.getByRole('button', { name: '最新の版を添付', exact: true });
      await updateAttachment.waitFor({ state: 'attached' });
      expect(await skipIssue.isChecked()).toBe(true);
      expect(await focusedApprove.count()).toBe(1);
      await page.keyboard.press('Escape');
      await proposalDialog.waitFor({ state: 'hidden' });
      await goalsButton.click();
      await goalsDrawer.waitFor({ state: 'hidden' });
      const send = page.getByRole('button', { name: '送信', exact: true });
      expect(await send.isDisabled()).toBe(true);
      await composer.press('Enter');
      expect(consultations).toHaveLength(0);
      await updateAttachment.click();
      expect(await composer.inputValue()).toBe('Draft about the attached revision');
      await send.click();
      await vi.waitFor(() => expect(consultations).toEqual([{ kind: 'message', target: 'director',
        text: 'Draft about the attached revision', proposalReference: { proposalId: revised.proposalId, revision: revised.revision },
      }]));
      await goalsButton.click();
      await secondChoice.click();
      await createTrackingIssue.check();
      await approve.click();
      await lookupPending.waitFor();
      expect(await proposalDialog.isVisible()).toBe(true);
      await page.clock.fastForward(4_001);
      await proposalPanel.getByText(/Receipt not yet confirmed/u).waitFor();
      expect(await proposalDialog.isVisible()).toBe(true);
      await secondChoice.waitFor({ state: 'detached' });
      await page.keyboard.press('Escape');
      await firstChoice.click();
      await proposalPanel.getByText(first.objective, { exact: true }).waitFor();
      await proposalPanel.getByRole('button', { name: '見送る', exact: true }).click();
      await lookupPending.waitFor();
      await page.clock.fastForward(4_001);
      await proposalPanel.getByText(/First proposal · 完了しました。/u).waitFor();
      const unavailable = proposalDialog.getByText('選択した登録案を取得できません。', { exact: true });
      expect(await unavailable.count()).toBe(0);
      await page.keyboard.press('Escape');
      await goalsButton.click();
      await goalsDrawer.waitFor({ state: 'hidden' });
      await page.getByRole('button', { name: 'Board', exact: true }).click();
      await page.getByText('確認待ちの操作 (1)', { exact: true }).click();
      const recheck = page.getByRole('button', { name: 'Second proposal · 結果を確認', exact: true });
      await recheck.click();
      await page.getByText('確認待ちの操作 (1)', { exact: true }).waitFor({ state: 'hidden' });
      await vi.waitFor(() => expect(lookups).toEqual([...receipts.keys(), [...receipts.keys()][0]]));
      expect(commands).toEqual([
        { kind: 'proposal', target: 'director', proposalId: revised.proposalId, revision: revised.revision, approve: true, createIssue: true },
        { kind: 'proposal', target: 'director', proposalId: first.proposalId, revision: first.revision, approve: false },
      ]);
      await page.getByRole('button', { name: 'Chat', exact: true }).click();
      await page.getByRole('button', { name: '添付を外す', exact: true }).click();
      expect(await log.getByText('Older message').isVisible()).toBe(true);
      expect(await composer.inputValue()).toBe('Unsent Director draft');
      await goalsButton.click();
      expect(await secondChoice.count()).toBe(0);
      expect(await goalsDrawer.getByTitle(remaining.title, { exact: true }).isVisible()).toBe(true);
      expect(await goalsDrawer.getByTitle(currentGoalTitle, { exact: true }).isVisible()).toBe(true);
      await goalsDrawer.getByTitle(remaining.title, { exact: true }).click();
      await proposalPanel.getByText(remaining.objective, { exact: true }).waitFor();
      proposals = proposals.filter(({ proposalId }) => proposalId !== remaining.proposalId);
      await page.locator('html').dispatchEvent('visibilitychange', { bubbles: true });
      await unavailable.waitFor();
      expect(await proposalPanel.getByText(`${first.title} · 完了しました。`, { exact: true }).isVisible()).toBe(true);
      await page.keyboard.press('Escape');
      const withoutIssueChoice = page.locator('#sidebar-goals').getByTitle(withoutIssue.title, { exact: true });
      await withoutIssueChoice.click();
      await proposalPanel.getByText(`${first.title} · 完了しました。`, { exact: true }).waitFor();
      expect(await proposalPanel.getByText(`${second.title} · 完了しました。`, { exact: true }).count()).toBe(0);
      expect(await skipIssue.isChecked()).toBe(true);
      await approve.click();
      await lookupPending.waitFor();
      await page.clock.fastForward(4_001);
      await proposalDialog.waitFor({ state: 'hidden' });
      await withoutIssueChoice.waitFor({ state: 'hidden' });
      await goalsButton.and(page.locator(':focus')).waitFor();
      expect(commands).toHaveLength(3);
      expect(commands.at(-1)).toEqual({
        kind: 'proposal', target: 'director', proposalId: withoutIssue.proposalId, revision: withoutIssue.revision,
        approve: true, createIssue: false,
      });
    } finally {
      await closeBrowserFixture(openedPage, server);
      rmSync(globalConfigDirectory, { recursive: true, force: true });
    }
  });

  browserRegressionTest.each([390, 1280])('returns to the conflicting proposal draft after inspecting Inbox at %ipx', async (width) => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-proposal-draft-conflict-'));
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage({ viewport: { width, height: 760 } });
      openedPage = page;
      page.setDefaultTimeout(10_000);
      const proposal: Proposal = { proposalId: randomUUID(), revision: 1, repository: 'docs', title: 'Delivery proposal',
        objective: 'Review the current agreement', acceptanceCriteria: [], constraints: [], outOfScope: [] };
      const inquiry: Inquiry = { id: 'a'.repeat(64), kind: 'question', body: 'Do we have approval?' };
      let revision = 1;
      const posts: unknown[] = [];
      await page.route(/\/api\/director\/state(?:\?|$)/u, (route) => {
        const state: DashboardState = {
          webOperationIds: true,
          inventory: { managers: [], goals: [], inquiries: [inquiry], running: false, incomplete: false },
          conversation: { messages: [], next: null, running: false, incomplete: false, proposalDiscussion: true,
            proposals: [{ ...proposal, revision }] },
        };
        return route.fulfill({ json: state });
      });
      await page.route('**/api/director/image-message', (route) => {
        posts.push(route.request().postDataJSON());
        return route.abort('connectionreset');
      });
      await page.goto(origin);
      const goalsButton = page.getByRole('button', { name: 'Goals', exact: true });
      const proposalRow = page.getByRole('region', { name: 'Goals', exact: true }).getByTitle(proposal.title, { exact: true });
      const detail = page.getByRole('dialog', { name: '登録案の詳細', exact: true });
      const consult = detail.getByRole('button', { name: 'Directorと相談', exact: true });
      const attachedProposal = page.getByRole('button', { name: `登録案 ${proposal.title} · 第1版`, exact: true });
      const attachedImage = page.getByRole('img', { name: '貼り付けた画像 1', exact: true });
      const composer = page.getByRole('textbox', { name: 'メッセージ', exact: true });

      await goalsButton.click();
      await proposalRow.click();
      await consult.click();
      await composer.fill('Older revision with image');
      await page.evaluate(`(() => {
        const data = new DataTransfer();
        const image = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a2ioAAAAASUVORK5CYII='), (character) => character.charCodeAt(0));
        data.items.add(new File([image], 'pasted.png', { type: 'image/png' }));
        return document.querySelector('#message').dispatchEvent(new ClipboardEvent('paste', {
          clipboardData: data, bubbles: true, cancelable: true
        }));
      })()`);
      await attachedImage.waitFor();
      await page.getByRole('button', { name: '送信', exact: true }).click();
      const recheck = page.getByRole('button', { name: '送信の受付を確認', exact: true });
      await recheck.waitFor();
      await composer.fill('Keep editing the original draft');
      revision = 2;
      await page.locator('html').dispatchEvent('visibilitychange', { bubbles: true });
      await page.getByRole('button', { name: '最新の版を添付', exact: true }).waitFor();
      await page.getByRole('button', { name: 'Inbox を開く', exact: true }).click();
      const inbox = page.getByRole('region', { name: 'Inbox', exact: true });
      await inbox.getByTitle(inquiry.body, { exact: true }).click();
      const question = page.getByRole('dialog', { name: '質問', exact: true });
      await question.getByText(inquiry.body, { exact: true }).waitFor();
      await page.keyboard.press('Escape');
      if (width === 390) {
        await goalsButton.click();
        await proposalRow.click();
      } else {
        await attachedProposal.click();
      }
      await consult.click();
      await detail.getByRole('status').filter({ hasText: '送信の受付を確認するまで、送信中の画像を別の下書きに移せません。' }).waitFor();
      await detail.getByRole('button', { name: '会話に戻る', exact: true }).click();
      await detail.waitFor({ state: 'hidden' });
      await inbox.waitFor({ state: 'hidden' });
      await page.getByRole('heading', { level: 1, name: 'Director', exact: true }).and(page.locator(':focus')).waitFor();
      await recheck.waitFor();
      await attachedProposal.waitFor();
      await attachedImage.waitFor();
      expect(await composer.inputValue()).toBe('Keep editing the original draft');
      expect(posts).toHaveLength(1);
      expect(posts[0]).toMatchObject({ command: { proposalReference: { proposalId: proposal.proposalId, revision: 1 } } });
    } finally {
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('opens distinguishable Goals in a modal and restores the drawer row and scroll', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-goal-popup-'));
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage({ viewport: { width: 390, height: 650 }, isMobile: true, hasTouch: true, reducedMotion: 'reduce' });
      openedPage = page;
      page.setDefaultTimeout(10_000);
      const title = '#792 Preserve agreement context when opening a longstanding delivery issue from a very narrow Goals drawer';
      const alpha: Goal = { id: 'a'.repeat(64), goalId: 'alpha-goal', managerId: 'alpha-manager', repository: 'alpha/repo',
        repositoryId: 'alpha-repo', title, objective: 'Alpha objective', lane: 'work', executionStatus: 'active' };
      const beta: Goal = { ...alpha, id: 'b'.repeat(64), goalId: 'beta-goal', managerId: 'beta-manager', repository: 'beta/repo',
        repositoryId: 'beta-repo', objective: 'Beta objective', executionStatus: 'paused' };
      const goals = [alpha, ...Array.from({ length: 20 }, (_, index) => ({
        ...alpha, id: index.toString(16).padStart(64, '0'), goalId: `past-${index}`, title: `Earlier goal ${index + 1}`,
      })), beta];
      const state: DashboardState = {
        inventory: { managers: [], goals, inquiries: [], running: false, incomplete: false },
        conversation: { messages: [], next: null, proposals: [], running: false, incomplete: false },
      };
      await page.route(/\/api\/director\/state(?:\?|$)/u, (route) => route.fulfill({ json: state }));
      await page.route(/\/api\/director\/goal-specifications\?/u, (route) => route.fulfill({ json: { specifications: {} } }));
      await page.goto(origin);

      await page.getByRole('button', { name: 'Goals', exact: true }).tap();
      const list = page.getByRole('region', { name: 'Goals', exact: true });
      await list.getByRole('button', { name: `${title} · alpha/repo · 進行中`, exact: true }).waitFor();
      expect(await list.getByRole('heading', { name: '登録案', exact: true }).count()).toBe(0);
      const row = list.getByRole('button', { name: `${title} · beta/repo · 停止中`, exact: true });
      const scroll = () => list.locator('..').evaluate((element: { scrollTop: number }) => element.scrollTop);
      await row.scrollIntoViewIfNeeded();
      const previousScroll = await scroll();
      expect(previousScroll).toBeGreaterThan(0);
      await row.tap();
      const popup = page.getByRole('dialog', { name: 'ゴールの詳細', exact: true });
      await popup.getByRole('heading', { name: title, exact: true }).waitFor();
      await popup.getByText(beta.objective, { exact: true }).waitFor();
      expect(await popup.getByText(alpha.objective, { exact: true }).count()).toBe(0);
      await popup.getByRole('button', { name: '詳細を閉じる', exact: true }).tap();
      await row.and(page.locator(':focus')).waitFor();
      expect(await scroll()).toBe(previousScroll);
      expect(await page.getByRole('button', { name: '添付を外す', exact: true }).count()).toBe(0);
    } finally {
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('switches the right drawer between Goals and Inbox without losing the answer or chat draft', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-right-inbox-'));
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage({ viewport: { width: 1280, height: 740 }, hasTouch: true, reducedMotion: 'reduce' });
      openedPage = page;
      page.setDefaultTimeout(10_000);
      await pauseBrowserClock(page);
      const question: Inquiry = { id: 'q'.repeat(64), kind: 'question', body: 'Confirm the delivery date' };
      const operation: Inquiry = { id: 'o'.repeat(64), kind: 'operation', body: 'Run the delivery checklist' };
      const notice: PreparedNotice = { id: 'latest', heading: 'Delivery is ready to review', detail: 'The final checks passed.',
        recordedAt: '2026-12-15T00:00:00Z' };
      let inquiries = [question, operation];
      const receipt = { status: 'pending', operationId: randomUUID(), eventId: randomUUID(), target: 'director' };
      const commands: unknown[] = [];
      await page.route(/\/api\/director\/state(?:\?|$)/u, (route) => {
        const state: DashboardState = {
          inventory: { managers: [], goals: [], inquiries, running: false, incomplete: false },
          conversation: { messages: [], next: null, proposals: [], running: false, incomplete: false },
          preparedNotices: [notice],
        };
        return route.fulfill({ json: state });
      });
      await page.route('**/api/director/commands', (route) => {
        commands.push(route.request().postDataJSON());
        return route.fulfill({ status: 202, json: receipt });
      });
      await page.route(/\/api\/director\/operation\?/u, (route) => {
        inquiries = [operation];
        return route.fulfill({ json: { status: 'saved' } });
      });
      await page.goto(origin);
      const goals = page.getByRole('button', { name: 'Goals', exact: true });
      const inboxButton = page.getByRole('button', { name: 'Inbox を開く', exact: true });
      const closeInbox = page.getByRole('button', { name: 'Inbox を閉じる', exact: true });
      const inbox = page.getByRole('region', { name: 'Inbox', exact: true });
      const composer = page.getByRole('textbox', { name: 'メッセージ', exact: true });
      const questionDialog = page.getByRole('dialog', { name: '質問', exact: true });
      const answer = questionDialog.getByRole('textbox', { name: '回答', exact: true });

      await inboxButton.getByText('2', { exact: true }).waitFor();
      expect(await inboxButton.getByText('新着通知', { exact: true }).count()).toBe(0);
      await goals.tap();
      await page.getByRole('region', { name: 'Goals', exact: true }).waitFor();
      await inboxButton.tap();
      await inbox.getByRole('heading', { name: '回答待ち', exact: true }).waitFor();
      expect(await inbox.getByRole('listitem').count()).toBe(2);
      expect(await inbox.getByTitle(notice.heading, { exact: true }).count()).toBe(0);
      expect(await page.getByRole('region', { name: 'Goals', exact: true }).count()).toBe(0);
      await page.getByRole('separator', { name: 'Inbox の幅', exact: true }).waitFor();
      expect(await closeInbox.getAttribute('aria-expanded')).toBe('true');
      await composer.fill('Director draft while Inbox is open');
      const questionCard = inbox.getByTitle(question.body, { exact: true });
      expect(await page.getByRole('navigation', { name: '画面の切り替え' }).getByRole('button', { name: /^Inbox/u }).count()).toBe(0);
      expect(await inbox.getByRole('textbox').count()).toBe(0);
      await questionCard.click();
      await answer.fill('Friday');
      await clickDialogBackdrop(page, questionDialog);
      await questionCard.and(page.locator(':focus')).waitFor();
      await goals.tap();
      await inbox.waitFor({ state: 'hidden' });
      await inboxButton.tap();
      await questionCard.tap();
      expect(await answer.inputValue()).toBe('Friday');
      await page.keyboard.press('Escape');
      await questionCard.and(page.locator(':focus')).waitFor();
      await closeInbox.tap();
      await inbox.waitFor({ state: 'hidden' });
      await inboxButton.and(page.locator(':focus')).waitFor();
      expect(await composer.inputValue()).toBe('Director draft while Inbox is open');
      await page.setViewportSize({ width: 390, height: 700 });
      await inboxButton.tap();
      await questionCard.tap();
      expect(await answer.inputValue()).toBe('Friday');
      const submit = answer.locator('xpath=ancestor::form').getByRole('button', { name: '回答を送信', exact: true });
      await submit.tap();
      await questionDialog.getByText('処理結果を確認しています。', { exact: true }).waitFor();
      await page.clock.runFor(4_000);
      await questionDialog.getByText(/回答が保存されました。/u).waitFor();
      await page.keyboard.press('Escape');
      await closeInbox.and(page.locator(':focus')).waitFor();
      expect(commands).toEqual([{ kind: 'inquiry', inquiry: question.id, text: 'Friday' }]);
      const operationCard = inbox.getByTitle(operation.body, { exact: true });
      await operationCard.click();
      const operationReport = page.getByRole('dialog', { name: '操作依頼', exact: true }).getByRole('combobox', { name: '結果', exact: true });
      await operationReport.selectOption('completed');
      await operationReport.press('Escape');
      await operationCard.and(page.locator(':focus')).waitFor();
      await closeInbox.tap();
      await inboxButton.and(page.locator(':focus')).waitFor();
      expect(await composer.inputValue()).toBe('Director draft while Inbox is open');
    } finally {
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('keeps the selected Director context and draft while the right Inbox is open', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-dashboard-navigation-'));
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage({ viewport: { width: 1280, height: 760 } });
      openedPage = page;
      page.setDefaultTimeout(10_000);
      await pauseBrowserClock(page);
      const manager = { id: `manager-${'a'.repeat(64)}`, name: 'Workspace', repositories: [{ id: 'repo', name: 'Project' }] };
      const goal: Goal = { id: 'a'.repeat(64), goalId: randomUUID(), managerId: manager.id, lane: 'work',
        repository: 'Project', repositoryId: 'repo', title: 'Current goal', objective: 'Only this goal is selected', executionStatus: 'active' };
      const finished: Goal = { ...goal, id: 'b'.repeat(64), goalId: randomUUID(), title: 'Finished goal', lane: 'done' };
      const proposal: Proposal = { proposalId: randomUUID(), revision: 2, repository: 'Project', title: 'Next goal',
        objective: 'The draft proposal objective', acceptanceCriteria: [], constraints: [], outOfScope: [] };
      let goals = [goal, finished];
      const sent: unknown[] = [];
      await page.route(/\/api\/director\/state(?:\?|$)/u, (route) => {
        const state: DashboardState = {
          inventory: { managers: [manager], goals, inquiries: [], incomplete: false, running: false },
          conversation: { messages: Array.from({ length: 10 }, (_, index) => ({
            id: `message-${index}`, sequence: index + 1, role: index === 0 ? 'user' : 'assistant',
            ...(index === 3 || index === 4 ? { operationNotice: true } : index === 0 || index === 6 ? {} : { speech: true }),
            text: [
              'User question', 'Earlier Director reply', 'Another Director reply', 'First goal deleted', 'Second goal deleted',
              '## 調査報告\n\n**確認済みの項目**', 'Request failed',
            ][index] ?? `Paragraph ${index}\n\nLine two\n\nLine three`,
          })),
            next: null, incomplete: false, running: false, proposals: [proposal], proposalDiscussion: true },
        };
        return route.fulfill({ json: state });
      });
      await page.route('**/api/director/commands', (route) => {
        sent.push(route.request().postDataJSON());
        return route.fulfill({ status: 202, json: { operationId: randomUUID() } });
      });

      await page.goto(origin);
      const nav = page.getByRole('navigation', { name: '画面の切り替え' });
      const left = page.getByRole('complementary', { name: 'TAKT', exact: true });
      const surface = page.locator('#surface');
      const composer = page.getByRole('textbox', { name: 'メッセージ' });
      const resizeLeft = page.getByRole('separator', { name: 'サイドメニューの幅' });
      const resizeRight = page.getByRole('separator', { name: 'Goals の幅' });
      const goalsToggle = page.getByRole('button', { name: 'Goals', exact: true });
      const log = page.getByRole('log', { name: '会話ログ' });
      await log.getByText('Earlier Director reply').waitFor();
      const viewerLink = left.getByRole('link', { name: '旧Viewerを開く', exact: true });
      expect(await viewerLink.getAttribute('href')).toBe('/viewer');
      expect(await page.evaluate('document.documentElement.scrollHeight <= document.documentElement.clientHeight')).toBe(true);
      const scrollbar = await page.evaluate(`(() => {
        const log = document.querySelector('#messages');
        return {
          width: getComputedStyle(log, '::-webkit-scrollbar').width,
          radius: getComputedStyle(log, '::-webkit-scrollbar-thumb').borderRadius,
          track: getComputedStyle(log, '::-webkit-scrollbar-track').backgroundColor,
          scrollable: log.scrollHeight > log.clientHeight,
        };
      })()`);
      expect(scrollbar).toEqual({ width: '8px', radius: '999px', track: 'rgba(0, 0, 0, 0)', scrollable: true });
      await log.getByText('Second goal deleted', { exact: true }).waitFor();
      await log.getByRole('heading', { name: '調査報告', exact: true }).waitFor();
      expect(await log.locator('strong').textContent()).toBe('確認済みの項目');
      const separators = await page.evaluate(`Array.from(document.querySelectorAll('#messages article')).slice(0, 8)
        .map((message) => getComputedStyle(message, '::before').content !== 'none')`);
      expect(separators).toEqual([false, false, true, false, true, false, false, false]);
      const goalsDrawer = page.getByRole('complementary', { name: 'Goals', exact: true });
      expect(await goalsToggle.getAttribute('title')).toBe('Goalsを開く');
      expect((await goalsToggle.textContent())?.trim()).toBe('');
      async function dragGoals(distance: number) {
        const box = (await goalsToggle.boundingBox())!;
        const x = box.x + box.width / 2;
        const y = box.y + box.height / 2;
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(x + distance, y, { steps: 4 });
        await page.mouse.up();
      }

      await page.emulateMedia({ reducedMotion: 'no-preference' });
      const closedTab = (await goalsToggle.boundingBox())!;
      await dragGoals(-60);
      await goalsDrawer.waitFor();
      expect(await goalsToggle.getAttribute('aria-expanded')).toBe('true');
      expect(await goalsToggle.getAttribute('title')).toBe('Goalsを閉じる');
      expect(await goalsDrawer.getByRole('button', { name: '詳細を閉じる', exact: true }).count()).toBe(0);
      const drawerWidth = Number(await resizeRight.getAttribute('aria-valuenow'));
      await vi.waitFor(async () => {
        const tab = (await goalsToggle.boundingBox())!;
        const pane = (await goalsDrawer.boundingBox())!;
        expect(closedTab.x - tab.x).toBeCloseTo(drawerWidth, 0);
        expect(pane.x).toBeCloseTo(tab.x + tab.width, 0);
      });
      await dragGoals(60);
      await goalsDrawer.waitFor({ state: 'hidden' });
      expect(await goalsToggle.getAttribute('aria-expanded')).toBe('false');
      await goalsToggle.press('Enter');
      await goalsDrawer.getByRole('heading', { name: 'Goals', exact: true }).and(page.locator(':focus')).waitFor();
      await page.keyboard.press('Escape');
      await goalsToggle.and(page.locator(':focus')).waitFor();
      await goalsToggle.press('Space');
      await goalsDrawer.waitFor();
      await goalsToggle.press('Space');
      await goalsDrawer.waitFor({ state: 'hidden' });
      await page.emulateMedia({ reducedMotion: 'reduce' });
      expect(await page.evaluate("getComputedStyle(document.querySelector('.goals-drawer')).transitionDuration")).toBe('0s');
      await composer.fill('Keep the layout draft');
      const scrollPosition = await log.evaluate((element) => {
        const viewport = element as typeof element & EventTarget & { scrollHeight: number; clientHeight: number; scrollTop: number };
        const maxScroll = viewport.scrollHeight - viewport.clientHeight;
        viewport.scrollTop = Math.floor(maxScroll / 2);
        viewport.dispatchEvent(new Event('scroll', { bubbles: true }));
        return { maxScroll, top: viewport.scrollTop };
      });
      expect(scrollPosition.maxScroll).toBeGreaterThan(24);
      expect(scrollPosition.top).toBeGreaterThan(1);
      expect(scrollPosition.maxScroll - scrollPosition.top).toBeGreaterThan(12);
      const offsetFromLatest = await page.evaluate<{ top: number; fromLatest: number }>(`(() => {
        const viewport = document.querySelector('#messages');
        if (viewport === null) throw new Error('Conversation log not found');
        viewport.scrollTop = Math.max(0, viewport.scrollHeight - viewport.clientHeight - 100);
        viewport.dispatchEvent(new Event('scroll', { bubbles: true }));
        return {
          top: viewport.scrollTop,
          fromLatest: viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight,
        };
      })()`);
      expect(offsetFromLatest.top).toBeGreaterThan(12);
      expect(offsetFromLatest.fromLatest).toBeGreaterThan(12);
      await page.getByRole('button', { name: '最新の発言へ戻る' }).waitFor();
      const surfaceBeforeCollapse = (await surface.boundingBox())!.width;
      const scrollBeforeCollapse = await log.evaluate((element) => 'scrollTop' in element ? element.scrollTop : null);
      const collapse = page.getByRole('button', { name: 'サイドメニューを折りたたむ' });
      const expand = page.getByRole('button', { name: 'サイドメニューを展開' });
      await collapse.press('Enter');
      await expand.and(page.locator(':focus')).waitFor();
      expect(await viewerLink.isVisible()).toBe(false);
      expect((await surface.boundingBox())!.width).toBeGreaterThan(surfaceBeforeCollapse);
      expect(await composer.inputValue()).toBe('Keep the layout draft');
      expect(await log.evaluate((element) => 'scrollTop' in element ? element.scrollTop : null)).toBe(scrollBeforeCollapse);
      await expand.press('Enter');
      await resizeLeft.press('ArrowRight');
      const leftValue = Number(await resizeLeft.getAttribute('aria-valuenow'));
      const boundary = (await resizeLeft.boundingBox())!;
      await page.mouse.move(boundary.x + boundary.width / 2, 280);
      await page.mouse.down();
      await page.mouse.move(boundary.x + boundary.width / 2 + 34, 280);
      await page.mouse.up();
      const savedLeftWidth = Number(await resizeLeft.getAttribute('aria-valuenow'));
      expect(savedLeftWidth).toBeGreaterThan(leftValue);
      await goalsToggle.click();
      await resizeRight.press('ArrowLeft');
      const rightValue = Number(await resizeRight.getAttribute('aria-valuenow'));
      const rightBoundary = (await resizeRight.boundingBox())!;
      await page.mouse.move(rightBoundary.x + rightBoundary.width / 2, 300);
      await page.mouse.down();
      await page.mouse.move(rightBoundary.x + rightBoundary.width / 2 - 42, 300);
      await page.mouse.up();
      const savedRightWidth = Number(await resizeRight.getAttribute('aria-valuenow'));
      expect(savedRightWidth).toBeGreaterThan(rightValue);
      expect((await surface.boundingBox())!.width).toBeGreaterThanOrEqual(330);
      expect(await composer.inputValue()).toBe('Keep the layout draft');
      await composer.fill('');
      await page.reload();
      expect(Number(await resizeLeft.getAttribute('aria-valuenow'))).toBe(savedLeftWidth);
      await goalsToggle.click();
      expect(Number(await resizeRight.getAttribute('aria-valuenow'))).toBe(savedRightWidth);
      const directorGeometry = (await log.boundingBox())!;
      const surfaceGeometry = (await surface.boundingBox())!;
      expect(directorGeometry.x + directorGeometry.width).toBeCloseTo(surfaceGeometry.x + surfaceGeometry.width, 0);
      const managerTarget = left.getByRole('button', { name: 'Manager | Workspace', exact: true });
      await managerTarget.click();
      await page.getByRole('heading', { name: 'Manager | Workspace', exact: true }).waitFor();
      const managerGeometry = await log.boundingBox();
      expect(managerGeometry?.x).toBe(directorGeometry?.x);
      expect(managerGeometry?.width).toBe(directorGeometry?.width);
      await nav.getByRole('button', { name: 'Chat', exact: true }).click();
      await page.getByRole('heading', { level: 1, name: 'Director', exact: true }).waitFor();
      await page.setViewportSize({ width: 620, height: 760 });
      expect(await collapse.isVisible()).toBe(false);
      expect(await nav.getByRole('button', { name: 'Chat', exact: true }).isVisible()).toBe(true);
      expect(await page.evaluate('document.documentElement.scrollWidth <= document.documentElement.clientWidth')).toBe(true);
      const sidebar = page.getByRole('region', { name: 'Goals', exact: true });
      const goalButton = sidebar.getByRole('button', { name: /Current goal/u });
      await goalButton.getByText(goal.repository, { exact: true }).waitFor();
      const chatNav = nav.getByRole('button', { name: 'Chat', exact: true });
      await page.setViewportSize({ width: 390, height: 760 });
      const compactChats = left.getByText('会話先', { exact: true });
      expect(await viewerLink.isVisible()).toBe(false);
      await compactChats.press('Enter');
      expect(await viewerLink.getAttribute('href')).toBe('/viewer');
      await viewerLink.press('Escape');
      expect(await viewerLink.isVisible()).toBe(false);
      await goalButton.click();
      await page.keyboard.press('Escape');
      await chatNav.click();
      expect(await goalsToggle.getAttribute('aria-expanded')).toBe('false');
      await composer.click();
      await composer.fill('Keep the narrow layout draft');
      await goalsToggle.click();
      expect(await goalButton.getAttribute('aria-haspopup')).toBe('dialog');
      await nav.getByRole('button', { name: 'Board', exact: true }).click();
      await page.getByRole('heading', { name: 'Board', exact: true }).waitFor();
      expect(await sidebar.isVisible()).toBe(false);
      await goalsToggle.click();
      await page.getByText('会話先', { exact: true }).click();
      await managerTarget.click();
      await page.getByRole('heading', { name: 'Manager | Workspace', exact: true }).waitFor();
      expect(await sidebar.isVisible()).toBe(false);
      await composer.click();
      await chatNav.click();
      expect(await composer.inputValue()).toBe('Keep the narrow layout draft');
      await composer.fill('');
      await page.setViewportSize({ width: 1280, height: 760 });
      await goalsToggle.click();
      expect(await goalButton.getAttribute('aria-haspopup')).toBe('dialog');
      const finishedButton = sidebar.getByRole('button', { name: /Finished goal/u });
      await goalButton.waitFor();
      await sidebar.getByRole('heading', { name: '進行中', exact: true }).waitFor();
      await sidebar.getByRole('heading', { name: '登録案', exact: true }).waitFor();
      await sidebar.getByRole('heading', { name: '完了 (1)', exact: true }).waitFor();
      expect(await finishedButton.isVisible()).toBe(true);
      await finishedButton.getByText(finished.repository, { exact: true }).waitFor();
      await goalButton.click();
      const attachment = page.locator('#composer').getByRole('button', { name: 'ゴール Current goal', exact: true });
      expect(await attachment.count()).toBe(0);
      const goalDetail = page.getByRole('dialog', { name: 'ゴールの詳細', exact: true });
      await goalDetail.getByText(goal.objective, { exact: true }).waitFor();
      expect(sent).toHaveLength(0);
      await goalDetail.getByRole('button', { name: 'Managerと相談', exact: true }).click();
      await page.getByRole('heading', { name: 'Manager | Workspace', exact: true }).waitFor();
      await attachment.waitFor();
      expect(sent).toHaveLength(0);
      await goalButton.click();
      await goalDetail.getByRole('button', { name: 'Directorと相談', exact: true }).click();
      await attachment.waitFor();
      await composer.fill('Keep the goal draft');
      const inboxButton = page.getByRole('button', { name: /^Inbox を/u });
      await inboxButton.click();
      const inbox = page.getByRole('region', { name: 'Inbox', exact: true });
      await inbox.waitFor();
      expect(await composer.isVisible()).toBe(true);
      expect(await nav.getByRole('button', { name: 'Chat', exact: true }).getAttribute('aria-current')).toBe('page');
      await page.getByRole('button', { name: 'Inbox を閉じる', exact: true }).click();
      await goalsToggle.click();
      expect(await composer.inputValue()).toBe('Keep the goal draft');
      expect(await goalButton.getAttribute('aria-haspopup')).toBe('dialog');
      expect(await page.getByText('Earlier Director reply', { exact: true }).isVisible()).toBe(true);

      const send = page.getByRole('button', { name: '送信', exact: true });
      await send.click();
      await vi.waitFor(() => expect(sent).toEqual([{ kind: 'message', target: 'director', goal: goal.id, text: 'Keep the goal draft' }]));
      goals = [finished];
      await page.locator('html').dispatchEvent('visibilitychange', { bubbles: true });
      await page.getByText('選択したゴールを取得できません。', { exact: true }).waitFor();
      await composer.fill('No longer available');
      expect(await send.isDisabled()).toBe(true);

      const proposalButton = sidebar.getByTitle(proposal.title, { exact: true });
      await proposalButton.getByText(proposal.repository, { exact: true }).waitFor();
      await proposalButton.click();
      const proposalDetail = page.getByRole('dialog', { name: '登録案の詳細', exact: true });
      await proposalDetail.getByText(proposal.objective, { exact: true }).waitFor();
      await proposalDetail.getByRole('button', { name: 'Directorと相談', exact: true }).click();
      await composer.fill('Consult about the proposal');
      await send.click();
      await vi.waitFor(() => expect(sent[1]).toEqual({ kind: 'message', target: 'director',
        proposalReference: { proposalId: proposal.proposalId, revision: proposal.revision }, text: 'Consult about the proposal' }));
      await page.setViewportSize({ width: 390, height: 760 });
      await compactChats.press('Enter');
      await viewerLink.click();
      await page.locator('#viewer-screen').waitFor({ state: 'attached' });
    } finally {
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('pastes images into scoped conversation drafts and retries the same image with its original operation ID', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-image-paste-'));
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    let releaseImageResponse!: () => void;
    const waitForImageResponse = new Promise<void>((resolve) => { releaseImageResponse = resolve; });
    try {
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage({ viewport: { width: 1280, height: 760 } });
      openedPage = page;
      page.setDefaultTimeout(10_000);
      const manager = { id: `manager-${'a'.repeat(64)}`, name: 'Images', repositories: [{ id: 'images', name: 'Images' }] };
      const goal: Goal = { id: '1'.repeat(64), goalId: randomUUID(), managerId: manager.id, lane: 'work',
        repository: 'Images', repositoryId: 'images', title: 'Image review', objective: 'Review the attached image', executionStatus: 'active' };
      const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a2ioAAAAASUVORK5CYII=';
      const sent: Array<{ command: { clientOperationId: string }; images: string[] }> = [];
      const checks: string[] = [];
      await page.route(/\/api\/director\/state(?:\?|$)/u, (route) => {
        const target = new URL(route.request().url()).searchParams.get('target');
        const state: DashboardState = {
          webOperationIds: true,
          inventory: { managers: [manager], goals: [goal], inquiries: [], incomplete: false, running: false },
          conversation: target === null ? undefined : { messages: [], proposals: [], next: null, incomplete: false, running: false },
        };
        return route.fulfill({ json: state });
      });
      await page.route('**/api/director/image-message', async (route) => {
        sent.push(route.request().postDataJSON());
        if (sent.length === 1) return route.abort('failed');
        if (sent.length === 4) await waitForImageResponse;
        return route.fulfill({ status: 202, json: { operationId: randomUUID() } });
      });
      await page.route(/\/api\/director\/acceptance\?/u, (route) => {
        checks.push(new URL(route.request().url()).search);
        return route.fulfill({ json: { status: 'unconfirmed' } });
      });
      await page.goto(origin);
      const composer = page.getByRole('textbox', { name: 'メッセージ' });
      const preview = page.getByRole('img', { name: '貼り付けた画像 1', exact: true });
      const send = page.getByRole('button', { name: '送信', exact: true });
      const chat = page.getByRole('button', { name: 'Chat', exact: true });

      function pasteImage(encoded = png) {
        return page.evaluate<boolean>(`(() => {
          const data = new DataTransfer();
          const image = Uint8Array.from(atob(${JSON.stringify(encoded)}), (character) => character.charCodeAt(0));
          data.items.add(new File([image], 'pasted.png', { type: 'image/png' }));
          return document.querySelector('#message').dispatchEvent(new ClipboardEvent('paste', {
            clipboardData: data, bubbles: true, cancelable: true
          }));
        })()`);
      }

      expect(await page.evaluate(`(() => {
        const data = new DataTransfer();
        data.setData('text/plain', '普通の貼り付け');
        return document.querySelector('#message').dispatchEvent(new ClipboardEvent('paste', {
          clipboardData: data, bubbles: true, cancelable: true
        }));
      })()`)).toBe(true);
      expect(await pasteImage()).toBe(false);
      await preview.waitFor();
      await page.getByRole('button', { name: 'ゴール案を作成', exact: true }).click();
      const proposalDialog = page.getByRole('dialog', { name: 'ゴール案を作成', exact: true });
      await proposalDialog.getByRole('textbox', { name: '補足コメント', exact: true }).waitFor();
      expect(await page.locator('#composer img').count()).toBe(1);
      await clickDialogBackdrop(page, proposalDialog);
      await proposalDialog.waitFor({ state: 'hidden' });
      await preview.waitFor();
      await vi.waitFor(async () => expect(await page.evaluate("document.querySelector('.composer-image img').naturalWidth")).toBe(1));
      expect(sent).toHaveLength(0);
      await page.getByRole('button', { name: '画像 1 を外す' }).click();
      await preview.waitFor({ state: 'hidden' });
      expect(await send.isDisabled()).toBe(true);

      await pasteImage();
      await page.getByRole('button', { name: 'Manager | Images', exact: true }).click();
      await page.getByRole('heading', { name: 'Manager | Images', exact: true }).waitFor();
      expect(await preview.count()).toBe(0);
      await chat.click();
      await preview.waitFor();
      await vi.waitFor(async () => expect(await send.isEnabled()).toBe(true));
      await composer.press('Enter');
      const recheck = page.getByRole('button', { name: '送信の受付を確認' });
      const retry = page.getByRole('button', { name: '同じ送信を再試行' });
      await recheck.waitFor();
      await composer.fill('Unsent edit');
      await recheck.click();
      await retry.waitFor();
      expect(sent[0]).toEqual({ command: { kind: 'message', target: 'director', text: '',
        clientOperationId: expect.stringMatching(/^[a-f0-9-]{36}$/u) }, images: [png] });
      expect(checks).toEqual([`?id=${sent[0]!.command.clientOperationId}&target=director`]);
      expect(sent).toHaveLength(1);
      await retry.click();
      await preview.waitFor({ state: 'hidden' });
      expect(sent[1]).toEqual(sent[0]);
      expect(await composer.inputValue()).toBe('Unsent edit');

      await page.getByRole('button', { name: 'Board', exact: true }).click();
      await page.getByRole('button', { name: /Image review/u }).click();
      await page.getByRole('dialog', { name: 'ゴールの詳細', exact: true }).getByRole('button', { name: 'Managerと会話', exact: true }).click();
      await page.getByRole('heading', { name: 'Manager | Images', exact: true }).waitFor();
      await composer.fill('Please check the image');
      await pasteImage();
      await send.click();
      await preview.waitFor({ state: 'hidden' });
      expect(sent[2]).toMatchObject({ command: { kind: 'message', target: manager.id, goal: goal.id,
        text: 'Please check the image' }, images: [png] });
      await chat.click();
      expect(await composer.inputValue()).toBe('Unsent edit');
      expect(await preview.count()).toBe(0);

      await composer.fill('');
      await page.getByRole('button', { name: 'Goals', exact: true }).click();
      const goalsDrawer = page.getByRole('complementary', { name: 'Goals', exact: true });
      await goalsDrawer.getByRole('button', { name: /Image review/u }).click();
      await page.getByRole('dialog', { name: 'ゴールの詳細', exact: true }).getByRole('button', { name: 'Directorと相談', exact: true }).click();
      await page.getByRole('button', { name: 'Goals', exact: true }).click();
      await goalsDrawer.waitFor({ state: 'hidden' });
      const attachedGoal = page.locator('#composer').getByRole('button', { name: 'ゴール Image review', exact: true });
      await attachedGoal.waitFor();
      await composer.fill('Immediate image');
      await pasteImage();
      await send.click();
      await vi.waitFor(() => expect(sent).toHaveLength(4));
      const laterImage = Buffer.concat([Buffer.from(png, 'base64'), Buffer.from([0])]).toString('base64');
      await composer.fill('Keep this edited draft');
      await pasteImage(laterImage);
      const removeGoal = page.getByRole('button', { name: '添付を外す', exact: true });
      await removeGoal.click();
      await page.getByText('送信の受付を確認するまで、送信中の画像を別の下書きに移せません。', { exact: true }).waitFor();
      expect(await attachedGoal.isVisible()).toBe(true);
      expect(await page.getByRole('img', { name: '貼り付けた画像 2', exact: true }).isVisible()).toBe(true);

      releaseImageResponse();
      await page.getByRole('img', { name: '貼り付けた画像 2', exact: true }).waitFor({ state: 'hidden' });
      expect(await composer.inputValue()).toBe('Keep this edited draft');
      await removeGoal.click();
      await attachedGoal.waitFor({ state: 'hidden' });
      await preview.waitFor();
      await send.click();
      await preview.waitFor({ state: 'hidden' });
      expect(sent[3]).toMatchObject({ command: { target: 'director', goal: goal.id, text: 'Immediate image' }, images: [png] });
      expect(sent[4]).toMatchObject({ command: { target: 'director', text: 'Keep this edited draft' }, images: [laterImage] });
      expect(sent[4]?.command).not.toHaveProperty('goal');
    } finally {
      releaseImageResponse();
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('copies individual code blocks only from Inbox operation request bodies', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-inbox-command-copy-'));
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage({ viewport: { width: 390, height: 750 }, isMobile: true, hasTouch: true });
      openedPage = page;
      page.setDefaultTimeout(10_000);
      await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
      const fence = (code: string, indent = '', closingIndent = indent) => [
        `${indent}\`\`\`sh`,
        ...code.split('\n').map((line) => line === '' ? line : `${indent}${line}`),
        `${closingIndent}\`\`\``,
      ].join('\n');
      const firstCommand = ["cat <<'EOF'", '    ```', 'literal text', 'EOF', 'git status --short'].join('\n');
      const marker = '<ready>'.repeat(10);
      const secondCommand = `pwd\n\nprintf '%s\\n' \\\n  '${marker}'`;
      const operationTitle = 'Check the working tree';
      const steps = ['Run the first command in the repository.', 'Then print the marker.'];
      const report = 'Report the result after printing the marker.';
      const operation: Inquiry = {
        id: 'a'.repeat(64), kind: 'operation',
        body: [operationTitle, fence(firstCommand, '', '   '), steps.map((step, index) => `${index + 1}. ${step}`).join('\n'),
          fence(secondCommand, '    ', '     '), report, 'Use `pwd` if you need to confirm the current directory.'].join('\n\n'),
        objective: fence('git log -1'),
      };
      const questionTitle = 'Which branch is checked out?';
      const question: Inquiry = { id: 'b'.repeat(64), kind: 'question', body: `${questionTitle}\n\n${fence('git branch --show-current')}` };
      await page.route(/\/api\/director\/state(?:\?|$)/u, (route) => {
        const state: DashboardState = {
          inventory: { managers: [], goals: [], inquiries: [operation, question], incomplete: false, running: false },
          conversation: { messages: [], next: null, incomplete: false, running: false, proposals: [] },
        };
        return route.fulfill({ json: state });
      });
      const commands: unknown[] = [];
      await page.route('**/api/director/commands', (route) => {
        commands.push(route.request().postDataJSON());
        return route.fulfill({ status: 400 });
      });

      await page.goto(origin);
      const readClipboard = () => page.evaluate<string>('navigator.clipboard.readText()');
      await page.evaluate('navigator.clipboard.writeText("unchanged")');
      await page.getByRole('button', { name: /^Inbox を/u }).click();
      const inbox = page.getByRole('region', { name: 'Inbox', exact: true });
      await inbox.getByTitle(operationTitle, { exact: true }).click();
      const operationCard = page.getByRole('dialog', { name: '操作依頼', exact: true });
      const firstCopy = operationCard.getByRole('button', { name: 'コードをコピー（ブロック1）', exact: true });
      const secondCopy = operationCard.getByRole('button', { name: 'コードをコピー（ブロック2）', exact: true });
      const secondStatus = secondCopy.locator('..').getByRole('status');
      await firstCopy.waitFor();
      expect(await operationCard.locator('pre > code').allTextContents()).toEqual([firstCommand, secondCommand, 'git log -1']);
      expect(await operationCard.locator('ol > li').allTextContents()).toEqual(steps);
      await operationCard.getByText(report, { exact: true }).waitFor();
      const secondBlock = operationCard.locator('pre').filter({ hasText: marker });
      expect(await secondBlock.evaluate((block: { scrollWidth: number; clientWidth: number }) =>
        block.scrollWidth > block.clientWidth)).toBe(true);
      expect(await readClipboard()).toBe('unchanged');

      await firstCopy.press('Enter');
      await operationCard.getByRole('status').filter({ hasText: 'コピーしました' }).waitFor();
      expect(await readClipboard()).toBe(firstCommand);
      await secondCopy.click();
      await secondStatus.filter({ hasText: 'コピーしました' }).waitFor();
      expect(await readClipboard()).toBe(secondCommand);

      await page.evaluate(`Object.defineProperty(navigator.clipboard, 'writeText', {
        configurable: true,
        value: () => Promise.reject(new DOMException('Clipboard write denied', 'NotAllowedError')),
      })`);
      await secondCopy.click();
      await secondStatus.filter({ hasText: 'コピーできませんでした' }).waitFor();
      expect(await readClipboard()).toBe(secondCommand);
      await page.evaluate('Reflect.deleteProperty(navigator.clipboard, "writeText")');
      await secondCopy.click();
      await secondStatus.filter({ hasText: 'コピーしました' }).waitFor();

      const objective = operationCard.locator('details').filter({ has: page.getByText('対象ゴール', { exact: true }) });
      await objective.getByText('対象ゴール', { exact: true }).click();
      await objective.getByText('git log -1', { exact: true }).waitFor();
      expect(await objective.getByRole('button').count()).toBe(0);
      expect(await operationCard.getByRole('button', { name: /コピー/u }).count()).toBe(2);
      await page.keyboard.press('Escape');
      await inbox.getByTitle(questionTitle, { exact: true }).click();
      const questionCard = page.getByRole('dialog', { name: '質問', exact: true });
      await questionCard.getByText('git branch --show-current', { exact: true }).waitFor();
      expect(await questionCard.getByRole('button', { name: /コピー/u }).count()).toBe(0);
      expect(commands).toEqual([]);
    } finally {
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('reuses the right conversation for Inbox consulting and shows saved attachments above sent messages', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-inbox-consultation-'));
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage({ viewport: { width: 390, height: 750 }, isMobile: true, hasTouch: true });
      openedPage = page;
      page.setDefaultTimeout(10_000);
      await pauseBrowserClock(page);
      const manager = { id: `manager-${'a'.repeat(64)}`, name: 'Assigned', repositories: [{ id: 'a'.repeat(64), name: 'Project' }] };
      const other = { id: `manager-${'b'.repeat(64)}`, name: 'Different', repositories: [{ id: 'b'.repeat(64), name: 'Other' }] };
      const goal: Goal = { id: 'c'.repeat(64), goalId: randomUUID(), managerId: manager.id, lane: 'work',
        repository: 'Project', repositoryId: manager.repositories[0]!.id, title: 'Release goal',
        objective: 'The assigned goal objective', executionStatus: 'active' };
      const question: Inquiry = { id: 'd'.repeat(64), goal: goal.id, kind: 'question', body: 'What should we ship?' };
      const standalone: Inquiry = { id: 'e'.repeat(64), kind: 'question', body: 'Unassigned question' };
      const notice: PreparedNotice = { id: 'prepared-pr-' + 'f'.repeat(64), heading: '仕上げ完了 · Project · PR #9',
        recordedAt: '2026-12-09T00:00:00Z', detail: 'Checks passed', pullRequest: { url: 'https://github.com/example/project/pull/9', number: 9 } };
      const sent: unknown[] = [];
      let dropResponse = false;
      let showNotice = false;
      let inquiries = [question, standalone];
      let lookupId: string | null = null;
      let messages: NonNullable<DashboardState['conversation']>['messages'] = [];
      await page.route(/\/api\/director\/state(?:\?|$)/u, (route) => {
        const target = new URL(route.request().url()).searchParams.get('target');
        const state: DashboardState = {
          inventory: { managers: [manager, other], goals: [goal], inquiries, incomplete: false, running: false },
          preparedNotices: showNotice ? [notice] : [], webOperationIds: true,
          conversation: target === null ? undefined : { messages: target === 'director' ? messages : [],
            next: null, incomplete: false, running: false, proposals: [] },
        };
        return route.fulfill({ json: state });
      });
      await page.route('**/api/director/commands', (route) => {
        const command = route.request().postDataJSON();
        sent.push(command);
        if (dropResponse && sent.length === 5) return route.abort('connectionreset');
        const operationId = randomUUID();
        if (command.preparedNotice === notice.id) messages = [...messages, {
          id: operationId, sequence: messages.length + 1, role: 'user', text: command.text,
          attachment: { kind: 'notice', id: notice.id, title: notice.heading },
        }];
        return route.fulfill({ status: 202, json: { operationId } });
      });

      await page.route(/\/api\/director\/acceptance\?/u, (route) => {
        lookupId = new URL(route.request().url()).searchParams.get('id');
        return route.fulfill({ json: { status: 'unconfirmed' } });
      });
      await page.goto(origin);
      const inboxButton = page.getByRole('button', { name: /^Inbox を/u });
      const inbox = page.getByRole('region', { name: 'Inbox', exact: true });
      await inboxButton.click();
      await inbox.getByTitle(standalone.body, { exact: true }).click();
      const unassigned = page.getByRole('dialog', { name: '質問', exact: true });
      await unassigned.getByText(standalone.body, { exact: true }).waitFor();
      expect(await unassigned.getByRole('button', { name: '担当Managerに相談' }).count()).toBe(0);
      await page.keyboard.press('Escape');
      const assignedCard = inbox.getByTitle(question.body, { exact: true });
      await assignedCard.click();
      const assigned = page.getByRole('dialog', { name: '質問', exact: true });
      await assigned.getByText(question.body, { exact: true }).waitFor();
      await assigned.getByRole('textbox', { name: '回答', exact: true }).fill('Hold this formal answer');
      await assigned.getByRole('button', { name: '担当Managerに相談', exact: true }).click();
      await page.getByRole('heading', { name: 'Manager | Assigned', exact: true }).waitFor();
      const composer = page.getByRole('textbox', { name: 'メッセージ' });
      const send = page.getByRole('button', { name: '送信', exact: true });
      await composer.fill('Discuss before answering');
      await send.click();
      await vi.waitFor(() => expect(sent[0]).toMatchObject({ kind: 'message', target: manager.id, goal: goal.id, text: 'Discuss before answering' }));
      await page.getByText('会話先', { exact: true }).click();
      await page.getByRole('group', { name: '会話相手' }).getByRole('button', { name: 'Manager | Different', exact: true }).click();
      await composer.fill('Different workspace chat');
      await send.click();
      await vi.waitFor(() => expect(sent[1]).toMatchObject({ kind: 'message', target: other.id, text: 'Different workspace chat' }));

      expect(sent[1]).not.toHaveProperty('goal');
      await inboxButton.click();
      await assignedCard.click();
      expect(await assigned.getByRole('textbox', { name: '回答', exact: true }).inputValue()).toBe('Hold this formal answer');
      await page.keyboard.press('Escape');
      await inboxButton.click();
      await inbox.waitFor({ state: 'hidden' });
      showNotice = true;
      await page.locator('html').dispatchEvent('visibilitychange', { bubbles: true });
      await page.getByRole('button', { name: notice.heading, exact: true }).click();
      await page.getByRole('dialog', { name: notice.heading, exact: true }).getByRole('button', { name: 'Directorに相談', exact: true }).click();
      const attachment = page.locator('#composer').getByRole('button', { name: `仕上げ通知 ${notice.heading}`, exact: true });
      await attachment.waitFor();
      const detail = page.getByRole('complementary', { name: '仕上げ通知', exact: true });
      expect(await detail.count()).toBe(0);
      await attachment.click();
      expect(await detail.getByRole('link', { name: 'PR #9' }).getAttribute('href')).toBe(notice.pullRequest!.url);
      await detail.getByRole('button', { name: '詳細を閉じる', exact: true }).click();
      for (const text of ['What passed?', 'What is next?']) {
        await composer.fill(text);
        await send.click();
        await page.getByRole('log', { name: '会話ログ' }).getByText(text, { exact: true }).waitFor();
      }
      expect(sent.slice(2)).toMatchObject(['What passed?', 'What is next?'].map((text) =>
        ({ kind: 'message', target: 'director', preparedNotice: notice.id, text })));
      dropResponse = true;
      await composer.fill('A delayed notice question');
      await send.click();
      await page.getByRole('button', { name: '送信の受付を確認', exact: true }).waitFor();
      await page.getByRole('button', { name: '添付を外す', exact: true }).click();
      showNotice = false;
      inquiries = [question];
      await inboxButton.click();
      await page.locator('html').dispatchEvent('visibilitychange', { bubbles: true });
      await inboxButton.getByText('1', { exact: true }).waitFor();
      await page.getByRole('button', { name: 'Chat', exact: true }).click();
      await page.getByText('受付を確認する送信 (1)', { exact: true }).click();
      const recheck = page.getByRole('button', { name: `${notice.heading} · 送信の受付を確認`, exact: true });
      await recheck.click();
      const retry = page.getByRole('button', { name: `${notice.heading} · 同じ送信を再試行`, exact: true });
      await retry.click();
      await vi.waitFor(() => expect(sent).toHaveLength(6));
      expect(sent[4]).toEqual({ kind: 'message', target: 'director', preparedNotice: notice.id,
        text: 'A delayed notice question', clientOperationId: lookupId });
      expect(lookupId).toMatch(/^[a-f0-9-]{36}$/u);
      expect(sent[5]).toEqual(sent[4]);
      await page.reload();
      const entry = page.getByRole('log', { name: '会話ログ' }).locator('article').filter({ hasText: 'What is next?' });
      await entry.getByText(notice.heading, { exact: true }).waitFor();
      expect(await entry.getByText(notice.id, { exact: false }).count()).toBe(0);
    } finally {
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('updates saved goal links while open and opens them in new tabs', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-goal-github-links-'));
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage({ viewport: { width: 390, height: 760 }, reducedMotion: 'reduce' });
      openedPage = page;
      page.setDefaultTimeout(10_000);
      await pauseBrowserClock(page);
      const manager = { id: `manager-${'a'.repeat(64)}`, name: 'Project', repositories: [{ id: 'project', name: 'project' }] };
      const title = 'Release agreement';
      const goal: Goal = { id: '2'.repeat(64), goalId: randomUUID(), managerId: manager.id, repository: 'project',
        repositoryId: 'project', title, objective: 'Deliver the saved agreement', lane: 'work', executionStatus: 'active' };
      const pullRequest = { number: 42, url: 'https://github.example.test/team/project/pull/42' };
      const trackingIssue = { number: 7, url: 'https://github.example.test/team/project/issues/7' };
      const requests: string[] = [];
      let published = false;
      let unavailable = false;
      await page.route(/\/api\/director\/state(?:\?|$)/u, (route) => {
        const state: DashboardState = { inventory: { managers: [manager], goals: [goal], inquiries: [], running: false, incomplete: false },
          conversation: { messages: [], next: null, running: false, incomplete: false, proposals: [] } };
        return route.fulfill({ json: state });
      });
      await page.route(/\/api\/director\/goal-specifications\?/u, (route) => {
        const id = new URL(route.request().url()).searchParams.get('goal');
        if (id !== goal.id) return route.fulfill({ status: 404, json: { error: 'Unknown goal' } });
        requests.push(id);
        if (unavailable) return route.fulfill({ status: 503, json: { error: 'Temporary outage' } });
        return route.fulfill({ json: { pullRequest: published ? pullRequest : undefined, trackingIssue } });
      });
      await page.context().route('https://github.example.test/**', (route) => route.fulfill({ body: 'GitHub target' }));

      await page.goto(origin);
      await page.getByRole('button', { name: 'Goals', exact: true }).click();
      const drawer = page.getByRole('region', { name: 'Goals', exact: true });
      await drawer.getByTitle(title, { exact: true }).click();

      const issue = page.getByRole('link', { name: `Issue #${trackingIssue.number}`, exact: true });
      const pr = page.getByRole('link', { name: `PR #${pullRequest.number}`, exact: true });
      await issue.focus();
      expect(await pr.count()).toBe(0);
      expect(requests).toEqual([goal.id]);

      unavailable = true;
      const failure = page.waitForResponse((response) => response.url().includes('/api/director/goal-specifications?') && response.status() === 503);
      await page.clock.runFor(15_000);
      await (await failure).finished();
      await issue.and(page.locator(':focus')).waitFor();

      unavailable = false;
      published = true;
      await vi.waitFor(async () => {
        await page.clock.fastForward(15_001);
        expect(await pr.count()).toBe(1);
      });
      await issue.and(page.locator(':focus')).waitFor();

      for (const [label, url] of [[`PR #${pullRequest.number}`, pullRequest.url], [`Issue #${trackingIssue.number}`, trackingIssue.url]] as const) {
        const link = page.getByRole('link', { name: label, exact: true });
        expect(await link.getAttribute('href')).toBe(url);
        expect(await link.getAttribute('target')).toBe('_blank');
        expect(await link.getAttribute('rel')).toBe('noopener noreferrer');
        const [tab] = await Promise.all([page.waitForEvent('popup'), link.click()]);
        await tab.waitForURL(url);
        await tab.close();
      }
      expect(page.url()).toBe(`${origin}/`);
      await issue.press('Escape');
      await issue.waitFor({ state: 'detached' });
      const readsWhileOpen = requests.length;
      await page.clock.runFor(30_001);
      expect(requests).toHaveLength(readsWhileOpen);
    } finally {
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('renders goal and conversation links without URL.canParse', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-markdown-links-'));
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage({ viewport: { width: 1280, height: 760 } });
      openedPage = page;
      page.setDefaultTimeout(10_000);
      const manager = { id: `manager-${'a'.repeat(64)}`, name: 'Project', repositories: [{ id: 'project', name: 'project' }] };
      const title = 'Linked goal references';
      await page.addInitScript(() => { Reflect.deleteProperty(URL, 'canParse'); });
      const issueUrl = 'https://example.test/issues/42?tab=details#issue';
      const referenceUrl = 'https://example.test/wiki/Record_(example)';
      const punctuationUrl = 'https://example.test/punctuation';
      const ambiguousHost = 'https://ambiguous.test。';
      const unicodeHostUrl = 'https://unicode.test。suffix.test/path';
      const italicUnicodeHostUrl = 'https://italic.test。suffix.test/path';
      const explicitHostUrl = 'https://reference.test。docs.test/path';
      const invalidUrl = 'https://invalid.test:65536/path';
      const followingUrl = 'https://example.test/following';
      const followingCodeUrl = 'https://example.test/following-code';
      const punctuatedIpv6Url = 'https://[2001:db8::1]';
      const wildcardUrl = 'https://example.test/search?q=*';
      const boldUrl = 'https://example.test/filter?q=*';
      const italicUrl = 'https://example.test/italic';
      const boldGlobUrl = 'https://example.test/**/index';
      const italicGlobUrl = 'https://example.test/*.ts';
      const embeddedMarkersUrl = 'https://example.test/**segment**';
      const adjacentUrl = 'https://example.test/adjacent';
      const adjacentStrongUrls = ['https://a.example.test/bold', 'https://b.example.test/bold'];
      const adjacentItalicUrls = ['https://a.example.test/italic', 'https://b.example.test/italic'];
      const connectedStrongUrls = ['https://a.example.test/**/index', 'https://b.example.test/two'];
      const connectedItalicUrls = ['https://a.example.test/*.ts', 'https://b.example.test/two'];
      const asciiConnectedItalicUrls = ['https://a.example.test/one', 'https://b.example.test/two'];
      const codeUrl = 'https://example.test/code';
      const codeWithBacktick = `文字 \` と ${codeUrl}`;
      const globCodeUrl = 'https://example.test/?path=**/*.ts';
      const globCommand = `curl ${globCodeUrl}`;
      const filePatterns = '**/*.ts と *.md';
      const singleStarText = '*plain*';
      const goal: Goal = { id: '2'.repeat(64), goalId: randomUUID(), managerId: manager.id, repository: 'project',
        repositoryId: 'project', title, objective: [
          `Issue #42 (${issueUrl}) を直す。`, `See ${referenceUrl}.`, wildcardUrl, `**${boldUrl}**`,
          `参考は${punctuationUrl}。`, ambiguousHost, `*${ambiguousHost}*`, unicodeHostUrl, `**${unicodeHostUrl}**`, `*${italicUnicodeHostUrl}*`,
          `[参照先](${explicitHostUrl})`, invalidUrl, `*${invalidUrl}*`,
          `${invalidUrl},${followingUrl} \`${followingCodeUrl}\``, `${punctuatedIpv6Url},?`,
          `*${italicUrl}*`, embeddedMarkersUrl, `(https://example.test/first)${adjacentUrl}`,
          `**${boldGlobUrl}**`, `*${italicGlobUrl}*`,
          adjacentStrongUrls.map((url) => `**${url}**`).join('/'),
          adjacentItalicUrls.map((url) => `*${url}*`).join('/'),
          connectedStrongUrls.map((url) => `**${url}**`).join('と'),
          connectedItalicUrls.map((url) => `*${url}*`).join('または'),
          asciiConnectedItalicUrls.map((url) => `*${url}*`).join('and'),
          '`https://example.test/literal`', '**See `https://example.test/inline` now**',
          '**/*.ts', filePatterns, '*.ts と *.md', singleStarText, '**/*.ts と **Bold**text', `\`\`${codeWithBacktick}\`\``,
          `**Run \`${globCommand}\` locally**`,
        ].join('\n'),
        lane: 'work', executionStatus: 'active' };
      await page.route(/\/api\/director\/state(?:\?|$)/u, (route) => {
        const state: DashboardState = { inventory: { managers: [manager], goals: [goal], inquiries: [], running: false, incomplete: false },
          conversation: { messages: [{ id: 'reply', sequence: 1, role: 'assistant', text: `参照先は${punctuationUrl}。` }],
            next: null, running: false, incomplete: false, proposals: [] } };
        return route.fulfill({ json: state });
      });
      await page.route(/\/api\/director\/goal-specifications\?/u, (route) =>
        route.fulfill({ json: { specifications: {} } }));
      await page.context().route('https://example.test/**', (route) => route.fulfill({ body: 'Issue details' }));
      await page.goto(origin);
      expect(await page.evaluate(() => Reflect.has(URL, 'canParse'))).toBe(false);
      const conversation = page.getByRole('log', { name: '会話ログ' });
      expect(await conversation.getByRole('link', { name: punctuationUrl, exact: true }).getAttribute('href')).toBe(punctuationUrl);
      await page.getByRole('button', { name: 'Goals', exact: true }).click();
      const drawer = page.getByRole('region', { name: 'Goals', exact: true });
      const goalButton = drawer.getByTitle(title, { exact: true });
      await goalButton.waitFor();
      await goalButton.click();
      const goalDialog = page.getByRole('dialog', { name: 'ゴールの詳細', exact: true });
      const issueLink = goalDialog.getByRole('link', { name: issueUrl, exact: true });
      expect(await issueLink.getAttribute('href')).toBe(issueUrl);
      expect(await issueLink.getAttribute('rel')).toBe('noopener noreferrer');
      expect(await goalDialog.getByRole('link', { name: referenceUrl, exact: true }).getAttribute('href')).toBe(referenceUrl);
      expect(await goalDialog.getByRole('link', { name: punctuationUrl, exact: true }).getAttribute('href')).toBe(punctuationUrl);
      expect(await goalDialog.getByRole('link', { name: punctuatedIpv6Url, exact: true }).getAttribute('href')).toBe(punctuatedIpv6Url);
      expect(await goalDialog.getByRole('link', { name: followingUrl, exact: true }).getAttribute('href')).toBe(followingUrl);
      expect(await goalDialog.locator('code').getByText(followingCodeUrl, { exact: true }).isVisible()).toBe(true);
      expect(await goalDialog.getByRole('link', { name: followingCodeUrl, exact: true }).count()).toBe(0);
      expect(await goalDialog.getByRole('link', { name: '参照先', exact: true }).getAttribute('href')).toBe(explicitHostUrl);
      expect(await goalDialog.getByRole('link', { name: /^https:\/\/(ambiguous|unicode|invalid)\.test/u }).count()).toBe(0);
      expect(await goalDialog.locator('strong').getByText(unicodeHostUrl, { exact: true }).isVisible()).toBe(true);
      expect(await goalDialog.locator('em').getByRole('link', { name: italicUnicodeHostUrl, exact: true }).getAttribute('href')).toBe(italicUnicodeHostUrl);
      expect(await goalDialog.getByRole('link', { name: wildcardUrl, exact: true }).getAttribute('href')).toBe(wildcardUrl);
      expect(await goalDialog.locator('strong').getByRole('link', { name: boldUrl, exact: true }).getAttribute('href')).toBe(boldUrl);
      expect(await goalDialog.locator('em').getByRole('link', { name: italicUrl, exact: true }).getAttribute('href')).toBe(italicUrl);
      expect.soft(await goalDialog.locator(`strong a[href="${boldGlobUrl}"]`).count()).toBe(1);
      expect.soft(await goalDialog.locator(`em a[href="${italicGlobUrl}"]`).count()).toBe(1);
      expect(await goalDialog.getByRole('link', { name: embeddedMarkersUrl, exact: true }).getAttribute('href')).toBe(embeddedMarkersUrl);
      expect(await goalDialog.getByRole('link', { name: adjacentUrl, exact: true }).getAttribute('href')).toBe(adjacentUrl);
      for (const [tag, urls] of [
        ['strong', [...adjacentStrongUrls, ...connectedStrongUrls]],
        ['em', [...adjacentItalicUrls, ...connectedItalicUrls, ...asciiConnectedItalicUrls]],
      ] as const) {
        const links = await goalDialog.locator(`${tag} a[href*=".example.test/"]`).all();
        expect.soft(await Promise.all(links.map((link) => link.getAttribute('href')))).toEqual(urls);
      }
      expect(await goalDialog.getByRole('link', { name: 'https://example.test/literal', exact: true }).count()).toBe(0);
      expect(await goalDialog.locator('strong code').getByText('https://example.test/inline', { exact: true }).isVisible()).toBe(true);
      const objective = goalDialog.locator('.markdown-view p').filter({ hasText: codeUrl });
      expect((await objective.innerText()).split('\n')).toEqual(expect.arrayContaining([
        '**/*.ts', filePatterns, '*.ts と *.md', singleStarText, '**/*.ts と Boldtext',
        connectedStrongUrls.join('と'), connectedItalicUrls.join('または'), asciiConnectedItalicUrls.join('and'),
        `参考は${punctuationUrl}。`, ambiguousHost, `*${ambiguousHost}*`, unicodeHostUrl, invalidUrl, `*${invalidUrl}*`,
        `${invalidUrl},${followingUrl} ${followingCodeUrl}`, `${punctuatedIpv6Url},?`,
      ]));
      expect(await objective.locator('strong').getByText('Bold', { exact: true }).isVisible()).toBe(true);
      expect(await goalDialog.locator('code').getByText(codeWithBacktick, { exact: true }).isVisible()).toBe(true);
      expect(await goalDialog.getByRole('link', { name: codeUrl, exact: true }).count()).toBe(0);
      const boldCommand = objective.locator('strong').filter({ hasText: 'Run curl' });
      expect(await boldCommand.textContent()).toBe(`Run ${globCommand} locally`);
      expect(await boldCommand.locator('code').textContent()).toBe(globCommand);
      expect(await objective.getByRole('link', { name: /^https:\/\/example\.test\/\?path=/u }).count()).toBe(0);
      const [issueTab] = await Promise.all([page.waitForEvent('popup'), issueLink.click()]);
      await issueTab.waitForURL(issueUrl);
      await issueTab.close();
      expect(page.url()).toBe(`${origin}/`);
      await page.keyboard.press('Escape');
      await goalDialog.waitFor({ state: 'hidden' });

      await page.setViewportSize({ width: 390, height: 410 });
      await page.getByRole('button', { name: 'Board', exact: true }).click();
      const board = page.getByRole('region', { name: 'Board', exact: true });
      await board.getByRole('button').filter({ has: page.locator('.goal-card-title').getByText(title, { exact: true }) }).click();
      await page.getByRole('dialog', { name: 'ゴールの詳細', exact: true }).getByRole('button', { name: 'Managerと会話', exact: true }).click();
      const details = page.locator('#goal-details');
      const summary = details.locator('summary');
      await summary.click();
      expect(await details.getByRole('link', { name: issueUrl, exact: true }).getAttribute('target')).toBe('_blank');
      expect(await details.getByRole('link', { name: punctuationUrl, exact: true }).getAttribute('href')).toBe(punctuationUrl);
    } finally {
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('opens saved specifications from a registered goal', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-goal-specifications-'));
    const delayedRead = deferResponse();
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage({ viewport: { width: 1280, height: 760 } });
      openedPage = page;
      page.setDefaultTimeout(10_000);
      const manager = { id: `manager-${'a'.repeat(64)}`, name: 'Project', repositories: [{ id: 'project', name: 'project' }] };
      const title = 'Saved agreement';
      const goal: Goal = { id: '2'.repeat(64), goalId: randomUUID(), managerId: manager.id, repository: 'project',
        repositoryId: 'project', title, objective: 'Deliver the saved agreement', lane: 'work', executionStatus: 'active' };
      const alternateTitle = 'Another agreement';
      const alternate = { ...goal, id: '3'.repeat(64), goalId: randomUUID(), title: alternateTitle };
      const gherkin = [
        'Feature: Stored agreement', 'Rule: Use saved data', 'Scenario: Retrieve the record',
        'Given a saved record', '      And\tpermission to read it', '  When   it is requested', 'Then it is shown',
      ].join('\n');
      const alternateGherkin = 'Feature: Another agreement';
      const requests: string[] = [];
      let delay = false;
      let failNextRead = true;
      await page.route(/\/api\/director\/state(?:\?|$)/u, (route) => {
        const state: DashboardState = { inventory: { managers: [manager], goals: [goal, alternate], inquiries: [], running: false, incomplete: false },
          conversation: { messages: [], next: null, running: false, incomplete: false, proposals: [] } };
        return route.fulfill({ json: state });
      });
      await page.route(/\/api\/director\/goal-specifications\?/u, async (route) => {
        const id = new URL(route.request().url()).searchParams.get('goal');
        if (id === alternate.id) {
          requests.push(id);
          return route.fulfill({ json: { specifications: { gherkin: alternateGherkin } } });
        }
        if (id !== goal.id) return route.fulfill({ status: 404, json: { error: 'Unknown goal' } });
        requests.push(id);
        if (failNextRead) {
          failNextRead = false;
          return route.fulfill({ status: 409, json: { error: 'Goal ownership changed' } });
        }
        if (delay) {
          await delayedRead.promise;
          return route.abort('aborted');
        }
        return route.fulfill({ json: { specifications: { gherkin } } });
      });

      await page.goto(origin);
      await page.getByRole('button', { name: 'Goals', exact: true }).click();
      const drawer = page.getByRole('region', { name: 'Goals', exact: true });
      const goalButton = drawer.getByTitle(title, { exact: true });
      await goalButton.waitFor();
      expect(requests).toHaveLength(0);
      await goalButton.click();
      const goalDialog = page.getByRole('dialog', { name: 'ゴールの詳細', exact: true });
      await goalDialog.getByText('ゴールの仕様を読み込めませんでした。', { exact: true }).waitFor();
      expect(await goalDialog.getByRole('button', { name: 'ゴール情報を再取得', exact: true }).count()).toBe(0);
      await goalDialog.getByRole('button', { name: '仕様を再取得', exact: true }).press('Enter');
      await goalDialog.getByRole('heading', { name: title, exact: true }).and(page.locator(':focus')).waitFor();
      const show = goalDialog.getByRole('button', { name: 'Gherkinを表示', exact: true });
      await show.click();
      const dialog = page.getByRole('dialog', { name: 'Gherkin', exact: true });
      const code = dialog.locator('pre > code');
      const formattedGherkin = [
        'Feature: Stored agreement', '  Rule: Use saved data', '    Scenario: Retrieve the record',
        '      Given a saved record', '      And permission to read it', '      When it is requested', '      Then it is shown',
      ].join('\n');
      expect(await code.textContent()).toBe(formattedGherkin);
      const keywords = code.locator('span');
      expect(await keywords.allTextContents()).toEqual(['Feature', 'Rule', 'Scenario', 'Given', 'And', 'When', 'Then']);
      const positions = await page.evaluate<Array<{ left: number; right: number; color: string }>>(`
        Array.from(document.querySelectorAll('dialog[open] .gherkin-step'), (step) => {
          const { left, right } = step.getBoundingClientRect();
          return { left, right, color: getComputedStyle(step).color };
        })
      `);
      expect(new Set(positions.map(({ left }) => left)).size).toBe(1);
      expect(new Set(positions.map(({ right }) => right)).size).toBe(1);
      expect(new Set(positions.map(({ color }) => color)).size).toBe(4);
      await page.keyboard.press('Escape');
      await show.and(page.locator(':focus')).waitFor();

      delay = true;
      await page.keyboard.press('Escape');
      await goalButton.click();
      await vi.waitFor(() => expect(requests).toEqual([goal.id, goal.id, goal.id]));
      const aborted = page.waitForEvent('requestfailed', (request) => new URL(request.url()).searchParams.get('goal') === goal.id);
      await page.keyboard.press('Escape');
      await aborted;
      await drawer.getByTitle(alternateTitle, { exact: true }).click();
      delayedRead.release();
      delay = false;
      await show.click();
      expect(await dialog.locator('pre > code').textContent()).toBe(alternateGherkin);
      await page.keyboard.press('Escape');
      await show.and(page.locator(':focus')).waitFor();
      await page.keyboard.press('Escape');

      await page.setViewportSize({ width: 390, height: 410 });
      await page.getByRole('button', { name: 'Board', exact: true }).click();
      const board = page.getByRole('region', { name: 'Board', exact: true });
      await board.getByRole('button').filter({ has: page.locator('.goal-card-title').getByText(title, { exact: true }) }).click();
      await goalDialog.getByRole('button', { name: 'Gherkinを表示', exact: true }).waitFor();
      await goalDialog.getByRole('button', { name: 'Managerと会話', exact: true }).click();
      failNextRead = true;
      const details = page.locator('#goal-details');
      const summary = details.locator('summary');
      await summary.click();
      await details.getByRole('button', { name: '仕様を再取得', exact: true }).press('Enter');
      await summary.and(page.locator(':focus')).waitFor();
      await details.getByRole('button', { name: 'Gherkinを表示', exact: true }).click();
      expect(await dialog.locator('pre > code').textContent()).toBe(formattedGherkin);
      expect(requests).toEqual([goal.id, goal.id, goal.id, alternate.id, goal.id, goal.id, goal.id]);
    } finally {
      delayedRead.release();
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest.each(['Goals', 'Board'])('refreshes saved goal specifications after its agreement changes in %s', async (surface) => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-goal-specification-version-'));
    const superseded = deferResponse();
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage({ viewport: { width: 390, height: 760 } });
      openedPage = page;
      page.setDefaultTimeout(10_000);
      await pauseBrowserClock(page);
      const manager = { id: `manager-${'a'.repeat(64)}`, name: 'Workspace', repositories: [{ id: 'project', name: 'project' }] };
      const title = 'Current agreement';
      const goal: Goal = { id: 'a'.repeat(64), goalId: randomUUID(), managerId: manager.id, repository: 'project', repositoryId: 'project',
        title, objective: 'Deliver the current agreement', lane: 'work', executionStatus: 'active' };
      const firstGherkin = 'Feature: Original criteria';
      const updatedGherkin = 'Feature: Updated criteria';
      let acceptanceCriteriaVersion = 1;
      let savedVersion = 1;
      const reads: number[] = [];
      await page.route(/\/api\/director\/state(?:\?|$)/u, (route) => {
        const state: DashboardState = { inventory: { managers: [manager], goals: [{ ...goal, acceptanceCriteriaVersion }],
          inquiries: [], running: false, incomplete: false },
        conversation: { messages: [], next: null, running: false, incomplete: false, proposals: [] } };
        return route.fulfill({ json: state });
      });
      await page.route(/\/api\/director\/goal-specifications\?/u, async (route) => {
        const version = Number(new URL(route.request().url()).searchParams.get('acceptanceCriteriaVersion'));
        reads.push(version);
        if (version !== savedVersion) return route.fulfill({ status: 412, json: { error: 'Goal agreement changed' } });
        if (version === 2) {
          await superseded.promise;
          return route.abort('aborted');
        }
        return route.fulfill({ json: { specifications: { gherkin: version === 1 ? firstGherkin : updatedGherkin } } });
      });

      await page.goto(origin);
      await page.getByRole('button', { name: surface, exact: true }).click();
      const detail = surface === 'Goals' ? page.getByRole('dialog', { name: 'ゴールの詳細', exact: true }) : page.locator('#goal-details');
      const fallback = surface === 'Goals' ? detail.getByRole('heading', { name: title, exact: true }) : detail.locator('summary');
      if (surface === 'Goals') {
        await page.getByRole('region', { name: 'Goals', exact: true }).getByTitle(title, { exact: true }).click();
      } else {
        await page.getByRole('region', { name: 'Board', exact: true }).getByRole('button')
          .filter({ has: page.locator('.goal-card-title').getByText(title, { exact: true }) }).click();
        const popup = page.getByRole('dialog', { name: 'ゴールの詳細', exact: true });
        await popup.getByRole('button', { name: 'Gherkinを表示', exact: true }).waitFor();
        await popup.getByRole('button', { name: 'Managerと会話', exact: true }).click();
        await fallback.click();
      }

      const initialReads = surface === 'Goals' ? [1] : [1, 1];
      const showGherkin = detail.getByRole('button', { name: 'Gherkinを表示', exact: true });
      await showGherkin.click();
      const dialog = page.getByRole('dialog', { name: 'Gherkin', exact: true });
      expect(await dialog.locator('pre > code').textContent()).toBe(firstGherkin);

      const refresh = () => page.clock.runFor(4_000);
      acceptanceCriteriaVersion = 2;
      savedVersion = 2;
      await refresh();
      await dialog.waitFor({ state: 'hidden' });
      await fallback.and(page.locator(':focus')).waitFor();
      await vi.waitFor(() => expect(reads).toEqual([...initialReads, 2]));

      const aborted = page.waitForEvent('requestfailed', (request) => new URL(request.url()).searchParams.get('goal') === goal.id);
      acceptanceCriteriaVersion = 3;
      savedVersion = 4;
      await refresh();
      await aborted;
      superseded.release();
      const refreshGoal = detail.getByRole('button', { name: 'ゴール情報を再取得', exact: true });
      await refreshGoal.waitFor();
      expect(reads).toEqual([...initialReads, 2, 3]);
      expect(await showGherkin.count()).toBe(0);
      expect(await dialog.count()).toBe(0);

      acceptanceCriteriaVersion = savedVersion;
      await refreshGoal.click();
      await showGherkin.waitFor();
      await fallback.and(page.locator(':focus')).waitFor();
      expect(reads).toEqual([...initialReads, 2, 3, 4]);
      expect(await dialog.count()).toBe(0);
      await showGherkin.click();
      expect(await dialog.locator('pre > code').textContent()).toBe(updatedGherkin);
      await page.keyboard.press('Escape');
      await showGherkin.and(page.locator(':focus')).waitFor();

      if (surface === 'Board') {
        await page.getByRole('button', { name: 'Inbox を開く', exact: true }).click();
        await page.getByRole('region', { name: 'Inbox', exact: true }).waitFor();
        await page.clock.runFor(15_001);
        await vi.waitFor(() => expect(reads).toEqual([...initialReads, 2, 3, 4, 4]));
        await showGherkin.waitFor();

        await page.keyboard.press('Escape');
        await showGherkin.waitFor();
        expect(reads).toEqual([...initialReads, 2, 3, 4, 4]);
      }
    } finally {
      superseded.release();
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('opens Director proposal specifications in a dialog and returns focus to their buttons', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-proposal-specifications-'));
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage({ viewport: { width: 390, height: 760 }, isMobile: true, hasTouch: true });
      openedPage = page;
      page.setDefaultTimeout(10_000);
      const gherkin = ['Feature: Delivery', ...Array.from({ length: 55 }, (_, index) => `  Scenario: Delivery ${index + 1}\n    Then it is confirmed`)].join('\n');
      const specifications = { gherkin, quint: 'module Delivery { val accepted = true }', alloy: 'sig Delivery {}' };
      const proposal: Proposal = { proposalId: randomUUID(), revision: 1, repository: 'project', title: 'Delivery agreement',
        objective: 'Show the delivery agreement', acceptanceCriteria: [], outOfScope: [], constraints: [], specifications };
      const partial = { ...proposal, proposalId: randomUUID(), title: 'Gherkin agreement', specifications: { gherkin } };
      let currentProposal = proposal;
      await page.route(/\/api\/director\/state(?:\?|$)/u, (route) => {
        const state: DashboardState = { inventory: { managers: [], goals: [], inquiries: [], running: false, incomplete: false },
          conversation: { messages: [], next: null, running: false, incomplete: false, proposals: [currentProposal, partial] } };
        return route.fulfill({ json: state });
      });

      await page.goto(origin);
      await page.getByRole('button', { name: 'Goals', exact: true }).click();
      const drawer = page.getByRole('region', { name: 'Goals', exact: true });
      await drawer.getByTitle(proposal.title, { exact: true }).click();
      const proposalDialog = page.getByRole('dialog', { name: '登録案の詳細', exact: true });
      const showGherkin = proposalDialog.getByRole('button', { name: 'Gherkinを表示', exact: true });
      await showGherkin.waitFor();
      expect(await page.getByRole('dialog', { name: 'Gherkin', exact: true }).count()).toBe(0);
      expect(await proposalDialog.locator('pre > code').count()).toBe(0);

      await showGherkin.press('Enter');
      const gherkinDialog = page.getByRole('dialog', { name: 'Gherkin', exact: true });
      await gherkinDialog.getByRole('button', { name: '閉じる', exact: true }).and(page.locator(':focus')).waitFor();
      expect(await gherkinDialog.locator('pre > code').textContent()).toBe(gherkin);
      const bounds = (await gherkinDialog.boundingBox())!;
      expect(bounds.x).toBeGreaterThanOrEqual(0);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(390);
      expect(await gherkinDialog.locator('pre').evaluate((element: { scrollHeight: number; clientHeight: number }) =>
        element.scrollHeight > element.clientHeight)).toBe(true);
      await page.keyboard.press('Escape');
      await gherkinDialog.waitFor({ state: 'hidden' });
      await showGherkin.and(page.locator(':focus')).waitFor();

      await page.setViewportSize({ width: 980, height: 760 });
      for (const [label, text] of [['Quint', specifications.quint], ['Alloy', specifications.alloy]] as const) {
        const trigger = proposalDialog.getByRole('button', { name: `${label}を表示`, exact: true });
        await trigger.click();
        const dialog = page.getByRole('dialog', { name: label, exact: true });
        expect(await dialog.locator('pre > code').textContent()).toBe(text);
        await dialog.getByRole('button', { name: '閉じる', exact: true }).click();
        await dialog.waitFor({ state: 'hidden' });
        await trigger.and(page.locator(':focus')).waitFor();
      }

      await showGherkin.click();
      await gherkinDialog.waitFor();
      const proposalHeading = proposalDialog.getByRole('heading', { name: proposal.title, exact: true });
      const refresh = () => page.locator('html').dispatchEvent('visibilitychange', { bubbles: true });
      currentProposal = { ...proposal, revision: 2, objective: 'Review the delivery models', specifications: { quint: specifications.quint } };
      await refresh();
      await proposalDialog.getByText(currentProposal.objective, { exact: true }).waitFor();
      await gherkinDialog.waitFor({ state: 'hidden' });
      expect(await showGherkin.count()).toBe(0);
      await proposalHeading.and(page.locator(':focus')).waitFor();

      const revisedGherkin = 'Feature: Delivery\n  Scenario: An updated delivery is confirmed';
      currentProposal = { ...proposal, revision: 3, objective: 'Review the updated delivery examples', specifications: { gherkin: revisedGherkin } };
      await refresh();
      await proposalDialog.getByText(currentProposal.objective, { exact: true }).waitFor();
      expect(await gherkinDialog.count()).toBe(0);
      await showGherkin.click();
      expect(await gherkinDialog.locator('pre > code').textContent()).toBe(revisedGherkin);
      await page.keyboard.press('Escape');
      await gherkinDialog.waitFor({ state: 'hidden' });
      await showGherkin.and(page.locator(':focus')).waitFor();

      await page.keyboard.press('Escape');
      await drawer.getByTitle(partial.title, { exact: true }).click();
      expect(await proposalDialog.getByRole('button', { name: /^(?:Gherkin|Quint|Alloy)を表示$/u }).allTextContents()).toEqual(['Gherkinを表示']);
    } finally {
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('verifies one Director proposal and keeps its revised proposal available for approval', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-quint-proposal-'));
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage({ viewport: { width: 390, height: 760 }, isMobile: true, hasTouch: true });
      openedPage = page;
      page.setDefaultTimeout(10_000);
      await pauseBrowserClock(page);
      const first: Proposal = { proposalId: randomUUID(), revision: 1, title: 'First proposal', repository: 'docs',
        objective: 'First objective', acceptanceCriteria: [], outOfScope: [], constraints: [] };
      const second = { ...first, proposalId: randomUUID(), title: 'Second proposal', repository: 'api', objective: 'Second objective' };
      const receipt = { target: 'director', operationId: randomUUID(), eventId: randomUUID(), status: 'pending' };
      const commands: unknown[] = [];
      let running = false;
      let finished = false;
      await page.route(/\/api\/director\/state(?:\?|$)/u, (route) => {
        const state: DashboardState = { inventory: { managers: [], goals: [], inquiries: [], running: false, incomplete: false },
          webOperationIds: true, conversation: { quintProposalVerification: true, messages: [], next: null, running,
            incomplete: false, verifyingProposal: running ? { proposalId: second.proposalId, revision: second.revision } : undefined,
            proposals: [first, finished ? { ...second, revision: 2, quintVerified: true } : second] } };
        return route.fulfill({ json: state });
      });
      await page.route('**/api/director/commands', (route) => {
        commands.push(route.request().postDataJSON());
        running = true;
        return route.fulfill({ status: 202, json: receipt });
      });
      await page.route(/\/api\/director\/operation\?/u, (route) => {
        const params = new URL(route.request().url()).searchParams;
        expect(Object.fromEntries(params)).toEqual({ target: receipt.target, id: receipt.operationId, eventId: receipt.eventId });
        return route.fulfill({ json: finished ? { status: 'completed', message: 'Second proposal verified' } : { status: 'pending' } });
      });

      await page.goto(origin);
      const composer = page.getByRole('textbox', { name: 'メッセージ' });
      await composer.fill('Keep this draft');
      const goalsButton = page.getByRole('button', { name: 'Goals', exact: true });
      await goalsButton.click();
      const goalsDrawer = page.getByRole('complementary', { name: 'Goals', exact: true });
      const firstChoice = page.locator('#sidebar-goals').getByTitle('First proposal', { exact: true });
      const secondChoice = page.locator('#sidebar-goals').getByTitle('Second proposal', { exact: true });
      await secondChoice.click();
      const verify = page.getByRole('button', { name: 'Quintで検証', exact: true });
      const approve = page.getByRole('button', { name: '承認', exact: true });
      await verify.tap();
      await page.getByRole('status').filter({ hasText: '処理結果を確認' }).waitFor();
      expect(await approve.isDisabled()).toBe(true);
      await page.locator('html').dispatchEvent('visibilitychange', { bubbles: true });
      await page.getByText('Quintで検証中', { exact: true }).waitFor();
      await page.keyboard.press('Escape');
      await firstChoice.click();
      expect(await approve.isEnabled()).toBe(true);
      expect(await page.getByText('Quintで検証中', { exact: true }).count()).toBe(0);
      await page.keyboard.press('Escape');
      await secondChoice.click();
      finished = true;
      running = false;
      await page.clock.runFor(4000);
      await page.getByText('検証済み', { exact: true }).waitFor();
      await page.getByRole('status').filter({ hasText: 'Second proposal verified' }).waitFor();
      expect(await approve.isEnabled()).toBe(true);
      await page.keyboard.press('Escape');
      await goalsButton.click();
      await goalsDrawer.waitFor({ state: 'hidden' });
      expect(await page.getByRole('button', { name: '添付を外す', exact: true }).count()).toBe(0);
      expect(await composer.inputValue()).toBe('Keep this draft');
      expect(commands).toEqual([{ kind: 'verify-proposal-quint', target: 'director', proposalId: second.proposalId,
        revision: second.revision, clientOperationId: expect.stringMatching(/^[a-f0-9-]{36}$/u) }]);
    } finally {
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('displays the full Director revision and sends its approval without an Issue choice', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-goal-revision-'));
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage({ viewport: { width: 390, height: 760 }, isMobile: true, hasTouch: true });
      openedPage = page;
      page.setDefaultTimeout(10_000);
      await pauseBrowserClock(page);
      const revisionDetails = [
        'ゴールの書き直し案', '対象ゴール: saved-goal (v4 → v5)', '書き直す理由: Replace the legacy protocol',
        '変更後の合意', 'New model', '変更前の合意', 'longLine'.repeat(160), 'End of the previous model',
      ].join('\n');
      const proposal: Proposal = { proposalId: randomUUID(), revision: 2, title: 'Revise delivery', repository: 'api',
        objective: 'Update delivery', acceptanceCriteria: [], outOfScope: [], constraints: [], goalRevisionDetails: revisionDetails };
      await page.route(/\/api\/director\/state(?:\?|$)/u, (route) => {
        const state: DashboardState = { inventory: { managers: [], goals: [], inquiries: [], running: false, incomplete: false },
          webOperationIds: true, conversation: { proposalIssueChoice: true, quintProposalVerification: true,
            messages: [], next: null, running: false, incomplete: false, proposals: [proposal] } };
        return route.fulfill({ json: state });
      });
      const receipt = { target: 'director', operationId: randomUUID(), eventId: randomUUID(), status: 'pending' };
      await page.route('**/api/director/commands', (route) => route.fulfill({ status: 202, json: receipt }));
      await page.route(/\/api\/director\/operation\?/u, (route) => route.fulfill({ json: { status: 'completed', message: 'Agreement updated' } }));

      await page.goto(origin);
      const goalsButton = page.getByRole('button', { name: 'Goals', exact: true });
      await goalsButton.click();
      const drawer = page.locator('#sidebar-goals');
      const proposalChoice = drawer.getByTitle(proposal.title, { exact: true });
      await proposalChoice.click();
      const proposalDialog = page.getByRole('dialog', { name: '登録案の詳細', exact: true });
      const details = proposalDialog.getByText('End of the previous model', { exact: false });
      expect(await details.textContent()).toBe(revisionDetails);
      expect(await details.evaluate((element: { scrollWidth: number; clientWidth: number }) => element.scrollWidth <= element.clientWidth)).toBe(true);
      await proposalDialog.getByRole('button', { name: 'Quintで検証', exact: true }).waitFor();
      expect(await proposalDialog.getByRole('group', { name: '追跡用 Issue', exact: true }).count()).toBe(0);
      const approval = proposalDialog.getByRole('button', { name: '書き直しを承認する', exact: true });
      const submitted = page.waitForRequest((request) => request.url().endsWith('/api/director/commands') && request.method() === 'POST');
      await approval.click();
      expect((await submitted).postDataJSON()).toEqual({ kind: 'proposal', target: 'director',
        proposalId: proposal.proposalId, revision: proposal.revision, approve: true,
        clientOperationId: expect.stringMatching(/^[a-f0-9-]{36}$/u) });
      await proposalDialog.getByRole('status').filter({ hasText: '処理結果を確認しています。' }).waitFor();
      await page.clock.runFor(4_001);
      await proposalDialog.waitFor({ state: 'hidden' });
      await proposalChoice.waitFor({ state: 'detached' });
      await goalsButton.and(page.locator(':focus')).waitFor();
    } finally {
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('creates a proposal in the selected Manager conversation and preserves its comment across conversation switches', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-manager-proposal-'));
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      server = await createWebUiServer({ globalConfigDirectory: directory,
        launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage({ viewport: { width: 1280, height: 800 } });
      openedPage = page;
      page.setDefaultTimeout(10_000);
      const first = { id: `manager-${'a'.repeat(64)}`, name: 'CSV team', repositories: [{ id: 'csv', name: 'CSV' }] };
      const second = { id: `manager-${'b'.repeat(64)}`, name: 'Other team', repositories: [{ id: 'other', name: 'Other' }] };
      let proposal: Proposal = { proposalId: randomUUID(), revision: 1, repository: 'CSV', title: 'Agreed CSV export',
        objective: 'Export only the columns discussed with CSV team', acceptanceCriteria: ['Download CSV'], outOfScope: [], constraints: [] };
      let created = false;
      const commands: Array<Record<string, unknown>> = [];
      await page.route(/\/api\/director\/state(?:\?|$)/u, (route) => {
        const { searchParams } = new URL(route.request().url());
        const target = searchParams.get('target');
        const state: DashboardState = {
          webOperationIds: true,
          inventory: { managers: [first, second], goals: [], inquiries: [], running: false, incomplete: false },
          ...(searchParams.get('goals') === '1' ? {
            managerProposals: {
              incomplete: false,
              proposals: created ? [{
                target: first.id, proposalId: proposal.proposalId, revision: proposal.revision,
                repository: proposal.repository, title: proposal.title,
              }] : [],
            },
          } : {}),
          conversation: target === null ? undefined : { messages: [], next: null, running: false, incomplete: false,
            proposalDiscussion: true, quintProposalVerification: true, proposals: created && target === first.id ? [proposal] : [] },
        };
        return route.fulfill({ json: state });
      });
      await page.route('**/api/director/workers', (route) => route.fulfill({ json: { workers: [] } }));
      await page.route('**/api/director/commands', (route) => {
        const command: Record<string, unknown> = route.request().postDataJSON();
        commands.push(command);
        if (commands.length === 1) return route.abort('connectionreset');
        if (command.kind === 'message') {
          proposal = { ...proposal, revision: 2, objective: 'Export only selected CSV columns' };
        } else if (command.kind === 'proposal') {
          if (command.approve === true) {
            proposal = { ...proposal, revision: 3 };
            return route.fulfill({ status: 409, json: { error: '登録案が変更されました。' } });
          }
          created = false;
          return route.fulfill({ status: 202, json: { target: first.id, operationId: randomUUID(), eventId: randomUUID(), status: 'pending' } });
        }
        created = true;
        return route.fulfill({ status: 202, json: { operationId: randomUUID() } });
      });
      await page.route(/\/api\/director\/operation\?/u, (route) => route.fulfill({ json: { status: 'completed' } }));
      await page.goto(origin);
      await page.getByRole('button', { name: 'Manager | CSV team', exact: true }).click();
      await page.getByRole('heading', { name: 'Manager | CSV team', exact: true }).waitFor();
      const create = page.locator('#composer').getByRole('button', { name: 'ゴール案を作成', exact: true });
      await create.click();
      const dialog = page.getByRole('dialog', { name: 'ゴール案を作成', exact: true });
      await dialog.getByRole('radio', { name: '1件作る', exact: true }).check();
      const comment = dialog.getByRole('textbox', { name: '補足コメント', exact: true });
      const placeholder = await comment.getAttribute('placeholder');
      if (placeholder !== null) expect(placeholder).not.toContain('Issue ごと');
      await comment.fill('Only the CSV columns agreed in this conversation');
      await dialog.getByRole('button', { name: 'キャンセル', exact: true }).click();
      expect(commands).toEqual([]);
      await page.getByRole('button', { name: 'Manager | Other team', exact: true }).click();
      await page.getByRole('heading', { name: 'Manager | Other team', exact: true }).waitFor();
      await create.click();
      expect(await comment.inputValue()).toBe('');
      await dialog.getByRole('button', { name: 'キャンセル', exact: true }).click();
      await page.getByRole('button', { name: 'Manager | CSV team', exact: true }).click();
      await page.getByRole('heading', { name: 'Manager | CSV team', exact: true }).waitFor();
      await create.click();
      expect(await comment.inputValue()).toBe('Only the CSV columns agreed in this conversation');
      await dialog.getByRole('button', { name: '作成を依頼', exact: true }).click();
      await vi.waitFor(() => expect(commands).toEqual([{
        kind: 'create-proposal', target: first.id, mode: 'single', comment: 'Only the CSV columns agreed in this conversation',
        clientOperationId: expect.any(String),
      }]));
      await dialog.getByRole('button', { name: '同じ作成依頼を再試行', exact: true }).waitFor();
      await comment.fill('Keep this edited comment after retry');
      await dialog.getByRole('button', { name: '閉じる', exact: true }).click();
      await page.getByRole('button', { name: 'Manager | Other team', exact: true }).click();
      await page.getByRole('heading', { name: 'Manager | Other team', exact: true }).waitFor();
      await create.click();
      expect(await comment.inputValue()).toBe('');
      expect(await dialog.getByRole('button', { name: '同じ作成依頼を再試行', exact: true }).count()).toBe(0);
      await dialog.getByRole('button', { name: 'キャンセル', exact: true }).click();
      await page.getByRole('button', { name: 'Manager | CSV team', exact: true }).click();
      await page.getByRole('heading', { name: 'Manager | CSV team', exact: true }).waitFor();
      await create.click();
      expect(await comment.inputValue()).toBe('Keep this edited comment after retry');
      await dialog.getByRole('button', { name: '同じ作成依頼を再試行', exact: true }).click();
      await vi.waitFor(() => expect(commands).toEqual([commands[0], commands[0]]));
      await vi.waitFor(async () => expect(await dialog.getByRole('button', { name: '作成を依頼', exact: true }).isEnabled()).toBe(true));
      expect(await comment.inputValue()).toBe('Keep this edited comment after retry');
      await dialog.getByRole('button', { name: 'キャンセル', exact: true }).click();
      await dialog.waitFor({ state: 'hidden' });
      await page.locator('html').dispatchEvent('visibilitychange', { bubbles: true });
      await page.getByRole('button', { name: 'Goals', exact: true }).click();
      const choice = page.locator('#sidebar-goals').getByTitle(proposal.title!, { exact: true });
      await choice.click();
      const detail = page.getByRole('dialog', { name: '登録案の詳細', exact: true });
      await detail.getByText(proposal.objective, { exact: true }).waitFor();
      expect(commands).toHaveLength(2);
      await detail.getByRole('button', { name: 'Managerと相談', exact: true }).click();
      await page.getByRole('textbox', { name: 'メッセージ', exact: true }).fill('Limit the proposal to selected columns');
      await page.getByRole('button', { name: '送信', exact: true }).click();
      await vi.waitFor(() => expect(commands).toHaveLength(3));
      expect(commands[2]).toMatchObject({ target: first.id, proposalReference: { proposalId: proposal.proposalId, revision: 1 } });
      await page.getByRole('button', { name: '最新の版を添付', exact: true }).waitFor();
      await choice.click();
      await detail.getByText('Export only selected CSV columns', { exact: true }).waitFor();
      await detail.getByRole('button', { name: '承認', exact: true }).click();
      await detail.getByRole('status').filter({ hasText: '登録案が変更されました。' }).waitFor();
      expect(commands[3]).toMatchObject({ kind: 'proposal', target: first.id, proposalId: proposal.proposalId, revision: 2, approve: true });
      await detail.getByText('3', { exact: true }).waitFor();
      await detail.getByRole('button', { name: '見送る', exact: true }).click();
      await vi.waitFor(() => expect(commands).toHaveLength(5));
      expect(commands[4]).toMatchObject({ target: first.id, proposalId: proposal.proposalId, revision: 3, approve: false });
      await choice.waitFor({ state: 'detached' });
    } finally {
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('retries a single Director proposal with its original mode and comment and displays the saved operation', async () => {
    const globalConfigDirectory = mkdtempSync(join(tmpdir(), 'takt-browser-unconfirmed-'));
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    let releaseCreation!: () => void;
    const waitingCreation = new Promise<void>((resolve) => { releaseCreation = resolve; });
    try {
      server = await createWebUiServer({ globalConfigDirectory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage({ viewport: { width: 360, height: 760 }, isMobile: true, hasTouch: true });
      openedPage = page;
      page.setDefaultTimeout(10_000);
      await pauseBrowserClock(page);
      const inquiry = { id: 'c'.repeat(64), kind: 'question' as const, body: 'A question that will leave Inbox' };
      const proposal = {
        proposalId: randomUUID(), revision: 1, repository: 'repo', title: 'Created from the button', objective: 'Proposal body',
        acceptanceCriteria: [], constraints: [], outOfScope: [],
      };
      const answerReceipt = { target: 'director', operationId: randomUUID(), eventId: randomUUID(), status: 'pending' };
      let inquiryVisible = true;
      let proposalCreated = false;
      let createId: string | undefined;
      let creationAttempts = 0;
      const creationOperationId = randomUUID();
      const comment = '音声入力の件';
      const operationLabel = 'ゴール案の作成（1件）';
      const creationEntry = { id: creationOperationId, role: 'user' as const, sequence: 40, text: comment,
        goalProposalRequest: { mode: 'single' as const, comment } };
      const ordinaryEntry = { id: randomUUID(), role: 'user' as const, sequence: 41, text: operationLabel };
      let answerId: string | undefined;
      let messageId: string | undefined;
      let messageAttempts = 0;
      let acceptedMessages = 0;
      let messageChecks = 0;
      let commands = 0;
      let legacy = false;
      let legacySends = 0;
      let stateUnavailable = false;
      let creationChecks = 0;
      let answerChecks = 0;
      await page.route(/\/api\/director\/state(?:\?|$)/u, (route) => {
        if (stateUnavailable) return route.fulfill({ status: 503, json: { error: 'Dashboard read failed' } });
        const url = new URL(route.request().url());
        const older = url.searchParams.has('beforeSequence');
        const state: DashboardState = {
          ...(legacy ? {} : { webOperationIds: true }),
          inventory: { managers: [], goals: [], inquiries: inquiryVisible ? [inquiry] : [], running: false, incomplete: false },
          conversation: url.searchParams.get('target') === null ? undefined : {
            messages: older ? [{ id: 'older', role: 'assistant', sequence: 20, text: 'Older message' }]
              : [...Array.from({ length: 10 }, (_, index) => ({ id: `latest-${index}`, role: 'assistant' as const,
                sequence: 30 + index, text: `Recent message ${index}` })),
                ...(proposalCreated ? [creationEntry, ordinaryEntry] : [])],
            next: older ? null : { sequence: 30, reply: true }, running: false, incomplete: false,
            proposals: proposalCreated ? [proposal] : [], proposalDecisionsUnavailable: legacy ? true : undefined,
          },
        };
        return route.fulfill({ json: state });
      });
      await page.route('**/api/director/commands', async (route) => {
        commands++;
        const command = route.request().postDataJSON();
        if (legacy) {
          expect(command).toEqual({ kind: 'message', target: 'director', text: 'A new unsent draft' });
          if (++legacySends === 1) return route.abort('connectionreset');
          return route.fulfill({ status: 202, json: { operationId: randomUUID() } });
        }
        expect(command.clientOperationId).toMatch(/^[a-f0-9-]{36}$/u);
        if (command.kind === 'create-proposal') {
          createId ??= command.clientOperationId;
          expect(command).toEqual({ kind: 'create-proposal', mode: 'single', comment, clientOperationId: createId });
          if (++creationAttempts === 2) return route.abort('connectionreset');
          // Leave the response open until the browser's own deadline has passed.
          await waitingCreation;
          return;
        } else if (command.kind === 'message') {
          messageId ??= command.clientOperationId;
          expect(command).toEqual({ kind: 'message', target: 'director', text: 'Unsent Director draft', clientOperationId: messageId });
          if (++messageAttempts === 2) {
            acceptedMessages++;
            return route.fulfill({ status: 202, json: { operationId: randomUUID() } });
          }
        } else {
          expect(command).toEqual({ kind: 'inquiry', inquiry: inquiry.id, text: 'Keep this answer', clientOperationId: command.clientOperationId });
          answerId = command.clientOperationId;
          inquiryVisible = false;
        }
        await route.abort('connectionreset');
      });
      await page.route(/\/api\/director\/acceptance\?/u, (route) => {
        const params = new URL(route.request().url()).searchParams;
        expect(route.request().method()).toBe('GET');
        if (params.get('id') === createId && params.get('target') === 'director') {
          creationChecks++;
          if (creationChecks === 1) return route.fulfill({ json: { status: 'unconfirmed' } });
          proposalCreated = true;
          return route.fulfill({ json: { status: 'accepted', receipt: { operationId: creationOperationId } } });
        }
        if (params.get('id') === messageId && params.get('target') === 'director') {
          messageChecks++;
          return route.fulfill({ json: { status: 'unconfirmed' } });
        }
        expect(params.get('id')).toBe(answerId);
        expect(params.get('target')).toBeNull();
        answerChecks++;
        return route.fulfill({ json: { status: 'accepted', receipt: answerReceipt } });
      });
      await page.route(/\/api\/director\/operation\?/u, (route) => {
        const params = new URL(route.request().url()).searchParams;
        expect(Object.fromEntries(params)).toEqual({ id: answerReceipt.operationId, target: answerReceipt.target, eventId: answerReceipt.eventId });
        return route.fulfill({ json: { status: 'completed' } });
      });

      await page.goto(origin);
      const nav = page.getByRole('navigation', { name: '画面の切り替え' });
      const chat = nav.getByRole('button', { name: 'Chat', exact: true });
      expect(await chat.getAttribute('aria-current')).toBe('page');
      const goalsList = page.getByRole('button', { name: 'Goals', exact: true });
      const inboxNavigation = page.getByRole('button', { name: /^Inbox を/u });
      await inboxNavigation.getByText('1', { exact: true }).waitFor();
      for (const label of ['Chat', 'Board', 'Agents']) {
        expect(await nav.getByRole('button', { name: label, exact: true }).locator('svg[aria-hidden="true"]').count()).toBe(1);
      }
      for (const width of [320, 328, 360, 375, 381, 390, 421]) {
        await page.setViewportSize({ width, height: 760 });
        expect(await page.locator('html').evaluate((element) => 'scrollWidth' in element ? element.scrollWidth : null)).toBe(width);
        const goalsBox = (await goalsList.boundingBox())!;
        const inboxBox = (await inboxNavigation.boundingBox())!;
        expect(goalsBox.x + goalsBox.width).toBeLessThanOrEqual(width);
        expect(inboxBox.x + inboxBox.width).toBeLessThanOrEqual(width);
        expect(goalsBox.height).toBeGreaterThan(goalsBox.width);
        expect(inboxBox.y).toBeGreaterThanOrEqual(goalsBox.y + goalsBox.height);
        expect(Math.min(goalsBox.width, goalsBox.height, inboxBox.width, inboxBox.height)).toBeGreaterThanOrEqual(44);
      }
      await page.setViewportSize({ width: 320, height: 760 });
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await goalsList.click();
      const sidebarGoals = page.getByRole('region', { name: 'Goals', exact: true });
      await sidebarGoals.waitFor();
      await page.keyboard.press('Escape');
      await sidebarGoals.waitFor({ state: 'hidden' });
      await goalsList.and(page.locator(':focus')).waitFor();
      await nav.getByRole('button', { name: 'Board' }).click();
      expect(await goalsList.isVisible()).toBe(true);
      expect(await inboxNavigation.isVisible()).toBe(true);
      expect(await chat.getAttribute('aria-current')).toBeNull();
      expect(await page.getByRole('button', { name: 'ゴール案を作成' }).count()).toBe(0);
      await chat.click();
      expect(await chat.getAttribute('aria-current')).toBe('page');
      const heading = page.getByRole('heading', { level: 1, name: 'Director', exact: true });
      expect(await heading.isVisible()).toBe(true);
      await page.locator('#conversation-title:focus').waitFor();
      await page.getByRole('button', { name: 'Goals', exact: true }).focus();
      const composer = page.getByRole('textbox', { name: 'メッセージ' });
      await composer.fill('Unsent Director draft');
      const log = page.getByRole('log', { name: '会話ログ' });
      await log.getByText('Recent message 0', { exact: true }).waitFor();
      await log.press('Home');
      const older = log.getByText('Older message', { exact: true });
      await older.waitFor();
      expect(await page.locator('#conversation #proposal').count()).toBe(0);
      const create = page.locator('#composer').getByRole('button', { name: 'ゴール案を作成', exact: true, includeHidden: true });
      const sendButton = page.locator('#composer').getByRole('button', { name: '送信', exact: true });
      const createBox = (await create.boundingBox())!;
      const sendBox = (await sendButton.boundingBox())!;
      expect(createBox.y).toBeCloseTo(sendBox.y, 0);
      expect(createBox.x + createBox.width).toBeLessThan(sendBox.x);
      expect(await create.getAttribute('type')).toBe('button');
      const proposalDialog = page.getByRole('dialog', { name: 'ゴール案を作成', exact: true });
      const check = proposalDialog.getByRole('button', { name: '作成依頼の受付を確認' });
      await create.press('Enter');
      const commentInput = proposalDialog.getByRole('textbox', { name: '補足コメント', exact: true });
      await commentInput.and(page.locator(':focus')).waitFor();
      expect(await page.locator('#message').inputValue()).toBe('Unsent Director draft');
      await page.locator('#message').focus();
      await commentInput.and(page.locator(':focus')).waitFor();
      await commentInput.fill(comment);
      await commentInput.press('Escape');
      await proposalDialog.waitFor({ state: 'hidden' });
      await create.and(page.locator(':focus')).waitFor();
      expect(commands).toBe(0);
      expect(await composer.inputValue()).toBe('Unsent Director draft');

      await create.click();
      await commentInput.and(page.locator(':focus')).waitFor();
      stateUnavailable = true;
      await page.clock.runFor(4000);
      await vi.waitFor(async () => expect(await create.isDisabled()).toBe(true));
      await commentInput.press('Escape');
      await composer.and(page.locator(':focus')).waitFor();
      expect(commands).toBe(0);
      expect(await composer.inputValue()).toBe('Unsent Director draft');

      stateUnavailable = false;
      await page.clock.runFor(4000);
      await create.click();
      expect(await commentInput.inputValue()).toBe(comment);
      const request = proposalDialog.getByRole('button', { name: '作成を依頼', exact: true });
      await proposalDialog.getByText('1件作る', { exact: true }).click();
      await commentInput.fill('');
      await commentInput.fill(comment);
      const creationRequest = page.waitForRequest((request) => request.method() === 'POST' && request.url().endsWith('/api/director/commands'));
      await request.click();
      expect((await creationRequest).postDataJSON()).toMatchObject({ kind: 'create-proposal', mode: 'single', comment });
      const creating = proposalDialog.getByRole('status').filter({ hasText: '送信中' });
      await creating.waitFor();
      await page.clock.fastForward(59_999);
      expect(await creating.isVisible()).toBe(true);
      await page.clock.runFor(1);
      await check.waitFor();
      await proposalDialog.getByRole('button', { name: '閉じる', exact: true }).click();
      await create.click();
      await check.waitFor();
      const editedComment = 'Include one proposal for every repository';
      await commentInput.fill(editedComment);
      const pendingProposal = proposalDialog.getByText('確認する依頼の補足 ' + comment, { exact: true });
      await pendingProposal.waitFor();
      expect(await commentInput.inputValue()).toBe(editedComment);
      expect(await request.isDisabled()).toBe(true);
      await check.click();
      await check.waitFor();
      expect(await request.isDisabled()).toBe(true);
      expect(commands).toBe(1);
      const retryCreation = proposalDialog.getByRole('button', { name: '同じ作成依頼を再試行', exact: true });
      const retried = page.waitForRequest((request) => request.method() === 'POST' && request.postDataJSON().kind === 'create-proposal');
      await retryCreation.click();
      const retriedRequest = await retried;
      expect(retriedRequest.postDataJSON()).toEqual({ kind: 'create-proposal', mode: 'single', comment, clientOperationId: createId });
      await check.waitFor();
      await pendingProposal.waitFor();
      expect(await commentInput.inputValue()).toBe(editedComment);
      expect(creationAttempts).toBe(2);
      await check.click();
      await pendingProposal.waitFor({ state: 'hidden' });
      expect(await commentInput.inputValue()).toBe(editedComment);
      await commentInput.press('Escape');
      const operationEntry = log.locator(`article[data-message-key="${creationEntry.id}:user"]`);
      const normalEntry = log.locator(`article[data-message-key="${ordinaryEntry.id}:user"]`);
      await operationEntry.getByText(operationLabel, { exact: true }).waitFor();
      await operationEntry.getByText(comment, { exact: true }).waitFor();
      expect(await operationEntry.innerText()).not.toMatch(/\/?make-goals?\b/u);
      expect(await operationEntry.getByText('あなた', { exact: true }).count()).toBe(0);
      await normalEntry.getByText('あなた', { exact: true }).waitFor();
      const appearance = (entry: Locator) => entry.evaluate((element) => {
        const browser = globalThis as unknown as {
          getComputedStyle(node: unknown): Record<'backgroundColor' | 'borderRadius' | 'borderColor' | 'justifySelf', string>;
        };
        const style = browser.getComputedStyle(element);
        return [style.backgroundColor, style.borderRadius, style.borderColor, style.justifySelf];
      });
      expect(await appearance(operationEntry)).not.toEqual(await appearance(normalEntry));
      expect(await sidebarGoals.isVisible()).toBe(false);
      await goalsList.click();
      await sidebarGoals.getByRole('button', { name: /Created from the button/u }).waitFor();
      await page.keyboard.press('Escape');
      await goalsList.and(page.locator(':focus')).waitFor();
      expect(await operationEntry.getByText(operationLabel, { exact: true }).isVisible()).toBe(true);
      expect(await composer.inputValue()).toBe('Unsent Director draft');

      await page.getByRole('button', { name: '送信', exact: true }).click();
      const verifySend = page.getByRole('button', { name: '送信の受付を確認' });
      await verifySend.click();
      const retrySend = page.getByRole('button', { name: '同じ送信を再試行' });
      await retrySend.waitFor();
      expect(messageChecks).toBe(1);
      expect(messageAttempts).toBe(1);
      await composer.fill('A new unsent draft');
      await retrySend.click();
      await retrySend.waitFor({ state: 'hidden' });
      await page.getByRole('log', { name: '会話ログ' }).getByText('Recent message 0', { exact: true }).waitFor();
      expect(await composer.inputValue()).toBe('A new unsent draft');
      expect(acceptedMessages).toBe(1);

      await page.getByRole('button', { name: /^Inbox を/u }).click();
      const inbox = page.getByRole('region', { name: 'Inbox', exact: true });
      const inquiryCard = inbox.getByTitle(inquiry.body, { exact: true });
      const inquiryDetail = page.getByRole('dialog', { name: '質問', exact: true });
      await inquiryCard.click();
      await inquiryDetail.getByRole('textbox').fill('Keep this answer');
      await inquiryDetail.getByRole('button', { name: '回答を送信' }).click();
      await inquiryDetail.getByText('送信の受付を確認できませんでした。', { exact: true }).waitFor();
      await page.keyboard.press('Escape');
      await page.clock.runFor(4000);
      await inquiryCard.waitFor({ state: 'hidden' });
      await inbox.getByRole('button', { name: '結果を確認' }).click();
      await inbox.getByText(/回答が保存されました。/u).waitFor();
      stateUnavailable = true;
      await page.clock.runFor(4000);
      await inbox.getByRole('status').filter({ hasText: 'Dashboard read failed' }).waitFor();
      expect(await inbox.getByText('回答待ちの問い合わせはありません。').count()).toBe(0);
      expect(creationChecks).toBe(2);
      expect(answerChecks).toBe(1);
      expect(commands).toBe(5);

      stateUnavailable = false;
      legacy = true;
      await page.keyboard.press('Escape');
      await inbox.waitFor({ state: 'hidden' });
      const send = page.getByRole('button', { name: '送信', exact: true });
      await send.click();
      const release = page.getByRole('button', { name: '確認待ちを解除', exact: true });
      await release.waitFor();
      expect(await composer.inputValue()).toBe('A new unsent draft');
      expect(await verifySend.count()).toBe(0);
      expect(await retrySend.count()).toBe(0);
      expect(await send.isDisabled()).toBe(true);
      page.once('dialog', (dialog) => { void dialog.accept(); });
      await release.click();
      expect(legacySends).toBe(1);
      expect(await composer.inputValue()).toBe('A new unsent draft');
      const newSend = page.waitForResponse((response) => response.url().endsWith('/api/director/commands') && response.status() === 202);
      await send.click();
      await newSend;
      expect(legacySends).toBe(2);
      await goalsList.click();
      await sidebarGoals.getByRole('button', { name: /Created from the button/u }).click();
      const selected = page.getByRole('dialog', { name: '登録案の詳細', exact: true });
      await selected.getByText('接続中の daemon では Web から登録案を変更できません。', { exact: true }).waitFor();
    } finally {
      releaseCreation();
      await closeBrowserFixture(openedPage, server);
      rmSync(globalConfigDirectory, { recursive: true, force: true });
    }
  });

  for (const { name, text, operation, goalProposalRequest } of [
    { name: 'single proposal', text: '/make-goal 音声入力の件', operation: 'ゴール案の作成（1件）', goalProposalRequest: { mode: 'single', comment: '音声入力の件' } },
    { name: 'batch proposal', text: '/make-goals 1 Issue に1案', operation: 'ゴール案の作成（まとめて）', goalProposalRequest: { mode: 'batch', comment: '1 Issue に1案' } },
    { name: 'quoted message', text: '> /make-goal 音声入力の件' },
    { name: 'multiline message', text: '/make-goals\n1 Issue に1案' },
  ] as const) {
    browserRegressionTest(`shows an image-backed ${name} before and after reloading Director`, async () => {
      const directory = mkdtempSync(join(tmpdir(), 'takt-browser-proposal-image-'));
      const earlier = goalProposalRequest?.mode === 'batch'
        ? [{ id: randomUUID(), sequence: 1, role: 'user' as const, text: 'Earlier attachment\n\n[Image #1]' }] : [];
      const image = earlier.length === 0 ? '[Image #1]' : '[Image #2]';
      let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
      let openedPage: Page | undefined;
      try {
        server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
        const origin = await listenWebUiServer(server, 0);
        const page = await openBrowserPage();
        openedPage = page;
        page.setDefaultTimeout(10_000);
        const operationId = randomUUID();
        const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a2ioAAAAASUVORK5CYII=';
        let entry: HistoryEntry | undefined;
        await page.route(/\/api\/director\/state(?:\?|$)/u, (route) => {
          const state: DashboardState = { webOperationIds: true,
            inventory: { managers: [], goals: [], inquiries: [], running: false, incomplete: false },
            conversation: { messages: entry === undefined ? earlier : [...earlier, entry], proposals: [], next: null, running: false, incomplete: false } };
          return route.fulfill({ json: state });
        });
        await page.route('**/api/director/image-message', (route) => {
          expect(route.request().postDataJSON()).toEqual({
            command: { kind: 'message', target: 'director', text, clientOperationId: expect.any(String) }, images: [png],
          });
          entry = { id: operationId, sequence: earlier.length + 1, role: 'user', text: operation === undefined ? text + '\n\n' + image : '',
            ...(goalProposalRequest === undefined ? {} : { goalProposalRequest, proposalImages: [image] }) };
          return route.fulfill({ status: 202, json: { operationId } });
        });

        await page.goto(origin);
        await page.getByRole('textbox', { name: 'メッセージ' }).fill(text);
        await page.evaluate(`(() => {
          const data = new DataTransfer();
          const bytes = Uint8Array.from(atob(${JSON.stringify(png)}), (value) => value.charCodeAt(0));
          data.items.add(new File([bytes], 'pasted.png', { type: 'image/png' }));
          document.querySelector('#message').dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
        })()`);
        await page.getByRole('img', { name: '貼り付けた画像 1', exact: true }).waitFor();
        await page.getByRole('button', { name: '送信', exact: true }).click();
        const row = page.getByRole('log').locator(`article[data-message-key="${operationId}:user"]`);
        async function expectHistoryEntry() {
          await row.waitFor();
          if (operation !== undefined) {
            expect(await row.getAttribute('data-goal-proposal')).toBe('');
            expect((await row.innerText()).split('\n').filter(Boolean)).toEqual([operation, goalProposalRequest?.comment, image]);
          } else {
            expect(await row.getAttribute('data-user')).toBe('');
            expect(await row.getAttribute('data-goal-proposal')).toBeNull();
            expect(await row.innerText()).toMatch(/\/make-goals?/u);
            expect(await row.innerText()).toContain('[Image #1]');
          }
        }
        await expectHistoryEntry();
        await page.reload();
        await expectHistoryEntry();
      } finally {
        await closeBrowserFixture(openedPage, server);
        rmSync(directory, { recursive: true, force: true });
      }
    });
  }

  browserRegressionTest.each([
    { audience: 'Director', selection: 'proposal', mode: 'single', retry: true },
    { audience: 'Director', selection: 'goal', mode: 'single', retry: true },
    { audience: 'Manager', selection: 'goal', mode: 'single', retry: false },
    { audience: 'Director', selection: 'proposal', mode: 'batch', retry: false },
  ] as const)('submits a $mode $audience creation from an attached $selection without a comment', async ({ audience, selection, mode, retry }) => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-attached-creation-'));
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let page: Page | undefined;
    try {
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      page = await openBrowserPage({ viewport: { width: 1280, height: 800 } });
      page.setDefaultTimeout(10_000);
      await page.addInitScript(() => localStorage.setItem('takt.ui.locale', 'ja'));
      const manager = { id: `manager-${'a'.repeat(64)}`, name: 'Reports', repositories: [{ id: 'repo', name: 'Reports' }] };
      const goal: Goal = { id: 'b'.repeat(64), goalId: randomUUID(), managerId: manager.id, repository: 'Reports',
        repositoryId: 'repo', title: 'Current delivery', objective: 'Deliver reports', lane: 'work', executionStatus: 'active' };
      const proposal: Proposal = { proposalId: randomUUID(), revision: 2, title: 'Saved delivery', repository: 'Reports',
        objective: 'Deliver daily reports', acceptanceCriteria: ['Reports are delivered'], outOfScope: [], constraints: [] };
      const selected = selection === 'goal' ? goal : proposal;
      const reference = selection === 'goal' ? { goal: goal.id }
        : { proposalReference: { proposalId: proposal.proposalId, revision: proposal.revision } };
      const goalProposalRequest = { mode };
      const operation: HistoryEntry = { id: randomUUID(), sequence: 1, role: 'user', text: '', goalProposalRequest };
      let currentProposal = proposal;
      let accepted = false;
      let attempts = 0;
      await page.route(/\/api\/director\/state(?:\?|$)/u, (route) => {
        const state: DashboardState = { webOperationIds: true,
          inventory: { managers: [manager], goals: [goal], inquiries: [], running: false, incomplete: false },
          conversation: { messages: accepted ? [operation] : [], proposals: [currentProposal], proposalDiscussion: true,
            next: null, running: false, incomplete: false } };
        return route.fulfill({ json: state });
      });
      await page.route('**/api/director/commands', (route) => {
        attempts++;
        if (retry && attempts === 1) return route.abort('connectionreset');
        accepted = true;
        return route.fulfill({ status: 202, json: { operationId: operation.id } });
      });

      await page.goto(origin);
      await page.getByRole('button', { name: 'Goals', exact: true }).click();
      await page.getByRole('region', { name: 'Goals', exact: true }).getByTitle(selected.title!, { exact: true }).click();
      await page.getByRole('dialog', { name: selection === 'goal' ? 'ゴールの詳細' : '登録案の詳細', exact: true })
        .getByRole('button', { name: `${audience}と相談`, exact: true }).click();
      await page.locator('#composer').getByRole('button', { name: 'ゴール案を作成', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'ゴール案を作成', exact: true });
      await dialog.getByRole('radio', { name: mode === 'single' ? '1件作る' : 'まとめて新規作成', exact: true }).check();
      const request = page.waitForRequest((input) => input.method() === 'POST' && input.url().endsWith('/api/director/commands'));
      await dialog.getByRole('button', { name: '作成を依頼', exact: true }).click();
      const command = (await request).postDataJSON();
      expect(command).toMatchObject({ kind: 'create-proposal', ...goalProposalRequest, clientOperationId: expect.any(String),
        ...(audience === 'Manager' ? { target: manager.id } : {}),
        ...(mode === 'single' ? reference : {}) });
      if (mode === 'batch') {
        expect(command).not.toHaveProperty('goal');
        expect(command).not.toHaveProperty('proposalReference');
      }
      expect(command).not.toHaveProperty('comment');

      if (retry) {
        const retryButton = dialog.getByRole('button', { name: '同じ作成依頼を再試行', exact: true });
        await retryButton.waitFor();
        if (selection === 'proposal') {
          currentProposal = { ...proposal, revision: proposal.revision + 1 };
          await page.locator('html').dispatchEvent('visibilitychange', { bubbles: true });
          await page.locator('#composer .attachment-status').getByRole('status')
            .filter({ hasText: '登録案が更新されました。' }).waitFor({ state: 'attached' });
        }
        const retryRequest = page.waitForRequest((input) => input.method() === 'POST' && input.url().endsWith('/api/director/commands'));
        await retryButton.click();
        expect((await retryRequest).postDataJSON()).toEqual(command);
      }

      const row = page.getByRole('log').locator(`article[data-message-key="${operation.id}:user"]`);
      const heading = mode === 'single' ? 'ゴール案の作成（1件）' : 'ゴール案の作成（まとめて）';
      for (const reload of [false, true]) {
        if (reload) await page.reload();
        await row.getByText(heading, { exact: true }).waitFor();
        expect(await row.getAttribute('data-goal-proposal')).toBe('');
        expect((await row.innerText()).split('\n').filter(Boolean)).toEqual([heading]);
      }
      expect(attempts).toBe(retry ? 2 : 1);
    } finally {
      await closeBrowserFixture(page, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest.each([
    ['Goals', 'Director'], ['Board', 'Director'], ['Board', 'Manager'], ['Notice banner', 'Director'],
    ['Proposal', 'Director'], ['Proposal', 'Manager'],
  ] as const)('shows attached proposal commands from %s in the %s history before and after reloading', async (surface, audience) => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-scoped-proposal-'));
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage({ viewport: { width: 1280, height: 800 } });
      openedPage = page;
      page.setDefaultTimeout(10_000);
      await page.addInitScript(() => {
        if (localStorage.getItem('takt.ui.locale') === null) localStorage.setItem('takt.ui.locale', 'ja');
      });
      const manager = { id: `manager-${'a'.repeat(64)}`, name: 'Articles', repositories: [{ id: 'repo', name: 'Project' }] };
      const target = audience === 'Director' ? 'director' : manager.id;
      const goal: Goal = { id: 'b'.repeat(64), goalId: randomUUID(), managerId: manager.id, repository: 'Project',
        repositoryId: 'repo', title: 'Article list', objective: 'List published articles', lane: 'work', executionStatus: 'active' };
      const notice: PreparedNotice = { id: 'prepared-pr-' + 'c'.repeat(64), heading: '仕上げ完了 · Project · PR #9',
        recordedAt: '2026-12-09T00:00:00Z', detail: 'Checks passed',
        pullRequest: { url: 'https://github.com/example/project/pull/9', number: 9 } };
      const proposal: Proposal = { proposalId: randomUUID(), revision: 2, repository: 'Project', title: 'Export articles',
        objective: 'Export published articles', acceptanceCriteria: ['Published articles are included'], outOfScope: [], constraints: [] };
      const noticeBanner = surface === 'Notice banner';
      const savedProposal = surface === 'Proposal';
      const reference = noticeBanner ? { preparedNotice: notice.id }
        : savedProposal ? { proposalReference: { proposalId: proposal.proposalId, revision: proposal.revision } }
          : { goal: goal.id };
      const attachment = noticeBanner ? { kind: 'notice' as const, id: notice.id, title: notice.heading }
        : savedProposal ? { kind: 'proposal' as const, id: proposal.proposalId, revision: proposal.revision, title: proposal.title }
          : { kind: 'goal' as const, id: goal.id, title: 'Article list' };
      const single = { mode: 'single', ja: 'ゴール案の作成（1件）', en: 'Goal proposal creation (one)' } as const;
      const batch = { mode: 'batch', ja: 'ゴール案の作成（まとめて）', en: 'Goal proposal creation (batch)' } as const;
      const inputs = [
        { text: '/make-goal', operation: single },
        { text: '/make-goal Revise the columns', operation: single, comment: 'Revise the columns' },
        { text: '/make-goals', operation: batch },
        { text: '/make-goals One draft per issue', operation: batch, comment: 'One draft per issue' },
        { text: '> /make-goals One draft per issue' },
      ];
      const messages: HistoryEntry[] = [];
      let preparedNotices: PreparedNotice[] = [];
      await page.route(/\/api\/director\/state(?:\?|$)/u, (route) => {
        const params = new URL(route.request().url()).searchParams;
        const selected = params.get('target');
        const state: DashboardState = { webOperationIds: true, preparedNotices,
          inventory: { managers: [manager], goals: [goal], inquiries: [], running: false, incomplete: false },
          conversation: selected === null ? undefined : { messages: selected === target ? messages : [],
            proposals: savedProposal && selected === target ? [proposal] : [], proposalDiscussion: true,
            next: null, running: false, incomplete: false },
          ...(savedProposal && audience === 'Manager' && params.get('goals') === '1' ? {
            managerProposals: { incomplete: false, proposals: [{ target, proposalId: proposal.proposalId,
              revision: proposal.revision, repository: proposal.repository, title: proposal.title }] },
          } : {}),
        };
        return route.fulfill({ json: state });
      });
      await page.route('**/api/director/commands', (route) => {
        const operationId = randomUUID();
        const input = inputs[messages.length];
        if (input === undefined) throw new Error('Unexpected command');
        expect(route.request().postDataJSON()).toEqual({
          kind: 'message', target, text: input.text, ...reference, clientOperationId: expect.any(String),
        });
        const entry = { id: operationId, sequence: messages.length + 1, role: 'user' as const };
        messages.push(input.operation === undefined ? { ...entry, text: input.text, attachment }
          : { ...entry, text: '', goalProposalRequest: { mode: input.operation.mode,
            ...(input.comment === undefined ? {} : { comment: input.comment }) } });
        return route.fulfill({ status: 202, json: { operationId } });
      });

      await page.goto(origin);
      if (noticeBanner) {
        await page.getByRole('button', { name: 'Board', exact: true }).click();
        await page.locator('.goal-card-title').getByText('Article list', { exact: true }).waitFor();
        preparedNotices = [notice];
        await page.locator('html').dispatchEvent('visibilitychange', { bubbles: true });
        await page.getByRole('button', { name: notice.heading, exact: true }).click();
        await page.getByRole('dialog', { name: notice.heading, exact: true }).getByRole('button', { name: 'Directorに相談', exact: true }).click();
      } else if (savedProposal) {
        await page.getByRole('button', { name: 'Goals', exact: true }).click();
        await page.getByRole('region', { name: 'Goals', exact: true }).getByTitle(proposal.title, { exact: true }).click();
        await page.getByRole('dialog', { name: '登録案の詳細', exact: true })
          .getByRole('button', { name: `${audience}と相談`, exact: true }).click();
      } else {
        await page.getByRole('button', { name: surface, exact: true }).click();
        const panel = page.getByRole('region', { name: surface, exact: true });
        if (surface === 'Goals') await panel.getByTitle('Article list', { exact: true }).click();
        else await panel.getByRole('button').filter({ has: page.locator('.goal-card-title').getByText('Article list', { exact: true }) }).click();
        const action = surface === 'Goals' ? `${audience}と相談` : `${audience}と会話`;
        await page.getByRole('dialog', { name: 'ゴールの詳細', exact: true }).getByRole('button', { name: action, exact: true }).click();
      }

      const log = page.getByRole('log', { name: '会話ログ' });
      const composer = page.getByRole('textbox', { name: 'メッセージ', exact: true });
      const send = page.getByRole('button', { name: '送信', exact: true });
      async function expectEntry(index: number, locale: 'ja' | 'en') {
        const input = inputs[index]!;
        const row = log.locator(`article[data-message-key="${messages[index]!.id}:user"]`);
        await row.waitFor();
        if (input.operation === undefined) {
          expect(await row.getAttribute('data-goal-proposal')).toBeNull();
          await row.getByText(input.text, { exact: true }).waitFor();
          await row.getByText(attachment.title, { exact: true }).waitFor();
        } else {
          expect(await row.getAttribute('data-goal-proposal')).toBe('');
          expect((await row.innerText()).split('\n').filter(Boolean))
            .toEqual(input.comment === undefined ? [input.operation[locale]] : [input.operation[locale], input.comment]);
        }
      }
      for (const [index, input] of inputs.entries()) {
        await composer.fill(input.text);
        await send.click();
        await vi.waitFor(() => expect(messages).toHaveLength(index + 1));
        await expectEntry(index, 'ja');
      }
      await page.reload();
      if (audience === 'Manager') await page.getByRole('button', { name: 'Manager | Articles', exact: true }).click();
      for (const index of inputs.keys()) await expectEntry(index, 'ja');
      await page.evaluate(() => localStorage.setItem('takt.ui.locale', 'en'));
      await page.reload();
      if (audience === 'Manager') await page.getByRole('button', { name: 'Manager | Articles', exact: true }).click();
      for (const index of inputs.keys()) await expectEntry(index, 'en');
    } finally {
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  async function withAttachedProposalComposer(audience: 'Director' | 'Manager', exercise: (fixture: {
    page: Page; target: string; proposalReference: { proposalId: string; revision: number };
    updateProposal: (change: 'updated' | 'removed') => Promise<void>;
  }) => Promise<void>) {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-attached-batch-'));
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage({ viewport: { width: 1280, height: 800 } });
      openedPage = page;
      page.setDefaultTimeout(10_000);
      await page.addInitScript(() => localStorage.setItem('takt.ui.locale', 'ja'));
      const manager = { id: `manager-${'a'.repeat(64)}`, name: 'Articles', repositories: [{ id: 'repo', name: 'Articles' }] };
      const target = audience === 'Director' ? 'director' : manager.id;
      const proposal: Proposal = { proposalId: randomUUID(), revision: 2, repository: 'Articles', title: 'Article list',
        objective: 'List published articles', acceptanceCriteria: ['Published posts are visible'], outOfScope: [], constraints: [] };
      const proposalReference = { proposalId: proposal.proposalId, revision: proposal.revision };
      let currentProposal: Proposal | undefined = proposal;
      await page.route(/\/api\/director\/state(?:\?|$)/u, (route) => {
        const { searchParams } = new URL(route.request().url());
        const selected = searchParams.get('target') ?? 'director';
        const state: DashboardState = { webOperationIds: true,
          inventory: { managers: [manager], goals: [], inquiries: [], running: false, incomplete: false },
          conversation: { messages: [], proposals: selected === target && currentProposal !== undefined ? [currentProposal] : [], next: null, running: false,
            incomplete: false, proposalDiscussion: true },
          ...(audience === 'Manager' && searchParams.get('goals') === '1' ? {
            managerProposals: { incomplete: false, proposals: currentProposal === undefined ? [] : [{
              target, proposalId: currentProposal.proposalId, revision: currentProposal.revision,
              repository: currentProposal.repository, title: currentProposal.title,
            }] },
          } : {}),
        };
        return route.fulfill({ json: state });
      });

      await page.goto(origin);
      await page.getByRole('button', { name: 'Goals', exact: true }).click();
      await page.locator('#sidebar-goals').getByTitle(proposal.title!, { exact: true }).click();
      const detail = page.getByRole('dialog', { name: '登録案の詳細', exact: true });
      await detail.getByText(proposal.objective, { exact: true }).waitFor();
      await detail.getByRole('button', { name: `${audience}と相談`, exact: true }).click();
      await page.getByRole('button', { name: `登録案 ${proposal.title} · 第${proposal.revision}版`, exact: true }).waitFor();

      async function updateProposal(change: 'updated' | 'removed') {
        currentProposal = change === 'removed' ? undefined : { ...proposal, revision: proposal.revision + 1 };
        await page.locator('html').dispatchEvent('visibilitychange', { bubbles: true });
        const status = page.locator('#composer .attachment-status');
        await status.getByRole('status').filter({ hasText: change === 'updated'
          ? '登録案が更新されました。' : '選択した登録案を取得できません。' }).waitFor();
      }
      await exercise({ page, target, proposalReference, updateProposal });
    } finally {
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  }

  const attachedProposalPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a2ioAAAAASUVORK5CYII=';

  browserRegressionTest('blocks single creation and sends an unscoped batch after the selected draft becomes stale', async () => {
    await withAttachedProposalComposer('Director', async ({ page, updateProposal }) => {
      const posts: unknown[] = [];
      await page.route('**/api/director/commands', (route) => {
        posts.push(route.request().postDataJSON());
        return route.fulfill({ status: 202, json: { operationId: randomUUID() } });
      });
      const open = page.locator('#composer').getByRole('button', { name: 'ゴール案を作成', exact: true });
      await open.waitFor();
      expect(await open.isEnabled()).toBe(true);
      await updateProposal('updated');
      await open.click();
      const dialog = page.getByRole('dialog', { name: 'ゴール案を作成', exact: true });
      const single = dialog.getByRole('radio', { name: '1件作る', exact: true });
      await single.check();
      const submit = dialog.getByRole('button', { name: '作成を依頼', exact: true });
      expect(await submit.isDisabled()).toBe(true);
      expect(posts).toEqual([]);

      await dialog.getByRole('radio', { name: 'まとめて新規作成', exact: true }).check();
      expect(await submit.isEnabled()).toBe(true);
      const response = page.waitForResponse((input) => input.url().endsWith('/api/director/commands') && input.status() === 202);
      await submit.click();
      await response;
      expect(posts).toEqual([{ kind: 'create-proposal', mode: 'batch', clientOperationId: expect.any(String) }]);
    });
  });

  async function pasteAttachedProposalImage(page: Page) {
    await page.evaluate(`(() => {
      const clipboardData = new DataTransfer();
      const bytes = Uint8Array.from(atob(${JSON.stringify(attachedProposalPng)}), (character) => character.charCodeAt(0));
      clipboardData.items.add(new File([bytes], 'pasted.png', { type: 'image/png' }));
      document.querySelector('#message').dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    })()`);
  }

  browserRegressionTest.each([
    ['Director', 'updated'], ['Director', 'removed'], ['Manager', 'updated'], ['Manager', 'removed'],
  ] as const)('sends explicit batch commands from %s after the attached proposal is %s', async (audience, change) => {
    await withAttachedProposalComposer(audience, async ({ page, target, proposalReference, updateProposal }) => {
      const posts: unknown[] = [];
      await page.route(/\/api\/director\/(?:commands|image-message)$/u, (route) => {
        posts.push(route.request().postDataJSON());
        return route.fulfill({ status: 202, json: { operationId: randomUUID() } });
      });
      const composer = page.getByRole('textbox', { name: 'メッセージ', exact: true });
      const send = page.getByRole('button', { name: '送信', exact: true });
      await updateProposal(change);
      for (const text of ['Discuss columns', '> /make-goals 1 Issue に1案', '`/make-goals`', '```\n/make-goals\n```',
        '~~~\n/make-goals\n~~~', '````\n```\n/make-goals\n```\n````', '```\n/make-goals', '/make-goals\n1 Issue に1案',
        '/make-goals-extra', '/make-goal Revise the columns']) {
        await composer.fill(text);
        expect(await send.isDisabled(), text).toBe(true);
        await composer.press('Enter');
      }
      expect(posts).toEqual([]);

      for (const { text, image } of [
        { text: '/make-goals', image: false },
        { text: '/make-goals 1 Issue に1案', image: true },
      ]) {
        await composer.fill(text);
        if (image) await pasteAttachedProposalImage(page);
        expect(await send.isEnabled(), text).toBe(true);
        const endpoint = image ? '/api/director/image-message' : '/api/director/commands';
        const accepted = page.waitForResponse((response) => response.url().endsWith(endpoint) && response.status() === 202);
        await (image ? composer.press('Enter') : send.click());
        const command = { kind: 'message', target, text, clientOperationId: expect.any(String) };
        expect((await accepted).request().postDataJSON()).toMatchObject(image ? { command, images: [attachedProposalPng] } : command);
        await vi.waitFor(async () => expect(await composer.inputValue()).toBe(''));
      }
      expect(posts).toHaveLength(2);

      if (change === 'updated') {
        await page.getByRole('button', { name: '最新の版を添付', exact: true }).click();
        const latestReference = { ...proposalReference, revision: proposalReference.revision + 1 };
        for (const text of ['Discuss columns', '/make-goal Revise the columns']) {
          await composer.fill(text);
          const accepted = page.waitForResponse((response) => response.url().endsWith('/api/director/commands') && response.status() === 202);
          await send.click();
          expect((await accepted).request().postDataJSON()).toEqual({
            kind: 'message', target, text, proposalReference: latestReference, clientOperationId: expect.any(String),
          });
          await vi.waitFor(async () => expect(await composer.inputValue()).toBe(''));
        }
        expect(posts).toHaveLength(4);
      }
    });
  });

  browserRegressionTest.each([
    ['updated', false], ['removed', false], ['updated', true], ['removed', true],
  ] as const)('retries the original Manager batch after the attached proposal is %s (image=%s)', async (change, image) => {
    await withAttachedProposalComposer('Manager', async ({ page, target, proposalReference, updateProposal }) => {
      const endpoint = image ? '/api/director/image-message' : '/api/director/commands';
      const text = image ? '/make-goals 1 Issue に1案' : '/make-goals';
      const posts: unknown[] = [];
      await page.route(`**${endpoint}`, (route) => {
        posts.push(route.request().postDataJSON());
        return posts.length === 1 ? route.fulfill({ status: 503, json: { error: 'Acceptance unavailable' } })
          : route.fulfill({ status: 202, json: { operationId: randomUUID() } });
      });
      const composer = page.getByRole('textbox', { name: 'メッセージ', exact: true });
      const inlineRetry = page.getByRole('button', { name: '同じ送信を再試行', exact: true });
      await composer.fill(text);
      if (image) await pasteAttachedProposalImage(page);
      await page.getByRole('button', { name: '送信', exact: true }).click();
      await inlineRetry.waitFor();
      const command = { kind: 'message', target, text, proposalReference, clientOperationId: expect.any(String) };
      expect(posts).toEqual([image ? { command, images: [attachedProposalPng] } : command]);
      await updateProposal(change);

      const otherScope = change === 'removed' && image;
      if (otherScope) {
        await page.getByRole('button', { name: '添付を外す', exact: true }).click();
        await page.getByText('受付を確認する送信 (1)', { exact: true }).click();
      }
      const editedDraft = otherScope ? 'Unsent draft in the current scope' : 'Unsent edit in the same scope';
      await composer.fill(editedDraft);
      const retry = otherScope ? page.getByRole('button', { name: / · 同じ送信を再試行$/u }) : inlineRetry;
      expect(await retry.count()).toBe(1);
      const accepted = page.waitForResponse((response) => response.url().endsWith(endpoint) && response.status() === 202);
      await retry.click();
      expect((await accepted).request().postDataJSON()).toEqual(posts[0]);
      expect(posts).toHaveLength(2);
      expect(await composer.inputValue()).toBe(editedDraft);
    });
  });

  browserRegressionTest.each(['> /make-goals 1 Issue に1案', '/make-goal Revise the columns'])(
    'keeps the Manager retry revision check for %j', async (text) => {
      await withAttachedProposalComposer('Manager', async ({ page, target, proposalReference, updateProposal }) => {
        const posts: unknown[] = [];
        await page.route('**/api/director/commands', (route) => {
          posts.push(route.request().postDataJSON());
          return route.fulfill({ status: 503, json: { error: 'Acceptance unavailable' } });
        });
        await page.getByRole('textbox', { name: 'メッセージ', exact: true }).fill(text);
        await page.getByRole('button', { name: '送信', exact: true }).click();
        const retry = page.getByRole('button', { name: '同じ送信を再試行', exact: true });
        await retry.waitFor();
        await updateProposal('updated');
        expect(await retry.count()).toBe(0);
        expect(posts).toEqual([{ kind: 'message', target, text, proposalReference, clientOperationId: expect.any(String) }]);
      });
    });

  browserRegressionTest('shows a restored single proposal operation separately from ordinary text in both Web locales', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-restored-proposal-'));
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage();
      openedPage = page;
      page.setDefaultTimeout(10_000);
      await page.addInitScript(() => {
        if (localStorage.getItem('takt.ui.locale') === null) localStorage.setItem('takt.ui.locale', 'ja');
      });
      const operation: HistoryEntry = { id: randomUUID(), sequence: 1, role: 'user', text: '', goalProposalRequest: { mode: 'single' } };
      const ordinary: HistoryEntry = { id: randomUUID(), sequence: 2, role: 'user', text: '現在の会話で合意した内容に沿ってゴール案を作成してください。新規登録、保存済みの案の編集、登録済みゴールの書き直しから対象に合う操作を選んでください。対象や内容が未確定なら必要な点を質問し、案は作成しないでください。' };
      await page.route(/\/api\/director\/state(?:\?|$)/u, (route) => {
        const state: DashboardState = {
          inventory: { managers: [], goals: [], inquiries: [], running: false, incomplete: false },
          conversation: { messages: [operation, ordinary], proposals: [], next: null, running: false, incomplete: false },
        };
        return route.fulfill({ json: state });
      });

      await page.goto(origin);
      const log = page.getByRole('log');
      const operationRow = log.locator(`article[data-message-key="${operation.id}:user"]`);
      const userRow = log.locator(`article[data-message-key="${ordinary.id}:user"]`);
      async function expectHistory(heading: string) {
        await operationRow.getByText(heading, { exact: true }).waitFor();
        expect(await operationRow.innerText()).toBe(heading);
        expect(await operationRow.getAttribute('data-goal-proposal')).toBe('');
        expect(await userRow.getAttribute('data-goal-proposal')).toBeNull();
        expect(await userRow.getAttribute('data-user')).toBe('');
        await userRow.getByText(ordinary.text, { exact: true }).waitFor();
      }
      await expectHistory('ゴール案の作成（1件）');
      await page.evaluate(() => localStorage.setItem('takt.ui.locale', 'en'));
      await page.reload();
      await expectHistory('Goal proposal creation (one)');
    } finally {
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('creates a batch with an empty comment and shows the same operation after reloading', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-batch-proposal-'));
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage();
      openedPage = page;
      page.setDefaultTimeout(10_000);
      const operation = { id: randomUUID(), role: 'user' as const, sequence: 1, text: '',
        goalProposalRequest: { mode: 'batch' as const } };
      let created = false;
      await page.route(/\/api\/director\/state(?:\?|$)/u, (route) => {
        const state: DashboardState = { webOperationIds: true,
          inventory: { managers: [], goals: [], inquiries: [], running: false, incomplete: false },
          conversation: { messages: created ? [operation] : [], proposals: [], next: null, running: false, incomplete: false } };
        return route.fulfill({ json: state });
      });
      await page.route('**/api/director/commands', (route) => {
        const result = directorCommand.safeParse(route.request().postDataJSON());
        if (!result.success || result.data.kind !== 'create-proposal' || result.data.mode !== 'batch') {
          return route.fulfill({ status: 400, json: { error: 'Invalid batch proposal request' } });
        }
        created = true;
        return route.fulfill({ status: 202, json: { operationId: operation.id } });
      });

      await page.goto(origin);
      const invalidStatus = await page.evaluate(async () => {
        const response = await fetch('/api/director/commands', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ kind: 'create-proposal', mode: 'batch', comment: '' }),
        });
        return response.status;
      });
      expect(invalidStatus).toBe(400);
      expect(created).toBe(false);
      await page.locator('#composer').getByRole('button', { name: 'ゴール案を作成', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'ゴール案を作成', exact: true });
      const submit = dialog.getByRole('button', { name: '作成を依頼', exact: true });
      expect(await submit.isDisabled()).toBe(true);
      await dialog.getByText('まとめて新規作成', { exact: true }).click();
      const comment = dialog.getByRole('textbox', { name: '補足コメント', exact: true });
      await comment.fill('消去する補足');
      await comment.fill('');
      const request = page.waitForRequest((input) => input.method() === 'POST' && input.url().endsWith('/api/director/commands'));
      await submit.click();
      const command = (await request).postDataJSON();
      expect(command).toMatchObject({ kind: 'create-proposal', mode: 'batch' });
      expect(command).not.toHaveProperty('comment');

      const entry = page.getByRole('log').locator(`article[data-message-key="${operation.id}:user"]`);
      const label = entry.getByText('ゴール案の作成（まとめて）', { exact: true });
      await label.waitFor();
      const firstText = await entry.innerText();
      expect(firstText).not.toMatch(/\/?make-goals?\b|消去する補足/u);
      await page.reload();
      await label.waitFor();
      expect(await entry.innerText()).toBe(firstText);

      await page.evaluate(() => localStorage.setItem('takt.ui.locale', 'en'));
      await page.reload();
      await entry.getByText(/(?:goal proposals?.*(?:batch|multiple)|(?:batch|multiple).*goal proposals?)/iu).waitFor();
      expect(await label.count()).toBe(0);
    } finally {
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  for (const { mode, choice, comment, label, english } of [
    { mode: 'single', choice: '1件作る', comment: '音声入力の件', label: 'ゴール案の作成（1件）', english: 'Goal proposal creation (one)' },
    { mode: 'batch', choice: 'まとめて新規作成', label: 'ゴール案の作成（まとめて）', english: 'Goal proposal creation (batch)' },
  ] as const) {
    browserRegressionTest(`requests ${mode} creation from the Manager chat and renders the saved operation`, async () => {
      const directory = mkdtempSync(join(tmpdir(), 'takt-browser-manager-proposal-'));
      let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
      let openedPage: Page | undefined;
      try {
        server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
        const origin = await listenWebUiServer(server, 0);
        const page = await openBrowserPage();
        openedPage = page;
        page.setDefaultTimeout(10_000);
        await page.addInitScript(() => { if (localStorage.getItem('takt.ui.locale') === null) localStorage.setItem('takt.ui.locale', 'ja'); });
        const manager = { id: `manager-${'a'.repeat(64)}`, name: 'Reports', repositories: [{ id: 'repo', name: 'Reports' }] };
        const goalProposalRequest = { mode, ...(comment === undefined ? {} : { comment }) };
        const ordinary: HistoryEntry = { id: randomUUID(), role: 'user', sequence: 1, text: 'First we agreed on the scope' };
        const operation: HistoryEntry = { id: randomUUID(), role: 'user', sequence: 2, text: '', goalProposalRequest };
        let accepted = false;
        await page.route(/\/api\/director\/state(?:\?|$)/u, (route) => {
          const managerChat = new URL(route.request().url()).searchParams.get('target') === manager.id;
          const messages = managerChat ? [ordinary, ...(accepted ? [operation] : [])] : [];
          const state: DashboardState = { webOperationIds: true,
            inventory: { managers: [manager], goals: [], inquiries: [], running: false, incomplete: false },
            conversation: { messages, proposals: [], next: null, running: false, incomplete: false } };
          return route.fulfill({ json: state });
        });
        await page.route('**/api/director/commands', (route) => {
          accepted = true;
          return route.fulfill({ status: 202, json: { operationId: operation.id } });
        });

        await page.goto(origin);
        const openManager = () => page.getByRole('button', { name: 'Manager | Reports', exact: true }).click();
        await openManager();
        const log = page.getByRole('log');
        await log.getByText(ordinary.text, { exact: true }).waitFor();
        await page.locator('#composer').getByRole('button', { name: 'ゴール案を作成', exact: true }).click();
        const dialog = page.getByRole('dialog', { name: 'ゴール案を作成', exact: true });
        await dialog.getByRole('radio', { name: choice, exact: true }).check();
        if (comment !== undefined) await dialog.getByRole('textbox', { name: '補足コメント', exact: true }).fill(comment);
        const request = page.waitForRequest((input) => input.method() === 'POST' && input.url().endsWith('/api/director/commands'));
        await dialog.getByRole('button', { name: '作成を依頼', exact: true }).click();
        expect((await request).postDataJSON()).toEqual({
          kind: 'create-proposal', target: manager.id, ...goalProposalRequest, clientOperationId: expect.any(String),
        });

        const row = log.locator(`article[data-message-key="${operation.id}:user"]`);
        const chat = log.locator(`article[data-message-key="${ordinary.id}:user"]`);
        async function expectOperation(heading: string) {
          await row.getByText(heading, { exact: true }).waitFor();
          expect(await row.getAttribute('data-goal-proposal')).toBe('');
          expect(await row.getAttribute('data-user')).toBeNull();
          expect(await chat.getAttribute('data-user')).toBe('');
          expect((await row.innerText()).split('\n').filter(Boolean))
            .toEqual(comment === undefined ? [heading] : [heading, comment]);
        }
        await expectOperation(label);
        await page.evaluate(() => localStorage.setItem('takt.ui.locale', 'en'));
        await page.reload();
        await openManager();
        await expectOperation(english);
      } finally {
        await closeBrowserFixture(openedPage, server);
        rmSync(directory, { recursive: true, force: true });
      }
    });
  }

  for (const locale of ['ja', 'en'] as const) {
    browserRegressionTest(`uses the Web locale for unsupported proposal sends and unresolved retries (${locale})`, async () => {
      const directory = mkdtempSync(join(tmpdir(), 'takt-browser-unsupported-proposal-'));
      let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
      let openedPage: Page | undefined;
      try {
        server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
        const origin = await listenWebUiServer(server, 0);
        const page = await openBrowserPage();
        openedPage = page;
        page.setDefaultTimeout(10_000);
        await page.addInitScript((language) => localStorage.setItem('takt.ui.locale', language), locale);
        await pauseBrowserClock(page);
        const english = locale === 'en';
        const daemonMessage = getLabel('director.unsupportedGoalProposalRequest', english ? 'ja' : 'en');
        const code = 'unsupported_goal_proposal_request';
        const guidance = english ? /^The connected daemon does not support this goal proposal request\./u
          : /^接続中の daemon はこのゴール案の作成依頼に対応していません。/u;
        const posts: Array<Extract<DirectorCommand, { kind: 'message' | 'create-proposal' }>> = [];
        const checks: string[] = [];
        let textOnly = false;
        let holdNext = false;
        await page.route(/\/api\/director\/state(?:\?|$)/u, (route) => {
          const state: DashboardState = { webOperationIds: true,
            inventory: { managers: [], goals: [], inquiries: [], running: false, incomplete: false },
            conversation: { messages: [{ id: 'ready', sequence: 1, role: 'assistant', text: 'Director ready' }],
              proposals: [], next: null, running: false, incomplete: false } };
          return route.fulfill({ json: state });
        });
        await page.route('**/api/director/commands', (route) => {
          const command = directorCommand.parse(route.request().postDataJSON());
          if (command.kind !== 'message' && command.kind !== 'create-proposal') throw new Error('Unexpected command');
          posts.push(command);
          // Leaving the response pending exercises the browser's actual request deadline.
          if (holdNext) { holdNext = false; return; }
          return route.fulfill({ status: 409, json: textOnly ? { error: code } : { error: daemonMessage, code } });
        });
        await page.route(/\/api\/director\/acceptance\?/u, (route) => {
          checks.push(new URL(route.request().url()).searchParams.get('id') ?? '');
          return route.fulfill({ json: { status: 'unconfirmed' } });
        });

        await page.goto(origin);
        await page.getByText('Director ready', { exact: true }).waitFor();
        const dialogName = english ? 'Create goal proposals' : 'ゴール案を作成';
        await page.getByRole('button', { name: dialogName, exact: true }).click();
        const dialog = page.getByRole('dialog', { name: dialogName, exact: true });
        await dialog.getByRole('radio', { name: english ? 'Create one proposal' : '1件作る', exact: true }).check();
        const comment = dialog.locator('textarea');
        await comment.fill('音声入力の件');
        const proposalSubmit = dialog.getByRole('button', { name: english ? 'Request proposals' : '作成を依頼', exact: true });
        const proposalStatus = dialog.getByRole('status');
        if (english) {
          textOnly = true;
          await proposalSubmit.click();
          await proposalStatus.filter({ hasText: /^unsupported_goal_proposal_request$/u }).waitFor();
          textOnly = false;
        }

        const composer = page.locator('#message');
        const commandText = english ? '/make-goal 音声入力の件' : '/make-goals 1 Issue に1案';
        for (const entry of ['dialog', 'conversation'] as const) {
          const inDialog = entry === 'dialog';
          const scope = inDialog ? dialog : page.locator('#conversation');
          if (!inDialog) await composer.fill(commandText);
          const field = inDialog ? comment : composer;
          const input = await field.inputValue();
          const submit = inDialog ? proposalSubmit : page.locator('#send');
          const status = inDialog ? proposalStatus : page.locator('#send-status');
          const retry = scope.getByRole('button', { name: inDialog
            ? english ? 'Retry the same request' : '同じ作成依頼を再試行' : '同じ送信を再試行', exact: true });
          const recheck = scope.getByRole('button', { name: inDialog
            ? english ? 'Check whether the request was accepted' : '作成依頼の受付を確認' : '送信の受付を確認', exact: true });
          const notice = status.filter({ hasText: guidance });

          await submit.click();
          await notice.waitFor();
          const message = await notice.innerText();
          expect(message).toContain('TAKT_CONFIG_DIR');
          expect(message).toContain('takt daemon stop');
          expect(message).toContain('takt daemon --resident');
          expect(message).not.toBe(daemonMessage);

          holdNext = true;
          const firstRequest = page.waitForRequest('**/api/director/commands');
          await submit.click();
          const first = directorCommand.parse((await firstRequest).postDataJSON());
          expect(first).toMatchObject(inDialog
            ? { kind: 'create-proposal', mode: 'single', comment: input, clientOperationId: expect.any(String) }
            : { kind: 'message', target: 'director', text: input, clientOperationId: expect.any(String) });
          await page.clock.fastForward(60_000);
          await retry.waitFor();
          await recheck.click();
          await retry.click();
          await notice.waitFor();
          expect(posts.at(-1)).toEqual(first);
          expect(await field.inputValue()).toBe(input);
          expect(await submit.isDisabled()).toBe(true);
          await recheck.click();
          await recheck.waitFor();
          await notice.waitFor();
          if (first.kind !== 'message' && first.kind !== 'create-proposal') throw new Error('Unexpected command');
          await vi.waitFor(() => expect(checks.slice(-2)).toEqual([first.clientOperationId, first.clientOperationId]));
          expect(await retry.isVisible()).toBe(true);
          expect(await page.getByRole('log').locator('[data-goal-proposal]').count()).toBe(0);
          if (inDialog) await dialog.getByRole('button', { name: english ? 'Close' : '閉じる', exact: true }).click();
        }
      } finally {
        await closeBrowserFixture(openedPage, server);
        rmSync(directory, { recursive: true, force: true });
      }
    });
  }

  browserRegressionTest('allows editing definite rejections and releasing an unresolved retry while retaining the goal label', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-receipt-recovery-'));
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage({ viewport: { width: 390, height: 760 } });
      openedPage = page;
      page.setDefaultTimeout(10_000);
      await pauseBrowserClock(page);
      const goal: Goal = {
        id: '2'.repeat(64), goalId: randomUUID(), managerId: `manager-${'a'.repeat(64)}`,
        repository: 'Example repository', repositoryId: 'repo', title: 'Earlier goal title', objective: 'Original objective',
        lane: 'work', executionStatus: 'active',
      };
      const manager = { id: goal.managerId, name: goal.repository, repositories: [{ id: goal.repositoryId, name: goal.repository }] };
      let goalVisible = true;
      const texts: Array<{ text: string; clientOperationId: string }> = [];
      let goalPosts = 0;
      let goalReceiptId: string | undefined;
      let goalChecks = 0;
      let rejectInitialConflict = false;
      await page.route(/\/api\/director\/state(?:\?|$)/u, (route) => {
        const target = new URL(route.request().url()).searchParams.get('target');
        const state: DashboardState = {
          webOperationIds: true,
          inventory: { managers: [manager], goals: goalVisible ? [goal] : [], inquiries: [], running: false, incomplete: false },
          conversation: target === null ? undefined : { messages: [{ id: 'ready', sequence: 1, role: 'assistant', text: 'Director ready' }],
            next: null, running: false, incomplete: false, proposals: [] },
        };
        return route.fulfill({ json: state });
      });
      await page.route('**/api/director/commands', (route) => {
        const command = route.request().postDataJSON();
        if (command.kind === 'goal-execution') {
          goalPosts++;
          goalReceiptId = command.clientOperationId;
          goalVisible = false;
          expect(command).toMatchObject({ goal: goal.id, action: 'pause' });
          return route.abort('connectionreset');
        }
        expect(command.kind).toBe('message');
        if (rejectInitialConflict) return route.fulfill({ status: 409, json: { error: 'Conversation is busy' } });
        texts.push({ text: command.text, clientOperationId: command.clientOperationId });
        if (texts.length === 1) return route.fulfill({ status: 413, json: { error: 'Request body is too large' } });
        if (texts.length === 2) return route.abort('connectionreset');
        if (texts.length === 3) return route.fulfill({ status: 409, json: { error: 'Assignment changed' } });
        if (texts.length === 5) return route.abort('connectionreset');
        if (texts.length === 6) return route.fulfill({ status: 400, json: { error: 'Edit this input' } });
        return route.fulfill({ status: 202, json: { operationId: randomUUID() } });
      });

      await page.route(/\/api\/director\/acceptance\?/u, (route) => {
        const id = new URL(route.request().url()).searchParams.get('id');
        expect(id).toBe(goalReceiptId);
        goalChecks++;
        return route.fulfill({ json: { status: 'unconfirmed' } });
      });
      await page.goto(origin);
      await page.getByText('Director ready', { exact: true }).waitFor();
      const composer = page.getByRole('textbox', { name: 'メッセージ' });
      const send = page.getByRole('button', { name: '送信', exact: true });
      const release = page.getByRole('button', { name: '確認待ちを解除', exact: true });
      await composer.fill('界'.repeat(45_000));
      await send.click();
      await page.getByText('送信に使えるサイズを超えています。文章を短くしてください。', { exact: true }).waitFor();
      expect(texts).toHaveLength(0);
      expect(await send.isEnabled()).toBe(true);
      await composer.fill('First draft');
      await send.click();
      await page.getByText('Request body is too large', { exact: true }).waitFor();
      expect(await composer.inputValue()).toBe('First draft');
      expect(await send.isEnabled()).toBe(true);
      expect(await release.count()).toBe(0);
      rejectInitialConflict = true;
      await send.click();
      await page.getByText('Conversation is busy', { exact: true }).waitFor();
      expect(await send.isEnabled()).toBe(true);
      expect(await release.count()).toBe(0);
      rejectInitialConflict = false;

      await composer.fill('Second draft');
      await send.click();
      const retry = page.getByRole('button', { name: '同じ送信を再試行', exact: true });
      await retry.waitFor();
      const refusedRetry = page.waitForResponse((response) => response.url().endsWith('/api/director/commands') && response.status() === 409);
      await retry.click();
      await refusedRetry;
      await release.waitFor();
      expect(await send.isDisabled()).toBe(true);
      expect(texts[2]).toEqual(texts[1]);
      page.once('dialog', (dialog) => { void dialog.accept(); });
      await release.click();
      expect(texts).toHaveLength(3);
      expect(await composer.inputValue()).toBe('Second draft');
      await composer.fill('Confirmed new draft');
      const accepted = page.waitForResponse((response) => response.url().endsWith('/api/director/commands') && response.status() === 202);
      await send.click();
      await accepted;
      expect(texts.at(-1)?.clientOperationId).not.toBe(texts[1]?.clientOperationId);

      await composer.fill('Draft with a rejected retry');
      await send.click();
      await retry.click();
      await page.getByText('Edit this input', { exact: true }).waitFor();
      expect(texts[5]).toEqual(texts[4]);
      expect(await composer.inputValue()).toBe('Draft with a rejected retry');
      expect(await send.isEnabled()).toBe(true);
      expect(await release.count()).toBe(0);

      await page.getByRole('button', { name: 'Goals', exact: true }).click();
      const sidebar = page.getByRole('region', { name: 'Goals', exact: true });
      await sidebar.getByRole('button', { name: /Earlier goal title/u }).click();
      const goals = page.getByRole('dialog', { name: 'ゴールの詳細', exact: true });
      await goals.getByRole('button', { name: '一時停止', exact: true }).click();
      await goals.getByText('送信の受付を確認できませんでした。', { exact: true }).waitFor();
      await page.clock.runFor(4_000);
      await goals.getByRole('heading', { name: goal.title }).waitFor({ state: 'hidden' });
      await goals.getByText('Earlier goal title · Example repository', { exact: true }).waitFor();
      await page.keyboard.press('Escape');
      await goals.waitFor({ state: 'hidden' });
      await page.getByRole('button', { name: 'Board', exact: true }).click();
      await page.getByText('確認待ちの操作 (1)', { exact: true }).click();
      await page.getByRole('button', { name: 'Earlier goal title · Example repository · 一時停止 · 結果を確認', exact: true }).click();
      await vi.waitFor(() => expect(goalChecks).toBe(1));
      expect(goalPosts).toBe(1);
    } finally {
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('confirms deletion of a finished goal without deleting a revised or different goal', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-goal-deletion-'));
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage({ viewport: { width: 390, height: 760 } });
      openedPage = page;
      page.setDefaultTimeout(10_000);
      await pauseBrowserClock(page);
      const manager = { id: `manager-${'a'.repeat(64)}`, name: 'example', repositories: [{ id: 'repo', name: 'example' }] };
      const finished: Goal = { id: '1'.repeat(64), goalId: '10000000-0000-4000-8000-000000000001', managerId: manager.id,
        repository: 'example', repositoryId: 'repo', title: 'Same finished goal', objective: 'Finished goal objective',
        lane: 'done', executionStatus: 'aborted', deletionVersion: 'a'.repeat(64) };
      const active: Goal = { ...finished, id: '2'.repeat(64), goalId: randomUUID(), title: 'Active goal',
        lane: 'work', executionStatus: 'active', deletionVersion: undefined };
      const duplicate = { ...finished, id: '3'.repeat(64), goalId: '10000000-0000-4000-8000-000000000002', deletionVersion: 'c'.repeat(64) };
      let current = finished;
      let supported = false;
      let failure = true;
      const decisions: unknown[] = [];
      const receipts: { target: string; operationId: string; eventId: string; status: string }[] = [];
      await page.route(/\/api\/director\/state(?:\?|$)/u, (route) => {
        const state: DashboardState = { inventory: { managers: [manager], goals: [current, duplicate, active], inquiries: [], running: false, incomplete: false },
          preparedNotices: [], directorGoalDeletion: supported ? true : undefined, webOperationIds: true,
          conversation: { messages: [], next: null, running: false, incomplete: false, proposals: [] } };
        return route.fulfill({ json: state });
      });
      await page.route('**/api/director/commands', (route) => {
        decisions.push(route.request().postDataJSON());
        const receipt = { target: 'director', operationId: randomUUID(), eventId: randomUUID(), status: 'pending' };
        receipts.push(receipt);
        return route.fulfill({ status: 202, json: receipt });
      });
      await page.route(/\/api\/director\/operation\?/u, (route) => {
        const { target, operationId, eventId } = receipts.at(-1)!;
        expect(Object.fromEntries(new URL(route.request().url()).searchParams)).toEqual({ target, id: operationId, eventId });
        return route.fulfill({ json: failure ? { status: 'failed', message: 'A task still prevents deletion.' }
          : { status: 'completed', message: 'Finished goal was deleted.' } });
      });
      await page.goto(origin);
      await page.getByRole('button', { name: 'Goals', exact: true }).click();
      const panel = page.getByRole('complementary', { name: 'Goals', exact: true });
      const goalDialog = page.getByRole('dialog', { name: 'ゴールの詳細', exact: true });
      const unavailable = goalDialog.getByText('接続中の daemon では Web からゴールを削除できません。');
      const remove = goalDialog.getByRole('button', { name: 'ゴールを削除', exact: true });
      await panel.getByRole('button', { name: /^Active goal/u }).click();
      expect(await unavailable.count()).toBe(0);
      expect(await remove.count()).toBe(0);
      await page.keyboard.press('Escape');
      await panel.getByRole('heading', { name: '完了 (2)', exact: true }).waitFor();
      const sameTitle = panel.getByRole('button', { name: /^Same finished goal/u });
      const selected = sameTitle.filter({ hasText: finished.goalId });
      const other = sameTitle.filter({ hasText: duplicate.goalId });
      await expect.poll(() => selected.count()).toBe(1);
      expect(await other.count()).toBe(1);
      expect(await selected.getByText('中止', { exact: true }).isVisible()).toBe(true);
      const idBox = (await selected.getByText(`ID ${finished.goalId}`, { exact: true }).boundingBox())!;
      expect(idBox.x + idBox.width).toBeLessThanOrEqual(390);
      await selected.click();
      await unavailable.waitFor();
      supported = true;
      await page.clock.runFor(4_000);
      await remove.click();
      const confirmation = page.getByRole('dialog', { name: 'ゴールを削除しますか？' });
      await confirmation.getByRole('button', { name: 'キャンセル' }).and(page.locator(':focus')).waitFor();
      expect(await confirmation.getByText(`ID ${finished.goalId}`, { exact: true }).isVisible()).toBe(true);
      expect(await confirmation.getByText(`ID ${duplicate.goalId}`, { exact: true }).count()).toBe(0);
      await page.keyboard.press('Escape');
      await confirmation.waitFor({ state: 'hidden' });
      await remove.and(page.locator(':focus')).waitFor();
      await remove.click();
      await clickDialogBackdrop(page, confirmation);
      await confirmation.waitFor({ state: 'hidden' });
      await remove.and(page.locator(':focus')).waitFor();
      expect(decisions).toEqual([]);
      await remove.click();
      const submit = confirmation.getByRole('button', { name: '削除する', exact: true });
      current = { ...finished, objective: 'Revised finished goal objective', deletionVersion: 'b'.repeat(64) };
      await page.clock.runFor(4_000);
      await confirmation.getByText('ゴールの情報が変わりました。内容を確認し直してください。').waitFor();
      expect(await submit.isDisabled()).toBe(true);
      expect(decisions).toEqual([]);
      await confirmation.getByRole('button', { name: 'キャンセル' }).click();
      await remove.click();
      await confirmation.getByText('Same finished goal · example', { exact: true }).waitFor();
      await confirmation.getByText(`ID ${finished.goalId}`, { exact: true }).waitFor();
      await submit.click();
      await goalDialog.getByText('処理結果を確認しています。', { exact: true }).waitFor();
      await page.clock.runFor(4_000);
      await goalDialog.getByText('A task still prevents deletion.').waitFor();
      await page.keyboard.press('Escape');
      expect(await selected.isVisible()).toBe(true);
      expect(await other.isVisible()).toBe(true);

      await page.getByRole('button', { name: 'Board', exact: true }).click();
      const board = page.getByRole('region', { name: 'Board', exact: true });
      const selectedCard = board.getByRole('button', { name: /^Same finished goal/u }).and(page.locator(`[data-focus-key="${finished.id}"]`));
      await selectedCard.click();
      failure = false;
      await remove.click();
      await submit.click();
      await goalDialog.getByText('処理結果を確認しています。', { exact: true }).waitFor();
      await page.clock.runFor(4_000);
      await goalDialog.getByText('Finished goal was deleted.').waitFor();
      await page.keyboard.press('Escape');
      await board.getByRole('heading', { name: 'Board', exact: true }).and(page.locator(':focus')).waitFor();
      expect(await selectedCard.count()).toBe(0);
      expect(await board.getByRole('button', { name: /^Same finished goal/u }).count()).toBe(1);
      await page.getByRole('button', { name: 'Goals', exact: true }).click();
      await panel.getByRole('heading', { name: '完了 (1)', exact: true }).waitFor();
      expect(await selected.count()).toBe(0);
      expect(await sameTitle.count()).toBe(1);
      await sameTitle.click();
      expect(await goalDialog.getByText(`example · ${duplicate.goalId}`, { exact: true }).isVisible()).toBe(true);
      await page.keyboard.press('Escape');
      await panel.getByRole('button', { name: /^Active goal/u }).click();
      expect(await remove.count()).toBe(0);
      expect(await goalDialog.getByText('Finished goal was deleted.').count()).toBe(0);
      expect(decisions).toEqual(Array.from({ length: 2 }, () => ({ kind: 'delete-goal', goal: finished.id,
        confirmation: current.deletionVersion, clientOperationId: expect.stringMatching(/^[a-f0-9-]{36}$/u) })));
    } finally {
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest.each([
    { surface: 'Goals', failure: false }, { surface: 'Goals', failure: true },
    { surface: 'Board', failure: false }, { surface: 'Board', failure: true },
  ] as const)('confirms and processes only selected goals from $surface (partial failure=$failure)', async ({ surface, failure }) => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-bulk-goal-deletion-'));
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage({ viewport: { width: 1280, height: 900 } });
      openedPage = page;
      page.setDefaultTimeout(10_000);
      await pauseBrowserClock(page);
      const manager = { id: `manager-${'a'.repeat(64)}`, name: 'Release',
        repositories: [{ id: 'repo-a', name: 'alpha' }, { id: 'repo-b', name: 'beta' }] };
      const goals: Goal[] = ['A', 'B', 'C', 'Unselected'].map((name, index) => ({
        id: String(index + 1).repeat(64), goalId: `10000000-0000-4000-8000-00000000000${index === 3 ? 0 : index}`,
        managerId: manager.id, repository: index === 3 ? 'beta' : 'alpha', repositoryId: index === 3 ? 'repo-b' : 'repo-a',
        title: `Goal ${name}`, objective: `Goal ${name} objective`,
        lane: failure && index === 1 ? 'work' : 'done', executionStatus: failure && index === 1 ? 'paused' : 'aborted',
        deletionVersion: String(index + 5).repeat(64),
      }));
      const selected = goals.slice(0, 3);
      const decisions: { kind: string; goal: string; confirmation: string; clientOperationId: string }[] = [];
      const receipts = new Map<string, { target: string; operationId: string; eventId: string; status: 'pending'; goal: string }>();
      const observed = new Set<string>();
      const reason = 'Only a completed or aborted goal can be deleted';
      await page.route(/\/api\/director\/state(?:\?|$)/u, (route) => {
        const state: DashboardState = { inventory: { managers: [manager], goals, inquiries: [], running: false, incomplete: false },
          preparedNotices: [], directorGoalDeletion: true, webOperationIds: true,
          conversation: { messages: [], next: null, running: false, incomplete: false, proposals: [] } };
        return route.fulfill({ json: state });
      });
      await page.route('**/api/director/commands', (route) => {
        const decision = route.request().postDataJSON() as typeof decisions[number];
        decisions.push(decision);
        const receipt = { target: 'director', operationId: randomUUID(), eventId: randomUUID(), status: 'pending' as const };
        receipts.set(receipt.operationId, { ...receipt, goal: decision.goal });
        return route.fulfill({ status: 202, json: receipt });
      });
      await page.route(/\/api\/director\/operation\?/u, (route) => {
        const query = new URL(route.request().url()).searchParams;
        const receipt = receipts.get(query.get('id')!);
        if (receipt === undefined) throw new Error('Unknown deletion operation');
        expect(Object.fromEntries(query)).toEqual({ target: receipt.target, id: receipt.operationId, eventId: receipt.eventId });
        observed.add(receipt.goal);
        return route.fulfill({ json: failure && receipt.goal === selected[1]!.id
          ? { status: 'failed', message: reason }
          : { status: 'completed', message: `Deleted ${receipt.goal}` } });
      });
      await page.goto(origin);
      if (surface === 'Goals') await page.getByRole('button', { name: 'Goals', exact: true }).click();
      else {
        await page.getByRole('button', { name: 'Board', exact: true }).click();
        await page.getByRole('heading', { name: 'Board', exact: true }).waitFor();
      }
      const panel = page.getByRole('complementary', { name: 'Goals', exact: true });
      const board = page.getByRole('region', { name: 'Board', exact: true });
      const root = surface === 'Goals' ? panel : board;
      const batchActions = surface === 'Goals' ? panel.locator('#sidebar-goals > .goal-consult').first()
        : board.locator('.board-content > .goal-consult').first();
      const row = (goal: Goal): Locator => surface === 'Goals'
        ? panel.getByRole('listitem').filter({ has: page.getByText(goal.title!, { exact: true }) })
        : board.locator('.goal-card-group').filter({ has: page.getByText(goal.title!, { exact: true }) });
      const remove = root.getByRole('button', { name: '削除', exact: true });
      expect(await remove.isDisabled()).toBe(true);
      if (surface === 'Board' && failure) {
        const queued = goals[1]!;
        await row(queued).getByRole('checkbox').focus();
        goals[1] = { ...queued, executionStatus: 'active',
          activity: { status: 'running', tasks: [{ id: 'running-task', name: 'Running task' }] } };
        await page.clock.runFor(4_000);
        const runningLane = board.getByRole('region', { name: 'Running', exact: true });
        await runningLane.getByRole('checkbox').and(page.locator(':focus')).waitFor();
        goals[1] = { ...queued, deletionVersion: undefined };
        await page.clock.runFor(4_000);
        await board.getByRole('heading', { name: 'Board', exact: true }).and(page.locator(':focus')).waitFor();
        goals[1] = queued;
        await page.clock.runFor(4_000);
      }
      for (const goal of selected) {
        await row(goal).waitFor();
        await row(goal).getByRole('checkbox', {
          name: `${goal.title} · ${goal.repository} · ${goal.goalId} を削除対象に選択`, exact: true,
        }).check();
        expect(await row(goal).getByRole('checkbox').isChecked()).toBe(true);
      }
      await row(selected[1]!).getByRole('checkbox').uncheck();
      expect(await row(selected[1]!).getByRole('checkbox').isChecked()).toBe(false);
      expect(await page.getByRole('dialog', { name: 'ゴールの詳細', exact: true }).count()).toBe(0);
      await root.getByText('2件選択中', { exact: true }).waitFor();
      await remove.click();
      const confirmation = page.getByRole('dialog').filter({ has: page.getByRole('button', { name: '削除する', exact: true }) });
      await confirmation.getByRole('button', { name: 'キャンセル', exact: true }).and(page.locator(':focus')).waitFor();
      for (const goal of [selected[0]!, selected[2]!]) {
        expect(await confirmation.getByText(goal.title!, { exact: false }).count()).toBeGreaterThan(0);
        expect(await confirmation.getByText(goal.goalId, { exact: false }).count()).toBeGreaterThan(0);
      }
      expect(await confirmation.getByText(selected[1]!.title!, { exact: false }).count()).toBe(0);
      expect(await confirmation.getByText(goals[3]!.title!, { exact: false }).count()).toBe(0);
      expect(decisions).toEqual([]);
      await page.keyboard.press('Enter');
      await confirmation.waitFor({ state: 'hidden' });
      expect(decisions).toEqual([]);
      await remove.click();
      await page.keyboard.press('Escape');
      await confirmation.waitFor({ state: 'hidden' });
      expect(decisions).toEqual([]);
      await row(selected[1]!).getByRole('checkbox').check();
      await remove.click();
      for (const goal of selected) expect(await confirmation.getByText(goal.title!, { exact: false }).count()).toBeGreaterThan(0);
      await confirmation.getByRole('button', { name: '削除する', exact: true }).click();
      await expect.poll(async () => {
        await page.clock.runFor(4_000);
        return [...observed].sort();
      }, { timeout: 10_000 }).toEqual(selected.map(({ id }) => id).sort());
      await confirmation.waitFor({ state: 'hidden' });
      await batchActions.and(page.locator(':focus')).waitFor();
      expect(decisions).toEqual(selected.map(({ id, deletionVersion }) => ({ kind: 'delete-goal', goal: id,
        confirmation: deletionVersion, clientOperationId: expect.stringMatching(/^[a-f0-9-]{36}$/u) })));
      expect(new Set(decisions.map(({ clientOperationId }) => clientOperationId)).size).toBe(3);
      if (failure) await expect.poll(() => page.getByText(reason, { exact: true }).count()).toBeGreaterThan(0);
      if (surface === 'Board') await page.getByRole('button', { name: 'Goals', exact: true }).click();
      const remaining = failure ? [selected[1]!, goals[3]!] : [goals[3]!];
      for (const goal of goals) {
        await expect.poll(() => panel.getByText(goal.title!, { exact: true }).count()).toBe(remaining.includes(goal) ? 1 : 0);
      }
      await page.getByRole('button', { name: 'Goals', exact: true }).click();
      await page.getByRole('button', { name: 'Board', exact: true }).click();
      for (const goal of goals) {
        await expect.poll(() => board.getByText(goal.title!, { exact: true }).count()).toBe(remaining.includes(goal) ? 1 : 0);
      }
    } finally {
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('keeps Board cards and Goals usable beside a conversation with a long Manager name', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-board-chat-layout-'));
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
      openedPage = page;
      page.setDefaultTimeout(10_000);
      const manager = { id: `manager-${'a'.repeat(64)}`,
        name: Array.from({ length: 24 }, (_, index) => `shared-repository-${index + 1}`).join(' / '),
        repositories: [{ id: 'project', name: 'project' }] };
      const first: Goal = { id: '1'.repeat(64), goalId: randomUUID(), managerId: manager.id,
        repository: 'project', repositoryId: 'project', title: 'Prepare release notes', objective: 'Prepare release notes',
        lane: 'work', executionStatus: 'paused' };
      const second: Goal = { ...first, id: '2'.repeat(64), goalId: randomUUID(), title: 'Publish documentation',
        objective: 'Publish documentation', lane: 'done', executionStatus: 'active' };
      await page.route(/\/api\/director\/state(?:\?|$)/u, (route) => {
        const target = new URL(route.request().url()).searchParams.get('target');
        const state: DashboardState = {
          inventory: { managers: [manager], goals: [first, second], inquiries: [], running: false, incomplete: false },
          conversation: target === null ? undefined : { messages: [{ id: 'reply', sequence: 1, role: 'assistant', text: 'Previous conversation' }],
            next: null, running: target === manager.id, incomplete: false, proposals: [] },
        };
        return route.fulfill({ json: state });
      });
      await page.route('**/api/director/commands', (route) =>
        route.fulfill({ status: 202, json: { operationId: randomUUID(), target: manager.id } }));

      await page.goto(origin);
      await page.getByRole('button', { name: 'Board', exact: true }).click();
      const board = page.getByRole('region', { name: 'Board', exact: true });
      const firstCard = board.getByRole('button', { name: first.title, exact: true });
      const secondCard = board.getByRole('button', { name: second.title, exact: true });
      const laneCount = () => page.evaluate<number>(
        'getComputedStyle(document.querySelector("#board .board-row .lanes")).gridTemplateColumns.split(" ").length',
      );
      await firstCard.waitFor();
      expect(await laneCount()).toBe(6);
      await firstCard.click();
      const goalPopup = page.getByRole('dialog', { name: 'ゴールの詳細', exact: true });
      await goalPopup.getByRole('heading', { name: first.title, exact: true }).waitFor();
      expect(await page.locator('#surface').getAttribute('data-board-chat')).toBeNull();
      await page.keyboard.press('Escape');
      await firstCard.and(page.locator(':focus')).waitFor();
      await firstCard.click();
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      const widths = await page.evaluateHandle<number[]>(`
        (() => {
          const surface = document.querySelector('#surface');
          const widths = [];
          for (const event of ['transitionstart', 'transitionend']) {
            surface.addEventListener(event, (transition) => {
              if (transition.propertyName === '--board-chat-expansion') {
                widths.push(Number.parseFloat(getComputedStyle(surface).gridTemplateColumns.split(' ')[1]));
              }
            });
          }
          return widths;
        })()
      `);
      await goalPopup.getByRole('button', { name: 'Managerと会話', exact: true }).click();
      await expect.poll(() => widths.jsonValue()).toHaveLength(2);
      const [from, to] = await widths.jsonValue();
      expect(to).toBeGreaterThan(from!);
      await page.emulateMedia({ reducedMotion: 'reduce' });

      const managerHeading = `Manager | ${manager.name}`;
      const conversation = page.getByRole('region', { name: managerHeading, exact: true });
      const heading = conversation.getByRole('heading', { name: managerHeading, exact: true });
      const close = conversation.getByRole('button', { name: 'パネルを閉じる', exact: true });
      await heading.and(page.locator(':focus')).waitFor();
      await conversation.getByText('応答中', { exact: true }).waitFor();
      const headingBox = (await heading.boundingBox())!;
      const closeBox = (await close.boundingBox())!;
      const chatBox = (await conversation.boundingBox())!;
      const boardBox = (await board.boundingBox())!;
      expect.soft(closeBox.x).toBeGreaterThanOrEqual(headingBox.x + headingBox.width);
      expect.soft(closeBox.y).toBeLessThan(headingBox.y + 10);
      expect.soft(chatBox.x).toBeGreaterThanOrEqual(boardBox.x + boardBox.width);
      expect.soft(await laneCount()).toBe(2);

      const goals = page.getByRole('button', { name: 'Goals', exact: true });
      const drawer = page.getByRole('complementary', { name: 'Goals', exact: true });
      await goals.click();
      await drawer.waitFor();
      expect(await goals.getAttribute('aria-expanded')).toBe('true');
      const drawerBox = (await drawer.boundingBox())!;
      const besideDrawer = (await conversation.boundingBox())!;
      expect.soft(besideDrawer.x + besideDrawer.width).toBeLessThanOrEqual(drawerBox.x);
      await secondCard.click();
      await page.getByRole('dialog', { name: 'ゴールの詳細', exact: true }).getByRole('button', { name: 'Managerと会話', exact: true }).click();
      expect(await secondCard.getAttribute('aria-pressed')).toBe('true');
      expect(await firstCard.getAttribute('aria-pressed')).toBe('false');
      await goals.click();
      await drawer.waitFor({ state: 'hidden' });

      await page.setViewportSize({ width: 720, height: 500 });
      await page.evaluate('window.scrollTo(0, 0)');
      const message = conversation.getByRole('textbox', { name: 'メッセージ', exact: true });
      const send = conversation.getByRole('button', { name: '送信', exact: true });
      for (const [control, selector] of [[close, 'button[aria-label="パネルを閉じる"]'], [message, '#message'], [send, '#send']] as const) {
        const box = (await control.boundingBox())!;
        const x = box.x + box.width / 2;
        const y = box.y + box.height / 2;
        expect(await page.evaluate<boolean>(
          `Boolean(document.elementFromPoint(${x}, ${y})?.closest(${JSON.stringify(`#conversation ${selector}`)}))`,
        ), `${selector} の中央を画面上で操作できる`).toBe(true);
      }
      await message.fill('Check the compact desktop conversation');
      const [sent] = await Promise.all([
        page.waitForRequest((request) => new URL(request.url()).pathname === '/api/director/commands'),
        send.click(),
      ]);
      expect(sent.postDataJSON()).toMatchObject({ kind: 'message', target: manager.id, text: 'Check the compact desktop conversation' });
      await close.click();
      await secondCard.and(page.locator(':focus')).waitFor();
      await secondCard.click();
      await page.getByRole('dialog', { name: 'ゴールの詳細', exact: true }).getByRole('button', { name: 'Managerと会話', exact: true }).click();
      await heading.and(page.locator(':focus')).waitFor();

      await page.setViewportSize({ width: 375, height: 760 });
      await board.waitFor({ state: 'hidden' });
      expect(await conversation.getByRole('textbox', { name: 'メッセージ', exact: true }).isVisible()).toBe(true);
      const mobileChatBox = (await conversation.boundingBox())!;
      const mobileHeadingBox = (await heading.boundingBox())!;
      const mobileCloseBox = (await close.boundingBox())!;
      expect(mobileChatBox.x).toBe(0);
      expect(mobileChatBox.height).toBeGreaterThan(650);
      expect(mobileCloseBox.x).toBeGreaterThanOrEqual(mobileHeadingBox.x + mobileHeadingBox.width);
      expect(mobileCloseBox.y).toBeLessThan(mobileHeadingBox.y + 10);
      await close.click();
      await conversation.waitFor({ state: 'hidden' });
      await secondCard.and(page.locator(':focus')).waitFor();
      await secondCard.click();
      await goalPopup.getByRole('button', { name: 'Directorと会話', exact: true }).click();
      await page.getByRole('region', { name: 'Director', exact: true }).getByRole('heading', { level: 1, name: 'Director', exact: true })
        .and(page.locator(':focus')).waitFor();
      await page.locator('#goal-details summary').getByText(second.title!, { exact: true }).waitFor();
    } finally {
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('shows Board proposals and attention icons without disrupting the selected goal conversation', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-board-proposals-'));
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage({ viewport: { width: 1440, height: 900 } });
      openedPage = page;
      page.setDefaultTimeout(10_000);
      await pauseBrowserClock(page);
      const alpha = { id: `manager-${'a'.repeat(64)}`, name: 'alpha-repo', repositories: [{ id: 'alpha', name: 'alpha-repo' }] };
      const beta = { id: `manager-${'b'.repeat(64)}`, name: 'Beta workspace',
        repositories: [{ id: 'api', name: 'api-repo' }, { id: 'ui', name: 'ui-repo' }] };
      const active: Goal = { id: '1'.repeat(64), goalId: randomUUID(), managerId: alpha.id,
        repository: 'alpha-repo', repositoryId: 'alpha', title: 'Alpha ongoing goal', objective: 'Alpha goal details',
        lane: 'work', executionStatus: 'paused', attentionReasons: ['answer', 'failed', 'paused'] };
      const merge: Goal = { id: '2'.repeat(64), goalId: randomUUID(), managerId: beta.id,
        repository: 'api-repo', repositoryId: 'api', title: 'Prepared goal', objective: 'Prepared goal details',
        lane: 'merge', executionStatus: 'active', attentionReasons: ['answer'], preparedPrNumber: 7 };
      const done: Goal = { id: '3'.repeat(64), goalId: randomUUID(), managerId: beta.id,
        repository: 'ui-repo', repositoryId: 'ui', title: 'Released goal', objective: 'Released goal', lane: 'done', executionStatus: 'active' };
      const summaries = [alpha.repositories[0]!, beta.repositories[0]!, { id: 'orphan', name: 'detached-repo' }]
        .map((repository, index) => ({
          proposal: { proposalId: randomUUID(), revision: 1, repository: repository.name, title: `Proposal ${index + 1}`,
            objective: `Proposal details ${index + 1}`, acceptanceCriteria: [], constraints: [], outOfScope: [] },
          repositoryId: repository.id, managerId: [alpha.id, beta.id, undefined][index],
        }));
      const question: Inquiry = { id: '4'.repeat(64), goal: active.id, kind: 'question',
        body: 'Verify the result\n\n- **Observed output**', objective: 'Original objective' };
      const operation: Inquiry = { id: '5'.repeat(64), goal: active.id, kind: 'operation', body: 'Run the final check' };
      let inquiries = [question, operation];
      let earlierGoals: Goal[] = [];
      let preparedNotices: PreparedNotice[] = [];
      let proposals = summaries;
      let current = active;
      const receipt = { target: 'director', operationId: randomUUID(), eventId: randomUUID(), status: 'pending' };
      const decisions: unknown[] = [];
      await page.route(/\/api\/director\/state(?:\?|$)/u, (route) => {
        const params = new URL(route.request().url()).searchParams;
        const target = params.get('target');
        const boardProposals: BoardProposal[] = proposals.map(({ proposal: { proposalId, revision, title, repository }, repositoryId, managerId }) =>
          ({ proposalId, revision, title, repository, repositoryId, managerId }));
        const state: DashboardState = {
          inventory: { managers: [alpha, beta], goals: [...earlierGoals, current, merge, done], inquiries, running: false, incomplete: false },
          preparedNotices,
          boardProposals: params.has('board') ? boardProposals : undefined,
          conversation: target === null ? undefined : { messages: [{ id: 'reply', sequence: 1, role: 'assistant', text: 'Previous conversation' }],
            next: null, running: false, incomplete: false, proposals: target === 'director' ? proposals.map(({ proposal }) => proposal) : [] },
        };
        return route.fulfill({ json: state });
      });
      await page.route('**/api/director/commands', (route) => {
        decisions.push(route.request().postDataJSON());
        return route.fulfill({ status: 202, json: receipt });
      });
      await page.route(/\/api\/director\/operation\?/u, (route) => {
        expect(Object.fromEntries(new URL(route.request().url()).searchParams))
          .toEqual({ id: receipt.operationId, eventId: receipt.eventId, target: receipt.target });
        proposals = proposals.slice(1);
        return route.fulfill({ json: { status: 'completed' } });
      });

      await page.goto(origin);
      const goalsTab = page.getByRole('button', { name: 'Goals', exact: true });
      await goalsTab.click();
      const goalList = page.getByRole('region', { name: 'Goals', exact: true });
      const mergeRow = goalList.getByRole('button', { name: 'Prepared goal · api-repo · マージ待ち · 要対応', exact: true });
      await mergeRow.getByText('マージ待ち', { exact: true }).waitFor();
      const ongoingRow = goalList.getByRole('button', { name: 'Alpha ongoing goal · alpha-repo · 要対応 · 停止中', exact: true });
      await ongoingRow.waitFor();
      expect(await ongoingRow.getByText('マージ待ち', { exact: true }).count()).toBe(0);
      await goalsTab.click();
      const boardNav = page.getByRole('button', { name: 'Board', exact: true });
      await boardNav.click();
      const board = page.getByRole('region', { name: 'Board' });
      const lanes = board.locator('.lane-overview > section');
      await lanes.first().waitFor();
      expect(await Promise.all((await lanes.all()).map((lane) => lane.getAttribute('data-lane'))))
        .toEqual(['proposals', 'queued', 'running', 'finishing', 'merge', 'done']);
      expect(await board.getByRole('heading', { name: /^Proposals/u }).count()).toBeGreaterThan(0);
      const goalCard = board.getByRole('button', { name: /Alpha ongoing goal/u });
      await goalCard.waitFor();
      expect(await goalCard.getByText('alpha-repo', { exact: true }).count()).toBe(0);
      expect(await goalCard.getByRole('img', { name: 'Task failed' }).textContent()).toBe('!');
      expect(await goalCard.getByRole('img', { name: 'Paused' }).isVisible()).toBe(true);
      const mergeLane = board.getByRole('region', { name: 'Awaiting merge', exact: true });
      const preparedCard = mergeLane.getByRole('button', { name: /Prepared goal/u });
      expect(await preparedCard.getByText('api-repo · PR #7').isVisible()).toBe(true);
      expect(await mergeLane.getByText('回答待ち', { exact: true }).isVisible()).toBe(true);
      expect(await mergeLane.getByRole('button', { name: '回答待ち', exact: true }).count()).toBe(0);
      const first = board.getByRole('button', { name: 'Proposal 1', exact: true });
      await first.waitFor();
      await board.getByRole('button', { name: /Proposal 3/u }).waitFor();

      const manager = board.getByLabel('Manager', { exact: true });
      await manager.selectOption(beta.id);
      expect(await first.count()).toBe(0);
      expect(await board.getByRole('button', { name: /Proposal 3/u }).count()).toBe(0);
      const filter = board.getByLabel('Repository', { exact: true });
      await filter.selectOption('ui');
      expect(await preparedCard.count()).toBe(0);
      expect(await board.getByRole('button', { name: /Released goal/u }).isVisible()).toBe(true);
      await manager.selectOption('');

      const cardAnswer = board.getByRole('button', { name: '回答待ち', exact: true });
      const inbox = page.getByRole('region', { name: 'Inbox', exact: true });
      const liveWork: Goal = { ...active, activity: { status: 'running', tasks: [{ id: 'active-run', name: 'Working task' }] } };
      await cardAnswer.focus();
      current = liveWork;
      await page.clock.runFor(4_000);
      const runningLane = board.getByRole('region', { name: 'Running', exact: true });
      await runningLane.getByRole('button', { name: '回答待ち', exact: true }).and(page.locator(':focus')).waitFor();

      current = active;
      await page.clock.runFor(4_000);
      await board.getByRole('region', { name: 'Queued', exact: true }).getByRole('button', { name: '回答待ち', exact: true })
        .and(page.locator(':focus')).waitFor();
      await cardAnswer.press('Enter');
      expect(await page.locator('#surface').getAttribute('data-board-chat')).toBeNull();
      const selectedInquiry = page.getByRole('dialog', { name: '質問', exact: true });
      const closeQuestion = selectedInquiry.getByRole('button', { name: '詳細を閉じる', exact: true });
      await closeQuestion.and(page.locator(':focus')).waitFor();
      const markdown = selectedInquiry.getByText('Observed output', { exact: true });
      const answer = selectedInquiry.getByRole('textbox', { name: '回答', exact: true });
      await markdown.waitFor();
      expect((await markdown.boundingBox())!.y).toBeLessThan((await answer.boundingBox())!.y);
      expect(await page.locator('#inbox').getByTitle(operation.body, { exact: true }).isVisible()).toBe(true);
      expect(await selectedInquiry.getByText('Original objective', { exact: true }).isVisible()).toBe(false);
      await answer.fill('Keep the answer draft');
      current = liveWork;
      await page.clock.runFor(4_000);
      const runningAnswer = board.getByRole('region', { name: 'Running', exact: true }).getByRole('button', { name: '回答待ち', exact: true });
      await board.locator('[data-lane="running"]').getByText('Working task', { exact: true }).waitFor();
      await page.keyboard.press('Escape');
      await runningAnswer.and(page.locator(':focus')).waitFor();
      expect(await goalCard.getAttribute('aria-pressed')).toBe('false');

      await page.getByRole('button', { name: 'Inbox を開く', exact: true }).click();
      await cardAnswer.press('Enter');
      await closeQuestion.and(page.locator(':focus')).waitFor();
      await page.keyboard.press('Escape');
      await cardAnswer.and(page.locator(':focus')).waitFor();
      expect(await inbox.isVisible()).toBe(true);
      await page.getByRole('button', { name: 'Inbox を閉じる', exact: true }).click();

      await goalCard.click();
      await page.getByRole('dialog', { name: 'ゴールの詳細', exact: true }).getByRole('button', { name: 'Managerと会話', exact: true }).click();
      expect(await inbox.isVisible()).toBe(false);
      await page.getByRole('log', { name: '会話ログ' }).getByText('Previous conversation', { exact: true }).waitFor();
      const composer = page.getByRole('textbox', { name: 'メッセージ' });
      await composer.fill('Keep the selected goal draft');
      const conversationAnswer = page.getByRole('button', { name: '回答する', exact: true });
      await conversationAnswer.click();
      await closeQuestion.and(page.locator(':focus')).waitFor();
      expect(await answer.inputValue()).toBe('Keep the answer draft');
      await page.keyboard.press('Escape');
      await conversationAnswer.and(page.locator(':focus')).waitFor();

      await conversationAnswer.click();
      inquiries = [];
      await page.clock.runFor(4_000);
      await selectedInquiry.getByRole('textbox', { name: '回答', exact: true }).waitFor({ state: 'hidden' });
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: /^Inbox を/u }).and(page.locator(':focus')).waitFor();
      expect(await composer.inputValue()).toBe('Keep the selected goal draft');
      expect(await conversationAnswer.count()).toBe(0);
      current = { ...current, lane: 'merge', activity: undefined, attentionReasons: ['answer', 'paused'] };
      await page.clock.runFor(4000);
      await mergeLane.getByRole('button', { name: /Alpha ongoing goal/u }).waitFor();
      expect(await goalCard.getAttribute('aria-pressed')).toBe('true');
      expect(await composer.inputValue()).toBe('Keep the selected goal draft');
      await first.click();

      const goalsDrawer = page.getByRole('dialog', { name: '登録案の詳細', exact: true });
      await goalsDrawer.getByRole('heading', { name: 'Proposal 1', exact: true }).waitFor();
      expect(await goalsDrawer.getByRole('button', { name: '詳細を閉じる', exact: true }).and(page.locator(':focus')).isVisible()).toBe(true);
      expect(await page.getByText('Proposal details 1', { exact: true }).isVisible()).toBe(true);
      await goalsDrawer.getByRole('button', { name: '承認', exact: true }).click();
      await page.getByText('処理結果を確認しています。', { exact: true }).waitFor();
      await page.clock.runFor(4000);
      await goalsDrawer.waitFor({ state: 'hidden' });
      expect(decisions).toEqual([{ kind: 'proposal', target: 'director', proposalId: summaries[0]!.proposal.proposalId,
        revision: 1, approve: true }]);
      await goalCard.waitFor();
      await page.getByRole('heading', { name: 'Manager | alpha-repo', exact: true }).and(page.locator(':focus')).waitFor();
      expect(await goalCard.getAttribute('aria-pressed')).toBe('true');
      expect(await composer.inputValue()).toBe('Keep the selected goal draft');
      expect(await first.count()).toBe(0);

      earlierGoals = Array.from({ length: 18 }, (_, index) => ({
        ...current, id: (index + 16).toString(16).padStart(64, '0'), goalId: randomUUID(),
        title: `Earlier goal ${index + 1}`, attentionReasons: [],
      }));
      inquiries = [question];
      await page.getByRole('button', { name: 'パネルを閉じる', exact: true }).click();
      await board.getByText('Earlier goal 18', { exact: true }).waitFor();
      const retainedProposal = board.getByRole('button', { name: /Proposal 2/u });
      await retainedProposal.scrollIntoViewIfNeeded();
      await retainedProposal.focus();
      const initialCard = (await retainedProposal.boundingBox())!;
      const viewportHeight = await page.evaluate<number>('window.innerHeight');
      await page.evaluate(`window.scrollBy(0, ${initialCard.y + initialCard.height / 2 - viewportHeight})`);
      const clippedCard = (await retainedProposal.boundingBox())!;
      expect(clippedCard.y).toBeLessThan(viewportHeight);
      expect(clippedCard.y + clippedCard.height).toBeGreaterThan(viewportHeight);
      const boardScroll = await page.evaluate<number>('window.scrollY');
      expect(boardScroll).toBeGreaterThan(0);
      await page.keyboard.press('Enter');
      await goalsDrawer.getByRole('heading', { name: 'Proposal 2', exact: true }).waitFor();
      await page.keyboard.press('Escape');
      const focusedCard = retainedProposal.and(page.locator(':focus'));
      const focusedProposal = goalsDrawer.getByRole('button', { name: '詳細を閉じる', exact: true }).and(page.locator(':focus'));
      await focusedCard.waitFor();
      expect(await page.evaluate('window.scrollY')).toBe(boardScroll);

      await retainedProposal.press('Enter');
      await focusedProposal.waitFor();
      earlierGoals = [...earlierGoals, ...Array.from({ length: 24 }, (_, index) => ({
        ...current, id: (index + 64).toString(16).padStart(64, '0'), goalId: randomUUID(),
        title: `Added earlier goal ${index + 1}`, attentionReasons: [],
      }))];
      await page.clock.runFor(4_000);
      await board.getByText('Added earlier goal 24', { exact: true }).waitFor();
      await page.keyboard.press('Escape');
      await focusedCard.waitFor();
      const moved = (await focusedCard.boundingBox())!;
      expect(moved.y).toBeGreaterThanOrEqual(0);
      expect(moved.y + moved.height).toBeLessThanOrEqual(await page.evaluate('window.innerHeight'));
      expect(await page.evaluate('window.scrollY')).toBeGreaterThan(boardScroll);

      await retainedProposal.press('Enter');
      await focusedProposal.waitFor();
      proposals = proposals.filter(({ proposal }) => proposal.proposalId !== summaries[1]!.proposal.proposalId);
      await page.clock.runFor(4_000);
      await retainedProposal.waitFor({ state: 'detached' });
      await page.keyboard.press('Escape');
      const boardHeading = board.getByRole('heading', { name: 'Board', exact: true });
      await boardHeading.and(page.locator(':focus')).waitFor();
      const visibleHeading = (await boardHeading.boundingBox())!;
      expect(visibleHeading.y).toBeGreaterThanOrEqual(0);
      expect(await retainedProposal.count()).toBe(0);
      await goalCard.scrollIntoViewIfNeeded();
      await page.emulateMedia({ reducedMotion: 'reduce' });
      preparedNotices = [{
        id: 'board-new-notice', heading: '仕上げ完了 · Alpha · PR #12', detail: 'Ready to merge',
        recordedAt: '2026-12-09T00:00:00Z',
      }];
      await page.clock.runFor(4_000);
      const banner = page.getByRole('button', { name: preparedNotices[0]!.heading, exact: true });
      const nav = page.getByRole('navigation', { name: '画面の切り替え' });
      const inboxTrigger = page.getByRole('button', { name: /^Inbox を/u });
      await banner.waitFor();
      const bannerBox = (await banner.boundingBox())!;
      const navigationBox = (await nav.boundingBox())!;
      expect(bannerBox.x).toBeGreaterThanOrEqual(navigationBox.x + navigationBox.width);

      await page.setViewportSize({ width: 390, height: 500 });
      await cardAnswer.click();
      await closeQuestion.and(page.locator(':focus')).waitFor();
      const before = (await inboxTrigger.boundingBox())!;
      expect(before.x + before.width).toBeLessThanOrEqual(390);
      inquiries = [];
      await page.clock.runFor(4_000);
      await selectedInquiry.getByRole('textbox', { name: '回答', exact: true }).waitFor({ state: 'hidden' });
      await page.keyboard.press('Escape');
      await inboxTrigger.and(page.locator(':focus')).waitFor();
      const after = (await inboxTrigger.boundingBox())!;
      expect(after.x + after.width).toBeLessThanOrEqual(390);
      expect(after.y + after.height).toBeLessThanOrEqual(500);
      await banner.waitFor();
      await inboxTrigger.click();
      await inbox.getByText('回答待ちの問い合わせはありません。', { exact: true }).waitFor();
      expect(await banner.count()).toBe(0);
      await page.clock.runFor(6_001);
      await page.keyboard.press('Escape');
      await banner.click();
      const noticeDetail = page.getByRole('dialog', { name: preparedNotices[0]!.heading, exact: true });
      await noticeDetail.getByText(preparedNotices[0]!.detail, { exact: true }).waitFor();
    } finally {
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('keeps a Board conversation during partial inventory and shares repeated goal operations with Director', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-goal-operations-'));
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      server = await createWebUiServer({ globalConfigDirectory: directory,
        launch: async () => { throw new Error('The goal browser test does not launch tasks'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage({ viewport: { width: 1600, height: 900 } });
      openedPage = page;
      page.setDefaultTimeout(10_000);
      await pauseBrowserClock(page);

      const manager = { id: `manager-${'a'.repeat(64)}`, name: 'Goal control Manager', repositories: [{ id: 'r', name: 'Project' }] };
      let goal: Goal = { id: 'b'.repeat(64), goalId: 'goal-id', managerId: manager.id, repository: 'Project', repositoryId: 'r',
        title: 'Goal selected on the Board', objective: 'Keep the selected context', lane: 'work', executionStatus: 'active' };
      let inventoryPhase: 'healthy' | 'partial' | 'removed' = 'healthy';
      const actions: string[] = [];
      const receipts = new Map<string, { eventId: string; action: 'pause' | 'resume'; number: number }>();
      await page.route(/\/api\/director\/state(?:\?|$)/u, (route) => {
        const target = new URL(route.request().url()).searchParams.get('target');
        if (target === manager.id && inventoryPhase === 'partial') {
          return route.fulfill({ status: 404, json: { error: 'Partial assignment read' } });
        }
        const state: DashboardState = {
          inventory: { managers: [manager], goals: inventoryPhase === 'healthy' ? [goal] : [], inquiries: [], running: false,
            incomplete: inventoryPhase === 'partial' },
          conversation: target === null ? undefined : { running: false, incomplete: false, proposals: [], next: null,
            messages: [{ id: 'message', sequence: 1, role: 'assistant', text: 'Manager retained reply' }] },
        };
        return route.fulfill({ json: state });
      });
      await page.route('**/api/director/commands', (route) => {
        const command = route.request().postDataJSON();
        expect(command).toMatchObject({ kind: 'goal-execution', goal: goal.id });
        actions.push(command.action);
        const operationId = randomUUID();
        const eventId = randomUUID();
        receipts.set(operationId, { eventId, action: command.action, number: actions.length });
        return route.fulfill({ status: 202, json: { target: manager.id, operationId, eventId, status: 'pending' } });
      });
      await page.route(/\/api\/director\/operation\?/u, (route) => {
        const params = new URL(route.request().url()).searchParams;
        const stored = receipts.get(params.get('id') ?? '');
        if (stored === undefined || params.get('target') !== manager.id || params.get('eventId') !== stored.eventId) {
          return route.fulfill({ status: 404, json: { error: 'No receipt' } });
        }
        const pause = stored.action === 'pause';
        goal = { ...goal, executionStatus: pause ? 'paused' : 'active', attentionReasons: pause ? ['paused'] : undefined };
        return route.fulfill({ json: { status: 'completed', message: `Receipt ${stored.number}` } });
      });

      await page.goto(origin);
      await page.emulateMedia({ reducedMotion: 'reduce' });
      const leftNav = page.getByRole('complementary', { name: 'TAKT' });
      await page.getByRole('button', { name: 'Goals', exact: true }).click();
      const sidebar = page.getByRole('region', { name: 'Goals', exact: true });
      const listButton = sidebar.getByRole('button', { name: /Goal selected on the Board/u });
      const surface = page.locator('#surface');
      const navigationBox = (await leftNav.boundingBox())!;
      expect(navigationBox.x + navigationBox.width).toBeLessThanOrEqual((await surface.boundingBox())!.x);
      await listButton.click();
      const dialog = page.getByRole('dialog', { name: 'ゴールの詳細', exact: true });
      await dialog.getByRole('button', { name: '一時停止', exact: true }).click();
      await dialog.getByText('処理結果を確認しています。').waitFor();
      await page.keyboard.press('Escape');
      await listButton.and(page.locator(':focus')).waitFor();
      await page.getByRole('button', { name: 'Board', exact: true }).click();
      await page.locator('#board').getByRole('button', { name: /Goal selected on the Board/u }).click();
      await page.getByRole('dialog', { name: 'ゴールの詳細', exact: true }).getByRole('button', { name: 'Managerと会話', exact: true }).click();
      const details = page.locator('#goal-details');
      const log = page.getByRole('log', { name: '会話ログ' });
      await log.getByText('Manager retained reply').waitFor();
      await details.locator('summary').click();
      expect(await details.getByRole('button', { name: '一時停止', exact: true }).isDisabled()).toBe(true);
      await page.clock.runFor(4_000);

      await details.getByRole('button', { name: '再開', exact: true }).click();
      await details.getByText('処理結果を確認しています。').waitFor();
      await page.clock.runFor(4_000);
      await details.getByText('Receipt 2', { exact: true }).waitFor();
      const input = page.getByRole('textbox', { name: 'メッセージ' });
      await input.fill('Board draft retained');
      inventoryPhase = 'partial';
      await page.clock.runFor(4_000);
      await page.getByText('一部のデータを読み込めませんでした。', { exact: true }).waitFor();
      expect(await details.locator('summary').isVisible()).toBe(true);
      expect(await log.getByText('Manager retained reply').isVisible()).toBe(true);
      expect(await input.inputValue()).toBe('Board draft retained');
      expect(await page.getByRole('button', { name: '送信', exact: true }).isDisabled()).toBe(true);

      inventoryPhase = 'healthy';
      await page.clock.runFor(4_000);
      await details.getByRole('button', { name: '一時停止', exact: true }).click();
      await details.getByText('処理結果を確認しています。').waitFor();
      await page.clock.runFor(4_000);
      await details.getByText('Receipt 3', { exact: true }).waitFor();
      expect(actions).toEqual(['pause', 'resume', 'pause']);
      expect(await input.inputValue()).toBe('Board draft retained');
      inventoryPhase = 'removed';
      await page.clock.runFor(4_000);
      await input.waitFor({ state: 'hidden' });
    } finally {
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('opens each active Board run in Agents without switching to the goal conversation', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-board-runs-'));
    const pendingDiagram = deferResponse();
    const diagramStarted = deferResponse();
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    try {
      server = await createWebUiServer({ globalConfigDirectory: directory, launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage({ viewport: { width: 1280, height: 760 } });
      openedPage = page;
      page.setDefaultTimeout(10_000);
      const manager = { id: `manager-${'a'.repeat(64)}`, name: 'Project', repositories: [{ id: 'project', name: 'project' }] };
      const local = { id: '1'.repeat(64), name: 'Local build', managerId: manager.id, repository: 'project', status: 'running' as const };
      const remote = { ...local, id: '2'.repeat(64), name: 'Remote review' };
      const taskName = 'Queued check';
      let remoteAvailable = true;
      const workers: Worker[] = [
        { name: 'builtin', kind: 'builtin', status: 'ready', tasks: [local] },
        { name: 'Remote node', kind: 'remote', status: 'connected', tasks: [remote] },
      ];
      const goal: Goal = { id: '3'.repeat(64), goalId: randomUUID(), managerId: manager.id, repository: 'project', repositoryId: 'project',
        title: 'Parallel delivery', objective: 'Run the build and the review', lane: 'work', executionStatus: 'active',
        activity: { status: 'running', tasks: [
          { id: local.id, name: local.name, workflow: 'build', run: { taskId: local.id, workerName: workers[0]!.name } },
          { id: remote.id, name: remote.name, workflow: 'review', run: { taskId: remote.id, workerName: workers[1]!.name } },
          { id: '4'.repeat(64), name: taskName },
        ] } };
      const requestedLogs: Array<{ task: string | null; agent: string | null }> = [];
      const requestedDiagrams: Array<string | null> = [];
      const busyMessage = 'Workflowを読み取り中です。少し待ってからフローを開き直してください。';
      let localDiagram: 'ready' | 'busy' | 'pending' = 'ready';
      let cancelledDiagram: Promise<void> | undefined;
      let logAvailable = true;
      await page.route(/\/api\/director\/state(?:\?|$)/u, (route) => {
        const state: DashboardState = { inventory: { managers: [manager], goals: [goal], inquiries: [], running: false, incomplete: false },
          conversation: { messages: [], next: null, running: false, incomplete: false, proposals: [] } };
        return route.fulfill({ json: state });
      });
      await page.route('**/api/director/workers', (route) => route.fulfill({ json: {
        workers: remoteAvailable ? workers : workers.map((worker) => worker.kind === 'remote' ? { ...worker, tasks: [] } : worker),
      } }));
      await page.route(/\/api\/director\/log\?/u, (route) => {
        const params = new URL(route.request().url()).searchParams;
        const task = params.get('task');
        requestedLogs.push({ task, agent: params.get('agent') });
        if (task === null) return route.fulfill({ json: { status: 'empty' } });
        if (!logAvailable) return route.fulfill({ status: 503, json: { error: 'Temporary log error' } });
        return route.fulfill({ json: {
          status: 'available', run: { workflow: 'merge-prepare', currentStep: 'wait_ci' },
          events: [{ type: 'output', message: `Log for ${task}` }],
        } });
      });
      await page.route('**/api/director/worker-workflow?*', async (route) => {
        const task = new URL(route.request().url()).searchParams.get('task');
        requestedDiagrams.push(task);
        if (task === local.id && localDiagram === 'busy') return route.fulfill({ status: 503, json: { error: busyMessage } });
        if (task === local.id && localDiagram === 'pending') {
          diagramStarted.release();
          await pendingDiagram.promise;
          return route.abort('aborted');
        }
        if (task === remote.id) return route.fulfill({ json: { name: 'review', initialStep: 'step:0', currentStep: 0,
          steps: [{ name: 'step:0', title: 'publish' }] } });
        return route.fulfill({ json: { name: 'merge-prepare', initialStep: 'step:0', currentStep: 1, steps: [
          { name: 'step:0', title: 'sync', rules: [{ condition: 'Synced', next: 'step:1' }] },
          { name: 'step:1', title: 'wait_ci', rules: [{ condition: 'CI passed', next: 'step:2' }] },
          { name: 'step:2', title: 'finish', rules: [{ condition: 'Prepared', next: 'COMPLETE' }] },
        ] } });
      });

      await page.goto(origin);
      const boardNav = page.getByRole('button', { name: 'Board', exact: true });
      const board = page.getByRole('region', { name: 'Board', exact: true });
      const agents = page.getByRole('region', { name: 'Agents', exact: true });
      for (const task of [local, remote]) {
        await boardNav.click();
        await board.getByText(taskName, { exact: true }).waitFor();
        expect(await board.getByRole('button', { name: new RegExp(taskName) }).count()).toBe(0);
        await board.getByRole('button', { name: `${task.name} をAgentsで開く`, exact: true }).press('Enter');
        await agents.getByRole('heading', { name: task.name, exact: true }).waitFor();
        await agents.getByText(`Log for ${task.id}`, { exact: true }).waitFor();
        expect(requestedLogs.at(-1)).toEqual({ task: task.id, agent: null });
        expect(requestedDiagrams).toEqual(task === local ? [] : [local.id, local.id, local.id, local.id]);
        if (task === local) {
          const trigger = agents.getByRole('button', { name: 'merge-prepare のフローを表示' });
          await trigger.click();
          const dialog = page.getByRole('dialog', { name: 'merge-prepare のフロー' });
          await dialog.getByText('現在のステップ（フローを開いた時点） wait_ci').waitFor();
          const runningStep = dialog.getByRole('button', { name: 'wait_ci のステップを開く', exact: true });
          const nextStep = dialog.getByRole('button', { name: 'finish のステップを開く', exact: true });
          const stepDetails = dialog.getByRole('dialog', { name: 'ステップの詳細', exact: true });
          const complete = dialog.locator('.workflow-diagram-card[data-kind="complete"]')
            .filter({ has: page.getByText('完了', { exact: true }) });
          const cardStyle = (card: Locator, property: 'boxShadow' | 'borderTopColor') => card.evaluate((element, propertyName) => {
            const browser = globalThis as typeof globalThis & {
              getComputedStyle(node: unknown): Record<typeof propertyName, string>;
            };
            return browser.getComputedStyle(element)[propertyName];
          }, property);
          const runningStepHighlight = await cardStyle(runningStep, 'boxShadow');
          const runningStepBorder = await cardStyle(runningStep, 'borderTopColor');
          const completeBorder = await cardStyle(complete, 'borderTopColor');
          expect(runningStepHighlight).not.toBe('none');
          expect(completeBorder).not.toBe(runningStepBorder);
          expect(await runningStep.getAttribute('aria-current')).toBe('step');
          await nextStep.press('Enter');
          await stepDetails.getByRole('heading', { name: 'finish', exact: true }).waitFor();
          expect(await runningStep.getAttribute('aria-current')).toBe('step');
          expect(await nextStep.getAttribute('aria-current')).toBeNull();
          await stepDetails.getByRole('button', { name: '閉じる', exact: true }).click();
          await stepDetails.waitFor({ state: 'hidden' });
          expect(await runningStep.getAttribute('aria-current')).toBe('step');
          await runningStep.press('Enter');
          await stepDetails.getByRole('button', { name: 'finish', exact: true }).press('Enter');
          await nextStep.and(page.locator(':focus')).waitFor();
          expect(await runningStep.getAttribute('aria-current')).toBe('step');
          expect(await cardStyle(runningStep, 'boxShadow')).toBe(runningStepHighlight);
          expect(await nextStep.getAttribute('aria-current')).toBeNull();
          await nextStep.press('Enter');
          await stepDetails.getByRole('button', { name: '完了', exact: true }).press('Enter');
          await complete.and(page.locator(':focus')).waitFor();
          expect(await cardStyle(complete, 'borderTopColor')).toBe(runningStepBorder);
          expect(await runningStep.getAttribute('aria-current')).toBe('step');
          expect(await cardStyle(runningStep, 'boxShadow')).toBe(runningStepHighlight);
          await runningStep.press('Enter');
          expect(await cardStyle(complete, 'borderTopColor')).toBe(completeBorder);
          await stepDetails.getByRole('button', { name: '閉じる', exact: true }).click();
          await page.keyboard.press('Escape');
          await dialog.waitFor({ state: 'hidden' });
          expect(await trigger.evaluate((element) => document.activeElement === element)).toBe(true);
          await agents.getByText(`Log for ${task.id}`, { exact: true }).waitFor();

          await trigger.click();
          await dialog.getByText('現在のステップ（フローを開いた時点） wait_ci').waitFor();
          logAvailable = false;
          await page.locator('#agent-log').waitFor({ state: 'hidden' });
          expect(await dialog.isVisible()).toBe(true);
          expect(await runningStep.getAttribute('aria-current')).toBe('step');
          await page.keyboard.press('Escape');
          await dialog.waitFor({ state: 'hidden' });
          await agents.getByRole('heading', { name: 'Local Worker', exact: true }).and(page.locator(':focus')).waitFor();
          logAvailable = true;
          await trigger.waitFor();

          localDiagram = 'busy';
          await trigger.click();
          await dialog.getByText(busyMessage, { exact: true }).waitFor();
          const close = dialog.getByRole('button', { name: '閉じる', exact: true });
          await close.click();
          await trigger.and(page.locator(':focus')).waitFor();

          localDiagram = 'pending';
          cancelledDiagram = page.waitForEvent('requestfailed', (request) => {
            const url = new URL(request.url());
            return url.pathname === '/api/director/worker-workflow' && url.searchParams.get('task') === local.id;
          }).then(() => undefined);
          await trigger.click();
          await diagramStarted.promise;
          await dialog.getByText('実行時のWorkflowを読み込み中').waitFor();
          await close.click();
          await dialog.waitFor({ state: 'hidden' });
        } else {
          await agents.getByRole('button', { name: 'merge-prepare のフローを表示' }).click();
          const dialog = page.getByRole('dialog', { name: 'merge-prepare のフロー' });
          await dialog.getByText('現在のステップ（フローを開いた時点） publish').waitFor();
          expect(requestedDiagrams.at(-1)).toBe(remote.id);
          await cancelledDiagram;
          await page.keyboard.press('Escape');
          await dialog.waitFor({ state: 'hidden' });
        }
      }
      remoteAvailable = false;
      await boardNav.click();
      await board.waitFor();
      requestedLogs.length = 0;
      await board.getByRole('button', { name: `${remote.name} をAgentsで開く`, exact: true }).click();
      await agents.getByText('Boardで選んだ実行は終了したか、取得できません。', { exact: true }).waitFor();
      expect(await agents.getByRole('button', { name: '会話を開く', exact: true }).count()).toBe(0);
      expect(requestedLogs).toEqual([]);
    } finally {
      pendingDiagram.release();
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('selects assigned runs from the Worker tree and interrupts the selected Director or Manager response', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-worker-runs-'));
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    let releaseSend!: () => void;
    const sent = new Promise<void>((resolve) => { releaseSend = resolve; });
    let releaseWorkers!: () => void;
    const waitForWorkers = new Promise<void>((resolve) => { releaseWorkers = resolve; });
    const staleManagerInterrupt = deferResponse();
    const managerInterrupt = deferResponse();
    try {
      server = await createWebUiServer({ globalConfigDirectory: directory,
        launch: async () => { throw new Error('The Worker browser test does not launch tasks'); } });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage({ viewport: { width: 1366, height: 900 } });
      openedPage = page;
      page.setDefaultTimeout(10_000);
      await pauseBrowserClock(page);
      const refreshSnapshot = () => page.locator('html').dispatchEvent('visibilitychange', { bubbles: true });
      const waitForSnapshot = (target: string) => page.waitForResponse((response) => {
        const { pathname, searchParams } = new URL(response.url());
        return pathname === '/api/director/state' && searchParams.get('target') === target;
      });
      const waitForInterrupt = (target: string, status: number) => page.waitForResponse((response) => {
        const request = response.request();
        if (response.status() !== status || request.method() !== 'POST' || !request.url().endsWith('/api/director/commands')) return false;
        const command = request.postDataJSON();
        return command.kind === 'interrupt-response' && command.target === target;
      });
      const alpha = { id: `manager-${'a'.repeat(64)}`, name: 'Alpha', repositories: [] };
      const beta = { id: `manager-${'b'.repeat(64)}`, name: 'Beta', repositories: [] };
      const gamma = { id: `manager-${'c'.repeat(64)}`, name: 'Gamma', repositories: [] };
      const firstTask = { id: '1'.repeat(64), name: 'First run', managerId: alpha.id, repository: 'Docs', status: 'running' as const };
      const secondTask = { id: '2'.repeat(64), name: 'Second run', managerId: beta.id, repository: 'API', status: 'running' as const };
      const remoteTask = { id: '3'.repeat(64), name: 'Remote run', managerId: beta.id, repository: 'API', status: 'running' as const };
      let localTasks: Worker['tasks'] = [firstTask, secondTask];
      let holdWorkers = false;
      const firstManagerTurn = { operationId: '11111111-1111-4111-8111-111111111111', generation: 1 };
      let run = firstManagerTurn;
      const successor = { operationId: '22222222-2222-4222-8222-222222222222', generation: 2 };
      const accepted = '33333333-3333-4333-8333-333333333333';
      let includeAccepted = false;
      const directorTurn = { operationId: randomUUID(), generation: 1 };
      let directorRunning = true;
      let directorProgress: NonNullable<DashboardState['conversation']>['responseProgress'];
      const legacyActivity = { label: 'Previous progress', events: [{ label: 'Previous progress', at: Date.now() }] };
      let includeLegacyActivity = true;
      const managerTool = { id: 'manager-tool', tool: 'Grep', operation: 'example', status: 'running' as const };
      const currentError = 'Could not interrupt the current response';
      const staleError = 'Observed response already ended';
      const laterResponse = { operationId: randomUUID(), generation: 3 };
      const aborts: unknown[] = [];
      await page.route(/\/api\/director\/state(?:\?|$)/u, (route) => {
        const target = new URL(route.request().url()).searchParams.get('target');
        const response = target === alpha.id ? run : target === 'director' && directorRunning ? directorTurn : undefined;
        const state: DashboardState = {
          inventory: { managers: [alpha, beta, gamma], goals: [], inquiries: [], running: false, incomplete: false },
          conversation: target === null ? undefined : { running: response !== undefined, incomplete: false, proposals: [], next: null,
            runningResponse: response, queuedMessages: target === alpha.id && includeAccepted && run === firstManagerTurn ? 1 : 0,
            responseProgress: target === 'director' && directorRunning ? directorProgress
              : target === alpha.id && run === firstManagerTurn ? { tools: [managerTool] } : undefined,
            ...(target === 'director' && includeLegacyActivity ? { responseActivity: legacyActivity } : {}),
            messages: [
              ...(includeAccepted ? [{ id: accepted, sequence: 1, role: 'user' as const, text: 'Next response' }] : []),
              ...(run === successor ? [{ id: successor.operationId, sequence: 2, role: 'assistant' as const, text: 'Successor is active' }] : []),
              ...(run === laterResponse ? [{ id: laterResponse.operationId, sequence: 3, role: 'user' as const, text: 'Later response is active' }] : []),
            ] },
        };
        return route.fulfill({ json: state });
      });
      await page.route('**/api/director/workers', async (route) => {
        if (holdWorkers) await waitForWorkers;
        return route.fulfill({ json: { workers: [
          { kind: 'builtin', name: 'builtin', status: 'ready', tasks: localTasks },
          { kind: 'remote', name: 'Remote node', status: 'connected', tasks: [remoteTask] },
        ] } });
      });
      await page.route(/\/api\/director\/log\?/u, (route) => {
        const task = new URL(route.request().url()).searchParams.get('task');
        if (task === null) return route.fulfill({ json: { status: 'empty' } });
        return [firstTask, secondTask, remoteTask].some(({ id }) => id === task)
          ? route.fulfill({ json: { status: 'available', events: [{ type: 'output', message: `Log for ${task}` }] } })
          : route.fulfill({ status: 404, json: { error: 'Unknown task' } });
      });
      await page.route('**/api/director/commands', async (route) => {
        const command = route.request().postDataJSON();
        if (command.kind === 'message') {
          await sent;
          return route.fulfill({ status: 202, json: { operationId: accepted } });
        }
        aborts.push(command);
        if (command.target === 'director') {
          return route.fulfill({ status: 202, json: { operationId: directorTurn.operationId } });
        }
        if (aborts.length === 2) return route.fulfill({ status: 503, json: { error: currentError } });
        if (command.operationId === firstManagerTurn.operationId) {
          await staleManagerInterrupt.promise;
          return route.fulfill({ status: 409, json: { error: staleError } });
        }
        await managerInterrupt.promise;
        return route.fulfill({ status: 202, json: { operationId: successor.operationId } });
      });

      await page.goto(origin);
      const responding = page.getByText('応答中', { exact: true });
      await responding.waitFor();
      const directorComposer = page.getByRole('textbox', { name: 'メッセージ' });
      await directorComposer.fill('Retain the Director draft');
      const noProgressSnapshot = waitForSnapshot('director');
      includeLegacyActivity = false;
      await refreshSnapshot();
      await (await noProgressSnapshot).finished();
      expect(await directorComposer.inputValue()).toBe('Retain the Director draft');
      const animation = () => page.evaluate<string>(
        "getComputedStyle(document.querySelector('.response-indicator-dots > span')).animationName",
      );
      expect(await animation()).not.toBe('none');
      await page.emulateMedia({ reducedMotion: 'reduce' });
      expect(await animation()).toBe('none');
      const turnStatus = page.locator('#turn-status');
      const goalCheck = { id: 'read-tool', tool: 'Read', operation: 'goal.md', status: 'success' as const,
        durationMs: 20, preview: 'Goal details' };
      const managerContact = { id: 'manager-contact', tool: 'Bash', operation: 'printf ready', status: 'running' as const };
      directorProgress = { label: 'ツールを実行中', tools: [goalCheck, managerContact] };
      await refreshSnapshot();
      const toolList = turnStatus.getByRole('list', { name: 'ツールの進行状況', exact: true });
      const bashRow = toolList.getByRole('listitem').filter({ hasText: 'printf ready' });
      const readRow = toolList.getByRole('listitem').filter({ hasText: 'goal.md' });
      await bashRow.getByText('実行中', { exact: true }).waitFor();
      expect(await readRow.getByText('成功', { exact: true }).isVisible()).toBe(true);
      expect(await readRow.getByText('20 ms', { exact: true }).isVisible()).toBe(true);
      expect(await readRow.getByText(goalCheck.preview, { exact: true }).isVisible()).toBe(true);
      expect(await toolList.getByRole('listitem').count()).toBe(2);
      expect(await page.getByRole('log', { name: '会話ログ' }).getByText(goalCheck.preview, { exact: true }).count()).toBe(0);

      const finished = { ...managerContact, status: 'failure' as const, durationMs: 50, preview: 'Process failed' };
      directorProgress = { label: '返答を作成中', tools: [goalCheck, finished] };
      await refreshSnapshot();
      await bashRow.getByText('失敗', { exact: true }).waitFor();
      expect(await bashRow.getByText(finished.preview, { exact: true }).isVisible()).toBe(true);
      expect(await bashRow.getByText('実行中', { exact: true }).count()).toBe(0);
      expect(await toolList.getByRole('listitem').count()).toBe(2);
      directorProgress = undefined;
      includeLegacyActivity = true;
      await refreshSnapshot();
      await toolList.waitFor({ state: 'hidden' });
      await responding.waitFor();
      expect(await directorComposer.inputValue()).toBe('Retain the Director draft');
      const stopping = turnStatus.getByText('中断中', { exact: true });
      const directorAccepted = waitForInterrupt('director', 202);
      const directorSnapshot = waitForSnapshot('director');
      await directorComposer.press('Escape');
      await directorAccepted;
      await (await directorSnapshot).finished();
      await stopping.waitFor();
      expect(await page.locator('#turn-status').getByText(/順番待ち/u).count()).toBe(0);
      expect(await responding.count()).toBe(0);
      await directorComposer.press('Escape');
      expect(aborts).toEqual([{ kind: 'interrupt-response', target: 'director', ...directorTurn }]);
      directorRunning = false;
      await refreshSnapshot();
      await turnStatus.waitFor({ state: 'hidden' });

      await page.getByRole('button', { name: 'Agents', exact: true }).click();
      const tree = page.locator('#agent-tree');
      const first = tree.getByRole('button', { name: /First run/u });
      const second = tree.getByRole('button', { name: /Second run/u });
      const remote = tree.getByRole('button', { name: /Remote run/u });
      await first.waitFor();
      const alphaNode = tree.getByRole('button', { name: 'Alpha 作業中', exact: true });
      expect(await alphaNode.locator('.agent-state').textContent()).toBe('作業中');
      expect(await tree.getByRole('button', { name: 'Gamma 待機中', exact: true }).locator('.agent-state').textContent()).toBe('待機中');
      expect(await first.count()).toBe(1);
      expect(await second.count()).toBe(1);
      const managerName = (run: ReturnType<typeof tree.getByRole>) => run.locator('xpath=ancestor::li[3]/button').textContent();
      expect(await managerName(first)).toContain('Alpha');
      expect(await managerName(second)).toContain('Beta');
      await remote.click();
      await page.getByText(`Log for ${remoteTask.id}`, { exact: true }).waitFor();
      await first.click();
      await page.getByText(`Log for ${firstTask.id}`, { exact: true }).waitFor();
      await second.click();
      await page.getByText(`Log for ${secondTask.id}`, { exact: true }).waitFor();
      localTasks = [firstTask];
      await refreshSnapshot();
      await second.waitFor({ state: 'hidden' });
      expect(await page.getByText(`Log for ${firstTask.id}`, { exact: true }).count()).toBe(0);
      expect(await page.getByText(`Log for ${secondTask.id}`, { exact: true }).count()).toBe(0);

      await page.getByRole('button', { name: 'Chat', exact: true }).click();
      holdWorkers = true;
      localTasks = [];
      await page.getByRole('button', { name: 'Agents', exact: true }).click();
      await tree.getByRole('button', { name: 'Alpha 実行状況不明', exact: true }).waitFor();
      expect(await first.count()).toBe(0);
      holdWorkers = false;
      releaseWorkers();
      await tree.getByRole('button', { name: 'Alpha 待機中', exact: true }).waitFor();
      localTasks = [firstTask];
      await refreshSnapshot();
      await alphaNode.click();
      await page.getByRole('button', { name: '会話を開く', exact: true }).click();
      const composer = page.getByRole('textbox', { name: 'メッセージ' });
      await page.getByText('応答中', { exact: true }).waitFor();
      await toolList.getByText('Grep', { exact: true }).waitFor();
      expect(await toolList.getByText('Bash', { exact: true }).count()).toBe(0);
      await composer.fill('Next response');
      await page.getByRole('button', { name: '送信', exact: true }).click();
      await page.getByText('送信中', { exact: true }).waitFor();
      releaseSend();
      await page.getByText('受付済み', { exact: true }).waitFor();
      includeAccepted = true;
      await refreshSnapshot();
      await page.getByText(/順番待ち 1件/u).waitFor();
      expect(await page.getByText('受付済み', { exact: true }).count()).toBe(0);

      await page.getByRole('button', { name: /^Inbox を/u }).click();
      await page.keyboard.press('Escape');
      await page.getByRole('region', { name: 'Inbox', exact: true }).waitFor({ state: 'hidden' });
      await page.getByRole('button', { name: 'Inbox を開く', exact: true }).and(page.locator(':focus')).waitFor();
      expect(aborts).toHaveLength(1);
      await composer.focus();
      const input = await page.context().newCDPSession(page);
      await input.send('Input.imeSetComposition', { text: '入力中', selectionStart: 3, selectionEnd: 3 });
      await page.keyboard.press('Escape');
      expect(aborts).toHaveLength(1);
      await input.send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 });
      const firstAbort = waitForInterrupt(alpha.id, 503);
      await composer.press('Escape');
      await firstAbort;
      const error = page.getByText(currentError, { exact: true });
      await error.waitFor();
      await responding.waitFor();

      const staleAbort = waitForInterrupt(alpha.id, 409);
      await composer.press('Escape');
      await stopping.waitFor();
      await error.waitFor({ state: 'hidden' });
      run = successor;
      await refreshSnapshot();
      await page.getByText('Successor is active', { exact: true }).waitFor();
      await toolList.waitFor({ state: 'hidden' });
      const afterStaleAbort = waitForSnapshot(alpha.id);
      staleManagerInterrupt.release();
      await staleAbort;
      await (await afterStaleAbort).finished();
      expect(await page.getByText(staleError, { exact: true }).count()).toBe(0);
      await responding.waitFor();

      const stopped = waitForInterrupt(alpha.id, 202);
      await composer.press('Escape');
      await stopping.waitFor();
      run = laterResponse;
      await refreshSnapshot();
      await page.getByText('Later response is active', { exact: true }).waitFor();
      expect(await stopping.count()).toBe(0);
      await responding.waitFor();
      const afterAccepted = waitForSnapshot(alpha.id);
      managerInterrupt.release();
      await stopped;
      await (await afterAccepted).finished();
      expect(await page.locator('#turn-status').getByText(/順番待ち/u).count()).toBe(0);
      expect(await responding.isVisible()).toBe(true);
      expect(await stopping.count()).toBe(0);
      expect(aborts).toEqual([
        { kind: 'interrupt-response', target: 'director', ...directorTurn },
        { kind: 'interrupt-response', target: alpha.id, ...firstManagerTurn },
        { kind: 'interrupt-response', target: alpha.id, ...firstManagerTurn },
        { kind: 'interrupt-response', target: alpha.id, ...successor },
      ]);
    } finally {
      releaseSend();
      releaseWorkers();
      staleManagerInterrupt.release();
      managerInterrupt.release();
      await closeBrowserFixture(openedPage, server);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  browserRegressionTest('opens prepared notices from the banner and keeps Inbox focused on inquiries', async () => {
    const globalConfigDirectory = mkdtempSync(join(tmpdir(), 'takt-browser-prepared-notices-'));
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let openedPage: Page | undefined;
    const initialState = deferResponse();
    try {
      server = await createWebUiServer({
        globalConfigDirectory,
        launch: async () => { throw new Error('The prepared notice test does not launch tasks'); },
      });
      const origin = await listenWebUiServer(server, 0);
      const page = await openBrowserPage({ viewport: { width: 390, height: 760 }, isMobile: true, hasTouch: true });
      openedPage = page;
      page.setDefaultTimeout(10_000);
      await pauseBrowserClock(page);

      const notice: PreparedNotice = {
        id: 'prepared-first', heading: '仕上げ完了 · Project · PR #7', recordedAt: '2026-12-09T00:00:00Z',
        detail: '## チェック完了\n\n**確認済みの変更**',
        pullRequest: { url: 'https://github.com/example/project/pull/7', number: 7 },
      };
      const incoming: PreparedNotice = {
        id: 'prepared-second', heading: '仕上げ完了 · Project · PR #8', recordedAt: '2026-12-09T00:01:00Z',
        detail: '次の変更が完了しました。',
      };
      const expiring = { ...incoming, id: 'prepared-third', heading: '仕上げ完了 · Project · PR #9', recordedAt: '2026-12-09T00:02:00Z' };
      const held = { ...incoming, id: 'prepared-fourth', heading: '仕上げ完了 · Project · PR #10', recordedAt: '2026-12-09T00:03:00Z' };
      const queued = { ...incoming, id: 'prepared-fifth', heading: '仕上げ完了 · Project · PR #11', recordedAt: '2026-12-09T00:04:00Z' };
      const clicked = { ...incoming, id: 'prepared-sixth', heading: '仕上げ完了 · Project · PR #12', recordedAt: '2026-12-09T00:05:00Z',
        detail: '**通知から開いた変更**', pullRequest: { url: 'https://github.com/example/project/pull/12', number: 12 } };
      const discarded = { ...incoming, id: 'prepared-seventh', heading: '仕上げ完了 · Project · PR #13', recordedAt: '2026-12-09T00:06:00Z' };
      const task = { id: 'e'.repeat(64), kind: 'operation' as const, body: '実行結果を確認してください。', operation: { toolName: 'verify', args: '{}' } };
      const question = { id: 'f'.repeat(64), kind: 'question' as const, body: '手順を承認しますか？' };
      const commands: unknown[] = [];
      const receipt = { target: 'director', operationId: randomUUID(), eventId: randomUUID(), status: 'pending' };
      let inquiries: DashboardState['inventory']['inquiries'] = [];
      let inventoryIncomplete = false;
      let preparedNotices: PreparedNotice[] | undefined;
      await page.route(/\/api\/director\/state(?:\?|$)/u, async (route) => {
        await initialState.promise;
        const target = new URL(route.request().url()).searchParams.get('target');
        const state: DashboardState = {
          inventory: { managers: [], goals: [], inquiries, running: false, incomplete: inventoryIncomplete },
          preparedNotices,
          conversation: target === null ? undefined : {
            messages: [], next: null, running: false, incomplete: false, proposals: [],
          },
        };
        return route.fulfill({ json: state });
      });

      await page.route('**/api/director/commands', (route) => {
        commands.push(route.request().postDataJSON());
        return route.fulfill({ status: 202, json: receipt });
      });
      await page.route(/\/api\/director\/operation\?/u, (route) => {
        const params = new URL(route.request().url()).searchParams;
        expect(Object.fromEntries(params)).toEqual({ target: receipt.target, id: receipt.operationId, eventId: receipt.eventId });
        inquiries = [];
        return route.fulfill({ json: { status: 'completed' } });
      });

      await page.goto(origin);
      const banner = page.locator('.prepared-notice-banner');
      const inboxButton = page.getByRole('button', { name: /^Inbox を/u });
      const focusedInboxButton = inboxButton.and(page.locator(':focus'));
      const inbox = page.getByRole('region', { name: 'Inbox', exact: true });
      const loading = inbox.getByRole('status').filter({ hasText: '読み込み中' });
      const empty = inbox.getByText('回答待ちの問い合わせはありません。', { exact: true });
      await inboxButton.click();
      await loading.waitFor({ timeout: 2_000 });
      expect(await empty.count()).toBe(0);
      initialState.release();
      await empty.waitFor();
      expect(await loading.count()).toBe(0);
      expect(await inbox.getByRole('listitem').count()).toBe(0);
      preparedNotices = [notice];
      inquiries = [question];
      await page.locator('html').dispatchEvent('visibilitychange', { bubbles: true });
      await inbox.getByTitle(question.body, { exact: true }).waitFor();
      await page.keyboard.press('Escape');
      await inbox.waitFor({ state: 'hidden' });
      expect(await banner.count()).toBe(0);

      await inboxButton.click();
      await inbox.getByTitle(question.body, { exact: true }).waitFor();
      inquiries = [task, question];
      preparedNotices = [incoming, notice];
      await page.locator('html').dispatchEvent('visibilitychange', { bubbles: true });
      await inbox.getByTitle(task.body, { exact: true }).waitFor();
      await page.clock.runFor(6_001);
      expect(await banner.count()).toBe(0);
      await page.keyboard.press('Escape');
      await banner.filter({ hasText: incoming.heading }).waitFor();
      await page.clock.runFor(6_001);
      await banner.waitFor({ state: 'hidden' });
      await inboxButton.click();
      await inbox.getByTitle(question.body, { exact: true }).waitFor();
      await page.keyboard.press('Escape');
      await inbox.waitFor({ state: 'hidden' });
      expect(await banner.count()).toBe(0);

      await page.setViewportSize({ width: 320, height: 760 });
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await focusedInboxButton.waitFor();
      const compactGoals = page.getByRole('button', { name: 'Goals', exact: true });
      await compactGoals.click();
      inventoryIncomplete = true;
      inquiries = [task];
      preparedNotices = [expiring, incoming, notice];
      await page.locator('html').dispatchEvent('visibilitychange', { bubbles: true });
      await inboxButton.getByText('1', { exact: true }).waitFor();
      await banner.waitFor({ state: 'hidden' });
      await page.clock.runFor(6_001);
      expect(await banner.isVisible()).toBe(false);
      await page.keyboard.press('Escape');
      await banner.filter({ hasText: expiring.heading }).waitFor({ timeout: 2_000 });
      const box = (await banner.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(320);
      expect(await page.evaluate("getComputedStyle(document.querySelector('.prepared-notice-banner')).animationName")).toBe('none');
      await page.clock.runFor(5_999);
      expect(await banner.isVisible()).toBe(true);
      await page.clock.runFor(2);
      await banner.waitFor({ state: 'hidden' });
      await page.clock.fastForward(5_000);
      expect(await banner.count()).toBe(0);

      await page.emulateMedia({ reducedMotion: 'no-preference' });
      const simultaneous = { ...expiring, id: 'prepared-third-b', heading: '仕上げ完了 · Project · PR #9b' };
      inventoryIncomplete = false;
      inquiries = [];
      preparedNotices = [held, simultaneous, expiring, incoming, notice];
      await page.clock.fastForward(5_000);
      const heldBanner = banner.filter({ hasText: held.heading });
      await heldBanner.waitFor();
      expect(await banner.count()).toBe(1);
      expect(await page.evaluate("getComputedStyle(document.querySelector('.prepared-notice-banner')).animationName")).toBe('notice-enter');
      await heldBanner.focus();
      inquiries = [task];
      preparedNotices = [queued, held, simultaneous, expiring, incoming];
      await page.clock.fastForward(5_000);
      await inboxButton.getByText('1', { exact: true }).waitFor();
      await heldBanner.and(page.locator(':focus')).waitFor();
      inquiries = [task, question];
      preparedNotices = [clicked, queued, held, simultaneous, expiring];
      await page.clock.fastForward(5_000);
      await inboxButton.getByText('2', { exact: true }).waitFor();
      await heldBanner.and(page.locator(':focus')).waitFor();

      await inboxButton.focus();
      const clickedBanner = banner.filter({ hasText: clicked.heading });
      await clickedBanner.waitFor({ timeout: 2_000 });
      expect(await banner.count()).toBe(1);
      await page.clock.runFor(5_000);
      await clickedBanner.focus();
      inquiries = [task];
      preparedNotices = [discarded, queued, held, simultaneous, expiring];
      await page.clock.fastForward(5_000);
      await inboxButton.getByText('1', { exact: true }).waitFor();
      await clickedBanner.and(page.locator(':focus')).waitFor();
      await clickedBanner.press('Enter');
      const noticeDetail = page.getByRole('dialog', { name: clicked.heading, exact: true });
      await noticeDetail.getByText('通知から開いた変更', { exact: true }).waitFor();
      await noticeDetail.getByRole('button', { name: '詳細を閉じる', exact: true }).and(page.locator(':focus')).waitFor();
      expect(await noticeDetail.getByRole('link', { name: 'PR #12' }).getAttribute('href')).toBe(clicked.pullRequest.url);
      expect(await noticeDetail.getByRole('link', { name: 'PR #12' }).getAttribute('target')).toBe('_blank');
      await page.keyboard.press('Escape');
      await focusedInboxButton.waitFor();
      const waiting = inbox.getByRole('region', { name: '回答待ち' });
      expect(await inbox.getByRole('listitem').count()).toBe(1);
      await waiting.getByTitle(task.body, { exact: true }).click();
      const operation = page.getByRole('dialog', { name: '操作依頼', exact: true });
      await operation.getByLabel('結果').selectOption('completed');
      await operation.getByRole('button', { name: '回答を送信' }).click();
      await operation.getByRole('status').filter({ hasText: '処理結果を確認' }).waitFor();
      await page.clock.runFor(4_001);
      await operation.getByText(/回答が保存されました。/u).waitFor();
      await page.keyboard.press('Escape');
      await focusedInboxButton.waitFor();
      expect(commands).toEqual([{ kind: 'inquiry', inquiry: task.id, report: 'completed' }]);
      await inboxButton.click();
      await inbox.waitFor({ state: 'hidden' });
      await focusedInboxButton.waitFor();
      await page.clock.fastForward(5_000);
      expect(await banner.count()).toBe(0);
    } finally {
      initialState.release();
      await closeBrowserFixture(openedPage, server);
      rmSync(globalConfigDirectory, { recursive: true, force: true });
    }
  });

  it('renders retry task instructions as literal assistant text', async () => {
    await startRetry();
    await submitChat('/go');

    const entry = chatTranscript().querySelector('article.chat-entry-assistant');
    if (entry === null) throw new Error('Retry instruction chat entry was not rendered');
    expect(entry.querySelector('.markdown-view')).toBeNull();
    expect(entry.querySelector('p')?.textContent).toBe('updated order');
  });

  it('connects Queue, Continue, Cancel, and prose input through the production app and API modules', async () => {
    await startRetry();

    const message = document.nodes.get('#chat-message');
    const form = document.nodes.get('#chat-form');
    const reviewOptions = document.nodes.get('#chat-task-action-options');
    const languageToggle = document.nodes.get('#language-toggle');
    if (message === undefined || form === undefined || reviewOptions === undefined
      || languageToggle === undefined) {
      throw new Error('Retry DOM elements were not initialized');
    }
    message.value = '/go';
    form.requestSubmit();
    await flush();

    const reviewButtons = reviewOptions.querySelectorAll('button.chat-task-action-review-button');
    const { t } = await import('../../web-ui/public/i18n.js');
    expect(reviewOptions.textContent).toContain(t('app.taskActionReviewPrompt'));
    expect(reviewButtons.map((entry) => entry.textContent)).toEqual([
      t('app.taskActionQueue'),
      t('app.taskActionContinueEditing'),
      t('app.taskActionCancelReview'),
    ]);
    expect(document.activeElement).toBe(reviewButtons[0]);
    expect(document.nodes.get('#chat-message-status')?.textContent).toBe(t('app.taskActionReviewPrompt'));
    expect(reviewOptions.querySelector('select')?.disabled).toBe(true);
    expect(requests.filter((request) => request.path.endsWith('/actions/retry'))).toHaveLength(1);
    expect(document.nodes.get('#chat-transcript')?.textContent).toContain('updated order');

    message.focus();
    languageToggle.dispatchEvent('click');
    expect(document.activeElement).toBe(message);
    languageToggle.dispatchEvent('click');
    expect(document.activeElement).toBe(message);

    const reviewingRequestCount = requests.length;
    message.value = '説明文の /cancel 表記を修正';
    message.dispatchEvent('input');
    expect(document.nodes.get('#chat-send-button')?.disabled).toBe(true);
    form.requestSubmit();
    await flush();
    expect(requests).toHaveLength(reviewingRequestCount);

    message.value = '/cancel';
    message.dispatchEvent('input');
    expect(document.nodes.get('#chat-send-button')?.disabled).toBe(false);
    message.dispatchEvent({
      type: 'keydown',
      target: message,
      key: 'Enter',
      ctrlKey: true,
      preventDefault: () => {},
    });
    await flush();
    expect(cancelRequests).toBe(1);
    expect(reviewOptions.hidden).toBe(false);
    expect(message.value).toBe('/cancel');
    expect(document.nodes.get('#chat-send-button')?.disabled).toBe(false);

    reviewButtons[1]?.dispatchEvent('click');
    await flush();
    expect(reviewOptions.querySelectorAll('button.chat-task-action-review-button')).toHaveLength(1);
    expect(reviewOptions.querySelector('select')?.disabled).toBe(false);
    expect(requests.some((request) => request.path.endsWith('/continue'))).toBe(true);

    message.value = '/retry';
    message.dispatchEvent('input');
    form.requestSubmit();
    await flush();
    message.value = '/replay';
    message.dispatchEvent('input');
    form.requestSubmit();
    await flush();
    message.value = '/go';
    message.dispatchEvent('input');
    form.requestSubmit();
    await flush();
    expect(requests.filter((request) => request.path.endsWith('/actions/retry'))).toHaveLength(1);
    expect(messageRequests).toBe(4);

    message.value = '/cancel';
    message.dispatchEvent('input');
    form.requestSubmit();
    await flush();
    expect(cancelRequests).toBe(2);
    expect(reviewOptions.hidden).toBe(true);
    expect(message.value).toBe('');

    await startRetry();
    message.value = '/go';
    message.dispatchEvent('input');
    form.requestSubmit();
    await flush();
    const queueButtons = reviewOptions.querySelectorAll('button.chat-task-action-review-button');
    queueButtons[0]?.dispatchEvent('click');
    await flush();
    const queueRequest = requests.find((request) => request.path.endsWith('/actions/retry')
      && request.options?.body?.toString().includes('updated order again'));
    expect(queueRequest).toBeDefined();
    expect(JSON.parse(queueRequest?.options?.body?.toString() ?? '{}')).toMatchObject({
      projectId: 'project-1',
      input: 'updated order again',
      conversationId: 'retry-session',
      taskActionOptionId: 'restart:plan',
    });
    expect(messageRequests).toBe(5);
  });

  it.each(['continue', 'cancel'] as const)('sends only one request while %s is pending and allows another operation afterward', async (action) => {
    await startRetry();
    const message = document.nodes.get('#chat-message');
    const form = document.nodes.get('#chat-form');
    const reviewOptions = document.nodes.get('#chat-task-action-options');
    if (message === undefined || form === undefined || reviewOptions === undefined) {
      throw new Error('Retry DOM elements were not initialized');
    }
    message.value = '/go';
    message.dispatchEvent('input');
    form.requestSubmit();
    await flush();

    const response = deferResponse();
    if (action === 'continue') continueRequestGate = response.promise;
    else cancelRequestGate = response.promise;
    const buttonIndex = action === 'continue' ? 1 : 2;
    const reviewButtons = reviewOptions.querySelectorAll('button.chat-task-action-review-button');
    expect(reviewButtons).toHaveLength(3);
    const requestsBeforeAction = requests.length;
    try {
      reviewButtons[buttonIndex]!.dispatchEvent('click');
      reviewButtons[buttonIndex]!.dispatchEvent('click');
      for (const button of reviewButtons) button.dispatchEvent('click');
      await flush();

      expect(requests.slice(requestsBeforeAction).map((request) => request.path))
        .toEqual([`/api/chat/sessions/retry-session/${action}`]);
      expect(reviewOptions.querySelectorAll('button.chat-task-action-review-button')).toHaveLength(3);
      expect(reviewOptions.querySelector('select')?.disabled).toBe(true);
    } finally {
      response.release();
      await flush();
    }

    if (action === 'continue') {
      expect(reviewOptions.querySelector('select')?.disabled).toBe(false);
      message.value = '/go';
      message.dispatchEvent('input');
      form.requestSubmit();
      await flush();
    } else {
      expect(document.nodes.get('#chat-message-status')?.textContent).toBe('cancel failed');
    }
    const nextButtons = reviewOptions.querySelectorAll('button.chat-task-action-review-button');
    expect(nextButtons).toHaveLength(3);
    nextButtons[buttonIndex]!.dispatchEvent('click');
    await flush();

    expect(requests.filter((request) => request.path.endsWith(`/${action}`))).toHaveLength(2);
    if (action === 'continue') {
      expect(reviewOptions.querySelector('select')?.disabled).toBe(false);
      expect(document.activeElement).toBe(message);
    } else {
      expect(reviewOptions.hidden).toBe(true);
    }
  });

  it('shows queue failures and allows restarting the Retry conversation and queueing again', async () => {
    await startRetry();
    const message = document.nodes.get('#chat-message');
    const form = document.nodes.get('#chat-form');
    const reviewOptions = document.nodes.get('#chat-task-action-options');
    const restart = document.nodes.get('#chat-new-button');
    const status = document.nodes.get('#chat-message-status');
    if (message === undefined || form === undefined || reviewOptions === undefined
      || restart === undefined || status === undefined) {
      throw new Error('Retry DOM elements were not initialized');
    }
    message.value = '/go';
    message.dispatchEvent('input');
    form.requestSubmit();
    await flush();

    failNextQueueRequest = true;
    const queue = reviewOptions.querySelector('button.chat-task-action-review-button');
    expect(queue).not.toBeNull();
    queue?.dispatchEvent('click');
    expect(message.disabled).toBe(true);
    expect(restart.disabled).toBe(true);
    expect(reviewOptions.querySelector('select')?.disabled).toBe(true);
    await flush();

    expect(status.textContent).toBe('queue failed');
    expect(reviewOptions.querySelectorAll('button.chat-task-action-review-button')).toHaveLength(0);
    expect(reviewOptions.querySelector('select')?.disabled).toBe(false);
    expect(message.disabled).toBe(false);
    expect(restart.disabled).toBe(false);
    expect(document.nodes.get('#chat-go-button')?.disabled).toBe(false);
    expect(document.nodes.get('#chat-send-button')?.disabled).toBe(false);

    restart.dispatchEvent('click');
    await flush();
    expect(requests.filter((request) => request.path.endsWith('/restart'))).toHaveLength(1);
    expect(reviewOptions.querySelectorAll('button.chat-task-action-review-button')).toHaveLength(1);
    expect(document.activeElement).toBe(message);
    message.value = '/go';
    message.dispatchEvent('input');
    form.requestSubmit();
    await flush();
    const retryQueue = reviewOptions.querySelector('button.chat-task-action-review-button');
    expect(retryQueue).not.toBeNull();
    expect(document.activeElement).toBe(retryQueue);
    retryQueue?.dispatchEvent('click');
    await flush();

    const queueRequests = requests.filter((request) => request.path.endsWith('/actions/retry')
      && request.options?.body?.toString().includes('conversationId'));
    expect(queueRequests).toHaveLength(2);
    const { t } = await import('../../web-ui/public/i18n.js');
    expect(status.textContent).toBe(t('app.taskActionCompleted'));
    expect(message.disabled).toBe(true);
    expect(restart.disabled).toBe(true);
    expect(reviewOptions.querySelector('select')?.disabled).toBe(true);
  });
});

describe('Resume start position terminal rendering', () => {
  it.each([
    { childState: 'missing', yamlName: String.raw`delegate\e[2J`, stepName: 'delegate\x1b[2J', rows: 24 },
    { childState: 'missing', yamlName: String.raw`delegate\\x1b[2J`, stepName: 'delegate\\x1b[2J', rows: 24 },
    { childState: 'non-callable', yamlName: String.raw`delegate\e[2J`, stepName: 'delegate\x1b[2J', rows: 8 },
  ])('visualizes YAML heading descriptions for a $childState child at $rows rows with $yamlName', async ({ childState, yamlName, stepName, rows }) => {
    const projectDirectory = mkdtempSync(join(tmpdir(), 'takt-heading-controls-'));
    const terminalProperties = [
      [process.stdout, 'columns'],
      [process.stdout, 'rows'],
      [process.stdin, 'isTTY'],
      [process.stdin, 'isRaw'],
      [process.stdin, 'setRawMode'],
    ] as const;
    const descriptors = terminalProperties.map(([stream, property]) =>
      Object.getOwnPropertyDescriptor(stream, property));
    const colorLevel = chalk.level;
    const noTty = process.env.TAKT_NO_TTY;
    try {
      const workflowDirectory = join(projectDirectory, '.takt', 'workflows');
      mkdirSync(workflowDirectory, { recursive: true });
      writeFileSync(join(workflowDirectory, 'root.yaml'), `name: root
initial_step: plan
steps:
  - name: plan
    instruction: Plan
  - name: "${yamlName}"
    kind: workflow_call
    call: ${childState === 'missing' ? 'missing' : 'coding'}
  - name: finish
    instruction: Finish
`);
      writeFileSync(join(workflowDirectory, 'coding.yaml'), stringifyYaml({
        name: 'coding', initial_step: 'review', steps: [{ name: 'review', instruction: 'Review' }],
      }));
      invalidateAllResolvedConfigCache();
      const root = loadWorkflowByIdentifier('root', projectDirectory);
      const child = loadWorkflowByIdentifier('coding', projectDirectory);
      if (root === null || child === null) throw new Error('Heading fixture workflows were not loaded');
      expect(root.steps[1]!.name).toBe(stepName);
      const resumePoint: WorkflowResumePoint = {
        version: 2,
        stack: [
          buildWorkflowResumePointEntry(root, stepName, 'workflow_call', 1, undefined, 1),
          buildWorkflowResumePointEntry(child, 'review', 'agent', 1),
        ],
        iteration: 4,
        elapsed_ms: 1_000,
        workflow_call_invocations: {},
        workflow_step_participations: {},
      };
      Object.defineProperty(process.stdout, 'columns', { value: 240, configurable: true });
      Object.defineProperty(process.stdout, 'rows', { value: rows, configurable: true });
      chalk.level = 0;
      setupRawStdin([rows === 8 ? '\x1B[B\x1B[A\r' : '\r']);
      process.env.TAKT_NO_TTY = '0';

      const result = await selectTaskRetryStart(root, {
        projectCwd: projectDirectory, lookupCwd: projectDirectory, resumePoint,
      }, selectOptionWithDefault);
      const frames = vi.mocked(process.stdout.write).mock.calls
        .map(([chunk]) => String(chunk))
        .filter((chunk) => chunk.includes('❯') && chunk.includes('\n'));

      expect(frames).toHaveLength(rows === 8 ? 3 : 1);
      const lines = frames[0]!.trimEnd().split('\n');
      const headingIndex = lines.findIndex((line) => line.startsWith('    "delegate'));
      expect(headingIndex).toBeGreaterThanOrEqual(0);
      const description = lines[headingIndex + 1]!;
      expect(description).toMatch(/^     /u);
      expect(description).toContain('delegate\\x1b[2J');
      expect(description).not.toContain('delegate\\\\x1b[2J');
      const renderedLines = frames.flatMap((frame) => frame.trimEnd().split('\n'));
      for (const line of renderedLines) {
        expect(line).not.toMatch(/[\x00-\x1f\x7f-\x9f]/u);
      }
      expect(lines.filter((line) => line.startsWith('     '))).toHaveLength(1);
      expect(lines.some((line) => line.includes('Resume failed position:'))).toBe(false);
      expect(lines.some((line) => line.includes('"plan" (default)'))).toBe(true);
      expect(renderedLines.some((line) => line.includes('"finish"'))).toBe(true);
      expect(result?.selection).toEqual({
        kind: 'restart',
        restartPoint: { stack: [{
          workflow: root.name, workflow_ref: resumePoint.stack[0]!.workflow_ref, step: 'plan', kind: 'agent',
        }] },
      });
    } finally {
      restoreStdin();
      chalk.level = colorLevel;
      if (noTty === undefined) delete process.env.TAKT_NO_TTY;
      else process.env.TAKT_NO_TTY = noTty;
      terminalProperties.forEach(([stream, property], index) => {
        const descriptor = descriptors[index];
        if (descriptor === undefined) Reflect.deleteProperty(stream, property);
        else Object.defineProperty(stream, property, descriptor);
      });
      invalidateAllResolvedConfigCache();
      rmSync(projectDirectory, { recursive: true, force: true });
    }
  });

  it.each([
    { columns: 80, rows: 24, keys: '\r', selectedId: 'resume-checkpoint' },
    { columns: 60, rows: 24, keys: '\r', selectedId: 'resume-checkpoint' },
    { columns: 80, rows: 8, keys: '\x1B[B\r', selectedId: 'restart:0.0.0.0' },
    { columns: 80, rows: 8, keys: '\x1B[B\x1B[A\r', selectedId: 'resume-checkpoint' },
  ])('renders the Resume path at $columns columns and $rows rows for $selectedId with $keys', async ({ columns, rows, keys, selectedId }) => {
    const projectDirectory = mkdtempSync(join(tmpdir(), 'takt-resume-layout-'));
    const terminalProperties = [
      [process.stdout, 'columns'],
      [process.stdout, 'rows'],
      [process.stdin, 'isTTY'],
      [process.stdin, 'isRaw'],
      [process.stdin, 'setRawMode'],
    ] as const;
    const descriptors = terminalProperties.map(([stream, property]) =>
      Object.getOwnPropertyDescriptor(stream, property));
    const colorLevel = chalk.level;
    const noTty = process.env.TAKT_NO_TTY;
    try {
      const workflowDirectory = join(projectDirectory, '.takt', 'workflows');
      mkdirSync(workflowDirectory, { recursive: true });
      const levels = [
        { name: 'takt-default', step: 'develop', child: 'development-core' },
        { name: 'development-core', step: 'peer-review', child: 'peer-review' },
        { name: 'peer-review', step: 'initial-reviewers', child: 'takt-development-review' },
        { name: 'takt-development-review', step: 'review', child: undefined },
      ];
      for (const [index, level] of levels.entries()) {
        writeFileSync(join(workflowDirectory, `${level.name}.yaml`), stringifyYaml({
          name: level.name,
          initial_step: level.step,
          ...(index === 0 ? {} : { subworkflow: { callable: true } }),
          steps: [{
            name: level.step,
            ...(level.child === undefined
              ? { persona: 'reviewer', instruction: 'Review' }
              : { kind: 'workflow_call', call: level.child }),
          }],
        }));
      }
      invalidateAllResolvedConfigCache();
      const workflows = levels.map((level) => {
        const workflow = loadWorkflowByIdentifier(level.name, projectDirectory);
        if (workflow === null) throw new Error(`Layout fixture workflow ${level.name} was not loaded`);
        return workflow;
      });
      const resumePoint: WorkflowResumePoint = {
        version: 2,
        stack: levels.map((level, index) => buildWorkflowResumePointEntry(
          workflows[index]!, level.step, level.child === undefined ? 'agent' : 'workflow_call',
          1, undefined, level.child === undefined ? undefined : 1,
        )),
        iteration: 4,
        elapsed_ms: 1_000,
        workflow_call_invocations: {},
        workflow_step_participations: {},
      };
      Object.defineProperty(process.stdout, 'columns', { value: columns, configurable: true });
      Object.defineProperty(process.stdout, 'rows', { value: rows, configurable: true });
      chalk.level = 0;
      setupRawStdin([keys]);
      process.env.TAKT_NO_TTY = '0';

      const result = await selectTaskRetryStart(workflows[0]!, {
        projectCwd: projectDirectory,
        lookupCwd: projectDirectory,
        resumePoint,
      }, selectOptionWithDefault);
      const frames = vi.mocked(process.stdout.write).mock.calls
        .map(([chunk]) => stripVTControlCharacters(String(chunk)))
        .filter((chunk) => chunk.includes('❯') && chunk.includes('\n'))
        .map((chunk) => chunk.trimEnd().split('\n'));
      const fullPath = '"takt-default" > "develop" → "development-core" > "peer-review" → "peer-review" > "initial-reviewers" → "takt-development-review" > "review"';
      expect(frames).toHaveLength(keys.includes('\x1B[A') ? 3 : keys.includes('\x1B[B') ? 2 : 1);
      for (const lines of frames) {
        if (rows === 8) expect(lines.length).toBeLessThanOrEqual(4);
        const labelIndex = lines.findIndex((line) => line.includes('❯') && line.includes('Resume failed position:'));
        if (labelIndex < 0) continue;
        const label = lines[labelIndex]!;
        const descriptionLines: string[] = [];
        for (const line of lines.slice(labelIndex + 1)) {
          if (!line.startsWith('     ')) break;
          descriptionLines.push(line.slice(5));
        }
        expect(label).toContain('"review"');
        expect(label).toContain('(default)');
        expect(label).not.toContain('…');
        if (columns === 80) {
          expect(descriptionLines.join('')).toBe(fullPath);
          expect(descriptionLines).toHaveLength(2);
        } else {
          expect(descriptionLines).toHaveLength(1);
          expect(descriptionLines[0]).toMatch(/^"takt-default" > "develop" → "development-core".*…$/u);
        }
      }
      expect(frames[0]?.[0]).toContain('Resume failed position:');
      const finalSelection = frames.at(-1)?.find((line) => line.includes('❯'));
      if (selectedId === 'resume-checkpoint') {
        expect(finalSelection).toContain('Resume failed position:');
        expect(result?.selection).toEqual({ kind: 'resume', resumePoint });
      } else {
        expect(finalSelection?.trim()).toMatch(/^❯\s+"review"$/u);
        expect(result?.selection.kind).toBe('restart');
      }
    } finally {
      restoreStdin();
      chalk.level = colorLevel;
      if (noTty === undefined) delete process.env.TAKT_NO_TTY;
      else process.env.TAKT_NO_TTY = noTty;
      terminalProperties.forEach(([stream, property], index) => {
        const descriptor = descriptors[index];
        if (descriptor === undefined) Reflect.deleteProperty(stream, property);
        else Object.defineProperty(stream, property, descriptor);
      });
      invalidateAllResolvedConfigCache();
      rmSync(projectDirectory, { recursive: true, force: true });
    }
  });
});
