import { render } from 'ink-testing-library';
import chalk from 'chalk';
import stringWidth from 'string-width';
import { render as renderInk, renderToString, Text, useCursor, useWindowSize } from 'ink';
import { Terminal } from '@xterm/headless';
import { PassThrough } from 'node:stream';
import type { ReactNode } from 'react';
import { sdkMessageToStreamEvent } from '../infra/claude/stream-converter.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ConversationView,
  type ConversationCarryOver,
  type ConversationExit,
  type ConversationUiText,
  type ConversationViewProps,
} from '../features/tui/ConversationView.js';
import type { InteractiveModeResult } from '../features/interactive/interactive.js';
import type { PastedImage } from '../features/interactive/inlineImagePaste.js';
import type { EditorDraft } from '../features/tui/editorState.js';
import type { StreamCallback, StreamEvent } from '../shared/types/provider.js';
import type { ProviderAgent } from '../infra/providers/types.js';
import {
  TranscriptEntryView,
  TranscriptView,
  type TranscriptEntry,
} from '../features/tui/TranscriptEntryView.js';
import { runTuiConversation } from '../features/tui/conversationRunner.js';
import { formatTranscriptEntryOutput } from '../features/tui/transcriptOutput.js';
import { PromptInput } from '../features/tui/PromptInput.js';
import { ToolActivityView } from '../features/tui/ToolActivityView.js';
import { createToolActivityViewState, toggleToolActivityView } from '../features/tui/toolActivityViewState.js';
import { layoutPromptRows, resolvePromptContentWidth } from '../features/tui/promptLayout.js';
import {
  createTuiConversation,
  type TuiConversation,
  type TuiLocalCommand,
  type TuiSubmission,
  type TuiSubmitInput,
} from '../features/tui/tuiConversation.js';
import { getLabel } from '../shared/i18n/index.js';
import { matchSlashCommand } from '../features/interactive/commandMatcher.js';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import * as skillFs from 'node:fs';
import * as skillFsPromises from 'node:fs/promises';
import * as skillOs from 'node:os';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  cleanupImageAttachmentStore,
  createImageAttachmentStore,
  createSentImageAttachments,
  createSessionImageAttachmentStore,
  type ImageAttachmentStore,
} from '../features/interactive/imageAttachments.js';
import { stripAnsi } from '../shared/utils/text.js';
import { makeProvider } from './test-helpers.js';
import { expectUndeliveredPrompt } from './helpers/undelivered.js';
import * as providerInstallation from '../infra/managed-providers/loader.js';

// Native ESM namespaces are immutable; retain real I/O behind a spyable module facade.
vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
}));
vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
}));
vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:os')>()),
}));

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const RUNNING_VERSION_NOTE = `[takt ${(JSON.parse(
  skillFs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
) as { version: string }).version}]`;

describe('TUI skill input', () => {
  let home: string;
  let app: ReturnType<typeof renderConversation> | undefined;
  let store: ReturnType<typeof createImageAttachmentStore> | undefined;
  const roots = {
    claude: '.claude/skills',
    codex: '.agents/skills',
    codexSecondary: '.codex/skills',
    opencode: '.config/opencode/skills',
  } as const;

  beforeEach(() => {
    home = skillFs.realpathSync(mkdtempSync(join(tmpdir(), 'takt-skill-home-')));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('CODEX_HOME', join(home, 'unused-codex-home'));
    vi.stubEnv('XDG_CONFIG_HOME', join(home, 'unused-config-home'));
    vi.spyOn(skillOs, 'homedir').mockReturnValue(home);
    vi.spyOn(providerInstallation, 'inspectProviderInstallation').mockResolvedValue({
      state: 'ready', directory: join(home, 'managed-provider'),
    });
  });

  afterEach(() => {
    app?.unmount();
    app = undefined;
    if (store !== undefined) cleanupImageAttachmentStore(store);
    store = undefined;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  function writeSkill(root: string, name: string, body: string): string {
    const directory = join(home, root, name);
    skillFs.mkdirSync(directory, { recursive: true });
    skillFs.writeFileSync(join(directory, 'SKILL.md'), body);
    return directory;
  }

  function mountSkillInput(text: string, enabled = true, lang: 'en' | 'ja' = 'ja') {
    const call = vi.fn<ProviderAgent['call']>().mockResolvedValue({
      persona: 'interactive', status: 'done', content: 'provider response', timestamp: new Date(),
    });
    store = createImageAttachmentStore({ tmpRoot: join(home, 'images'), sessionId: 'skill-test' });
    const cwd = join(home, 'project');
    skillFs.mkdirSync(cwd, { recursive: true });
    const conversation = createTuiConversation({
      cwd,
      plan: {
        ctx: {
          provider: makeProvider({ setup: () => ({ call }) }),
          providerType: 'codex', model: 'test-model', lang,
          personaName: 'interactive', sessionId: undefined,
        },
        strategy: {
          systemPrompt: 'system', formalSpec: false, modelCheckTimeoutSeconds: 300,
          allowedTools: [], transformPrompt: (message: string) => message,
          introMessage: 'Interactive mode',
        },
      },
      attachmentStore: store,
      persistSession: false,
    });
    const onExit = vi.fn<ConversationViewProps['onExit']>();
    app = renderConversation(conversation, 'chat', onExit, {
      lang, enableSkillExpansion: enabled,
      initialDraft: { text, cursor: text.length },
    });
    return { app, call, onExit };
  }

  async function send(view: ReturnType<typeof renderConversation>): Promise<void> {
    await flushFrames();
    view.stdin.write(ENTER);
  }

  function frame(view: ReturnType<typeof renderConversation>): string {
    return stripAnsi(view.lastFrame() ?? '').replace(/\s/gu, '');
  }

  function errorRows(view: ReturnType<typeof renderConversation>): readonly string[] {
    const initial = new Set(INITIAL_ENTRIES.map((entry) => entry.content));
    // System messages use an indented row; their wording is not fixed for invalid input.
    return stripAnsi(view.lastFrame() ?? '').split('\n')
      .filter((line) => line.startsWith('  ') && line.trim() !== '' && !initial.has(line.trim()));
  }

  function readPaths() {
    const sync = vi.spyOn(skillFs, 'readFileSync');
    const async = vi.spyOn(skillFsPromises, 'readFile');
    return () => [...sync.mock.calls, ...async.mock.calls].map(([path]) => {
      const value = String(path);
      return existsSync(value) ? skillFs.realpathSync(value) : value;
    });
  }

  it.each([
    ['claude', roots.claude],
    ['codex', roots.codex],
    ['codex', roots.codexSecondary],
    ['opencode', roots.opencode],
  ])('expands %s from fixed root %s into the provider prompt', async (tool, root) => {
    if (root === roots.codexSecondary) writeSkill(roots.codex, 'other', 'OTHER_SKILL_BODY');
    const directory = writeSkill(root, 'review-helper', '# Review\nレビュー手順');
    const { app, call } = mountSkillInput(`/skill:${tool}:review-helper この差分を見て`);
    await send(app);
    await vi.waitFor(() => expect(call).toHaveBeenCalledOnce(), { timeout: 10_000 });
    const prompt = call.mock.calls[0]![0];
    expect(prompt).toContain('# Review\nレビュー手順');
    expect(prompt).toContain(directory);
    expect(prompt).toContain('この差分を見て');
  });

  it('uses the named tool independently of the codex conversation provider', async () => {
    const directory = writeSkill(roots.claude, 'review-helper', 'CLAUDE_SKILL_BODY');
    writeSkill(roots.codex, 'review-helper', 'CODEX_SKILL_BODY');
    const { app, call } = mountSkillInput('/skill:claude:review-helper');
    await send(app);
    await vi.waitFor(() => expect(call).toHaveBeenCalledOnce(), { timeout: 10_000 });
    expect(call.mock.calls[0]![0]).toContain('CLAUDE_SKILL_BODY');
    expect(call.mock.calls[0]![0]).toContain(directory);
    expect(call.mock.calls[0]![0]).not.toContain('CODEX_SKILL_BODY');
  });

  it('chooses the first codex root when both roots contain the same skill', async () => {
    const first = writeSkill(roots.codex, 'review-helper', 'FIRST_ROOT_BODY');
    const second = writeSkill(roots.codexSecondary, 'review-helper', 'SECOND_ROOT_BODY');
    const { app, call } = mountSkillInput('/skill:codex:review-helper');
    await send(app);
    await vi.waitFor(() => expect(call).toHaveBeenCalledOnce(), { timeout: 10_000 });
    expect(call.mock.calls[0]![0]).toContain('FIRST_ROOT_BODY');
    expect(call.mock.calls[0]![0]).toContain(first);
    expect(call.mock.calls[0]![0]).not.toContain('SECOND_ROOT_BODY');
    expect(call.mock.calls[0]![0]).not.toContain(second);
  });

  it('preserves path expressions in the instruction following a valid skill name', async () => {
    writeSkill(roots.claude, 'review-helper', 'REVIEW_BODY');
    const { app, call } = mountSkillInput('/skill:claude:review-helper ../secretという文字列を説明して');
    await send(app);
    await vi.waitFor(() => expect(call).toHaveBeenCalledOnce(), { timeout: 10_000 });
    expect(call.mock.calls[0]![0]).toContain('REVIEW_BODY');
    expect(call.mock.calls[0]![0]).toContain('../secretという文字列を説明して');
  });

  it('reads only SKILL.md and leaves skill and auxiliary files unchanged', async () => {
    const body = '# Review\n参照: references/rules.md\n';
    const directory = writeSkill(roots.claude, 'review-helper', body);
    const reference = join(directory, 'references', 'rules.md');
    const script = join(directory, 'scripts', 'check.sh');
    skillFs.mkdirSync(dirname(reference), { recursive: true });
    skillFs.mkdirSync(dirname(script), { recursive: true });
    skillFs.writeFileSync(reference, 'REFERENCE_SECRET_BODY');
    skillFs.writeFileSync(script, 'SCRIPT_SECRET_BODY');
    const reads = readPaths();
    const { app, call } = mountSkillInput('/skill:claude:review-helper');
    await send(app);
    await vi.waitFor(() => expect(call).toHaveBeenCalledOnce(), { timeout: 10_000 });
    const observedReads = reads();
    expect(observedReads).toContain(join(directory, 'SKILL.md'));
    expect(observedReads).not.toContain(reference);
    expect(observedReads).not.toContain(script);
    const prompt = call.mock.calls[0]![0];
    expect(prompt).toContain(body);
    expect(prompt).toContain(directory);
    expect(prompt).not.toContain('REFERENCE_SECRET_BODY');
    expect(prompt).not.toContain('SCRIPT_SECRET_BODY');
    expect(skillFs.readFileSync(join(directory, 'SKILL.md'), 'utf8')).toBe(body);
    expect(skillFs.readFileSync(reference, 'utf8')).toBe('REFERENCE_SECRET_BODY');
    expect(skillFs.readFileSync(script, 'utf8')).toBe('SCRIPT_SECRET_BODY');
    expect(readdirSync(directory).sort()).toEqual(['SKILL.md', 'references', 'scripts']);
  });

  it.each(['claude', 'codex'] as const)('shows the missing %s skill and all attempted paths without calling the provider', async (tool) => {
    const { app, call, onExit } = mountSkillInput(`/skill:${tool}:missing`);
    await send(app);
    await vi.waitFor(() => expect(frame(app)).toContain(`スキル${tool}:missingを読み込めませんでした`));
    const paths = tool === 'codex' ? [roots.codex, roots.codexSecondary] : [roots.claude];
    for (const root of paths) expect(frame(app)).toContain(join(home, root, 'missing', 'SKILL.md'));
    expect(call).not.toHaveBeenCalled();
    expect(onExit).not.toHaveBeenCalled();
  });

  it('shows an English read failure with the codex reference and both attempted paths without calling the provider', async () => {
    writeSkill(roots.codex, 'other', 'OTHER_SKILL_BODY');
    const { app, call, onExit } = mountSkillInput('/skill:codex:missing', true, 'en');
    const paths = [roots.codex, roots.codexSecondary].map((root) => join(home, root, 'missing', 'SKILL.md'));
    const notice = getLabel('tui.skills.readFailed', 'en', { reference: 'codex:missing', paths: paths.join('\n') });
    await send(app);
    await vi.waitFor(() => expect(frame(app)).toContain(notice.replace(/\s/gu, '')));
    expect(call).not.toHaveBeenCalled();
    expect(onExit).not.toHaveBeenCalled();
  });

  it.each(['claude', 'codex'] as const)('shows a %s read failure without using another skill or sending the input', async (tool) => {
    const directory = writeSkill(roots[tool], 'locked', 'LOCKED_BODY');
    if (tool === 'codex') writeSkill(roots.codexSecondary, 'locked', 'SECOND_ROOT_BODY');
    const path = join(directory, 'SKILL.md');
    const asyncRead = skillFsPromises.readFile;
    const syncRead = skillFs.readFileSync;
    const denied = Object.assign(new Error('fixture read denied'), { code: 'EACCES' });
    vi.spyOn(skillFsPromises, 'readFile').mockImplementation((...args) => {
      if (String(args[0]) === path) return Promise.reject(denied);
      return asyncRead(...args);
    });
    vi.spyOn(skillFs, 'readFileSync').mockImplementation((...args) => {
      if (String(args[0]) === path) throw denied;
      return syncRead(...args);
    });
    const { app, call, onExit } = mountSkillInput(`/skill:${tool}:locked`);
    await send(app);
    await vi.waitFor(() => expect(frame(app)).toContain(`スキル${tool}:lockedを読み込めませんでした`), { timeout: 10_000 });
    expect(frame(app)).toContain(path);
    if (tool === 'codex') expect(frame(app)).toContain(join(home, roots.codexSecondary, 'locked', 'SKILL.md'));
    expect(call).not.toHaveBeenCalled();
    expect(onExit).not.toHaveBeenCalled();
  });

  it('lists supported tools and refuses an unsupported tool before reading skill contents', async () => {
    const reads = readPaths();
    const { app, call, onExit } = mountSkillInput('/skill:cursor:review-helper');
    await send(app);
    await vi.waitFor(() => {
      for (const tool of ['claude', 'codex', 'opencode']) expect(frame(app)).toContain(tool);
    });
    expect(reads().filter((path) => path.endsWith('/SKILL.md'))).toEqual([]);
    expect(call).not.toHaveBeenCalled();
    expect(onExit).not.toHaveBeenCalled();
  });

  it.each(['../secret', 'nested/secret', 'nested\\secret', 'review..helper'])('rejects invalid skill name %s before reading any skill body', async (name) => {
    const outside = writeSkill('.claude', 'secret', 'OUTSIDE_SECRET');
    writeSkill(roots.claude, 'nested/secret', 'NESTED_SECRET');
    writeSkill(roots.claude, 'review..helper', 'DOTTED_SECRET');
    const reads = readPaths();
    const { app, call, onExit } = mountSkillInput(`/skill:claude:${name}`);
    await send(app);
    await vi.waitFor(() => expect(errorRows(app).length).toBeGreaterThan(0));
    expect(reads()).not.toContain(join(outside, 'SKILL.md'));
    expect(reads().filter((path) => path.endsWith('/SKILL.md'))).toEqual([]);
    expect(call).not.toHaveBeenCalled();
    expect(onExit).not.toHaveBeenCalled();
  });

  it.each(['/skill:', '/skill:claude', '/skill:claude:'])('refuses incomplete skill syntax %s instead of sending ordinary text', async (text) => {
    const { app, call, onExit } = mountSkillInput(text);
    await send(app);
    await vi.waitFor(() => expect(errorRows(app).length).toBeGreaterThan(0));
    expect(call).not.toHaveBeenCalled();
    expect(onExit).not.toHaveBeenCalled();
  });

  it.each(['root', 'directory', 'file', 'prefix sibling'] as const)('refuses an outside symlink at the %s before reading its body', async (location) => {
    const outsideRelative = location === 'prefix sibling' ? `${roots.claude}-outside` : 'outside-skills';
    const outsideRoot = join(home, outsideRelative);
    const outside = writeSkill(outsideRelative, 'review-helper', 'OUTSIDE_SECRET');
    const root = join(home, roots.claude);
    const directory = join(root, 'review-helper');
    if (location === 'root') {
      skillFs.mkdirSync(dirname(root), { recursive: true });
      skillFs.symlinkSync(outsideRoot, root, 'dir');
    } else if (location === 'directory' || location === 'prefix sibling') {
      skillFs.mkdirSync(root, { recursive: true });
      skillFs.symlinkSync(outside, directory, 'dir');
    } else {
      skillFs.mkdirSync(directory, { recursive: true });
      skillFs.symlinkSync(join(outside, 'SKILL.md'), join(directory, 'SKILL.md'), 'file');
    }
    const reads = readPaths();
    const { app, call, onExit } = mountSkillInput('/skill:claude:review-helper');
    await send(app);
    await vi.waitFor(() => expect(errorRows(app).length).toBeGreaterThan(0), { timeout: 10_000 });
    expect(reads()).not.toContain(join(outside, 'SKILL.md'));
    expect(call).not.toHaveBeenCalled();
    expect(onExit).not.toHaveBeenCalled();
  });

  it.each([
    ['codex', 'unused-codex-home/skills'],
    ['opencode', 'unused-config-home/opencode/skills'],
    ['claude', 'project/.claude/skills'],
    ['codex', 'project/.agents/skills'],
    ['codex', 'project/.codex/skills'],
    ['opencode', 'project/.opencode/skills'],
  ])('does not discover %s skills from nonfixed root %s', async (tool, root) => {
    const outside = writeSkill(root, 'outside-only', 'NONFIXED_SKILL_BODY');
    const reads = readPaths();
    const { app, call } = mountSkillInput(`/skill:${tool}:outside-only`);
    await send(app);
    await vi.waitFor(() => expect(frame(app)).toContain('読み込めませんでした'));
    expect(reads()).not.toContain(join(outside, 'SKILL.md'));
    expect(call).not.toHaveBeenCalled();
  });

  it('shows all three tools after TAB at the skill prefix', async () => {
    const { app, call } = mountSkillInput('/skill:');
    await flushFrames();
    app.stdin.write(TAB);
    await vi.waitFor(() => {
      for (const tool of ['claude', 'codex', 'opencode']) expect(frame(app)).toContain(tool);
    });
    expect(call).not.toHaveBeenCalled();
  });

  it('completes a unique tool through its colon without adding a space', async () => {
    const { app, call, onExit } = mountSkillInput('/skill:cl');
    await flushFrames();
    app.stdin.write(TAB);
    await vi.waitFor(() => expect(app.lastFrame()).toContain('❯ /skill:claude:'));
    app.stdin.write(CTRL_D);
    await vi.waitFor(() => expect(onExit).toHaveBeenCalled());
    expect(onExit.mock.calls[0]![1].draft?.text).toBe('/skill:claude:');
    expect(call).not.toHaveBeenCalled();
  });

  it('offers only matching skills from the requested tool', async () => {
    writeSkill(roots.claude, 'review-helper', 'REVIEW');
    writeSkill(roots.claude, 'release-notes', 'RELEASE');
    writeSkill(roots.codexSecondary, 'refactor', 'CODEX');
    const reads = readPaths();
    const { app } = mountSkillInput('/skill:claude:re');
    await flushFrames();
    app.stdin.write(TAB);
    await vi.waitFor(() => {
      expect(frame(app)).toContain('review-helper');
      expect(frame(app)).toContain('release-notes');
    });
    expect(frame(app)).not.toContain('refactor');
    expect(reads().filter((path) => path.endsWith('/SKILL.md'))).toEqual([]);
  });

  it('combines and deduplicates codex completion candidates from both roots', async () => {
    writeSkill(roots.codex, 'review-helper', 'FIRST');
    writeSkill(roots.codex, 'refactor', 'FIRST_ONLY');
    writeSkill(roots.codexSecondary, 'review-helper', 'SECOND');
    writeSkill(roots.codexSecondary, 'release-notes', 'SECOND_ONLY');
    const { app } = mountSkillInput('/skill:codex:re');
    await flushFrames();
    app.stdin.write(TAB);
    await vi.waitFor(() => {
      for (const name of ['review-helper', 'refactor', 'release-notes']) expect(frame(app)).toContain(name);
    });
    const candidates = stripAnsi(app.lastFrame() ?? '').split('\n')
      .filter((line) => !line.includes('│') && line.includes('review-helper'));
    expect(candidates).toHaveLength(1);
  });

  it('completes a unique skill name without adding a trailing space', async () => {
    writeSkill(roots.claude, 'review-helper', 'REVIEW');
    writeSkill(roots.claude, 'release-notes', 'RELEASE');
    const { app, onExit } = mountSkillInput('/skill:claude:rev');
    await flushFrames();
    app.stdin.write(TAB);
    await vi.waitFor(() => expect(app.lastFrame()).toContain('❯ /skill:claude:review-helper'));
    app.stdin.write(CTRL_D);
    await vi.waitFor(() => expect(onExit).toHaveBeenCalled());
    expect(onExit.mock.calls[0]![1].draft?.text).toBe('/skill:claude:review-helper');
  });

  it('completes a skill starting with a dot from a single dot prefix', async () => {
    writeSkill(roots.claude, '.hidden', 'HIDDEN_SKILL_BODY');
    const { app, call, onExit } = mountSkillInput('/skill:claude:.');
    await vi.waitFor(() => expect(frame(app)).toContain('.hidden'));
    app.stdin.write(TAB);
    await vi.waitFor(() => expect(app.lastFrame()).toContain('❯ /skill:claude:.hidden'));
    app.stdin.write(CTRL_D);
    await vi.waitFor(() => expect(onExit).toHaveBeenCalled());
    expect(onExit.mock.calls[0]![1].draft?.text).toBe('/skill:claude:.hidden');
    expect(call).not.toHaveBeenCalled();
  });

  it.each([
    '/skill:opencode:',
    '/skill:claude:review-helper /skill:cl',
    '説明 /skill:claude:.',
    '/skill:claude:..',
    '/skill:claude:/',
    '/skill:claude:\\',
  ])('keeps draft %s unchanged when no completion applies', async (text) => {
    writeSkill(roots.claude, '.hidden', 'HIDDEN_SKILL_BODY');
    const { app, call, onExit } = mountSkillInput(text);
    await flushFrames();
    app.stdin.write(TAB);
    await flushFrames();
    expect(app.lastFrame()).toContain(`❯ ${text}`);
    expect(stripAnsi(app.lastFrame() ?? '')).not.toMatch(/^\s*[❯ ]+\s*\/skill:/mu);
    expect(onExit).not.toHaveBeenCalled();
    app.stdin.write(CTRL_D);
    await vi.waitFor(() => expect(onExit).toHaveBeenCalled());
    expect(onExit.mock.calls[0]![1].draft?.text).toBe(text);
    expect(call).not.toHaveBeenCalled();
  });

  it('excludes outside symlinks and invalid names from completion without reading their bodies', async () => {
    writeSkill(roots.claude, 'review-helper', 'REVIEW');
    writeSkill(roots.claude, 'review..invalid', 'INVALID');
    const outside = writeSkill('outside-skills', 'review-leak', 'OUTSIDE_SECRET');
    skillFs.symlinkSync(outside, join(home, roots.claude, 'review-leak'), 'dir');
    const reads = readPaths();
    const { app } = mountSkillInput('/skill:claude:re');
    await flushFrames();
    app.stdin.write(TAB);
    await vi.waitFor(() => expect(frame(app)).toContain('review-helper'));
    expect(frame(app)).not.toContain('review-leak');
    expect(frame(app)).not.toContain('review..invalid');
    expect(reads().filter((path) => path.endsWith('/SKILL.md'))).toEqual([]);
  });

  it.each([
    '通常の質問',
    '説明 /skill:claude:review-helper',
    '`/skill:claude:review-helper`',
    '> /skill:claude:review-helper',
    '<!-- /skill:claude:review-helper -->',
    '```\n/skill:claude:review-helper\n```',
    '~~~\n/skill:claude:review-helper\n~~~',
    '~~~\n```\n/skill:claude:review-helper\n```\n~~~',
    '```\n/skill:claude:review-helper',
    '~~~\n/skill:claude:review-helper',
  ])('preserves nonprefix input %j in the provider prompt', async (text) => {
    writeSkill(roots.claude, 'review-helper', 'UNREQUESTED_SKILL_BODY');
    const reads = readPaths();
    const { app, call } = mountSkillInput(text);
    await send(app);
    await vi.waitFor(() => expect(call).toHaveBeenCalledOnce());
    expect(call.mock.calls[0]![0]).toBe(text);
    expect(reads().filter((path) => path.endsWith('/SKILL.md'))).toEqual([]);
  });

  it('keeps existing slash completion and local command handling when skills are enabled', async () => {
    const { app, call, onExit } = mountSkillInput('/can');
    await flushFrames();
    app.stdin.write(TAB);
    await vi.waitFor(() => expect(app.lastFrame()).toContain('❯ /cancel'));
    app.stdin.write(ENTER);
    await vi.waitFor(() => expect(onExit).toHaveBeenCalled());
    expect(onExit.mock.calls[0]![0]).toEqual({ kind: 'result', result: { action: 'cancel', task: '' } });
    expect(call).not.toHaveBeenCalled();
  });

  it('keeps skill syntax as ordinary text when expansion is not enabled', async () => {
    writeSkill(roots.claude, 'review-helper', 'UNREQUESTED_SKILL_BODY');
    const text = '/skill:claude:review-helper';
    const { app, call } = mountSkillInput(text, false);
    await send(app);
    await vi.waitFor(() => expect(call).toHaveBeenCalledOnce());
    expect(call.mock.calls[0]![0]).toBe(text);
  });

  it('selects images from the typed line rather than from the expanded skill body', async () => {
    writeSkill(roots.claude, 'review-helper', 'Skill body mentions [Image #1].');
    store = createImageAttachmentStore({ tmpRoot: join(home, 'images'), sessionId: 'skill-image-body' });
    await store.saveImage(Buffer.from([0x89, 0x50, 0x4e, 0x47]), 'image/png');
    const conversation = createImageStoreConversation(store);
    const text = '/skill:claude:review-helper';
    const view = renderConversation(conversation, 'chat', vi.fn(), {
      lang: 'ja',
      enableSkillExpansion: true,
      initialDraft: { text, cursor: text.length },
    });
    app = view;

    await send(view);
    await vi.waitFor(() => expect(conversation.submitCalls).toHaveLength(1));
    expect(conversation.submitCalls[0]?.text).toContain('Skill body mentions [Image #1].');
    expect(conversation.submitCalls[0]?.images).toEqual([]);
  });

  it('selects an image named on the typed skill line even though the body is expanded', async () => {
    writeSkill(roots.claude, 'review-helper', 'Skill body mentions [Image #1].');
    store = createImageAttachmentStore({ tmpRoot: join(home, 'images'), sessionId: 'skill-image-typed' });
    await store.saveImage(Buffer.from([0x89, 0x50, 0x4e, 0x47]), 'image/png');
    const conversation = createImageStoreConversation(store);
    const text = '/skill:claude:review-helper [Image #1]';
    const view = renderConversation(conversation, 'chat', vi.fn(), {
      lang: 'ja',
      enableSkillExpansion: true,
      initialDraft: { text, cursor: text.length },
    });
    app = view;

    await send(view);
    await vi.waitFor(() => expect(conversation.submitCalls).toHaveLength(1));
    expect(conversation.submitCalls[0]?.text).toContain('Skill body mentions [Image #1].');
    expect(conversation.submitCalls[0]?.images).toEqual(['[Image #1]']);
  });

  it('does not send an interrupted skill after its pending file read completes', async () => {
    const directory = writeSkill(roots.claude, 'review-helper', 'REVIEW_BODY');
    const path = join(directory, 'SKILL.md');
    const actualRead = skillFsPromises.readFile;
    let release!: (body: string) => void;
    const pending = new Promise<string>((resolve) => { release = resolve; });
    const read = vi.spyOn(skillFsPromises, 'readFile').mockImplementation((...args) =>
      String(args[0]) === path ? pending : actualRead(...args));
    const { app, call } = mountSkillInput('/skill:claude:review-helper');
    await send(app);
    await vi.waitFor(() => expect(read).toHaveBeenCalledWith(path, 'utf8'), { timeout: 10_000 });
    app.stdin.write(ESC);
    await vi.waitFor(() => expect(frame(app)).toContain(UI.responseInterrupted.replace(/\s/gu, '')));
    release('REVIEW_BODY');
    await pending;
    await flushFrames();
    expect(call).not.toHaveBeenCalled();
    app.stdin.write('follow-up question');
    await send(app);
    await vi.waitFor(() => expect(call).toHaveBeenCalledOnce());
    expect(call.mock.calls[0]![0]).toBe('follow-up question');
  });

  it('expands queued skill input separately while still merging adjacent ordinary messages', async () => {
    writeSkill(roots.claude, 'review-helper', 'QUEUED_SKILL_BODY');
    const { app, call } = mountSkillInput('first question');
    let release!: (response: Awaited<ReturnType<ProviderAgent['call']>>) => void;
    call.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    await send(app);
    await vi.waitFor(() => expect(call).toHaveBeenCalledOnce());
    for (const text of ['plain one', 'plain two', '/skill:claude:review-helper queued note', 'plain three']) {
      app.stdin.write(text);
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
    }
    release({ persona: 'interactive', status: 'done', content: 'first answer', timestamp: new Date() });
    await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(4), { timeout: 10_000 });
    expect(call.mock.calls[1]![0]).toBe('plain one\nplain two');
    expect(call.mock.calls[2]![0]).toContain('QUEUED_SKILL_BODY');
    expect(call.mock.calls[2]![0]).toContain('queued note');
    expect(call.mock.calls[2]![0]).not.toContain('plain three');
    expect(call.mock.calls[3]![0]).toBe('plain three');
  });
});

const ENTER = '\r';
const ALT_ENTER = '\x1b\r';
const CTRL_C = '\x03';
const CTRL_D = '\x04';
const ESC = '\x1b';
/** Ink delivers Ctrl+J as a bare line feed with no key flags. */
const CTRL_J = '\n';
const BACKSPACE = '\x7f';
const ARROW_UP = '\x1b[A';
const ARROW_DOWN = '\x1b[B';
const ARROW_LEFT = '\x1b[D';
const ARROW_RIGHT = '\x1b[C';
const TAB = '\t';
/** Raw Ctrl+V; Ink reports it as `key.ctrl` with the input `'v'`. */
const CTRL_V = '\x16';
/** Raw Ctrl+K, the readline gesture for cutting to the end of the line. */
const CTRL_K = '\x0b';

/** The store hands `/paste-image` a placeholder in this exact shape. */
const PASTED_IMAGE_PLACEHOLDER = '[Image #1]';

/** PNG magic bytes: the paste parser infers the mime type from the data. */
const INLINE_IMAGE_DATA = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
/** What a terminal writes onto stdin when a screenshot is pasted. */
const INLINE_IMAGE_PASTE = `\x1b]1337;File=inline=1;name=shot.png;size=${INLINE_IMAGE_DATA.length}:${INLINE_IMAGE_DATA.toString('base64')}\x07`;

/** Writes the start of an OSC 1337 image and stops before its data and terminator. */
function writeIncompleteInlineImage(app: { stdin: { write: (chunk: string) => void } }): void {
  app.stdin.write('\x1b]');
  app.stdin.write('1337;File=inline=1;name=shot.png;size=4:');
}

const UI: ConversationUiText = {
  extendedThinking: 'Reasoning...',
  responding: 'Responding',
  interruptHint: getLabel('tui.ui.interruptHint', 'en'),
  interruptHintCompact: getLabel('tui.ui.interruptHintCompact', 'en'),
  interruptHintMinimal: getLabel('tui.ui.interruptHintMinimal', 'en'),
  responseInterrupted: getLabel('tui.ui.responseInterrupted', 'en'),
  instructionInterrupted: getLabel('tui.ui.instructionInterrupted', 'en'),
  queuedHint: getLabel('tui.ui.queuedHint', 'en'),
  queuedMore: getLabel('tui.ui.queuedMore', 'en'),
  thinking: getLabel('tui.ui.thinking', 'en'),
  hint: getLabel('tui.ui.hint', 'en'),
  placeholder: getLabel('tui.ui.placeholder', 'en'),
};

/** What the orchestrator formats from the session's resolved provider/model. */
const MODEL_LABEL = 'Model: mock/mock-fast';

const INITIAL_ENTRIES: readonly TranscriptEntry[] = [
  { role: 'system', content: 'Interactive mode - describe your task.' },
  { role: 'user', content: 'seeded task' },
];

const NO_LOCAL_COMMANDS: ReadonlyMap<string, TuiLocalCommand> = new Map();

type CommandAvailability = TuiConversation['commandAvailability'];

/** A plain run: no `takt list` retry, no previous `order.md`. */
const NO_ORDER_COMMANDS: CommandAvailability = {
  enableRetryCommand: false,
  hasPreviousOrder: false,
};

/** Expected visible row; submissions still assert the complete original draft. */
function visiblePromptLine(text: string, cursor = text.length, columns = 100): string {
  const layout = layoutPromptRows(text, cursor, resolvePromptContentWidth(columns, 1));
  return `❯ ${layout.rows[layout.cursorRow] ?? ''}`;
}

function createPendingProviderConversation() {
  const pending: Array<() => void> = [];
  const call = vi.fn().mockImplementation(() => new Promise((resolve) => {
    pending.push(() => resolve({
      persona: 'interactive', status: 'done', content: 'late response', timestamp: new Date(),
    }));
  }));
  const store = createSessionImageAttachmentStore('/repo');
  const conversation = createTuiConversation({
    cwd: '/repo',
    plan: {
      ctx: {
        provider: makeProvider({ setup: () => ({ call }) }),
        providerType: 'mock', model: 'mock-model', lang: 'en',
        personaName: 'interactive', sessionId: undefined,
      },
      strategy: {
        systemPrompt: 'system', formalSpec: false, modelCheckTimeoutSeconds: 300,
        allowedTools: [], transformPrompt: (message: string) => message,
        introMessage: 'Interactive mode',
      },
    },
    attachmentStore: store,
    persistSession: false,
  });
  return { call, store, conversation, settlePending: () => pending.forEach((settle) => settle()) };
}

function flushFrames(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 50));
}

interface ScriptedConversation extends TuiConversation {
  readonly submitCalls: readonly TuiSubmitInput[];
  readonly instructionCalls: readonly TuiSubmitInput[];
  readonly resumedSessions: readonly string[];
  readonly sealCalls: readonly boolean[];
  readonly savedImages: readonly PastedImage[];
  resolveWith(submission: TuiSubmission): void;
  rejectWith(error: Error): void;
}

/**
 * Conversation double whose submission stays pending until the test settles it,
 * so mid-flight interrupts, rejections and an unresponsive provider (never
 * settled) are all observable.
 */
function createScriptedConversation(
  localCommands: ReadonlyMap<string, TuiLocalCommand>,
  commandAvailability: CommandAvailability,
  selectImages: (text: string) => readonly string[] = () => [],
  withdrawImages: (text: string, queued: readonly string[]) => void = () => {},
): ScriptedConversation {
  const submitCalls: TuiSubmitInput[] = [];
  const instructionCalls: TuiSubmitInput[] = [];
  const resumedSessions: string[] = [];
  const sealCalls: boolean[] = [];
  const savedImages: PastedImage[] = [];
  let activeSessionId: string | undefined;
  let settleSubmission: ((submission: TuiSubmission) => void) | null = null;
  let failSubmission: ((error: Error) => void) | null = null;

  function recordAndHold(
    calls: TuiSubmitInput[],
    input: TuiSubmitInput,
  ): Promise<TuiSubmission> {
    calls.push(input);
    return new Promise<TuiSubmission>((resolve, reject) => {
      settleSubmission = resolve;
      failSubmission = reject;
    });
  }

  return {
    lang: 'en',
    commandAvailability,
    // The plain conversation does not record which command produced a task.
    tracksResultSource: false,

    // The real conversation asks the registry; the double answers for the
    // commands this test gave it, so a `/path`-looking line stays text.
    isCommandLine(text: string): boolean {
      return matchSlashCommand(text.trim(), commandAvailability) !== null;
    },
    submitCalls,
    instructionCalls,
    resumedSessions,
    sealCalls,
    savedImages,

    selectImages,
    withdrawImages,

    sealImages(): void {
      sealCalls.push(true);
    },

    resolveLocalCommand(text: string): TuiLocalCommand | null {
      const command = localCommands.get(text.trim());
      return command === undefined ? null : command;
    },
    submit(input: TuiSubmitInput): Promise<TuiSubmission> {
      return recordAndHold(submitCalls, input);
    },
    createInstruction(input: TuiSubmitInput): Promise<TuiSubmission> {
      return recordAndHold(instructionCalls, input);
    },
    resumeSession(sessionId: string): Promise<string | undefined> {
      resumedSessions.push(sessionId);
      activeSessionId = sessionId;
      return Promise.resolve(undefined);
    },
    getSessionId(): string | undefined {
      return activeSessionId;
    },
    pasteClipboardImage(): Promise<string> {
      return Promise.resolve(PASTED_IMAGE_PLACEHOLDER);
    },
    saveInlineImage(image: PastedImage): Promise<string> {
      savedImages.push(image);
      return Promise.resolve(PASTED_IMAGE_PLACEHOLDER);
    },

    resolveWith(submission: TuiSubmission): void {
      if (!settleSubmission) {
        throw new Error('no submission in flight');
      }
      settleSubmission(submission);
    },
    rejectWith(error: Error): void {
      if (!failSubmission) {
        throw new Error('no submission in flight');
      }
      failSubmission(error);
    },
  };
}

function createImageStoreConversation(
  store: ImageAttachmentStore,
  options: {
    readonly localCommands?: ReadonlyMap<string, TuiLocalCommand>;
    readonly commandAvailability?: CommandAvailability;
  } = {},
) {
  const sentImageAttachments = createSentImageAttachments(store);
  const base = createScriptedConversation(
    options.localCommands ?? NO_LOCAL_COMMANDS,
    options.commandAvailability ?? NO_ORDER_COMMANDS,
    (text) => sentImageAttachments.select(text),
    (text, queued) => sentImageAttachments.withdraw(text, queued),
  );
  return {
    ...base,
    // The real conversations record what a line takes along as it goes out.
    submit(input: TuiSubmitInput): Promise<TuiSubmission> {
      sentImageAttachments.record(input.images ?? []);
      return base.submit(input);
    },
    saveInlineImage: async (image: PastedImage): Promise<string> => {
      const saved = await store.saveImage(image.data, image.mimeType);
      return saved.placeholder;
    },
  };
}

interface RenderOverrides {
  readonly enableSkillExpansion?: boolean;
  readonly lang?: 'ja' | 'en';
  readonly autoSubmit?: boolean;
  readonly initialHistory?: readonly string[];
  readonly initialDraft?: EditorDraft;
  readonly initialQueue?: ConversationViewProps['initialQueue'];
  /** Another key mounts a new view on the same terminal. */
  readonly key?: string;
  readonly modelLabel?: () => string;
  readonly residentSession?: boolean;
  readonly liveStatusReader?: () => string;
  readonly liveStatusRefreshIntervalMs?: number;
  readonly userMessageColors?: ConversationViewProps['userMessageColors'];
}

function conversationElement(
  conversation: TuiConversation,
  submitMode: 'chat' | 'summarize',
  onExit: ConversationViewProps['onExit'],
  overrides: RenderOverrides = {},
) {
  return (
    <ConversationView
      key={overrides.key}
      {...(overrides.enableSkillExpansion === undefined ? {} : { enableSkillExpansion: overrides.enableSkillExpansion })}
      ui={UI}
      lang={overrides.lang ?? 'en'}
      conversation={conversation}
      initialEntries={INITIAL_ENTRIES}
      userMessageColors={overrides.userMessageColors ?? {
        background: '#42454b',
        foreground: '#ffffff',
      }}
      submitMode={submitMode}
      autoSubmit={overrides.autoSubmit ?? false}
      initialHistory={overrides.initialHistory ?? []}
      initialDraft={overrides.initialDraft}
      initialQueue={overrides.initialQueue ?? []}
      residentSession={overrides.residentSession ?? false}
      liveStatusReader={overrides.liveStatusReader}
      liveStatusRefreshIntervalMs={overrides.liveStatusRefreshIntervalMs}
      modelLabel={overrides.modelLabel ?? (() => MODEL_LABEL)}
      onExit={onExit}
    />
  );
}

function renderConversation(...args: Parameters<typeof conversationElement>) {
  return render(conversationElement(...args));
}

const USER_MESSAGE_BACKGROUND = '\x1b[48;2;66;69;75m';
const DEFAULT_FOREGROUND = '\x1b[39m';
const USER_MESSAGE_FOREGROUND = '\x1b[38;2;255;255;255m';
const DIM_TEXT = '\x1b[2m';
const FALLBACK_USER_MESSAGE_COLORS = { background: '#42454b', foreground: '#ffffff' } as const;
const THEMED_USER_MESSAGE_COLORS = { background: '#d7d7d7' } as const;

function renderWithColors(node: ReactNode, columns: number): string {
  const originalChalkLevel = chalk.level;
  try {
    chalk.level = 3;
    return renderToString(node, { columns });
  } finally {
    chalk.level = originalChalkLevel;
  }
}

class ResizableOutput extends PassThrough {
  columns: number;
  rows: number;
  readonly isTTY = true;
  readonly frames: string[] = [];

  /** Creates a sized test TTY that records each write for later terminal-emulator playback. */
  constructor(columns: number, rows = 40) {
    super();
    this.columns = columns;
    this.rows = rows;
    this.on('data', (chunk: Buffer) => {
      this.frames.push(chunk.toString());
    });
  }

  /** Updates the emulated TTY dimensions and notifies Ink with a resize event. */
  resize(columns: number, rows = this.rows): void {
    this.columns = columns;
    this.rows = rows;
    this.emit('resize');
  }
}

/** Waits for a bounded output predicate and detaches its listener on success or timeout. */
function waitForOutput(
  output: ResizableOutput,
  predicate: (captured: string) => boolean,
  description: string,
): Promise<string> {
  const getOutput = (): string => output.frames.join('');
  const current = getOutput();
  if (predicate(current)) {
    return Promise.resolve(current);
  }

  return new Promise((resolve, reject) => {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const cleanup = (): void => {
      output.off('data', check);
      if (timeout !== undefined) {
        clearTimeout(timeout);
      }
    };
    const check = (): void => {
      const captured = getOutput();
      if (!predicate(captured)) {
        return;
      }
      cleanup();
      resolve(captured);
    };

    output.on('data', check);
    timeout = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for terminal output: ${description}\nLast frames:\n${stripAnsi(output.frames.slice(-3).join(''))}`));
    }, 5_000);
    check();
  });
}

interface ProcessPseudoTerminal {
  readonly stdin: PassThrough;
  readonly stdout: ResizableOutput;
  restore(): void;
}

function installProcessPseudoTerminal(rows: number): ProcessPseudoTerminal {
  const descriptors = {
    stdin: Object.getOwnPropertyDescriptor(process, 'stdin'),
    stdout: Object.getOwnPropertyDescriptor(process, 'stdout'),
    stderr: Object.getOwnPropertyDescriptor(process, 'stderr'),
  };
  const stdin = new PassThrough();
  Object.assign(stdin, {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  });
  const stdout = new ResizableOutput(100, rows);
  const stderr = new PassThrough();
  Object.assign(stderr, { isTTY: true, columns: 100, rows });
  stderr.on('data', () => undefined);

  const write = stdout.write.bind(stdout);
  stdout.write = ((
    chunk: string | Uint8Array,
    encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
    callback?: (error?: Error | null) => void,
  ) => {
    const value = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString();
    if (value.includes('\x1b]11;?\x1b\\')) {
      setImmediate(() => {
        stdin.write('\x1b]11;rgb:1010/1010/1010\x1b\\');
      });
    }
    if (typeof encodingOrCallback === 'function') {
      return write(chunk, encodingOrCallback);
    }
    if (encodingOrCallback !== undefined) {
      return write(chunk, encodingOrCallback, callback);
    }
    return write(chunk, callback);
  }) as typeof stdout.write;

  Object.defineProperty(process, 'stdin', {
    configurable: true,
    enumerable: true,
    writable: true,
    value: stdin,
  });
  Object.defineProperty(process, 'stdout', {
    configurable: true,
    enumerable: true,
    writable: true,
    value: stdout,
  });
  Object.defineProperty(process, 'stderr', {
    configurable: true,
    enumerable: true,
    writable: true,
    value: stderr,
  });

  let restored = false;
  return {
    stdin,
    stdout,
    restore(): void {
      if (restored) {
        return;
      }
      restored = true;
      if (descriptors.stdin !== undefined) {
        Object.defineProperty(process, 'stdin', descriptors.stdin);
      }
      if (descriptors.stdout !== undefined) {
        Object.defineProperty(process, 'stdout', descriptors.stdout);
      }
      if (descriptors.stderr !== undefined) {
        Object.defineProperty(process, 'stderr', descriptors.stderr);
      }
    },
  };
}

function countOccurrences(value: string, needle: string): number {
  return value.split(needle).length - 1;
}

async function getMaximumTerminalScrollbackOffset(
  output: ResizableOutput,
): Promise<number> {
  const terminal = new Terminal({
    allowProposedApi: true,
    cols: output.columns,
    rows: output.rows,
    convertEol: true,
  });
  let maximumBaseY = 0;
  try {
    for (const frame of output.frames) {
      await new Promise<void>((resolve) => terminal.write(frame, resolve));
      maximumBaseY = Math.max(maximumBaseY, terminal.buffer.active.baseY);
    }
  } finally {
    terminal.dispose();
  }
  return maximumBaseY;
}

async function writeTerminalFrames(terminal: Terminal, frames: readonly string[]): Promise<void> {
  for (const frame of frames) {
    await new Promise<void>((resolve) => terminal.write(frame, resolve));
  }
}

/** Reads visible rows and native scrollback so stale frames cannot hide above the viewport. */
function getTerminalText(terminal: Terminal): string {
  return Array.from({ length: terminal.buffer.active.length }, (_, index) => (
    terminal.buffer.active.getLine(index)?.translateToString(true) ?? ''
  )).join('\n');
}

function statusRows(frame: string): string[] {
  return stripAnsi(frame).split('\n').filter((line) => /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] /u.test(line.trimStart()));
}

function getVisibleTerminalText(terminal: Terminal, rows: number): string {
  const baseY = terminal.buffer.active.baseY;
  return Array.from({ length: rows }, (_, index) => (
    terminal.buffer.active.getLine(baseY + index)?.translateToString(true) ?? ''
  )).join('\n');
}

function createTestInput(): NodeJS.ReadStream {
  const input = new PassThrough();
  Object.assign(input, {
    isTTY: true,
    setRawMode: () => input,
    ref: () => input,
    unref: () => input,
  });
  return input as unknown as NodeJS.ReadStream;
}

describe('TranscriptEntryView', () => {
  it.each(['12345678', '日本語の', '12345678\nabcdefgh'])('should keep user glyphs at the exact right margin: %s', async (content) => {
    const terminal = new Terminal({ allowProposedApi: true, cols: 10, rows: 12, convertEol: true });
    try {
      await writeTerminalFrames(terminal, [formatTranscriptEntryOutput({ role: 'user', content }, FALLBACK_USER_MESSAGE_COLORS)]);
      const buffer = getTerminalText(terminal);
      expect(buffer).toContain(`❯ ${content.replaceAll('\n', '\n  ')}`);
    } finally {
      terminal.dispose();
    }
  });
  it('should render a submitted user message as a full-width dark band with white text and one padded row on each side', () => {
    const columns = 24;
    const output = renderWithColors(
      <TranscriptEntryView
        entry={{ role: 'user', content: 'submitted message' }}
        userMessageColors={FALLBACK_USER_MESSAGE_COLORS}
      />,
      columns,
    );
    const [topPadding, content, bottomPadding, outsideBand] = output.split('\n');

    expect(stripAnsi(topPadding ?? '')).toBe(' '.repeat(columns));
    expect(topPadding?.startsWith(USER_MESSAGE_BACKGROUND)).toBe(true);
    expect(stripAnsi(content ?? '').trimEnd()).toBe('❯ submitted message');
    expect(stripAnsi(content ?? '')).toHaveLength(columns);
    expect(content?.startsWith(USER_MESSAGE_BACKGROUND)).toBe(true);
    expect(content).toContain(
      `${USER_MESSAGE_FOREGROUND}❯ submitted message${DEFAULT_FOREGROUND}`,
    );
    expect(content).not.toContain(DIM_TEXT);
    expect(stripAnsi(bottomPadding ?? '')).toBe(' '.repeat(columns));
    expect(bottomPadding?.startsWith(USER_MESSAGE_BACKGROUND)).toBe(true);
    expect(outsideBand ?? '').not.toContain(USER_MESSAGE_BACKGROUND);
  });

  it.each([false, true])('should preserve preexisting scrollback and redraw only the prompt on resize (incremental=%s)', async (incrementalRendering) => {
    const message = 'alpha beta gamma delta';
    const narrowColumns = 20;
    const wideColumns = 26;
    const archive = Array.from({ length: 12 }, (_, index) => `archive-${index.toString().padStart(2, '0')}`);
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const stdout = new ResizableOutput(wideColumns, 20);
    const stderr = new PassThrough();
    const originalChalkLevel = chalk.level;
    const terminal = new Terminal({
      allowProposedApi: true,
      cols: wideColumns,
      rows: stdout.rows,
      convertEol: true,
    });
    let app: ReturnType<typeof renderInk> | undefined;
    let processedFrames = 0;
    /** Applies only newly captured frames, preserving the emulator's existing history. */
    const updateTerminal = async (): Promise<void> => {
      const end = stdout.frames.length;
      await writeTerminalFrames(terminal, stdout.frames.slice(processedFrames, end));
      processedFrames = end;
    };

    try {
      chalk.level = 3;
      await writeTerminalFrames(terminal, ['preexisting shell history\r\n']);
      const input = createTestInput();
      app = renderInk(
        <ConversationView
          ui={UI}
          lang="en"
          conversation={conversation}
          userMessageColors={FALLBACK_USER_MESSAGE_COLORS}
          initialEntries={[
            ...archive.map((content) => ({ role: 'assistant' as const, content })),
            { role: 'user', content: message },
            { role: 'assistant', content: 'answer' },
            { role: 'system', content: 'notice' },
          ]}
          submitMode="chat"
          autoSubmit={false}
          initialHistory={[]}
          initialDraft={{ text: 'not submitted', cursor: 13 }}
          initialQueue={[]}
          residentSession={false}
          modelLabel={() => MODEL_LABEL}
          onExit={() => undefined}
        />,
        {
          stdout: stdout as unknown as NodeJS.WriteStream,
          stderr: stderr as unknown as NodeJS.WriteStream,
          stdin: input,
          exitOnCtrlC: false,
          interactive: true,
          incrementalRendering,
          patchConsole: false,
        },
      );
      await waitForOutput(
        stdout,
        (captured) => captured.includes(message) && stripAnsi(captured).includes(visiblePromptLine('not submitted', 13, wideColumns)),
        'initial transcript and prompt',
      );
      await flushFrames();
      await updateTerminal();
      expect(getTerminalText(terminal)).toContain('preexisting shell history');
      expect(terminal.buffer.active.baseY).toBeGreaterThan(0);

      for (const columns of [narrowColumns, wideColumns, narrowColumns, wideColumns]) {
        terminal.resize(columns, stdout.rows);
        const start = stdout.frames.length;
        stdout.resize(columns);
        await waitForOutput(
          stdout,
          () => stripAnsi(stdout.frames.slice(start).join('')).includes(visiblePromptLine('not submitted', 13, columns)),
          'prompt redraw after resize settles',
        );
        await flushFrames();
        await updateTerminal();
        const buffer = getTerminalText(terminal);
        expect(buffer.replace(/\s/g, '')).toContain('preexistingshellhistory');
        const resizeOutput = stdout.frames.slice(start).join('');
        expect(resizeOutput).not.toMatch(/\x1b\[(?:2|3)J/);
        expect(resizeOutput).not.toContain(archive[0]);
        for (const entry of archive) {
          expect(countOccurrences(buffer, entry), buffer).toBe(1);
        }
        expect(countOccurrences(buffer.replace(/\s/g, ''), message.replace(/\s/g, '')), buffer).toBe(1);
        expect(countOccurrences(buffer, 'answer')).toBe(1);
        expect(countOccurrences(buffer, 'notice')).toBe(1);
        expect(countOccurrences(buffer, visiblePromptLine('not submitted', 13, columns)), buffer).toBe(1);
        // Committed history is owned by the terminal, never replayed by the app.
        expect(countOccurrences(stdout.frames.join(''), message)).toBe(1);
      }

      const unchangedStart = stdout.frames.length;
      stdout.resize(wideColumns);
      input.write('!');
      await waitForOutput(stdout, (output) => stripAnsi(output).includes(visiblePromptLine('not submitted!', 14, wideColumns)), 'draft edit after resize');
      const unchangedOutput = stdout.frames.slice(unchangedStart).join('');
      expect(unchangedOutput).not.toContain('\x1b[3J');
      expect(unchangedOutput).not.toContain(archive[0]);
      expect(conversation.submitCalls).toHaveLength(0);
      expect(conversation.instructionCalls).toHaveLength(0);
    } finally {
      app?.unmount();
      await app?.waitUntilExit();
      app?.cleanup();
      terminal.dispose();
      chalk.level = originalChalkLevel;
    }
  });

  it.each([
    { role: 'user', content: 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu' },
    { role: 'assistant', content: 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu' },
    { role: 'user', content: '日本語の履歴も広い端末では一行に戻り、明示的な改行だけは維持します。' },
    { role: 'assistant', content: '日本語の履歴も広い端末では一行に戻り、明示的な改行だけは維持します。' },
  ] as const)('should reflow a committed $role paragraph when widening without replaying history: $content', async ({ role, content }) => {
    const narrowColumns = 24;
    const wideColumns = 100;
    const stdout = new ResizableOutput(narrowColumns, 12);
    const terminal = new Terminal({ allowProposedApi: true, cols: narrowColumns, rows: stdout.rows, convertEol: true });
    const entries: TranscriptEntry[] = [{ role, content }];
    const beforeExitListeners = process.listenerCount('beforeExit');
    let app: ReturnType<typeof renderInk> | undefined;
    try {
      await writeTerminalFrames(terminal, [
        'earlier shell marker\r\n', ...Array<string>(20).fill('older shell line\r\n'),
      ]);
      app = renderInk(<><TranscriptView entries={entries} userMessageColors={FALLBACK_USER_MESSAGE_COLORS} /><Text>live input</Text></>, {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stderr: new PassThrough() as unknown as NodeJS.WriteStream,
        stdin: createTestInput(), exitOnCtrlC: false, interactive: true, patchConsole: false,
      });
      await waitForOutput(stdout, (value) => value.includes('live input'), 'initial narrow transcript');
      await flushFrames();
      let processedFrames = stdout.frames.length;
      await writeTerminalFrames(terminal, stdout.frames);
      expect(getTerminalText(terminal)).not.toContain(content);
      for (const columns of [wideColumns, narrowColumns, wideColumns]) {
        terminal.resize(columns, stdout.rows);
        stdout.resize(columns);
        const start = processedFrames;
        await waitForOutput(stdout, () => stdout.frames.length > start, 'resized input');
        await writeTerminalFrames(terminal, stdout.frames.slice(start));
        processedFrames = stdout.frames.length;
        const buffer = getTerminalText(terminal);
        expect(buffer.replace(/\s/g, '')).toContain('earliershellmarker');
        expect(countOccurrences(buffer.replace(/\s/g, ''), content.replace(/\s/g, ''))).toBe(1);
        // A paragraph committed at the narrow width must become one row at the
        // wider width, not retain Ink's old hard line breaks.
        expect(buffer.includes(content), buffer).toBe(columns === wideColumns);
        expect(stdout.frames.slice(start).join('')).not.toContain(content.slice(0, 10));
        expect(stdout.frames.slice(start).join('')).not.toMatch(/\x1b\[(?:2|3)J/);
      }
    } finally {
      app?.unmount();
      await app?.waitUntilExit();
      app?.cleanup();
      terminal.dispose();
      expect(process.listenerCount('beforeExit')).toBe(beforeExitListeners);
    }
  });

  it.each([
    [false, true],
    [true, true],
    [false, false],
    [true, false],
  ] as const)('should not archive a multiline input frame when height or width shrinks (incremental=%s, anchored=%s)', async (incrementalRendering, anchorLiveFrame) => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const stdout = new ResizableOutput(80, 20);
    const input = createTestInput();
    const terminal = new Terminal({ allowProposedApi: true, cols: 80, rows: 20, convertEol: true, scrollback: 10000 });
    const draft = 'long issue body 👩‍💻\t日本語 '.repeat(40) + 'DRAFT_END';
    let app: ReturnType<typeof renderInk> | undefined;
    let processedFrames = 0;
    /** Applies new frames once while exercising height reductions around an unsent draft. */
    const updateTerminal = async (): Promise<void> => {
      await writeTerminalFrames(terminal, stdout.frames.slice(processedFrames));
      processedFrames = stdout.frames.length;
    };
    try {
      await writeTerminalFrames(terminal, ['SHELL_MARKER\r\n', ...Array<string>(40).fill('older shell line\r\n')]);
      app = renderInk(<ConversationView
        ui={UI} lang="en" conversation={conversation} userMessageColors={FALLBACK_USER_MESSAGE_COLORS}
        initialEntries={[{ role: 'assistant', content: 'committed history marker' }]}
        submitMode="chat" autoSubmit={false} initialHistory={[]} initialDraft={{ text: draft, cursor: draft.length }}
        initialQueue={[]} residentSession={false} modelLabel={() => MODEL_LABEL} onExit={() => undefined}
      />, {
        stdout: stdout as unknown as NodeJS.WriteStream, stderr: new PassThrough() as unknown as NodeJS.WriteStream,
        stdin: input, exitOnCtrlC: false, interactive: true, incrementalRendering, anchorLiveFrame, patchConsole: false,
      });
      await app.waitUntilRenderFlush();
      await updateTerminal();
      for (const busy of [false, true]) {
        if (busy) {
          input.write(ENTER);
          await waitForOutput(stdout, (value) => value.includes('Thinking'), 'busy reply');
          input.write(`\x1b[200~${draft}\x1b[201~`);
          await app.waitUntilRenderFlush();
          await updateTerminal();
        }
        for (const [columns, rows] of [[80, 6], [80, 20], [14, 20], [80, 20], [32, 8], [80, 20]] as const) {
          const offset = stdout.frames.length;
          terminal.resize(columns, rows);
          stdout.resize(columns, rows);
          await waitForOutput(stdout, () => stdout.frames.slice(offset).join('').includes('╰'), 'resized input frame');
          await app.waitUntilRenderFlush();
          await updateTerminal();
          const buffer = getTerminalText(terminal);
          expect(countOccurrences(buffer, '│ ❯'), buffer).toBe(1);
          expect(countOccurrences(buffer, '╭'), buffer).toBe(1);
          expect(countOccurrences(buffer, '╰'), buffer).toBe(1);
          expect(statusRows(buffer), buffer).toHaveLength(busy ? 1 : 0);
          if (busy && columns >= 32) {
            expect(statusRows(buffer)[0]).toContain(columns === 32 ? UI.interruptHintCompact : UI.interruptHint);
            expect(statusRows(buffer)[0]).toContain(UI.thinking);
            expect(statusRows(buffer)[0]).toMatch(/\b\d+s\b/);
          }
          expect(buffer).toContain('SHELL_MARKER');
          expect(buffer.replace(/\s/g, '')).toContain('committedhistorymarker');
        }
      }
      expect(conversation.submitCalls).toHaveLength(1);
      expect(conversation.submitCalls[0]?.text).toBe(draft);
      // A large PTY write may be split while the terminal resizes. Painted
      // rows must remain at/below the cursor even during a partial frame.
      const frame = [...stdout.frames].reverse().find((value) => value.includes('Thinking') && stripAnsi(value).includes('DRAFT_END'));
      if (frame === undefined) throw new Error('No complete busy frame was captured');
      for (const cut of [frame.indexOf('\x1b[?7l'), frame.indexOf('│ ❯') + 1]) {
        const partial = new Terminal({ allowProposedApi: true, cols: 80, rows: 20, convertEol: true, scrollback: 10000 });
        try {
          await writeTerminalFrames(partial, ['SHELL_MARKER\r\n', ...Array<string>(40).fill('older shell line\r\n'), frame.slice(0, cut)]);
          partial.resize(80, 6);
          await writeTerminalFrames(partial, [frame.slice(cut)]);
          const history = Array.from({ length: partial.buffer.active.baseY }, (_, index) => partial.buffer.active.getLine(index)?.translateToString(true) ?? '').join('\n');
          expect(history).not.toMatch(/│ ❯|╰|Thinking/);
          partial.resize(80, 20);
          await writeTerminalFrames(partial, [frame]);
          const buffer = getTerminalText(partial);
          expect(countOccurrences(buffer, '│ ❯'), buffer).toBe(1);
          expect(countOccurrences(buffer, '╰'), buffer).toBe(1);
          expect(countOccurrences(buffer, 'Thinking'), buffer).toBe(1);
          expect(buffer).toContain('SHELL_MARKER');
        } finally {
          partial.dispose();
        }
      }
      expect(stdout.frames.join('')).not.toMatch(/\x1b\[(?:2|3)J/);
      app.unmount();
      await app.waitUntilExit();
      await updateTerminal();
      expect(getTerminalText(terminal)).not.toContain('│ ❯');
      expect(getTerminalText(terminal)).not.toContain('╰');
    } finally {
      app?.unmount();
      await app?.waitUntilExit();
      app?.cleanup();
      if (conversation.submitCalls.length > 0) {
        conversation.resolveWith({ kind: 'assistant_response', content: 'cleanup answer' });
      }
      terminal.dispose();
    }
  });

  it.each([false, true])('should preserve native history across fullscreen transitions and unmount (incremental=%s)', async (incrementalRendering) => {
    const stdout = new ResizableOutput(30, 4);
    const terminal = new Terminal({ allowProposedApi: true, cols: stdout.columns, rows: stdout.rows, convertEol: true });
    const entries: TranscriptEntry[] = [{ role: 'assistant', content: 'committed once' }];
    const fullscreen = Array.from({ length: 4 }, (_, index) => `live fullscreen row ${index}`).join('\n');
    /** Keeps committed entries stable while switching the live region into and out of fullscreen. */
    const tree = (live: string): ReactNode => (
      <>
        <TranscriptView entries={entries} userMessageColors={FALLBACK_USER_MESSAGE_COLORS} />
        <Text>{live}</Text>
      </>
    );
    let app: ReturnType<typeof renderInk> | undefined;
    try {
      await writeTerminalFrames(terminal, ['old shell output\r\n', ...Array<string>(10).fill('shell line\r\n')]);
      app = renderInk(tree(fullscreen), {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stderr: new PassThrough() as unknown as NodeJS.WriteStream,
        stdin: createTestInput(),
        exitOnCtrlC: false, interactive: true, incrementalRendering, patchConsole: false,
      });
      await waitForOutput(stdout, (value) => value.includes('live fullscreen row 3'), 'fullscreen frame');
      await flushFrames();
      let processedFrames = stdout.frames.length;
      await writeTerminalFrames(terminal, stdout.frames);
      app.rerender(tree('smaller live frame'));
      await waitForOutput(stdout, (value) => value.includes('smaller live frame'), 'leaving fullscreen');
      await flushFrames();
      await writeTerminalFrames(terminal, stdout.frames.slice(processedFrames));
      processedFrames = stdout.frames.length;
      expect(getTerminalText(terminal)).not.toContain('live fullscreen row');
      app.rerender(tree(fullscreen));
      await flushFrames();
      app.unmount();
      await app.waitUntilExit();
      await writeTerminalFrames(terminal, stdout.frames.slice(processedFrames));
      const buffer = getTerminalText(terminal);
      expect(buffer).toContain('old shell output');
      expect(countOccurrences(buffer, 'committed once')).toBe(1);
      expect(countOccurrences(buffer, 'live fullscreen row 0')).toBe(1);
      expect(stdout.frames.join('')).not.toMatch(/\x1b\[(?:2|3)J/);
    } finally {
      app?.unmount();
      await app?.waitUntilExit();
      app?.cleanup();
      terminal.dispose();
    }
  });

  it('should pause live writes during resizing without losing committed output or teardown output', async () => {
    const wideColumns = 40;
    const entries: TranscriptEntry[] = [{ role: 'system', content: 'current mount notice' }];
    const stdout = new ResizableOutput(wideColumns, 12);
    const terminal = new Terminal({
      allowProposedApi: true, cols: wideColumns, rows: stdout.rows, convertEol: true,
    });
    let app: ReturnType<typeof renderInk> | undefined;
    /** Builds separate static and live regions to test output queued during a resize. */
    const tree = (items: readonly TranscriptEntry[], live: string): ReactNode => (
      <>
        <TranscriptView entries={items} userMessageColors={FALLBACK_USER_MESSAGE_COLORS} />
        <Text>{live}</Text>
      </>
    );

    try {
      await writeTerminalFrames(terminal, [
        ...Array.from({ length: 20 }, (_, index) => `old shell line ${index}\r\n`),
      ]);
      app = renderInk(tree(entries, 'live before resize'), {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stderr: new PassThrough() as unknown as NodeJS.WriteStream,
        stdin: createTestInput(),
        exitOnCtrlC: false, interactive: true, patchConsole: false,
      });
      await waitForOutput(stdout, (value) => value.includes('live before resize'), 'initial live frame');
      await flushFrames();
      let processedFrames = stdout.frames.length;
      await writeTerminalFrames(terminal, stdout.frames.slice(0, processedFrames));
      const pendingEntries: TranscriptEntry[] = [
        ...entries, { role: 'assistant', content: 'answer during resize' },
      ];
      terminal.resize(24, stdout.rows);
      stdout.resize(24);
      app.rerender(tree(pendingEntries, 'live after resize'));
      // React may commit Static while the output gate is closed; it must be queued.
      expect(stdout.frames.length).toBe(processedFrames);
      await waitForOutput(stdout, (value) => value.includes('answer during resize') && value.includes('live after resize'), 'settled resize');
      const end = stdout.frames.length;
      await writeTerminalFrames(terminal, stdout.frames.slice(processedFrames, end));
      processedFrames = end;
      let buffer = getTerminalText(terminal);
      expect(buffer).toContain('old shell line 0');
      expect(countOccurrences(buffer, 'current mount notice')).toBe(1);
      expect(countOccurrences(buffer, 'answer during resize')).toBe(1);
      expect(countOccurrences(buffer, 'live after resize')).toBe(1);
      expect(buffer).not.toContain('live before resize');

      terminal.resize(wideColumns, stdout.rows);
      stdout.resize(wideColumns);
      app.rerender(tree([
        ...pendingEntries, { role: 'system', content: 'notice before exit' },
      ], 'final live frame'));
      app.unmount();
      await app.waitUntilExit();
      await writeTerminalFrames(terminal, stdout.frames.slice(processedFrames));
      buffer = getTerminalText(terminal);
      expect(buffer).toContain('old shell line 0');
      expect(countOccurrences(buffer, 'answer during resize')).toBe(1);
      expect(countOccurrences(buffer, 'notice before exit')).toBe(1);
      expect(stdout.frames.join('')).not.toMatch(/\x1b\[(?:2|3)J/);
      const exitFrames = stdout.frames.length;
      await new Promise<void>((resolve) => setTimeout(resolve, 200));
      expect(stdout.frames.length).toBe(exitFrames);
    } finally {
      app?.unmount();
      await app?.waitUntilExit();
      app?.cleanup();
      terminal.dispose();
    }
  });

  it('should redraw the busy status and prompt while /go stays in flight through narrowing and widening', async () => {
    const narrowColumns = 32;
    const wideColumns = 60;
    const pendingPrompt = 'pending prompt wraps when terminal width is narrow';
    const archive = Array.from({ length: 12 }, (_, index) => `busy-archive-${index.toString().padStart(2, '0')}`);
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const stdout = new ResizableOutput(wideColumns, 14);
    const stderr = new PassThrough();
    const originalChalkLevel = chalk.level;
    let app: ReturnType<typeof renderInk> | undefined;
    const terminal = new Terminal({
      allowProposedApi: true,
      cols: wideColumns,
      rows: stdout.rows,
      convertEol: true,
    });
    let processedFrames = 0;

    /** Replays only new PTY frames into the emulator while a /go submission stays in flight. */
    const updateTerminal = async (): Promise<void> => {
      const end = stdout.frames.length;
      await writeTerminalFrames(terminal, stdout.frames.slice(processedFrames, end));
      processedFrames = end;
    };

    try {
      chalk.level = 3;
      const input = createTestInput();
      app = renderInk(
        <ConversationView
          ui={UI}
          lang="en"
          conversation={conversation}
          userMessageColors={FALLBACK_USER_MESSAGE_COLORS}
          initialEntries={archive.map((content) => ({ role: 'assistant' as const, content }))}
          submitMode="chat"
          autoSubmit={false}
          initialHistory={[]}
          initialDraft={{ text: '', cursor: 0 }}
          initialQueue={[]}
          residentSession={false}
          modelLabel={() => MODEL_LABEL}
          onExit={() => undefined}
        />,
        {
          stdout: stdout as unknown as NodeJS.WriteStream,
          stderr: stderr as unknown as NodeJS.WriteStream,
          stdin: input,
          exitOnCtrlC: false,
          interactive: true,
          patchConsole: false,
        },
      );

      input.write('/go task');
      await flushFrames();
      input.write(ENTER);
      await waitForOutput(stdout, (captured) => captured.includes(UI.thinking), 'busy status');
      input.write(pendingPrompt);
      await waitForOutput(
        stdout,
        (captured) => stripAnsi(captured).includes(visiblePromptLine(pendingPrompt, pendingPrompt.length, wideColumns)),
        'busy prompt',
      );
      await updateTerminal();

      terminal.resize(narrowColumns, stdout.rows);
      const narrowStart = stdout.frames.length;
      stdout.resize(narrowColumns);
      await waitForOutput(
        stdout,
        () => stripAnsi(stdout.frames.slice(narrowStart).join('')).includes(visiblePromptLine(pendingPrompt, pendingPrompt.length, narrowColumns)),
        'narrow wrapped prompt redraw',
      );
      await updateTerminal();
      const narrowScreen = stripAnsi(getVisibleTerminalText(terminal, stdout.rows));
      // The caret's wrapped row is first; earlier input rows are folded, not lost.
      expect(countOccurrences(narrowScreen, 'pending prompt wraps when')).toBe(0);
      expect(narrowScreen).toContain('↑ 1');
      expect(countOccurrences(narrowScreen, visiblePromptLine(pendingPrompt, pendingPrompt.length, narrowColumns))).toBe(1);
      expect(statusRows(narrowScreen)).toHaveLength(1);
      expect(statusRows(narrowScreen)[0]).toContain(UI.thinking);
      expect(statusRows(narrowScreen)[0]).toMatch(/\b\d+s\b/);
      expect(statusRows(narrowScreen)[0]).toContain(UI.interruptHintCompact);
      expect(stringWidth(statusRows(narrowScreen)[0]!)).toBeLessThanOrEqual(narrowColumns);
      expect(statusRows(getTerminalText(terminal))).toHaveLength(1);

      terminal.resize(wideColumns, stdout.rows);
      const wideStart = stdout.frames.length;
      stdout.resize(wideColumns);
      await waitForOutput(
        stdout,
        () => stripAnsi(stdout.frames.slice(wideStart).join('')).includes(visiblePromptLine(pendingPrompt, pendingPrompt.length, wideColumns)),
        'wide single-row prompt redraw',
      );
      await updateTerminal();
      const wideScreen = stripAnsi(getVisibleTerminalText(terminal, stdout.rows));
      expect(countOccurrences(wideScreen, visiblePromptLine(pendingPrompt, pendingPrompt.length, wideColumns))).toBe(1);
      expect(wideScreen).not.toContain('↑ ');
      expect(countOccurrences(wideScreen, UI.thinking)).toBe(1);
      expect(statusRows(wideScreen)[0]).toMatch(/\b\d+s\b/);
      expect(statusRows(wideScreen)[0]).toContain(UI.interruptHint);
      expect(countOccurrences(getTerminalText(terminal), UI.thinking)).toBe(1);

      // A burst finishing at the original width must not draw intermediate frames
      // or erase history. The final live prompt is drawn after the quiet period.
      const resizeFrames: Array<{ columns: number; frames: string[] }> = [];
      for (const columns of [48, 24, 40, wideColumns]) {
        const start = stdout.frames.length;
        stdout.resize(columns);
        resizeFrames.push({ columns, frames: stdout.frames.slice(start) });
      }
      const burstEnd = stdout.frames.length;
      for (const { columns, frames } of resizeFrames) {
        terminal.resize(columns, stdout.rows);
        await writeTerminalFrames(terminal, frames);
      }
      processedFrames = burstEnd;
      await waitForOutput(
        stdout,
        () => stdout.frames.length > burstEnd,
        'redraw after rapid resizing stops',
      );
      await updateTerminal();
      const buffer = getTerminalText(terminal);
      for (const entry of archive) {
        expect(countOccurrences(buffer, entry), buffer).toBe(1);
      }
      expect(countOccurrences(buffer, '/go task')).toBe(1);
      expect(countOccurrences(buffer, UI.thinking), buffer).toBe(1);
      expect(countOccurrences(buffer, visiblePromptLine(pendingPrompt, pendingPrompt.length, wideColumns)), buffer).toBe(1);
      expect(conversation.instructionCalls).toHaveLength(0);
      expect(conversation.submitCalls).toHaveLength(1);
      expect(stdout.frames.join('')).not.toMatch(/\x1b\[(?:2|3)J/);
    } finally {
      app?.unmount();
      await app?.waitUntilExit();
      app?.cleanup();
      terminal.dispose();
      chalk.level = originalChalkLevel;
    }
  });

  it('should place the terminal cursor at the Japanese prompt insertion point in an anchored live frame', async () => {
    const stdout = new ResizableOutput(40, 12);
    const terminal = new Terminal({ allowProposedApi: true, cols: 40, rows: 12, convertEol: true });
    let app: ReturnType<typeof renderInk> | undefined;

    try {
      app = renderInk(
        <PromptInput
          text="やあてすと"
          cursor={2}
          contentWidth={34}
          cursorRowOffset={0}
          placeholder="Type a message"
          hint="Enter: send"
          completions={[]}
          completionIndex={0}
          disabled={false}
        />,
        {
          stdout: stdout as unknown as NodeJS.WriteStream,
          stderr: new PassThrough() as unknown as NodeJS.WriteStream,
          stdin: createTestInput(),
          exitOnCtrlC: false,
          interactive: true,
          anchorLiveFrame: true,
          patchConsole: false,
        },
      );
      await waitForOutput(stdout, (captured) => captured.includes('やあてすと'), 'Japanese prompt');
      await writeTerminalFrames(terminal, stdout.frames);

      expect(terminal.buffer.active.cursorX).toBe(8);
      expect(terminal.buffer.active.cursorY).toBe(1);
    } finally {
      app?.unmount();
      await app?.waitUntilExit();
      app?.cleanup();
      terminal.dispose();
    }
  });

  it.each([
    { anchorLiveFrame: false, columns: 40 },
    { anchorLiveFrame: true, columns: 40 },
    { anchorLiveFrame: false, columns: 14 },
    { anchorLiveFrame: true, columns: 14 },
  ])('should align the physical cursor with preserved tabs (anchored=$anchorLiveFrame, columns=$columns)', async ({ anchorLiveFrame, columns }) => {
    const text = 'a\tやあ\tてすと';
    const cursor = 6;
    const contentWidth = resolvePromptContentWidth(columns, 1);
    const layout = layoutPromptRows(text, cursor, contentWidth);
    const row = (layout.rows[layout.cursorRow] ?? '').replaceAll('\t', ' ');
    const stdout = new ResizableOutput(columns, 12);
    const terminal = new Terminal({ allowProposedApi: true, cols: columns, rows: 12, convertEol: true });
    const app = renderInk(<PromptInput
      text={text} cursor={cursor} contentWidth={contentWidth} cursorRowOffset={0} cursorFirst
      placeholder="Type a message" hint="Enter: send" completions={[]} completionIndex={0} disabled={false}
    />, {
      stdout: stdout as unknown as NodeJS.WriteStream, stderr: new PassThrough() as unknown as NodeJS.WriteStream,
      stdin: createTestInput(), exitOnCtrlC: false, interactive: true, anchorLiveFrame, patchConsole: false,
    });
    try {
      await app.waitUntilRenderFlush();
      await writeTerminalFrames(terminal, stdout.frames);
      const buffer = terminal.buffer.active;
      const line = buffer.getLine(buffer.baseY + buffer.cursorY)?.translateToString(true) ?? '';
      expect(line).toContain(`❯ ${row}`);
      expect(buffer.cursorX).toBe(line.indexOf('❯ ') + 2 + stringWidth(row.slice(0, layout.cursorColumn)));
      expect(stdout.frames.join('')).not.toContain('\t');
    } finally {
      app.unmount();
      await app.waitUntilExit();
      app.cleanup();
      terminal.dispose();
    }
  });

  it.each([
    { name: 'a shorter rewrapped group', columns: 60, rows: 30, anchor: '\x1b[1G\x1b[J', below: 2 + 2 },
    { name: 'a group taller than the window', columns: 30, rows: 4, anchor: '\x1b[1;1H\x1b[J', below: 1 + 2 },
  ])('should end a Terminal.app redraw where the rewrapped live group ended: $name', async ({ columns, rows, anchor, below }) => {
    // Terminal.app rewraps the group holding the cursor and keeps the rows below
    // the cursor on a height reduction. Two 120-cell rows and the 5-cell model
    // row become five rows at 60 columns, two of them blank leading rows.
    const stdout = new ResizableOutput(120, 30);
    /** Anchors a three-line fixture on its first row to expose Terminal.app reflow offsets. */
    function CursorFirstFrame(): ReactNode {
      const { setCursorPosition } = useCursor();
      setCursorPosition({ x: 2, y: 0 });
      return <Text>{'> draft\nstatus\nmodel'}</Text>;
    }
    const app = renderInk(<CursorFirstFrame />, {
      stdout: stdout as unknown as NodeJS.WriteStream, stderr: new PassThrough() as unknown as NodeJS.WriteStream,
      stdin: createTestInput(), exitOnCtrlC: false, interactive: true, anchorLiveFrame: true,
      reflowsCursorGroup: true, patchConsole: false,
    });
    try {
      await app.waitUntilRenderFlush();
      const start = stdout.frames.length;
      stdout.resize(columns, rows);
      await waitForOutput(stdout, () => stdout.frames.slice(start).join('').includes('model'), 'redraw after the resize');
      const redraw = stdout.frames.slice(start).join('').replace(/\x1b\[\?2026[hl]/g, '');
      expect(redraw).toContain(`${anchor}${'\n'.repeat(below)}\x1b[${below}A\x1b[1G`);
      expect(redraw).not.toMatch(/\x1b\[(?:2|3)J/);
    } finally {
      app.unmount();
      await app.waitUntilExit();
      app.cleanup();
    }
  });

  it.each([
    { name: 'Terminal.app', reflowsCursorGroup: true, prefix: '\x1b[2A\x1b[1G\x1b[J', below: 3 + 3 },
    { name: 'xterm.js', reflowsCursorGroup: false, prefix: '\x1b[1A\x1b[1G\x1b[J', below: 3 },
  ])('should redraw from the top border above the cursor after a width reduction: $name', async ({ reflowsCursorGroup, prefix, below }) => {
    // At 60 columns the 120-cell border row becomes two rows, so Terminal.app
    // moves the cursor's row from 1 to 2; xterm.js leaves the group as drawn.
    const stdout = new ResizableOutput(120, 30);
    /** Positions the hardware cursor below a one-row border for resize-origin assertions. */
    function BorderedFrame(): ReactNode {
      const { setCursorPosition } = useCursor();
      setCursorPosition({ x: 2, y: 1 });
      return <Text>{'╭──╮\n> draft\nstatus\nmodel'}</Text>;
    }
    const app = renderInk(<BorderedFrame />, {
      stdout: stdout as unknown as NodeJS.WriteStream, stderr: new PassThrough() as unknown as NodeJS.WriteStream,
      stdin: createTestInput(), exitOnCtrlC: false, interactive: true, anchorLiveFrame: true,
      reflowsCursorGroup, patchConsole: false,
    });
    try {
      await app.waitUntilRenderFlush();
      const start = stdout.frames.length;
      stdout.resize(60, 30);
      await waitForOutput(stdout, () => stdout.frames.slice(start).join('').includes('model'), 'redraw after the resize');
      const redraw = stdout.frames.slice(start).join('').replace(/\x1b\[\?2026[hl]/g, '');
      expect(redraw).toContain(`${prefix}${'\n'.repeat(below)}\x1b[${below}A\x1b[1G`);
      expect(redraw).not.toContain('\x1b8');
    } finally {
      app.unmount();
      await app.waitUntilExit();
      app.cleanup();
    }
  });

  it('should not accumulate blank rows above a Terminal.app live group across resize cycles', async () => {
    // The blank rows a narrow redraw leaves belong to the same wrapped group,
    // so widening rewraps them away instead of leaving a growing gap.
    const stdout = new ResizableOutput(120, 30);
    /** Keeps a fixed cursor intent while repeated resizes exercise the same live group. */
    function CursorFirstFrame(): ReactNode {
      const { setCursorPosition } = useCursor();
      setCursorPosition({ x: 2, y: 0 });
      return <Text>{'> draft\nstatus\nmodel'}</Text>;
    }
    const app = renderInk(<CursorFirstFrame />, {
      stdout: stdout as unknown as NodeJS.WriteStream, stderr: new PassThrough() as unknown as NodeJS.WriteStream,
      stdin: createTestInput(), exitOnCtrlC: false, interactive: true, anchorLiveFrame: true,
      reflowsCursorGroup: true, patchConsole: false,
    });
    try {
      await app.waitUntilRenderFlush();
      for (let cycle = 0; cycle < 3; cycle += 1) {
        for (const columns of [60, 120]) {
          const start = stdout.frames.length;
          stdout.resize(columns, 30);
          await waitForOutput(stdout, () => stdout.frames.slice(start).join('').includes('model'), `redraw at ${columns} columns`);
          const redraw = stdout.frames.slice(start).join('').replace(/\x1b\[\?2026[hl]/g, '');
          expect(redraw).toContain(columns === 60
            ? '\x1b[1G\x1b[J\n\n\n\n\x1b[4A\x1b[1G'
            : '\x1b[1A\x1b[1G\x1b[J\n\n\x1b[2A\x1b[1G');
        }
      }
    } finally {
      app.unmount();
      await app.waitUntilExit();
      app.cleanup();
    }
  });

  it('should redraw an xterm.js live group in place after a width reduction', async () => {
    const stdout = new ResizableOutput(120, 30);
    /** Exposes the first-row anchor used when xterm.js leaves its cursor group unrewrapped. */
    function CursorFirstFrame(): ReactNode {
      const { setCursorPosition } = useCursor();
      setCursorPosition({ x: 2, y: 0 });
      return <Text>{'> draft\nstatus\nmodel'}</Text>;
    }
    const app = renderInk(<CursorFirstFrame />, {
      stdout: stdout as unknown as NodeJS.WriteStream, stderr: new PassThrough() as unknown as NodeJS.WriteStream,
      stdin: createTestInput(), exitOnCtrlC: false, interactive: true, anchorLiveFrame: true, patchConsole: false,
    });
    try {
      await app.waitUntilRenderFlush();
      const start = stdout.frames.length;
      stdout.resize(60, 30);
      await waitForOutput(stdout, () => stdout.frames.slice(start).join('').includes('model'), 'redraw after the resize');
      expect(stdout.frames.slice(start).join('').replace(/\x1b\[\?2026[hl]/g, '')).toContain('\x1b[1G\x1b[J\n\n\x1b[2A\x1b[1G');
    } finally {
      app.unmount();
      await app.waitUntilExit();
      app.cleanup();
    }
  });

  it('should not duplicate a Japanese draft when an xterm.js terminal resizes', async () => {
    const stdout = new ResizableOutput(120, 30);
    const terminal = new Terminal({ allowProposedApi: true, cols: 120, rows: 30, convertEol: true, scrollback: 10000 });
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const history = '日本語の長い紹介文'.repeat(75);
    let app: ReturnType<typeof renderInk> | undefined;
    let processedFrames = 0;
    const updateTerminal = async (): Promise<void> => {
      await writeTerminalFrames(terminal, stdout.frames.slice(processedFrames));
      processedFrames = stdout.frames.length;
    };
    try {
      await writeTerminalFrames(terminal, ['SHELL_MARKER\r\n', ...Array<string>(40).fill('older shell line\r\n')]);
      app = renderInk(<ConversationView
        ui={UI} lang="ja" conversation={conversation} userMessageColors={FALLBACK_USER_MESSAGE_COLORS}
        initialEntries={[{ role: 'assistant', content: history }]}
        submitMode="chat" autoSubmit={false} initialHistory={[]} initialDraft={{ text: 'やあ', cursor: 2 }}
        initialQueue={[]} residentSession={false} modelLabel={() => MODEL_LABEL} onExit={() => undefined}
      />, {
        stdout: stdout as unknown as NodeJS.WriteStream, stderr: new PassThrough() as unknown as NodeJS.WriteStream,
        stdin: createTestInput(), exitOnCtrlC: false, interactive: true, anchorLiveFrame: true, patchConsole: false,
      });
      await app.waitUntilRenderFlush();
      await updateTerminal();
      for (const [columns, rows] of [[118, 30], [117, 30], [116, 30], [120, 30], [80, 6], [14, 6], [40, 2], [32, 1], [120, 30]] as const) {
        terminal.resize(columns, rows);
        const offset = stdout.frames.length;
        stdout.resize(columns, rows);
        await waitForOutput(stdout, () => stdout.frames.slice(offset).join('').includes('やあ'), 'the resized Japanese draft');
        await app.waitUntilRenderFlush();
        await updateTerminal();
        const buffer = getTerminalText(terminal);
        expect(countOccurrences(buffer, 'やあ'), buffer).toBe(1);
        expect(countOccurrences(buffer, '╰'), buffer).toBe(rows > 2 ? 1 : 0);
        expect(countOccurrences(buffer.replace(/\s/g, ''), history), buffer).toBe(1);
        expect(buffer).toContain('SHELL_MARKER');
        const active = terminal.buffer.active;
        const caretLine = active.getLine(active.baseY + active.cursorY)?.translateToString(true) ?? '';
        expect(caretLine).toContain('❯ やあ');
        expect(active.cursorX).toBe(rows > 2 ? 8 : 7);
      }
      expect(stdout.frames.join('')).not.toMatch(/\x1b\[(?:2|3)J/);
      app.unmount();
      await app.waitUntilExit();
      await updateTerminal();
      expect(getTerminalText(terminal)).not.toMatch(/やあ|╰|│ ❯/);
      expect(getTerminalText(terminal)).toContain('SHELL_MARKER');
    } finally {
      app?.unmount();
      await app?.waitUntilExit();
      app?.cleanup();
      terminal.dispose();
    }
  });

  it('should retain the caret row when an oversized cursor-first frame is clipped', async () => {
    const stdout = new ResizableOutput(40, 3);
    const terminal = new Terminal({ allowProposedApi: true, cols: 40, rows: 3, convertEol: true });
    let app: ReturnType<typeof renderInk> | undefined;
    try {
      await writeTerminalFrames(terminal, ['SHELL_MARKER\r\n', ...Array<string>(10).fill('older shell line\r\n')]);
      app = renderInk(<PromptInput
        text={'やあ\nnext row\nafter row\nhidden tail'} cursor={0} contentWidth={34}
        cursorRowOffset={0} cursorFirst placeholder="Type a message" hint="Enter: send"
        completions={[]} completionIndex={0} disabled={false} showHint={false}
      />, {
        stdout: stdout as unknown as NodeJS.WriteStream, stderr: new PassThrough() as unknown as NodeJS.WriteStream,
        stdin: createTestInput(), exitOnCtrlC: false, interactive: true, anchorLiveFrame: true, patchConsole: false,
      });
      await app.waitUntilRenderFlush();
      const processed = stdout.frames.length;
      await writeTerminalFrames(terminal, stdout.frames);
      const screen = getVisibleTerminalText(terminal, stdout.rows);
      expect(screen).toContain('❯ やあ');
      expect(screen).toContain('next row');
      expect(screen).not.toContain('hidden tail');
      expect(screen.split('\n')[0]).toMatch(/^╭/u);
      expect(terminal.buffer.active.cursorX).toBe(4);
      expect(terminal.buffer.active.cursorY).toBe(1);
      app.unmount();
      await app.waitUntilExit();
      await writeTerminalFrames(terminal, stdout.frames.slice(processed));
      expect(getTerminalText(terminal)).toContain('SHELL_MARKER');
      expect(getTerminalText(terminal)).not.toContain('│ ❯');
    } finally {
      app?.unmount();
      await app?.waitUntilExit();
      app?.cleanup();
      terminal.dispose();
    }
  });

  it.each([false, true])('should retain the first-row IME cursor and queued status through tiny resizes (anchored=%s)', async (anchorLiveFrame) => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const stdout = new ResizableOutput(80, 20);
    const input = createTestInput();
    const terminal = new Terminal({ allowProposedApi: true, cols: 80, rows: 20, convertEol: true });
    const draft = 'earlier input row\nやあてすと';
    let app: ReturnType<typeof renderInk> | undefined;
    let processedFrames = 0;
    const updateTerminal = async (): Promise<void> => {
      await writeTerminalFrames(terminal, stdout.frames.slice(processedFrames));
      processedFrames = stdout.frames.length;
    };
    const assertCursor = (): void => {
      const buffer = terminal.buffer.active;
      const caretLine = buffer.getLine(buffer.baseY + buffer.cursorY)?.translateToString(true) ?? '';
      const layout = layoutPromptRows(draft, draft.length, resolvePromptContentWidth(stdout.columns, 1));
      const caretRow = layout.rows[layout.cursorRow] ?? '';
      expect(caretLine).toContain(`❯ ${caretRow}`);
      expect(buffer.cursorX).toBe(caretLine.indexOf('❯ ') + 2 + stringWidth(caretRow.slice(0, layout.cursorColumn)));
      expect(buffer.cursorX).toBeLessThan(stdout.columns);
      const beforeCaret = Array.from({ length: buffer.baseY + buffer.cursorY }, (_, index) => (
        buffer.getLine(index)?.translateToString(true) ?? ''
      )).join('\n');
      // The queue sits right above the input, so a height reduction may push its
      // rows into scrollback like any transcript row; the prompt and status row,
      // which stay below the caret, must not leave residue.
      expect(beforeCaret).not.toMatch(/│ ❯|╰|Thinking|↑ \d/);
      expect(beforeCaret).toContain('SHELL_MARKER');
      expect(countOccurrences(getTerminalText(terminal).replace(/\s/g, ''), 'committedhistorymarker')).toBe(1);
    };
    try {
      await writeTerminalFrames(terminal, ['SHELL_MARKER\r\n', ...Array<string>(40).fill('older shell line\r\n')]);
      app = renderInk(<ConversationView
        ui={UI} lang="en" conversation={conversation} userMessageColors={FALLBACK_USER_MESSAGE_COLORS}
        initialEntries={[{ role: 'assistant', content: 'committed history marker' }]}
        submitMode="chat" autoSubmit={false} initialHistory={[]} initialDraft={undefined}
        initialQueue={[]} residentSession={false} modelLabel={() => MODEL_LABEL} onExit={() => undefined}
      />, {
        stdout: stdout as unknown as NodeJS.WriteStream, stderr: new PassThrough() as unknown as NodeJS.WriteStream,
        stdin: input, exitOnCtrlC: false, interactive: true, anchorLiveFrame, patchConsole: false,
      });
      input.write('first question');
      await waitForOutput(stdout, (value) => stripAnsi(value).includes(visiblePromptLine('first question', 14, 80)), 'first draft');
      input.write(ENTER);
      await waitForOutput(stdout, (value) => value.includes(UI.thinking), 'busy status');
      for (const line of ['queued one', 'queued two']) {
        input.write(line);
        await waitForOutput(stdout, (value) => stripAnsi(value).includes(visiblePromptLine(line, line.length, 80)), 'queued draft');
        input.write(ENTER);
        await flushFrames();
      }
      input.write(`\x1b[200~${draft}\x1b[201~`);
      await waitForOutput(stdout, (value) => stripAnsi(value).includes(visiblePromptLine(draft, draft.length, 80)), 'Japanese draft');
      await app.waitUntilRenderFlush();
      await updateTerminal();
      assertCursor();
      for (const [columns, rows] of [[14, 6], [40, 2], [32, 1], [14, 3], [40, 5], [80, 20]] as const) {
        terminal.resize(columns, rows);
        const start = stdout.frames.length;
        stdout.resize(columns, rows);
        const layout = layoutPromptRows(draft, draft.length, resolvePromptContentWidth(columns, 1));
        await waitForOutput(stdout, () => stripAnsi(stdout.frames.slice(start).join('')).includes(`❯ ${layout.rows[layout.cursorRow] ?? ''}`), 'resized Japanese caret row');
        await app.waitUntilRenderFlush();
        await updateTerminal();
        assertCursor();
      }
      const screen = getVisibleTerminalText(terminal, stdout.rows);
      expect(screen).toContain('queued one');
      expect(screen).toContain('queued two');
      expect(screen).toContain(UI.thinking);
      expect(conversation.submitCalls).toHaveLength(1);
      expect(stdout.frames.join('')).not.toMatch(/\x1b\[(?:2|3)J/);
      app.unmount();
      await app.waitUntilExit();
      await updateTerminal();
      expect(getTerminalText(terminal)).not.toMatch(/│ ❯|╰|Thinking|↑ \d/);
    } finally {
      app?.unmount();
      await app?.waitUntilExit();
      app?.cleanup();
      if (conversation.submitCalls.length > 0) {
        conversation.resolveWith({ kind: 'assistant_response', content: 'cleanup response' });
      }
      terminal.dispose();
    }
  });

  it.each([false, true])('should clear reflowed rows above and below a hardware cursor (incremental=%s)', async (incrementalRendering) => {
    const wideColumns = 20;
    const narrowColumns = 5;
    const firstRow = 'abcdefghijklm';
    const cursorRow = 'cursor';
    const lastRow = 'stale tail';
    const stdout = new ResizableOutput(wideColumns);
    const stderr = new PassThrough();
    const input = createTestInput();
    const terminal = new Terminal({
      allowProposedApi: true,
      cols: wideColumns,
      rows: stdout.rows,
      convertEol: true,
    });
    let processedFrames = 0;
    let app: ReturnType<typeof renderInk> | undefined;

    /** Places a hardware cursor beneath a width-dependent row to expose stale reflowed tails. */
    function CursorPositionedOutput({ tail }: { readonly tail: string }): ReactNode {
      const { columns } = useWindowSize();
      const { setCursorPosition } = useCursor();
      setCursorPosition({ x: 0, y: Math.ceil(firstRow.length / columns) });
      return <Text>{`${firstRow}\n${cursorRow}\n${tail}`}</Text>;
    }

    /** Applies new output before checking the hardware cursor and remaining visible text. */
    const updateTerminal = async (): Promise<void> => {
      const end = stdout.frames.length;
      await writeTerminalFrames(terminal, stdout.frames.slice(processedFrames, end));
      processedFrames = end;
    };

    try {
      app = renderInk(<CursorPositionedOutput tail={lastRow} />, {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stderr: stderr as unknown as NodeJS.WriteStream,
        stdin: input,
        exitOnCtrlC: false,
        interactive: true,
        incrementalRendering,
        patchConsole: false,
      });
      await waitForOutput(stdout, (captured) => captured.includes(lastRow), 'initial cursor output');
      await updateTerminal();
      expect(terminal.buffer.active.cursorY).toBe(1);

      terminal.resize(narrowColumns, stdout.rows);
      const narrowStart = stdout.frames.length;
      stdout.resize(narrowColumns);
      app.rerender(<CursorPositionedOutput tail="fresh" />);
      await waitForOutput(
        stdout,
        () => stdout.frames.length > narrowStart,
        'narrow cursor redraw',
      );
      await flushFrames();
      await updateTerminal();

      const screen = stripAnsi(getVisibleTerminalText(terminal, stdout.rows)).replace(/\s/g, '');
      expect(terminal.buffer.active.cursorY, screen).toBe(3);
      expect(screen).toBe(`${firstRow}${cursorRow}fresh`);
    } finally {
      app?.unmount();
      await app?.waitUntilExit();
      app?.cleanup();
      terminal.dispose();
    }
  });

  it('should use the resolved background and terminal-default foreground in the user band', () => {
    const output = renderWithColors(
      <TranscriptEntryView
        entry={{ role: 'user', content: 'submitted message' }}
        userMessageColors={THEMED_USER_MESSAGE_COLORS}
      />,
      24,
    );
    const [, content] = output.split('\n');

    expect(output).toContain('\x1b[48;2;215;215;215m');
    expect(content?.startsWith('\x1b[48;2;215;215;215m')).toBe(true);
    expect(stripAnsi(output)).toContain('❯ submitted message');
    expect(output).not.toContain(USER_MESSAGE_FOREGROUND);
    expect(output).not.toContain(USER_MESSAGE_BACKGROUND);
  });

  it('should apply the submitted-message band only to user transcript entries', () => {
    const user = renderWithColors(
      <TranscriptEntryView
        entry={{ role: 'user', content: 'submitted' }}
        userMessageColors={FALLBACK_USER_MESSAGE_COLORS}
      />,
      30,
    );
    const assistant = renderWithColors(
      <TranscriptEntryView
        entry={{ role: 'assistant', content: 'answer' }}
        userMessageColors={FALLBACK_USER_MESSAGE_COLORS}
      />,
      30,
    );
    const system = renderWithColors(
      <TranscriptEntryView
        entry={{ role: 'system', content: 'notice' }}
        userMessageColors={FALLBACK_USER_MESSAGE_COLORS}
      />,
      30,
    );
    const draft = renderWithColors(
      <PromptInput
        text="not submitted"
        cursor={13}
        contentWidth={24}
        cursorRowOffset={0}
        placeholder="Type a message"
        hint="Enter: send"
        completions={[]}
        completionIndex={0}
        disabled={false}
      />,
      30,
    );

    expect(user).toContain(USER_MESSAGE_BACKGROUND);
    expect(assistant).not.toContain(USER_MESSAGE_BACKGROUND);
    expect(system).not.toContain(USER_MESSAGE_BACKGROUND);
    expect(draft).not.toContain(USER_MESSAGE_BACKGROUND);
    expect(stripAnsi(assistant).trimEnd()).toBe('● answer');
    expect(stripAnsi(system).trimEnd()).toBe('  notice');
  });
});

describe('TranscriptView', () => {
  it.each([
    { columns: 24, content: 'hello', expectedLines: ['hello'] },
    { columns: 80, content: 'hello', expectedLines: ['hello'] },
    {
      columns: 14,
      content: 'alpha beta gamma delta',
      expectedLines: ['alpha beta', 'gamma delta'],
    },
    {
      columns: 14,
      content: '日本語の発言です\n次の行',
      expectedLines: ['日本語の発言', 'です', '次の行'],
    },
  ])('should fill $columns terminal columns with the submitted user band for "$content"', ({ columns, content, expectedLines }) => {
    const background = '\x1b[48;2;215;215;215m';
    const output = renderWithColors(
      <TranscriptView
        entries={[{ role: 'user', content }]}
        userMessageColors={THEMED_USER_MESSAGE_COLORS}
      />,
      columns,
    );
    const rows = output.split('\n');
    const bandRows = rows.filter((row) => row.includes(background));

    expect(bandRows).toHaveLength(expectedLines.length + 2);
    for (const row of bandRows) {
      expect(row.startsWith(background)).toBe(true);
      expect(stringWidth(stripAnsi(row))).toBe(columns);
    }
    expect(stripAnsi(bandRows[0]!)).toBe(' '.repeat(columns));
    expect(stripAnsi(bandRows.at(-1)!)).toBe(' '.repeat(columns));
    expect(bandRows.slice(1, -1).map((row) => stripAnsi(row).trim().replace(/^❯\s*/, ''))).toEqual(expectedLines);
    expect(rows.slice(bandRows.length).every((row) => !row.includes(background))).toBe(true);
  });

  it('commits one gray separator when a second speech entry is appended to a narrow terminal', async () => {
    const columns = 8;
    const stdout = new ResizableOutput(columns);
    const terminal = new Terminal({ cols: columns, rows: stdout.rows, convertEol: true, allowProposedApi: true });
    const entry: TranscriptEntry = { role: 'assistant', content: 'first', isSpeech: true };
    const next: TranscriptEntry = { role: 'assistant', content: 'second', isSpeech: true };
    const transcript = (entries: TranscriptEntry[]) => <TranscriptView entries={entries} userMessageColors={FALLBACK_USER_MESSAGE_COLORS} />;
    const originalChalkLevel = chalk.level;
    let app: ReturnType<typeof renderInk> | undefined;
    try {
      chalk.level = 3;
      app = renderInk(transcript([entry]), {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stderr: new PassThrough() as unknown as NodeJS.WriteStream,
        stdin: createTestInput(),
        exitOnCtrlC: false,
        interactive: true,
        patchConsole: false,
      });
      await waitForOutput(stdout, (captured) => captured.includes(entry.content), entry.content);
      app.rerender(transcript([entry, next]));
      await waitForOutput(stdout, (captured) => captured.includes(next.content), next.content);
      app.rerender(transcript([entry, next]));
      await flushFrames();
      await writeTerminalFrames(terminal, stdout.frames);

      const rows = getTerminalText(terminal).split('\n').filter(Boolean);
      expect(rows).toEqual(['● first', '─'.repeat(columns), '● second']);
      expect(terminal.buffer.active.getLine(2)?.getCell(0)?.getFgColor()).toBe(8);
      const fallback = renderWithColors(transcript([entry, next]), columns);
      expect(fallback.split('\n').find((line) => line.includes('─'))).toBe(`\x1b[90m${rows[1]}\x1b[39m`);
    } finally {
      app?.unmount();
      terminal.dispose();
      chalk.level = originalChalkLevel;
    }
  });
});

describe('ConversationView activity status', () => {
  function status(app: ReturnType<typeof render>): string {
    const rows = statusRows(app.lastFrame() ?? '');
    expect(rows).toHaveLength(1);
    return rows[0]!;
  }

  function emit(input: TuiSubmitInput | undefined, event: StreamEvent): void {
    const sink = (input as (TuiSubmitInput & { onStreamEvent?: StreamCallback }) | undefined)?.onStreamEvent;
    expect(sink).toBeTypeOf('function');
    sink!(event);
  }

  async function begin(app: ReturnType<typeof render>): Promise<void> {
    await flushFrames();
    app.stdin.write('hello');
    await flushFrames();
    app.stdin.write(ENTER);
    await flushFrames();
  }

  it.each(['chat', 'summarize'] as const)('should replace each activity on the same mounted %s view and hide private content', async (submitMode) => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, submitMode, vi.fn());
    try {
      await begin(app);
      const input = (submitMode === 'chat' ? conversation.submitCalls : conversation.instructionCalls)[0];
      expect(status(app)).toContain(UI.thinking);
      expect(status(app)).toContain(UI.interruptHint);
      expect(status(app)).toMatch(/\b0s\b/);

      input!.onAssistantChunk('old response tail');
      await flushFrames();
      expect(status(app)).toContain(UI.responding);
      expect(status(app)).toContain('old response tail');

      emit(input, { type: 'thinking', data: { thinking: 'PRIVATE_REASONING secret' } });
      await flushFrames();
      expect(status(app)).toContain(UI.extendedThinking);
      for (const forbidden of ['PRIVATE_REASONING', 'secret', 'old response tail']) {
        expect(status(app)).not.toContain(forbidden);
      }

      emit(input, { type: 'tool_use', data: { id: 'bash-1', tool: 'Bash', input: { command: 'npm test' } } });
      await flushFrames();
      expect(status(app)).toContain('Bash');
      expect(status(app)).toContain('npm test');
      expect(status(app)).not.toContain('old response tail');
      expect(status(app)).toContain(UI.interruptHint);

      emit(input, { type: 'tool_output', data: { id: 'bash-1', tool: 'Bash', output: 'PRIVATE_OUTPUT' } });
      await flushFrames();
      expect(status(app)).toContain('npm test');
      expect(status(app)).not.toContain('PRIVATE_OUTPUT');

      emit(input, { type: 'tool_result', data: { id: 'bash-1', content: 'PRIVATE_RESULT', isError: false } });
      await flushFrames();
      expect(status(app)).toContain(UI.thinking);
      for (const forbidden of ['Bash', 'npm test', 'PRIVATE_RESULT', 'old response tail']) {
        expect(status(app)).not.toContain(forbidden);
      }

      emit(input, { type: 'text', data: { text: '\nfirst line\nlast line' } });
      input!.onAssistantChunk('\nfirst line\nlast line');
      emit(input, { type: 'text', data: { text: ' appended tail' } });
      input!.onAssistantChunk(' appended tail');
      await flushFrames();
      expect(status(app)).toContain(UI.responding);
      expect(status(app)).toContain('last line');
      expect(status(app)).not.toContain('first line');
      expect(countOccurrences(status(app), 'last line')).toBe(1);
      expect(countOccurrences(status(app), 'appended tail')).toBe(1);
      expect(status(app)).toContain(UI.interruptHint);

      conversation.resolveWith({ kind: 'assistant_response', content: 'confirmed answer' });
      await flushFrames();
      expect(statusRows(app.lastFrame() ?? '')).toEqual([]);
      expect(app.lastFrame()).toContain('confirmed answer');
      expect(app.lastFrame()).not.toContain(UI.interruptHint);
    } finally {
      app.unmount();
    }
  });

  describe.each(['chat', 'summarize'] as const)('parallel tool results in %s mode', (submitMode) => {
    it.each([
      { first: 'A', remaining: 'B', tool: 'Edit', path: 'b.ts', isError: false, repetition: 1 },
      { first: 'B', remaining: 'A', tool: 'Read', path: 'a.ts', isError: false, repetition: 1 },
      { first: 'A', remaining: 'B', tool: 'Edit', path: 'b.ts', isError: false, repetition: 2 },
      { first: 'B', remaining: 'A', tool: 'Read', path: 'a.ts', isError: false, repetition: 2 },
      { first: 'B', remaining: 'A', tool: 'Read', path: 'a.ts', isError: true, repetition: 1 },
    ])('should show the unfinished tool after $first completes (error=$isError, repetition=$repetition)', async ({ first, remaining, tool, path, isError }) => {
      vi.useFakeTimers({ toFake: ['Date', 'performance', 'setInterval', 'clearInterval'] });
      vi.setSystemTime(new Date('2026-10-16T00:00:00Z'));
      const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
      const app = renderConversation(conversation, submitMode, vi.fn());
      try {
        await begin(app);
        const input = (submitMode === 'chat' ? conversation.submitCalls : conversation.instructionCalls)[0];
        emit(input, { type: 'tool_use', data: { id: 'A', tool: 'Read', input: { file_path: 'a.ts' } } });
        await flushFrames();
        expect(status(app)).toContain(`Read 0s ${UI.interruptHint} a.ts`);
        emit(input, { type: 'tool_use', data: { id: 'B', tool: 'Edit', input: { file_path: 'b.ts' } } });
        await flushFrames();
        expect(status(app)).toContain(`Edit 0s ${UI.interruptHint} b.ts`);

        emit(input, { type: 'tool_result', data: { id: first, content: 'PRIVATE_RESULT', isError } });
        await flushFrames();
        expect(status(app)).toContain(`${tool} 0s ${UI.interruptHint} ${path}`);
        expect(status(app)).not.toContain(UI.thinking);
        expect(status(app)).not.toContain('PRIVATE_RESULT');

        emit(input, { type: 'tool_result', data: { id: remaining, content: 'done', isError: false } });
        await flushFrames();
        expect(status(app)).toContain(`${UI.thinking} 0s ${UI.interruptHint}`);
        for (const finished of ['Read', 'Edit', 'a.ts', 'b.ts']) {
          expect(status(app)).not.toContain(finished);
        }
      } finally {
        app.unmount();
        vi.useRealTimers();
      }
    });
  });

  describe.each(['chat', 'summarize'] as const)('Claude tool results in %s mode', (submitMode) => {
    it.each([
      { name: 'A and B results', ids: ['A', 'B'], completed: true },
      { name: 'B and A results', ids: ['B', 'A'], completed: true },
      { name: 'only A with B in the result body', ids: ['A'], completed: false },
    ])('should update the same status row after $name before another event arrives', async ({ ids, completed }) => {
      const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
      const app = renderConversation(conversation, submitMode, vi.fn());
      try {
        await begin(app);
        const input = (submitMode === 'chat' ? conversation.submitCalls : conversation.instructionCalls)[0];
        emit(input, { type: 'tool_use', data: { id: 'A', tool: 'Read', input: { file_path: 'old.ts' } } });
        emit(input, { type: 'tool_use', data: { id: 'B', tool: 'Edit', input: { file_path: 'current.ts' } } });
        await flushFrames();
        expect(status(app)).toContain('Edit');
        expect(status(app)).toContain('current.ts');

        sdkMessageToStreamEvent({
          type: 'user',
          message: {
            role: 'user',
            content: ids.map((id) => ({ type: 'tool_result', tool_use_id: id, content: id === 'A' ? 'B' : '完了' })),
          },
          tool_use_result: {},
          session_id: 'session-1',
          parent_tool_use_id: null,
        }, (event) => emit(input, event), true);
        await flushFrames();

        if (completed) {
          expect(status(app)).toContain(UI.thinking);
          for (const forbidden of ['Edit', 'current.ts']) {
            expect(status(app)).not.toContain(forbidden);
          }
        } else {
          expect(status(app)).toContain('Edit');
          expect(status(app)).toContain('current.ts');
          expect(status(app)).not.toContain(UI.thinking);
        }
      } finally {
        app.unmount();
      }
    });
  });

  it('should keep both tools running when an idless result is ambiguous', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    try {
      await begin(app);
      const input = conversation.submitCalls[0];
      emit(input, { type: 'tool_use', data: { id: 'A', tool: 'Read', input: { file_path: 'a.ts' } } });
      emit(input, { type: 'tool_use', data: { id: 'B', tool: 'Edit', input: { file_path: 'b.ts' } } });
      await flushFrames();
      expect(status(app)).toContain('b.ts');
      emit(input, { type: 'tool_result', data: { content: 'done', isError: false } });
      await flushFrames();
      expect(status(app)).toContain('Edit');
      expect(status(app)).toContain('b.ts');
      emit(input, { type: 'tool_result', data: { id: 'A', content: 'done', isError: false } });
      await flushFrames();
      expect(status(app)).toContain('Edit');
      expect(status(app)).toContain('b.ts');
    } finally {
      app.unmount();
    }
  });

  it.each(['thinking', 'responding'] as const)('should retain an ambiguous tool after an idless result while %s', async (kind) => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    try {
      await begin(app);
      const input = conversation.submitCalls[0];
      emit(input, { type: 'tool_use', data: { id: 'A', tool: 'Read', input: { file_path: 'a.ts' } } });
      emit(input, { type: 'tool_use', data: { id: 'B', tool: 'Edit', input: { file_path: 'b.ts' } } });
      if (kind === 'thinking') {
        emit(input, { type: 'thinking', data: { thinking: 'PRIVATE_THOUGHT' } });
      } else {
        input!.onAssistantChunk('visible response tail');
      }
      await flushFrames();

      emit(input, { type: 'tool_result', data: { content: 'done', isError: false } });
      emit(input, { type: 'tool_use', data: { id: 'C', tool: 'Write', input: { file_path: 'c.ts' } } });
      emit(input, { type: 'tool_result', data: { id: 'C', content: 'done', isError: false } });
      await flushFrames();

      expect(status(app)).toContain('Edit');
      expect(status(app)).toContain('b.ts');
      expect(status(app)).not.toContain('Write');
      expect(status(app)).not.toContain('c.ts');
    } finally {
      app.unmount();
    }
  });

  it.each(['thinking', 'responding'] as const)('should retain %s while removing late tool results', async (kind) => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    const expectedLabel = kind === 'thinking' ? UI.extendedThinking : UI.responding;
    try {
      await begin(app);
      const input = conversation.submitCalls[0];
      emit(input, { type: 'tool_use', data: { id: 'A', tool: 'Read', input: { file_path: 'a.ts' } } });
      emit(input, { type: 'tool_use', data: { id: 'B', tool: 'Edit', input: { file_path: 'b.ts' } } });
      if (kind === 'thinking') {
        emit(input, { type: 'thinking', data: { thinking: 'PRIVATE_THOUGHT' } });
      } else {
        input!.onAssistantChunk('visible response tail');
      }
      await flushFrames();
      expect(status(app)).toContain(expectedLabel);
      emit(input, { type: 'tool_result', data: { id: 'B', content: 'PRIVATE_RESULT', isError: false } });
      await flushFrames();
      expect(status(app)).toContain(expectedLabel);
      if (kind === 'responding') expect(status(app)).toContain('visible response tail');
      for (const hidden of ['a.ts', 'b.ts', 'PRIVATE_THOUGHT', 'PRIVATE_RESULT']) {
        expect(status(app)).not.toContain(hidden);
      }

      emit(input, { type: 'tool_use', data: { id: 'C', tool: 'Write', input: { file_path: 'c.ts' } } });
      emit(input, { type: 'tool_result', data: { id: 'C', content: 'done', isError: false } });
      await flushFrames();
      expect(status(app)).toContain('Read');
      expect(status(app)).toContain('a.ts');
      expect(status(app)).not.toContain('b.ts');
      emit(input, { type: 'tool_result', data: { id: 'A', content: 'done', isError: false } });
      await flushFrames();
      expect(status(app)).toContain(UI.thinking);
    } finally {
      app.unmount();
    }
  });

  it('should keep the latest tool until its own result arrives, including a result without an id', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    try {
      await begin(app);
      const input = conversation.submitCalls[0];
      emit(input, { type: 'tool_use', data: { id: 'older', tool: 'Read', input: { file_path: 'old.ts' } } });
      emit(input, { type: 'tool_use', data: { id: 'current', tool: 'Edit', input: { file_path: 'current.ts' } } });
      await flushFrames();
      expect(status(app)).toContain('Edit');
      expect(status(app)).toContain('current.ts');
      emit(input, { type: 'tool_result', data: { id: 'older', content: 'old result', isError: false } });
      await flushFrames();
      expect(status(app)).toContain('Edit');
      expect(status(app)).toContain('current.ts');
      emit(input, { type: 'tool_result', data: { content: 'current failed', isError: true } });
      await flushFrames();
      expect(status(app)).toContain(UI.thinking);
      expect(status(app)).not.toContain('current.ts');
    } finally {
      app.unmount();
    }
  });

  it('should advance elapsed seconds without events and preserve the turn start across activity changes', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(new Date('2026-10-16T00:00:00Z'));
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    try {
      await begin(app);
      expect(status(app)).toMatch(/\b0s\b/);
      vi.advanceTimersByTime(1_000);
      await flushFrames();
      expect(status(app)).toMatch(/\b1s\b/);
      const input = conversation.submitCalls[0];
      emit(input, { type: 'tool_use', data: { id: 'slow', tool: 'Bash', input: { command: 'npm test' } } });
      await flushFrames();
      expect(status(app)).toMatch(/\b1s\b/);
      vi.advanceTimersByTime(1_000);
      await flushFrames();
      expect(status(app)).toMatch(/\b2s\b/);
      expect(status(app)).toContain('npm test');
      vi.advanceTimersByTime(56_000);
      await flushFrames();
      expect(status(app)).toMatch(/\b58s\b/);
      emit(input, { type: 'thinking', data: { thinking: 'private' } });
      await flushFrames();
      expect(status(app)).toMatch(/\b58s\b/);
      vi.advanceTimersByTime(4_000);
      await flushFrames();
      expect(status(app)).toMatch(/\b1m02s\b/);
      expect(status(app)).toContain(UI.extendedThinking);
    } finally {
      app.unmount();
      vi.useRealTimers();
    }
  });

  it.each(['chat', 'summarize'] as const)('should keep elapsed time increasing when the wall clock moves backward in %s mode', async (submitMode) => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(new Date('2026-10-16T00:00:00Z'));
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, submitMode, vi.fn());
    try {
      await begin(app);
      expect(status(app)).toMatch(/\b0s\b/);
      vi.advanceTimersByTime(2_000);
      await flushFrames();
      expect(status(app)).toMatch(/\b2s\b/);

      vi.setSystemTime(new Date('2026-10-15T23:59:00Z'));
      vi.advanceTimersByTime(1_000);
      await flushFrames();
      expect(status(app)).toMatch(/\b3s\b/);
    } finally {
      app.unmount();
      vi.useRealTimers();
    }
  });

  it.each(['completed', 'interrupted', 'error'] as const)('should reset elapsed time for the queued turn after the previous turn is %s', async (ending) => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setInterval', 'clearInterval'] });
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    try {
      await begin(app);
      vi.advanceTimersByTime(2_000);
      await flushFrames();
      expect(status(app)).toMatch(/\b2s\b/);
      app.stdin.write('next turn');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
      if (ending === 'interrupted') {
        app.stdin.write(ESC);
      } else {
        conversation.resolveWith(ending === 'error'
          ? { kind: 'error', message: 'provider failed' }
          : { kind: 'assistant_response', content: 'first complete' });
      }
      await flushFrames();
      expect(conversation.submitCalls.map(({ text }) => text)).toEqual(['hello', 'next turn']);
      expect(status(app)).toMatch(/\b0s\b/);
      expect(status(app)).toContain(UI.thinking);
      vi.advanceTimersByTime(1_000);
      await flushFrames();
      expect(status(app)).toMatch(/\b1s\b/);
    } finally {
      app.unmount();
      vi.useRealTimers();
    }
  });

  it.each(['completed', 'interrupted', 'error'] as const)('should clear the activity and stop the clock when the turn is %s', async (ending) => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setInterval', 'clearInterval'] });
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    try {
      await begin(app);
      vi.advanceTimersByTime(2_000);
      await flushFrames();
      expect(status(app)).toMatch(/\b2s\b/);
      if (ending === 'interrupted') {
        app.stdin.write(ESC);
      } else {
        conversation.resolveWith(ending === 'error'
          ? { kind: 'error', message: 'provider failed' }
          : { kind: 'assistant_response', content: 'complete' });
      }
      await flushFrames();
      expect(statusRows(app.lastFrame() ?? '')).toEqual([]);
      expect(app.lastFrame()).not.toContain(UI.interruptHint);
      const count = app.frames.length;
      vi.advanceTimersByTime(3_000);
      await flushFrames();
      expect(app.frames).toHaveLength(count);
    } finally {
      app.unmount();
      vi.useRealTimers();
    }
  });

  it('should release running timers when the busy view unmounts', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setInterval', 'clearInterval'] });
    const initialTimers = vi.getTimerCount();
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    try {
      await begin(app);
      vi.advanceTimersByTime(1_000);
      await flushFrames();
      expect(status(app)).toMatch(/\b1s\b/);
      app.unmount();
      await flushFrames();
      expect(vi.getTimerCount()).toBe(initialTimers);
    } finally {
      app.unmount();
      vi.useRealTimers();
    }
  });

  it('hides only unfinished tool entries after interrupting a submission', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    try {
      await begin(app);
      const input = conversation.submitCalls[0];
      emit(input, { type: 'tool_use', data: { id: 'finished', tool: 'Read', input: { file_path: 'finished.ts' } } });
      emit(input, { type: 'tool_result', data: { id: 'finished', content: 'kept-result', isError: false } });
      emit(input, { type: 'tool_use', data: { id: 'unfinished', tool: 'Read', input: { file_path: 'unfinished.ts' } } });
      await flushFrames();
      app.stdin.write('\x0f');
      await flushFrames();
      expect(app.lastFrame()).toContain('finished.ts');
      expect(app.lastFrame()).toContain('unfinished.ts');

      app.stdin.write(ESC);
      await flushFrames();

      expect(app.lastFrame()).toContain('finished.ts');
      expect(app.lastFrame()).not.toContain('unfinished.ts');
      expect(app.lastFrame()).toContain('kept-result');
      conversation.resolveWith({ kind: 'assistant_response', content: 'late response' });
      await flushFrames();
    } finally {
      app.unmount();
    }
  });

  it('should ignore interrupted activity events while the next turn is responding', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    try {
      await begin(app);
      const interrupted = conversation.submitCalls[0];
      emit(interrupted, { type: 'tool_use', data: { id: 'old', tool: 'Read', input: { file_path: 'old.ts' } } });
      await flushFrames();
      expect(status(app)).toContain('old.ts');
      app.stdin.write(ESC);
      await flushFrames();
      app.stdin.write('next');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
      const current = conversation.submitCalls[1];
      expect(status(app)).toContain(UI.thinking);
      expect(status(app)).toMatch(/\b0s\b/);
      emit(current, { type: 'tool_use', data: { id: 'new', tool: 'Edit', input: { file_path: 'new.ts' } } });
      emit(current, { type: 'tool_result', data: { id: 'new', content: 'done', isError: false } });
      await flushFrames();
      expect(status(app)).toContain(UI.thinking);
      expect(status(app)).not.toContain('old.ts');
      current!.onAssistantChunk('accepted tail');
      await flushFrames();
      expect(status(app)).toContain(UI.responding);
      for (const event of [
        { type: 'thinking', data: { thinking: 'PRIVATE_LATE_THOUGHT' } },
        { type: 'tool_use', data: { id: 'late', tool: 'Bash', input: { command: 'late command' } } },
        { type: 'tool_result', data: { id: 'old', completedToolIds: ['old', 'late'], content: 'late result', isError: false } },
      ] satisfies StreamEvent[]) {
        emit(interrupted, event);
        await flushFrames();
        expect(status(app)).toContain(UI.responding);
        expect(status(app)).toContain('accepted tail');
        for (const forbidden of ['PRIVATE_LATE_THOUGHT', 'Bash', 'late command', 'late result', 'old.ts']) {
          expect(status(app)).not.toContain(forbidden);
        }
      }
    } finally {
      app.unmount();
    }
  });

  describe.each(['chat', 'summarize'] as const)('short tool activity width in %s mode', (submitMode) => {
    it.each(['en', 'ja'] as const)('should preserve the tool name start, elapsed time and Esc across resizes in %s', async (lang) => {
      vi.useFakeTimers({ toFake: ['Date', 'performance', 'setInterval', 'clearInterval'] });
      const ui = {
        ...UI,
        interruptHint: getLabel('tui.ui.interruptHint', lang),
        interruptHintCompact: getLabel('tui.ui.interruptHintCompact', lang),
        interruptHintMinimal: getLabel('tui.ui.interruptHintMinimal', lang),
      };
      const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
      const stdout = new ResizableOutput(60, 14);
      const input = createTestInput();
      const terminal = new Terminal({ allowProposedApi: true, cols: 60, rows: 14, convertEol: true });
      const app = renderInk(<ConversationView
        ui={ui} lang={lang} conversation={conversation} userMessageColors={FALLBACK_USER_MESSAGE_COLORS}
        initialEntries={[]} submitMode={submitMode} autoSubmit={false} initialHistory={[]}
        initialDraft={undefined} initialQueue={[]} residentSession={false}
        modelLabel={() => MODEL_LABEL} onExit={() => undefined}
      />, {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stderr: new PassThrough() as unknown as NodeJS.WriteStream,
        stdin: input, exitOnCtrlC: false, interactive: true, patchConsole: false,
      });
      let processed = 0;
      async function currentStatus(): Promise<string> {
        await app.waitUntilRenderFlush();
        await writeTerminalFrames(terminal, stdout.frames.slice(processed));
        processed = stdout.frames.length;
        const rows = statusRows(getTerminalText(terminal));
        expect(rows).toHaveLength(1);
        expect(stringWidth(rows[0]!)).toBeLessThanOrEqual(stdout.columns);
        return rows[0]!;
      }
      async function resize(columns: number): Promise<void> {
        const offset = stdout.frames.length;
        terminal.resize(columns, 14);
        stdout.resize(columns);
        await waitForOutput(stdout, () => stdout.frames.slice(offset).join('').includes('╰'), 'resized tool activity');
      }
      try {
        await flushFrames();
        input.write('hello');
        await flushFrames();
        input.write(ENTER);
        await flushFrames();
        const calls = submitMode === 'chat' ? conversation.submitCalls : conversation.instructionCalls;
        const otherCalls = submitMode === 'chat' ? conversation.instructionCalls : conversation.submitCalls;
        expect(calls).toHaveLength(1);
        expect(otherCalls).toHaveLength(0);
        const submission = calls[0];
        emit(submission, { type: 'tool_use', data: { id: 'read', tool: 'Read', input: { file_path: 'a.ts' } } });
        await flushFrames();
        expect(await currentStatus()).toContain(`Read 0s ${ui.interruptHint} a.ts`);
        emit(submission, { type: 'tool_use', data: { id: 'edit', tool: 'Edit', input: { file_path: 'b.ts' } } });
        await flushFrames();
        expect(await currentStatus()).toContain(`Edit 0s ${ui.interruptHint} b.ts`);
        emit(submission, { type: 'tool_result', data: { id: 'edit', content: 'done', isError: false } });
        await flushFrames();
        expect(await currentStatus()).toContain(`Read 0s ${ui.interruptHint} a.ts`);
        for (const columns of [21, 17, 14, 9]) {
          await resize(columns);
          const row = await currentStatus();
          if (columns === 9) {
            expect(row.trimEnd()).toMatch(/^\S 0s Esc$/u);
          } else {
            expect(row).toMatch(/^\S R/u);
            expect(row).toContain(' 0s ');
          }
          expect(row).toContain('Esc');
          expect(row).not.toContain('a.ts');
          if (columns === 21) expect(row).toContain(`0s ${ui.interruptHintCompact}`);
        }
        vi.advanceTimersByTime(10_000);
        await flushFrames();
        const tenSecondRow = await currentStatus();
        expect(tenSecondRow).toMatch(/^\S 10s Esc$/u);
        expect(stringWidth(tenSecondRow)).toBe(9);

        vi.advanceTimersByTime(52_000);
        await flushFrames();
        for (const columns of [14, 17]) {
          if (stdout.columns !== columns) await resize(columns);
          const row = await currentStatus();
          expect(row).toMatch(/^\S R/u);
          expect(row).toContain(' 1m02s ');
          expect(row).toContain('Esc');
          expect(row).not.toContain('a.ts');
        }
        await resize(60);
        expect(await currentStatus()).toContain(`Read 1m02s ${ui.interruptHint} a.ts`);
        expect(submission!.abortSignal.aborted).toBe(false);
      } finally {
        app.unmount();
        await app.waitUntilExit();
        app.cleanup();
        terminal.dispose();
        vi.useRealTimers();
      }
    });
  });

  describe.each(['chat', 'summarize'] as const)('MCP activity width in %s mode', (submitMode) => {
    it.each([
      { tool: 'takt_takt_list_tasks', narrowName: 'takt_takt_list…', secondsName: 'takt_takt_lis…', minutesName: 'takt_takt_l…' },
      { tool: 'takt_takt_get_run', narrowName: 'takt_takt_get_…', secondsName: 'takt_takt_get…', minutesName: 'takt_takt_g…' },
    ])('should preserve the start of $tool, elapsed time and the complete hint across resizes', async ({ tool, narrowName, secondsName, minutesName }) => {
      vi.useFakeTimers({ toFake: ['Date', 'performance', 'setInterval', 'clearInterval'] });
      const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
      const stdout = new ResizableOutput(60, 14);
      const input = createTestInput();
      const terminal = new Terminal({ allowProposedApi: true, cols: 60, rows: 14, convertEol: true });
      const app = renderInk(<ConversationView
        ui={UI} lang="en" conversation={conversation} userMessageColors={FALLBACK_USER_MESSAGE_COLORS}
        initialEntries={[]} submitMode={submitMode} autoSubmit={false} initialHistory={[]}
        initialDraft={undefined} initialQueue={[]} residentSession={false}
        modelLabel={() => MODEL_LABEL} onExit={() => undefined}
      />, {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stderr: new PassThrough() as unknown as NodeJS.WriteStream,
        stdin: input, exitOnCtrlC: false, interactive: true, patchConsole: false,
      });
      let processed = 0;
      async function currentStatus(): Promise<string> {
        await app.waitUntilRenderFlush();
        await writeTerminalFrames(terminal, stdout.frames.slice(processed));
        processed = stdout.frames.length;
        const rows = statusRows(getTerminalText(terminal));
        expect(rows).toHaveLength(1);
        expect(stringWidth(rows[0]!)).toBeLessThanOrEqual(stdout.columns);
        return rows[0]!;
      }
      try {
        await flushFrames();
        input.write('hello');
        await flushFrames();
        input.write(ENTER);
        await flushFrames();
        const submission = (submitMode === 'chat' ? conversation.submitCalls : conversation.instructionCalls)[0];
        emit(submission, { type: 'tool_use', data: { id: 'mcp', tool, input: {} } });
        await flushFrames();
        expect(await currentStatus()).toContain(`${tool} 0s ${UI.interruptHint}`);
        const fullWidth = stringWidth(`⠋ ${tool} 0s ${UI.interruptHint}`);
        const compactWidth = stringWidth(`⠋ ${tool} 0s ${UI.interruptHintCompact}`);
        for (const columns of [fullWidth, fullWidth - 1, compactWidth, compactWidth - 1, 32]) {
          terminal.resize(columns, 14);
          stdout.resize(columns);
          await flushFrames();
          const row = await currentStatus();
          expect(row).toContain(`0s ${columns < fullWidth ? UI.interruptHintCompact : UI.interruptHint}`);
          if (columns >= compactWidth) {
            expect(row).toContain(tool);
          } else {
            const expectedName = columns === 32 ? narrowName : `${tool.slice(0, -2)}…`;
            expect(row).toContain(`${expectedName} 0s ${UI.interruptHintCompact}`);
          }
        }
        for (const [advance, elapsed] of [[58_000, '58s'], [4_000, '1m02s']] as const) {
          vi.advanceTimersByTime(advance);
          await flushFrames();
          const row = await currentStatus();
          expect(row).toContain(`${elapsed === '58s' ? secondsName : minutesName} ${elapsed} ${UI.interruptHintCompact}`);
        }
        terminal.resize(60, 14);
        stdout.resize(60);
        await flushFrames();
        expect(await currentStatus()).toContain(`${tool} 1m02s ${UI.interruptHint}`);
        expect(submission!.abortSignal.aborted).toBe(false);
        input.write(ESC);
        await flushFrames();
        await app.waitUntilRenderFlush();
        await writeTerminalFrames(terminal, stdout.frames.slice(processed));
        expect(statusRows(getTerminalText(terminal))).toEqual([]);
        expect(submission!.abortSignal.aborted).toBe(true);
      } finally {
        app.unmount();
        await app.waitUntilExit();
        app.cleanup();
        terminal.dispose();
        vi.useRealTimers();
      }
    });
  });

  it('should update a single terminal row without leaving activity or prompt residue in scrollback', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setInterval', 'clearInterval'] });
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const stdout = new ResizableOutput(48, 14);
    const input = createTestInput();
    const terminal = new Terminal({ allowProposedApi: true, cols: 48, rows: 14, convertEol: true, scrollback: 1000 });
    let app: ReturnType<typeof renderInk> | undefined;
    let processed = 0;
    async function updateTerminal(): Promise<string> {
      await app!.waitUntilRenderFlush();
      await writeTerminalFrames(terminal, stdout.frames.slice(processed));
      processed = stdout.frames.length;
      return getTerminalText(terminal);
    }
    try {
      await writeTerminalFrames(terminal, Array<string>(30).fill('older shell history\r\n'));
      app = renderInk(<ConversationView
        ui={UI} lang="en" conversation={conversation} userMessageColors={FALLBACK_USER_MESSAGE_COLORS}
        initialEntries={[]} submitMode="chat" autoSubmit={false} initialHistory={[]}
        initialDraft={undefined} initialQueue={[]} residentSession={false}
        modelLabel={() => MODEL_LABEL} onExit={() => undefined}
      />, {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stderr: new PassThrough() as unknown as NodeJS.WriteStream,
        stdin: input, exitOnCtrlC: false, interactive: true, patchConsole: false,
      });
      await flushFrames();
      input.write('hello');
      await flushFrames();
      input.write(ENTER);
      await flushFrames();
      let buffer = await updateTerminal();
      expect(statusRows(buffer)).toHaveLength(1);
      expect(countOccurrences(buffer, UI.interruptHint)).toBe(1);
      const submission = conversation.submitCalls[0];
      const events: StreamEvent[] = [
        { type: 'tool_use', data: { id: 'short-read', tool: 'Read', input: { file_path: 'a.ts' } } },
        { type: 'tool_use', data: { id: 'long-read', tool: 'Read\x1b[2J\n', input: { file_path: `日本語\n${'very-long-path/'.repeat(30)}END_OF_PATH` } } },
        { type: 'tool_result', data: { id: 'long-read', content: 'PRIVATE_RESULT', isError: false } },
        { type: 'thinking', data: { thinking: 'PRIVATE_THOUGHT' } },
      ];
      for (const event of events) {
        emit(submission, event);
        vi.advanceTimersByTime(1_000);
        await flushFrames();
        buffer = await updateTerminal();
        expect(statusRows(buffer)).toHaveLength(1);
        expect(countOccurrences(buffer, UI.interruptHint)).toBe(1);
        expect(countOccurrences(buffer, '│ ❯')).toBe(1);
        expect(statusRows(buffer)[0]).toContain(UI.interruptHint);
        if (event.type === 'tool_use') {
          expect(statusRows(buffer)[0]).toMatch(/^\S Read\S* \d+s /u);
          const row = statusRows(buffer)[0]!;
          expect(row.indexOf(UI.interruptHint)).toBeLessThan(row.indexOf(event.data.id === 'short-read' ? 'a.ts' : '日本語'));
          expect(row).toContain(event.data.id === 'short-read' ? 'a.ts' : '日本語');
          if (event.data.id === 'long-read') expect(row).toMatch(/…$/);
        }
        if (event.type === 'tool_result') {
          expect(statusRows(buffer)[0]).toContain(`Read 3s ${UI.interruptHint} a.ts`);
          expect(statusRows(buffer)[0]).not.toContain('日本語');
          expect(buffer).toContain('PRIVATE_RESULT');
        }
        expect(stringWidth(statusRows(buffer)[0]!)).toBeLessThanOrEqual(48);
        expect(statusRows(buffer)[0]).not.toContain('PRIVATE_RESULT');
        expect(statusRows(buffer)[0]).not.toContain('PRIVATE_THOUGHT');
        expect(buffer).not.toContain('END_OF_PATH');
        expect(countOccurrences(buffer, 'PRIVATE_THOUGHT')).toBe(event.type === 'thinking' ? 1 : 0);
      }
      submission!.onAssistantChunk('earlier line\nCURRENT_TAIL');
      await flushFrames();
      buffer = await updateTerminal();
      expect(statusRows(buffer)).toHaveLength(1);
      expect(statusRows(buffer)[0]).toContain(UI.responding);
      conversation.resolveWith({ kind: 'assistant_response', content: 'confirmed reply' });
      await flushFrames();
      buffer = await updateTerminal();
      expect(buffer).toContain('confirmed reply');
      expect(buffer).toContain('older shell history');
      expect(countOccurrences(buffer, '◇ PRIVATE_THOUGHT')).toBe(1);
      expect(buffer.indexOf('◇ PRIVATE_THOUGHT')).toBeLessThan(buffer.indexOf('confirmed reply'));
      expect(statusRows(buffer)).toEqual([]);
      for (const forbidden of [UI.interruptHint, UI.extendedThinking, 'CURRENT_TAIL', 'very-long-path/']) {
        expect(buffer).not.toContain(forbidden);
      }
      expect(stdout.frames.join('')).not.toContain('\x1b[2J');
    } finally {
      app?.unmount();
      await app?.waitUntilExit();
      app?.cleanup();
      terminal.dispose();
      vi.useRealTimers();
    }
  });

  it('should omit the input summary when only an ellipsis fits the status row', async () => {
    const columns = 30;
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const stdout = new ResizableOutput(columns, 14);
    const input = createTestInput();
    const terminal = new Terminal({ allowProposedApi: true, cols: columns, rows: 14, convertEol: true });
    let app: ReturnType<typeof renderInk> | undefined;
    let processed = 0;
    async function updateTerminal(): Promise<string> {
      await app!.waitUntilRenderFlush();
      await writeTerminalFrames(terminal, stdout.frames.slice(processed));
      processed = stdout.frames.length;
      return getTerminalText(terminal);
    }
    try {
      app = renderInk(<ConversationView
        ui={UI} lang="en" conversation={conversation} userMessageColors={FALLBACK_USER_MESSAGE_COLORS}
        initialEntries={[]} submitMode="chat" autoSubmit={false} initialHistory={[]}
        initialDraft={undefined} initialQueue={[]} residentSession={false}
        modelLabel={() => MODEL_LABEL} onExit={() => undefined}
      />, {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stderr: new PassThrough() as unknown as NodeJS.WriteStream,
        stdin: input, exitOnCtrlC: false, interactive: true, patchConsole: false,
      });
      await flushFrames();
      input.write('hello');
      await flushFrames();
      input.write(ENTER);
      await flushFrames();
      const submission = conversation.submitCalls[0];
      emit(submission, { type: 'tool_use', data: { id: 'read', tool: 'Read', input: { file_path: 'a.ts' } } });
      await flushFrames();

      const row = statusRows(await updateTerminal())[0];
      expect(row).toContain('Read');
      expect(row).toContain(UI.interruptHint);
      expect(row).not.toContain('a.ts');
      expect(row).not.toContain('…');
    } finally {
      app?.unmount();
      await app?.waitUntilExit();
      app?.cleanup();
      terminal.dispose();
    }
  });

  it.each(['en', 'ja'] as const)('should render the resolved activity labels through the runner in %s', async (lang) => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setInterval', 'clearInterval'] });
    const terminal = installProcessPseudoTerminal(24);
    terminal.stdout.resize(60);
    const screen = new Terminal({ allowProposedApi: true, cols: 60, rows: 24, convertEol: true });
    let processed = 0;
    async function currentStatus(): Promise<string> {
      await writeTerminalFrames(screen, terminal.stdout.frames.slice(processed));
      processed = terminal.stdout.frames.length;
      const rows = statusRows(getTerminalText(screen));
      expect(rows).toHaveLength(1);
      expect(stringWidth(rows[0]!)).toBeLessThanOrEqual(terminal.stdout.columns);
      return rows[0]!;
    }
    async function resize(columns: number): Promise<void> {
      const offset = terminal.stdout.frames.length;
      screen.resize(columns, 24);
      terminal.stdout.resize(columns);
      await waitForOutput(terminal.stdout, () => terminal.stdout.frames.slice(offset).join('').includes('╰'), 'resized localized activity');
    }
    async function expectNarrowActivity(label: string, elapsed: string): Promise<void> {
      const row = await currentStatus();
      expect(row.slice(2).startsWith(label[0]!)).toBe(true);
      expect(row).toContain(` ${elapsed} `);
      expect(row).toContain('Esc');
    }
    const cwd = mkdtempSync(join(tmpdir(), 'takt-activity-labels-'));
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const run = runTuiConversation({
      cwd, lang, conversation, getProvider: () => 'mock', initialEntries: [], submitMode: 'chat', autoSubmit: false,
      modelLabel: () => MODEL_LABEL, chooseAction: async () => null, continuePrompt: 'continue',
    });
    void run.catch(() => undefined);
    try {
      await Promise.race([
        run.then(() => { throw new Error('runner ended before accepting input'); }),
        waitForOutput(terminal.stdout, (value) => value.includes(getLabel('tui.ui.placeholder', lang)), 'localized prompt'),
      ]);
      terminal.stdin.write('hello');
      await flushFrames();
      terminal.stdin.write(ENTER);
      await flushFrames();
      const thinking = getLabel('tui.ui.thinking', lang);
      const hint = getLabel('tui.ui.interruptHint', lang);
      const compactHint = getLabel('tui.ui.interruptHintCompact', lang);
      expect(await currentStatus()).toContain(`${thinking} 0s ${hint}`);
      const fullWidth = stringWidth(`⠋ ${thinking} 0s ${hint}`);
      for (const columns of [fullWidth, fullWidth - 1, 32]) {
        const offset = terminal.stdout.frames.length;
        const expected = `${thinking} 0s ${columns < fullWidth ? compactHint : hint}`;
        screen.resize(columns, 24);
        terminal.stdout.resize(columns);
        await waitForOutput(terminal.stdout, () => stripAnsi(terminal.stdout.frames.slice(offset).join(''))
          .includes(expected), 'localized resized activity');
        expect(await currentStatus()).toContain(expected);
      }
      for (const columns of [17, 14]) {
        await resize(columns);
        await expectNarrowActivity(thinking, '0s');
      }
      await resize(60);
      expect(await currentStatus()).toContain(`${thinking} 0s ${hint}`);
      await resize(14);
      for (const [advance, elapsed] of [[58_000, '58s'], [4_000, '1m02s']] as const) {
        vi.advanceTimersByTime(advance);
        await flushFrames();
        await expectNarrowActivity(thinking, elapsed);
        if (elapsed === '58s') {
          await resize(32);
          expect(await currentStatus()).toContain(`${thinking} ${elapsed} ${lang === 'en' ? compactHint : hint}`);
          await resize(14);
          await expectNarrowActivity(thinking, elapsed);
        }
      }
      await resize(32);
      expect(await currentStatus()).toContain(`${thinking} 1m02s ${lang === 'en' ? compactHint : hint}`);
      const wideOffset = terminal.stdout.frames.length;
      screen.resize(60, 24);
      terminal.stdout.resize(60);
      await waitForOutput(terminal.stdout, () => stripAnsi(terminal.stdout.frames.slice(wideOffset).join(''))
        .includes(`${thinking} 1m02s ${hint}`), 'wide localized activity');
      expect(await currentStatus()).toContain(`${thinking} 1m02s ${hint}`);
      const offset = terminal.stdout.frames.length;
      emit(conversation.submitCalls[0], { type: 'thinking', data: { thinking: 'PRIVATE_THOUGHT' } });
      await flushFrames();
      expect(stripAnsi(terminal.stdout.frames.slice(offset).join(''))).toContain(getLabel('tui.ui.extendedThinking', lang));
      expect(await currentStatus()).toContain(`${getLabel('tui.ui.extendedThinking', lang)} 1m02s ${hint}`);
      expect(await currentStatus()).not.toContain('PRIVATE_THOUGHT');
      await resize(14);
      await expectNarrowActivity(getLabel('tui.ui.extendedThinking', lang), '1m02s');
      await resize(60);
      expect(await currentStatus()).toContain(`${getLabel('tui.ui.extendedThinking', lang)} 1m02s ${hint}`);
      for (const [tool, truncatedName] of [['takt_takt_list_tasks', 'takt_takt_l…'], ['takt_takt_get_run', 'takt_takt_g…']] as const) {
        emit(conversation.submitCalls[0], { type: 'tool_use', data: { id: tool, tool, input: {} } });
        await flushFrames();
        expect(await currentStatus()).toContain(`${tool} 1m02s ${hint}`);
        const narrowOffset = terminal.stdout.frames.length;
        screen.resize(32, 24);
        terminal.stdout.resize(32);
        await waitForOutput(terminal.stdout, () => stripAnsi(terminal.stdout.frames.slice(narrowOffset).join(''))
          .includes(`1m02s ${compactHint}`), 'narrow localized tool activity');
        const row = await currentStatus();
        expect(row).toContain(`${truncatedName} 1m02s ${compactHint}`);
        const restoredOffset = terminal.stdout.frames.length;
        screen.resize(60, 24);
        terminal.stdout.resize(60);
        await waitForOutput(terminal.stdout, () => stripAnsi(terminal.stdout.frames.slice(restoredOffset).join(''))
          .includes(`${tool} 1m02s ${hint}`), 'restored localized tool activity');
        expect(await currentStatus()).toContain(`${tool} 1m02s ${hint}`);
      }
      const submission = conversation.submitCalls[0]!;
      emit(submission, { type: 'tool_use', data: { id: 'read', tool: 'Read', input: { file_path: 'a.ts' } } });
      await flushFrames();
      emit(submission, { type: 'tool_result', data: { completedToolIds: ['read', 'takt_takt_list_tasks', 'takt_takt_get_run'], content: 'done', isError: false } });
      await flushFrames();
      expect(await currentStatus()).toContain(`${thinking} 1m02s ${hint}`);
      await resize(14);
      await expectNarrowActivity(thinking, '1m02s');
      await resize(60);
      expect(await currentStatus()).toContain(`${thinking} 1m02s ${hint}`);
      const responseOffset = terminal.stdout.frames.length;
      conversation.submitCalls[0]!.onAssistantChunk('visible response');
      await flushFrames();
      expect(stripAnsi(terminal.stdout.frames.slice(responseOffset).join(''))).toContain(getLabel('tui.ui.responding', lang));
      expect(await currentStatus()).toContain('visible response');
      await resize(14);
      await expectNarrowActivity(getLabel('tui.ui.responding', lang), '1m02s');
      await resize(60);
      expect(await currentStatus()).toContain(`${getLabel('tui.ui.responding', lang)} 1m02s ${hint}`);
      expect(await currentStatus()).toContain('visible response');
      expect(await currentStatus()).not.toContain('PRIVATE_THOUGHT');
      expect(countOccurrences(getTerminalText(screen).replace(/\s/gu, ''), '◇PRIVATE_THOUGHT')).toBe(1);
      conversation.resolveWith({ kind: 'assistant_response', content: 'confirmed' });
      await flushFrames();
      terminal.stdin.write('next');
      await flushFrames();
      terminal.stdin.write(ENTER);
      await flushFrames();
      expect(await currentStatus()).toContain(`${thinking} 0s ${hint}`);
      await resize(14);
      await expectNarrowActivity(thinking, '0s');
      const interruptedSubmission = conversation.submitCalls[1]!;
      expect(interruptedSubmission.abortSignal.aborted).toBe(false);
      terminal.stdin.write(ESC);
      await flushFrames();
      await writeTerminalFrames(screen, terminal.stdout.frames.slice(processed));
      processed = terminal.stdout.frames.length;
      expect(statusRows(getTerminalText(screen))).toEqual([]);
      expect(interruptedSubmission.abortSignal.aborted).toBe(true);
      conversation.resolveWith({ kind: 'assistant_response', content: 'late response' });
      terminal.stdin.write(CTRL_D);
      await run;
    } finally {
      if (conversation.submitCalls.length > 0) conversation.resolveWith({ kind: 'assistant_response', content: 'cleanup' });
      terminal.stdin.write(CTRL_D);
      await run.catch(() => undefined);
      terminal.restore();
      screen.dispose();
      vi.useRealTimers();
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe('ConversationView tool history', () => {
  const CTRL_O = '\x0f';
  const PAGE_UP = '\x1b[5~';
  const PAGE_DOWN = '\x1b[6~';

  it.each(['ja', 'en'] as const)('should show Ctrl+O guidance and toggle history with that key in %s', async (lang) => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn(), { lang });
    try {
      const input = await begin(app, conversation);
      emit(input, { type: 'tool_use', data: { id: 'guidance', tool: 'Bash', input: { command: 'printf ready' } } });
      emit(input, { type: 'tool_result', data: { id: 'guidance', content: 'ready', isError: false } });
      await flushFrames();
      const hint = () => stripAnsi(app.lastFrame() ?? '').split('\n').find((row) => /Tools:|ツール履歴:/u.test(row));
      expect(hint()).toContain('Ctrl+O');
      expect(hint()).toContain(lang === 'ja' ? '展開' : 'expand');
      await press(app, CTRL_O);
      expect(hint()).toContain('Ctrl+O');
      expect(hint()).toContain(lang === 'ja' ? '折りたたみ' : 'collapse');
      await press(app, CTRL_O);
      expect(hint()).toContain(lang === 'ja' ? '展開' : 'expand');
    } finally { app.unmount(); }
  });

  it.each(['ja', 'en'] as const)('should retain continuation and end states in one row at 32 columns with real %s labels', (lang) => {
    const labels = {
      compact: getLabel('tui.ui.toolHistoryCompact', lang),
      expanded: getLabel('tui.ui.toolHistoryExpanded', lang),
      more: getLabel('tui.ui.toolHistoryMore', lang),
      end: getLabel('tui.ui.toolHistoryEnd', lang),
      completion: getLabel('tui.ui.toolHistoryCompletion', lang),
      running: getLabel('tui.ui.toolHistoryRunning', lang),
    };
    const compact = createToolActivityViewState();
    for (const state of [compact, toggleToolActivityView(compact)]) {
      const frames = [true, false].map((hasMore) => {
        const page = { rows: ['safe result'], heads: [], next: state.position, hasMore };
        const frame = stripAnsi(renderToString(<ToolActivityView page={page} state={state} labels={labels} height={2} />, { columns: 32 }));
        const rows = frame.split('\n');
        expect(rows).toHaveLength(2);
        expect(rows[0]).toBe('  safe result');
        expect(rows[1]).toContain(hasMore ? labels.more : labels.end);
        expect(stringWidth(rows[1]!)).toBeLessThanOrEqual(32);
        return frame;
      });
      expect(frames[0]).not.toBe(frames[1]);
    }
  });

  it('should reflow live compact output at 64, 32 and 64 columns while retaining the Japanese draft cursor', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const stdout = new ResizableOutput(64, 36);
    const stdin = createTestInput();
    const terminal = new Terminal({ allowProposedApi: true, cols: 64, rows: 36, convertEol: true });
    const draft = '日本語下書き';
    let app: ReturnType<typeof renderInk> | undefined;
    let processed = 0;
    try {
      app = renderInk(<ConversationView
        ui={UI} lang="en" conversation={conversation} userMessageColors={FALLBACK_USER_MESSAGE_COLORS}
        initialEntries={INITIAL_ENTRIES} submitMode="chat" autoSubmit={false} initialHistory={[]}
        initialDraft={undefined} initialQueue={[]} residentSession={false} modelLabel={() => MODEL_LABEL} onExit={() => undefined}
      />, { stdout: stdout as unknown as NodeJS.WriteStream, stderr: new PassThrough() as unknown as NodeJS.WriteStream,
        stdin, exitOnCtrlC: false, interactive: true, patchConsole: false });
      await waitForOutput(stdout, (value) => value.includes('seeded task'), 'initial transcript');
      stdin.write('inspect tools');
      await flushFrames();
      stdin.write(ENTER);
      await vi.waitFor(() => expect(conversation.submitCalls).toHaveLength(1));
      const input = conversation.submitCalls[0]!;
      emit(input, { type: 'tool_use', data: { id: 'wrapped', tool: 'Bash', input: { command: 'printf ready' } } });
      emit(input, { type: 'tool_output', data: { id: 'wrapped', tool: 'Bash', output: 'x'.repeat(97) + '\n' } });
      stdin.write(`\x1b[200~${draft}\x1b[201~`);
      await flushFrames();
      stdin.write(ARROW_LEFT);
      await flushFrames();
      for (const columns of [64, 32, 64]) {
        terminal.resize(columns, 36);
        const start = stdout.frames.length;
        stdout.resize(columns, 36);
        await waitForOutput(stdout, () => stdout.frames.length > start, 'resized compact history frame');
        await app.waitUntilRenderFlush();
        await writeTerminalFrames(terminal, stdout.frames.slice(processed));
        processed = stdout.frames.length;
        const screen = getVisibleTerminalText(terminal, 36);
        // Output rows are indented under the tool marker, so each holds two columns fewer.
        const results = screen.split('\n').filter((row) => /^ {2}x+$/u.test(row.trimEnd())).map((row) => row.trim());
        expect(results, screen).toHaveLength(columns === 32 ? 3 : 2);
        expect(results.join('')).toHaveLength(columns === 32 ? 90 : 97);
        for (const row of results) expect(stringWidth(row)).toBeLessThanOrEqual(columns);
        expect(screen.includes(getLabel('tui.ui.toolHistoryMore', 'en'))).toBe(columns === 32);
        const active = terminal.buffer.active;
        const line = active.getLine(active.baseY + active.cursorY)?.translateToString(true) ?? '';
        const layout = layoutPromptRows(draft, draft.length - 1, resolvePromptContentWidth(columns, 1));
        expect(line).toContain(`❯ ${layout.rows[layout.cursorRow] ?? ''}`);
        expect(active.cursorX).toBe(line.indexOf('❯ ') + 2 + stringWidth((layout.rows[layout.cursorRow] ?? '').slice(0, layout.cursorColumn)));
        expect(input.abortSignal?.aborted).toBe(false);
      }
      expect(conversation.submitCalls).toHaveLength(1);
    } finally {
      app?.unmount();
      await app?.waitUntilExit();
      app?.cleanup();
      terminal.dispose();
    }
  });

  async function begin(app: ReturnType<typeof render>, conversation: ScriptedConversation): Promise<TuiSubmitInput> {
    await flushFrames();
    app.stdin.write('inspect tools');
    await flushFrames();
    app.stdin.write(ENTER);
    await flushFrames();
    const input = conversation.submitCalls[0];
    if (input === undefined) throw new Error('The view did not start a submission.');
    return input;
  }

  function emit(input: TuiSubmitInput, event: StreamEvent): void {
    if (input.onStreamEvent === undefined) throw new Error('The submission has no stream sink.');
    input.onStreamEvent(event);
  }

  async function press(app: ReturnType<typeof render>, key: string): Promise<string> {
    app.stdin.write(key);
    await flushFrames();
    return stripAnsi(app.lastFrame() ?? '');
  }

  function assertSafeFrames(frames: readonly string[], forbidden: readonly string[]): void {
    expect(frames.length).toBeGreaterThan(0);
    for (const frame of frames) {
      for (const line of stripAnsi(frame).split('\n')) {
        for (const value of forbidden) expect(line).not.toContain(value);
      }
      for (const sequence of ['\x1b[2J', '\x1b]52;', '\x07']) expect(frame).not.toContain(sequence);
    }
  }

  it.each(['chat', 'summarize'] as const)('should display provider tool completion through the real %s conversation', async (submitMode) => {
    let stream: StreamCallback | undefined;
    let finish: (() => void) | undefined;
    const completion = new Promise<void>((resolve) => { finish = resolve; });
    const call = vi.fn<ProviderAgent['call']>().mockImplementation(async (_prompt, options) => {
      stream = options.onStream;
      await completion;
      return { persona: 'interactive', status: 'done', content: 'final provider answer', timestamp: new Date() };
    });
    const store = createSessionImageAttachmentStore('/repo');
    const conversation = createTuiConversation({
      cwd: '/repo',
      plan: {
        ctx: {
          provider: makeProvider({ setup: () => ({ call }) }),
          providerType: 'mock', model: 'mock-model', lang: 'en', personaName: 'interactive', sessionId: undefined,
        },
        strategy: {
          systemPrompt: 'system', formalSpec: false, modelCheckTimeoutSeconds: 300,
          allowedTools: [], transformPrompt: (message: string) => message, introMessage: 'Interactive mode',
        },
      },
      attachmentStore: store,
      persistSession: false,
    });
    const app = renderConversation(conversation, submitMode, vi.fn());
    let now = 1000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      await flushFrames();
      await press(app, 'inspect provider');
      await press(app, ENTER);
      await vi.waitFor(() => expect(stream).toBeTypeOf('function'));
      stream!({ type: 'tool_use', data: { id: 'provider-tool', tool: 'Bash', input: { command: 'printf ready' } } });
      await flushFrames();
      expect(app.lastFrame()).toContain(`◆ Bash Ran printf ready … ${getLabel('tui.ui.toolHistoryRunning', 'en')}`);
      expect(app.lastFrame()).not.toContain('@1000');
      now = 1250;
      stream!({ type: 'tool_result', data: { id: 'provider-tool', content: 'provider-result-ready', isError: false } });
      await flushFrames();
      const frame = stripAnsi(app.lastFrame() ?? '');
      expect(frame).toContain('◆ Bash Ran printf ready ✓ 250 ms');
      expect(frame).toContain('provider-result-ready');
      expect(frame).not.toContain('@1000');
      expect(frame).not.toContain('@1250');
      const expanded = await press(app, CTRL_O);
      expect(expanded.split('\n').map((row) => row.trim())).toContain('◆ ✓ Bash Ran');
      expect(expanded).toContain('printf ready');
      expect(expanded).toContain('provider-result-ready');
      expect(expanded).toContain('@1000');
      expect(expanded).toContain('@1250');
    } finally {
      clock.mockRestore();
      app.unmount();
      finish!();
      await flushFrames();
      cleanupImageAttachmentStore(store);
    }
  });

  it('should expand five grouped reads into their individual targets and results', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    try {
      const input = await begin(app, conversation);
      const start = app.frames.length;
      for (let index = 0; index < 5; index += 1) {
        emit(input, { type: 'tool_use', data: { id: `read-${index}`, tool: 'Read', input: { file_path: `source-${index}.ts secret123\x1b[2J`, api_key: 'secret123' } } });
        emit(input, { type: 'tool_result', data: { id: `read-${index}`, content: `read-result-${index} secret123`, isError: false } });
      }
      emit(input, { type: 'tool_use', data: { id: 'search', tool: 'Grep', input: { pattern: 'needle.*' } } });
      await flushFrames();
      for (let index = 0; index < 5; index += 1) {
        expect(countOccurrences(app.lastFrame() ?? '', `source-${index}.ts`)).toBe(1);
        expect(countOccurrences(app.lastFrame() ?? '', `read-result-${index}`)).toBe(1);
      }
      expect(app.lastFrame()).toContain('needle.*');
      const expanded = [await press(app, CTRL_O)];
      for (let page = 0; page < 12; page += 1) expanded.push(await press(app, PAGE_DOWN));
      for (let index = 0; index < 5; index += 1) {
        expect(expanded.join('\n')).toContain(`source-${index}.ts`);
        expect(expanded.join('\n')).toContain(`read-result-${index}`);
      }
      const compact = await press(app, CTRL_O);
      for (let index = 0; index < 5; index += 1) expect(countOccurrences(compact, `read-result-${index}`)).toBe(1);
      assertSafeFrames(app.frames.slice(start), ['secret123']);
    } finally {
      app.unmount();
    }
  });

  it('should read bounded result pages forward and backward without printing the whole result', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    const lines = Array.from({ length: 65 }, (_, index) => `result-row-${String(index).padStart(3, '0')}`);
    try {
      const input = await begin(app, conversation);
      emit(input, { type: 'tool_use', data: { id: 'long', tool: 'Bash', input: { command: 'long command' } } });
      emit(input, { type: 'tool_result', data: { id: 'long', content: lines.join('\n'), isError: false } });
      await flushFrames();
      const compact = stripAnsi(app.lastFrame() ?? '');
      const compactRows = compact.match(/result-row-\d{3}/gu) ?? [];
      expect(compactRows.length).toBeGreaterThanOrEqual(1);
      expect(compactRows.length).toBeLessThanOrEqual(3);
      expect(compact).toMatch(/more|omitt|truncat|…/iu);
      const pages = [await press(app, CTRL_O)];
      expect(pages[0]).toContain(lines[0]);
      for (let page = 0; page < 80 && !pages.at(-1)!.includes(lines.at(-1)!); page += 1) {
        pages.push(await press(app, PAGE_DOWN));
      }
      for (const line of lines) expect(pages.join('\n')).toContain(line);
      for (const frame of pages) expect(frame.match(/result-row-\d{3}/gu)?.length ?? 0).toBeLessThan(lines.length);
      for (let page = 1; page < pages.length; page += 1) await press(app, PAGE_UP);
      expect(app.lastFrame()).toContain(lines[0]);
      expect(conversation.submitCalls).toHaveLength(1);
    } finally {
      app.unmount();
    }
  });

  it('should preserve a Japanese draft insertion point and interrupt a running tool after browsing history', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn(), { initialHistory: ['previous question'] });
    try {
      const input = await begin(app, conversation);
      emit(input, { type: 'tool_use', data: { id: 'done', tool: 'Bash', input: { command: 'read log' } } });
      emit(input, { type: 'tool_result', data: { id: 'done', content: Array<string>(45).fill('log result').join('\n'), isError: false } });
      emit(input, { type: 'tool_use', data: { id: 'running', tool: 'Grep', input: { pattern: 'still-running' } } });
      await press(app, '\x1b[200~日本語下書き\x1b[201~');
      await press(app, ARROW_LEFT);
      await press(app, ARROW_LEFT);
      for (const key of [CTRL_O, PAGE_DOWN, PAGE_UP, CTRL_O]) {
        const frame = await press(app, key);
        expect(frame).toContain('日本語下書き');
        expect(statusRows(frame).join('\n')).toContain('still-running');
        expect(input.abortSignal?.aborted).toBe(false);
      }
      expect(await press(app, '確定')).toContain('日本語下確定書き');
      await press(app, ESC);
      expect(input.abortSignal?.aborted).toBe(true);
      await press(app, ENTER);
      expect(conversation.submitCalls[1]?.text).toBe('日本語下確定書き');
    } finally {
      app.unmount();
    }
  });

  it('should keep slash completion selection while toggling and paging tool history', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    try {
      const input = await begin(app, conversation);
      emit(input, { type: 'tool_use', data: { id: 'tool', tool: 'Read', input: { file_path: 'completion.ts' } } });
      emit(input, { type: 'tool_result', data: { id: 'tool', content: 'completion-result', isError: false } });
      await press(app, '/');
      await press(app, ARROW_DOWN);
      const before = stripAnsi(app.lastFrame() ?? '');
      const selected = before.split('\n').find((line) => /^\s*❯ \/\S+/u.test(line));
      expect(selected).toBeDefined();
      for (const key of [CTRL_O, PAGE_DOWN, PAGE_UP, CTRL_O]) await press(app, key);
      expect(stripAnsi(app.lastFrame() ?? '').split('\n')).toContain(selected);
      const command = selected!.trim().split(/\s+/u)[1]!;
      expect(await press(app, TAB)).toContain(`❯ ${command}`);
      expect(conversation.submitCalls).toHaveLength(1);
      expect(input.abortSignal?.aborted).toBe(false);
    } finally {
      app.unmount();
    }
  });

  it('should keep response text separate from tool results and keep the reasoning out of the status row', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    try {
      const input = await begin(app, conversation);
      emit(input, { type: 'tool_use', data: { id: 'read', tool: 'Read', input: { file_path: 'answer.ts' } } });
      emit(input, { type: 'tool_result', data: { id: 'read', content: 'separate-tool-result', isError: false } });
      emit(input, { type: 'thinking', data: { thinking: 'REASONING_BODY' } });
      await flushFrames();
      expect(statusRows(app.lastFrame() ?? '').join('\n')).toContain(UI.extendedThinking);
      expect(statusRows(app.lastFrame() ?? '').join('\n')).not.toContain('REASONING_BODY');
      input.onAssistantChunk('Read imaginary.ts is response prose');
      await flushFrames();
      expect(app.lastFrame()).toContain('separate-tool-result');
      await press(app, CTRL_O);
      conversation.resolveWith({ kind: 'assistant_response', content: 'Read imaginary.ts is response prose' });
      await flushFrames();
      const frame = stripAnsi(app.lastFrame() ?? '');
      expect(frame).toContain('separate-tool-result');
      expect(frame).toContain('Read imaginary.ts is response prose');
      expect(countOccurrences(frame, 'imaginary.ts')).toBe(1);
      expect(countOccurrences(frame, '◇ REASONING_BODY')).toBe(1);
      expect(frame.indexOf('separate-tool-result')).toBeLessThan(frame.indexOf('◇ REASONING_BODY'));
      expect(frame.indexOf('◇ REASONING_BODY')).toBeLessThan(frame.indexOf('Read imaginary.ts is response prose'));
    } finally {
      app.unmount();
    }
  });

  it('should redact selected structured results in compact and expanded history', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    try {
      const input = await begin(app, conversation);
      const start = app.frames.length;
      emit(input, { type: 'tool_use', data: { id: 'safe', tool: 'Bash', input: { command: 'printf ready secret123\x1b[2J', api_key: 'secret123' } } });
      emit(input, { type: 'tool_result', data: { id: 'safe', content: '{"stdout":"ready secret123","token":"secret123"}', isError: false } });
      await flushFrames();
      for (const frame of [stripAnsi(app.lastFrame() ?? ''), await press(app, CTRL_O)]) {
        expect(frame).toContain('ready');
        expect(frame).toContain('[REDACTED]');
      }
      assertSafeFrames(app.frames.slice(start), ['secret123', '{"stdout"', '"token"']);
    } finally {
      app.unmount();
    }
  });

  it.each([
    '{"private_blob":{"text":"do-not-display"}}',
    '[{"text":"do-not-display"}]',
    '{"stdout":"do-not-display',
  ])('should omit unselected structured results in compact and expanded history: %s', async (content) => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    try {
      const input = await begin(app, conversation);
      const start = app.frames.length;
      emit(input, { type: 'tool_use', data: { id: 'unknown', tool: 'Read', input: { file_path: 'safe.ts' } } });
      emit(input, { type: 'tool_result', data: { id: 'unknown', content, isError: false } });
      await flushFrames();
      for (const frame of [stripAnsi(app.lastFrame() ?? ''), await press(app, CTRL_O)]) {
        expect(frame).toContain('safe.ts');
        expect(frame).toContain('structured output omitted');
      }
      assertSafeFrames(app.frames.slice(start), ['do-not-display', 'private_blob', '{"stdout"', '[{"text"']);
    } finally {
      app.unmount();
    }
  });

  it('should sanitize split streaming output during repeated expansion without completing the tool', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    try {
      const input = await begin(app, conversation);
      const start = app.frames.length;
      emit(input, { type: 'tool_use', data: { id: 'stream', tool: 'Bash', input: { command: 'printf progress', api_key: 'secret123' } } });
      for (const output of ['progress-ready\napi_key=sec', 'ret123\n', '\x1b]', '52;c;PRIVATE_CLIPBOARD\x07', 'stream-tail\n']) {
        emit(input, { type: 'tool_output', data: { id: 'stream', tool: 'Bash', output } });
        for (const key of [CTRL_O, PAGE_DOWN, PAGE_UP, CTRL_O]) await press(app, key);
        assertSafeFrames(app.frames.slice(start), ['secret123', 'api_key=sec', 'ret123', 'PRIVATE_CLIPBOARD']);
        expect(statusRows(app.lastFrame() ?? '').join('\n')).toContain('printf progress');
        expect(input.abortSignal?.aborted).toBe(false);
      }
      emit(input, { type: 'tool_result', data: { id: 'stream', content: 'progress-ready\napi_key=secret123\nstream-tail', isError: false } });
      await flushFrames();
      expect(app.lastFrame()).toContain('progress-ready');
      expect(app.lastFrame()).toContain('[REDACTED]');
      assertSafeFrames(app.frames.slice(start), ['secret123', 'api_key=sec', 'ret123', 'PRIVATE_CLIPBOARD']);
    } finally {
      app.unmount();
    }
  });

  it('should commit completed tool entries once in arrival order before the reply and next submission', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    try {
      const first = await begin(app, conversation);
      for (const id of ['first', 'second']) {
        emit(first, { type: 'tool_use', data: { id, tool: 'Read', input: { file_path: `${id}.ts` } } });
        emit(first, { type: 'tool_result', data: { id, content: `${id}-result`, isError: false } });
      }
      await flushFrames();
      expect(countOccurrences(app.lastFrame() ?? '', 'first-result')).toBe(1);
      expect(countOccurrences(app.lastFrame() ?? '', 'second-result')).toBe(1);
      conversation.resolveWith({ kind: 'assistant_response', content: 'read complete' });
      await flushFrames();
      const completed = app.lastFrame() ?? '';
      expect(countOccurrences(completed, 'first-result')).toBe(1);
      expect(countOccurrences(completed, 'second-result')).toBe(1);
      expect(completed.indexOf('first-result')).toBeLessThan(completed.indexOf('second-result'));
      expect(completed.indexOf('second-result')).toBeLessThan(completed.indexOf('read complete'));

      await press(app, 'next question');
      const frame = await press(app, ENTER);
      expect(countOccurrences(frame, 'first-result')).toBe(1);
      expect(countOccurrences(frame, 'second-result')).toBe(1);
      expect(frame.indexOf('second-result')).toBeLessThan(frame.indexOf('next question'));
    } finally {
      app.unmount();
    }
  });

  it('should keep the previous turn tool history in the transcript and ignore the old stream sink on the next submission', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    try {
      const first = await begin(app, conversation);
      emit(first, { type: 'tool_use', data: { id: 'old', tool: 'Read', input: { file_path: 'old-turn.ts' } } });
      emit(first, { type: 'tool_result', data: { id: 'old', content: 'old-turn-result', isError: false } });
      conversation.resolveWith({ kind: 'assistant_response', content: 'committed first answer' });
      await flushFrames();
      expect(app.lastFrame()).toContain('old-turn-result');
      await press(app, 'next question');
      await press(app, ENTER);
      const second = conversation.submitCalls[1]!;
      emit(second, { type: 'tool_use', data: { id: 'new', tool: 'Edit', input: { file_path: 'new-turn.ts' } } });
      emit(second, { type: 'tool_result', data: { id: 'new', content: 'new-turn-result', isError: false } });
      emit(first, { type: 'tool_use', data: { id: 'late', tool: 'Read', input: { file_path: 'late-old-turn.ts' } } });
      emit(first, { type: 'tool_result', data: { id: 'old', content: 'late-old-result', isError: true } });
      await flushFrames();
      const frame = await press(app, CTRL_O);
      expect(frame).toContain('new-turn-result');
      expect(frame).toContain('committed first answer');
      expect(countOccurrences(frame, 'old-turn.ts')).toBe(1);
      expect(countOccurrences(frame, 'old-turn-result')).toBe(1);
      expect(frame.indexOf('old-turn-result')).toBeLessThan(frame.indexOf('next question'));
      assertSafeFrames([frame], ['late-old-turn.ts', 'late-old-result']);
    } finally {
      app.unmount();
    }
  });

  it('should keep the previous turn tool history before a local command line in the transcript', async () => {
    const conversation = createScriptedConversation(
      new Map<string, TuiLocalCommand>([['/accept', { kind: 'notice', message: 'No assistant response found.' }]]),
      NO_ORDER_COMMANDS,
    );
    const app = renderConversation(conversation, 'chat', vi.fn());
    try {
      const first = await begin(app, conversation);
      emit(first, { type: 'tool_use', data: { id: 'old', tool: 'Read', input: { file_path: 'old-turn.ts' } } });
      emit(first, { type: 'tool_result', data: { id: 'old', content: 'old-turn-result', isError: false } });
      conversation.resolveWith({ kind: 'assistant_response', content: 'committed first answer' });
      await flushFrames();
      await press(app, '/accept');
      await press(app, ENTER);
      await press(app, 'next question');
      const frame = await press(app, ENTER);
      expect(countOccurrences(frame, 'old-turn-result')).toBe(1);
      expect(frame.indexOf('old-turn-result')).toBeLessThan(frame.indexOf('/accept'));
      expect(frame.indexOf('/accept')).toBeLessThan(frame.indexOf('next question'));
    } finally {
      app.unmount();
    }
  });

  it('should associate reverse completions by call context and keep a failure after a duplicate success', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    try {
      const input = await begin(app, conversation);
      emit(input, { type: 'tool_use', toolActivity: { callId: 'attempt-a' }, data: { id: 'same-id', tool: 'Read', input: { file_path: 'slow-a.ts' } } });
      emit(input, { type: 'tool_use', toolActivity: { callId: 'attempt-b' }, data: { id: 'same-id', tool: 'Edit', input: { file_path: 'fast-b.ts' } } });
      emit(input, { type: 'tool_result', toolActivity: { callId: 'attempt-b' }, data: { id: 'same-id', content: 'fast-b-success', isError: false } });
      await flushFrames();
      expect(statusRows(app.lastFrame() ?? '').join('\n')).toContain('slow-a.ts');
      expect(app.lastFrame()).toContain('fast-b-success');
      emit(input, { type: 'tool_result', toolActivity: { callId: 'attempt-a' }, data: { id: 'same-id', content: 'slow-a-failure', isError: true } });
      await flushFrames();
      const committed = app.lastFrame() ?? '';
      expect(countOccurrences(committed, 'slow-a-failure')).toBe(1);
      expect(countOccurrences(committed, 'fast-b-success')).toBe(1);
      expect(committed.indexOf('fast-b-success')).toBeLessThan(committed.indexOf('slow-a-failure'));
      emit(input, { type: 'tool_result', toolActivity: { callId: 'attempt-a' }, data: { id: 'same-id', content: 'incorrect-success-replacement', isError: false } });
      const frame = await press(app, CTRL_O);
      expect(frame).toContain('slow-a.ts');
      expect(frame).toContain('slow-a-failure');
      expect(frame).toContain('fast-b.ts');
      expect(frame).toContain('fast-b-success');
      expect(frame).toMatch(/✗|failure/u);
      expect(frame).toMatch(/✓|success/u);
      expect(frame).toContain('completion #3');
      expect(frame).toContain('completion #4');
      expect(statusRows(frame).join('\n')).toContain(UI.thinking);
      expect(frame).not.toContain('incorrect-success-replacement');
    } finally {
      app.unmount();
    }
  });

  it('should reflow existing history and preserve the Japanese hardware cursor on the same terminal across resizes', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const stdout = new ResizableOutput(80, 36);
    const stdin = createTestInput();
    const terminal = new Terminal({ allowProposedApi: true, cols: 80, rows: 36, convertEol: true });
    const draft = '日本語下書き';
    const result = `HISTORY_BEFORE_RESIZE\n${'日本語の長い結果 '.repeat(100)}WRAPPED_RESULT_END`;
    let app: ReturnType<typeof renderInk> | undefined;
    let processed = 0;
    const refresh = async (): Promise<string> => {
      await app!.waitUntilRenderFlush();
      await writeTerminalFrames(terminal, stdout.frames.slice(processed));
      processed = stdout.frames.length;
      return getVisibleTerminalText(terminal, stdout.rows);
    };
    const assertCursor = (): void => {
      const active = terminal.buffer.active;
      const line = active.getLine(active.baseY + active.cursorY)?.translateToString(true) ?? '';
      const layout = layoutPromptRows(draft, 4, resolvePromptContentWidth(stdout.columns, 1));
      expect(line).toContain(`❯ ${layout.rows[layout.cursorRow] ?? ''}`);
      expect(active.cursorX).toBe(line.indexOf('❯ ') + 2 + stringWidth((layout.rows[layout.cursorRow] ?? '').slice(0, layout.cursorColumn)));
      expect(active.cursorY).toBeLessThan(stdout.rows);
    };
    try {
      await writeTerminalFrames(terminal, ['SHELL_SCROLLBACK_MARKER\r\n']);
      app = renderInk(<ConversationView
        ui={UI} lang="en" conversation={conversation} userMessageColors={FALLBACK_USER_MESSAGE_COLORS}
        initialEntries={[{ role: 'assistant', content: 'COMMITTED_RESPONSE_MARKER' }]}
        submitMode="chat" autoSubmit={false} initialHistory={[]} initialDraft={undefined}
        initialQueue={[]} residentSession={false} modelLabel={() => MODEL_LABEL} onExit={() => undefined}
      />, {
        stdout: stdout as unknown as NodeJS.WriteStream, stderr: new PassThrough() as unknown as NodeJS.WriteStream,
        stdin, exitOnCtrlC: false, interactive: true, patchConsole: false,
      });
      await waitForOutput(stdout, (value) => value.includes('COMMITTED_RESPONSE_MARKER'), 'committed response');
      stdin.write('inspect tools');
      await flushFrames();
      stdin.write(ENTER);
      await vi.waitFor(() => expect(conversation.submitCalls).toHaveLength(1));
      const input = conversation.submitCalls[0]!;
      emit(input, { type: 'tool_use', data: { id: 'long', tool: 'Bash', input: { command: `printf ${'長いコマンド'.repeat(100)}` } } });
      emit(input, { type: 'tool_result', data: { id: 'long', content: result, isError: false } });
      emit(input, { type: 'tool_use', data: { id: 'running', tool: 'Read', input: { file_path: 'running.ts' } } });
      stdin.write(`\x1b[200~${draft}\x1b[201~`);
      await flushFrames();
      stdin.write(ARROW_LEFT);
      await flushFrames();
      stdin.write(ARROW_LEFT);
      await flushFrames();
      expect(await refresh()).toContain('HISTORY_BEFORE_RESIZE');
      assertCursor();
      for (const [columns, rows] of [[32, 36], [80, 36], [40, 12], [80, 36]] as const) {
        terminal.resize(columns, rows);
        const start = stdout.frames.length;
        stdout.resize(columns, rows);
        await waitForOutput(stdout, () => stdout.frames.length > start, 'resized history frame');
        const screen = await refresh();
        // Completed tools now belong to native scrollback, not the live pane.
        expect(getTerminalText(terminal).replace(/\s/gu, '')).toContain('HISTORY_BEFORE_RESIZE');
        expect(screen).toContain('running.ts');
        assertCursor();
        expect(input.abortSignal?.aborted).toBe(false);
        expect(countOccurrences(getTerminalText(terminal), 'COMMITTED_RESPONSE_MARKER')).toBe(1);
        expect(countOccurrences(getTerminalText(terminal), 'SHELL_SCROLLBACK_MARKER')).toBe(1);
      }
      stdin.write(CTRL_O);
      await flushFrames();
      let screen = await refresh();
      for (let page = 0; page < 80 && !screen.replace(/\s/gu, '').includes('WRAPPED_RESULT_END'); page += 1) {
        assertCursor();
        stdin.write(PAGE_DOWN);
        await flushFrames();
        screen = await refresh();
      }
      expect(screen.replace(/\s/gu, '')).toContain('WRAPPED_RESULT_END');
      assertCursor();
      expect(getTerminalText(terminal)).not.toContain('�');
      expect(countOccurrences(getTerminalText(terminal), 'COMMITTED_RESPONSE_MARKER')).toBe(1);
      expect(conversation.submitCalls).toHaveLength(1);
    } finally {
      app?.unmount();
      await app?.waitUntilExit();
      app?.cleanup();
      terminal.dispose();
    }
  });
});

describe('ConversationView', () => {
  it('should preserve original tabs when submitting a normalized display draft', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const text = 'a\t日\tb';
    const view = renderConversation(conversation, 'chat', vi.fn(), {
      initialDraft: { text, cursor: text.length },
    });
    try {
      await flushFrames();
      expect(view.lastFrame()).toContain('❯ a 日 b');
      expect(view.lastFrame()).not.toContain('\t');
      view.stdin.write(ENTER);
      await flushFrames();
      expect(conversation.submitCalls[0]?.text).toBe(text);
    } finally {
      view.unmount();
    }
  });

  it.each([
    { submitMode: 'chat', committed: 'てすと' },
    { submitMode: 'chat', committed: 'てすと\r' },
    { submitMode: 'summarize', committed: 'てすと' },
    { submitMode: 'summarize', committed: 'てすと\r' },
  ] as const)('should insert committed Japanese text without sending until a separate Enter ($submitMode, $committed)', async ({ submitMode, committed }) => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const view = renderConversation(conversation, submitMode, vi.fn());
    try {
      await flushFrames();
      // Exercise terminals reporting committed text, with or without a CR in
      // that same text event. A separate bare CR has no composition metadata.
      view.stdin.write('やあ、');
      view.stdin.write(committed);
      await flushFrames();
      expect(view.lastFrame()).toContain('❯ やあ、てすと');
      expect(conversation.submitCalls).toHaveLength(0);
      expect(conversation.instructionCalls).toHaveLength(0);
      view.stdin.write(ENTER);
      await flushFrames();
      const calls = submitMode === 'chat' ? conversation.submitCalls : conversation.instructionCalls;
      expect(calls).toHaveLength(1);
      expect(calls[0]?.text).toBe('やあ、てすと');
    } finally {
      view.unmount();
    }
  });

  it('should normalize CR line breaks from a bracketed paste without submitting it', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const view = renderConversation(conversation, 'chat', vi.fn());
    try {
      await flushFrames();
      view.stdin.write('\x1b[200~first\rsecond\x1b[201~');
      await flushFrames();
      expect(view.lastFrame()).toContain('second');
      expect(conversation.submitCalls).toHaveLength(0);
      view.stdin.write(ENTER);
      await flushFrames();
      expect(conversation.submitCalls[0]?.text).toBe('first\nsecond');
    } finally {
      view.unmount();
    }
  });

  it('should preserve embedded CR line breaks from an unbracketed input chunk', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const view = renderConversation(conversation, 'chat', vi.fn());
    try {
      await flushFrames();
      view.stdin.write('first\rsecond');
      await flushFrames();
      expect(view.lastFrame()).toContain('second');
      expect(conversation.submitCalls).toHaveLength(0);
      view.stdin.write(ENTER);
      await flushFrames();
      expect(conversation.submitCalls[0]?.text).toBe('first\nsecond');
    } finally {
      view.unmount();
    }
  });

  it('should insert a pending image prefix before text from a bracketed paste', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const view = renderConversation(conversation, 'chat', vi.fn());
    try {
      await flushFrames();
      view.stdin.write(']');
      await flushFrames();
      view.stdin.write('\x1b[200~abc\x1b[201~');
      await flushFrames();
      expect(view.lastFrame()).toContain(visiblePromptLine(']abc'));
      view.stdin.write(ENTER);
      await flushFrames();
      expect(conversation.submitCalls[0]?.text).toBe(']abc');
    } finally {
      view.unmount();
    }
  });

  it('refreshes workflow status without replacing the conversation and stops on unmount', async () => {
    vi.useFakeTimers();
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    let status = 'run: running';
    const reader = vi.fn(() => status);
    const view = renderConversation(conversation, 'chat', vi.fn(), {
      liveStatusReader: reader,
      liveStatusRefreshIntervalMs: 250,
    });
    try {
      await vi.advanceTimersByTimeAsync(50);
      expect(view.lastFrame()).toContain('run: running');
      status = 'run: completed';
      await vi.advanceTimersByTimeAsync(250);
      expect(view.lastFrame()).toContain('run: completed');
      expect(view.lastFrame()).not.toContain('run: running');
      expect(reader).toHaveBeenCalledTimes(2);
      expect(conversation.submitCalls).toEqual([]);
      view.unmount();
      await vi.advanceTimersByTimeAsync(50);
      const readsAfterUnmount = reader.mock.calls.length;
      await vi.advanceTimersByTimeAsync(500);
      expect(reader).toHaveBeenCalledTimes(readsAfterUnmount);
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });

  it.each([
    ['/workflow', { kind: 'handoff', id: 'workflow' }],
    ['/interaction', { kind: 'handoff', id: 'mode' }],
    ['/provider', { kind: 'handoff', id: 'provider' }],
    ['/model custom-model', { kind: 'handoff', id: 'model', text: 'custom-model' }],
    ['/effort custom-effort', { kind: 'handoff', id: 'effort', text: 'custom-effort' }],
    ['/tell skip Android support', { kind: 'handoff', id: 'tell', text: 'skip Android support' }],
  ] as const)('should hand off a real resident command input without calling AI: %s', async (
    input,
    expected,
  ) => {
    const setupProvider = vi.fn(() => ({
      call: vi.fn(() => Promise.reject(new Error('setting commands must not call AI'))),
    }));
    const conversation = createTuiConversation({
      cwd: '/repo',
      plan: {
        ctx: {
          provider: makeProvider({ setup: setupProvider }),
          providerType: 'mock',
          model: 'mock-model',
          lang: 'en',
          personaName: 'interactive',
          sessionId: undefined,
        },
        strategy: {
          systemPrompt: 'system prompt',
          formalSpec: false,
          modelCheckTimeoutSeconds: 300,
          allowedTools: [],
          transformPrompt: (message: string) => message,
          introMessage: 'Interactive mode',
          enableTellCommand: true,
        },
      },
      attachmentStore: createSessionImageAttachmentStore('/repo'),
      enableSettingsCommands: true,
    });
    const onExit = vi.fn();
    const app = renderConversation(conversation, 'chat', onExit, { residentSession: true });
    await flushFrames();

    app.stdin.write(input);
    await flushFrames();
    app.stdin.write(ENTER);
    await flushFrames();

    expect(onExit).toHaveBeenCalledExactlyOnceWith(
      expected,
      expect.objectContaining({ history: [input], queue: [] }),
    );
    expect(setupProvider).not.toHaveBeenCalled();

    app.unmount();
  });

  it('should commit the resume command and exit so the picker can run', async () => {
    const onExit = vi.fn();
    const conversation = createScriptedConversation(
      new Map<string, TuiLocalCommand>([['/resume', { kind: 'resume_session' }]]),
      NO_ORDER_COMMANDS,
    );
    const app = renderConversation(conversation, 'chat', onExit);
    await flushFrames();

    app.stdin.write('/resume');
    await flushFrames();
    app.stdin.write(ENTER);
    await flushFrames();

    // The command is consumed here, so the history the next mount starts from
    // carries it and the draft it starts with is empty.
    expect(onExit).toHaveBeenCalledExactlyOnceWith(
      { kind: 'resume_session' },
      expect.objectContaining({ history: ['/resume'], queue: [] }),
    );
    app.unmount();

    const resumed = renderConversation(conversation, 'chat', vi.fn(), {
      initialHistory: ['/resume'],
    });
    await flushFrames();
    expect(resumed.lastFrame() ?? '').toContain(UI.placeholder);

    resumed.stdin.write(ARROW_UP);
    await flushFrames();
    const frame = resumed.lastFrame() ?? '';
    expect(frame).not.toContain(UI.placeholder);
    expect(frame).toContain('/resume');

    resumed.unmount();
  });

  it('should keep the image store open across a hand-off and seal on the last exit', async () => {
    const conversation = createScriptedConversation(
      new Map<string, TuiLocalCommand>([['/resume', { kind: 'resume_session' }]]),
      NO_ORDER_COMMANDS,
    );
    const onExit = vi.fn();
    const app = renderConversation(conversation, 'chat', onExit);
    await flushFrames();

    app.stdin.write('/resume');
    await flushFrames();
    app.stdin.write(ENTER);
    await flushFrames();
    // The selector runs next and this view is mounted again on the same store.
    expect(conversation.sealCalls).toEqual([]);

    app.unmount();
    await flushFrames();
    expect(conversation.sealCalls, 'a hand-off unmount must not seal').toEqual([]);

    // The next mount can still paste, because nothing was sealed.
    const resumed = renderConversation(conversation, 'chat', vi.fn(), {
      initialHistory: ['/resume'],
    });
    await flushFrames();
    resumed.stdin.write(INLINE_IMAGE_PASTE);
    await flushFrames();
    expect(conversation.savedImages).toHaveLength(1);

    // Clearing the image draft does not end the run; the next Ctrl+C does seal it.
    resumed.stdin.write(CTRL_C);
    await flushFrames();
    expect(conversation.sealCalls, 'clearing the draft must not end the run').toEqual([]);
    resumed.stdin.write(CTRL_C);
    await flushFrames();
    expect(conversation.sealCalls.length).toBeGreaterThan(0);

    resumed.unmount();
  });

  it('should keep a real store usable across a command hand-off and its remount', async () => {
    // Exec's `/setup` and `/go` leave through a hand-off, and exec has no
    // dispatch of its own, so this runs the way that run mounts the view.
    const tmpRoot = mkdtempSync(join(tmpdir(), 'takt-cv-setup-'));
    const store = createImageAttachmentStore({ tmpRoot, sessionId: 'session-1' });
    const scripted = createScriptedConversation(
      new Map<string, TuiLocalCommand>([['/setup', { kind: 'handoff', id: 'exec-setup' }]]),
      NO_ORDER_COMMANDS,
    );
    const conversation = {
      ...scripted,
      sealImages: () => store.seal(),
      saveInlineImage: async (image: PastedImage): Promise<string> => {
        const saved = await store.saveImage(image.data, image.mimeType);
        return saved.placeholder;
      },
    };
    // Pasted earlier in this mount, so its file has to outlive the hand-off.
    const pastedBefore = await store.saveImage(PNG_BYTES, 'image/png');

    const mounted: ReturnType<typeof renderConversation>[] = [];
    try {
      const onExit = vi.fn();
      const app = renderConversation(conversation, 'chat', onExit, { residentSession: false });
      mounted.push(app);
      await flushFrames();

      app.stdin.write('/setup');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
      expect(onExit).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'handoff', id: 'exec-setup' }),
        expect.anything(),
      );
      app.unmount();
      await flushFrames();

      // The menu ran on the bare terminal and the conversation is mounted again.
      const resumed = renderConversation(conversation, 'chat', vi.fn(), { residentSession: false });
      mounted.push(resumed);
      await flushFrames();
      resumed.stdin.write(INLINE_IMAGE_PASTE);
      await flushFrames();

      // Both files are there: nothing sealed the store on the way through.
      expect(readdirSync(join(tmpRoot, 'session-1', 'attachments'))).toHaveLength(2);
      expect(existsSync(pastedBefore.tempPath)).toBe(true);
    } finally {
      // A failed assertion must not leave an Ink tree holding stdin, or a temp
      // directory behind: unmounting twice is safe, so every mount is released.
      for (const app of mounted) {
        app.unmount();
      }
      cleanupImageAttachmentStore(store);
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('should leave a real store usable after a hand-off unmount', async () => {
    // The store the orchestrator owns, wired exactly as the run wires it.
    const tmpRoot = mkdtempSync(join(tmpdir(), 'takt-cv-handoff-'));
    const store = createImageAttachmentStore({ tmpRoot, sessionId: 'session-1' });
    const conversation = {
      ...createScriptedConversation(
        new Map<string, TuiLocalCommand>([['/resume', { kind: 'resume_session' }]]),
        NO_ORDER_COMMANDS,
      ),
      sealImages: () => store.seal(),
    };
    const app = renderConversation(conversation, 'chat', vi.fn());
    try {
      await flushFrames();

      app.stdin.write('/resume');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
      app.unmount();
      await flushFrames();

      // A paste after the hand-off still reaches disk.
      const attachment = await store.saveImage(PNG_BYTES, 'image/png');
      expect(existsSync(attachment.tempPath)).toBe(true);
    } finally {
      app.unmount();
      cleanupImageAttachmentStore(store);
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('should submit on Enter pressed right after a lone OSC opener', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    await flushFrames();

    app.stdin.write('hi');
    await flushFrames();
    // Ink reports a stripped-ESC opener as a lone ']', which starts a hold.
    app.stdin.write(']');
    await flushFrames();
    app.stdin.write(ENTER);
    await flushFrames();

    // The held opener is typed and the Enter still submits.
    expect(conversation.submitCalls).toHaveLength(1);
    expect(conversation.submitCalls[0]?.text).toBe('hi]');

    app.unmount();
  });

  it('should insert a newline on Ctrl+J pressed right after a lone OSC opener', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    await flushFrames();

    app.stdin.write('hi');
    await flushFrames();
    app.stdin.write(']');
    await flushFrames();
    app.stdin.write(CTRL_J);
    await flushFrames();
    app.stdin.write('there');
    await flushFrames();
    app.stdin.write(ENTER);
    await flushFrames();

    expect(conversation.submitCalls[0]?.text).toBe('hi]\nthere');

    app.unmount();
  });

  it('should move across a ZWJ emoji in one press', async () => {
    const family = '👨\u200D👩\u200D👧';
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    await flushFrames();

    app.stdin.write(`a${family}b`);
    await flushFrames();
    // One press crosses the whole cluster, so the caret is now right after 'a'.
    app.stdin.write(ARROW_LEFT);
    await flushFrames();
    app.stdin.write(ARROW_LEFT);
    await flushFrames();
    app.stdin.write('X');
    await flushFrames();
    app.stdin.write(ENTER);
    await flushFrames();

    expect(conversation.submitCalls[0]?.text).toBe(`aX${family}b`);

    app.unmount();
  });

  it('should delete a ZWJ emoji with one backspace', async () => {
    const family = '👨\u200D👩\u200D👧';
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    await flushFrames();

    app.stdin.write(`a${family}b`);
    await flushFrames();
    app.stdin.write(ARROW_LEFT);
    await flushFrames();
    // The caret sits between the cluster and 'b'; one backspace takes it all.
    app.stdin.write(BACKSPACE);
    await flushFrames();
    app.stdin.write(ENTER);
    await flushFrames();

    expect(conversation.submitCalls[0]?.text).toBe('ab');

    app.unmount();
  });

  it('should sanitize the model row before drawing it', async () => {
    const app = renderConversation(
      createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS),
      'chat',
      vi.fn(),
      { modelLabel: () => 'Model: mock/\u001b[31mred\nsecond line' },
    );
    await flushFrames();

    const frame = app.lastFrame() ?? '';
    expect(frame).toContain('Model: mock/red second line');
    expect(frame).not.toContain('\u001b[31m');

    app.unmount();
  });

  describe('queueing while the assistant answers', () => {
    /** Submits `text` and leaves the view busy on an unsettled submission. */
    async function startBusyTurn(app: ReturnType<typeof renderConversation>): Promise<void> {
      app.stdin.write('first question');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
    }

    it('should keep the draft editable and queue what is submitted while busy', async () => {
      const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
      const app = renderConversation(conversation, 'chat', vi.fn());
      await flushFrames();
      await startBusyTurn(app);

      // Typing during the answer edits the draft as usual.
      app.stdin.write('queued one');
      await flushFrames();
      expect(app.lastFrame() ?? '').toContain(visiblePromptLine('queued one'));

      app.stdin.write(ENTER);
      await flushFrames();

      // Nothing was sent: the line waits above the prompt, with its hint.
      expect(conversation.submitCalls).toHaveLength(1);
      const frame = app.lastFrame() ?? '';
      expect(frame).toContain('queued one');
      expect(frame).toContain(UI.queuedHint);
      expect(frame).toContain(UI.placeholder);

      app.unmount();
    });

    it('should send the queued lines as one turn when the answer lands', async () => {
      const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
      const app = renderConversation(conversation, 'chat', vi.fn());
      await flushFrames();
      await startBusyTurn(app);

      app.stdin.write('queued one');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
      app.stdin.write('queued two');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();

      conversation.resolveWith({ kind: 'assistant_response', content: 'first answer' });
      await flushFrames();

      // The two plain lines were written as one thought, so they go out as one.
      expect(conversation.submitCalls).toHaveLength(2);
      expect(conversation.submitCalls[1]?.text).toBe('queued one\nqueued two');
      const frame = app.lastFrame() ?? '';
      expect(frame).toContain('❯ queued one');
      expect(frame).not.toContain(UI.queuedHint);

      app.unmount();
    });

    it('should leave the half-typed line alone when the queue goes out', async () => {
      const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
      const app = renderConversation(conversation, 'chat', vi.fn());
      await flushFrames();
      await startBusyTurn(app);

      for (const line of ['queued one', 'queued two']) {
        app.stdin.write(line);
        await flushFrames();
        app.stdin.write(ENTER);
        await flushFrames();
      }

      // Still typing when the answer lands, with the caret left inside the word.
      app.stdin.write('half typed');
      await flushFrames();
      app.stdin.write(ARROW_LEFT.repeat(5));
      await flushFrames();

      conversation.resolveWith({ kind: 'assistant_response', content: 'first answer' });
      await flushFrames();

      // The queue went out on its own; only what the user handed over is sent.
      expect(conversation.submitCalls).toHaveLength(2);
      expect(conversation.submitCalls[1]?.text).toBe('queued one\nqueued two');

      // The draft is still there, and the caret is still where it was left: the
      // next character lands inside the word rather than at the end.
      expect(app.lastFrame() ?? '').toContain(visiblePromptLine('half typed', 5));
      app.stdin.write('X');
      await flushFrames();
      expect(app.lastFrame() ?? '').toContain(visiblePromptLine('half Xtyped', 6));

      app.unmount();
    });

    it.each([
      {
        name: 'a hand-off',
        input: '/go',
        command: { kind: 'handoff', id: 'exec-go' } as TuiLocalCommand,
        expected: { kind: 'handoff', id: 'exec-go' },
      },
      {
        name: 'the session picker',
        input: '/resume',
        command: { kind: 'resume_session' } as TuiLocalCommand,
        expected: { kind: 'resume_session' },
      },
    ])('should hand the half-typed line over when the queue reaches $name', async ({
      input,
      command,
      expected,
    }) => {
      const conversation = createScriptedConversation(
        new Map<string, TuiLocalCommand>([[input, command]]),
        NO_ORDER_COMMANDS,
      );
      const onExit = vi.fn();
      const app = renderConversation(conversation, 'chat', onExit);
      await flushFrames();
      await startBusyTurn(app);

      // The command waits behind the answer, and the next line is still being
      // written when the answer lands and the queue moves.
      app.stdin.write(input);
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
      app.stdin.write('half typed');
      await flushFrames();
      app.stdin.write(ARROW_LEFT.repeat(5));
      await flushFrames();

      conversation.resolveWith({ kind: 'assistant_response', content: 'first answer' });
      await flushFrames();

      // The mount ends, and what the user had reached goes with it so the next
      // one can put it back.
      expect(onExit).toHaveBeenCalledExactlyOnceWith(
        expected,
        expect.objectContaining({ draft: { text: 'half typed', cursor: 5 } }),
      );

      app.unmount();
    });

    it('should keep a line that only looks like a command with the text', async () => {
      const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
      const app = renderConversation(conversation, 'chat', vi.fn());
      await flushFrames();
      await startBusyTurn(app);

      for (const line of ['/usr/bin/env is missing', 'and so is /opt/homebrew']) {
        app.stdin.write(line);
        await flushFrames();
        app.stdin.write(ENTER);
        await flushFrames();
      }

      conversation.resolveWith({ kind: 'assistant_response', content: 'first answer' });
      await flushFrames();

      // Neither line names a command, so both belong to the same message.
      expect(conversation.submitCalls).toHaveLength(2);
      expect(conversation.submitCalls[1]?.text)
        .toBe('/usr/bin/env is missing\nand so is /opt/homebrew');

      app.unmount();
    });

    it('should carry on with the queue after a queued local command', async () => {
      let releasePaste!: () => void;
      const conversation = {
        ...createScriptedConversation(
          new Map<string, TuiLocalCommand>([['/paste-image', { kind: 'paste_image' }]]),
          NO_ORDER_COMMANDS,
        ),
        pasteClipboardImage: () => new Promise<string>((resolve) => {
          releasePaste = () => resolve('[Image #1]');
        }),
      };
      const app = renderConversation(conversation, 'chat', vi.fn());
      await flushFrames();
      await startBusyTurn(app);

      for (const line of ['/paste-image', 'after the paste']) {
        app.stdin.write(line);
        await flushFrames();
        app.stdin.write(ENTER);
        await flushFrames();
      }

      conversation.resolveWith({ kind: 'assistant_response', content: 'first answer' });
      await flushFrames();

      // The command ran and the line behind it went out rather than waiting
      // for a keystroke that never comes.
      expect(conversation.submitCalls[1]?.text).toBe('after the paste');
      expect(app.lastFrame() ?? '').not.toContain(UI.queuedHint);

      releasePaste();
      await flushFrames();
      app.unmount();
    });

    it('should queue the second of two Enters that arrive before a re-render', async () => {
      const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
      const app = renderConversation(conversation, 'chat', vi.fn());
      await flushFrames();

      app.stdin.write('first question');
      await flushFrames();
      // Two submissions with no frame in between: the second must see the call
      // the first one started, not the flag React has yet to re-render.
      app.stdin.write(ENTER);
      app.stdin.write('second question');
      app.stdin.write(ENTER);
      await flushFrames();

      expect(conversation.submitCalls).toHaveLength(1);
      expect(conversation.submitCalls[0]?.text).toBe('first question');
      expect(app.lastFrame() ?? '').toContain(UI.queuedHint);

      conversation.resolveWith({ kind: 'assistant_response', content: 'first answer' });
      await flushFrames();
      expect(conversation.submitCalls[1]?.text).toBe('second question');

      app.unmount();
    });

    it('should send three queued lines as one message', async () => {
      const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
      const app = renderConversation(conversation, 'chat', vi.fn());
      await flushFrames();
      await startBusyTurn(app);

      for (const line of ['first thought', 'second thought', 'third thought']) {
        app.stdin.write(line);
        await flushFrames();
        app.stdin.write(ENTER);
        await flushFrames();
      }
      expect(conversation.submitCalls).toHaveLength(1);

      conversation.resolveWith({ kind: 'assistant_response', content: 'first answer' });
      await flushFrames();

      // One turn, not three: the lines were written as one thought.
      expect(conversation.submitCalls).toHaveLength(2);
      expect(conversation.submitCalls[1]?.text)
        .toBe('first thought\nsecond thought\nthird thought');

      conversation.resolveWith({ kind: 'assistant_response', content: 'second answer' });
      await flushFrames();
      // Nothing was left behind to send afterwards.
      expect(conversation.submitCalls).toHaveLength(2);

      app.unmount();
    });

    it('should send a queued command on its own, after the lines before it', async () => {
      const conversation = createScriptedConversation(
        new Map<string, TuiLocalCommand>([['/accept', { kind: 'execute', task: 'run it' }]]),
        NO_ORDER_COMMANDS,
      );
      const onExit = vi.fn();
      const app = renderConversation(conversation, 'chat', onExit);
      await flushFrames();
      await startBusyTurn(app);

      app.stdin.write('queued text');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
      app.stdin.write('/accept');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();

      conversation.resolveWith({ kind: 'assistant_response', content: 'first answer' });
      await flushFrames();

      // The plain line goes first, on its own turn; the command still waits.
      expect(conversation.submitCalls[1]?.text).toBe('queued text');
      expect(onExit).not.toHaveBeenCalled();

      conversation.resolveWith({ kind: 'assistant_response', content: 'second answer' });
      await flushFrames();

      expect(onExit).toHaveBeenCalledExactlyOnceWith(
        { kind: 'result', result: { action: 'execute', task: 'run it' } },
        expect.objectContaining({ history: expect.any(Array) }),
      );

      app.unmount();
    });

    it('should run /cancel immediately instead of queueing it', async () => {
      const conversation = createScriptedConversation(
        new Map<string, TuiLocalCommand>([['/cancel', { kind: 'cancel' }]]),
        NO_ORDER_COMMANDS,
      );
      const onExit = vi.fn();
      const app = renderConversation(conversation, 'chat', onExit);
      await flushFrames();
      await startBusyTurn(app);

      app.stdin.write('queued one');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
      app.stdin.write('/cancel');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
      // The exit drains the turn that was still running.
      conversation.resolveWith({ kind: 'assistant_response', content: 'ignored' });
      await flushFrames();

      expect(onExit).toHaveBeenCalledExactlyOnceWith(
        { kind: 'result', result: { action: 'cancel', task: '' } },
        expect.objectContaining({ history: expect.any(Array) }),
      );
      // The run ended, so the queued line is gone with it.
      expect(conversation.submitCalls).toHaveLength(1);

      app.unmount();
    });

    it('should drop the queue when Ctrl+C ends the run', async () => {
      const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
      const onExit = vi.fn();
      const app = renderConversation(conversation, 'chat', onExit);
      await flushFrames();
      await startBusyTurn(app);

      app.stdin.write('queued one');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
      app.stdin.write(CTRL_C);
      await flushFrames();
      conversation.resolveWith({ kind: 'assistant_response', content: 'ignored' });
      await flushFrames();

      expect(onExit).toHaveBeenCalledExactlyOnceWith(
        { kind: 'result', result: { action: 'cancel', task: '' } },
        expect.objectContaining({ history: expect.any(Array) }),
      );
      expect(conversation.submitCalls).toHaveLength(1);

      app.unmount();
    });

    it('should take the last queued line back into the draft on Up', async () => {
      const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
      const app = renderConversation(conversation, 'chat', vi.fn());
      await flushFrames();
      await startBusyTurn(app);

      app.stdin.write('queued one');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
      app.stdin.write('queued two');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();

      app.stdin.write(ARROW_UP);
      await flushFrames();
      expect(app.lastFrame() ?? '').toContain(visiblePromptLine('queued two'));

      app.stdin.write(' amended');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
      conversation.resolveWith({ kind: 'assistant_response', content: 'first answer' });
      await flushFrames();

      // The edited line went back to the end of the queue, so it lands last.
      expect(conversation.submitCalls[1]?.text).toBe('queued one\nqueued two amended');

      app.unmount();
    });

    it('should recall the history with Up once the queue is empty', async () => {
      const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
      const app = renderConversation(conversation, 'chat', vi.fn(), {
        initialHistory: ['remembered'],
      });
      await flushFrames();
      // Submitting puts the line in the history, so it is the newest entry.
      await startBusyTurn(app);

      app.stdin.write(ARROW_UP);
      await flushFrames();
      expect(app.lastFrame() ?? '').toContain(visiblePromptLine('first question'));

      app.stdin.write(ARROW_UP);
      await flushFrames();
      expect(app.lastFrame() ?? '').toContain(visiblePromptLine('remembered'));

      app.unmount();
    });

    it('should clear the draft on Ctrl+C while busy without aborting the response or dropping the queue', async () => {
      const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
      const onExit = vi.fn();
      const app = renderConversation(conversation, 'chat', onExit);
      await flushFrames();
      await startBusyTurn(app);

      app.stdin.write('queued one');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
      app.stdin.write('next draft');
      await flushFrames();
      expect(app.lastFrame() ?? '').toContain(visiblePromptLine('next draft'));

      app.stdin.write(CTRL_C);
      await flushFrames();

      const frame = app.lastFrame() ?? '';
      expect(frame).not.toContain('next draft');
      expect(frame).toContain(UI.placeholder);
      expect(frame).toContain('queued one');
      expect(frame).toContain(UI.queuedHint);
      expect(conversation.submitCalls[0]?.abortSignal.aborted).toBe(false);
      expect(onExit).not.toHaveBeenCalled();

      conversation.resolveWith({ kind: 'assistant_response', content: 'first answer' });
      await flushFrames();
      expect(conversation.submitCalls).toHaveLength(2);
      expect(conversation.submitCalls[1]?.text).toBe('queued one');

      app.unmount();
    });
  });

  describe('interrupting with Esc', () => {
    it('should abort the call, note it and leave the session usable', async () => {
      const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
      const onExit = vi.fn();
      const app = renderConversation(conversation, 'chat', onExit);
      await flushFrames();

      app.stdin.write('a question');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
      conversation.submitCalls[0]?.onAssistantChunk('half an answer');
      await flushFrames();
      expect(app.lastFrame() ?? '').toContain('half an answer');

      app.stdin.write(ESC);
      await flushFrames();

      // The call was aborted, the partial answer dropped, and the note left.
      expect(conversation.submitCalls[0]?.abortSignal.aborted).toBe(true);
      const frame = app.lastFrame() ?? '';
      expect(frame).toContain(UI.responseInterrupted);
      expect(frame).not.toContain('half an answer');
      expect(frame).not.toContain(UI.thinking);
      expect(onExit).not.toHaveBeenCalled();

      // The session is still there: the next line is sent as usual.
      app.stdin.write('another question');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
      expect(conversation.submitCalls).toHaveLength(2);

      app.unmount();
    });

    it('should ignore the answer that lands after an interrupt', async () => {
      const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
      const app = renderConversation(conversation, 'chat', vi.fn());
      await flushFrames();

      app.stdin.write('a question');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
      app.stdin.write(ESC);
      await flushFrames();

      // The provider ignored the abort and answered anyway.
      conversation.resolveWith({ kind: 'assistant_response', content: 'too late' });
      await flushFrames();

      expect(app.lastFrame() ?? '').not.toContain('too late');

      app.unmount();
    });

    it('should not commit the answer that lands after an interrupt', async () => {
      const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
      const app = renderConversation(conversation, 'chat', vi.fn());
      await flushFrames();

      app.stdin.write('a question');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
      app.stdin.write(ESC);
      await flushFrames();

      // An adapter that keeps its own transcript is told to record a turn only
      // when the view accepts it; this one the user stopped.
      const commit = vi.fn();
      conversation.resolveWith({ kind: 'assistant_response', content: 'too late', commit });
      await flushFrames();

      expect(commit).not.toHaveBeenCalled();

      app.unmount();
    });

    it('displays only retained artifact notification from an interrupted turn while preserving the next turn', async () => {
      const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
      let finishInterrupted!: (submission: TuiSubmission) => void;
      vi.spyOn(conversation, 'submit').mockImplementationOnce(() => new Promise((resolve) => {
        finishInterrupted = resolve;
      }));
      const app = renderConversation(conversation, 'chat', vi.fn());
      await flushFrames();
      app.stdin.write('/verify');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
      app.stdin.write(ESC);
      await flushFrames();
      app.stdin.write('next turn');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
      app.stdin.write('draft');
      await flushFrames();
      const commit = vi.fn();
      const retainedArtifactsMessage = 'Verification artifacts: /repo/.takt/runs/verify-interrupted';
      finishInterrupted({ kind: 'error', message: 'obsolete response', retainedArtifactsMessage, commit });
      await flushFrames();

      const frame = app.lastFrame() ?? '';
      expect(frame).toContain('/repo/.takt/runs/verify-interrupted');
      expect(frame).toContain(UI.responseInterrupted);
      expect(frame).toContain(UI.thinking);
      expect(frame).toContain('draft');
      expect(frame).not.toContain('obsolete response');
      expect(commit).not.toHaveBeenCalled();
      expect(conversation.submitCalls[0]?.abortSignal.aborted).toBe(false);
      app.unmount();
    });

    it('should commit an answer the view accepts', async () => {
      const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
      const app = renderConversation(conversation, 'chat', vi.fn());
      await flushFrames();

      app.stdin.write('a question');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();

      const commit = vi.fn();
      conversation.resolveWith({ kind: 'assistant_response', content: 'an answer', commit });
      await flushFrames();

      expect(commit).toHaveBeenCalledTimes(1);
      expect(app.lastFrame() ?? '').toContain('an answer');

      app.unmount();
    });

    it('should name the interrupted work when /go was running', async () => {
      const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
      const app = renderConversation(conversation, 'chat', vi.fn());
      await flushFrames();

      app.stdin.write('/go');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
      app.stdin.write(ESC);
      await flushFrames();

      const frame = app.lastFrame() ?? '';
      expect(frame).toContain(UI.instructionInterrupted);
      expect(frame).not.toContain(UI.responseInterrupted);

      app.unmount();
    });

    it('should send what was queued as soon as the answer is interrupted', async () => {
      const { call, store, conversation, settlePending } = createPendingProviderConversation();
      const app = renderConversation(conversation, 'chat', vi.fn());
      try {
        await flushFrames();

        app.stdin.write('a question');
        await flushFrames();
        app.stdin.write(ENTER);
        await flushFrames();
        app.stdin.write('queued line');
        await flushFrames();
        app.stdin.write(ENTER);
        await flushFrames();

        app.stdin.write(ESC);
        await flushFrames();

        expect(call).toHaveBeenCalledTimes(2);
        expect(conversation.snapshotHistory?.()).toEqual([
          { role: 'user', content: 'a question' },
          { role: 'user', content: 'queued line' },
        ]);
        const frame = stripAnsi(app.lastFrame() ?? '');
        expect(frame).toContain(UI.responseInterrupted);
        expect(frame).toContain('❯ queued line');
        expect(frame.split('\n').filter((line) => line.trim() === '❯ a question')).toHaveLength(1);
        expect(frame.split('\n').filter((line) => line.trim() === '❯ queued line')).toHaveLength(1);
        expect(frame).not.toContain(UI.queuedHint);
        expectUndeliveredPrompt(String(call.mock.calls[1]?.[0]), ['a question'], 'queued line');
      } finally {
        app.unmount();
        settlePending();
        cleanupImageAttachmentStore(store);
      }
    });

    it('should exit after an interrupt without automatically resending the user message', async () => {
      const { call, store, conversation, settlePending } = createPendingProviderConversation();
      const onExit = vi.fn();
      const app = renderConversation(conversation, 'chat', onExit);
      try {
        await flushFrames();
        app.stdin.write('A');
        await flushFrames();
        app.stdin.write(ENTER);
        await flushFrames();
        app.stdin.write(ESC);
        await flushFrames();
        settlePending();
        await flushFrames();
        app.stdin.write(CTRL_D);
        await flushFrames();
        expect(onExit).toHaveBeenCalledOnce();
        expect(onExit.mock.calls[0]?.[0]).toMatchObject({ kind: 'result', result: { action: 'cancel' } });
        expect(call).toHaveBeenCalledTimes(1);
        expect(conversation.snapshotHistory?.()).toEqual([{ role: 'user', content: 'A' }]);
      } finally {
        app.unmount();
        settlePending();
        cleanupImageAttachmentStore(store);
      }
    });

    it('should leave the half-typed line alone when the interrupt drains the queue', async () => {
      const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
      const app = renderConversation(conversation, 'chat', vi.fn());
      await flushFrames();

      app.stdin.write('a question');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
      app.stdin.write('queued line');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();

      // Esc arrives with the next line half typed and the caret inside it.
      app.stdin.write('half typed');
      await flushFrames();
      app.stdin.write(ARROW_LEFT.repeat(5));
      await flushFrames();
      app.stdin.write(ESC);
      await flushFrames();

      expect(conversation.submitCalls).toHaveLength(2);
      expect(conversation.submitCalls[1]?.text).toBe('queued line');

      app.stdin.write('X');
      await flushFrames();
      expect(app.lastFrame() ?? '').toContain(visiblePromptLine('half Xtyped', 6));

      app.unmount();
    });

    it('should return to an idle prompt when nothing was queued', async () => {
      const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
      const app = renderConversation(conversation, 'chat', vi.fn());
      await flushFrames();

      app.stdin.write('a question');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
      app.stdin.write(ESC);
      await flushFrames();

      expect(conversation.submitCalls).toHaveLength(1);
      const frame = app.lastFrame() ?? '';
      expect(frame).toContain(UI.responseInterrupted);
      expect(frame).not.toContain(UI.thinking);
      expect(frame).toContain(UI.placeholder);

      app.unmount();
    });

    it('should let the turn a drain started be interrupted in its turn', async () => {
      const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
      const app = renderConversation(conversation, 'chat', vi.fn());
      await flushFrames();

      app.stdin.write('a question');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
      app.stdin.write('queued line');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();

      app.stdin.write(ESC);
      await flushFrames();
      expect(conversation.submitCalls).toHaveLength(2);

      // The queued line is now the running turn, and Esc stops that one too.
      app.stdin.write(ESC);
      await flushFrames();
      expect(conversation.submitCalls[1]?.abortSignal.aborted).toBe(true);
      const frame = app.lastFrame() ?? '';
      // Counted by splitting rather than by regex: the label is i18n text and
      // its punctuation would be read as pattern syntax.
      expect(frame.split(UI.responseInterrupted)).toHaveLength(3);
      expect(frame).not.toContain(UI.thinking);

      app.unmount();
    });

    it('should close the completion list before it interrupts anything', async () => {
      const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
      const app = renderConversation(conversation, 'chat', vi.fn());
      await flushFrames();

      app.stdin.write('a question');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
      // A slash draft opens the list while the answer is still running.
      app.stdin.write('/');
      await flushFrames();
      expect(app.lastFrame() ?? '').toContain('/cancel');

      app.stdin.write(ESC);
      await flushFrames();

      // The list is gone and the call is untouched.
      const frame = app.lastFrame() ?? '';
      expect(frame).not.toContain('/cancel');
      expect(frame).toContain(UI.thinking);
      expect(conversation.submitCalls[0]?.abortSignal.aborted).toBe(false);

      // A second Esc reaches the call.
      app.stdin.write(ESC);
      await flushFrames();
      expect(conversation.submitCalls[0]?.abortSignal.aborted).toBe(true);

      app.unmount();
    });

    it('should do nothing on Esc while the prompt is idle', async () => {
      const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
      const onExit = vi.fn();
      const app = renderConversation(conversation, 'chat', onExit);
      await flushFrames();

      app.stdin.write('draft text');
      await flushFrames();
      app.stdin.write(ESC);
      await flushFrames();

      const frame = app.lastFrame() ?? '';
      expect(frame).toContain(visiblePromptLine('draft text'));
      expect(frame).not.toContain(UI.responseInterrupted);
      expect(onExit).not.toHaveBeenCalled();

      app.unmount();
    });

    it('should stop taking keys once it hands the terminal to a selector', async () => {
      let releasePaste!: () => void;
      const conversation = {
        ...createScriptedConversation(
          new Map<string, TuiLocalCommand>([['/paste-image', { kind: 'paste_image' }]]),
          NO_ORDER_COMMANDS,
        ),
        pasteClipboardImage: () => new Promise<string>((resolve) => {
          releasePaste = () => resolve('{{image:1}}');
        }),
      };
      const onExit = vi.fn();
      const app = renderConversation(conversation, 'chat', onExit);
      await flushFrames();

      // A capture keeps the hand-off waiting, which is the window under test.
      app.stdin.write('/paste-image');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
      app.stdin.write('summarize this');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
      conversation.resolveWith({ kind: 'task_instruction', task: 'run it' });
      await flushFrames();

      // The decision is made: keystrokes are dropped from here on.
      app.stdin.write('ignored while leaving');
      await flushFrames();
      app.stdin.write(ESC);
      await flushFrames();
      expect(app.lastFrame() ?? '').not.toContain('ignored while leaving');

      releasePaste();
      await flushFrames();
      expect(onExit).toHaveBeenCalledExactlyOnceWith(
        { kind: 'choose_action', task: 'run it' },
        expect.objectContaining({ history: expect.any(Array) }),
      );

      app.unmount();
    });
  });

  it('should put what the call reported alongside the answer into the transcript', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    await flushFrames();

    app.stdin.write('look at the screenshot');
    await flushFrames();
    app.stdin.write(ENTER);
    await flushFrames();
    conversation.resolveWith({
      kind: 'assistant_response',
      content: 'an answer',
      notices: ['Provider "opencode" does not support native image input; image paths were added to the prompt.'],
    });
    await flushFrames();

    const frame = app.lastFrame() ?? '';
    // The note stands above the answer it came with.
    expect(frame).toContain('does not support native image input');
    expect(frame).toContain('● an answer');
    expect(frame.indexOf('native image input')).toBeLessThan(frame.indexOf('● an answer'));

    app.unmount();
  });

  it('should keep the image store open when the caller carries the decision out', async () => {
    // A resident session runs the decision and mounts this view again, so the
    // store it pastes into has to survive the exit.
    const conversation = createScriptedConversation(
      new Map<string, TuiLocalCommand>([['/accept', { kind: 'execute', task: 'run it' }]]),
      NO_ORDER_COMMANDS,
    );
    const onExit = vi.fn();
    const app = renderConversation(conversation, 'chat', onExit, { residentSession: true });
    await flushFrames();

    app.stdin.write('/accept');
    await flushFrames();
    app.stdin.write(ENTER);
    await flushFrames();

    expect(onExit).toHaveBeenCalledExactlyOnceWith(
      { kind: 'result', result: { action: 'execute', task: 'run it' } },
      expect.objectContaining({ history: expect.any(Array) }),
    );
    expect(conversation.sealCalls, 'the next mount pastes into this store').toEqual([]);
    app.unmount();
    expect(conversation.sealCalls).toEqual([]);

    // The mount that follows can still paste.
    const resumed = renderConversation(conversation, 'chat', vi.fn(), { residentSession: true });
    await flushFrames();
    resumed.stdin.write(INLINE_IMAGE_PASTE);
    await flushFrames();
    expect(conversation.savedImages).toHaveLength(1);

    resumed.unmount();
  });

  it('should seal on a finished decision when nothing follows it', async () => {
    const conversation = createScriptedConversation(
      new Map<string, TuiLocalCommand>([['/accept', { kind: 'execute', task: 'run it' }]]),
      NO_ORDER_COMMANDS,
    );
    const app = renderConversation(conversation, 'chat', vi.fn());
    await flushFrames();

    app.stdin.write('/accept');
    await flushFrames();
    app.stdin.write(ENTER);
    await flushFrames();

    expect(conversation.sealCalls.length).toBeGreaterThan(0);

    app.unmount();
  });

  it('should keep a provider failure in the transcript when the queue moves on', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    await flushFrames();

    app.stdin.write('a question');
    await flushFrames();
    app.stdin.write(ENTER);
    await flushFrames();
    app.stdin.write('queued line');
    await flushFrames();
    app.stdin.write(ENTER);
    await flushFrames();

    conversation.resolveWith({ kind: 'error', message: 'opencode: model is not available' });
    await flushFrames();

    // The queue started the next turn, and the reason is still readable.
    expect(conversation.submitCalls).toHaveLength(2);
    expect(app.lastFrame() ?? '').toContain('opencode: model is not available');

    app.unmount();
  });

  it('should show the running takt version on its own line under a provider failure only', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    await flushFrames();

    for (const [text, outcome] of [
      ['first', { kind: 'assistant_response', content: 'a reply' }],
      ['second', { kind: 'error', message: 'opencode: model is not available' }],
    ] as const) {
      app.stdin.write(text);
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
      conversation.resolveWith(outcome);
      await flushFrames();
    }

    const lines = stripAnsi(app.lastFrame() ?? '').split('\n').map((line) => line.trim());
    const failure = lines.indexOf('opencode: model is not available');
    expect(failure).toBeGreaterThan(-1);
    expect(lines[failure + 1]).toBe(RUNNING_VERSION_NOTE);
    expect(countOccurrences(lines.join('\n'), '[takt ')).toBe(1);

    app.unmount();
  });

  it('should keep the system entries that manager and director share free of the version', () => {
    const entry: TranscriptEntry = { role: 'system', content: 'Manager notice' };
    const rendered = stripAnsi(renderToString(
      <TranscriptView entries={[entry]} userMessageColors={FALLBACK_USER_MESSAGE_COLORS} />,
    ));

    expect(rendered).toContain('Manager notice');
    expect(rendered).not.toContain('[takt ');
    expect(stripAnsi(formatTranscriptEntryOutput(entry, FALLBACK_USER_MESSAGE_COLORS))).not.toContain('[takt ');
  });

  it('should show the running takt version under a provider failure on a TTY', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const stdout = new ResizableOutput(100, 30);
    const input = createTestInput();
    const app = renderInk(<ConversationView
      ui={UI} lang="en" conversation={conversation} userMessageColors={FALLBACK_USER_MESSAGE_COLORS}
      initialEntries={[{ role: 'system', content: 'resumed failure from an older run' }]}
      submitMode="chat" autoSubmit={false} initialHistory={[]} initialDraft={{ text: 'question', cursor: 8 }}
      initialQueue={[]} residentSession={false} modelLabel={() => MODEL_LABEL} onExit={() => undefined}
    />, {
      stdout: stdout as unknown as NodeJS.WriteStream, stderr: new PassThrough() as unknown as NodeJS.WriteStream,
      stdin: input, exitOnCtrlC: false, interactive: true, patchConsole: false,
    });
    try {
      await app.waitUntilRenderFlush();
      input.write(ENTER);
      await waitForOutput(stdout, (value) => value.includes('Thinking'), 'busy reply');
      conversation.resolveWith({ kind: 'error', message: 'opencode: model is not available' });
      const output = stripAnsi(await waitForOutput(stdout, (value) => value.includes('model is not available'), 'failure'));
      expect(output).toContain(`opencode: model is not available\n  ${RUNNING_VERSION_NOTE}`);
      expect(countOccurrences(output, '[takt ')).toBe(1);
    } finally {
      app.unmount();
    }
  });

  it('should carry lines a hand-off cut short into the next mount', async () => {
    const conversation = createScriptedConversation(
      new Map<string, TuiLocalCommand>([['/go', { kind: 'choose_action', task: 'do it' }]]),
      NO_ORDER_COMMANDS,
    );
    const onExit = vi.fn();
    const app = renderConversation(conversation, 'chat', onExit);
    await flushFrames();

    app.stdin.write('a question');
    await flushFrames();
    app.stdin.write(ENTER);
    await flushFrames();
    for (const line of ['/go', 'after the go']) {
      app.stdin.write(line);
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
    }

    conversation.resolveWith({ kind: 'assistant_response', content: 'first answer' });
    await flushFrames();

    // `/go` drained first and hands the terminal over; the line behind it waits.
    expect(onExit).toHaveBeenCalledExactlyOnceWith(
      { kind: 'choose_action', task: 'do it' },
      expect.objectContaining({ queue: [{ text: 'after the go', images: [] }] }),
    );
    app.unmount();

    // The next mount sends it without another keystroke.
    const continued = renderConversation(conversation, 'chat', vi.fn(), {
      initialQueue: [{ text: 'after the go', images: [] }],
    });
    await flushFrames();
    expect(conversation.submitCalls[1]?.text).toBe('after the go');

    continued.unmount();
  });

  it('should show the session model under the prompt', async () => {
    const app = renderConversation(
      createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS),
      'chat',
      vi.fn(),
    );
    await flushFrames();

    const frame = app.lastFrame() ?? '';
    expect(frame).toContain(MODEL_LABEL);
    // One row of its own, below the key hints.
    const rows = frame.split('\n');
    const hintRow = rows.findIndex((row) => row.includes('Enter send'));
    const modelRow = rows.findIndex((row) => row.includes(MODEL_LABEL));
    expect(modelRow).toBe(hintRow + 1);

    app.unmount();
  });

  it('should show the rebuilt session model after a submission settles', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    let currentModel = 'Model: mock/old-model';
    const app = renderConversation(conversation, 'chat', vi.fn(), {
      modelLabel: () => currentModel,
    });
    await flushFrames();

    expect(app.lastFrame()).toContain('Model: mock/old-model');
    app.stdin.write('use the new model');
    await flushFrames();
    app.stdin.write(ENTER);
    await flushFrames();
    currentModel = 'Model: mock/new-model';
    conversation.resolveWith({ kind: 'assistant_response', content: 'done' });
    await flushFrames();

    expect(app.lastFrame()).toContain('Model: mock/new-model');
    expect(app.lastFrame()).not.toContain('Model: mock/old-model');

    app.unmount();
  });

  it('should fold rows before the caret without losing a wrapped draft when submitting', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(
      conversation,
      'chat',
      vi.fn(),
    );
    await flushFrames();

    // Longer than the test terminal is wide, so it can only fit by wrapping.
    const draft = `${'ab '.repeat(60)}END`;
    app.stdin.write(draft);
    await flushFrames();

    const frame = app.lastFrame() ?? '';
    // Earlier rows are folded below the caret row, while the full buffer survives.
    expect(frame).toContain('↑ 1');
    expect(frame).toContain('END');
    expect(countOccurrences(frame, '╭')).toBe(1);
    expect(frame.split('\n').findIndex((row) => row.startsWith('╭')) + 1)
      .toBe(frame.split('\n').findIndex((row) => row.includes('END')));
    // The caret row and folding indicator stay inside the terminal width.
    const boxRows = frame.split('\n').filter((row) => row.startsWith('│'));
    expect(boxRows.length).toBeGreaterThan(1);
    for (const row of boxRows) {
      expect(row.length).toBeLessThanOrEqual(100);
    }

    app.stdin.write(ENTER);
    await flushFrames();
    expect(conversation.submitCalls[0]?.text).toBe(draft);
    app.unmount();
  });

  it('should walk the lines of a multi-line draft before reaching the history', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    await flushFrames();

    app.stdin.write('first line');
    await flushFrames();
    app.stdin.write(ALT_ENTER);
    await flushFrames();
    app.stdin.write('second line');
    await flushFrames();

    // Up lands on the line above, clamped to its end, so the typed mark shows
    // where the caret actually went.
    app.stdin.write(ARROW_UP);
    await flushFrames();
    app.stdin.write('!');
    await flushFrames();
    app.stdin.write(ENTER);
    await flushFrames();

    expect(conversation.submitCalls[0]?.text).toBe('first line!\nsecond line');

    app.unmount();
  });

  it('should reach the history from the first line of a multi-line draft', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    await flushFrames();

    app.stdin.write('remembered');
    await flushFrames();
    app.stdin.write(ENTER);
    await flushFrames();
    conversation.resolveWith({ kind: 'assistant_response', content: 'ok' });
    await flushFrames();

    app.stdin.write('top');
    await flushFrames();
    app.stdin.write(ALT_ENTER);
    await flushFrames();
    app.stdin.write('bottom');
    await flushFrames();

    // First Up moves onto 'top'; the second has no line above and recalls.
    app.stdin.write(ARROW_UP);
    await flushFrames();
    app.stdin.write(ARROW_UP);
    await flushFrames();
    app.stdin.write(ENTER);
    await flushFrames();

    expect(conversation.submitCalls[1]?.text).toBe('remembered');

    app.unmount();
  });

  it('should cut to the end of the line on Ctrl+K', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    await flushFrames();

    app.stdin.write('keep this cut that');
    await flushFrames();
    for (let index = 0; index < 8; index += 1) {
      app.stdin.write(ARROW_LEFT);
    }
    await flushFrames();
    app.stdin.write(CTRL_K);
    await flushFrames();

    expect(app.lastFrame() ?? '').toContain(visiblePromptLine('keep this '));
    expect(app.lastFrame() ?? '').not.toContain('cut that');

    app.stdin.write(ENTER);
    await flushFrames();
    expect(conversation.submitCalls[0]?.text).toBe('keep this');

    app.unmount();
  });

  it('should start with the carried draft and its caret where it was left', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn(), {
      initialDraft: { text: 'half typed', cursor: 5 },
    });
    await flushFrames();

    expect(app.lastFrame() ?? '').toContain(visiblePromptLine('half typed', 5));

    // Typing continues from the caret, not from the end of the restored line.
    app.stdin.write('X');
    await flushFrames();
    expect(app.lastFrame() ?? '').toContain(visiblePromptLine('half Xtyped', 6));

    app.unmount();
  });

  it('should render the seeded transcript and the prompt hint', async () => {
    const app = renderConversation(
      createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS),
      'chat',
      vi.fn(),
    );
    await flushFrames();

    const frame = app.lastFrame() ?? '';
    expect(frame).toContain('Interactive mode - describe your task.');
    // The marker column stands in for the speaker; there is no heading row.
    expect(frame).toContain('❯ seeded task');
    expect(frame).not.toContain('You');
    expect(frame).toContain('Enter send');

    app.unmount();
  });

  it('should show the complete English key hint within 80 columns', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const stdout = new ResizableOutput(80, 20);
    const terminal = new Terminal({ allowProposedApi: true, cols: 80, rows: 20, convertEol: true });
    let app: ReturnType<typeof renderInk> | undefined;
    try {
      app = renderInk(<ConversationView
        ui={UI} lang="en" conversation={conversation} userMessageColors={FALLBACK_USER_MESSAGE_COLORS}
        initialEntries={INITIAL_ENTRIES}
        submitMode="chat" autoSubmit={false} initialHistory={[]}
        initialDraft={undefined}
        initialQueue={[]} residentSession={false} modelLabel={() => MODEL_LABEL} onExit={() => undefined}
      />, {
        stdout: stdout as unknown as NodeJS.WriteStream, stderr: new PassThrough() as unknown as NodeJS.WriteStream,
        stdin: createTestInput(), exitOnCtrlC: false, interactive: true, patchConsole: false,
      });
      await waitForOutput(stdout, (value) => stripAnsi(value).includes('Enter'), 'the key hint');
      await app.waitUntilRenderFlush();
      await writeTerminalFrames(terminal, stdout.frames);
      const screen = getVisibleTerminalText(terminal, stdout.rows);
      const hintRow = screen.split('\n').find((row) => row.includes('Enter')) ?? '';
      expect(hintRow).toContain(UI.hint);
      expect(stringWidth(hintRow.trimEnd())).toBeLessThanOrEqual(80);
    } finally {
      app?.unmount();
      await app?.waitUntilExit();
      app?.cleanup();
      terminal.dispose();
    }
  });

  it('should submit the draft on Enter and show the streamed tail while in flight', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    try {
      await flushFrames();

      app.stdin.write('hi');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();

      expect(conversation.submitCalls).toHaveLength(1);
      expect(conversation.submitCalls[0]?.text).toBe('hi');
      expect(conversation.submitCalls[0]?.abortSignal.aborted).toBe(false);

      conversation.submitCalls[0]?.onAssistantChunk('streamed tail');
      await flushFrames();
      expect(app.lastFrame() ?? '').toContain('streamed tail');
      expect(app.lastFrame() ?? '').toContain(UI.responding);

      conversation.resolveWith({ kind: 'assistant_response', content: 'final answer' });
      await flushFrames();

      const frame = app.lastFrame() ?? '';
      expect(frame).toContain('final answer');
      expect(frame).not.toContain('streamed tail');
      expect(frame).not.toContain('Thinking...');
    } finally {
      app.unmount();
    }
  });

  it('should show the assistant marker at most once per frame across the streaming hand-off', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    await flushFrames();

    app.stdin.write('hi');
    await flushFrames();
    app.stdin.write(ENTER);
    await flushFrames();

    conversation.submitCalls[0]?.onAssistantChunk('partial answer');
    await flushFrames();

    // While streaming, the live tail carries no marker; only the committed entry does.
    expect(app.lastFrame() ?? '').toContain('partial answer');
    expect(app.lastFrame() ?? '').not.toContain('●');

    conversation.resolveWith({ kind: 'assistant_response', content: 'partial answer done' });
    await flushFrames();

    // Each frame is a full snapshot, so the marker must never appear twice within one.
    const perFrameMarkers = app.frames.map((frame) => (frame.match(/●/g) ?? []).length);
    expect(Math.max(...perFrameMarkers)).toBe(1);
    expect(app.lastFrame() ?? '').toContain('● partial answer done');
    expect(app.lastFrame() ?? '').toContain('partial answer done');

    app.unmount();
  });

  it('should keep the frame bounded while a long response streams', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    await flushFrames();

    app.stdin.write('hi');
    await flushFrames();
    app.stdin.write(ENTER);
    await flushFrames();

    conversation.submitCalls[0]?.onAssistantChunk(
      Array.from({ length: 200 }, (_, index) => `line ${index}`).join('\n'),
    );
    await flushFrames();

    const frame = app.lastFrame() ?? '';
    expect(frame.split('\n').length).toBeLessThan(20);
    expect(frame).toContain('line 199');
    expect(frame).not.toContain('line 100');

    app.unmount();
  });

  it('should strip terminal control sequences from the stream and the committed reply', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    await flushFrames();

    app.stdin.write('hi');
    await flushFrames();
    app.stdin.write(ENTER);
    await flushFrames();

    const sink = conversation.submitCalls[0]?.onAssistantChunk;
    expect(sink).toBeDefined();
    sink!('\x1b[31mstreamed tail');
    await flushFrames();
    expect(app.lastFrame() ?? '').toContain('streamed tail');

    // An unterminated sequence is withheld until its remaining bytes arrive.
    sink!(' \x1b]52;c;cGF5bG9hZA==');
    await flushFrames();

    conversation.resolveWith({
      kind: 'assistant_response',
      content: '\x1b]52;c;cGF5bG9hZA==\x07red reply',
    });
    await flushFrames();

    const allFrames = app.frames.join('\n');
    expect(allFrames).not.toContain('\x1b');
    expect(allFrames).not.toContain('cGF5bG9hZA==');
    expect(app.lastFrame() ?? '').toContain('red reply');

    app.unmount();
  });

  it('should strip terminal control sequences from an error notice', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    await flushFrames();

    app.stdin.write('hi');
    await flushFrames();
    app.stdin.write(ENTER);
    await flushFrames();

    conversation.resolveWith({
      kind: 'error',
      message: '\x1b]52;c;cGF5bG9hZA==\x07\x1b[31mprovider exploded',
    });
    await flushFrames();

    const frame = app.lastFrame() ?? '';
    expect(frame).toContain('provider exploded');
    expect(frame).not.toContain('\x1b');
    expect(frame).not.toContain('cGF5bG9hZA==');

    app.unmount();
  });

  it('should report a rejected submission as a failed exit instead of hanging', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setInterval', 'clearInterval'] });
    const initialTimers = vi.getTimerCount();
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const onExit = vi.fn();
    const app = renderConversation(conversation, 'chat', onExit);
    try {
      await flushFrames();
      app.stdin.write('hi');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
      vi.advanceTimersByTime(2_000);
      await flushFrames();
      expect(statusRows(app.lastFrame() ?? '')[0]).toMatch(/\b2s\b/);

      const failure = new Error('provider crashed');
      conversation.rejectWith(failure);
      await flushFrames();

      expect(onExit).toHaveBeenCalledExactlyOnceWith({ kind: 'failed', error: failure }, expect.objectContaining({ history: expect.any(Array) }));
      expect(statusRows(app.lastFrame() ?? '')).toEqual([]);
      await vi.waitFor(() => expect(vi.getTimerCount()).toBe(initialTimers));
      const frame = app.lastFrame();
      vi.advanceTimersByTime(3_000);
      await flushFrames();
      expect(app.lastFrame()).toBe(frame);
      expect(vi.getTimerCount()).toBe(initialTimers);
    } finally {
      app.unmount();
      vi.useRealTimers();
    }
  });

  it('should cancel on Ctrl+D with a draft in the buffer, like the readline editor', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const onExit = vi.fn();
    const app = renderConversation(conversation, 'chat', onExit);
    await flushFrames();

    app.stdin.write('half-written task');
    await flushFrames();
    app.stdin.write(CTRL_D);
    await flushFrames();

    expect(onExit).toHaveBeenCalledExactlyOnceWith(
      { kind: 'result', result: { action: 'cancel', task: '' } },
      expect.objectContaining({ history: expect.any(Array) }),
    );
    expect(conversation.submitCalls).toHaveLength(0);

    app.unmount();
  });

  it('should clear the draft on Ctrl+C without exiting, submitting, or ending the screen', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const onExit = vi.fn();
    const app = renderConversation(conversation, 'chat', onExit);
    await flushFrames();

    app.stdin.write('half-written message');
    await flushFrames();
    expect(app.lastFrame() ?? '').toContain(visiblePromptLine('half-written message'));

    app.stdin.write(CTRL_C);
    await flushFrames();

    const frame = app.lastFrame() ?? '';
    expect(frame).not.toContain('half-written message');
    expect(frame).toContain(UI.placeholder);
    expect(onExit).not.toHaveBeenCalled();
    expect(conversation.submitCalls).toHaveLength(0);

    app.stdin.write('next message');
    await flushFrames();
    expect(app.lastFrame() ?? '').toContain(visiblePromptLine('next message'));
    app.stdin.write(ENTER);
    await flushFrames();
    expect(conversation.submitCalls).toHaveLength(1);
    expect(conversation.submitCalls[0]?.text).toBe('next message');

    app.unmount();
  });

  it.each([
    ['spaces only', '   '],
    ['newline only', '\n'],
    ['multiline', 'first line\nsecond line'],
    ['image placeholder', PASTED_IMAGE_PLACEHOLDER],
  ])('should clear %s as a non-empty draft on Ctrl+C without exiting', async (_name, draft) => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const onExit = vi.fn();
    const app = renderConversation(conversation, 'chat', onExit, {
      initialDraft: { text: draft, cursor: draft.length },
    });
    await flushFrames();
    expect(app.lastFrame() ?? '').not.toContain(UI.placeholder);

    app.stdin.write(CTRL_C);
    await flushFrames();

    expect(app.lastFrame() ?? '').toContain(UI.placeholder);
    expect(onExit).not.toHaveBeenCalled();
    expect(conversation.submitCalls).toHaveLength(0);
    app.unmount();
  });

  it('should leave on the second Ctrl+C after clearing the draft and hand over no draft', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const onExit = vi.fn();
    const app = renderConversation(conversation, 'chat', onExit, { initialHistory: ['previous'] });
    await flushFrames();

    app.stdin.write('cleared draft');
    await flushFrames();
    app.stdin.write(CTRL_C);
    await flushFrames();
    expect(onExit).not.toHaveBeenCalled();
    expect(app.lastFrame() ?? '').toContain(UI.placeholder);

    app.stdin.write(CTRL_C);
    await vi.waitFor(() => expect(onExit).toHaveBeenCalledOnce());
    expect(onExit.mock.calls[0]![0]).toEqual({ kind: 'result', result: { action: 'cancel', task: '' } });
    const handoff = onExit.mock.calls[0]![1];
    expect(handoff.draft).toBeUndefined();
    expect(handoff.history).toEqual(['previous']);
    expect(conversation.submitCalls).toHaveLength(0);
    app.unmount();
  });

  it('should exit immediately on Ctrl+C with a draft while a cancellation is in progress', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const onExit = vi.fn();
    const app = renderConversation(conversation, 'chat', onExit);
    await flushFrames();

    app.stdin.write('first question');
    await flushFrames();
    app.stdin.write(ENTER);
    await flushFrames();
    app.stdin.write('draft kept through cancel');
    await flushFrames();
    expect(app.lastFrame() ?? '').toContain(visiblePromptLine('draft kept through cancel'));

    app.stdin.write(CTRL_D);
    await flushFrames();
    expect(onExit).not.toHaveBeenCalled();
    expect(app.lastFrame() ?? '').toContain('draft kept through cancel');

    app.stdin.write(CTRL_C);
    await flushFrames();

    expect(onExit).toHaveBeenCalledExactlyOnceWith(
      { kind: 'result', result: { action: 'cancel', task: '' } },
      expect.objectContaining({ history: expect.any(Array) }),
    );
    expect(conversation.submitCalls[0]?.abortSignal.aborted).toBe(true);
    app.unmount();
  });

  it('should keep submission history after Ctrl+C clears the draft and close completions', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const onExit = vi.fn();
    const app = renderConversation(conversation, 'chat', onExit, { initialHistory: ['remembered'] });
    await flushFrames();

    app.stdin.write('/');
    await flushFrames();
    expect(app.lastFrame() ?? '').toContain('/cancel');

    app.stdin.write(CTRL_C);
    await flushFrames();
    expect(app.lastFrame() ?? '').not.toContain('/cancel');
    expect(app.lastFrame() ?? '').toContain(UI.placeholder);
    expect(onExit).not.toHaveBeenCalled();

    app.stdin.write(ARROW_UP);
    await flushFrames();
    expect(app.lastFrame() ?? '').toContain(visiblePromptLine('remembered'));
    expect(conversation.submitCalls).toHaveLength(0);
    app.unmount();
  });

  it('should clear a typed image draft on Ctrl+C and send no attachment on the next message', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    await flushFrames();

    app.stdin.write(INLINE_IMAGE_PASTE);
    await flushFrames();
    expect(conversation.savedImages).toHaveLength(1);
    expect(app.lastFrame() ?? '').toContain(visiblePromptLine(PASTED_IMAGE_PLACEHOLDER));

    app.stdin.write(CTRL_C);
    await flushFrames();
    expect(app.lastFrame() ?? '').not.toContain(PASTED_IMAGE_PLACEHOLDER);
    expect(app.lastFrame() ?? '').toContain(UI.placeholder);

    app.stdin.write('plain follow-up');
    await flushFrames();
    app.stdin.write(ENTER);
    await flushFrames();
    expect(conversation.submitCalls).toHaveLength(1);
    expect(conversation.submitCalls[0]?.text).toBe('plain follow-up');
    expect(conversation.submitCalls[0]?.text).not.toContain(PASTED_IMAGE_PLACEHOLDER);
    app.unmount();
  });

  it('should not send a cleared image attachment to the provider on the next message', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'takt-cv-image-clear-'));
    const store = createImageAttachmentStore({ tmpRoot, sessionId: 'image-clear' });
    const call = vi.fn<ProviderAgent['call']>().mockResolvedValue({
      persona: 'interactive', status: 'done', content: 'answer', timestamp: new Date(),
    });
    const conversation = createTuiConversation({
      cwd: tmpRoot,
      plan: {
        ctx: {
          provider: makeProvider({ supportsNativeImageInput: true, setup: () => ({ call }) }),
          providerType: 'mock', model: 'test-model', lang: 'en',
          personaName: 'interactive', sessionId: undefined,
        },
        strategy: {
          systemPrompt: 'system', formalSpec: false, modelCheckTimeoutSeconds: 300,
          allowedTools: [], transformPrompt: (message: string) => message,
          introMessage: 'Interactive mode',
        },
      },
      attachmentStore: store,
      persistSession: false,
    });
    const app = renderConversation(conversation, 'chat', vi.fn());
    try {
      await flushFrames();
      app.stdin.write(INLINE_IMAGE_PASTE);
      await flushFrames();
      expect(app.lastFrame() ?? '').toContain(PASTED_IMAGE_PLACEHOLDER);

      app.stdin.write(CTRL_C);
      await flushFrames();
      expect(app.lastFrame() ?? '').toContain(UI.placeholder);

      app.stdin.write('plain follow-up');
      await flushFrames();
      app.stdin.write(ENTER);
      await vi.waitFor(() => expect(call).toHaveBeenCalledOnce(), { timeout: 10_000 });
      const prompt = call.mock.calls[0]?.[0] ?? '';
      const attachments = call.mock.calls[0]?.[1]?.imageAttachments ?? [];
      expect(prompt).not.toContain(PASTED_IMAGE_PLACEHOLDER);
      expect(attachments).toEqual([]);
    } finally {
      app.unmount();
      cleanupImageAttachmentStore(store);
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('should discard a pending image paste when Ctrl+C clears the draft', async () => {
    let releaseSave!: (placeholder: string) => void;
    const conversation = {
      ...createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS),
      saveInlineImage: () => new Promise<string>((resolve) => {
        releaseSave = resolve;
      }),
    };
    const onExit = vi.fn();
    const app = renderConversation(conversation, 'chat', onExit);
    await flushFrames();

    app.stdin.write('draft');
    await flushFrames();
    app.stdin.write(INLINE_IMAGE_PASTE);
    await flushFrames();
    expect(app.lastFrame() ?? '').toContain(visiblePromptLine('draft'));

    app.stdin.write(CTRL_C);
    await flushFrames();
    expect(onExit).not.toHaveBeenCalled();
    expect(app.lastFrame() ?? '').toContain(UI.placeholder);

    releaseSave(PASTED_IMAGE_PLACEHOLDER);
    await flushFrames();
    expect(app.lastFrame() ?? '').not.toContain(PASTED_IMAGE_PLACEHOLDER);
    expect(app.lastFrame() ?? '').toContain(UI.placeholder);

    app.stdin.write('next');
    await flushFrames();
    app.stdin.write(ENTER);
    await flushFrames();
    expect(conversation.submitCalls[0]?.text).toBe('next');
    app.unmount();
  });

  it.each([1, 2])('should discard a split inline image continuation arriving in %i event(s) after Ctrl+C and send only later input', async (events) => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const onExit = vi.fn();
    const app = renderConversation(conversation, 'chat', onExit);
    try {
      await flushFrames();
      app.stdin.write('draft');
      await flushFrames();
      writeIncompleteInlineImage(app);
      await flushFrames();
      app.stdin.write(CTRL_C);
      await flushFrames();
      expect(app.lastFrame() ?? '').toContain(UI.placeholder);
      expect(onExit).not.toHaveBeenCalled();

      const continuation = 'iVBORw0KGgo=';
      if (events === 1) {
        app.stdin.write(continuation);
      } else {
        app.stdin.write(continuation.slice(0, 5));
        await flushFrames();
        app.stdin.write(continuation.slice(5));
      }
      await flushFrames();
      app.stdin.write('\x07');
      await flushFrames();

      const frame = app.lastFrame() ?? '';
      expect(frame).not.toContain('iVBOR');
      expect(frame).not.toContain('w0KGgo=');
      expect(frame).not.toContain(PASTED_IMAGE_PLACEHOLDER);
      expect(frame).toContain(UI.placeholder);
      expect(conversation.savedImages).toHaveLength(0);
      expect(conversation.submitCalls).toHaveLength(0);
      expect(onExit).not.toHaveBeenCalled();

      app.stdin.write(ENTER);
      await flushFrames();
      expect(conversation.submitCalls).toHaveLength(0);

      app.stdin.write('next message');
      await flushFrames();
      expect(app.lastFrame() ?? '').toContain(visiblePromptLine('next message'));
      app.stdin.write(ENTER);
      await flushFrames();
      expect(conversation.submitCalls).toHaveLength(1);
      expect(conversation.submitCalls[0]?.text).toBe('next message');
      expect(onExit).not.toHaveBeenCalled();
    } finally {
      app.unmount();
    }
  });

  it('should discard an image header continuation with spaces and parentheses after Ctrl+C clears an interrupted image header', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const onExit = vi.fn();
    const app = renderConversation(conversation, 'chat', onExit);
    try {
      await flushFrames();
      app.stdin.write('draft');
      await flushFrames();
      app.stdin.write('\x1b]');
      app.stdin.write('1337;File=');
      await flushFrames();
      app.stdin.write(CTRL_C);
      await flushFrames();
      expect(app.lastFrame() ?? '').toContain(UI.placeholder);
      expect(onExit).not.toHaveBeenCalled();

      app.stdin.write('name=shot (1).png;size=8:iVBORw0KGgo=\x07');
      await flushFrames();

      const frame = app.lastFrame() ?? '';
      expect(frame).toContain(UI.placeholder);
      expect(frame).not.toContain('name=');
      expect(frame).not.toContain('shot (1)');
      expect(frame).not.toContain('iVBORw0KGgo');
      expect(frame).not.toContain('size=8');
      expect(conversation.savedImages).toHaveLength(0);
      expect(conversation.submitCalls).toHaveLength(0);
      expect(onExit).not.toHaveBeenCalled();

      app.stdin.write('after');
      await flushFrames();
      expect(app.lastFrame() ?? '').toContain(visiblePromptLine('after'));
      app.stdin.write(ENTER);
      await flushFrames();
      expect(conversation.submitCalls).toHaveLength(1);
      expect(conversation.submitCalls[0]?.text).toBe('after');
      expect(conversation.savedImages).toHaveLength(0);
    } finally {
      app.unmount();
    }
  });

  it('should discard a split image header continuation after Ctrl+C clears an interrupted image header and send only later input', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const onExit = vi.fn();
    const app = renderConversation(conversation, 'chat', onExit);
    try {
      await flushFrames();
      app.stdin.write('draft');
      await flushFrames();
      app.stdin.write('\x1b]');
      app.stdin.write('1337;File=inline=1;');
      await flushFrames();
      app.stdin.write(CTRL_C);
      await flushFrames();
      expect(app.lastFrame() ?? '').toContain(UI.placeholder);
      expect(onExit).not.toHaveBeenCalled();

      for (const fragment of ['name=shot (1', ').png:iVBO', 'Rw0KGgo\x07']) {
        app.stdin.write(fragment);
        await flushFrames();
      }

      const frame = app.lastFrame() ?? '';
      expect(frame).toContain(UI.placeholder);
      expect(frame).not.toContain('name=shot');
      expect(frame).not.toContain('shot (1');
      expect(frame).not.toContain(').png');
      expect(frame).not.toContain('iVBO');
      expect(frame).not.toContain('Rw0KGgo');
      expect(frame).not.toContain(PASTED_IMAGE_PLACEHOLDER);
      expect(conversation.savedImages).toHaveLength(0);
      expect(conversation.submitCalls).toHaveLength(0);
      expect(onExit).not.toHaveBeenCalled();

      app.stdin.write('next message');
      await flushFrames();
      expect(app.lastFrame() ?? '').toContain(visiblePromptLine('next message'));
      app.stdin.write(ENTER);
      await flushFrames();
      expect(conversation.submitCalls).toHaveLength(1);
      expect(conversation.submitCalls[0]?.text).toBe('next message');
      expect(conversation.savedImages).toHaveLength(0);
      expect(onExit).not.toHaveBeenCalled();
    } finally {
      app.unmount();
    }
  });

  it('should accept an ordinary sentence after Ctrl+C clears an interrupted image draft that stopped inside a header parameter', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const onExit = vi.fn();
    const app = renderConversation(conversation, 'chat', onExit);
    try {
      await flushFrames();
      app.stdin.write('draft');
      await flushFrames();
      app.stdin.write('\x1b]');
      app.stdin.write('1337;File=inline=1;name=shot');
      await flushFrames();
      app.stdin.write(CTRL_C);
      await flushFrames();
      expect(app.lastFrame() ?? '').toContain(UI.placeholder);
      expect(onExit).not.toHaveBeenCalled();

      app.stdin.write('next message!');
      await flushFrames();

      expect(app.lastFrame() ?? '').toContain(visiblePromptLine('next message!'));
      expect(conversation.submitCalls).toHaveLength(0);
      expect(conversation.savedImages).toHaveLength(0);
      expect(onExit).not.toHaveBeenCalled();
      app.stdin.write(ENTER);
      await flushFrames();
      expect(conversation.submitCalls).toHaveLength(1);
      expect(conversation.submitCalls[0]?.text).toBe('next message!');
      expect(onExit).not.toHaveBeenCalled();
    } finally {
      app.unmount();
    }
  });

  it('should accept an ordinary ASCII sentence after Ctrl+C clears an interrupted image draft', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    try {
      await flushFrames();
      app.stdin.write('draft');
      await flushFrames();
      writeIncompleteInlineImage(app);
      await flushFrames();
      app.stdin.write(CTRL_C);
      await flushFrames();
      expect(app.lastFrame() ?? '').toContain(UI.placeholder);

      app.stdin.write('next message!');
      await flushFrames();

      expect(app.lastFrame() ?? '').toContain(visiblePromptLine('next message!'));
      app.stdin.write(ENTER);
      await flushFrames();
      expect(conversation.submitCalls).toHaveLength(1);
      expect(conversation.submitCalls[0]?.text).toBe('next message!');
      expect(conversation.savedImages).toHaveLength(0);
    } finally {
      app.unmount();
    }
  });

  it('should accept text after an interrupted image terminator as ordinary draft input', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    try {
      await flushFrames();
      app.stdin.write('draft');
      await flushFrames();
      writeIncompleteInlineImage(app);
      await flushFrames();
      app.stdin.write(CTRL_C);
      await flushFrames();

      app.stdin.write('iVBORw0KGgo=\x07after');
      await flushFrames();

      expect(app.lastFrame() ?? '').toContain(visiblePromptLine('after'));
      expect(conversation.savedImages).toHaveLength(0);
      app.stdin.write(ENTER);
      await flushFrames();
      expect(conversation.submitCalls).toHaveLength(1);
      expect(conversation.submitCalls[0]?.text).toBe('after');
    } finally {
      app.unmount();
    }
  });

  it('should accept single-character inputs after an interrupted image and submit them', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    try {
      await flushFrames();
      app.stdin.write('draft');
      await flushFrames();
      writeIncompleteInlineImage(app);
      await flushFrames();
      app.stdin.write(CTRL_C);
      await flushFrames();

      for (const character of ['a', 'b', 'c']) {
        app.stdin.write(character);
        await flushFrames();
      }

      expect(app.lastFrame() ?? '').toContain(visiblePromptLine('abc'));
      app.stdin.write(ENTER);
      await flushFrames();
      expect(conversation.submitCalls).toHaveLength(1);
      expect(conversation.submitCalls[0]?.text).toBe('abc');
    } finally {
      app.unmount();
    }
  });

  it('should accept Japanese input after an interrupted image and submit it', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    try {
      await flushFrames();
      app.stdin.write('draft');
      await flushFrames();
      writeIncompleteInlineImage(app);
      await flushFrames();
      app.stdin.write(CTRL_C);
      await flushFrames();

      app.stdin.write('日本語');
      await flushFrames();

      expect(app.lastFrame() ?? '').toContain(visiblePromptLine('日本語'));
      app.stdin.write(ENTER);
      await flushFrames();
      expect(conversation.submitCalls).toHaveLength(1);
      expect(conversation.submitCalls[0]?.text).toBe('日本語');
    } finally {
      app.unmount();
    }
  });

  it('should start a new inline image when its opener arrives while discarding an interrupted image', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    try {
      await flushFrames();
      app.stdin.write('draft');
      await flushFrames();
      writeIncompleteInlineImage(app);
      await flushFrames();
      app.stdin.write(CTRL_C);
      await flushFrames();

      app.stdin.write(INLINE_IMAGE_PASTE);
      await flushFrames();

      const frame = app.lastFrame() ?? '';
      expect(conversation.savedImages).toHaveLength(1);
      expect(conversation.savedImages[0]?.data.equals(INLINE_IMAGE_DATA)).toBe(true);
      expect(frame).toContain(visiblePromptLine(PASTED_IMAGE_PLACEHOLDER));
      expect(frame).not.toContain(']1337');
      expect(frame).not.toContain('1337;File=');
      app.stdin.write(ENTER);
      await flushFrames();
      expect(conversation.submitCalls).toHaveLength(1);
      expect(conversation.submitCalls[0]?.text).toBe(PASTED_IMAGE_PLACEHOLDER);
    } finally {
      app.unmount();
    }
  });

  it.each([
    ['an arrow key', ARROW_LEFT],
    ['a Ctrl chord', CTRL_K],
  ])('should keep discarding a cleared image after %s and accept what is typed next', async (_label, keySequence) => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    try {
      await flushFrames();
      app.stdin.write('draft');
      await flushFrames();
      writeIncompleteInlineImage(app);
      await flushFrames();
      app.stdin.write(CTRL_C);
      await flushFrames();

      app.stdin.write(keySequence);
      await flushFrames();
      app.stdin.write('iVBORw0KGgo=');
      await flushFrames();

      const afterContinuation = app.lastFrame() ?? '';
      expect(afterContinuation).toContain(UI.placeholder);
      expect(afterContinuation).not.toContain('iVBORw0KGgo=');

      for (const character of 'next') {
        app.stdin.write(character);
        await flushFrames();
      }

      expect(app.lastFrame() ?? '').toContain(visiblePromptLine('next'));
      app.stdin.write(ENTER);
      await flushFrames();
      expect(conversation.submitCalls).toHaveLength(1);
      expect(conversation.submitCalls[0]?.text).toBe('next');
    } finally {
      app.unmount();
    }
  });

  it('should resume accepting input after a bracketed paste ends image discarding', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    try {
      await flushFrames();
      app.stdin.write('draft');
      await flushFrames();
      writeIncompleteInlineImage(app);
      await flushFrames();
      app.stdin.write(CTRL_C);
      await flushFrames();

      app.stdin.write('\x1b[200~pasted\x1b[201~');
      await flushFrames();
      app.stdin.write(' more');
      await flushFrames();

      expect(app.lastFrame() ?? '').toContain(visiblePromptLine('pasted more'));
      app.stdin.write(ENTER);
      await flushFrames();
      expect(conversation.submitCalls).toHaveLength(1);
      expect(conversation.submitCalls[0]?.text).toBe('pasted more');
    } finally {
      app.unmount();
    }
  });

  it('should exit immediately on Ctrl+C while discarding an interrupted image and the draft is empty', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const onExit = vi.fn();
    const app = renderConversation(conversation, 'chat', onExit);
    try {
      await flushFrames();
      app.stdin.write('draft');
      await flushFrames();
      writeIncompleteInlineImage(app);
      await flushFrames();
      app.stdin.write(CTRL_C);
      await flushFrames();
      expect(onExit).not.toHaveBeenCalled();
      expect(app.lastFrame() ?? '').toContain(UI.placeholder);

      app.stdin.write(CTRL_C);
      await flushFrames();

      expect(onExit).toHaveBeenCalledExactlyOnceWith(
        { kind: 'result', result: { action: 'cancel', task: '' } },
        expect.objectContaining({ history: expect.any(Array) }),
      );
      expect(conversation.submitCalls).toHaveLength(0);
      expect(conversation.savedImages).toHaveLength(0);
    } finally {
      app.unmount();
    }
  });

  it('should cancel on Ctrl+C while idle', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const onExit = vi.fn();
    const app = renderConversation(conversation, 'chat', onExit);
    await flushFrames();

    app.stdin.write(CTRL_C);
    await flushFrames();

    expect(onExit).toHaveBeenCalledExactlyOnceWith(
      { kind: 'result', result: { action: 'cancel', task: '' } },
      expect.objectContaining({ history: expect.any(Array) }),
    );
    expect(conversation.submitCalls).toHaveLength(0);

    app.unmount();
  });

  it('should abort an in-flight submission on Ctrl+C and exit only once it settles', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const onExit = vi.fn();
    const app = renderConversation(conversation, 'chat', onExit);
    await flushFrames();

    app.stdin.write('hi');
    await flushFrames();
    app.stdin.write(ENTER);
    await flushFrames();

    app.stdin.write(CTRL_C);
    await flushFrames();

    expect(conversation.submitCalls[0]?.abortSignal.aborted).toBe(true);
    expect(onExit).not.toHaveBeenCalled();

    conversation.resolveWith({ kind: 'error', message: 'aborted' });
    await flushFrames();

    expect(onExit).toHaveBeenCalledExactlyOnceWith(
      { kind: 'result', result: { action: 'cancel', task: '' } },
      expect.objectContaining({ history: expect.any(Array) }),
    );
    expect(app.lastFrame() ?? '').not.toContain('aborted');

    app.unmount();
  });

  it('should force the exit on a second Ctrl+C when the provider ignores the abort', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const onExit = vi.fn();
    const app = renderConversation(conversation, 'chat', onExit);
    await flushFrames();

    app.stdin.write('hi');
    await flushFrames();
    app.stdin.write(ENTER);
    await flushFrames();

    app.stdin.write(CTRL_C);
    await flushFrames();
    expect(conversation.submitCalls[0]?.abortSignal.aborted).toBe(true);
    expect(onExit).not.toHaveBeenCalled();

    app.stdin.write(CTRL_C);
    await flushFrames();

    expect(onExit).toHaveBeenCalledExactlyOnceWith(
      { kind: 'result', result: { action: 'cancel', task: '' } },
      expect.objectContaining({ history: expect.any(Array) }),
    );

    app.unmount();
  });

  it('should abort and ignore a late response when the tree is unmounted from outside', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const onExit = vi.fn();
    const app = renderConversation(conversation, 'chat', onExit);
    await flushFrames();

    app.stdin.write('hi');
    await flushFrames();
    app.stdin.write(ENTER);
    await flushFrames();

    app.unmount();
    await flushFrames();
    expect(conversation.submitCalls[0]?.abortSignal.aborted).toBe(true);

    const framesBeforeLateResponse = app.frames.length;
    conversation.submitCalls[0]?.onAssistantChunk('late chunk');
    conversation.resolveWith({ kind: 'assistant_response', content: 'late answer' });
    await flushFrames();

    expect(onExit).not.toHaveBeenCalled();
    expect(app.frames).toHaveLength(framesBeforeLateResponse);
  });

  const LOCAL_COMMAND_EXITS: readonly {
    readonly name: string;
    readonly input: string;
    readonly command: TuiLocalCommand;
    readonly expected: ConversationExit;
  }[] = [
    {
      name: 'cancel',
      input: '/cancel',
      command: { kind: 'cancel' },
      expected: { kind: 'result', result: { action: 'cancel', task: '' } },
    },
    {
      name: 'execute',
      input: '/accept',
      command: { kind: 'execute', task: 'run it' },
      expected: { kind: 'result', result: { action: 'execute', task: 'run it' } },
    },
    {
      name: 'choose_action',
      input: '/retry',
      command: { kind: 'choose_action', task: 'previous order', origin: 'retry' },
      expected: { kind: 'choose_action', task: 'previous order', origin: 'retry' },
    },
    {
      name: 'resume_session',
      input: '/resume',
      command: { kind: 'resume_session' },
      expected: { kind: 'resume_session' },
    },
  ];

  it.each(LOCAL_COMMAND_EXITS)(
    'should exit with the $name outcome the conversation resolved locally',
    async ({ input, command, expected }) => {
      const conversation = createScriptedConversation(
        new Map([[input, command]]),
        NO_ORDER_COMMANDS,
      );
      const onExit = vi.fn();
      const app = renderConversation(conversation, 'chat', onExit);
      await flushFrames();

      app.stdin.write(input);
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();

      expect(onExit).toHaveBeenCalledExactlyOnceWith(expected, expect.objectContaining({ history: expect.any(Array) }));
      expect(conversation.submitCalls).toHaveLength(0);
      // Resuming is the surrounding TUI's job; this view only reports the intent.
      expect(conversation.resumedSessions).toHaveLength(0);
      expect(app.frames.join('\n')).not.toContain('Thinking...');

      app.unmount();
    },
  );

  it('should publish the command path only where the mode records it', async () => {
    const command: TuiLocalCommand = { kind: 'execute', task: 'previous order', origin: 'replay' };
    const plain = createScriptedConversation(new Map([['/replay', command]]), NO_ORDER_COMMANDS);
    const plainExit = vi.fn();
    const plainApp = renderConversation(plain, 'chat', plainExit);
    await flushFrames();
    plainApp.stdin.write('/replay');
    await flushFrames();
    plainApp.stdin.write(ENTER);
    await flushFrames();

    expect(plainExit).toHaveBeenCalledExactlyOnceWith(
      { kind: 'result', result: { action: 'execute', task: 'previous order' } },
      expect.anything(),
    );
    plainApp.unmount();

    const recording = {
      ...createScriptedConversation(new Map([['/replay', command]]), NO_ORDER_COMMANDS),
      tracksResultSource: true,
    };
    const recordingExit = vi.fn();
    const recordingApp = renderConversation(recording, 'chat', recordingExit);
    await flushFrames();
    recordingApp.stdin.write('/replay');
    await flushFrames();
    recordingApp.stdin.write(ENTER);
    await flushFrames();

    // The caller decides what to do with the task by where it came from.
    expect(recordingExit).toHaveBeenCalledExactlyOnceWith(
      { kind: 'result', result: { action: 'execute', task: 'previous order', source: 'replay' } },
      expect.anything(),
    );
    recordingApp.unmount();
  });

  it('should render a local notice and stay in the conversation', async () => {
    const conversation = createScriptedConversation(
      new Map<string, TuiLocalCommand>([
        ['/accept', { kind: 'notice', message: 'No assistant response found.' }],
      ]),
      NO_ORDER_COMMANDS,
    );
    const onExit = vi.fn();
    const app = renderConversation(conversation, 'chat', onExit);
    await flushFrames();

    app.stdin.write('/accept');
    await flushFrames();
    app.stdin.write(ENTER);
    await flushFrames();

    const frame = app.lastFrame() ?? '';
    expect(frame).toContain('No assistant response found.');
    expect(frame).toContain('/accept');
    expect(onExit).not.toHaveBeenCalled();
    expect(conversation.submitCalls).toHaveLength(0);

    app.unmount();
  });

  it('records a missing /retry order for the next answer and /go without recording other notices', async () => {
    const retryNotice = getLabel('interactive.ui.retryNoOrder', 'en');
    const replayNotice = getLabel('instruct.ui.replayNoOrder', 'en');
    const call = vi.fn()
      .mockResolvedValueOnce({ persona: 'retry', status: 'done', content: 'Earlier answer.', timestamp: new Date() })
      .mockResolvedValueOnce({ persona: 'retry', status: 'done', content: 'Next answer.', timestamp: new Date() })
      .mockResolvedValueOnce({ persona: 'retry', status: 'done', content: 'Task instruction.', timestamp: new Date() });
    const store = createSessionImageAttachmentStore('/repo');
    const conversation = createTuiConversation({
      cwd: '/repo',
      plan: {
        ctx: {
          provider: makeProvider({ setup: () => ({ call }) }),
          providerType: 'mock', model: 'mock-model', lang: 'en',
          personaName: 'retry', sessionId: undefined,
        },
        strategy: {
          systemPrompt: 'system', formalSpec: false, modelCheckTimeoutSeconds: 300,
          allowedTools: [], transformPrompt: (message: string) => message,
          introMessage: 'Retry mode', previousOrderContent: '',
          enableRetryCommand: true, enableAssistantRetryCommands: false,
        },
      },
      attachmentStore: store,
      persistSession: false,
    });
    const onExit = vi.fn();
    const app = renderConversation(conversation, 'chat', onExit);
    try {
      await flushFrames();
      for (const input of ['Earlier question', '/replay', '/retry']) {
        app.stdin.write(input);
        await flushFrames();
        app.stdin.write(ENTER);
        await flushFrames();
      }

      expect(app.lastFrame()).toContain(retryNotice);
      expect(conversation.resolveLocalCommand('/accept')).toMatchObject({
        kind: 'execute', task: 'Earlier answer.',
      });

      app.stdin.write('What next?');
      await flushFrames();
      app.stdin.write(ENTER);
      await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(2));
      expect(call.mock.calls[1]?.[0]).toContain(retryNotice);

      app.stdin.write('/go');
      await flushFrames();
      app.stdin.write(ENTER);
      await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(3));
      expect(call.mock.calls[2]?.[0]).toContain(retryNotice);
      expect(conversation.snapshotHistory?.().filter((message) => message.operationResult)).toEqual([
        { role: 'assistant', content: retryNotice, operationResult: true },
      ]);
      expect(call.mock.calls[2]?.[0]).not.toContain(replayNotice);
      await vi.waitFor(() => expect(onExit).toHaveBeenCalled());
    } finally {
      app.unmount();
      cleanupImageAttachmentStore(store);
    }
  });

  it('should insert the pasted image placeholder at the caret', async () => {
    const conversation = createScriptedConversation(
      new Map<string, TuiLocalCommand>([
        ['/paste-image', { kind: 'paste_image' }],
      ]),
      NO_ORDER_COMMANDS,
    );
    const onExit = vi.fn();
    const app = renderConversation(conversation, 'chat', onExit);
    await flushFrames();

    app.stdin.write('/paste-image');
    await flushFrames();
    app.stdin.write(ENTER);
    await flushFrames();

    expect(app.lastFrame() ?? '').toContain(visiblePromptLine(PASTED_IMAGE_PLACEHOLDER));
    expect(onExit).not.toHaveBeenCalled();

    app.unmount();
  });

  it('should capture the clipboard image on Ctrl+V and insert it at the caret', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    await flushFrames();

    app.stdin.write('ab');
    await flushFrames();
    app.stdin.write(ARROW_LEFT);
    await flushFrames();
    app.stdin.write(CTRL_V);
    await flushFrames();

    expect(app.lastFrame() ?? '').toContain(visiblePromptLine(`a${PASTED_IMAGE_PLACEHOLDER}b`, 1 + PASTED_IMAGE_PLACEHOLDER.length));

    app.stdin.write(ENTER);
    await flushFrames();
    expect(conversation.submitCalls[0]?.text).toBe(`a${PASTED_IMAGE_PLACEHOLDER}b`);

    app.unmount();
  });

  it('should keep the draft editable when a Ctrl+V capture fails', async () => {
    const conversation = {
      ...createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS),
      pasteClipboardImage: () => Promise.reject(new Error('Clipboard does not contain an image.')),
    };
    const app = renderConversation(conversation, 'chat', vi.fn());
    await flushFrames();

    app.stdin.write('draft');
    await flushFrames();
    app.stdin.write(CTRL_V);
    await flushFrames();

    const frame = app.lastFrame() ?? '';
    expect(frame).toContain(getLabel('tui.errors.imagePasteFailed', 'en'));
    expect(frame).toContain('Clipboard does not contain an image.');
    expect(frame).toContain(visiblePromptLine('draft'));

    app.stdin.write('!');
    await flushFrames();
    app.stdin.write(ENTER);
    await flushFrames();
    expect(conversation.submitCalls[0]?.text).toBe('draft!');

    app.unmount();
  });

  it('should insert the placeholder for an image the terminal pastes inline', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    await flushFrames();

    app.stdin.write(INLINE_IMAGE_PASTE);
    await flushFrames();

    expect(conversation.savedImages).toHaveLength(1);
    expect(conversation.savedImages[0]?.mimeType).toBe('image/png');
    expect(conversation.savedImages[0]?.data.equals(INLINE_IMAGE_DATA)).toBe(true);
    expect(app.lastFrame() ?? '').toContain(visiblePromptLine(PASTED_IMAGE_PLACEHOLDER));

    app.stdin.write(ENTER);
    await flushFrames();
    expect(conversation.submitCalls[0]?.text).toBe(PASTED_IMAGE_PLACEHOLDER);

    app.unmount();
  });

  it('should finish an inline image save before exiting so its temp file is cleaned up', async () => {
    let releaseSave!: () => void;
    const conversation = {
      ...createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS),
      saveInlineImage: () => new Promise<string>((resolve) => {
        releaseSave = () => resolve(PASTED_IMAGE_PLACEHOLDER);
      }),
    };
    const onExit = vi.fn();
    const app = renderConversation(conversation, 'chat', onExit);
    await flushFrames();

    app.stdin.write(INLINE_IMAGE_PASTE);
    await flushFrames();

    app.stdin.write(CTRL_C);
    await flushFrames();
    // The save is still running, so the run must not have exited yet.
    expect(onExit).not.toHaveBeenCalled();

    releaseSave();
    await flushFrames();

    expect(onExit).toHaveBeenCalledWith(
      { kind: 'result', result: { action: 'cancel', task: '' } },
      expect.objectContaining({ history: expect.any(Array) }),
    );

    app.unmount();
  });

  it('should finish a Ctrl+V capture before exiting so its temp file is cleaned up', async () => {
    let releasePaste!: () => void;
    const conversation = {
      ...createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS),
      pasteClipboardImage: () => new Promise<string>((resolve) => {
        releasePaste = () => resolve(PASTED_IMAGE_PLACEHOLDER);
      }),
    };
    const onExit = vi.fn();
    const app = renderConversation(conversation, 'chat', onExit);
    await flushFrames();

    app.stdin.write(CTRL_V);
    await flushFrames();

    app.stdin.write(CTRL_C);
    await flushFrames();
    expect(onExit).not.toHaveBeenCalled();

    releasePaste();
    await flushFrames();

    expect(onExit).toHaveBeenCalledWith(
      { kind: 'result', result: { action: 'cancel', task: '' } },
      expect.objectContaining({ history: expect.any(Array) }),
    );

    app.unmount();
  });

  it('should route the first input through createInstruction in summarize mode', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const onExit = vi.fn();
    const app = renderConversation(conversation, 'summarize', onExit);
    await flushFrames();

    app.stdin.write('add a cache layer');
    await flushFrames();
    app.stdin.write(ENTER);
    await flushFrames();

    expect(conversation.submitCalls).toHaveLength(0);
    expect(conversation.instructionCalls).toHaveLength(1);
    expect(conversation.instructionCalls[0]?.text).toBe('add a cache layer');

    conversation.resolveWith({
      kind: 'task_instruction',
      task: 'Add a cache layer',
      notices: ['native image input'],
    });
    await flushFrames();

    expect(onExit).toHaveBeenCalledExactlyOnceWith(
      { kind: 'choose_action', task: 'Add a cache layer' },
      expect.objectContaining({ history: expect.any(Array) }),
    );

    app.unmount();
  });

  it('should move the caret with the arrow keys and insert at the caret', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    await flushFrames();

    app.stdin.write('abc');
    await flushFrames();
    app.stdin.write(ARROW_LEFT);
    await flushFrames();
    app.stdin.write(ARROW_LEFT);
    await flushFrames();
    app.stdin.write('X');
    await flushFrames();
    expect(app.lastFrame() ?? '').toContain('❯ aXbc');

    app.stdin.write(ARROW_RIGHT);
    await flushFrames();
    app.stdin.write('Y');
    await flushFrames();
    expect(app.lastFrame() ?? '').toContain('❯ aXbYc');

    app.stdin.write(ENTER);
    await flushFrames();
    expect(conversation.submitCalls[0]?.text).toBe('aXbYc');

    app.unmount();
  });

  it('should summarize the seeded input on mount when autoSubmit is set', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const onExit = vi.fn();
    const app = renderConversation(conversation, 'summarize', onExit, { autoSubmit: true });
    await flushFrames();

    expect(conversation.instructionCalls).toHaveLength(1);
    expect(conversation.instructionCalls[0]?.text).toBe('');
    expect(conversation.submitCalls).toHaveLength(0);

    conversation.resolveWith({ kind: 'task_instruction', task: 'seeded instruction' });
    await flushFrames();
    expect(onExit).toHaveBeenCalledWith({ kind: 'choose_action', task: 'seeded instruction' }, expect.objectContaining({ history: expect.any(Array) }));

    app.unmount();
  });

  it('should not add an empty user row for the seeded auto-submit', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'summarize', vi.fn(), { autoSubmit: true });
    await flushFrames();

    // Each frame is a full snapshot, so the committed rows are counted in one.
    // The prompt's own marker sits inside the box border, so it never matches.
    const userRows = ((app.lastFrame() ?? '').match(/^❯ /gm) ?? []).length;
    const seededUserRows = INITIAL_ENTRIES.filter((entry) => entry.role === 'user').length;
    expect(userRows).toBe(seededUserRows);

    app.unmount();
  });

  it('should not summarize on mount without autoSubmit', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'summarize', vi.fn());
    await flushFrames();

    expect(conversation.instructionCalls).toHaveLength(0);

    app.unmount();
  });

  it('should leave no temp file when an outside unmount races a real save', async () => {
    // A real store, so the assertion is about files on disk rather than a spy.
    const tmpRoot = mkdtempSync(join(tmpdir(), 'takt-cv-attach-'));
    const store = createImageAttachmentStore({ tmpRoot, sessionId: 'session-1' });
    let releasePaste!: () => void;
    const conversation = {
      ...createScriptedConversation(
        new Map<string, TuiLocalCommand>([['/paste-image', { kind: 'paste_image' }]]),
        NO_ORDER_COMMANDS,
      ),
      // Ignores the abort, exactly like a clipboard read already in flight.
      pasteClipboardImage: () => new Promise<string>((resolve) => {
        releasePaste = () => {
          void store.saveImage(PNG_BYTES, 'image/png')
            .then((attachment) => resolve(attachment.placeholder))
            .catch(() => resolve(''));
        };
      }),
      sealImages: () => store.seal(),
    };
    const app = renderConversation(conversation, 'chat', vi.fn());
    try {
      await flushFrames();

      app.stdin.write('/paste-image');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();

      // The caller tears the tree down and cleans up while the capture runs.
      app.unmount();
      cleanupImageAttachmentStore(store);

      releasePaste();
      await flushFrames();

      expect(store.listAttachments()).toEqual([]);
      expect(existsSync(join(tmpRoot, 'session-1'))).toBe(false);
      expect(readdirSync(tmpRoot)).toEqual([]);
    } finally {
      app.unmount();
      cleanupImageAttachmentStore(store);
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('should seal against a save that lands after a forced exit', async () => {
    let releasePaste!: () => void;
    const conversation = {
      ...createScriptedConversation(
        new Map<string, TuiLocalCommand>([['/paste-image', { kind: 'paste_image' }]]),
        NO_ORDER_COMMANDS,
      ),
      pasteClipboardImage: () => new Promise<string>((resolve) => {
        releasePaste = () => resolve('[Image #1]');
      }),
    };
    const onExit = vi.fn();
    const app = renderConversation(conversation, 'chat', onExit);
    await flushFrames();

    app.stdin.write('/paste-image');
    await flushFrames();
    app.stdin.write(ENTER);
    await flushFrames();

    app.stdin.write(CTRL_C);
    await flushFrames();
    expect(onExit).not.toHaveBeenCalled();

    // The capture ignores the abort, so the second Ctrl+C must not wait for it.
    app.stdin.write(CTRL_C);
    await flushFrames();
    expect(onExit).toHaveBeenCalledExactlyOnceWith(
      { kind: 'result', result: { action: 'cancel', task: '' } },
      expect.objectContaining({ history: expect.any(Array) }),
    );
    expect(conversation.sealCalls.length).toBeGreaterThan(0);

    releasePaste();
    await flushFrames();
    expect(onExit).toHaveBeenCalledTimes(1);

    app.unmount();
  });

  it('should drain a running capture before exiting with the summarized task', async () => {
    let releasePaste!: () => void;
    const conversation = {
      ...createScriptedConversation(
        new Map<string, TuiLocalCommand>([['/paste-image', { kind: 'paste_image' }]]),
        NO_ORDER_COMMANDS,
      ),
      pasteClipboardImage: () => new Promise<string>((resolve) => {
        releasePaste = () => resolve('{{image:1}}');
      }),
    };
    const onExit = vi.fn();
    const app = renderConversation(conversation, 'chat', onExit);
    await flushFrames();

    app.stdin.write('/paste-image');
    await flushFrames();
    app.stdin.write(ENTER);
    await flushFrames();

    // The summary lands while the capture is still running.
    app.stdin.write('summarize this');
    await flushFrames();
    app.stdin.write(ENTER);
    await flushFrames();
    conversation.resolveWith({ kind: 'task_instruction', task: 'run it' });
    await flushFrames();

    // The picker must not start while a temp file is still being written.
    expect(onExit).not.toHaveBeenCalled();

    releasePaste();
    await flushFrames();

    expect(onExit).toHaveBeenCalledExactlyOnceWith(
      { kind: 'choose_action', task: 'run it' },
      expect.objectContaining({ history: ['/paste-image', 'summarize this'], queue: [] }),
    );

    app.unmount();
  });

  it('should finish a clipboard capture before exiting so its temp file is cleaned up', async () => {
    let releasePaste!: (placeholder: string) => void;
    const pasteSettled = vi.fn();
    const conversation = {
      ...createScriptedConversation(
        new Map<string, TuiLocalCommand>([['/paste-image', { kind: 'paste_image' }]]),
        NO_ORDER_COMMANDS,
      ),
      pasteClipboardImage: () => new Promise<string>((resolve) => {
        releasePaste = (placeholder: string) => {
          pasteSettled();
          resolve(placeholder);
        };
      }),
    };
    const onExit = vi.fn();
    const app = renderConversation(conversation, 'chat', onExit);
    await flushFrames();

    app.stdin.write('/paste-image');
    await flushFrames();
    app.stdin.write(ENTER);
    await flushFrames();

    app.stdin.write(CTRL_C);
    await flushFrames();
    // The capture is still running, so the run must not have exited yet.
    expect(onExit).not.toHaveBeenCalled();

    releasePaste('{{image:1}}');
    await flushFrames();

    expect(pasteSettled).toHaveBeenCalled();
    expect(onExit).toHaveBeenCalledWith(
      { kind: 'result', result: { action: 'cancel', task: '' } },
      expect.objectContaining({ history: expect.any(Array) }),
    );
    // The late placeholder must not land in the buffer after the exit.
    expect(app.lastFrame() ?? '').not.toContain('{{image:1}}');

    app.unmount();
  });

  it('should hand the run abort signal to the clipboard capture', async () => {
    const signals: AbortSignal[] = [];
    let releasePaste!: () => void;
    const conversation = {
      ...createScriptedConversation(
        new Map<string, TuiLocalCommand>([['/paste-image', { kind: 'paste_image' }]]),
        NO_ORDER_COMMANDS,
      ),
      pasteClipboardImage: (abortSignal: AbortSignal) => new Promise<string>((resolve) => {
        signals.push(abortSignal);
        releasePaste = () => resolve('{{image:1}}');
      }),
    };
    const app = renderConversation(conversation, 'chat', vi.fn());
    await flushFrames();

    app.stdin.write('/paste-image');
    await flushFrames();
    app.stdin.write(ENTER);
    await flushFrames();

    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(false);

    app.stdin.write(CTRL_C);
    await flushFrames();
    expect(signals[0]?.aborted).toBe(true);

    releasePaste();
    await flushFrames();

    app.unmount();
  });

  it('should drain a concurrent clipboard capture and submission before exiting', async () => {
    let releasePaste!: () => void;
    const pasteSettled = vi.fn();
    const conversation = {
      ...createScriptedConversation(
        new Map<string, TuiLocalCommand>([['/paste-image', { kind: 'paste_image' }]]),
        NO_ORDER_COMMANDS,
      ),
      pasteClipboardImage: () => new Promise<string>((resolve) => {
        releasePaste = () => {
          pasteSettled();
          resolve('{{image:1}}');
        };
      }),
    };
    const onExit = vi.fn();
    const app = renderConversation(conversation, 'chat', onExit);
    await flushFrames();

    app.stdin.write('/paste-image');
    await flushFrames();
    app.stdin.write(ENTER);
    await flushFrames();

    // The capture is still running; a submission starts on top of it.
    app.stdin.write('meanwhile');
    await flushFrames();
    app.stdin.write(ENTER);
    await flushFrames();
    expect(conversation.submitCalls).toHaveLength(1);

    app.stdin.write(CTRL_C);
    await flushFrames();
    expect(onExit).not.toHaveBeenCalled();

    // Settling only the submission must not be enough — the capture still owns a file.
    conversation.resolveWith({ kind: 'error', message: 'aborted' });
    await flushFrames();
    expect(onExit).not.toHaveBeenCalled();

    releasePaste();
    await flushFrames();

    expect(pasteSettled).toHaveBeenCalled();
    expect(onExit).toHaveBeenCalledExactlyOnceWith(
      { kind: 'result', result: { action: 'cancel', task: '' } },
      expect.objectContaining({ history: expect.any(Array) }),
    );

    app.unmount();
  });

  it('should hand the summarized task back with the history for the next mount', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const onExit = vi.fn();
    const app = renderConversation(conversation, 'chat', onExit);
    await flushFrames();

    app.stdin.write('first turn');
    await flushFrames();
    app.stdin.write(ENTER);
    await flushFrames();
    conversation.resolveWith({ kind: 'task_instruction', task: 'do it' });
    await flushFrames();

    expect(onExit).toHaveBeenCalledWith(
      { kind: 'choose_action', task: 'do it' },
      expect.objectContaining({ history: ['first turn'], queue: [] }),
    );
    app.unmount();

    // Continuing means a new mount, seeded with what was typed before.
    const continued = renderConversation(conversation, 'chat', vi.fn(), {
      initialHistory: ['first turn'],
    });
    await flushFrames();
    continued.stdin.write('second turn');
    await flushFrames();
    expect(continued.lastFrame() ?? '').toContain(visiblePromptLine('second turn'));

    continued.stdin.write(ENTER);
    await flushFrames();
    expect(conversation.submitCalls[1]?.text).toBe('second turn');

    continued.unmount();
  });

  it('should insert a newline on Ctrl+J, which Ink delivers as a bare line feed', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    await flushFrames();

    app.stdin.write('first line');
    await flushFrames();
    // Ink reports Ctrl+J as input '\n' with no key flags set.
    app.stdin.write('\n');
    await flushFrames();
    app.stdin.write('second line');
    await flushFrames();

    expect(conversation.submitCalls).toHaveLength(0);

    app.stdin.write(ENTER);
    await flushFrames();
    expect(conversation.submitCalls[0]?.text).toBe('first line\nsecond line');

    app.unmount();
  });

  it('should apply every keypress of a burst that arrives before a re-render', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    await flushFrames();

    app.stdin.write('abcd');
    await flushFrames();

    // Key repeat delivers these without React re-rendering in between.
    app.stdin.write(ARROW_LEFT);
    app.stdin.write(ARROW_LEFT);
    app.stdin.write('X');
    await flushFrames();

    expect(app.lastFrame() ?? '').toContain('❯ abXcd');

    app.stdin.write(ENTER);
    await flushFrames();
    expect(conversation.submitCalls[0]?.text).toBe('abXcd');

    app.unmount();
  });

  it('should insert a newline on Shift+Enter and Option+Enter instead of submitting', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    await flushFrames();

    app.stdin.write('first line');
    await flushFrames();
    app.stdin.write(ALT_ENTER);
    await flushFrames();
    app.stdin.write('second line');
    await flushFrames();

    expect(conversation.submitCalls).toHaveLength(0);
    const frame = app.lastFrame() ?? '';
    expect(frame).toContain(visiblePromptLine('second line'));
    expect(frame).toContain('↑ 1');
    app.stdin.write(ARROW_UP);
    await flushFrames();
    expect(app.lastFrame()).toContain(visiblePromptLine('first line'));
    expect(app.lastFrame()).toContain('  second line');

    app.stdin.write(ENTER);
    await flushFrames();

    expect(conversation.submitCalls[0]?.text).toBe('first line\nsecond line');

    app.unmount();
  });

  it('should recall the previous submission with the up arrow', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    await flushFrames();

    app.stdin.write('remembered draft');
    await flushFrames();
    app.stdin.write(ENTER);
    await flushFrames();
    conversation.resolveWith({ kind: 'assistant_response', content: 'ok' });
    await flushFrames();

    app.stdin.write(ARROW_UP);
    await flushFrames();

    expect(app.lastFrame() ?? '').toContain('❯ remembered draft');

    app.unmount();
  });

  it('should offer slash completions, move the highlight and accept one with Tab', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, {
      ...NO_ORDER_COMMANDS,
      enableTellCommand: true,
      enableSettingsCommands: true,
    });
    const app = renderConversation(conversation, 'chat', vi.fn());
    await flushFrames();

    app.stdin.write('/');
    await flushFrames();

    const completionFrame = app.lastFrame() ?? '';
    expect(completionFrame).toContain('❯ /accept');
    expect(completionFrame).toContain('/go');
    expect(completionFrame).toContain('/tell');
    expect(completionFrame).toContain('/cancel');
    expect(completionFrame).toContain('/workflow');
    expect(completionFrame).toContain('/interaction');
    expect(completionFrame).toContain('/provider');
    expect(completionFrame).toContain('/model');
    expect(completionFrame).toContain('/effort');
    // Both order commands are unavailable in this run, so they stay out of the menu.
    expect(completionFrame).not.toContain('/retry');
    expect(completionFrame).not.toContain('/replay');

    app.stdin.write(ARROW_DOWN);
    await flushFrames();
    expect(app.lastFrame() ?? '').toContain('❯ /go');

    app.stdin.write(ARROW_UP);
    await flushFrames();
    expect(app.lastFrame() ?? '').toContain('❯ /accept');

    app.stdin.write(TAB);
    await flushFrames();

    const acceptedFrame = app.lastFrame() ?? '';
    // The buffer now holds the accepted command and the menu is gone.
    expect(acceptedFrame).toContain(visiblePromptLine('/accept'));
    expect(acceptedFrame).not.toContain('/cancel');

    app.unmount();
  });

  it('should hide slash completions with Escape and restore them after editing the same draft', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    await flushFrames();
    app.stdin.write('/');
    await flushFrames();
    expect(app.lastFrame()).toContain('/cancel');
    app.stdin.write(ESC);
    await flushFrames();
    expect(app.lastFrame()).not.toContain('/cancel');
    expect(app.lastFrame()).toContain(visiblePromptLine('/'));
    app.stdin.write('ca');
    await flushFrames();
    expect(app.lastFrame()).toContain('❯ /cancel');
    app.stdin.write(TAB);
    await flushFrames();
    expect(app.lastFrame()).toContain(visiblePromptLine('/cancel'));
    app.unmount();
  });

  it('should offer the order commands only when the run makes them available', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, {
      enableRetryCommand: true,
      hasPreviousOrder: true,
    });
    const app = renderConversation(conversation, 'chat', vi.fn());
    await flushFrames();

    app.stdin.write('/r');
    await flushFrames();

    const frame = app.lastFrame() ?? '';
    expect(frame).toContain('/retry');
    expect(frame).toContain('/replay');
    expect(frame).toContain('/resume');
    expect(frame).not.toContain('/accept');

    app.unmount();
  });
});

describe('ConversationView Enter-time image selection', () => {
  function createTestImageStore(name: string) {
    const tmpRoot = mkdtempSync(join(tmpdir(), `takt-cv-${name}-`));
    const store = createImageAttachmentStore({ tmpRoot, sessionId: 'session-1' });
    return {
      store,
      cleanup: () => {
        cleanupImageAttachmentStore(store);
        rmSync(tmpRoot, { recursive: true, force: true });
      },
    };
  }

  it('should select images once from the trimmed line when Enter is pressed', async () => {
    const selectImages = vi.fn(() => []);
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS, selectImages);
    const app = renderConversation(conversation, 'chat', vi.fn());
    try {
      await flushFrames();
      app.stdin.write('  use [Image #1]  ');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();

      expect(selectImages).toHaveBeenCalledExactlyOnceWith('use [Image #1]');
    } finally {
      app.unmount();
    }
  });

  it('should carry the images selected when a handoff command was entered', async () => {
    const { store, cleanup } = createTestImageStore('handoff-image');
    const onExit = vi.fn();
    const app = renderConversation(createImageStoreConversation(store, {
      localCommands: new Map<string, TuiLocalCommand>([
        ['/go [Image #1]', { kind: 'handoff', id: 'exec-go', text: '[Image #1]' }],
      ]),
    }), 'chat', onExit);
    try {
      await flushFrames();
      await store.saveImage(PNG_BYTES, 'image/png');

      app.stdin.write('/go [Image #1]');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();

      expect(onExit).toHaveBeenCalledExactlyOnceWith(
        { kind: 'handoff', id: 'exec-go', text: '[Image #1]', images: ['[Image #1]'] },
        expect.objectContaining({ history: ['/go [Image #1]'], queue: [] }),
      );
    } finally {
      app.unmount();
      cleanup();
    }
  });

  it('should keep the Enter-time images of a queued handoff command', async () => {
    const { store, cleanup } = createTestImageStore('queued-handoff-image');
    const conversation = createImageStoreConversation(store, {
      localCommands: new Map<string, TuiLocalCommand>([
        ['/go [Image #1]', { kind: 'handoff', id: 'exec-go', text: '[Image #1]' }],
      ]),
    });
    const onExit = vi.fn();
    const app = renderConversation(conversation, 'chat', onExit);
    try {
      await flushFrames();
      app.stdin.write('first question');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
      await store.saveImage(PNG_BYTES, 'image/png');

      app.stdin.write('/go [Image #1]');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();

      conversation.resolveWith({ kind: 'assistant_response', content: 'first answer' });
      await flushFrames();

      expect(onExit).toHaveBeenCalledExactlyOnceWith(
        { kind: 'handoff', id: 'exec-go', text: '[Image #1]', images: ['[Image #1]'] },
        expect.objectContaining({ history: ['first question', '/go [Image #1]'], queue: [] }),
      );
    } finally {
      app.unmount();
      cleanup();
    }
  });

  it('should send a queued line with the images selected when Enter was pressed, not images cleared later', async () => {
    const { store, cleanup } = createTestImageStore('queue-cleared');
    const conversation = createImageStoreConversation(store);
    const app = renderConversation(conversation, 'chat', vi.fn());
    try {
      await flushFrames();
      app.stdin.write('first question');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();

      app.stdin.write('use [Image #1]');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();

      app.stdin.write(INLINE_IMAGE_PASTE);
      await vi.waitFor(() => expect(store.listAttachments()).toHaveLength(1));
      await flushFrames();
      app.stdin.write(CTRL_C);
      await flushFrames();

      conversation.resolveWith({ kind: 'assistant_response', content: 'first answer' });
      await flushFrames();

      expect(conversation.submitCalls[1]?.text).toBe('use [Image #1]');
      expect(conversation.submitCalls[1]?.images).toEqual([]);
    } finally {
      app.unmount();
      cleanup();
    }
  });

  it('should combine queued lines while keeping only each line Enter-time images', async () => {
    const { store, cleanup } = createTestImageStore('queue-combine');
    const conversation = createImageStoreConversation(store);
    const app = renderConversation(conversation, 'chat', vi.fn());
    try {
      await flushFrames();
      app.stdin.write('first question');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();

      app.stdin.write('use [Image #1]');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();

      app.stdin.write(INLINE_IMAGE_PASTE);
      await vi.waitFor(() => expect(store.listAttachments()).toHaveLength(1));
      await flushFrames();
      app.stdin.write(CTRL_C);
      await flushFrames();

      app.stdin.write(INLINE_IMAGE_PASTE);
      await vi.waitFor(() => expect(store.listAttachments()).toHaveLength(2));
      await flushFrames();
      expect(app.lastFrame() ?? '').toContain(visiblePromptLine('[Image #2]'));
      app.stdin.write(ENTER);
      await flushFrames();

      conversation.resolveWith({ kind: 'assistant_response', content: 'first answer' });
      await flushFrames();

      expect(conversation.submitCalls[1]?.text).toBe('use [Image #1]\n[Image #2]');
      expect(conversation.submitCalls[1]?.images).toEqual(['[Image #2]']);
    } finally {
      app.unmount();
      cleanup();
    }
  });

  it('should keep the Enter-time images of a queued line across a remount', async () => {
    const { store, cleanup } = createTestImageStore('queue-remount');
    await store.saveImage(PNG_BYTES, 'image/png');
    const onExit = vi.fn();
    const conversation = createImageStoreConversation(store, {
      localCommands: new Map<string, TuiLocalCommand>([
        ['/go', { kind: 'handoff', id: 'exec-go' }],
      ]),
    });
    const app = renderConversation(conversation, 'chat', onExit);
    let continued: ReturnType<typeof renderConversation> | undefined;
    try {
      await flushFrames();
      app.stdin.write('first question');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();

      for (const line of ['/go', 'use [Image #1]']) {
        app.stdin.write(line);
        await flushFrames();
        app.stdin.write(ENTER);
        await flushFrames();
      }

      conversation.resolveWith({ kind: 'assistant_response', content: 'first answer' });
      await flushFrames();

      expect(onExit).toHaveBeenCalledExactlyOnceWith(
        { kind: 'handoff', id: 'exec-go' },
        expect.objectContaining({
          queue: [{ text: 'use [Image #1]', images: ['[Image #1]'] }],
        }),
      );
      const carried = onExit.mock.calls[0]?.[1] as ConversationCarryOver;
      app.unmount();

      const next = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS, () => []);
      continued = renderConversation(next, 'chat', vi.fn(), { initialQueue: carried.queue });
      await flushFrames();
      expect(next.submitCalls[0]?.text).toBe('use [Image #1]');
      expect(next.submitCalls[0]?.images).toEqual(['[Image #1]']);
    } finally {
      app.unmount();
      continued?.unmount();
      cleanup();
    }
  });

  it('should select images again when a queued line is taken back and Enter is pressed again', async () => {
    const { store, cleanup } = createTestImageStore('up-reselect');
    const conversation = createImageStoreConversation(store);
    const app = renderConversation(conversation, 'chat', vi.fn());
    try {
      await flushFrames();
      app.stdin.write('first question');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();

      app.stdin.write('use [Image #1]');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
      await store.saveImage(PNG_BYTES, 'image/png');

      app.stdin.write(ARROW_UP);
      await flushFrames();
      expect(app.lastFrame() ?? '').toContain(visiblePromptLine('use [Image #1]'));
      app.stdin.write(ENTER);
      await flushFrames();

      conversation.resolveWith({ kind: 'assistant_response', content: 'first answer' });
      await flushFrames();

      expect(conversation.submitCalls[1]?.text).toBe('use [Image #1]');
      expect(conversation.submitCalls[1]?.images).toEqual(['[Image #1]']);
    } finally {
      app.unmount();
      cleanup();
    }
  });

  it('should not attach a cleared image when the recalled number is submitted', async () => {
    const { store, cleanup } = createTestImageStore('recall-cleared');
    const conversation = createImageStoreConversation(store);
    const app = renderConversation(conversation, 'chat', vi.fn(), {
      initialHistory: ['[Image #1]'],
    });
    try {
      await flushFrames();
      app.stdin.write(INLINE_IMAGE_PASTE);
      await vi.waitFor(() => expect(store.listAttachments()).toHaveLength(1));
      await flushFrames();
      expect(app.lastFrame() ?? '').toContain(visiblePromptLine('[Image #1]'));

      app.stdin.write(CTRL_C);
      await flushFrames();
      app.stdin.write(ARROW_UP);
      await flushFrames();
      expect(app.lastFrame() ?? '').toContain(visiblePromptLine('[Image #1]'));

      app.stdin.write(ENTER);
      await flushFrames();

      expect(conversation.submitCalls[0]?.text).toBe('[Image #1]');
      expect(conversation.submitCalls[0]?.images).toEqual([]);
    } finally {
      app.unmount();
      cleanup();
    }
  });

  it('should discard inline image data whose marker began before Ctrl+C cleared the draft', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const onExit = vi.fn();
    const app = renderConversation(conversation, 'chat', onExit);
    try {
      await flushFrames();
      app.stdin.write('abc');
      await flushFrames();
      app.stdin.write('\x1b]');
      await flushFrames();
      app.stdin.write(CTRL_C);
      await flushFrames();
      expect(app.lastFrame() ?? '').toContain(UI.placeholder);
      expect(onExit).not.toHaveBeenCalled();

      app.stdin.write(`${INLINE_IMAGE_PASTE.slice(2)}hello`);
      await flushFrames();

      const frame = app.lastFrame() ?? '';
      expect(frame).toContain(visiblePromptLine('hello'));
      expect(frame).not.toContain('1337');
      expect(conversation.savedImages).toHaveLength(0);
      expect(conversation.submitCalls).toHaveLength(0);

      app.stdin.write(ENTER);
      await flushFrames();
      expect(conversation.submitCalls).toHaveLength(1);
      expect(conversation.submitCalls[0]?.text).toBe('hello');
    } finally {
      app.unmount();
    }
  });

  it('should not attach a cleared image named later by number or temp path', async () => {
    const { store, cleanup } = createTestImageStore('cleared-named');
    const conversation = createImageStoreConversation(store);
    const app = renderConversation(conversation, 'chat', vi.fn());
    try {
      await flushFrames();
      app.stdin.write(INLINE_IMAGE_PASTE);
      await vi.waitFor(() => expect(store.listAttachments()).toHaveLength(1));
      await flushFrames();
      const attachment = store.listAttachments()[0]!;
      expect(app.lastFrame() ?? '').toContain(visiblePromptLine('[Image #1]'));

      app.stdin.write(CTRL_C);
      await flushFrames();

      app.stdin.write('use [Image #1]');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
      expect(conversation.submitCalls[0]?.text).toBe('use [Image #1]');
      expect(conversation.submitCalls[0]?.images).toEqual([]);

      conversation.resolveWith({ kind: 'assistant_response', content: 'answer' });
      await flushFrames();

      app.stdin.write(`see ${attachment.tempPath}`);
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
      expect(conversation.submitCalls[1]?.text).toBe(`see ${attachment.tempPath}`);
      expect(conversation.submitCalls[1]?.images).toEqual([]);
    } finally {
      app.unmount();
      cleanup();
    }
  });

  it('should not attach an image whose save finished after its draft was cleared', async () => {
    const { store, cleanup } = createTestImageStore('cleared-saving');
    const sentImageAttachments = createSentImageAttachments(store);
    let started = false;
    let releaseSave!: () => void;
    const saveBlocked = new Promise<void>((resolve) => { releaseSave = resolve; });
    const conversation = {
      ...createScriptedConversation(
        NO_LOCAL_COMMANDS,
        NO_ORDER_COMMANDS,
        (text) => sentImageAttachments.select(text),
        (text, queued) => sentImageAttachments.withdraw(text, queued),
      ),
      saveInlineImage: async (image: PastedImage): Promise<string> => {
        started = true;
        await saveBlocked;
        const saved = await store.saveImage(image.data, image.mimeType);
        return saved.placeholder;
      },
    };
    const app = renderConversation(conversation, 'chat', vi.fn());
    try {
      await flushFrames();
      app.stdin.write('draft');
      await flushFrames();
      app.stdin.write(INLINE_IMAGE_PASTE);
      await vi.waitFor(() => expect(started).toBe(true));

      app.stdin.write(CTRL_C);
      await flushFrames();
      releaseSave();
      await vi.waitFor(() => expect(store.listAttachments()).toHaveLength(1));
      await flushFrames();

      expect(app.lastFrame() ?? '').not.toContain(PASTED_IMAGE_PLACEHOLDER);
      app.stdin.write('use [Image #1]');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
      expect(conversation.submitCalls[0]?.text).toBe('use [Image #1]');
      expect(conversation.submitCalls[0]?.images).toEqual([]);
    } finally {
      releaseSave();
      app.unmount();
      cleanup();
    }
  });

  it.each([
    { label: 'by number', reference: (_path: string) => '[Image #1]' },
    { label: 'by temp path', reference: (path: string) => path },
  ])('should not attach an image $label after its queued line is taken back and cleared', async ({ reference }) => {
    const { store, cleanup } = createTestImageStore('queued-back-cleared');
    const conversation = createImageStoreConversation(store);
    const app = renderConversation(conversation, 'chat', vi.fn());
    try {
      await flushFrames();
      app.stdin.write('first question');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
      app.stdin.write(INLINE_IMAGE_PASTE);
      await vi.waitFor(() => expect(store.listAttachments()).toHaveLength(1));
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();

      app.stdin.write(ARROW_UP);
      await flushFrames();
      expect(app.lastFrame() ?? '').toContain(visiblePromptLine('[Image #1]'));
      app.stdin.write(CTRL_C);
      await flushFrames();
      app.stdin.write(`use ${reference(store.listAttachments()[0]!.tempPath)}`);
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
      conversation.resolveWith({ kind: 'assistant_response', content: 'first answer' });
      await flushFrames();

      expect(conversation.submitCalls).toHaveLength(2);
      expect(conversation.submitCalls[1]?.images).toEqual([]);
    } finally {
      app.unmount();
      cleanup();
    }
  });

  it('should keep an image another queued line named when a line taken back is cleared', async () => {
    const { store, cleanup } = createTestImageStore('queued-shared');
    const conversation = createImageStoreConversation(store);
    const app = renderConversation(conversation, 'chat', vi.fn());
    try {
      await flushFrames();
      app.stdin.write('first question');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
      app.stdin.write(INLINE_IMAGE_PASTE);
      await vi.waitFor(() => expect(store.listAttachments()).toHaveLength(1));
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
      app.stdin.write('again [Image #1]');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();

      app.stdin.write(ARROW_UP);
      await flushFrames();
      expect(app.lastFrame() ?? '').toContain(visiblePromptLine('again [Image #1]'));
      app.stdin.write(CTRL_C);
      await flushFrames();
      conversation.resolveWith({ kind: 'assistant_response', content: 'first answer' });
      await flushFrames();
      expect(conversation.submitCalls[1]?.images).toEqual(['[Image #1]']);

      conversation.resolveWith({ kind: 'assistant_response', content: 'second answer' });
      await flushFrames();
      app.stdin.write('compare [Image #1]');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
      expect(conversation.submitCalls[2]?.images).toEqual(['[Image #1]']);
    } finally {
      app.unmount();
      cleanup();
    }
  });

  it('should keep the image of a queued line taken back unchanged after another draft naming it was cleared', async () => {
    const { store, cleanup } = createTestImageStore('queued-back-after-clear');
    const conversation = createImageStoreConversation(store);
    const app = renderConversation(conversation, 'chat', vi.fn());
    try {
      await flushFrames();
      app.stdin.write('first question');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
      app.stdin.write(INLINE_IMAGE_PASTE);
      await vi.waitFor(() => expect(store.listAttachments()).toHaveLength(1));
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
      app.stdin.write('draft [Image #1]');
      await flushFrames();
      app.stdin.write(CTRL_C);
      await flushFrames();

      app.stdin.write(ARROW_UP);
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
      conversation.resolveWith({ kind: 'assistant_response', content: 'first answer' });
      await flushFrames();
      expect(conversation.submitCalls[1]?.text).toBe('[Image #1]');
      expect(conversation.submitCalls[1]?.images).toEqual(['[Image #1]']);
    } finally {
      app.unmount();
      cleanup();
    }
  });

  it('should discard the rest of a cleared image that arrives while the run is being cancelled', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const next = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    try {
      await flushFrames();
      app.stdin.write('question');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
      app.stdin.write('draft');
      await flushFrames();
      writeIncompleteInlineImage(app);
      await flushFrames();
      app.stdin.write(CTRL_C);
      await flushFrames();
      app.stdin.write(CTRL_C);
      await flushFrames();
      app.stdin.write('iVBORw0KGgo=\x07');
      await flushFrames();

      // The end of that image was read, so a run of letters is a paste again.
      app.rerender(conversationElement(next, 'chat', vi.fn(), { key: 'next' }));
      await flushFrames();
      const pasted = 'a'.repeat(200);
      app.stdin.write(pasted);
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
      expect(next.submitCalls[0]?.text).toBe(pasted);
    } finally {
      app.unmount();
    }
  });

  it('should keep a queued line image after a cleared draft names the same number', async () => {
    const { store, cleanup } = createTestImageStore('queued-cleared-same');
    const conversation = createImageStoreConversation(store);
    const app = renderConversation(conversation, 'chat', vi.fn());
    try {
      await flushFrames();
      app.stdin.write('first question');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();

      app.stdin.write(INLINE_IMAGE_PASTE);
      await vi.waitFor(() => expect(store.listAttachments()).toHaveLength(1));
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();

      app.stdin.write('draft [Image #1]');
      await flushFrames();
      app.stdin.write(CTRL_C);
      await flushFrames();

      conversation.resolveWith({ kind: 'assistant_response', content: 'first answer' });
      await flushFrames();

      expect(conversation.submitCalls[1]?.text).toBe('[Image #1]');
      expect(conversation.submitCalls[1]?.images).toEqual(['[Image #1]']);
    } finally {
      app.unmount();
      cleanup();
    }
  });

  it('should keep an entered image attached when its history line is sent again after a cleared draft', async () => {
    const { store, cleanup } = createTestImageStore('entered-history');
    const conversation = createImageStoreConversation(store);
    const app = renderConversation(conversation, 'chat', vi.fn());
    try {
      await flushFrames();
      app.stdin.write(INLINE_IMAGE_PASTE);
      await vi.waitFor(() => expect(store.listAttachments()).toHaveLength(1));
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
      expect(conversation.submitCalls[0]?.images).toEqual(['[Image #1]']);

      conversation.resolveWith({ kind: 'assistant_response', content: 'answer' });
      await flushFrames();

      app.stdin.write('[Image #1]');
      await flushFrames();
      app.stdin.write(CTRL_C);
      await flushFrames();
      app.stdin.write(ARROW_UP);
      await flushFrames();
      expect(app.lastFrame() ?? '').toContain(visiblePromptLine('[Image #1]'));

      app.stdin.write(ENTER);
      await flushFrames();
      expect(conversation.submitCalls[1]?.text).toBe('[Image #1]');
      expect(conversation.submitCalls[1]?.images).toEqual(['[Image #1]']);
    } finally {
      app.unmount();
      cleanup();
    }
  });

  it.each([
    ['Ctrl+O', '\x0f'],
    ['Ctrl+G', '\x07'],
    ['PageUp', '\x1b[5~'],
    ['Tab', '\t'],
    ['left arrow', ARROW_LEFT],
  ])('should keep discarding a cleared image after %s and not insert its data', async (_label, keySequence) => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    try {
      await flushFrames();
      app.stdin.write('draft');
      await flushFrames();
      writeIncompleteInlineImage(app);
      await flushFrames();
      app.stdin.write(CTRL_C);
      await flushFrames();

      app.stdin.write(keySequence);
      await flushFrames();
      app.stdin.write('iVBORw0KGgo=\x07');
      await flushFrames();

      const frame = app.lastFrame() ?? '';
      expect(frame).toContain(UI.placeholder);
      expect(frame).not.toContain('iVBORw0KGgo=');
      expect(conversation.savedImages).toHaveLength(0);
      expect(conversation.submitCalls).toHaveLength(0);

      app.stdin.write('next');
      await flushFrames();
      expect(app.lastFrame() ?? '').toContain(visiblePromptLine('next'));
      app.stdin.write(ENTER);
      await flushFrames();
      expect(conversation.submitCalls[0]?.text).toBe('next');
    } finally {
      app.unmount();
    }
  });

  it.each([
    { label: 'inside the data', received: ['\x1b]', '1337;File=inline=1;name=shot.png;size=4:'], rest: ['iVBORw0KGgo=\x07'], typed: '' },
    { label: 'inside the header', received: ['\x1b]', '1337;File=inline=1;na'], rest: ['me=shot.png;size=4:iVBORw0KGgo=\x07'], typed: '' },
    { label: 'at the opener', received: ['\x1b]'], rest: ['1337;File=inline=1:iVBORw0KGgo=\x07'], typed: '' },
    { label: 'inside the data, with text after the end', received: ['\x1b]', '1337;File=inline=1:'], rest: ['A'.repeat(512), 'AAAA\x07hello '], typed: 'hello ' },
  ])('should keep discarding an image cleared $label across a hand-off', async ({ received, rest, typed }) => {
    const onExit = vi.fn();
    const app = renderConversation(createScriptedConversation(new Map<string, TuiLocalCommand>([
      ['/setup', { kind: 'handoff', id: 'exec-setup' }],
    ]), NO_ORDER_COMMANDS), 'chat', onExit);
    const next = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    try {
      await flushFrames();
      app.stdin.write('draft');
      await flushFrames();
      for (const chunk of received) app.stdin.write(chunk);
      await flushFrames();
      app.stdin.write(CTRL_C);
      await flushFrames();
      for (const character of '/setup') app.stdin.write(character);
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
      expect(onExit).toHaveBeenCalledExactlyOnceWith({ kind: 'handoff', id: 'exec-setup' }, expect.anything());

      app.rerender(conversationElement(next, 'chat', vi.fn(), { key: 'next' }));
      await flushFrames();
      for (const chunk of rest) {
        app.stdin.write(chunk);
        await flushFrames();
      }
      app.stdin.write('next');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
      expect(next.submitCalls[0]?.text).toBe(`${typed}next`);
    } finally {
      app.unmount();
    }
  });

  it('should accept the text after a cleared image continuation when Ctrl+O is pressed mid-marker', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    try {
      await flushFrames();
      app.stdin.write('draft');
      await flushFrames();
      app.stdin.write('\x1b]');
      await flushFrames();
      app.stdin.write(CTRL_C);
      await flushFrames();
      expect(app.lastFrame() ?? '').toContain(UI.placeholder);

      app.stdin.write('\x0f');
      await flushFrames();
      app.stdin.write('1337;File=inline=1:AAAA\x07hello');
      await flushFrames();

      const frame = app.lastFrame() ?? '';
      expect(frame).toContain(visiblePromptLine('hello'));
      expect(frame).not.toContain('1337');
      expect(conversation.savedImages).toHaveLength(0);

      app.stdin.write(ENTER);
      await flushFrames();
      expect(conversation.submitCalls[0]?.text).toBe('hello');
    } finally {
      app.unmount();
    }
  });

  it('should withdraw a cleared draft image stashed behind history browsing', async () => {
    const { store, cleanup } = createTestImageStore('stashed-cleared');
    const conversation = createImageStoreConversation(store);
    const app = renderConversation(conversation, 'chat', vi.fn(), {
      initialHistory: ['previous'],
    });
    try {
      await flushFrames();
      app.stdin.write(INLINE_IMAGE_PASTE);
      await vi.waitFor(() => expect(store.listAttachments()).toHaveLength(1));
      await flushFrames();
      expect(app.lastFrame() ?? '').toContain(visiblePromptLine(PASTED_IMAGE_PLACEHOLDER));

      app.stdin.write(ARROW_UP);
      await flushFrames();
      expect(app.lastFrame() ?? '').toContain(visiblePromptLine('previous'));

      app.stdin.write(CTRL_C);
      await flushFrames();

      app.stdin.write('use [Image #1]');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
      expect(conversation.submitCalls[0]?.text).toBe('use [Image #1]');
      expect(conversation.submitCalls[0]?.images).toEqual([]);
    } finally {
      app.unmount();
      cleanup();
    }
  });

  it.each([
    ['a single character', 'a', 'a'],
    ['a bracketed paste', '\x1b[200~pasted\x1b[201~', 'pasted'],
    ['Enter', ENTER, ''],
  ])('should keep discarding a cleared image payload after %s', async (_label, input, expected) => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    try {
      await flushFrames();
      app.stdin.write('draft');
      await flushFrames();
      writeIncompleteInlineImage(app);
      await flushFrames();
      app.stdin.write(CTRL_C);
      await flushFrames();

      app.stdin.write(input);
      await flushFrames();
      app.stdin.write('iVBORw0KGgo=\x07');
      await flushFrames();

      const frame = app.lastFrame() ?? '';
      expect(frame).toContain(expected === '' ? UI.placeholder : visiblePromptLine(expected));
      expect(frame).not.toContain('iVBORw0KGgo=');
      expect(conversation.savedImages).toHaveLength(0);

      app.stdin.write('next');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
      expect(conversation.submitCalls).toHaveLength(1);
      expect(conversation.submitCalls[0]?.text).toBe(`${expected}next`);
    } finally {
      app.unmount();
    }
  });
});

describe('TUI scrollback output', () => {
  it('should keep the terminal input cursor at the insertion point inside a Japanese draft', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const stdout = new ResizableOutput(80, 20);
    const stderr = new PassThrough();
    const terminal = new Terminal({
      allowProposedApi: true,
      cols: stdout.columns,
      rows: stdout.rows,
      convertEol: true,
    });
    let app: ReturnType<typeof renderInk> | undefined;

    try {
      app = renderInk(
        <ConversationView
          ui={UI}
          lang="en"
          conversation={conversation}
          userMessageColors={FALLBACK_USER_MESSAGE_COLORS}
          initialEntries={[]}
          submitMode="chat"
          autoSubmit={false}
          initialHistory={[]}
          initialDraft={{ text: 'やあてすと', cursor: 2 }}
          initialQueue={[]}
          residentSession={false}
          modelLabel={() => MODEL_LABEL}
          onExit={() => undefined}
        />,
        {
          stdout: stdout as unknown as NodeJS.WriteStream,
          stderr: stderr as unknown as NodeJS.WriteStream,
          stdin: createTestInput(),
          exitOnCtrlC: false,
          interactive: true,
          patchConsole: false,
        },
      );

      await waitForOutput(stdout, (value) => value.includes('やあてすと'), 'Japanese draft');
      await flushFrames();
      await writeTerminalFrames(terminal, stdout.frames);

      const screenRows = Array.from({ length: stdout.rows }, (_, index) => (
        terminal.buffer.active.getLine(terminal.buffer.active.baseY + index)?.translateToString(true) ?? ''
      ));
      const promptRow = screenRows.find((row) => row.includes('やあてすと'));
      if (promptRow === undefined) {
        throw new Error('The Japanese draft was not present in the terminal screen.');
      }
      const draftStart = promptRow.indexOf('やあてすと');

      expect(terminal.buffer.active.cursorX).toBe(draftStart + stringWidth('やあ'));
      expect(terminal.buffer.active.cursorY + terminal.buffer.active.baseY)
        .toBe(screenRows.indexOf(promptRow));
    } finally {
      terminal.dispose();
      app?.unmount();
    }
  });

  it('should keep the terminal input cursor at the Japanese draft insertion point with queued lines visible', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const stdout = new ResizableOutput(80, 20);
    const stderr = new PassThrough();
    const input = createTestInput();
    const terminal = new Terminal({
      allowProposedApi: true,
      cols: stdout.columns,
      rows: stdout.rows,
      convertEol: true,
    });
    let app: ReturnType<typeof renderInk> | undefined;

    try {
      app = renderInk(
        <ConversationView
          ui={UI}
          lang="en"
          conversation={conversation}
          userMessageColors={FALLBACK_USER_MESSAGE_COLORS}
          initialEntries={[]}
          submitMode="chat"
          autoSubmit={false}
          initialHistory={[]}
          initialDraft={undefined}
          initialQueue={[]}
          residentSession={false}
          modelLabel={() => MODEL_LABEL}
          onExit={() => undefined}
        />,
        {
          stdout: stdout as unknown as NodeJS.WriteStream,
          stderr: stderr as unknown as NodeJS.WriteStream,
          stdin: input,
          exitOnCtrlC: false,
          interactive: true,
          patchConsole: false,
        },
      );

      await waitForOutput(stdout, (value) => value.includes(UI.placeholder), 'initial prompt');
      input.write('first question');
      await waitForOutput(stdout, (value) => stripAnsi(value).includes(visiblePromptLine('first question', 14, 80)), 'first question draft');
      input.write(ENTER);
      await waitForOutput(stdout, (value) => value.includes(UI.thinking), 'busy status');
      input.write('queued one');
      await waitForOutput(stdout, (value) => stripAnsi(value).includes(visiblePromptLine('queued one', 10, 80)), 'first queued draft');
      input.write(ENTER);
      await waitForOutput(stdout, (value) => value.includes(UI.queuedHint), 'visible queue summary');
      input.write('queued two');
      await waitForOutput(stdout, (value) => stripAnsi(value).includes(visiblePromptLine('queued two', 10, 80)), 'second queued draft');
      input.write(ENTER);
      await flushFrames();
      input.write('やあ');
      await waitForOutput(stdout, (value) => value.includes('やあ'), 'initial Japanese draft');
      input.write('てすと');
      await waitForOutput(stdout, (value) => value.includes('やあてすと'), 'continued Japanese draft');
      await writeTerminalFrames(terminal, stdout.frames);

      const screenRows = Array.from({ length: stdout.rows }, (_, index) => (
        terminal.buffer.active.getLine(terminal.buffer.active.baseY + index)?.translateToString(true) ?? ''
      ));
      expect(screenRows.some((row) => row.includes('❯ queued one'))).toBe(true);
      expect(screenRows.some((row) => row.includes('❯ queued two'))).toBe(true);
      const promptRow = screenRows.find((row) => row.includes('❯ やあてすと'));
      if (promptRow === undefined) {
        throw new Error('The Japanese draft was not present in the terminal screen.');
      }
      const draftStart = promptRow.indexOf('やあてすと');
      const expectedCursorX = draftStart + stringWidth('やあてすと');

      expect(terminal.buffer.active.cursorX).toBe(expectedCursorX);
      expect(terminal.buffer.active.cursorY + terminal.buffer.active.baseY)
        .toBe(screenRows.indexOf(promptRow));
    } finally {
      terminal.dispose();
      app?.unmount();
    }
  });

  it('should show local notices at five and six terminal rows', async () => {
    const renderLocalNotice = async (rows: number) => {
      const conversation = createScriptedConversation(
        new Map<string, TuiLocalCommand>([
          ['/accept', { kind: 'notice', message: 'No assistant response found.' }],
        ]),
        NO_ORDER_COMMANDS,
      );
      const stdout = new ResizableOutput(80, rows);
      const stderr = new PassThrough();
      const input = createTestInput();
      const terminal = new Terminal({
        allowProposedApi: true,
        cols: stdout.columns,
        rows,
        convertEol: true,
      });
      const onExit = vi.fn();
      let app: ReturnType<typeof renderInk> | undefined;

      try {
        app = renderInk(
          <ConversationView
            ui={UI}
            lang="en"
            conversation={conversation}
            userMessageColors={FALLBACK_USER_MESSAGE_COLORS}
            initialEntries={[]}
            submitMode="chat"
            autoSubmit={false}
            initialHistory={[]}
            initialDraft={undefined}
            initialQueue={[]}
            residentSession={false}
            modelLabel={() => MODEL_LABEL}
            onExit={onExit}
          />,
          {
            stdout: stdout as unknown as NodeJS.WriteStream,
            stderr: stderr as unknown as NodeJS.WriteStream,
            stdin: input,
            exitOnCtrlC: false,
            interactive: true,
            patchConsole: false,
          },
        );

        input.write('/accept');
        await waitForOutput(stdout, (value) => value.includes('/accept'), 'local command draft');
        input.write(ENTER);
        await flushFrames();
        await writeTerminalFrames(terminal, stdout.frames);

        return {
          conversation,
          onExit,
          output: stdout.frames.join(''),
          screen: getVisibleTerminalText(terminal, rows),
        };
      } finally {
        terminal.dispose();
        app?.unmount();
      }
    };

    const fiveRows = await renderLocalNotice(5);
    const sixRows = await renderLocalNotice(6);

    expect(fiveRows.screen).toContain('No assistant response found.');
    // The notice takes priority over the two border rows.
    expect(fiveRows.screen).not.toMatch(/[╭╮╰╯]/u);
    expect(fiveRows.output).not.toContain('\x1b[3J');
    expect(fiveRows.conversation.submitCalls).toHaveLength(0);
    expect(fiveRows.onExit).not.toHaveBeenCalled();

    expect(sixRows.screen).toContain('No assistant response found.');
    expect(countOccurrences(sixRows.screen, '╭')).toBe(1);
    expect(countOccurrences(sixRows.screen, '╰')).toBe(1);
    expect(sixRows.output).not.toContain('\x1b[3J');
    expect(sixRows.conversation.submitCalls).toHaveLength(0);
    expect(sixRows.onExit).not.toHaveBeenCalled();
  });

  it('should keep a five-row image failure notice bounded during response streaming', async () => {
    const conversation = {
      ...createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS),
      pasteClipboardImage: () => Promise.reject(new Error('Clipboard does not contain an image.')),
    };
    const stdout = new ResizableOutput(80, 5);
    const stderr = new PassThrough();
    const input = createTestInput();
    const terminal = new Terminal({
      allowProposedApi: true,
      cols: stdout.columns,
      rows: stdout.rows,
      convertEol: true,
    });
    let app: ReturnType<typeof renderInk> | undefined;
    let appliedFrameCount = 0;

    const applyNewFrames = async (): Promise<void> => {
      await writeTerminalFrames(terminal, stdout.frames.slice(appliedFrameCount));
      appliedFrameCount = stdout.frames.length;
    };

    try {
      app = renderInk(
        <ConversationView
          ui={UI}
          lang="en"
          conversation={conversation}
          userMessageColors={FALLBACK_USER_MESSAGE_COLORS}
          initialEntries={[]}
          submitMode="chat"
          autoSubmit
          initialHistory={[]}
          initialDraft={{ text: 'draft', cursor: 5 }}
          initialQueue={[]}
          residentSession={false}
          modelLabel={() => MODEL_LABEL}
          onExit={() => undefined}
        />,
        {
          stdout: stdout as unknown as NodeJS.WriteStream,
          stderr: stderr as unknown as NodeJS.WriteStream,
          stdin: input,
          exitOnCtrlC: false,
          interactive: true,
          patchConsole: false,
        },
      );

      await waitForOutput(
        stdout,
        (value) => value.includes('⠋') && conversation.submitCalls.length === 1,
        'response without transcript history',
      );
      await applyNewFrames();
      input.write(CTRL_V);
      await flushFrames();
      await applyNewFrames();

      const firstSubmission = conversation.submitCalls[0];
      if (firstSubmission === undefined) {
        throw new Error('The test conversation did not receive the initial submission.');
      }
      firstSubmission.onAssistantChunk('streamed update');
      await waitForOutput(
        stdout,
        (value) => value.includes('streamed update'),
        'stream update after image failure',
      );
      await applyNewFrames();

      const failureScreen = getVisibleTerminalText(terminal, stdout.rows);

      expect(failureScreen).toContain('Clipboard does not contain an image.');
      expect(failureScreen).toContain(visiblePromptLine('draft', 5, 80));
      expect(failureScreen).toContain(UI.responding);
      expect(failureScreen).toContain('streamed update');
      expect(await getMaximumTerminalScrollbackOffset(stdout)).toBe(0);
      expect(stdout.frames.join('')).not.toContain('\x1b[3J');

      input.write('!');
      await waitForOutput(stdout, (value) => stripAnsi(value).includes(visiblePromptLine('draft!', 6, 80)), 'edited draft');
      input.write(ENTER);
      await waitForOutput(
        stdout,
        (value) => value.includes(UI.queuedHint),
        'queued draft after image failure',
      );
      firstSubmission.onAssistantChunk('second streamed update');
      await waitForOutput(
        stdout,
        (value) => value.includes('second streamed update'),
        'another stream update before queue drain',
      );
      await applyNewFrames();
      expect(await getMaximumTerminalScrollbackOffset(stdout)).toBe(0);

      conversation.resolveWith({ kind: 'assistant_response', content: 'first answer' });
      await waitForOutput(
        stdout,
        (value) => value.includes('⠋') && conversation.submitCalls.length === 2,
        'queued draft submission',
      );
      await applyNewFrames();

      expect(conversation.submitCalls[1]?.text).toBe('draft!');
      expect(getVisibleTerminalText(terminal, stdout.rows)).not.toContain(
        'Clipboard does not contain an image.',
      );
      expect(stdout.frames.join('')).not.toContain('\x1b[3J');
    } finally {
      terminal.dispose();
      app?.unmount();
      if (conversation.submitCalls.length > 0) {
        conversation.resolveWith({ kind: 'assistant_response', content: 'cleanup response' });
      }
    }
  });

  it('should preserve terminal scrollback while a long transcript rerenders for spinner and streamed text', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const stdout = new ResizableOutput(80, 8);
    const stderr = new PassThrough();
    const initialEntries: TranscriptEntry[] = Array.from({ length: 12 }, (_, index) => ({
      role: 'system' as const,
      content: `archive-entry-${index}`,
    }));
    const input = createTestInput();
    const terminal = new Terminal({
      allowProposedApi: true,
      cols: stdout.columns,
      rows: stdout.rows,
      convertEol: true,
    });
    let app: ReturnType<typeof renderInk> | undefined;

    try {
      app = renderInk(
        <ConversationView
          ui={UI}
          lang="en"
          conversation={conversation}
          userMessageColors={FALLBACK_USER_MESSAGE_COLORS}
          initialEntries={initialEntries}
          submitMode="chat"
          autoSubmit={false}
          initialHistory={[]}
          initialDraft={undefined}
          initialQueue={[]}
          residentSession={false}
          modelLabel={() => MODEL_LABEL}
          onExit={() => undefined}
        />,
        {
          stdout: stdout as unknown as NodeJS.WriteStream,
          stderr: stderr as unknown as NodeJS.WriteStream,
          stdin: input,
          exitOnCtrlC: false,
          interactive: true,
          patchConsole: false,
        },
      );

      await waitForOutput(stdout, (captured) => captured.includes('archive-entry-11'), 'initial transcript');
      await writeTerminalFrames(terminal, stdout.frames);
      expect(terminal.buffer.active.baseY).toBeGreaterThan(2);
      terminal.scrollToLine(2);
      const scrollPositionBeforeResponse = terminal.buffer.active.viewportY;
      const outputFrameCountBeforeResponse = stdout.frames.length;

      input.write('question during response');
      await waitForOutput(stdout, (captured) => stripAnsi(captured).includes(visiblePromptLine('question during response', 24, 80)), 'draft echo');
      input.write(ENTER);
      await waitForOutput(
        stdout,
        (captured) => captured.includes('⠋') && conversation.submitCalls.length === 1,
        'response spinner',
      );

      const submission = conversation.submitCalls[0];
      if (submission === undefined) {
        throw new Error('The test conversation did not receive the submitted question.');
      }
      submission.onAssistantChunk('streamed segment one');
      await waitForOutput(
        stdout,
        (value) => value.includes('streamed segment one'),
        'first streamed segment',
      );
      submission.onAssistantChunk('streamed segment two');
      const captured = await waitForOutput(
        stdout,
        (value) => value.includes('streamed segment one')
          && value.includes('streamed segment two')
          && [...'⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'].filter((frame) => value.includes(frame)).length >= 2,
        'second streamed segment and another spinner frame',
      );
      await writeTerminalFrames(terminal, stdout.frames.slice(outputFrameCountBeforeResponse));

      expect(terminal.buffer.active.viewportY).toBe(scrollPositionBeforeResponse);
      expect(captured).not.toContain('\x1b[3J');
    } finally {
      terminal.dispose();
      app?.unmount();
    }
  });

  it('should keep queued input and completion selection inside a small live area', async () => {
    const availability: CommandAvailability = {
      ...NO_ORDER_COMMANDS,
      enableTellCommand: true,
      enableSettingsCommands: true,
    };
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, availability);
    const stdout = new ResizableOutput(80, 8);
    const stderr = new PassThrough();
    const input = createTestInput();
    let app: ReturnType<typeof renderInk> | undefined;

    try {
      app = renderInk(
        <ConversationView
          ui={UI}
          lang="en"
          conversation={conversation}
          userMessageColors={FALLBACK_USER_MESSAGE_COLORS}
          initialEntries={[]}
          submitMode="chat"
          autoSubmit
          initialHistory={[]}
          initialDraft={undefined}
          initialQueue={[]}
          residentSession={false}
          modelLabel={() => MODEL_LABEL}
          onExit={() => undefined}
        />,
        {
          stdout: stdout as unknown as NodeJS.WriteStream,
          stderr: stderr as unknown as NodeJS.WriteStream,
          stdin: input,
          exitOnCtrlC: false,
          interactive: true,
          patchConsole: false,
        },
      );

      await waitForOutput(
        stdout,
        (captured) => captured.includes('⠋') && conversation.submitCalls.length === 1,
        'pending response',
      );
      for (let index = 0; index < 7; index += 1) {
        input.write(`queued item ${index}`);
        await waitForOutput(
          stdout,
          (value) => stripAnsi(value).includes(visiblePromptLine(`queued item ${index}`, `queued item ${index}`.length, 80)),
          `queued draft ${index}`,
        );
        const queuedStart = stdout.frames.length;
        input.write(ENTER);
        // With both input borders, height 8 leaves room for one queued row.
        const expectedQueueSummary = index === 0
          ? UI.queuedHint
          : UI.queuedMore.replace('{count}', String(index));
        await waitForOutput(
          stdout,
          () => {
            const latest = stdout.frames.slice(queuedStart).join('');
            return latest.includes(expectedQueueSummary) && latest.includes(UI.placeholder);
          },
          `queued line ${index}: ${expectedQueueSummary}`,
        );
      }
      input.write('/');
      await waitForOutput(
        stdout,
        (value) => value.includes(UI.queuedHint) && value.includes('❯ /accept'),
        'queued input and completion choices',
      );
      input.write(ARROW_DOWN);
      const captured = await waitForOutput(
        stdout,
        (value) => value.includes('❯ /go'),
        'completion selection update',
      );

      expect(captured).toContain(UI.queuedHint);
      expect(await getMaximumTerminalScrollbackOffset(stdout)).toBe(0);
      expect(captured).not.toContain('\x1b[3J');
    } finally {
      app?.unmount();
      if (conversation.submitCalls.length > 0) {
        conversation.resolveWith({ kind: 'assistant_response', content: 'ignored after unmount' });
      }
    }
  });

  it('should restore committed session history once across queued handoffs, execution and resizes', async () => {
    const terminal = installProcessPseudoTerminal(40);
    const cwd = mkdtempSync(join(tmpdir(), 'takt-tui-scrollback-'));
    const conversation = createScriptedConversation(
      new Map<string, TuiLocalCommand>([
        ['/tell additional instruction', {
          kind: 'handoff',
          id: 'tell',
          text: 'additional instruction',
        }],
        ['/go create execution', {
          kind: 'choose_action',
          task: 'unique-go-task',
          origin: 'go',
        }],
      ]),
      { ...NO_ORDER_COMMANDS, enableTellCommand: true },
    );
    const selectedActions: { task: string; origin?: string }[] = [];
    const dispatchedResults: InteractiveModeResult[] = [];
    const onHandoff = vi.fn(async (id: string, text: string) => {
      expect(id).toBe('tell');
      expect(text).toBe('additional instruction');
      return { kind: 'continue' as const, notice: 'tell notice once' };
    });
    let submissionResolved = false;
    let runFinished = false;
    const run = runTuiConversation({
      cwd,
      lang: 'en',
      conversation,
      getProvider: () => 'mock',
      initialEntries: [
        { role: 'system', content: 'archive-entry-alpha' },
        { role: 'system', content: 'archive-entry-beta' },
      ],
      submitMode: 'chat',
      autoSubmit: false,
      modelLabel: () => MODEL_LABEL,
      chooseAction: async (task, origin) => {
        selectedActions.push({ task, ...(origin === undefined ? {} : { origin }) });
        return { action: 'execute', task: 'unique-selected-task' };
      },
      continuePrompt: 'continue editing',
      dispatchPlaceholder: 'Executing selected task',
      dispatch: async (result) => {
        dispatchedResults.push(result);
        return 'execution notice once';
      },
      onHandoff,
    });
    void run.then(
      () => { runFinished = true; },
      () => { runFinished = true; },
    );

    try {
      await waitForOutput(terminal.stdout, (value) => value.includes('archive-entry-beta'), 'initial transcript');
      terminal.stdin.write('unique-user-message');
      await waitForOutput(
        terminal.stdout,
        (value) => stripAnsi(value).includes(visiblePromptLine('unique-user-message', 19, 40)),
        'user draft',
      );
      terminal.stdin.write(ENTER);
      await waitForOutput(
        terminal.stdout,
        (value) => value.includes('⠋') && conversation.submitCalls.length === 1,
        'submitted response',
      );

      terminal.stdin.write('/tell additional instruction');
      await waitForOutput(
        terminal.stdout,
        (value) => value.includes('/tell additional instruction'),
        'tell command draft during response',
      );
      terminal.stdin.write(ENTER);
      await waitForOutput(
        terminal.stdout,
        (value) => value.includes(UI.queuedHint)
          && value.includes('/tell additional instruction'),
        'queued tell handoff',
      );

      const submission = conversation.submitCalls[0];
      if (submission === undefined) {
        throw new Error('The test conversation did not receive the submitted message.');
      }
      submission.onAssistantChunk('streaming-only-preview');
      await waitForOutput(
        terminal.stdout,
        (value) => value.includes('streaming-only-preview'),
        'streaming preview',
      );
      conversation.resolveWith({
        kind: 'assistant_response',
        content: 'unique-final-answer',
        notices: ['unique-response-notice'],
      });
      submissionResolved = true;
      await waitForOutput(
        terminal.stdout,
        (value) => value.includes('tell notice once'),
        'response commit before queued tell handoff',
      );
      expect(conversation.submitCalls).toHaveLength(1);

      terminal.stdin.write('/go create execution');
      await waitForOutput(
        terminal.stdout,
        (value) => value.includes('/go create execution'),
        'go command draft',
      );
      terminal.stdin.write(ENTER);
      await waitForOutput(
        terminal.stdout,
        (value) => value.includes('execution notice once'),
        'execution dispatch remount',
      );
      const initialColumns = terminal.stdout.columns;
      const resizeStart = terminal.stdout.frames.length;
      const resizeOperations: Array<{ columns: number; start: number; end: number }> = [];
      for (const columns of [60, 80]) {
        const start = terminal.stdout.frames.length;
        terminal.stdout.resize(columns);
        await new Promise<void>((resolve) => setTimeout(resolve, 200));
        resizeOperations.push({ columns, start, end: terminal.stdout.frames.length });
      }
      terminal.stdin.write(CTRL_D);
      const result = await run;
      runFinished = true;

      expect(result).toMatchObject({ action: 'cancel', task: '' });
      expect(onHandoff).toHaveBeenCalledExactlyOnceWith('tell', 'additional instruction', undefined);
      expect(terminal.stdout.frames.join('')).not.toMatch(/\x1b\[(?:2|3)J/);
      expect(selectedActions).toEqual([{ task: 'unique-go-task', origin: 'go' }]);
      expect(dispatchedResults).toMatchObject([{ action: 'execute', task: 'unique-selected-task' }]);
      const committedEntries = [
        'archive-entry-alpha',
        'archive-entry-beta',
        'unique-response-notice',
        'unique-final-answer',
        'tell notice once',
        'execution notice once',
      ];
      const terminalOutput = new Terminal({
        allowProposedApi: true,
        cols: initialColumns,
        rows: terminal.stdout.rows,
        convertEol: true,
      });
      try {
        await writeTerminalFrames(terminalOutput, terminal.stdout.frames.slice(0, resizeStart));
        for (const { columns, start, end } of resizeOperations) {
          terminalOutput.resize(columns, terminal.stdout.rows);
          await writeTerminalFrames(terminalOutput, terminal.stdout.frames.slice(start, end));
          const buffer = getTerminalText(terminalOutput);
          for (const entry of committedEntries) {
            expect(countOccurrences(buffer, entry), buffer).toBe(1);
          }
          expect(countOccurrences(buffer, 'unique-user-message'), buffer).toBe(1);
          expect(countOccurrences(buffer, '/tell additional instruction'), buffer).toBe(1);
        }
        const lastResize = resizeOperations.at(-1);
        await writeTerminalFrames(terminalOutput, terminal.stdout.frames.slice(lastResize?.end ?? resizeStart));
        const scrollback = Array.from(
          { length: terminalOutput.buffer.active.length },
          (_, index) => terminalOutput.buffer.active.getLine(index)?.translateToString(true) ?? '',
        ).join('\n');
        const entryCounts = Object.fromEntries(
          committedEntries.map((entry) => [entry, countOccurrences(scrollback, entry)]),
        );
        const committedInputEntryCounts = {
          'unique-user-message': countOccurrences(scrollback, 'unique-user-message'),
          '/tell additional instruction': countOccurrences(scrollback, '/tell additional instruction'),
        };
        expect({ entryCounts, committedInputEntryCounts }).toEqual({
          entryCounts: Object.fromEntries(committedEntries.map((entry) => [entry, 1])),
          committedInputEntryCounts: {
            'unique-user-message': 1,
            '/tell additional instruction': 1,
          },
        });
      } finally {
        terminalOutput.dispose();
      }
    } finally {
      if (!runFinished) {
        if (conversation.submitCalls.length > 0 && !submissionResolved) {
          submissionResolved = true;
          conversation.resolveWith({ kind: 'assistant_response', content: 'cleanup response' });
        }
        terminal.stdin.write(CTRL_D);
        await Promise.race([
          run.then(() => undefined, () => undefined),
          new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
        ]);
      }
      terminal.restore();
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe('ConversationView conversation log order', () => {
  const CTRL_O = '\x0f';

  async function begin(app: ReturnType<typeof render>, conversation: ScriptedConversation, text = 'inspect the code'): Promise<TuiSubmitInput> {
    await flushFrames();
    app.stdin.write(text);
    await flushFrames();
    app.stdin.write(ENTER);
    await flushFrames();
    const input = conversation.submitCalls.at(-1);
    if (input === undefined) throw new Error('The view did not start a submission.');
    return input;
  }

  function emit(input: TuiSubmitInput, event: StreamEvent): void {
    if (input.onStreamEvent === undefined) throw new Error('The submission has no stream sink.');
    input.onStreamEvent(event);
  }

  function frameOf(app: ReturnType<typeof render>): string {
    return stripAnsi(app.lastFrame() ?? '');
  }

  /** Rows above the prompt box: the transcript and the running area. */
  function rowsAbovePrompt(frame: string): string[] {
    const rows = frame.split('\n');
    return rows.slice(0, rows.findIndex((row) => row.startsWith('╭')));
  }

  function expectInOrder(frame: string, parts: readonly string[]): void {
    let from = 0;
    for (const part of parts) {
      const index = frame.indexOf(part, from);
      expect(index, `${part} after offset ${from}\n${frame}`).toBeGreaterThanOrEqual(from);
      from = index + part.length;
    }
  }

  it('should show the user line, thinking, tools and the reply in the order they happened, each committed once', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    try {
      const input = await begin(app, conversation);
      emit(input, { type: 'thinking', data: { thinking: 'Plan: read ' } });
      emit(input, { type: 'thinking', data: { thinking: 'the file' } });
      await flushFrames();
      const live = frameOf(app);
      expect(rowsAbovePrompt(live).at(-1)).toBe('◇ Plan: read the file');
      expect(countOccurrences(live, 'Plan: read the file')).toBe(1);
      expect(statusRows(live).join('\n')).toContain(UI.extendedThinking);
      expect(statusRows(live).join('\n')).not.toContain('Plan: read');

      emit(input, { type: 'tool_use', data: { id: 'read', tool: 'Read', input: { file_path: 'a.ts' } } });
      await flushFrames();
      const running = frameOf(app);
      expect(countOccurrences(running, '◇ Plan: read the file')).toBe(1);
      expect(rowsAbovePrompt(running).some((row) => row.startsWith('◆ Read a.ts …'))).toBe(true);

      emit(input, { type: 'tool_result', data: { id: 'read', content: 'file-body', isError: false } });
      emit(input, { type: 'thinking', data: { thinking: 'Now answer.' } });
      await flushFrames();
      input.onAssistantChunk('streamed ');
      input.onAssistantChunk('answer');
      await flushFrames();
      expect(countOccurrences(frameOf(app), 'streamed answer')).toBe(1);
      conversation.resolveWith({ kind: 'assistant_response', content: 'final answer' });
      await flushFrames();

      const done = frameOf(app);
      expectInOrder(done, ['❯ inspect the code', '◇ Plan: read the file', '◆ Read a.ts ✓', 'file-body', '◇ Now answer.', '● final answer']);
      for (const once of ['Plan: read the file', 'file-body', 'Now answer.', 'final answer']) {
        expect(countOccurrences(done, once), once).toBe(1);
      }
      expect(done).not.toContain('streamed answer');
    } finally {
      app.unmount();
    }
  });

  it('should keep the status label and add no thinking entry when the provider sends no thinking text', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    try {
      const input = await begin(app, conversation);
      emit(input, { type: 'thinking', data: { thinking: '' } });
      await flushFrames();
      expect(statusRows(frameOf(app)).join('\n')).toContain(UI.extendedThinking);
      expect(frameOf(app)).not.toContain('◇');
      conversation.resolveWith({ kind: 'assistant_response', content: 'plain answer' });
      await flushFrames();
      expect(frameOf(app)).toContain('● plain answer');
      expect(frameOf(app)).not.toContain('◇');
    } finally {
      app.unmount();
    }
  });

  it('should keep the running tool area between the transcript and the prompt instead of below the status row', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    try {
      const input = await begin(app, conversation);
      emit(input, { type: 'tool_use', data: { id: 'build', tool: 'Bash', input: { command: 'npm run build' } } });
      emit(input, { type: 'tool_output', data: { id: 'build', tool: 'Bash', output: '> tsc -p tsconfig.json\n' } });
      await flushFrames();
      const rows = frameOf(app).split('\n');
      const prompt = rows.findIndex((row) => row.startsWith('╭'));
      const tool = rows.findIndex((row) => row.startsWith('◆ Bash Ran npm run build … running'));
      expect(tool).toBeGreaterThan(-1);
      expect(tool).toBeLessThan(prompt);
      expect(rows[tool + 1]).toBe('  > tsc -p tsconfig.json');
      expect(rows.findIndex((row) => /Tools:/u.test(row))).toBeLessThan(prompt);
      expect(rows.findIndex((row) => statusRows(row).length > 0)).toBeGreaterThan(prompt);
    } finally {
      app.unmount();
    }
  });

  it('should hold a queued line above the prompt and move it into the transcript once when its turn starts', async () => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    const heading = getLabel('tui.ui.queuedCount', 'en', { count: '1' });
    try {
      const first = await begin(app, conversation);
      emit(first, { type: 'tool_use', data: { id: 'before', tool: 'Read', input: { file_path: 'before.ts' } } });
      emit(first, { type: 'tool_result', data: { id: 'before', content: 'before-result', isError: false } });
      app.stdin.write('next request');
      await flushFrames();
      app.stdin.write(ENTER);
      await flushFrames();
      const queued = frameOf(app).split('\n');
      const headingRow = queued.findIndex((row) => row.includes(heading));
      expect(headingRow).toBeGreaterThan(-1);
      expect(queued[headingRow]).toContain(UI.queuedHint);
      expect(queued[headingRow + 1]).toBe('❯ next request');
      expect(queued[headingRow + 2]!.startsWith('╭')).toBe(true);
      expect(countOccurrences(frameOf(app), 'next request')).toBe(1);

      emit(first, { type: 'tool_use', data: { id: 'after', tool: 'Read', input: { file_path: 'after.ts' } } });
      emit(first, { type: 'tool_result', data: { id: 'after', content: 'after-result', isError: false } });
      conversation.resolveWith({ kind: 'assistant_response', content: 'first answer' });
      await flushFrames();
      const moved = frameOf(app);
      expect(conversation.submitCalls.map(({ text }) => text)).toEqual(['inspect the code', 'next request']);
      expectInOrder(moved, ['❯ inspect the code', 'before-result', 'after-result', '● first answer', '❯ next request']);
      expect(countOccurrences(moved, 'next request')).toBe(1);
      expect(moved).not.toContain(heading);
    } finally {
      app.unmount();
    }
  });

  it.each(['interrupted', 'error'] as const)('should keep the thinking and tools shown so far and record the %s turn after them', async (ending) => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const app = renderConversation(conversation, 'chat', vi.fn());
    try {
      const input = await begin(app, conversation);
      emit(input, { type: 'tool_use', data: { id: 'done', tool: 'Bash', input: { command: 'npm test' } } });
      emit(input, { type: 'tool_result', data: { id: 'done', content: 'kept-result', isError: false } });
      emit(input, { type: 'thinking', data: { thinking: 'Half-finished thought' } });
      await flushFrames();
      if (ending === 'interrupted') app.stdin.write(ESC);
      else conversation.resolveWith({ kind: 'error', message: 'provider failed' });
      await flushFrames();
      const frame = frameOf(app);
      expectInOrder(frame, ['◆ Bash Ran npm test ✓', 'kept-result', '◇ Half-finished thought',
        ending === 'interrupted' ? UI.responseInterrupted : 'provider failed']);
      expect(countOccurrences(frame, 'Half-finished thought')).toBe(1);
      if (ending === 'interrupted') conversation.resolveWith({ kind: 'assistant_response', content: 'late' });
    } finally {
      app.unmount();
    }
  });

  it.each(['ja', 'en'] as const)('should mark omitted output with a dim [more] and show the raw times only when expanded in %s', async (lang) => {
    const conversation = createScriptedConversation(NO_LOCAL_COMMANDS, NO_ORDER_COMMANDS);
    const level = chalk.level;
    chalk.level = 3;
    const app = renderConversation(conversation, 'chat', vi.fn(), { lang });
    let now = 1794811657541;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const input = await begin(app, conversation);
      emit(input, { type: 'tool_use', data: { id: 'log', tool: 'Bash', input: { command: 'cat log' } } });
      emit(input, { type: 'tool_use', data: { id: 'running', tool: 'Read', input: { file_path: 'running.ts' } } });
      now += 74;
      emit(input, { type: 'tool_result', data: { id: 'log', content: 'one\ntwo\nthree\nfour', isError: false } });
      await flushFrames();
      const compact = frameOf(app);
      expectInOrder(compact, ['◆ Bash Ran cat log ✓ 74 ms', '  one', '  two', '  three', '  [more]']);
      for (const raw of ['@1794811657541', '#1', getLabel('tui.ui.toolHistoryCompletion', lang), '[出力を省略・続きあり]', '[truncated; more]']) {
        expect(compact).not.toContain(raw);
      }
      const committed = (app.lastFrame() ?? '').split('\n').find((row) => stripAnsi(row) === '  [more]');
      expect(committed).toContain('\x1b[2m');
      app.stdin.write(CTRL_O);
      await flushFrames();
      expect(frameOf(app)).toContain('@1794811657541');
    } finally {
      clock.mockRestore();
      app.unmount();
      chalk.level = level;
    }
  });
});
