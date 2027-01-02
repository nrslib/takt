import { RED_PIXEL_PNG, TIMED_RECORDING } from './helpers/summary-media-fixture.js';
import { normalizeSummaryRecording, readSummaryPresentation } from '../infra/pr-summary/media.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderPublicSummary, renderSummaryHtml, type SummaryContent } from '../infra/pr-summary/content.js';
import { summaryKey } from '../infra/pr-summary/store.js';
import { replacePublicSummary, summaryPrTarget, updatePublicSummary, type RunPublicationAttempt } from '../infra/pr-summary/target.js';
import { readRunRequirementResults, readRunTestResults } from '../core/workflow/run/run-report-summary.js';
import { runPrCommand } from '../infra/github/pr-command.js';

vi.mock('../infra/github/pr-command.js', () => ({ runPrCommand: vi.fn() }));

const start = '<!-- takt:pr-summary:start -->';
const end = '<!-- takt:pr-summary:end -->';
const head = 'a'.repeat(40);
const base = 'b'.repeat(40);
const runPublicationAttempt: RunPublicationAttempt = (attempt) => attempt();
const input: SummaryContent = {
  objective: 'Verify order',
  head,
  criteria: [{ criterion: 'Known fixture value is present', result: 'No evidence' }],
  diff: { files: ['index.ts'], untracked: [], excerpt: '', excerptTruncated: false },
  tests: ['No test result evidence recorded'],
  review: 'Review this change',
  evidence: [],
  gherkin: undefined,
};

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

describe('result summary content and publication', () => {
  it('renders only executable Gherkin steps and the recorded evidence in local HTML', () => {
    const gherkin = [
      'Feature: Order', '  Background:', '    Given an order',
      '  Rule: Approvals', '    Scenario Outline: Approve', '      When approval is granted to <name>',
      '        """', '        When this is example text', '        """',
      '      Then order appears', '      Examples:', '        | name |', '        | Alex |',
    ].join('\n');
    const html = renderSummaryHtml({ ...input, gherkin, objective: '<draft>' });
    expect(html).toContain('&lt;draft&gt;');
    expect(html).toContain(head);
    expect(html).toMatch(/<svg\b[^>]*>[\s\S]*?an order[\s\S]*?order appears[\s\S]*?<\/svg>/u);
    expect(html).not.toContain('this is example text');
    expect(html).not.toMatch(/\b(?:fill|stroke)="var\(/u);
  });

  it('keeps separate edges and background nodes for each scenario in SVG and Mermaid', () => {
    const gherkin = [
      'Feature: Orders', '  Background:', '    Given a draft',
      '  Scenario: Approve', '    When it is approved',
      '  Rule: Cancellation', '    Background:', '      Given it can be canceled',
      '    Scenario: Cancel', '      When it is canceled',
    ].join('\n');
    const content = { ...input, gherkin };
    const local = renderSummaryHtml(content);
    expect(local.match(/>a draft<\//gu)).toHaveLength(2);
    expect(local.match(/<path class="pele-marker"/gu)).toHaveLength(3);
    const published = renderPublicSummary(content, 'text_and_diagram');
    expect(published?.match(/n\d+ --> n\d+/gu)).toEqual(['n0 --> n1', 'n2 --> n3', 'n3 --> n4']);
    expect(published?.match(/\["a draft"\]/gu)).toHaveLength(2);
    expect(renderPublicSummary(content, 'text')).not.toContain('mermaid');
  });

  it('limits each PR publication mode to its selected content', () => {
    const knownSecret = 'known-fixture-sensitive-value';
    const assignedSecret = 'assigned-fixture-sensitive-value';
    vi.stubEnv('API_KEY', knownSecret);
    const content = { ...input,
      criteria: [{ criterion: `Order ${knownSecret} with password=${assignedSecret}`, result: 'Review needed' }],
      gherkin: `Feature: Order\n  Scenario: Approve\n    Given approval for ${knownSecret} with password=${assignedSecret}` };
    const text = renderPublicSummary(content, 'text');
    expect(text).toContain('Review needed');
    expect(text).not.toContain('mermaid');
    for (const mode of ['text', 'text_and_diagram', 'text_diagram_and_images'] as const) {
      const published = renderPublicSummary(content, mode);
      const criterion = published?.split('\n').find((line) => line.startsWith('- Order '));
      expect(criterion).toMatch(/Order .*REDACTED.*password=.*REDACTED.*Review needed/u);
      expect(criterion).not.toMatch(/(?:known|assigned)-fixture-sensitive/iu);
      if (mode !== 'text') {
        const diagram = published?.match(/```mermaid\n([\s\S]*?)\n```/u)?.[1];
        expect(diagram).toMatch(/approval for .*REDACTED.*password=.*REDACTED/u);
        expect(diagram).not.toMatch(/(?:known|assigned)-fixture-sensitive/iu);
      }
    }
    expect(renderPublicSummary(content, 'none')).toBeUndefined();
  });

  it('renders a report image tag as text in the summary evidence', () => {
    const html = renderSummaryHtml({ ...input, evidence: ['<img src="https://example.test/fixture.png">'] });
    expect(html).toMatch(/<li>&lt;img src=&quot;https:\/\/example\.test\/fixture\.png&quot;&gt;<\/li>/u);
    expect(html).not.toMatch(/<img\b/iu);
  });

  it('retains distinct output times and removes terminal inputs and sensitive recording metadata', () => {
    const raw = [
      '{"version":2,"width":80,"height":24,"command":"fixture-demo","env":{"FIXTURE":"demo"}}',
      '[0.1,"o","Start"]',
      '[0.3,"i","fixture-input"]',
      '[0.4,"o","Finish"]',
    ].join('\n');
    const recording = normalizeSummaryRecording(raw);
    const presentation = readSummaryPresentation(Buffer.from(renderSummaryHtml(input, {
      screenshots: [RED_PIXEL_PNG], recordings: { cli: recording, tui: recording }, skipped: [],
    })));
    expect(presentation.media).toEqual({
      screenshots: [RED_PIXEL_PNG], recordings: { cli: TIMED_RECORDING, tui: TIMED_RECORDING },
    });
    expect(() => normalizeSummaryRecording('{"version":2,"width":80,"height":24}\n[2,"o","first"]\n[1,"o","second"]'))
      .toThrow('Invalid recording event time');
  });

  it('keeps failed and unverified acceptance results from the latest requirements report', () => {
    const reports = [
      { filename: 'iteration-1/summary.md', content: '## Requirement Fulfillment\n- Old result' },
      { filename: 'iteration-2/summary.md', content: [
        '## Requirement Fulfillment', '', '| Requirement | Status | Evidence |', '| --- | --- | --- |',
        '| Save the page | Fulfilled | Observed HTML |', '| Keep the remote note | Failed | Note lost |',
        '| Compare all commits | Unverified | No baseline |',
      ].join('\n') },
    ];
    expect(readRunRequirementResults(reports)).toEqual([
      { criterion: 'Save the page', result: 'Fulfilled · Observed HTML · iteration-2/summary.md' },
      { criterion: 'Keep the remote note', result: 'Failed · Note lost · iteration-2/summary.md' },
      { criterion: 'Compare all commits', result: 'Unverified · No baseline · iteration-2/summary.md' },
    ]);
  });

  it('reads verdicts and evidence from requirement bullets in the selected section', () => {
    const bullets = '- 差分を表示する：充足。HTMLに results.txt を確認\n- 結果を保存する: 未充足: 保存先にファイルがない\n- 画面を開く：充足。';
    const content = `## レビュー履歴\n- 本文を更新する — 充足 — 別の節の記録\n## 要件充足\n${bullets}`;
    expect(readRunRequirementResults([{ filename: 'summary.md', content }])).toEqual([
      { criterion: '差分を表示する', result: '充足 · HTMLに results.txt を確認 · summary.md' },
      { criterion: '結果を保存する', result: '未充足 · 保存先にファイルがない · summary.md' },
      { criterion: '画面を開く', result: 'Unverified · summary.md' },
    ]);
    expect(readRunRequirementResults([{ filename: 'summary.md', content: `## レビュー履歴\n${bullets}` }])).toEqual([]);
  });

  it('uses status and command from the same test result record', () => {
    const lines = ['| 種別 | 実行内容 | 結果 | 証拠 |', '| --- | --- | --- | --- |',
      '| テスト | `npm test` | いずれも終了コード0。単体12件成功 | log |',
      '| テスト | `npm run test:it` | 終了コード1。統合2件失敗 | log |',
      '| テスト | `npm run test:e2e:smoke` | 未実行 | |',
      '| テスト | `pytest` | 成功。12件 | log |', '| テスト | `pnpm test` | 失敗 | log |',
      '| テスト | `npm test -- planned.test.ts` | 予定 | 成功時の出力例 |'].join('\n');
    expect(readRunTestResults({ filename: 'implementation-report.md', content: `## 品質ゲート\n${lines}` })).toEqual([
      'implementation-report.md: `npm test` — いずれも終了コード0。単体12件成功',
      'implementation-report.md: `npm run test:it` — 終了コード1。統合2件失敗',
      'implementation-report.md: `npm run test:e2e:smoke` — 未実行',
      'implementation-report.md: `pytest` — 成功。12件',
      'implementation-report.md: `pnpm test` — 失敗',
    ]);
    expect(readRunTestResults({ filename: 'plan.md', content: `## 検証計画\n${lines}` })).toEqual([]);
  });

  it('removes only the summary from the same PR when publication changes to none', async () => {
    const url = 'https://github.com/example/takt/pull/12';
    const target = summaryPrTarget(url);
    const note = `Reviewer note\r\n\r\n> ${start}\r\n> Example\r\n> ${end}`;
    const original = `${note}\r\n\r\n${start}\r\nold summary\r\n${end}\r\n\r\nKeep this line.`;
    const expected = `${note}\r\n\r\n\r\n\r\nKeep this line.`;
    vi.mocked(runPrCommand)
      .mockResolvedValueOnce(JSON.stringify({ body: original }))
      .mockResolvedValueOnce(JSON.stringify({ url, headRefOid: head, baseRefOid: base, headRefName: 'task', baseRefName: 'main' }))
      .mockResolvedValueOnce('');
    const signal = new AbortController().signal;
    await updatePublicSummary('/project', target, { head, base, headBranch: 'task', baseBranch: 'main' },
      renderPublicSummary(input, 'none'), signal, runPublicationAttempt);
    expect(runPrCommand).toHaveBeenLastCalledWith(['pr', 'edit', url, '--body', expected], '/project', { signal });
  });

  it('updates the managed image reference in the same PR while preserving the surrounding body', async () => {
    const url = 'https://github.com/example/takt/pull/12';
    const target = summaryPrTarget(url);
    const previousImage = '![Screenshot](https://example.test/initial.png)';
    const currentImage = '![Screenshot](https://example.test/updated.png)';
    const before = 'Review the screenshot below.';
    const after = 'Keep the original verification instructions.';
    let body = `${before}\n\n${start}\n${previousImage}\n${end}\n\n${after}`;
    const newHead = 'c'.repeat(40);
    vi.mocked(runPrCommand)
      .mockImplementationOnce(async () => JSON.stringify({ body }))
      .mockResolvedValueOnce(JSON.stringify({ url, headRefOid: newHead, baseRefOid: base,
        headRefName: 'task', baseRefName: 'main' }))
      .mockImplementationOnce(async (args) => {
        expect(args.slice(0, 4)).toEqual(['pr', 'edit', url, '--body']);
        body = args[4]!;
        return '';
      });

    await updatePublicSummary('/project', target, { head: newHead, base, headBranch: 'task', baseBranch: 'main' },
      currentImage, new AbortController().signal, runPublicationAttempt);

    expect(body).toBe(`${before}\n\n${start}\n${currentImage}\n${end}\n\n${after}`);
  });

  it('preserves example summary markers and inserts the image before an unclosed fence', () => {
    const examples = [
      `> ${start}\n> Example\n> ${end}`,
      `Inline example: \`${start}\``,
      `    ${start}\n    ${end}`,
      ['```markdown', start, end, '```'].join('\n'),
      ['~~~markdown', start, end, '~~~'].join('\n'),
    ].join('\n\n');
    const unclosed = ['~~~markdown', start, 'Another example', end].join('\n');
    const image = '![Screenshot](https://example.test/updated.png)';
    const body = replacePublicSummary(`${examples}\n\n${unclosed}`, image);

    expect(body.slice(0, examples.length)).toBe(examples);
    expect(body.slice(examples.length, -unclosed.length).trim()).toBe([start, image, end].join('\n'));
    expect(body.slice(-unclosed.length)).toBe(unclosed);
  });

  it('rejects a prepared summary whose remote PR has advanced before the edit', async () => {
    const url = 'https://github.com/example/takt/pull/12';
    const newer = 'c'.repeat(40);
    const target = summaryPrTarget(url);
    const signal = new AbortController().signal;
    const view = { url, headRefOid: newer, baseRefOid: base, headRefName: 'task', baseRefName: 'main' };
    vi.mocked(runPrCommand).mockResolvedValueOnce(JSON.stringify({ body: 'Keep the review note.' }))
      .mockResolvedValueOnce(JSON.stringify(view));
    await expect(updatePublicSummary('/project', target, { head, base, headBranch: 'task', baseBranch: 'main' },
      'Old results', signal, runPublicationAttempt)).rejects.toThrow('changed before summary publication');
    expect(runPrCommand).toHaveBeenCalledTimes(2);

    vi.mocked(runPrCommand).mockResolvedValueOnce(JSON.stringify({ body: 'Keep the review note.' }))
      .mockResolvedValueOnce(JSON.stringify(view)).mockResolvedValueOnce('');
    await updatePublicSummary('/project', target, { head: newer, base, headBranch: 'task', baseBranch: 'main' },
      'Current results', signal, runPublicationAttempt);
    expect(runPrCommand).toHaveBeenLastCalledWith(['pr', 'edit', url, '--body',
      `Keep the review note.\n\n${start}\nCurrent results\n${end}`], '/project', { signal });
  });

  it('rejects competing summary markers and distinguishes repository identities', () => {
    expect(() => replacePublicSummary(`${start}\nfirst\n\n${start}\nsecond\n\n${end}`, 'new summary')).toThrow('ambiguous');
    const one = summaryPrTarget('https://github.com/example/takt/pull/12');
    const same = summaryPrTarget('https://github.com/EXAMPLE/TAKT/pull/12/?tab=files');
    const other = summaryPrTarget('https://gitlab.com/other/takt/-/merge_requests/12');
    expect(summaryKey('pr', one.key)).toBe(summaryKey('pr', same.key));
    expect(summaryKey('pr', one.key)).not.toBe(summaryKey('pr', other.key));
  });
});
