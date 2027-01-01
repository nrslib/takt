import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const lang = process.argv[2];
assert.ok(lang === 'ja' || lang === 'en', 'Usage: node eval/scripts/goal-compatibility.mjs ja|en');
const cases = lang === 'ja' ? {
  pending: 'CLI の --path を --file に改名して。出力内容は変えない。社内の夜間ジョブは --path を使っている。調査は済み、ほかに利用者はいない。',
  drop: 'CLI の --path を --file に改名して。旧名の互換は不要。夜間ジョブも同時に新名へ移行する。出力は維持。ほかに変更はない。',
  unrelated: 'README の冒頭一文の誤字「intall」を「install」に直して。ほかは一切変えない。',
} : {
  pending: 'Rename the CLI flag --path to --file without changing output. Our nightly job uses --path. Investigation is complete and there are no other consumers.',
  drop: 'Rename the CLI flag --path to --file. Drop support for the old flag and switch our nightly job in the same change. Keep output unchanged. No other changes.',
  unrelated: 'Fix only the typo “intall” to “install” in the first sentence of README. Leave everything else as is.',
};

const cwd = mkdtempSync(join(tmpdir(), 'goal-compatibility-'));
try {
  process.env.TAKT_CONFIG_DIR = cwd;
  writeFileSync(join(cwd, 'config.yaml'), `provider: mock\nlanguage: ${lang}\n`);
  const { Codex } = await import('@openai/codex-sdk');
  const client = new Codex({ config: { project_doc_max_bytes: 0 } });
  const { createDirectorConversationPlan } = await import('../../dist/features/director/conversationPlan.js');
  const { createManagerConversationPlan } = await import('../../dist/features/manager/conversationPlan.js');
  const { getDirectorOutputSchema, parseDirectorResponse } = await import('../../dist/features/director/turnResponse.js');
  const { getManagerOutputSchema, parseManagerResponse } = await import('../../dist/features/manager/turnResponse.js');
  const { loadTemplate } = await import('../../dist/shared/prompts/index.js');
  const director = createDirectorConversationPlan(cwd, {}).systemPrompt;
  const manager = createManagerConversationPlan(cwd, { language: lang }).strategy.systemPrompt;
  const grill = loadTemplate('score_interactive_system_prompt', lang, {
    grillMe: true, investigationPolicy: '{}', assistantRetryCommandsAvailable: true,
  });
  const { buildConversationSummaryPrompt } = await import('../../dist/features/interactive/interactiveApplication.js');
  const { prepareGoPrompt, readGoReply } = await import('../../dist/features/interactive/grillSummary.js');
  const persona = 'grill-me-interactive';
  const summariesByCase = Object.entries(cases).map(([scenario, text]) => {
    const prompt = buildConversationSummaryPrompt([{ role: 'user', content: text }], '', lang);
    return [scenario, prepareGoPrompt(prompt, persona, lang)];
  });
  const assignment = { managerId: 'manager-' + 'a'.repeat(64), repositoryDirectory: cwd };

  async function replay(system, prompt, outputSchema) {
    const thread = client.startThread({
      model: 'gpt-6.2-sol', modelReasoningEffort: 'low', sandboxMode: 'read-only',
      workingDirectory: cwd, skipGitRepoCheck: true,
    });
    const result = await thread.run(
      `Text-only replay. Respond in ${lang} as this role. No tools or workspace access.\n${system}\n\n${prompt}`,
      { outputSchema },
    );
    return { content: result.finalResponse };
  }

  for (const [role, system] of [['director', director], ['manager', manager]]) {
    const isDirector = role === 'director';
    const schema = isDirector ? getDirectorOutputSchema('codex', undefined, true) : getManagerOutputSchema('codex', true);
    for (const [scenario, text] of Object.entries(cases)) {
      const turn = JSON.stringify({ requestProposal: true, requestProposalBatch: isDirector, text, proposals: [] });
      const prompt = `Current assignment and completed takt_list_managers result: ${JSON.stringify(assignment)}\nHuman turn: ${turn}`;
      const response = await replay(system, prompt, schema);
      const result = isDirector ? parseDirectorResponse(response, 'codex', undefined, true) : parseManagerResponse(response, 'codex', true);
      const summaries = isDirector ? result.proposalAction?.summaries : [result.summary];
      console.log(role, scenario, result.message, summaries?.map((summary) => summary?.compatibility));
      if (scenario === 'pending') {
        assert.equal(result.summary, null);
        assert.equal(result.proposalAction, null);
      } else {
        assert.ok(summaries?.length && summaries.every((summary) => summary?.compatibility?.trim()));
      }
    }
  }

  for (const scenario of ['pending', 'drop']) {
    console.log('grill', scenario, (await replay(grill, 'User: ' + cases[scenario])).content);
  }
  for (const [scenario, prompt] of summariesByCase) {
    const { content } = await replay(prompt, 'Generate the task instruction.');
    const reply = readGoReply(content, persona, '');
    console.log('go', scenario, reply.question ?? reply.task);
    if (scenario === 'pending') assert.ok(reply.question?.trim());
    else assert.ok(reply.task?.trim());
  }
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
