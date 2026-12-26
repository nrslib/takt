import { createWorkspace } from '../infra/config/global/workspaceRegistry.js';
import { readManagerTestDisplay } from './helpers/manager-display-items.js';
import { cleanup, render } from 'ink-testing-library';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { createElement } from 'react';
import { PassThrough } from 'node:stream';
import { render as renderInk } from 'ink';
import { Terminal } from '@xterm/headless';
import stringWidth from 'string-width';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ManagerView } from '../features/manager/ManagerView.js';
import { ManagerServiceClient, spyConversationCommand } from './helpers/manager-service-client.js';
import { MockProvider } from '../infra/providers/mock.js';
import * as repositories from '../infra/task/repositoryDirectory.js';
import type { ManagerAssignment } from '../features/manager/startupResolution.js';
import { PromptInput } from '../features/tui/PromptInput.js';
import { TranscriptView } from '../features/tui/TranscriptEntryView.js';
import { getGlobalConfigDir } from '../infra/config/paths.js';
import { invalidateResolvedConfigCache } from '../infra/config/resolveConfigValue.js';
import type { GoalQuestion, ManagerGoalSummary } from '../infra/goals/schema.js';
import { DaemonDisplayFiles } from '../infra/daemon/displayFiles.js';
import { GoalStore } from '../infra/goals/store.js';
import { StandaloneInquiryStore } from '../infra/goals/standalone-inquiries.js';
import { appendGoalWorkLog } from '../infra/goals/workLog.js';
import { getLabel } from '../shared/i18n/index.js';
import { goalRecord } from './helpers/goal-fixtures.js';
import { ManagerClientDouble, cwd as summaryRepository, managerConversationId, ENTER, UP } from './helpers/manager-tui-fixtures.js';
import { conversationRecord, writeLegacyConversation } from './helpers/conversation-fixtures.js';
import { harness, input } from './helpers/controlledDaemon.js';
import { DaemonConversations } from '../features/daemon/conversationState.js';
import { DaemonRouting } from '../features/daemon/routing.js';
import { ConversationStateStore } from '../infra/daemon/conversationStateStore.js';
import { DaemonNotifications } from '../infra/daemon/notifications.js';
import { EpicSnapshotSchema } from '../infra/epics/projection.js';
import { epicView } from '../infra/epics/state.js';
import { epicRecord, epicWorkspaceId } from './helpers/epic-fixtures.js';
import { ToolActivityHistory } from '../shared/tool-activity/history.js';

vi.mock('../features/tui/PromptInput.js', async (original) => {
  const actual = await original<typeof import('../features/tui/PromptInput.js')>();
  return { ...actual, PromptInput: vi.fn(actual.PromptInput) };
});

vi.mock('../features/tui/TranscriptEntryView.js', async (original) => {
  const actual = await original<typeof import('../features/tui/TranscriptEntryView.js')>();
  return { ...actual, TranscriptView: vi.fn((props: Parameters<typeof actual.TranscriptView>[0]) =>
    createElement(actual.TranscriptView, props)) };
});

const questionId = '650e8400-e29b-41d4-a716-446655440001';
const nextQuestionId = '650e8400-e29b-41d4-a716-446655440002';
const objective = '共通のゴール名をすべての一覧で同じように短く表示するための長い目的';
const shortName = [...objective].slice(0, 23).join('') + '…';
const body = '出力形式を選んでください。\n' + '詳細な条件を確認します。'.repeat(6) + '本文の末尾';
const question = (overrides: Partial<GoalQuestion>): GoalQuestion => ({
  id: questionId, recipient: 'human', status: 'pending', body,
  options: ['CSV形式', 'JSON形式'], recommendation: 'CSV形式を推奨します', ...overrides,
});

function boxes(frame: string): string[] {
  return frame.match(/╭[^\n]*\n[\s\S]*?╰[^\n]*/gu) ?? [];
}

function contentRows(box: string | undefined): string[] {
  expect(box).toBeDefined();
  return box!.split('\n').slice(1, -1).map((row) => row.replace(/^│\s*|\s*│$/gu, ''));
}

function waitFor(assertions: () => void | Promise<void>): Promise<void> {
  return vi.waitFor(assertions, { timeout: 4000 });
}

describe('manager summary transcript and terminal height', () => {
  const makeSummary = (version: number): ManagerGoalSummary => ({
    objective: `Export proposal version ${version}`,
    outOfScope: [`Excluded feature version ${version}`],
    acceptanceCriteria: Array.from({ length: 12 }, (_, index) => `Acceptance ${version}-${String(index + 1).padStart(2, '0')}`),
    constraints: [`Work constraint version ${version}`],
    startBranch: `release-${version}`,
    integrationBranch: `integration-${version}`,
  });
  const transcript = () => vi.mocked(TranscriptView).mock.calls.at(-1)![0].entries;
  const prompt = () => vi.mocked(PromptInput).mock.calls.at(-1)![0];
  const proposalEntries = (summary: ManagerGoalSummary) => transcript().filter((entry) => entry.content.includes(summary.objective));
  const summaryValues = (summary: ManagerGoalSummary) => [
    summaryRepository, summary.objective, ...summary.outOfScope, ...summary.acceptanceCriteria,
    ...summary.constraints, summary.startBranch!, summary.integrationBranch!,
  ];

  function proposalDisplay(text: string, lang: 'ja' | 'en') {
    const confirmation = getLabel('manager.summary.confirmation', lang).replace(/\s/gu, '');
    const dialogs = boxes(text).filter((box) => contentRows(box).join('').replace(/\s/gu, '').includes(confirmation));
    expect(dialogs).toHaveLength(1);
    const start = text.indexOf(dialogs[0]!);
    return { history: text.slice(0, start), live: text.slice(start), dialog: dialogs[0]! };
  }

  function mountTerminal(lang: 'ja' | 'en', summary: ManagerGoalSummary | null = makeSummary(4), columns = 80,
    client = new ManagerClientDouble()) {
    if (summary !== null) client.proposal(summary, 4);
    const frames: string[] = [];
    const stdout = Object.assign(new PassThrough(), { columns, rows: 24, isTTY: true });
    stdout.on('data', (chunk: Buffer) => { frames.push(chunk.toString()); });
    const stdin = Object.assign(new PassThrough(), {
      isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin,
    });
    const stderr = new PassThrough();
    stderr.resume();
    const terminal = new Terminal({ allowProposedApi: true, cols: columns, rows: 24, convertEol: true, scrollback: 10_000 });
    const app = renderInk(createElement(ManagerView, { cwd: summaryRepository, lang, client,
      assignment: { kind: 'repository', repositoryDirectory: summaryRepository, repositoryDirectories: [summaryRepository] },
      initialDiagnostics: [], onExit: vi.fn() }), {
      stdout: stdout as unknown as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream,
      stderr: stderr as unknown as NodeJS.WriteStream, interactive: true, exitOnCtrlC: false, patchConsole: false,
    });
    let played = 0;
    const flush = async (): Promise<void> => {
      await app.waitUntilRenderFlush();
      for (const frame of frames.slice(played)) {
        await new Promise<void>((resolve) => terminal.write(frame, resolve));
        played += 1;
      }
    };
    return {
      client, stdin,
      async text(): Promise<string> {
        await flush();
        return Array.from({ length: terminal.buffer.active.length }, (_, index) =>
          terminal.buffer.active.getLine(index)!.translateToString(true)).join('\n').trimEnd();
      },
      async viewport(): Promise<string> {
        await flush();
        return Array.from({ length: terminal.rows }, (_, index) =>
          terminal.buffer.active.getLine(terminal.buffer.active.viewportY + index)?.translateToString(true) ?? '').join('\n');
      },
      resize(rows: number, nextColumns = columns): void {
        terminal.resize(nextColumns, rows);
        stdout.columns = nextColumns;
        stdout.rows = rows;
        stdout.emit('resize');
      },
      dispose(): void {
        app.unmount(); app.cleanup(); terminal.dispose();
        stdin.destroy(); stdout.destroy(); stderr.destroy();
      },
    };
  }

  function historyClient(): ManagerClientDouble {
    const history = new ToolActivityHistory();
    const operationId = 'history-guidance';
    const toolActivity = { callId: 'history-call', operationId, generation: 1 };
    for (let index = 0; index < 12; index++) {
      history.apply({ type: 'tool_use', toolActivity, data: { id: `tool-${index}`,
        tool: index % 2 === 0 ? 'Bash' : 'Read', input: index % 2 === 0
          ? { command: `command-${index}` } : { file_path: `file-${index}.ts` } } });
      history.apply({ type: 'tool_result', toolActivity,
        data: { id: `tool-${index}`, content: `result-${index}`, isError: false } });
    }
    return new ManagerClientDouble({ items: [{ kind: 'tool_history', history: {
      operationId, generation: 1, finished: true, history: { entries: history.entries() },
    } }] });
  }

  it.each(['ja', 'en'] as const)('shows Ctrl+O history guidance and opens Epics with Ctrl+T in %s', async (lang) => {
    const context = mountTerminal(lang, null, 160, historyClient());
    try {
      const hint = async () => (await context.viewport()).split('\n').find((row) => /Tools:|ツール履歴:/u.test(row));
      await waitFor(async () => {
        expect(await hint()).toContain('Ctrl+O');
        expect(await hint()).toContain(lang === 'ja' ? '展開' : 'expand');
      });
      context.stdin.write('\x0f');
      await waitFor(async () => {
        expect(await hint()).toContain('Ctrl+O');
        expect(await hint()).toContain(lang === 'ja' ? '折りたたみ' : 'collapse');
      });
      context.stdin.write('\x0f');
      await waitFor(async () => expect(await hint()).toContain(lang === 'ja' ? '展開' : 'expand'));
      context.stdin.write('\x14');
      await waitFor(async () => expect(await context.viewport()).toContain(getLabel('manager.epics.listTitle', lang)));
      expect(context.client.submit).not.toHaveBeenCalled();
    } finally { context.dispose(); }
  });

  it('erases the earlier log from the terminal on /clear, shows the notice and later messages, and keeps the log away after resizing', async () => {
    const context = mountTerminal('en', null);
    const notice = getLabel('manager.conversation.cleared', 'en');
    try {
      const earlier = randomUUID();
      context.client.output({ kind: 'user_message', operationId: earlier, message: 'earlier question' });
      context.client.output({ kind: 'result', operationId: earlier, result: { kind: 'reply', message: 'earlier reply' } });
      await waitFor(async () => expect(await context.text()).toContain('earlier reply'));
      await waitFor(() => expect(prompt().disabled).toBe(false));
      context.stdin.write('\x1b[200~/clear\x1b[201~');
      await waitFor(() => expect(prompt().text).toBe('/clear'));
      context.stdin.write(ENTER);
      await waitFor(() => expect(context.client.commands()).toEqual([{ kind: 'message', text: '/clear' }]));
      const operationId = await context.client.operation();
      context.client.output({ kind: 'result', operationId, result: { kind: 'notice', message: notice } });
      await waitFor(async () => expect(await context.text()).toContain(notice));
      expect(await context.text()).not.toContain('earlier');
      context.client.output({ kind: 'user_message', operationId: randomUUID(), message: 'later question' });
      await waitFor(async () => expect(await context.text()).toContain('later question'));
      for (const columns of [60, 80]) {
        context.resize(24, columns);
        const text = await context.text();
        expect(text).toContain(notice);
        expect(text).toContain('later question');
        expect(text).not.toContain('earlier');
      }
    } finally { context.dispose(); }
  });

  it.each(['live', 'snapshot'] as const)('restores only the active proposal in the new transcript when /clear arrives through %s first', async (first) => {
    const previous = makeSummary(4);
    const current = makeSummary(5);
    const context = mountTerminal('en', previous);
    const notice = getLabel('manager.conversation.cleared', 'en');
    try {
      await waitFor(async () => expect(await context.text()).toContain(previous.acceptanceCriteria[0]));
      context.client.output({ kind: 'user_message', operationId: randomUUID(), message: 'Earlier consultation' });
      context.client.proposal(current, 5);
      await waitFor(async () => {
        const text = await context.text();
        expect(text).toContain('Earlier consultation');
        expect(text).toContain(current.acceptanceCriteria[0]);
      });
      context.stdin.write('\x1b[200~/clear\x1b[201~');
      await waitFor(() => expect(prompt().text).toBe('/clear'));
      context.stdin.write(ENTER);
      await waitFor(() => expect(context.client.commands()).toEqual([{ kind: 'message', text: '/clear' }]));
      const operationId = await context.client.operation();
      const result = { kind: 'notice', message: notice } as const;
      const live = () => context.client.output({ kind: 'result', operationId, result });
      const snapshot = context.client.getSnapshot();
      const refresh = () => context.client.change({ state: structuredClone(snapshot.state), items: [
        ...snapshot.items, { kind: 'turn_result', operationId, acceptedSequence: 1, result },
      ] });
      if (first === 'live') live(); else refresh();

      const assertCleared = async () => {
        const { history, dialog } = proposalDisplay(await context.text(), 'en');
        expect(history.split(notice)).toHaveLength(2);
        for (const value of summaryValues(current)) expect(history.split(value)).toHaveLength(2);
        expect(history).not.toContain(previous.objective);
        expect(history).not.toContain(previous.acceptanceCriteria[0]);
        expect(history).not.toContain('Earlier consultation');
        expect(dialog).toContain(current.objective);
      };
      await waitFor(assertCleared);
      if (first === 'live') refresh(); else live();
      context.client.output({ kind: 'user_message', operationId: randomUUID(), message: 'Later consultation' });
      await waitFor(async () => expect(await context.text()).toContain('Later consultation'));
      await assertCleared();
      context.stdin.write(UP);
      context.stdin.write(ENTER);
      await waitFor(async () => expect(await context.viewport()).toContain(getLabel('manager.summary.issueQuestion', 'en')));
      context.stdin.write(ENTER);
      await waitFor(() => expect(context.client.commands().at(-1)).toEqual({ kind: 'approve_summary', createIssue: false,
        proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 5, conversationId: managerConversationId }));
    } finally { context.dispose(); }
  });

  it.each(['ja', 'en'] as const)('renders each proposal hint separator once before and during work in %s', async (lang) => {
    const context = mountTerminal(lang, makeSummary(4), 200);
    try {
      for (const busy of [false, true]) {
        if (busy) context.client.change({ state: { ...context.client.getSnapshot().state!, running: {
          operationId: 'busy', kind: 'turn', generation: 1, startedAt: Date.now(),
        } } });
        const expected = getLabel(busy ? 'manager.summaryInputHintWorking' : 'manager.summaryInputHint', lang);
        await waitFor(async () => {
          const rows = (await context.viewport()).split('\n');
          const promptEnd = rows.map((row) => row.startsWith('╰')).lastIndexOf(true);
          expect(promptEnd).toBeGreaterThan(-1);
          expect(rows[promptEnd + 1]).toBe(expected);
        });
      }
    } finally { context.dispose(); }
  });

  it('reflows guidance and reserves one fewer history row across the guidance wrap boundary', async () => {
    const hintWidth = stringWidth(getLabel('manager.inputHint', 'en'));
    const context = mountTerminal('en', null, hintWidth, historyClient());
    const inspect = async (hintRows: number) => {
      const rows = (await context.viewport()).split('\n');
      const promptEnd = rows.map((row) => row.startsWith('╰')).lastIndexOf(true);
      expect(promptEnd).toBeGreaterThan(-1);
      const hints = rows.slice(promptEnd + 1, promptEnd + 1 + hintRows);
      expect(hints.join('  ')).toBe(getLabel('manager.inputHint', 'en'));
      expect(rows[promptEnd + 1 + hintRows]).toContain('Ongoing 0');
      const start = rows.findIndex((row) => row.startsWith('◆ ✓ Bash'));
      const end = rows.findIndex((row) => row.includes('Tools:'));
      expect(start).toBeGreaterThanOrEqual(0);
      expect(end).toBeGreaterThan(start);
      return end - start;
    };
    try {
      context.stdin.write('\x0f');
      await waitFor(async () => { await inspect(1); });
      const wideRows = await inspect(1);
      context.resize(24, hintWidth - 1);
      await waitFor(async () => expect(await inspect(2)).toBe(wideRows - 1));
      context.resize(24, hintWidth);
      await waitFor(async () => expect(await inspect(1)).toBe(wideRows));
    } finally { context.dispose(); }
  });

  it.each(['list', 'detail'] as const)('keeps the Epic %s body and footer inside the viewport across the guidance wrap boundary', async (view) => {
    const epic = { ...epicRecord(), verificationProcedure: { version: 1,
      steps: Array.from({ length: 40 }, (_, index) => `Boundary step ${index}`) } };
    const assignment: ManagerAssignment = { kind: 'workspace', workspaceId: epicWorkspaceId, name: 'Boundary workspace',
      repositoryDirectories: [summaryRepository] };
    const client = new ManagerClientDouble({ items: [{ kind: 'assignment', assignment },
      ...Array.from({ length: 12 }, (_, index) => EpicSnapshotSchema.parse({ kind: 'epic',
        epic: epicView({ ...epic, id: randomUUID(), objective: `Boundary epic ${index}` }), memberProgress: [], recovery: [] }))] });
    const hintWidth = stringWidth(getLabel('manager.inputHint', 'en'));
    const context = mountTerminal('en', null, hintWidth, client);
    const inspect = async (hintRows: number) => {
      const viewport = await context.viewport();
      const rows = viewport.split('\n');
      expect(viewport).toContain(getLabel(`manager.epics.${view}Title`, 'en'));
      const promptEnd = rows.map((row) => row.startsWith('╰')).lastIndexOf(true);
      expect(promptEnd).toBeGreaterThan(-1);
      expect(rows.slice(promptEnd + 1, promptEnd + 1 + hintRows).join('  ')).toBe(getLabel('manager.inputHint', 'en'));
      expect(rows[promptEnd + 1 + hintRows]).toContain('Ongoing 0');
      expect(boxes(viewport)).toHaveLength(2);
      return contentRows(boxes(viewport)[0]).length;
    };
    try {
      await waitFor(() => expect(prompt().disabled).toBe(false));
      context.stdin.write('\x1b[200~draft 1\ndraft 2\x1b[201~');
      await waitFor(() => expect(prompt().text).toBe('draft 1\ndraft 2'));
      context.stdin.write('\x14');
      await waitFor(async () => expect(await context.viewport()).toContain(getLabel('manager.epics.listTitle', 'en')));
      if (view === 'detail') context.stdin.write(ENTER);
      await waitFor(async () => { await inspect(1); });
      const wideRows = await inspect(1);
      context.resize(24, hintWidth - 1);
      await waitFor(async () => expect(await inspect(2)).toBe(wideRows - (view === 'list' ? 2 : 1)));
      context.resize(24, hintWidth);
      await waitFor(async () => expect(await inspect(1)).toBe(wideRows));
    } finally { context.dispose(); }
  });

  it.each([['en', 1], ['en', 6], ['ja', 6]] as const)('keeps Epic detail pages inside the 80 by 24 viewport in %s with a %i-row draft', async (lang, draftRows) => {
    const epic = { ...epicRecord(), objective: 'Epic viewport objective',
      verificationProcedure: { version: 1, steps: Array.from({ length: 40 }, (_, index) => `Viewport step ${index}`) } };
    const item = EpicSnapshotSchema.parse({ kind: 'epic', epic: epicView(epic), memberProgress: [], recovery: [] });
    const assignment: ManagerAssignment = { kind: 'workspace', workspaceId: epicWorkspaceId, name: 'Viewport workspace',
      repositoryDirectories: [summaryRepository] };
    const client = new ManagerClientDouble({ items: [{ kind: 'assignment', assignment }, item] });
    client.change({ state: { ...client.getSnapshot().state!, assignment: { kind: 'workspace', workspaceId: epicWorkspaceId } } });
    const context = mountTerminal(lang, null, 80, client);
    const draft = Array.from({ length: draftRows }, (_, index) => `draft ${index + 1}`).join('\n');
    try {
      await waitFor(() => expect(prompt().disabled).toBe(false));
      context.stdin.write(`\x1b[200~${draft}\x1b[201~`);
      await waitFor(() => expect(prompt().text).toBe(draft));
      const draftCursor = prompt().cursor;
      context.stdin.write('\x14');
      await waitFor(async () => expect(await context.viewport()).toContain(getLabel('manager.epics.listTitle', lang)));
      context.stdin.write(ENTER);
      await waitFor(async () => {
        const viewport = await context.viewport();
        expect(viewport).toContain(getLabel('manager.epics.detailTitle', lang));
        expect(viewport).toContain(epic.objective);
      });
      const firstPage = await context.viewport();
      context.stdin.write('\x1b[6~');
      await waitFor(async () => expect(await context.viewport()).not.toBe(firstPage));
      expect(await context.viewport()).toContain(getLabel('manager.epics.detailTitle', lang));
      expect(await context.viewport()).not.toContain(epic.objective);
      context.stdin.write('\x1b[F');
      await waitFor(async () => expect(await context.viewport()).toContain('Viewport step 39'));
      context.stdin.write('\x1b[5~');
      await waitFor(async () => expect(await context.viewport()).not.toContain('Viewport step 39'));
      context.stdin.write('\x1b[H');
      await waitFor(async () => expect(await context.viewport()).toContain(epic.objective));
      context.resize(80);
      await waitFor(async () => expect(await context.viewport()).toContain(epic.objective));
      context.resize(24);
      await waitFor(async () => expect(await context.viewport()).toContain(epic.objective));
      context.stdin.write('\x1b[F');
      await waitFor(async () => expect(await context.viewport()).toContain('Viewport step 39'));
      context.stdin.write('\x1b[5~');
      await waitFor(async () => expect(await context.viewport()).not.toContain('Viewport step 39'));
      context.stdin.write('\x1b[6~');
      await waitFor(async () => expect(await context.viewport()).toContain('Viewport step 39'));
      context.stdin.write('\x1b[H');
      client.change({ readStatus: 'incomplete' });
      await waitFor(async () => {
        const viewport = await context.viewport();
        expect(viewport.replace(/\s+/gu, '')).toContain(getLabel('manager.conversation.incomplete', lang).replace(/\s+/gu, ''));
        expect(viewport).toContain(epic.objective);
      });
      context.resize(24, 40);
      await waitFor(async () => {
        const viewport = await context.viewport();
        expect(viewport).toContain(epic.objective);
        expect(viewport.replace(/\s+/gu, '')).toContain(getLabel('manager.conversation.incomplete', lang).replace(/\s+/gu, ''));
      });
      context.stdin.write('\x1b[F');
      const reason = epic.changes[0]!.reason.replace(/\s/gu, '');
      await waitFor(async () => expect(await context.viewport()).not.toContain(epic.objective));
      const lastPage = await context.viewport();
      let visibleReason = lastPage.replace(/[│\s]/gu, '');
      if (!visibleReason.includes(reason)) {
        const lastRow = contentRows(boxes(lastPage)[0])[1]!;
        context.stdin.write(UP);
        await waitFor(async () => expect(contentRows(boxes(await context.viewport())[0])[1]).not.toBe(lastRow));
        const previousRow = contentRows(boxes(await context.viewport())[0])[1]!;
        visibleReason = (previousRow + lastRow).replace(/\s/gu, '');
      }
      expect(visibleReason).toContain(reason);
      context.stdin.write('\x1b[H');
      await waitFor(async () => expect(await context.viewport()).toContain(epic.objective));
      context.resize(24, 80);
      await waitFor(async () => expect(await context.viewport()).toContain(epic.objective));
      expect(client.submit).not.toHaveBeenCalled();
      context.stdin.write('\x1b[27u');
      await waitFor(async () => expect(await context.viewport()).toContain(getLabel('manager.epics.listTitle', lang)));
      client.change({ items: [{ kind: 'assignment', assignment }, ...Array.from({ length: 12 }, (_, index) =>
        EpicSnapshotSchema.parse({ ...item, epic: { ...item.epic, id: randomUUID(), objective: `Epic candidate ${index}` } }))] });
      await waitFor(async () => expect(await context.viewport()).toContain('Epic candidate 0'));
      for (let index = 0; index < 10; index++) context.stdin.write('\x1b[B');
      await waitFor(async () => {
        const viewport = await context.viewport();
        expect(viewport).toContain('Epic candidate 10');
        expect(viewport).toContain(getLabel('manager.epics.listTitle', lang));
      });
      context.stdin.write('\x1b[27u');
      await waitFor(() => {
        expect(prompt().disabled).toBe(false);
        expect(prompt().text).toBe(draft);
        expect(prompt().cursor).toBe(draftCursor);
      });
      context.stdin.write(ENTER);
      await waitFor(() => expect(client.commands()).toEqual([{ kind: 'message', text: draft }]));
    } finally { context.dispose(); }
  });

  describe.each(['ja', 'en'] as const)('a restored proposal in %s', (lang) => {
    it.each([24, 40, 80])('shows the proposal within %i columns', async (columns) => {
      const summary = makeSummary(4);
      const context = mountTerminal(lang, summary, columns);
      try {
        await waitFor(() => expect(proposalEntries(summary)).toHaveLength(1));
        const text = await context.text();
        const normalized = proposalDisplay(text, lang).history.replace(/\s+/gu, '');
        expect(normalized.split(summary.objective.replace(/\s+/gu, ''))).toHaveLength(2);
        for (const row of text.split('\n')) expect(stringWidth(row)).toBeLessThanOrEqual(columns);
      } finally { context.dispose(); }
    });
  });

  it.each(['patrol', 'human'] as const)('displays a %s result once when markSettled fails after delivery and storage is retried', async (kind) => {
    const context = mountTerminal('ja');
    const h = await harness();
    const conversations = new DaemonConversations(new ConversationStateStore(getGlobalConfigDir()),
      new DaemonRouting(getGlobalConfigDir()), new DaemonNotifications(getGlobalConfigDir()), async (_id, output) => {
        if (output.kind !== 'snapshot') context.client.output(output);
      }, (error) => { throw error; }, h.store);
    const record = conversationRecord(summaryRepository);
    writeLegacyConversation(getGlobalConfigDir(), record);
    h.owner.apply = vi.fn((result) => conversations.apply(result));
    h.store.beforeSettle = vi.fn().mockRejectedValueOnce(new Error('settlement storage failed')).mockResolvedValue(undefined);
    try {
      await waitFor(() => expect(prompt().disabled).toBe(true));
      await h.dispatcher.accept({ ...input('result-retry', record.id, kind === 'patrol' ? 'other' : 'human'),
        ...(kind === 'patrol' ? { event: { kind: 'patrol' as const, repositoryDirectory: summaryRepository, goalIds: [randomUUID()] } } : {}) });
      const turn = await h.runner.started(1);
      const message = '見回り: ゴール1件、異常なし';
      await h.runner.finish(turn, { kind: 'completed', result: { kind: 'reply', message } });
      await conversations.close();
      await waitFor(() => expect(transcript().filter((entry) => entry.content === message)).toHaveLength(1));
      expect(h.store.records.get('result-retry')?.state).toBe('settling');
      await h.dispatcher.retryStorage();
      await conversations.close();
      await context.text();
      expect(h.owner.apply).toHaveBeenCalledTimes(2);
      expect(h.store.records.get('result-retry')?.state).toBe('settled');
      expect(transcript().filter((entry) => entry.content === message)).toHaveLength(1);
    } finally {
      await h.dispatcher.control({ kind: 'stop' });
      await conversations.close();
      context.dispose();
    }
  });

  it.each(['ja', 'en'] as const)('does not accumulate summary text or live headings after twenty updates at 80 by 24 in %s', async (lang) => {
    const summary = makeSummary(4);
    const context = mountTerminal(lang, summary);
    try {
      await waitFor(() => expect(prompt().disabled).toBe(true));
      await context.text();
      const initial = context.client.getSnapshot();
      for (let index = 1; index <= 20; index += 1) {
        context.client.change({ state: structuredClone(initial.state), items: [
          ...initial.items,
          ...Array.from({ length: index }, () => ({ kind: 'goal' as const,
            goal: { ...goalRecord(), awaitingHumanMerge: false, id: randomUUID(), repositoryDirectory: summaryRepository } })),
        ] });
        await waitFor(async () => expect(await context.text()).toContain(
          getLabel('manager.counts', lang, { goals: String(index), awaiting: '0', questions: '0' })));
      }
      const text = await context.text();
      const { history } = proposalDisplay(text, lang);
      for (const value of summaryValues(summary)) expect(history.split(value)).toHaveLength(2);
      const rows = text.split('\n');
      expect(rows.filter((row) => row.startsWith(getLabel('manager.assignmentHeading', lang, { name: basename(summaryRepository) }) + ' | '))).toHaveLength(1);
      expect(proposalEntries(summary)).toHaveLength(1);
    } finally { context.dispose(); }
  });

  it.each(['ja', 'en'] as const)('keeps the live area within twenty-four rows with four summary choices and a bottom status line in %s', async (lang) => {
    const context = mountTerminal(lang);
    try {
      await waitFor(() => expect(prompt().disabled).toBe(true));
      const { live, dialog } = proposalDisplay(await context.text(), lang);
      const liveRows = live.split('\n');
      const heading = getLabel('manager.assignmentHeading', lang, { name: basename(summaryRepository) });
      expect(liveRows.at(-1)).toContain(heading + ' | ');
      expect(liveRows.length).toBeLessThanOrEqual(24);
      const confirmation = getLabel('manager.summary.confirmation', lang);
      const approve = getLabel('manager.summary.approve', lang);
      const resume = getLabel('manager.summary.continue', lang);
      const contents = contentRows(dialog);
      const confirmationRow = contents.indexOf(confirmation);
      expect(confirmationRow).toBeGreaterThan(0);
      const preview = contents.slice(0, confirmationRow);
      expect(preview).toEqual([
        makeSummary(4).objective,
        `${getLabel('manager.summary.repository', lang)}: ${basename(summaryRepository)}`,
        getLabel('manager.summary.detailsInTranscript', lang),
      ]);
      const [discussRow, quintRow, approveRow, resumeRow, ...dismissHelp] = contents.slice(confirmationRow + 1);
      expect([discussRow, quintRow, approveRow, resumeRow]).toEqual([
        getLabel('manager.proposalDiscussion.action', lang), getLabel('manager.verifyProposalQuintAction', lang), approve, resume,
      ]);
      expect(dismissHelp.join('').replace(/\s/gu, '')).toBe(getLabel('manager.summary.dismissHint', lang).replace(/\s/gu, ''));
      if (lang === 'en') expect(contents.join('\n')).not.toMatch(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u);
    } finally { context.dispose(); }
  });

  it.each(['ja', 'en'] as const)('commits every restored proposal field once to the conversation transcript in %s', async (lang) => {
    const summary = makeSummary(4);
    const context = mountTerminal(lang, summary);
    try {
      await waitFor(() => expect(prompt().disabled).toBe(true));
      const entries = proposalEntries(summary);
      expect(entries).toHaveLength(1);
      const content = entries[0]!.content;
      for (const value of summaryValues(summary)) expect(content.split(value)).toHaveLength(2);
      const sections = lang === 'ja' ? ['範囲外', '受け入れ条件', '作業の制約'] : ['Out of scope', 'Acceptance criteria', 'Work constraints'];
      for (const section of sections) expect(content).toContain(section);
      const { history } = proposalDisplay(await context.text(), lang);
      for (const value of summaryValues(summary)) expect(history.split(value)).toHaveLength(2);
      expect(context.client.getSnapshot().state?.proposals[0]?.summary).toEqual(summary);
    } finally { context.dispose(); }
  });

  it.each(['ja', 'en'] as const)('appends revision five once after make-goal while retaining revision four on the same terminal in %s', async (lang) => {
    const previous = makeSummary(4);
    const next = makeSummary(5);
    const context = mountTerminal(lang, previous);
    try {
      await waitFor(() => expect(prompt().disabled).toBe(true));
      await context.text();
      context.stdin.write('\x1b[200~/make-goal\x1b[201~');
      await waitFor(() => expect(prompt().text).toBe('/make-goal'));
      context.stdin.write(ENTER);
      await waitFor(() => expect(context.client.commands()).toEqual([
        { kind: 'message', text: getLabel('manager.goSummaryRequest', lang), display: false, requestProposal: true },
      ]));
      context.client.proposal(next, 5);
      await waitFor(() => expect(prompt().disabled).toBe(true));
      context.client.proposal(structuredClone(next), 5);
      const { history } = proposalDisplay(await context.text(), lang);
      for (const summary of [previous, next]) {
        expect(proposalEntries(summary)).toHaveLength(1);
        for (const value of summaryValues(summary).slice(1)) expect(history.split(value)).toHaveLength(2);
      }
      expect(history.indexOf(previous.objective)).toBeLessThan(history.indexOf(next.objective));
      context.stdin.write(UP);
      context.stdin.write(ENTER);
      await waitFor(async () => expect(await context.viewport()).toContain(getLabel('manager.summary.issueQuestion', lang)));
      context.stdin.write(ENTER);
      await waitFor(() => expect(context.client.commands().at(-1)).toEqual({ kind: 'approve_summary', createIssue: false,
        proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 5, conversationId: managerConversationId }));
    } finally { context.dispose(); }
  });

  it('does not reprint a revision after its pending state disappears and is restored on the same screen', async () => {
    const summary = makeSummary(4);
    const context = mountTerminal('en', summary);
    try {
      await waitFor(() => expect(prompt().disabled).toBe(true));
      await context.text();
      context.client.change({ state: { ...context.client.getSnapshot().state!, proposals: [] } });
      await waitFor(() => expect(prompt().disabled).toBe(false));
      await context.text();
      context.client.proposal(structuredClone(summary), 4);
      await waitFor(() => expect(prompt().disabled).toBe(true));
      const { history } = proposalDisplay(await context.text(), 'en');
      expect(proposalEntries(summary)).toHaveLength(1);
      for (const value of summaryValues(summary)) expect(history.split(value)).toHaveLength(2);
    } finally { context.dispose(); }
  });

  it('prints the same revision number for a different conversation on the same mounted screen', async () => {
    const previous = makeSummary(4);
    const next = makeSummary(5);
    const context = mountTerminal('en', previous);
    try {
      await waitFor(() => expect(prompt().disabled).toBe(true));
      await context.text();
      const repository = summaryRepository + '-second';
      const record = conversationRecord(repository);
      context.client.change({
        state: { ...context.client.getSnapshot().state!, conversationId: record.id, assignment: record.assignment,
          proposals: [{ proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',  revision: 4, repositoryDirectory: repository, summary: next }] },
        items: [{ kind: 'assignment', assignment: {
          kind: 'repository', repositoryDirectory: repository, repositoryDirectories: [repository],
        } }],
      });
      await waitFor(async () => {
        const { history, dialog } = proposalDisplay(await context.text(), 'en');
        expect(proposalEntries(previous)).toHaveLength(1);
        expect(proposalEntries(next)).toHaveLength(1);
        expect(history.split(previous.objective)).toHaveLength(2);
        expect(history.split(next.objective)).toHaveLength(2);
        expect(dialog).toContain(next.objective);
      });
    } finally { context.dispose(); }
  });
});

afterEach(() => {
  cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); vi.mocked(PromptInput).mockClear(); vi.mocked(TranscriptView).mockClear();
});

describe('manager polling and answer cancellation', () => {
  let cwd: string;
  let store: GoalStore;
  let app: ReturnType<typeof render> | undefined;

  beforeEach(() => {
    const root = join(process.cwd(), '.tmp');
    mkdirSync(root, { recursive: true });
    cwd = realpathSync(mkdtempSync(join(root, 'manager-compact-')));
    mkdirSync(join(cwd, '.takt'));
    writeFileSync(join(cwd, '.takt', 'config.yaml'), 'provider: mock\nmanager:\n  auto_run: false\n  notifications:\n    question: false\n');
    invalidateResolvedConfigCache(cwd);
    store = new GoalStore(cwd);
  });

  const clients: ManagerServiceClient[] = [];
  afterEach(async () => {
    app?.unmount();
    await Promise.all(clients.splice(0).map((client) => client.dispose()));
    app = undefined;
    invalidateResolvedConfigCache(cwd);
    rmSync(cwd, { recursive: true, force: true });
  });

  async function mount(lang: 'ja' | 'en', assignment?: ManagerAssignment, initialDiagnostics: readonly string[] = ['会話ログの目印']) {
    vi.spyOn(repositories, 'resolveGitRepositoryDirectory').mockImplementation(async (directory) => directory);
    if (assignment?.kind === 'workspace') {
      const path = join(getGlobalConfigDir(), 'workspaces', assignment.workspaceId);
      mkdirSync(path, { recursive: true });
      writeFileSync(join(path, 'workspace.json'), JSON.stringify({ id: assignment.workspaceId, name: assignment.name, repositoryDirectories: assignment.repositoryDirectories }));
    }
    const client = new ManagerServiceClient({ cwd, assignment, plan: {
      ctx: { providerType: 'mock', model: undefined, lang, provider: new MockProvider() },
      strategy: { systemPrompt: 'manager fixture' },
    } });
    const answerQuestion = spyConversationCommand(client, 'answer_question');
    const pauseGoal = spyConversationCommand(client, 'pause_goal');
    const resumeGoal = spyConversationCommand(client, 'resume_goal');
    const abortGoal = spyConversationCommand(client, 'abort_goal');
    clients.push(client);
    const read = vi.spyOn(client, 'refresh');
    await client.ready;
    await client.refresh();
    app = render(createElement(ManagerView, { cwd, lang, client,
      assignment: assignment ?? { kind: 'repository', repositoryDirectory: cwd, repositoryDirectories: [cwd] },
      initialDiagnostics, onExit: vi.fn() }));
    return { client, answerQuestion, pauseGoal, resumeGoal, abortGoal, read };
  }

  const prompt = () => vi.mocked(PromptInput).mock.calls.at(-1)![0];
  const transcript = () => vi.mocked(TranscriptView).mock.calls.at(-1)![0].entries;
  const answerDialogs = () => boxes(app!.lastFrame()!).filter((box) => box.includes('本文の末尾')
    && /Free text|Enter your answer|自由記述|回答を入力してください/u.test(box));

  async function openAnswer(): Promise<void> {
    app!.stdin.write('\x12');
    await waitFor(() => expect(boxes(app!.lastFrame()!).some((box) => /↑|↓/u.test(box) && /Enter/u.test(box) && /Esc/u.test(box))).toBe(true));
    app!.stdin.write('\r');
    await waitFor(() => {
      expect(prompt().placeholder).toMatch(/Enter your answer|回答を入力してください/u);
      expect(answerDialogs()).toHaveLength(1);
    });
  }

  it.each(['complete', 'error', 'loading'] as const)('discards an obsolete read after reopening into a workspace (%s)', async (outcome) => {
    const goal = await store.create(goalRecord());
    const { client } = await mount('en');
    let release!: () => void;
    let entered!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const readGoal = DaemonDisplayFiles.prototype.goal;
    let holdNext = true;
    if (outcome === 'loading') {
      vi.mocked(repositories.resolveGitRepositoryDirectory).mockImplementationOnce(async (directory) => {
        entered(); await held; return directory;
      });
    } else vi.spyOn(DaemonDisplayFiles.prototype, 'goal').mockImplementation(async function (this: DaemonDisplayFiles, path) {
      const value = await readGoal.call(this, path);
      if (!holdNext) return value;
      holdNext = false; entered(); await held;
      if (outcome === 'error') throw new Error('Obsolete read failed');
      return { ...value, objective: 'Obsolete goal' };
    });
    const reading = client.refresh();
    await started;
    const resolutions = vi.mocked(repositories.resolveGitRepositoryDirectory).mock.calls.length;
    const concurrentReading = client.refresh();
    await Promise.resolve();
    await Promise.resolve();
    expect(repositories.resolveGitRepositoryDirectory).toHaveBeenCalledTimes(resolutions);
    const workspace = await createWorkspace({ globalConfigDirectory: getGlobalConfigDir(), name: 'New workspace', repositoryDirectories: [cwd] });
    const changing = client.submit({ kind: 'message', text: 'Do not replay this mutation' });
    const connections: string[] = [];
    const unsubscribe = client.subscribe(() => connections.push(client.getSnapshot().connection));
    try {
      await waitFor(() => {
        expect(client.getSnapshot()).toMatchObject({ connection: 'connected', readStatus: 'complete',
          state: { assignment: { kind: 'workspace', workspaceId: workspace.id } } });
        expect(client.getSnapshot().items).toContainEqual({ kind: 'assignment', assignment: {
          kind: 'workspace', workspaceId: workspace.id, name: workspace.name, repositoryDirectories: [cwd],
        } });
      });
      expect(await changing).toMatchObject({ kind: 'error', code: 'invalid_assignment' });
      connections.length = 0;
      release();
      await reading;
      expect(connections).not.toContain('connecting');
      expect(client.getSnapshot()).toMatchObject({ readStatus: 'complete', state: { assignment: { kind: 'workspace', workspaceId: workspace.id } } });
      expect(client.getSnapshot().items.flatMap((item) => item.kind === 'goal' ? [item.goal.objective] : [])).toEqual([goal.objective]);
    } finally { release(); await Promise.allSettled([reading, concurrentReading, changing]); unsubscribe(); }
  });

  async function createGoalsWithHistory() {
    return Promise.all(['最初のゴール', '次のゴール'].map((name, goalIndex) => store.create({
      ...goalRecord(), id: `750e8400-e29b-41d4-a716-44665544000${goalIndex}`, objective: name,
      workLog: Array.from({ length: 30 }, (_, index) => ({
        id: `850e8400-e29b-41d4-a716-${String(goalIndex * 30 + index).padStart(12, '0')}`, recordedAt: '2026-10-14T00:00:00Z',
        summary: `起動前の記録${name}${index}: ${'過去の作業内容。'.repeat(20)}記録末尾${index}`,
      })),
    })));
  }

  it.each(['repository', 'goal'] as const)('keeps startup history suppressed after a %s diagnostic recovers', async (failure) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-21T10:00:00.000Z'));
    const goals = await createGoalsWithHistory();
    const goalFile = join(cwd, '.takt', 'goals', goals[1]!.id, 'goal.json');
    const iterator = failure === 'repository'
      ? vi.spyOn(DaemonDisplayFiles.prototype, 'goal').mockRejectedValue(new Error('repository read failed')) : undefined;
    if (failure === 'goal') writeFileSync(goalFile, '{}');
    const { client, read } = await mount('en');
    await waitFor(() => {
      expect(client.getSnapshot().readStatus).toBe('incomplete');
      expect(transcript().some((entry) => entry.content.includes(failure === 'goal' ? goalFile : 'repository read failed'))).toBe(true);
    });
    if (failure === 'goal') expect(client.getSnapshot().items.filter((item) => item.kind === 'goal')).toHaveLength(1);
    if (iterator !== undefined) iterator.mockRestore();
    else writeFileSync(goalFile, JSON.stringify(goals[1]));
    await waitFor(() => {
      expect(client.getSnapshot().readStatus).toBe('complete');
      expect(client.getSnapshot().items.filter((item) => item.kind === 'display_event')).toHaveLength(0);
      expect(client.getSnapshot().items.flatMap((item) => item.kind === 'goal' ? [item.goal.id] : []))
        .toEqual(goals.map((goal) => goal.id));
    });
    const polls = read.mock.calls.length;
    await waitFor(() => expect(read.mock.calls.length).toBeGreaterThan(polls));
    for (const [props] of vi.mocked(TranscriptView).mock.calls) {
      expect(props.entries.some((entry) => entry.content.includes('起動前の記録'))).toBe(false);
    }
    expect(transcript().filter((entry) => entry.content.includes(failure === 'goal' ? goalFile : 'repository read failed'))).toHaveLength(1);
  });

  it.each([true, false])('hides work logs and displays only new notifications after an initial read fails (saved before startup=%s)', async (beforeStartup) => {
    const goals = await createGoalsWithHistory();
    const goalId = goals[0]!.id;
    const summary = '作業報告\n詳細';
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-21T09:59:59Z'));
    const notification = { id: randomUUID(), kind: 'progress' as const, body: '人向けの進捗通知' };
    const save = () => store.update(goalId, (goal) => ({ ...appendGoalWorkLog(goal, { summary }),
      notifications: [{ ...notification, recordedAt: new Date().toISOString() }] }));
    if (beforeStartup) await save();
    vi.setSystemTime(new Date('2026-10-21T10:00:00Z'));
    const iterator = vi.spyOn(DaemonDisplayFiles.prototype, 'goal').mockRejectedValue(new Error('initial display read rejected'));
    const { client, read } = await mount('en');
    // The diagnostic starts with the checkout path, so its wrap point moves with that path's length.
    await waitFor(() => expect(app!.lastFrame()?.replace(/\s+/g, ' ')).toContain('initial display read rejected'));
    expect(client.getSnapshot().readStatus).toBe('incomplete');
    if (!beforeStartup) {
      vi.setSystemTime(new Date('2026-10-21T10:00:01Z'));
      await save();
    }
    vi.setSystemTime(new Date('2026-10-21T10:00:05Z'));
    iterator.mockRestore();
    await waitFor(() => {
      expect(client.getSnapshot().readStatus).toBe('complete');
      expect(client.getSnapshot().items.filter((item) => item.kind === 'display_event')).toHaveLength(beforeStartup ? 0 : 1);
      expect(transcript().some((entry) => entry.content.includes(summary))).toBe(false);
      expect(transcript().filter((entry) => entry.content.includes(notification.body))).toHaveLength(beforeStartup ? 0 : 1);
    });
    const polls = read.mock.calls.length;
    await waitFor(() => expect(read.mock.calls.length).toBeGreaterThan(polls + 1));
    for (const [props] of vi.mocked(TranscriptView).mock.calls) {
      expect(props.entries.some((entry) => entry.content.includes('起動前の記録'))).toBe(false);
      expect(props.entries.some((entry) => entry.content.includes(summary))).toBe(false);
      expect(props.entries.filter((entry) => entry.content.includes(notification.body)).length).toBeLessThanOrEqual(beforeStartup ? 0 : 1);
    }
  });

  it('omits work logs in every repository while applying the notification startup time to added repositories', async () => {
    const goals = await createGoalsWithHistory();
    const added = join(cwd, 'added');
    mkdirSync(added);
    const addedStore = new GoalStore(added);
    const addedGoal = await addedStore.create({ ...goalRecord(), id: randomUUID(), workLog: goals[0]!.workLog });
    const notification = { id: randomUUID(), kind: 'progress' as const, body: '起動前の進捗', recordedAt: '2026-10-14T00:00:00Z' };
    await store.update(goals[0]!.id, (goal) => ({ ...goal, notifications: [notification] }));
    await addedStore.update(addedGoal.id, (goal) => ({ ...goal, notifications: [notification] }));
    const assignment = { kind: 'workspace' as const, workspaceId: randomUUID(), name: 'Startup workspace',
      repositoryDirectories: [cwd, added] };
    const all = await readManagerTestDisplay(cwd, 'en', assignment);
    expect(all.events.map((event) => event.id)).toEqual([
      JSON.stringify([cwd, goals[0]!.id, 'notification', notification.id]),
      JSON.stringify([added, addedGoal.id, 'notification', notification.id]),
    ]);
    const bounded = await readManagerTestDisplay(cwd, 'en', assignment, Date.now());
    expect(bounded.events).toEqual([]);
    expect((await addedStore.get(addedGoal.id)).workLog).toEqual(goals[0]!.workLog);
  });

  it.each(['ja', 'en'] as const)('hides work logs and historical notices but keeps diagnostics and new notifications in the same screen in %s', async (lang) => {
    const goals = await createGoalsWithHistory();
    const notice = '起動前に保存した通知';
    await store.update(goals[0]!.id, (goal) => ({ ...goal, notifications: [{
      id: randomUUID(), recordedAt: '2026-10-14T00:00:00Z', kind: 'custom', body: notice,
    }] }));
    const broken = await store.create({ ...goalRecord(), id: randomUUID() });
    const brokenFile = join(cwd, '.takt', 'goals', broken.id, 'goal.json');
    writeFileSync(brokenFile, '{}');
    const { client, read } = await mount(lang);
    await waitFor(() => {
      expect(client.getSnapshot().readStatus).toBe('incomplete');
      expect(transcript().filter((entry) => entry.content.includes(notice))).toEqual([]);
      expect(transcript().some((entry) => entry.content.includes(brokenFile))).toBe(true);
    });

    const newSummary = '起動後に届いた作業の全文\n' + '新着の詳細。'.repeat(30) + '新着末尾';
    const newNotice = '起動後に届いた人向け通知';
    await store.update(goals[1]!.id, (goal) => ({ ...appendGoalWorkLog(goal, { summary: newSummary }),
      notifications: [{ id: randomUUID(), kind: 'progress', body: newNotice, recordedAt: new Date().toISOString() }] }));
    writeFileSync(brokenFile, JSON.stringify(broken));
    await waitFor(() => expect(transcript().filter((entry) => entry.content.includes(newNotice))).toHaveLength(1));
    const polls = read.mock.calls.length;
    await waitFor(() => expect(read.mock.calls.length).toBeGreaterThan(polls));

    for (const [props] of vi.mocked(TranscriptView).mock.calls) {
      for (const entry of props.entries) {
        expect(entry.content).not.toContain('起動前の記録');
        expect(entry.content).not.toContain(newSummary);
      }
    }
    expect(transcript().filter((entry) => entry.content.includes(notice))).toEqual([]);
    expect((await store.get(goals[0]!.id)).notifications).toEqual([{
      id: expect.any(String), recordedAt: '2026-10-14T00:00:00Z', kind: 'custom', body: notice,
    }]);
    expect(transcript().filter((entry) => entry.content.includes(newNotice))).toHaveLength(1);
    expect((await store.get(goals[1]!.id)).workLog.at(-1)!.summary).toBe(newSummary);
    for (const goal of goals) expect((await store.get(goal.id)).workLog.slice(0, 30)).toEqual(goal.workLog);
  });

  const countLine = (lang: 'ja' | 'en'): string => {
    const rows = app!.lastFrame()!.split('\n')
      .filter((row) => (lang === 'ja' ? /\| 進行中/u : /\| (?:in progress|ongoing|active)/iu).test(row));
    expect(rows).toHaveLength(1);
    return rows[0]!;
  };

  it.each(['ja', 'en'] as const)('shows two ongoing goals and four inquiries on the bottom status line without key guidance in %s', async (lang) => {
    await store.create({ ...goalRecord(), questions: [question({}), question({ id: nextQuestionId })] });
    await store.create({ ...goalRecord(), id: randomUUID(), executionStatus: 'paused',
      questions: [question({ id: randomUUID() })] });
    await new StandaloneInquiryStore(getGlobalConfigDir(), { kind: 'repository', repositoryDirectory: cwd })
      .create({ body: 'ゴールなしの問い合わせ' });
    await mount(lang, undefined, []);
    await waitFor(() => {
      const line = countLine(lang);
      expect(line).toMatch(lang === 'ja' ? /進行中\s*2/u : /(?:in progress|ongoing|active)\s*:?\s*2/iu);
      expect(line).toMatch(lang === 'ja' ? /未回答\s*4/u : /(?:pending|unanswered)\s*:?\s*4/iu);
      expect(app!.lastFrame()!.split('\n').at(-1)).toBe(line);
      expect(line).not.toMatch(/\^|Enter|Esc|Ctrl/u);
    });
  });

  it.each(['ja', 'en'] as const)('keeps zero counts on the bottom status line without key guidance in %s', async (lang) => {
    await mount(lang, undefined, []);
    await waitFor(() => {
      expect(countLine(lang)).toMatch(lang === 'ja' ? /進行中\s*0.*未回答\s*0/u
        : /(?:in progress|ongoing|active)\s*:?\s*0.*(?:pending|unanswered)\s*:?\s*0/iu);
      expect(app!.lastFrame()!.split('\n').at(-1)).toBe(countLine(lang));
      expect(countLine(lang)).not.toMatch(/\^|Enter|Esc|Ctrl/u);
    });
  });

  it('shows the single repository heading and counts on the bottom status line at width 80', async () => {
    await mount('ja', undefined, []);
    vi.spyOn(app!.stdout, 'columns', 'get').mockReturnValue(80);
    app!.stdout.emit('resize');
    await waitFor(() => {
      const rows = app!.lastFrame()!.split('\n');
      expect(rows.at(-1)).toBe(`担当: ${basename(cwd)} | 進行中 0 ／ マージ待ち 0 ／ 未回答 0`);
      expect(rows.slice(0, -1).join('\n')).not.toMatch(/担当:|進行中/u);
      expect(rows.join('')).not.toContain(cwd);
      for (const row of rows) {
        expect(row).not.toMatch(/^manager\s*—/u);
      }
    });
  });

  it('shows the repository name and remaining repository count instead of the workspace name', async () => {
    const directories = [cwd, join(cwd, 'docs'), join(cwd, 'site')];
    for (const directory of directories.slice(1)) mkdirSync(directory);
    await mount('ja', { kind: 'workspace', workspaceId: randomUUID(), name: '作業用workspace', repositoryDirectories: directories }, []);
    await waitFor(() => {
      expect(app!.lastFrame()!.split('\n').at(-1)).toBe(`担当: ${basename(cwd)} ほか 2 件 | 進行中 0 ／ マージ待ち 0 ／ 未回答 0`);
    });
  });

  it.each([1, 3])('keeps short and long repository headings on one line for %i assigned repositories at width 80', async (count) => {
    for (const name of ['開発-0-作業', `開発-0-${'作業'.repeat(30)}`]) {
      const directories = [join(cwd, name), ...Array.from({ length: count - 1 }, (_, index) => join(cwd, `other-${index}`))];
      for (const directory of directories) mkdirSync(directory, { recursive: true });
      await mount('ja', { kind: 'workspace', workspaceId: randomUUID(), name: '開発担当', repositoryDirectories: directories }, []);
      vi.spyOn(app!.stdout, 'columns', 'get').mockReturnValue(80);
      app!.stdout.emit('resize');
      await waitFor(() => {
        const rows = app!.lastFrame()!.split('\n');
        const status = rows.at(-1)!;
        expect(status).toMatch(/^担当: 開発-0-/u);
        expect(status).toContain(' | 進行中 0 ／ マージ待ち 0 ／ 未回答 0');
        expect(stringWidth(status)).toBeLessThanOrEqual(80);
        if (name === '開発-0-作業') {
          expect(status).toBe(`担当: ${name}${count > 1 ? ' ほか 2 件' : ''} | 進行中 0 ／ マージ待ち 0 ／ 未回答 0`);
        } else expect(status).toContain('…');
        expect(rows.slice(0, -1).join('\n')).not.toMatch(/担当:|進行中/u);
      });
      app!.unmount();
    }
  });

  it.each(['ja', 'en'] as const)('shows an empty assignment instead of the working directory on initial render and refresh in %s', async (lang) => {
    const assignment: ManagerAssignment = { kind: 'workspace', workspaceId: randomUUID(), name: '空のworkspace', repositoryDirectories: [] };
    const { read } = await mount(lang, assignment, []);
    const checkHeading = () => {
      const rows = app!.lastFrame()!.split('\n');
      expect(rows.at(-1)).toBe([getLabel('manager.selectionEmpty.repository', lang),
        getLabel('manager.counts', lang, { goals: '0', awaiting: '0', questions: '0' })].join(' | '));
      for (const value of [basename(cwd), assignment.workspaceId]) expect(rows.at(-1)).not.toContain(value);
    };
    checkHeading();
    await waitFor(() => {
      expect(read).toHaveBeenCalled();
      expect(app!.lastFrame()).not.toContain(lang === 'ja' ? '処理中' : 'Working');
      checkHeading();
    });
  });

  describe.each([80, 40])('input guidance at width %i', (columns) => {
    it('shows the complete Japanese key guidance below the input and the status line last', async () => {
      await mount('ja', undefined, []);
      vi.spyOn(app!.stdout, 'columns', 'get').mockReturnValue(columns);
      app!.stdout.emit('resize');
      const expected = getLabel('manager.inputHint', 'ja');
      await waitFor(() => {
        const frame = app!.lastFrame()!;
        const rows = frame.split('\n');
        const promptEnd = rows.map((row) => row.startsWith('╰')).lastIndexOf(true);
        expect(promptEnd).toBeGreaterThan(0);
        const statusRows = columns === 40 ? 2 : 1;
        const hintRows = rows.slice(promptEnd + 1, -statusRows).filter((row) => row.trim() !== '');
        expect(hintRows.join('').replace(/\s+/gu, '')).toBe(expected.replace(/\s+/gu, ''));
        expect(hintRows.length).toBeGreaterThan(1);
        for (const row of rows.slice(rows.findIndex((row) => row.startsWith('╭')))) expect(stringWidth(row)).toBeLessThanOrEqual(columns);
        const heading = getLabel('manager.assignmentHeading', 'ja', { name: basename(cwd) });
        const details = getLabel('manager.counts', 'ja', { goals: '0', awaiting: '0', questions: '0' });
        expect(rows.slice(-statusRows)).toEqual(columns === 40 ? [heading, details] : [`${heading} | ${details}`]);
        const beforeInput = rows.slice(0, rows.map((row) => row.startsWith('╭')).lastIndexOf(true)).join('');
        expect(beforeInput).not.toMatch(/担当:|進行中/u);
      });
    });
  });

  it.each(['ja', 'en'] as const)('explains clearing a draft and exiting when empty on every Ctrl+C hint (%s)', (lang) => {
    const keys = ['tui.ui.hint', 'director.inputHint', 'director.compactInputHint', 'manager.inputHint'] as const;
    for (const key of keys) {
      const label = getLabel(key, lang, { count: '' });
      expect(label, `${key} (${lang})`).toMatch(lang === 'ja' ? /消|クリア/u : /clear/iu);
      expect(label, `${key} (${lang})`).toMatch(lang === 'ja' ? /終了|退出|抜/u : /exit|leave|quit/iu);
    }
  });

  it('shows the full English Ctrl+C hint within 80 columns', () => {
    expect(stringWidth(getLabel('tui.ui.hint', 'en'))).toBeLessThanOrEqual(80);
  });

  it('shows an English assignment heading and all key guidance below the input at width 80', async () => {
    await mount('en', undefined, []);
    vi.spyOn(app!.stdout, 'columns', 'get').mockReturnValue(80);
    app!.stdout.emit('resize');
    await waitFor(() => {
      const rows = app!.lastFrame()!.split('\n');
      expect(rows.at(-1)).toMatch(/^[A-Za-z][^:]*: /u);
      expect(rows.at(-1)).toContain(basename(cwd));
      const promptEnd = rows.map((row) => row.startsWith('╰')).lastIndexOf(true);
      const hint = rows.slice(promptEnd + 1).join(' ');
      expect(hint).toMatch(/Enter\s+Send.*Shift\+Enter\s+Newline.*Esc.*\^P.*\^R.*\^G.*\^T.*\^C/iu);
      expect(hint).not.toContain('/make-goal');
      for (const row of rows.slice(promptEnd + 1)) expect(row).not.toMatch(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u);
      for (const row of rows.slice(rows.findIndex((row) => row.startsWith('╭')))) expect(stringWidth(row)).toBeLessThanOrEqual(80);
    });
  });

  it.each(['ja', 'en'] as const)('replaces fixed goal and inquiry panels with counts and key guidance in %s', async (lang) => {
    const completion = { goalBranch: 'goal', goalSha: 'a'.repeat(40), targetBranch: 'main',
      targetSha: 'b'.repeat(40), summary: '完成の根拠', instructions: [],
      changeSummary: { filesChanged: 0, additions: 0, deletions: 0, files: [], truncated: false, totalsTruncated: false } };
    const names = ['完成した名前', '中止した名前', '進行中の名前'];
    for (const [index, name] of names.entries()) await store.create({
      ...goalRecord(), id: randomUUID(), objective: name,
      status: index === 0 ? 'completed' : 'created', executionStatus: index === 0 ? 'paused' : index === 1 ? 'aborted' : 'active',
      ...(index === 0 ? { completion } : {}),
      questions: index === 2 ? [question({ body: '画面へ固定表示しない問い合わせ本文' })] : [],
    });
    await mount(lang);
    await waitFor(() => expect(countLine(lang)).toMatch(lang === 'ja' ? /進行中\s*1.*未回答\s*1/u
      : /(?:in progress|ongoing|active)\s*:?\s*1.*(?:pending|unanswered)\s*:?\s*1/iu));
    const rows = app!.lastFrame()!.split('\n');
    for (const row of rows) {
      for (const name of names) expect(row).not.toContain(name);
      expect(row).not.toContain('画面へ固定表示しない問い合わせ本文');
      expect(row).not.toMatch(/\/(?:go|answer|pause|resume|abort)\b/u);
      expect(row).not.toMatch(/全ゴール|ゴールの状態|中止済みのゴール|一時停止中のゴール|Goal statuses|Aborted goals|Paused goals/iu);
      expect(row).not.toMatch(/provider.*API|API.*(?:費用|cost)/iu);
    }
    expect(rows.join('').replace(/\s+/gu, '')).not.toContain(getLabel('manager.costNotice', lang).replace(/\s+/gu, ''));
  });

  it.each(['ja', 'en'] as const)('refreshes counts after status and inquiry changes in the same %s screen', async (lang) => {
    const saved = await store.create({ ...goalRecord(), questions: [question({})] });
    await mount(lang);
    await waitFor(() => expect(countLine(lang)).toMatch(lang === 'ja' ? /進行中\s*1.*未回答\s*1/u
      : /(?:in progress|ongoing|active)\s*:?\s*1.*(?:pending|unanswered)\s*:?\s*1/iu));
    await store.update(saved.id, (goal) => ({ ...goal, executionStatus: 'paused',
      questions: [...goal.questions!, question({ id: nextQuestionId })] }));
    await waitFor(() => expect(countLine(lang)).toMatch(lang === 'ja' ? /進行中\s*1.*未回答\s*2/u
      : /(?:in progress|ongoing|active)\s*:?\s*1.*(?:pending|unanswered)\s*:?\s*2/iu));
    await store.update(saved.id, (goal) => ({ ...goal, executionStatus: 'aborted' }));
    await waitFor(() => expect(countLine(lang)).toMatch(lang === 'ja' ? /進行中\s*0.*未回答\s*2/u
      : /(?:in progress|ongoing|active)\s*:?\s*0.*(?:pending|unanswered)\s*:?\s*2/iu));
  });

  it.each(['ja', 'en'] as const)('hides patrol and ordinary records while preserving their full saved contents in %s', async (lang) => {
    const saved = await store.create(goalRecord());
    const { read } = await mount(lang);
    await waitFor(() => expect(read).toHaveBeenCalled());
    await read.mock.results[0]!.value;
    await waitFor(() => expect(transcript()).toHaveLength(1));
    const patrol = '  変化なし\n\t' + 'e\u0301👩‍💻'.repeat(60) + '\n巡回の末尾';
    const ordinary = patrol;
    await store.update(saved.id, (goal) => appendGoalWorkLog(appendGoalWorkLog(goal, {
      summary: patrol, kind: 'patrol',
    }), { summary: ordinary }));
    const polls = read.mock.calls.length;
    await waitFor(() => expect(read.mock.calls.length).toBeGreaterThan(polls));
    await read.mock.results.at(-1)!.value;
    for (const [props] of vi.mocked(TranscriptView).mock.calls) {
      expect(props.entries.some((entry) => entry.content.includes('変化なし'))).toBe(false);
    }
    expect((await store.get(saved.id)).workLog.map((record) => record.summary)).toEqual([patrol, ordinary]);
  });

  describe.each(['ja', 'en'] as const)('selection lists in %s', (lang) => {
    describe.each([38, 40, 160])('terminal width %i', (columns) => {
      it.each(['answer', 'goal'] as const)('renders compact %s candidates outside the log and Esc leaves the store unchanged', async (command) => {
        const saved = await store.create({ ...goalRecord(), objective,
          executionStatus: 'paused', questions: [question({ kind: 'question' })] });
        const file = join(cwd, '.takt', 'goals', saved.id, 'goal.json');
        const before = readFileSync(file, 'utf8');
        const calls = await mount(lang);
        vi.spyOn(app!.stdout, 'columns', 'get').mockReturnValue(columns);
        app!.stdin.write(command === 'answer' ? '\x12' : '\x07');
        const list = () => boxes(app!.lastFrame()!).find((box) => /↑|↓/u.test(box) && /Enter/u.test(box) && /Esc/u.test(box));
        await waitFor(() => expect(list()).toBeDefined());
        const selectedBox = list()!;
        if (columns === 160) {
          const rows = contentRows(selectedBox).filter((row) => row.includes(shortName));
          expect(rows).toHaveLength(1);
          expect(rows[0]).toMatch(command === 'answer'
            ? (lang === 'ja' ? /質問/u : /question/iu)
            : (lang === 'ja' ? /実行|一時停止|停止中/u : /active|paused/iu));
        }
        if (columns === 40) {
          const prefix = command === 'goal' ? `${saved.id.slice(0, 8)} · ` : lang === 'ja' ? '質問' : 'Question';
          const rows = contentRows(selectedBox).filter((row) => row.startsWith(prefix));
          expect(rows).toHaveLength(1);
          if (command === 'goal') {
            expect(rows[0]).toContain(`${prefix}${objective.slice(0, 6)}`);
            expect(selectedBox).not.toContain(objective);
          }
          expect(rows[0]).toMatch(/…$/u);
        }
        expect(selectedBox).not.toContain(saved.id);
        expect(selectedBox).not.toContain('本文の末尾');
        for (const option of saved.questions![0]!.options!) expect(selectedBox).not.toContain(option);
        expect(app!.lastFrame()!.indexOf('会話ログの目印')).toBeLessThan(app!.lastFrame()!.indexOf(selectedBox));
        for (const line of selectedBox.split('\n')) expect(stringWidth(line)).toBeLessThanOrEqual(columns);
        app!.stdin.write('\x1b[27u');
        await waitFor(() => expect(list()).toBeUndefined());
        for (const call of [calls.answerQuestion, calls.pauseGoal, calls.resumeGoal, calls.abortGoal]) expect(call).not.toHaveBeenCalled();
        expect(readFileSync(file, 'utf8')).toBe(before);
        expect(await store.get(saved.id)).toEqual(saved);
      });
    });
  });

  it.each(['ja', 'en'] as const)('shows full details only after opening the answer in %s and preserves saved data', async (lang) => {
    const saved = await store.create({ ...goalRecord(), objective, executionStatus: 'paused', questions: [question({})] });
    const file = join(cwd, '.takt', 'goals', saved.id, 'goal.json');
    const before = readFileSync(file, 'utf8');
    await mount(lang);
    await waitFor(() => expect(countLine(lang)).toBeDefined());
    const initialFrame = app!.lastFrame()!;
    await openAnswer();
    const detail = answerDialogs()[0]!;
    const visible = detail.replace(/[│\s]+/gu, '');
    expect(visible).toContain(body.replace(/\s+/gu, ''));
    for (const option of saved.questions![0]!.options!) expect(detail).toContain(option);
    expect(detail).toContain(lang === 'ja' ? '推奨' : 'Recommendation');
    expect(detail).toContain(saved.questions![0]!.recommendation);
    expect(initialFrame).not.toContain('本文の末尾');
    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(await store.get(saved.id)).toEqual(saved);
  });

  it.each([false, true])('keeps the prompt and answer target when another inquiry arrives with an open dialog=%s', async (open) => {
    const saved = await store.create({ ...goalRecord(), questions: [question({})] });
    const { read, answerQuestion } = await mount('en');
    await waitFor(() => expect(countLine('en')).toBeDefined());
    if (open) await openAnswer();
    app!.stdin.write('unsent draft');
    await waitFor(() => expect(prompt().text).toBe('unsent draft'));
    const before = { disabled: prompt().disabled, placeholder: prompt().placeholder };
    expect(before).toEqual({ disabled: false, placeholder: open ? 'Enter your answer' : 'Discuss your goal' });
    const polls = read.mock.calls.length;
    await store.update(saved.id, (goal) => ({ ...goal, questions: [...goal.questions!, question({ id: nextQuestionId, body: '新着の問い合わせ' })] }));
    await waitFor(() => {
      expect(read.mock.calls.length).toBeGreaterThan(polls);
      expect(countLine('en')).toMatch(/(?:pending|unanswered)\s*:?\s*2/iu);
      expect(prompt()).toMatchObject({ ...before, text: 'unsent draft' });
      const dialogs = answerDialogs();
      expect(dialogs).toHaveLength(open ? 1 : 0);
      if (open) expect(dialogs[0]).toContain('出力形式を選んでください。');
    });
    expect(answerQuestion).not.toHaveBeenCalled();
  });

  it.each([true, false])('returns from answer details to the list on Esc and keeps the stored inquiry pending with options=%s', async (withOptions) => {
    const inquiry = question(withOptions ? {} : { options: undefined });
    const saved = await store.create({ ...goalRecord(), questions: [inquiry] });
    const file = join(cwd, '.takt', 'goals', saved.id, 'goal.json');
    const before = readFileSync(file, 'utf8');
    const { read, answerQuestion } = await mount('en');
    await waitFor(() => expect(countLine('en')).toBeDefined());
    await openAnswer();
    app!.stdin.write('\x1b[27u');
    await waitFor(() => expect(answerDialogs()).toEqual([]));
    const polls = read.mock.calls.length;
    await waitFor(() => expect(read.mock.calls.length).toBeGreaterThan(polls));
    expect(answerQuestion).not.toHaveBeenCalled();
    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(await store.get(saved.id)).toEqual(saved);
    expect((await readManagerTestDisplay(cwd, 'en')).questions).toEqual([
      { goalId: saved.id, repositoryDirectory: cwd, objective: saved.objective, question: saved.questions![0] },
    ]);
    expect(countLine('en')).toMatch(/(?:pending|unanswered)\s*:?\s*1/iu);
    expect(prompt()).toMatchObject({ disabled: true, placeholder: 'Discuss your goal' });
    const list = boxes(app!.lastFrame()!).find((box) => box.includes(getLabel('manager.selectionTitles.answer', 'en')));
    expect(list).toBeDefined();
    expect(list).toContain('出力形式を選んでください。');
    app!.stdin.write('\r');
    await waitFor(() => expect(answerDialogs()).toHaveLength(1));
    expect(answerQuestion).not.toHaveBeenCalled();
  });
});
