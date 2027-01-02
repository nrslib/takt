import { createElement } from 'react';
import { cleanup, render } from 'ink-testing-library';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import * as os from 'node:os';
import { dirname, join } from 'node:path';
import { ManagerView } from '../features/manager/ManagerView.js';
import { DirectorView } from '../features/director/DirectorView.js';
import { getLabel } from '../shared/i18n/index.js';
import { stripAnsi } from '../shared/utils/text.js';
import { createInquiry } from '../infra/goals/inquiry.js';
import { conversationId } from '../infra/conversations/identity.js';
import { DOWN, ENTER, ManagerClientDouble, QUESTION_MENU, UP } from './helpers/manager-tui-fixtures.js';

// Native ESM namespaces need a spyable facade while retaining real filesystem I/O.
vi.mock('node:fs', async (original) => ({ ...(await original<typeof import('node:fs')>()) }));
vi.mock('node:fs/promises', async (original) => ({ ...(await original<typeof import('node:fs/promises')>()) }));
vi.mock('node:os', async (original) => ({ ...(await original<typeof import('node:os')>()) }));

type App = ReturnType<typeof render>;
const roots = { claude: '.claude/skills', codex: '.agents/skills', codexSecondary: '.codex/skills', opencode: '.config/opencode/skills' };
const body = '# Coding\nCODING_BODY\n参照: references/rules.md\n';
const instruction = 'この関数を見直して';
const waitFor = (assertion: () => void): Promise<void> => vi.waitFor(assertion, { timeout: 2000 });

function prompt(app: App): string {
  const frame = stripAnsi(app.lastFrame() ?? '');
  return frame.slice(frame.lastIndexOf('╭'), frame.lastIndexOf('╰'));
}

async function type(app: App, text: string): Promise<void> {
  app.stdin.write(`\x1b[200~${text}\x1b[201~`);
  await waitFor(() => expect(prompt(app)).toContain(text.split('\n')[0]!));
}

async function submit(app: App, text: string): Promise<void> {
  await type(app, text);
  app.stdin.write(ENTER);
}

function expectedMessage(tool: string, directory: string, content: string, following: string): string {
  return `Skill ${tool}:coding\nSkill directory: ${directory}\n\n<skill>\n${content}\n</skill>${following === '' ? '' : `\n\n${following}`}`;
}

describe.each(['manager', 'director'] as const)('%s のスキル入力', (screen) => {
  let home: string;
  let cwd: string;
  let app: App | undefined;
  let client: ManagerClientDouble;

  beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(), 'takt-manager-director-skills-')));
    cwd = join(home, 'project');
    fs.mkdirSync(cwd);
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('CODEX_HOME', join(home, 'unused-codex-home'));
    vi.stubEnv('XDG_CONFIG_HOME', join(home, 'unused-config-home'));
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    const assignment = screen === 'manager'
      ? { kind: 'repository' as const, repositoryDirectory: cwd, repositoryDirectories: [cwd] }
      : { kind: 'daemon' as const, repositoryDirectories: [] };
    client = new ManagerClientDouble({
      state: { conversationId: conversationId(screen === 'manager'
        ? { kind: 'repository', repositoryDirectory: cwd } : { kind: 'daemon' }),
      assignment, revision: 1, proposals: [], approvals: [], running: null, interrupted: false },
      items: [{ kind: 'assignment', assignment }],
    });
  });

  afterEach(() => {
    app?.unmount();
    app = undefined;
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  });

  function writeSkill(root: string, name: string, content: string): string {
    const directory = join(home, root, name);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(join(directory, 'SKILL.md'), content);
    return directory;
  }

  async function mount(): Promise<App> {
    app = screen === 'manager'
      ? render(createElement(ManagerView, { cwd, client, lang: 'en', onExit: vi.fn(), initialDiagnostics: [],
        assignment: { kind: 'repository', repositoryDirectory: cwd, repositoryDirectories: [cwd] } }))
      : render(createElement(DirectorView, { client, lang: 'en', onExit: vi.fn(), startedAt: Date.now() }));
    const view = app;
    await waitFor(() => expect(prompt(view)).toContain(screen === 'manager' ? 'Discuss your goal' : getLabel('director.placeholder', 'en')));
    return view;
  }

  function observeReads(): () => readonly string[] {
    const sync = vi.spyOn(fs, 'readFileSync');
    const async = vi.spyOn(fsPromises, 'readFile');
    return () => [...sync.mock.calls, ...async.mock.calls].map(([path]) => {
      const value = String(path);
      return fs.existsSync(value) ? fs.realpathSync(value) : value;
    });
  }

  function frame(view: App): string {
    return stripAnsi(view.lastFrame() ?? '').replace(/\s/gu, '');
  }

  async function readFailure(view: App, tool: string, name: string, locations: readonly string[]): Promise<void> {
    const notice = getLabel('tui.skills.readFailed', 'en', { reference: `${tool}:${name}`,
      paths: locations.map((root) => join(home, root, name, 'SKILL.md')).join('\n') });
    await waitFor(() => expect(frame(view)).toContain(notice.replace(/\s/gu, '')));
    expect(client.submit).not.toHaveBeenCalled();
  }

  function delaySkillRead(path: string) {
    const actualRead = fsPromises.readFile;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const read = vi.spyOn(fsPromises, 'readFile').mockImplementation(async (...args) => {
      if (String(args[0]) === path) await gate;
      return actualRead(...args);
    });
    return { read, release };
  }

  async function beginDiscussion(initialDraft?: string) {
    const question = createInquiry({ body: 'Which configuration?', options: ['A', 'B'] });
    const target = { goalId: '550e8400-e29b-41d4-a716-446655440000', repositoryDirectory: cwd };
    client.change({ items: [...client.getSnapshot().items, { kind: 'inquiry', inquiry: { target, question, objective: 'Choose configuration' } }] });
    const view = await mount();
    if (initialDraft !== undefined) await type(view, initialDraft);
    view.stdin.write(QUESTION_MENU);
    await waitFor(() => expect(view.lastFrame()).toContain(getLabel('manager.selectionTitles.answer', 'en')));
    view.stdin.write(ENTER);
    await waitFor(() => expect(view.lastFrame()).toContain('Discuss this question'));
    view.stdin.write('\t');
    await waitFor(() => expect(view.lastFrame()).toContain('› Discuss this question'));
    view.stdin.write(ENTER);
    await waitFor(() => expect(view.lastFrame()).toContain('Discussing question'));
    return { view, question, target };
  }

  it('スキルを展開して送る', async () => {
    const directory = writeSkill(roots.claude, 'coding', body);
    const view = await mount();
    await submit(view, `/skill:claude:coding ${instruction}`);
    await waitFor(() => expect(client.commands()).toEqual([
      { kind: 'message', text: expectedMessage('claude', directory, body, instruction) },
    ]));
  });

  it.each([['codex', roots.codex], ['codex', roots.codexSecondary], ['opencode', roots.opencode]] as const)(
    '%s の固定ルート %s から読み込む', async (tool, root) => {
      const directory = writeSkill(root, 'coding', body);
      const view = await mount();
      await submit(view, `/skill:${tool}:coding ../secret を説明して`);
      await waitFor(() => expect(client.commands()).toEqual([
        { kind: 'message', text: expectedMessage(tool, directory, body, '../secret を説明して') },
      ]));
    });

  it.each(['claude', 'codex'] as const)('読み込めない %s スキルのエラーと試行パスを表示して送信しない', async (tool) => {
    const view = await mount();
    await submit(view, `/skill:${tool}:no-such-skill`);
    await readFailure(view, tool, 'no-such-skill', tool === 'claude' ? [roots.claude] : [roots.codex, roots.codexSecondary]);
    await submit(view, '失敗後の通常入力');
    await waitFor(() => expect(client.commands()).toEqual([{ kind: 'message', text: '失敗後の通常入力' }]));
  });

  it('読み取り権限エラーを表示して別ルートへ切り替えず送信しない', async () => {
    const directory = writeSkill(roots.codex, 'coding', body);
    writeSkill(roots.codexSecondary, 'coding', 'SECOND_ROOT_BODY');
    const actualRead = fsPromises.readFile;
    const read = vi.spyOn(fsPromises, 'readFile').mockImplementation((...args) => {
      if (String(args[0]) === join(directory, 'SKILL.md')) return Promise.reject(Object.assign(new Error('fixture denied'), { code: 'EACCES' }));
      return actualRead(...args);
    });
    const view = await mount();
    await submit(view, '/skill:codex:coding');
    await readFailure(view, 'codex', 'coding', [roots.codex, roots.codexSecondary]);
    expect(read.mock.calls.map(([path]) => String(path))).toContain(join(directory, 'SKILL.md'));
    expect(read.mock.calls.map(([path]) => String(path))).not.toContain(join(home, roots.codexSecondary, 'coding', 'SKILL.md'));
  });

  it('読み込み中も後続メッセージとの送信順を保つ', async () => {
    const directory = writeSkill(roots.claude, 'coding', body);
    const path = join(directory, 'SKILL.md');
    const pending = delaySkillRead(path);
    try {
      const view = await mount();
      await submit(view, '/skill:claude:coding');
      await waitFor(() => expect(pending.read).toHaveBeenCalledWith(path, 'utf8'));
      await submit(view, '後続のメッセージ');
      await waitFor(() => expect(prompt(view)).toContain(screen === 'manager' ? 'Discuss your goal' : getLabel('director.placeholder', 'en')));
      expect(client.commands()).toEqual([]);
      pending.release();
      await waitFor(() => expect(client.commands()).toEqual([
        { kind: 'message', text: expectedMessage('claude', directory, body, '') },
        { kind: 'message', text: '後続のメッセージ' },
      ]));
    } finally { pending.release(); }
  });

  it('読み込み中に画面を閉じたら送信しない', async () => {
    const directory = writeSkill(roots.claude, 'coding', body);
    const path = join(directory, 'SKILL.md');
    const pending = delaySkillRead(path);
    try {
      const view = await mount();
      await submit(view, '/skill:claude:coding');
      await waitFor(() => expect(pending.read).toHaveBeenCalledWith(path, 'utf8'));
      view.unmount();
      pending.release();
      await Promise.allSettled(pending.read.mock.results.map((result) => result.value));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(client.close).toHaveBeenCalled();
      expect(client.submit).not.toHaveBeenCalled();
    } finally { pending.release(); }
  });

  it.each(['../secret', 'nested/secret', 'nested\\secret', 'coding..invalid'])('%s を拒否してスキル本文を読まず送信しない', async (name) => {
    writeSkill('.claude', 'secret', 'OUTSIDE_SECRET');
    const reads = observeReads();
    const view = await mount();
    await submit(view, `/skill:claude:${name}`);
    await waitFor(() => expect(frame(view)).toContain(getLabel('tui.skills.name', 'en').replace(/\s/gu, '')));
    expect(reads().filter((path) => path.endsWith('/SKILL.md'))).toEqual([]);
    expect(client.submit).not.toHaveBeenCalled();
  });

  it.each(['root', 'directory', 'file'] as const)('外部を指す %s symlink を拒否して本文を読まない', async (location) => {
    const outside = writeSkill('outside', 'coding', 'OUTSIDE_SECRET');
    const root = join(home, roots.claude);
    const directory = join(root, 'coding');
    if (location === 'root') {
      fs.mkdirSync(dirname(root), { recursive: true });
      fs.symlinkSync(dirname(outside), root, 'dir');
    } else if (location === 'directory') {
      fs.mkdirSync(root, { recursive: true });
      fs.symlinkSync(outside, directory, 'dir');
    } else {
      fs.mkdirSync(directory, { recursive: true });
      fs.symlinkSync(join(outside, 'SKILL.md'), join(directory, 'SKILL.md'), 'file');
    }
    const reads = observeReads();
    const view = await mount();
    await submit(view, '/skill:claude:coding');
    await readFailure(view, 'claude', 'coding', [roots.claude]);
    expect(reads()).not.toContain(join(outside, 'SKILL.md'));
  });

  it('同じ画面でツール名に続けてスキル名をTAB補完する', async () => {
    const directory = writeSkill(roots.claude, 'coding', body);
    const view = await mount();
    await type(view, '/skill:cl');
    await waitFor(() => expect(stripAnsi(view.lastFrame() ?? '')).toMatch(/^❯ \/skill:claude:/mu));
    view.stdin.write('\t');
    await waitFor(() => expect(prompt(view)).toContain('❯ /skill:claude:'));
    view.stdin.write('co');
    await waitFor(() => expect(prompt(view)).toContain('❯ /skill:claude:co'));
    await waitFor(() => expect(stripAnsi(view.lastFrame() ?? '')).toMatch(/^❯ \/skill:claude:coding/mu));
    view.stdin.write('\t');
    await waitFor(() => expect(prompt(view)).toContain('❯ /skill:claude:coding'));
    view.stdin.write('|');
    await waitFor(() => expect(prompt(view)).toContain('❯ /skill:claude:coding|'));
    view.stdin.write('\x7f');
    await waitFor(() => expect(prompt(view)).not.toContain('|'));
    view.stdin.write(` ${instruction}`);
    await waitFor(() => expect(prompt(view)).toContain(instruction));
    view.stdin.write(ENTER);
    await waitFor(() => expect(client.commands()).toEqual([
      { kind: 'message', text: expectedMessage('claude', directory, body, instruction) },
    ]));
  });

  it('複数のスキル候補を上下で選択してTABで確定する', async () => {
    const directory = writeSkill(roots.claude, 'coding', body);
    writeSkill(roots.claude, 'copy', 'COPY_BODY');
    const view = await mount();
    await type(view, '/skill:claude:co');
    await waitFor(() => expect(stripAnsi(view.lastFrame() ?? '')).toMatch(/^❯ \/skill:claude:coding/mu));
    view.stdin.write(DOWN);
    await waitFor(() => expect(stripAnsi(view.lastFrame() ?? '')).toMatch(/^❯ \/skill:claude:copy/mu));
    view.stdin.write(UP);
    await waitFor(() => expect(stripAnsi(view.lastFrame() ?? '')).toMatch(/^❯ \/skill:claude:coding/mu));
    view.stdin.write('\t');
    await waitFor(() => expect(prompt(view)).toContain('❯ /skill:claude:coding'));
    view.stdin.write(ENTER);
    await waitFor(() => expect(client.commands()).toEqual([
      { kind: 'message', text: expectedMessage('claude', directory, body, '') },
    ]));
  });

  it('スキル候補がないときはTABで入力を変更しない', async () => {
    writeSkill(roots.claude, 'coding', body);
    const view = await mount();
    await type(view, '/skill:claude:unknown');
    view.stdin.write('\t');
    view.stdin.write('|');
    await waitFor(() => expect(prompt(view)).toContain('❯ /skill:claude:unknown|'));
    expect(client.submit).not.toHaveBeenCalled();
  });

  it.each([
    '普通の文を送信する',
    '説明 /skill:claude:coding',
    '`/skill:claude:coding`',
    '> /skill:claude:coding',
    '<!-- /skill:claude:coding -->',
    '```\n/skill:claude:coding\n```',
    '~~~\n/skill:claude:coding\n~~~',
    '~~~\n```\n/skill:claude:coding\n```\n~~~',
    '```\n/skill:claude:coding',
    '~~~\n/skill:claude:coding',
  ])('通常入力と本文中のスキル指定をそのまま送る: %j', async (text) => {
    writeSkill(roots.claude, 'coding', body);
    const reads = observeReads();
    const view = await mount();
    await submit(view, text);
    await waitFor(() => expect(client.commands()).toEqual([{ kind: 'message', text }]));
    expect(reads().filter((path) => path.endsWith('/SKILL.md'))).toEqual([]);
  });

  if (screen === 'director') {
    it.each(['あり', 'なし'] as const)('通常会話の先頭空白付きスキル指定を展開せずtrimして送る（スキル%s）', async (presence) => {
      if (presence === 'あり') writeSkill(roots.claude, 'coding', body);
      const reads = observeReads();
      const view = await mount();
      await submit(view, ' /skill:claude:coding');
      await waitFor(() => expect(client.commands()).toEqual([{ kind: 'message', text: '/skill:claude:coding' }]));
      view.stdin.write(UP);
      await waitFor(() => expect(prompt(view)).toContain('❯  /skill:claude:coding'));
      view.stdin.write(ENTER);
      await waitFor(() => expect(client.commands()).toEqual([
        { kind: 'message', text: '/skill:claude:coding' }, { kind: 'message', text: '/skill:claude:coding' },
      ]));
      expect(reads().filter((path) => path.endsWith('/SKILL.md'))).toEqual([]);
    });

    it('質問相談でスキル読み込みに失敗しても入力を履歴から回収できる', async () => {
      const { view } = await beginDiscussion();
      const text = '/skill:claude:no-such-skill 詳しい依頼';
      await submit(view, text);
      await readFailure(view, 'claude', 'no-such-skill', [roots.claude]);
      view.stdin.write(UP);
      await waitFor(() => expect(prompt(view)).toContain(`❯ ${text}`));
    });

    it.each(['あり', 'なし'] as const)('質問相談の先頭空白付きスキル指定を展開せずtrimして送る（スキル%s）', async (presence) => {
      if (presence === 'あり') writeSkill(roots.claude, 'coding', body);
      const reads = observeReads();
      const { view, question, target } = await beginDiscussion();
      await submit(view, ' /skill:claude:coding');
      await waitFor(() => expect(client.commands()).toHaveLength(1));
      const command = client.commands()[0]!;
      expect(command.kind).toBe('message');
      if (command.kind !== 'message') throw new Error('Expected a conversation message');
      expect(command.text).toContain(JSON.stringify({ ...target, questionId: question.id }));
      expect(command.text.endsWith('\n\n/skill:claude:coding')).toBe(true);
      expect(reads().filter((path) => path.endsWith('/SKILL.md'))).toEqual([]);
    });
  }

  it.each(['/make-goal', '/verify', '/clear'])('会話にスラッシュ入力 %s を送信する', async (command) => {
    const view = await mount();
    await submit(view, command);
    const expected = command !== '/make-goal' ? { kind: 'message', text: command }
      : screen === 'manager' ? { kind: 'message', text: getLabel('manager.goSummaryRequest', 'en'), display: false, requestProposal: true,
          goalProposalRequest: { mode: 'single' } }
        : { kind: 'message', text: getLabel('director.goalProposalRequest', 'en'), display: false, requestProposal: true,
            goalProposalRequest: { mode: 'single' } };
    await waitFor(() => expect(client.commands()).toEqual([expected]));
  });

  it('非スキル入力のTAB操作を維持する', async () => {
    const view = await mount();
    if (screen === 'manager') {
      await type(view, '/');
      await waitFor(() => expect(stripAnsi(view.lastFrame() ?? '')).toMatch(/^❯ \/make-goal /mu));
      view.stdin.write(DOWN);
      await waitFor(() => expect(stripAnsi(view.lastFrame() ?? '')).toMatch(/^❯ \/make-goals /mu));
      view.stdin.write(DOWN);
      await waitFor(() => expect(stripAnsi(view.lastFrame() ?? '')).toMatch(/^❯ \/verify/mu));
      view.stdin.write('\t');
      await waitFor(() => expect(prompt(view)).toContain('❯ /verify'));
      view.stdin.write('details');
      await waitFor(() => expect(prompt(view)).toContain('❯ /verify details'));
      view.stdin.write(ENTER);
      await waitFor(() => expect(client.commands()).toEqual([{ kind: 'message', text: '/verify details' }]));
    } else {
      await type(view, '/ver');
      view.stdin.write('\t');
      view.stdin.write('ify');
      await waitFor(() => expect(prompt(view)).toContain('❯ /verify'));
      view.stdin.write(ENTER);
      await waitFor(() => expect(client.commands()).toEqual([{ kind: 'message', text: '/verify' }]));
    }
  });

  it('質問の相談文を組み立てる前にスキルを展開する', async () => {
    const directory = writeSkill(roots.claude, 'coding', body);
    const { view, question, target } = await beginDiscussion();
    await submit(view, `/skill:claude:coding ${instruction}`);
    await waitFor(() => expect(client.commands()).toHaveLength(1));
    const command = client.commands()[0]!;
    expect(command.kind).toBe('message');
    if (command.kind !== 'message') throw new Error('Expected a conversation message');
    expect(command.text).toContain(JSON.stringify({ ...target, questionId: question.id }));
    expect(command.text).toContain(expectedMessage('claude', directory, body, instruction));
    expect(command.text).not.toContain('/skill:claude:coding');
  });

  it('質問の相談入力でスキルをTAB補完する', async () => {
    const directory = writeSkill(roots.claude, 'coding', body);
    const { view, question, target } = await beginDiscussion();
    await type(view, '/skill:claude:co');
    await waitFor(() => expect(stripAnsi(view.lastFrame() ?? '')).toMatch(/^❯ \/skill:claude:coding/mu));
    view.stdin.write('\t');
    await waitFor(() => expect(prompt(view)).toContain('❯ /skill:claude:coding'));
    view.stdin.write(ENTER);
    await waitFor(() => expect(client.commands()).toHaveLength(1));
    expect(client.commands()[0]).toMatchObject({ kind: 'message', text: expect.stringContaining(expectedMessage('claude', directory, body, '')) });
    expect(client.commands()[0]).toMatchObject({ text: expect.stringContaining(JSON.stringify({ ...target, questionId: question.id })) });
  });

  if (screen === 'manager') {
    it('質問相談が閉じた後も通常入力のTAB補完を続けて使える', async () => {
      writeSkill(roots.claude, 'coding', body);
      writeSkill(roots.claude, 'copy', 'COPY_BODY');
      const { view } = await beginDiscussion('/ver');
      await type(view, '/skill:claude:co');
      await waitFor(() => expect(stripAnsi(view.lastFrame() ?? '')).toMatch(/^❯ \/skill:claude:coding/mu));
      view.stdin.write(DOWN);
      await waitFor(() => expect(stripAnsi(view.lastFrame() ?? '')).toMatch(/^❯ \/skill:claude:copy/mu));

      client.change({ items: client.getSnapshot().items.filter((item) => item.kind !== 'inquiry') });
      await waitFor(() => expect(prompt(view)).toContain('❯ /ver'));
      view.stdin.write('\t');
      await waitFor(() => expect(prompt(view)).toContain('❯ /verify '));
    });
  }
});
