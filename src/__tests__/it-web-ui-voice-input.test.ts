import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser, type BrowserContext, type BrowserServer, type Locator, type Page, type Route } from 'playwright';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { WebUiLocale } from '../../web-ui/public/i18n.js';
import type { DashboardState, Goal } from '../features/web-ui/director-api.js';
import { createWebUiServer, listenWebUiServer } from '../features/web-ui/server.js';
import type { WebWorkflowCatalog } from '../features/web-ui/workflow-catalog.js';
import { registerProject } from '../infra/config/global/projectRegistry.js';
import { installSpeechRecognitionMock, type SpeechApiMode, type SpeechMock } from './helpers/mock-speech-recognition.js';

function browserExecutablePath() {
  const configured = process.env.TAKT_BROWSER_EXECUTABLE_PATH;
  if (configured !== undefined) return configured;
  return [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    chromium.executablePath(),
  ].find((path) => existsSync(path));
}

type Surface = 'Director' | 'Manager' | '設定' | 'Workflow' | 'Viewer';
type RecordedRequest = { path: string; url: string; body: string | null };

function messageWrites(writes: RecordedRequest[]) {
  return writes.filter(({ path, body }) => /\/(?:commands|messages|chat)$/u.test(path)
    && (path !== '/api/settings/chat' || JSON.parse(body!).historyToProtect === undefined));
}

describe('Web UI 音声入力', () => {
  const browserTest = process.env.CI === undefined ? it.skipIf(browserExecutablePath() === undefined) : it;
  let browser: Browser | undefined;
  let browserServer: BrowserServer | undefined;
  afterAll(async () => { await browserServer?.kill(); });

  async function withPage(
    mode: SpeechApiMode,
    run: (page: Page, origin: string, writes: RecordedRequest[], requests: RecordedRequest[]) => Promise<void>,
    locale: WebUiLocale = 'ja',
  ) {
    const directory = mkdtempSync(join(tmpdir(), 'takt-browser-voice-'));
    let server: Awaited<ReturnType<typeof createWebUiServer>> | undefined;
    let context: BrowserContext | undefined;
    try {
      writeFileSync(join(directory, 'config.yaml'), 'language: en\nconcurrency: 2\n');
      mkdirSync(join(directory, 'workflows'));
      writeFileSync(join(directory, 'workflows', 'voice.yaml'), 'name: voice\nsteps:\n  - name: review\n    instruction: Review.\n    rules:\n      - condition: done\n        next: COMPLETE\n');
      await registerProject({ globalConfigDirectory: directory, projectDirectory: directory, command: 'ui' });
      const catalog: WebWorkflowCatalog = { categories: [{ id: 'default', label: 'Default',
        workflows: [{ id: 'default', description: 'Voice input verification', source: 'builtin' }] }], warnings: [] };
      server = await createWebUiServer({ globalConfigDirectory: directory, getWorkflowCatalog: () => catalog,
        launch: async () => { throw new Error('Unexpected task launch'); } });
      const origin = await listenWebUiServer(server, 0);
      if (browser === undefined) {
        const executablePath = browserExecutablePath();
        if (executablePath === undefined) throw new Error('A Chrome or Playwright browser executable is required');
        const launched = await chromium.launchServer({ executablePath, headless: true, host: '127.0.0.1' });
        try {
          browser = await chromium.connect(launched.wsEndpoint());
          browserServer = launched;
        } catch (error) {
          await launched.kill();
          throw error;
        }
      }
      context = await browser.newContext({ viewport: { width: 1480, height: 900 }, locale: 'en-US', reducedMotion: 'reduce' });
      const page = await context.newPage();
      page.setDefaultTimeout(5_000);
      await page.addInitScript(installSpeechRecognitionMock, mode);
      await page.addInitScript((storedLocale) => {
        (globalThis as unknown as { localStorage: { setItem(key: string, value: string): void } }).localStorage.setItem('takt.ui.locale', storedLocale);
      }, locale);
      const manager = { id: `manager-${'a'.repeat(64)}`, name: 'Voice workspace', repositories: [{ id: 'repo', name: 'Project' }] };
      const goal: Goal = { id: 'a'.repeat(64), goalId: 'voice', title: '音声入力の確認', objective: '音声で相談する',
        managerId: manager.id, lane: 'work', repository: 'Project', repositoryId: 'repo', executionStatus: 'active' };
      await page.route(/\/api\/director\/state(?:\?|$)/u, (route) => {
        const state: DashboardState = { inventory: { managers: [manager], goals: [goal], inquiries: [], incomplete: false, running: false },
          conversation: { messages: [], next: null, incomplete: false, running: false, proposals: [] } };
        return route.fulfill({ json: state });
      });
      await page.route('**/api/director/commands', (route) => route.fulfill({ status: 202, json: { operationId: randomUUID() } }));
      await page.route('**/api/settings/chat?*', (route) => {
        const request = route.request().postDataJSON();
        return route.fulfill({ json: request.historyToProtect === undefined
          ? { message: '確認しました。', userMessage: request.message, proposal: null }
          : { message: '', userMessage: request.message, history: request.historyToProtect, proposal: null } });
      });
      await page.route('**/api/workflow-editor/chat?*', (route) => route.fulfill({ json: { message: '確認しました。', content: null } }));
      await page.route('**/api/chat/sessions', (route) => route.fulfill({ json: {
        id: 'voice-session', workflow: 'default', mode: 'assistant', provider: 'mock', intro: '',
      } }));
      await page.route('**/api/chat/sessions/voice-session/messages', (route) => route.fulfill({
        contentType: 'application/x-ndjson', body: `${JSON.stringify({ type: 'reply', reply: { kind: 'assistant_response', content: '確認しました。' } })}\n`,
      }));
      const writes: RecordedRequest[] = [];
      const requests: RecordedRequest[] = [];
      page.on('request', (request) => {
        const record = { path: new URL(request.url()).pathname, url: request.url(), body: request.postData() };
        requests.push(record);
        if (request.method() !== 'GET' && request.method() !== 'HEAD') writes.push(record);
      });
      await run(page, origin, writes, requests);
    } finally {
      try {
        await context?.close();
      } finally {
        if (server?.listening === true) {
          server.closeAllConnections();
          await new Promise<void>((resolve, reject) => server!.close((error) => error === undefined ? resolve() : reject(error)));
        }
        rmSync(directory, { recursive: true, force: true });
      }
    }
  }

  async function openSurface(page: Page, origin: string, surface: Surface, locale: WebUiLocale = 'ja') {
    await page.goto(surface === 'Viewer' ? `${origin}/viewer` : origin);
    expect(await page.evaluate(() => typeof (globalThis as unknown as { __speechMock?: SpeechMock }).__speechMock)).toBe('object');
    if (surface === 'Viewer') {
      await page.getByRole('button', { name: 'タスクを作成', exact: true }).click();
      await page.locator('#project option:not([disabled])').waitFor({ state: 'attached' });
      const projectId = await page.locator('#project option:not([disabled])').getAttribute('value');
      if (projectId === null) throw new Error('Viewer project fixture is missing');
      await page.locator('#project').selectOption(projectId);
      await page.locator('#workflow option[value="default"]').waitFor({ state: 'attached' });
      const input = page.getByRole('textbox', { name: 'メッセージ', exact: true });
      await page.waitForFunction('() => document.querySelector("#chat-message").disabled === false');
      return { input, area: page.locator('#chat-form'), send: page.getByRole('button', { name: 'メッセージを送信', exact: true }) };
    }
    const settingsChatLabel = locale === 'en' ? 'Ask AI' : 'AIに相談';
    if (surface === '設定') {
      await page.getByRole('button', { name: '設定', exact: true }).click();
      await page.getByRole('button', { name: settingsChatLabel, exact: true }).click();
    } else if (surface === 'Workflow') {
      await page.getByRole('button', { name: 'Workflow', exact: true }).click();
      await page.getByRole('button', { name: 'voice.yaml', exact: true }).click();
      await page.getByRole('button', { name: 'AIと作る', exact: true }).click();
    } else if (surface === 'Manager') {
      await page.getByRole('button', { name: 'Board', exact: true }).click();
      await page.locator('#board').getByRole('button').filter({ has: page.locator('.goal-card-title').getByText('音声入力の確認', { exact: true }) }).click();
      await page.getByRole('dialog', { name: 'ゴールの詳細', exact: true }).getByRole('button', { name: 'Managerと会話', exact: true }).click();
    }
    const area = surface === '設定' ? page.getByRole('complementary', { name: settingsChatLabel, exact: true })
      : surface === 'Workflow' ? page.getByRole('complementary', { name: 'AIと作る', exact: true }) : page.locator('#composer');
    const messageLabel = surface === '設定' && locale === 'en' ? 'Message for AI'
      : surface === '設定' || surface === 'Workflow' ? 'AI へのメッセージ' : 'メッセージ';
    const input = area.getByRole('textbox', { name: messageLabel, exact: true });
    await input.waitFor();
    return { input, area, send: area.getByRole('button', { name: surface === '設定' && locale === 'en' ? 'Send' : '送信', exact: true }) };
  }

  async function recognize(page: Page, text: string) {
    await page.evaluate((transcript) => {
      const mock = (globalThis as unknown as { __speechMock: SpeechMock }).__speechMock;
      const instance = mock.instances.at(-1);
      if (instance === undefined) throw new Error('No speech recognition instance');
      instance.result([{ transcript, final: true }], 0);
      instance.end();
    }, text);
  }

  async function expectValue(input: Locator, value: string) {
    await vi.waitFor(async () => expect(await input.inputValue()).toBe(value));
  }

  // 文言自体は仕様で固定されていないため、利用者向けの操作名として実装時に調整できる。
  function startButton(area: Locator) { return area.getByRole('button', { name: '音声入力を開始', exact: true }); }
  function stopButton(area: Locator) { return area.getByRole('button', { name: '音声入力を停止', exact: true }); }

  browserTest.each(['ja', 'en'] as const)('設定チャットの初回認識は保存済みの表示言語 %s を使う', async (locale) => {
    await withPage('standard', async (page, origin) => {
      const { area } = await openSurface(page, origin, '設定', locale);
      await area.locator('.speech-input').getByRole('button').click();
      expect(await page.evaluate(() => {
        const { instances } = (globalThis as unknown as { __speechMock: SpeechMock }).__speechMock;
        return instances.map(({ lang, starts }) => ({ lang, starts }));
      })).toEqual([{ lang: locale, starts: 1 }]);
    }, locale);
  });

  browserTest('英語の設定チャットで音声操作と認識中の通知を表示する', async () => {
    await withPage('standard', async (page, origin) => {
      const { area } = await openSurface(page, origin, '設定', 'en');
      const speech = area.locator('.speech-input');
      const button = speech.getByRole('button');
      const status = speech.getByRole('status');
      expect(await button.innerText()).toBe('Voice input');
      expect(await button.getAttribute('aria-label')).toBe('Start voice input');
      expect(await button.getAttribute('title')).toBe('Start voice input');
      await button.click();
      const stop = speech.getByRole('button', { name: 'Stop voice input', exact: true });
      await stop.waitFor();
      expect(await stop.innerText()).toBe('Stop');
      expect(await stop.getAttribute('title')).toBe('Stop voice input');
      expect(await status.innerText()).toBe('Listening');
      await stop.click();
      expect(await page.evaluate(() => (globalThis as unknown as { __speechMock: SpeechMock }).__speechMock.instances[0]!.stops)).toBe(1);
      await recognize(page, 'Voice draft');
      await speech.getByRole('button', { name: 'Start voice input', exact: true }).waitFor();
      expect(await status.innerText()).toBe('');
    }, 'en');
  });

  browserTest.each([
    { error: 'not-allowed', message: 'Allow microphone access to use voice input.' },
    { error: 'network', message: 'Voice input failed. Please try again.' },
  ])('英語の設定チャットで $error の通知を表示する', async ({ error, message }) => {
    await withPage('standard', async (page, origin) => {
      const { area } = await openSurface(page, origin, '設定', 'en');
      const speech = area.locator('.speech-input');
      await speech.getByRole('button').click();
      await page.evaluate((code) => {
        const session = (globalThis as unknown as { __speechMock: SpeechMock }).__speechMock.instances[0]!;
        session.error(code);
        session.end();
      }, error);
      const status = speech.getByRole('status');
      await vi.waitFor(async () => expect(await status.innerText()).toBe(message));
    }, 'en');
  });

  browserTest('設定チャットを開いたまま表示を切り替えると音声操作と次の認識言語が追従する', async () => {
    await withPage('standard', async (page, origin) => {
      const { input, area } = await openSurface(page, origin, '設定');
      await input.fill('保持する下書き');
      expect(await startButton(area).innerText()).toBe('音声入力');
      const viewer = await page.context().newPage();
      try {
        await viewer.goto(`${origin}/viewer`);
        await viewer.getByRole('button', { name: '表示言語を英語に切り替え', exact: true }).click();
        const chat = page.getByRole('complementary', { name: 'Ask AI', exact: true });
        const start = chat.getByRole('button', { name: 'Start voice input', exact: true });
        expect(await start.innerText()).toBe('Voice input');
        expect(await chat.getByRole('textbox', { name: 'Message for AI', exact: true }).inputValue()).toBe('保持する下書き');
        await start.click();
        expect(await page.evaluate(() => (globalThis as unknown as { __speechMock: SpeechMock }).__speechMock.instances[0]!.lang)).toBe('en');
      } finally {
        await viewer.close();
      }
    });
  });

  browserTest.each(['Director', 'Manager', '設定', 'Workflow', 'Viewer'] as const)(
    '%s の入口から空欄への音声入力と末尾追記ができ、人が送信するまで通信しない', async (surface) => {
      await withPage('standard', async (page, origin, writes, requests) => {
        const { input, area, send } = await openSurface(page, origin, surface);
        const before = writes.length;
        const observedFrom = requests.length;
        await startButton(area).click();
        await stopButton(area).waitFor();
        await recognize(page, '進捗を教えて');
        await expectValue(input, '進捗を教えて');
        await startButton(area).waitFor();
        expect(writes.slice(before)).toEqual([]);
        await input.fill('PR #12 ');
        await startButton(area).click();
        await input.fill('PR #12 について、');
        await recognize(page, 'マージできる？');
        await expectValue(input, 'PR #12 について、マージできる？');
        expect(writes.slice(before)).toEqual([]);
        await input.focus();
        await page.keyboard.press('Tab');
        expect(await input.inputValue()).toBe('PR #12 について、マージできる？');
        for (const request of requests.slice(observedFrom)) {
          expect(request.body).toBeNull();
          for (const value of new URL(request.url).searchParams.values()) {
            expect(value).not.toContain('進捗を教えて');
            expect(value).not.toContain('マージできる？');
          }
        }
        await send.click();
        await vi.waitFor(() => {
          const messages = messageWrites(writes);
          expect(messages).toHaveLength(1);
          expect(JSON.parse(messages[0]!.body!)).toMatchObject(surface === 'Director' || surface === 'Manager' || surface === 'Viewer'
            ? { text: 'PR #12 について、マージできる？' } : { message: 'PR #12 について、マージできる？' });
          if (surface === '設定') {
            const settingsRequests = writes.filter(({ path }) => path === '/api/settings/chat');
            expect(settingsRequests).toHaveLength(2);
            expect(JSON.parse(settingsRequests[0]!.body!)).toMatchObject({ message: 'PR #12 について、マージできる？', historyToProtect: [] });
          }
        });
      });
    },
  );

  browserTest('接頭辞付き API だけのブラウザでも音声入力ボタンから認識できる', async () => {
    await withPage('webkit', async (page, origin) => {
      const { input, area } = await openSurface(page, origin, 'Director');
      await startButton(area).click();
      await recognize(page, '進捗を教えて');
      await expectValue(input, '進捗を教えて');
    });
  });

  browserTest('日本語 UI の認識言語にブラウザや daemon の英語設定を使わない', async () => {
    await withPage('standard', async (page, origin) => {
      const { area } = await openSurface(page, origin, 'Director');
      await startButton(area).click();
      const lang = await page.evaluate(() => (globalThis as unknown as { __speechMock: SpeechMock }).__speechMock.instances.at(-1)!.lang);
      expect(lang.split('-')[0]).toBe('ja');
    });
  });

  browserTest('同じ Viewer で表示言語を変えると操作表示と次の認識言語が追従する', async () => {
    await withPage('standard', async (page, origin) => {
      const { area } = await openSurface(page, origin, 'Viewer');
      const input = page.locator('#chat-message');
      await startButton(area).click();
      expect(await page.evaluate(() => (globalThis as unknown as { __speechMock: SpeechMock }).__speechMock.instances.at(-1)!.lang.split('-')[0])).toBe('ja');
      await recognize(page, '進捗を教えて');
      await page.getByRole('button', { name: '表示言語を英語に切り替え', exact: true }).click();
      const start = area.getByRole('button', { name: 'Start voice input', exact: true });
      await start.click();
      expect(await page.evaluate(() => (globalThis as unknown as { __speechMock: SpeechMock }).__speechMock.instances.at(-1)!.lang.split('-')[0])).toBe('en');
      await recognize(page, ' please');
      await expectValue(input, '進捗を教えて please');
    });
  });

  browserTest('再押下で認識を停止し、結果を入力欄へ残す', async () => {
    await withPage('standard', async (page, origin, writes) => {
      const { input, area } = await openSurface(page, origin, 'Director');
      const before = writes.length;
      await startButton(area).click();
      await area.getByText('音声入力中', { exact: true }).waitFor();
      await stopButton(area).click();
      expect(await page.evaluate(() => (globalThis as unknown as { __speechMock: SpeechMock }).__speechMock.instances.at(-1)!.stops)).toBeGreaterThan(0);
      await recognize(page, '停止した発話');
      await expectValue(input, '停止した発話');
      await startButton(area).waitFor();
      await area.getByText('音声入力中', { exact: true }).waitFor({ state: 'hidden' });
      expect(writes.slice(before)).toEqual([]);
    });
  });

  browserTest.each(['Director', 'Manager', '設定', 'Workflow', 'Viewer'] as const)(
    '%s は未対応ブラウザでも文字入力と手動送信を維持する', async (surface) => {
      await withPage('unsupported', async (page, origin, writes) => {
        const { input, area, send } = await openSurface(page, origin, surface);
        expect(await startButton(area).count()).toBe(0);
        expect(await stopButton(area).count()).toBe(0);
        await input.fill('手入力のメッセージ');
        await send.click();
        await vi.waitFor(() => expect(writes.some(({ body }) => body?.includes('手入力のメッセージ'))).toBe(true));
      });
    },
  );

  browserTest.each(['Director', 'Manager', '設定', 'Workflow', 'Viewer'] as const)(
    '%s は認識中の手動送信で中断し、次の下書きへ遅延結果を加えない', async (surface) => {
      await withPage('standard', async (page, origin, writes) => {
        const { input, area, send } = await openSurface(page, origin, surface);
        await input.fill('人が確認したメッセージ');
        await startButton(area).click();
        await send.click();
        await expectValue(input, '');
        await input.fill('次の下書き');
        await recognize(page, '送信後の古い発話');
        expect(await input.inputValue()).toBe('次の下書き');
        expect(await page.evaluate(() => (globalThis as unknown as { __speechMock: SpeechMock }).__speechMock.instances[0]!.aborts)).toBeGreaterThan(0);
        const messages = messageWrites(writes);
        expect(messages).toHaveLength(1);
      });
    },
  );

  browserTest.each((['Director', 'Viewer'] as const).flatMap((surface) =>
    (['not-allowed', 'network'] as const).map((error) => ({ surface, error })),
  ))('$surface は $error を通知し、後続の終了イベントでも下書きを変えない', async ({ surface, error }) => {
    await withPage('standard', async (page, origin, writes) => {
      const { input, area } = await openSurface(page, origin, surface);
      await input.fill('既存の下書き');
      const before = writes.length;
      await startButton(area).click();
      await page.evaluate((code) => {
        const session = (globalThis as unknown as { __speechMock: SpeechMock }).__speechMock.instances.at(-1)!;
        session.result([{ transcript: '失敗した発話', final: true }], 0);
        session.error(code);
        session.end();
      }, error);
      await startButton(area).waitFor();
      expect(await input.inputValue()).toBe('既存の下書き');
      const message = page.getByText(error === 'not-allowed' ? /マイク.*(?:許可|利用|使)/u : /音声.*(?:失敗|できません)/u);
      await message.waitFor();
      expect(writes.slice(before)).toEqual([]);
    });
  });

  browserTest.each(['設定', 'Workflow'] as const)('%s の同じチャットを閉じて再度開いても古い認識結果を反映しない', async (surface) => {
    await withPage('standard', async (page, origin) => {
      const { input, area } = await openSurface(page, origin, surface);
      await input.fill('保持する下書き');
      await startButton(area).click();
      await area.getByRole('button', { name: surface === '設定' ? 'AIに相談を閉じる' : 'AIと作るを閉じる', exact: true }).click();
      await page.getByRole('button', { name: surface === '設定' ? 'AIに相談' : 'AIと作る', exact: true }).click();
      await input.waitFor();
      await recognize(page, '閉じたチャットの結果');
      expect(await input.inputValue()).toBe('保持する下書き');
      expect(await page.evaluate(() => (globalThis as unknown as { __speechMock: SpeechMock }).__speechMock.instances[0]!.aborts)).toBeGreaterThan(0);
    });
  });

  browserTest.each(['設定', 'Workflow'] as const)('%s の音声追記でも既存の入力上限を守る', async (surface) => {
    await withPage('standard', async (page, origin) => {
      const { input, area } = await openSurface(page, origin, surface);
      const prefix = 'a'.repeat(3_999);
      await input.fill(prefix);
      await startButton(area).click();
      await recognize(page, '音声');
      await expectValue(input, `${prefix}音`);
    });
  });

  browserTest.each(['設定', 'Workflow'] as const)('%s の音声追記でサロゲートペアを分断しない', async (surface) => {
    await withPage('standard', async (page, origin) => {
      const { input, area } = await openSurface(page, origin, surface);
      const cases = [
        { prefix: 'a'.repeat(3_999), expected: 'a'.repeat(3_999), transcript: '𠮷' },
        { prefix: 'a'.repeat(3_998), expected: 'a'.repeat(3_998) + '𠮷', transcript: '𠮷' },
      ];
      for (const { prefix, expected, transcript } of cases) {
        await input.fill(prefix);
        await startButton(area).click();
        await recognize(page, transcript);
        await expectValue(input, expected);
      }
    });
  });

  browserTest('設定チャットのアンマウントで認識を中断し、別のチャットへ古い発話を渡さない', async () => {
    await withPage('standard', async (page, origin) => {
      const settings = await openSurface(page, origin, '設定');
      await settings.input.fill('設定の下書き');
      await startButton(settings.area).click();
      await page.getByRole('button', { name: 'Workflow', exact: true }).click();
      await settings.area.waitFor({ state: 'detached' });
      expect(await page.evaluate(() => (globalThis as unknown as { __speechMock: SpeechMock }).__speechMock.instances[0]!.aborts)).toBe(1);
      await page.getByRole('button', { name: 'voice.yaml', exact: true }).click();
      await page.getByRole('button', { name: 'AIと作る', exact: true }).click();
      const input = page.getByRole('textbox', { name: 'AI へのメッセージ', exact: true });
      await input.fill('Workflow の下書き');
      await recognize(page, '設定の古い発話');
      expect(await input.inputValue()).toBe('Workflow の下書き');
    });
  });

  browserTest('設定保存中の操作不能化で認識を中断し、保存後も下書きを保持する', async () => {
    await withPage('standard', async (page, origin) => {
      const { input, area } = await openSurface(page, origin, '設定');
      const save = vi.fn<(route: Route) => void>();
      await page.route('**/api/settings/yaml?*', (route) => route.request().method() === 'GET' ? route.fallback() : save(route));
      await page.getByRole('button', { name: 'YAML を直接編集', exact: true }).click();
      await page.getByRole('textbox', { name: '設定 YAML', exact: true }).fill('language: en\nconcurrency: 3\n');
      await input.fill('保持する下書き');
      await startButton(area).click();
      await page.getByRole('button', { name: '保存', exact: true }).click();
      await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
      await vi.waitFor(async () => expect(await input.isDisabled()).toBe(true));
      expect(await startButton(area).isDisabled()).toBe(true);
      expect(await page.evaluate(() => (globalThis as unknown as { __speechMock: SpeechMock }).__speechMock.instances[0]!.aborts)).toBe(1);
      await recognize(page, '保存中の古い発話');
      expect(await input.inputValue()).toBe('保持する下書き');
      await save.mock.calls[0]![0].fulfill({ status: 503, json: { error: 'Save unavailable' } });
      await vi.waitFor(async () => expect(await startButton(area).isEnabled()).toBe(true));
      await startButton(area).click();
      await recognize(page, '再開した発話');
      await expectValue(input, '保持する下書き再開した発話');
    });
  });

  browserTest('Director から Manager に切り替えると古い発話を別の下書きへ混入させない', async () => {
    await withPage('standard', async (page, origin) => {
      const { input, area } = await openSurface(page, origin, 'Director');
      await input.fill('Director の下書き');
      await startButton(area).click();
      await page.getByRole('button', { name: 'Board', exact: true }).click();
      await page.locator('#board').getByRole('button').filter({ has: page.locator('.goal-card-title').getByText('音声入力の確認', { exact: true }) }).click();
      await page.getByRole('dialog', { name: 'ゴールの詳細', exact: true }).getByRole('button', { name: 'Managerと会話', exact: true }).click();
      await input.fill('Manager の下書き');
      await recognize(page, '古い発話');
      expect(await input.inputValue()).toBe('Manager の下書き');
    });
  });
});
