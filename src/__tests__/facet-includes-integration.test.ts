/**
 * Tests for {{include:<kind>/<name>}} expansion in facet resolution.
 *
 * Covers:
 * - include expansion in instruction, policy, knowledge facets
 * - include after inheritance (extends + include)
 * - missing include error
 * - cyclic include error
 * - inline content (no sourcePath) skips include expansion
 * - project partial overrides builtin partial
 */

import { InstructionBuilder } from '../core/workflow/instruction/InstructionBuilder.js';
import { makeInstructionContext, makeStep } from './test-helpers.js';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  resolveRefToContent,
  type FacetResolutionContext,
} from '../infra/config/loaders/resource-resolver.js';
import { loadWorkflowByIdentifier } from '../infra/config/loaders/workflowResolver.js';
import { loadTemplate } from '../shared/prompts/index.js';

describe('facet include expansion', () => {
  let tempDir: string;
  let context: FacetResolutionContext;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'takt-include-test-'));
    context = { projectDir: tempDir, lang: 'ja' };
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it.each(['ja', 'en'] as const)('%s: shares counterexamples but keeps the scope specific to each review round', (lang) => {
    const partial = (name: string) => readFileSync(new URL(
      `../../builtins/${lang}/facets/partials/instructions/${name}.md`, import.meta.url,
    ), 'utf8').trim();
    const initial = partial('initial-coding-review');
    const followUp = partial('repair-review-scope');
    const shared = partial('coding-review-counterexamples');
    const investigation = partial('review-investigation-discipline').split('\n').slice(1).join('\n').trim();
    const contract = resolveRefToContent('coding-review', undefined, tempDir, 'output-contracts', { projectDir: tempDir, lang });
    expect(contract).toContain('persists');
    expect(contract).toContain('reopened');
    for (const [scope, excluded, names] of [
      [initial, followUp, ['coding-review', 'review-coding', 'simple-review-coding']],
      [followUp, initial, ['follow-up-coding-review', 'simple-follow-up-coding-review']],
    ] as const) {
      const lines = excluded.split('\n').map(line => line.replace(/\*\*/g, '')).filter(line => /\p{L}/u.test(line));
      expect(lines.length).toBeGreaterThan(1);
      for (const name of names) {
        const text = resolveRefToContent(name, undefined, tempDir, 'instructions', { projectDir: tempDir, lang });
        expect(text?.split(scope)).toHaveLength(2);
        expect(text?.split(shared)).toHaveLength(2);
        expect(text?.split(investigation)).toHaveLength(2);
        expect(text).toContain(scope + '\n\n' + shared);
        for (const line of lines) {
          expect(text).not.toContain(line);
          expect(contract).not.toContain(line);
        }
        if (name.startsWith('simple-')) expect(text).toContain(partial('use-relevant-skills'));
      }
    }
    for (const line of shared.split('\n').filter(Boolean)) {
      expect(contract).not.toContain(line.trim().replace(/^(?:\d+\. |- )/, ''));
    }
  });

  it.each(['ja', 'en'] as const)('%s: routes simple and repeated review steps to the correct scope', (lang) => {
    mkdirSync(join(tempDir, '.takt'));
    writeFileSync(join(tempDir, '.takt', 'config.yaml'), `language: ${lang}\nprovider: mock\n`);
    const step = (name: string, id: string) => {
      const path = join(process.cwd(), 'builtins', lang, 'workflows', `${name}.yaml`);
      const found = loadWorkflowByIdentifier(path, tempDir)?.steps.find(item => item.name === id);
      if (!found) throw new Error(`Missing ${name}/${id}`);
      return found;
    };
    for (const name of ['simple', 'simple-mini']) {
      expect(step(name, 'review').instructionRef).toBe('simple-review-coding');
      expect(step(name, 'follow-up-review').instructionRef).toBe('simple-follow-up-coding-review');
    }
    expect(step('pure', 'develop')).toMatchObject({
      args: {
        review_instruction: 'simple-review-coding',
        follow_up_review_instruction: 'simple-follow-up-coding-review',
      },
    });
    for (const name of ['review-fix-backend', 'review-fix-backend-cqrs', 'review-fix-dual',
      'review-fix-dual-cqrs', 'review-fix-frontend', 'terraform']) {
      const parallel = step(name, 'reviewers').parallel;
      const reviewers = Array.isArray(parallel) ? parallel : parallel?.fixed;
      const coding = reviewers?.find(item => item.name === 'coding-review');
      if (name === 'terraform') {
        expect(coding?.instruction).toContain('supervisor-validation.md');
      } else {
        expect(coding?.instructionRef, name).toBe('repeatable-coding-review');
      }
      for (const partial of ['initial-coding-review', 'repair-review-scope', 'coding-review-counterexamples']) {
        const path = join(process.cwd(), 'builtins', lang, 'facets', 'partials', 'instructions', `${partial}.md`);
        expect(coding?.instruction.split(readFileSync(path, 'utf8').trim()), name).toHaveLength(2);
      }
    }
  });

  it.each(['ja', 'en'] as const)('%s: grill-me expands interview partials while the assistant omits them', (lang) => {
    const grill = loadTemplate('score_interactive_system_prompt', lang, { grillMe: true });
    const assistant = loadTemplate('score_interactive_system_prompt', lang, { grillMe: false });
    for (const name of ['decision-question-priority', 'one-question-interview']) {
      const partial = readFileSync(fileURLToPath(new URL(`../../builtins/${lang}/facets/partials/instructions/${name}.md`, import.meta.url)), 'utf8').trim();
      expect(grill).toContain(partial);
      expect(assistant).not.toContain(partial);
    }
    expect(grill).not.toContain('{{include:');
  });

  it.each(['ja', 'en'] as const)('%s: keeps included policies in the full snapshot and matches direct array injection', (lang) => {
    const policiesDir = join(tempDir, '.takt', 'facets', 'policies');
    const partialsDir = join(tempDir, '.takt', 'facets', 'partials', 'policies');
    mkdirSync(policiesDir, { recursive: true });
    mkdirSync(partialsDir, { recursive: true });
    writeFileSync(join(partialsDir, 'shared.md'), 'SHARED-RULE');
    writeFileSync(join(policiesDir, 'first.md'), 'FIRST-RULE\n{{include:policies/shared}}\n{{include:policies/shared}}\n' + 'a'.repeat(2_100));
    writeFileSync(join(policiesDir, 'last.md'), 'LAST-RULE');
    const policyContents = ['first', 'last'].map(name => ({
      content: resolveRefToContent(name, undefined, tempDir, 'policies', { projectDir: tempDir, lang })!,
    }));
    const combined = policyContents.map(entry => entry.content).join('\n\n---\n\n');
    const policyPath = join(tempDir, 'policies.md');
    writeFileSync(policyPath, combined);
    const step = makeStep({ policyContents });
    const instructionContext = makeInstructionContext({ language: lang, policySourcePath: policyPath });
    const direct = new InstructionBuilder(step, instructionContext).build();
    const runtime = new InstructionBuilder(step, {
      ...instructionContext,
      policyContents: [{ content: readFileSync(policyPath, 'utf8'), sourcePath: policyPath }],
    }).build();

    expect(runtime).toBe(direct);
    expect(runtime).toContain(policyPath);
    expect(readFileSync(policyPath, 'utf8')).toBe(combined);
    expect(combined).not.toContain('{{include:');
  });

  it('should expand {{include:instructions/<name>}} in an instruction facet', () => {
    const instructionsDir = join(tempDir, '.takt', 'facets', 'instructions');
    const partialsDir = join(tempDir, '.takt', 'facets', 'partials', 'instructions');
    mkdirSync(instructionsDir, { recursive: true });
    mkdirSync(partialsDir, { recursive: true });

    const base = 'Do the task.';
    const partial = 'Shared rules content';
    const extra = 'Extra constraints.';
    writeFileSync(join(partialsDir, 'common-rules.md'), partial);
    writeFileSync(join(instructionsDir, 'implement-maintenance.md'),
      `${base}\n\n{{include:instructions/common-rules}}\n\n${extra}`);

    const content = resolveRefToContent('implement-maintenance', undefined, tempDir, 'instructions', context);
    expect(content).toContain(base);
    expect(content).toContain(partial);
    expect(content).toContain(extra);
    expect(content).not.toContain('{{include:instructions/common-rules}}');
  });

  it.each(['ja', 'en'] as const)('%s: resolves moved builtin partials in a project workflow', (lang) => {
    const parts = [
      ['instructions/compatibility-decision', 'parts/compatibility_decision'],
      ['instructions/goal-compatibility', 'parts/goal_compatibility'],
      ['instructions/goal-proposal-gherkin', 'parts/goal_proposal_gherkin'],
      ['instructions/manager-specification-notation', 'manager/parts/specification_notation'],
      ['output-contracts/human-notification', 'parts/human_notification'],
    ] as const;
    const instructionsDir = join(tempDir, '.takt', 'facets', 'instructions');
    mkdirSync(instructionsDir, { recursive: true });
    writeFileSync(join(tempDir, '.takt', 'config.yaml'), `language: ${lang}\nprovider: mock\n`);
    writeFileSync(join(instructionsDir, 'custom.md'), parts.map(([ref]) => `{{include:${ref}}}`).join('\n\n'));
    const workflowPath = join(tempDir, 'workflow.yaml');
    writeFileSync(workflowPath, `name: custom\nsteps:\n  - name: work\n    instruction: custom\n`);

    const instruction = loadWorkflowByIdentifier(workflowPath, tempDir)?.steps[0]?.instruction;
    const expected = parts.map(([, template]) => loadTemplate(template, lang)).join('\n\n');
    expect(instruction?.trim()).toBe(expected.trim());
  });

  it('should expand {{include:policies/<name>}} in a policy facet', () => {
    const policiesDir = join(tempDir, '.takt', 'facets', 'policies');
    const partialsDir = join(tempDir, '.takt', 'facets', 'partials', 'policies');
    mkdirSync(policiesDir, { recursive: true });
    mkdirSync(partialsDir, { recursive: true });

    const base = 'Testing policy.';
    const partial = 'No layer duplication.';
    writeFileSync(join(partialsDir, 'layer-dedup.md'), partial);
    writeFileSync(join(policiesDir, 'testing-mild.md'),
      `${base}\n\n{{include:policies/layer-dedup}}`);

    const content = resolveRefToContent('testing-mild', undefined, tempDir, 'policies', context);
    expect(content).toContain(base);
    expect(content).toContain(partial);
    expect(content).not.toContain('{{include:policies/layer-dedup}}');
  });

  it('should expand {{include:knowledge/<name>}} in a knowledge facet', () => {
    const knowledgeDir = join(tempDir, '.takt', 'facets', 'knowledge');
    const partialsDir = join(tempDir, '.takt', 'facets', 'partials', 'knowledge');
    mkdirSync(knowledgeDir, { recursive: true });
    mkdirSync(partialsDir, { recursive: true });

    const base = 'Backend knowledge.';
    const partial = 'Architecture overview.';
    writeFileSync(join(partialsDir, 'common-arch.md'), partial);
    writeFileSync(join(knowledgeDir, 'backend-extended.md'),
      `${base}\n\n{{include:knowledge/common-arch}}`);

    const content = resolveRefToContent('backend-extended', undefined, tempDir, 'knowledge', context);
    expect(content).toContain(base);
    expect(content).toContain(partial);
    expect(content).not.toContain('{{include:knowledge/common-arch}}');
  });

  it('should expand includes after inheritance (extends then include)', () => {
    const instructionsDir = join(tempDir, '.takt', 'facets', 'instructions');
    const partialsDir = join(tempDir, '.takt', 'facets', 'partials', 'instructions');
    mkdirSync(instructionsDir, { recursive: true });
    mkdirSync(partialsDir, { recursive: true });

    const base = 'Base instruction with';
    const partial = 'CHECK PASSED';
    const child = 'Child additions.';
    writeFileSync(join(instructionsDir, 'base.md'), `${base} {{include:instructions/shared-check}}.`);
    writeFileSync(join(partialsDir, 'shared-check.md'), partial);
    writeFileSync(join(instructionsDir, 'child.md'),
      `{extends:base}\n\n${child}`);

    const content = resolveRefToContent('child', undefined, tempDir, 'instructions', context);
    expect(content).toContain(base);
    expect(content).toContain(partial);
    expect(content).toContain(child);
    expect(content).not.toContain('{{include:instructions/shared-check}}');
  });

  it('should throw on missing include', () => {
    const instructionsDir = join(tempDir, '.takt', 'facets', 'instructions');
    mkdirSync(instructionsDir, { recursive: true });

    writeFileSync(join(instructionsDir, 'broken.md'),
      'Before.\n\n{{include:instructions/nonexistent}}\n\nAfter.');

    expect(() => resolveRefToContent('broken', undefined, tempDir, 'instructions', context))
      .toThrow();
  });

  it('should throw on cyclic includes', () => {
    const instructionsDir = join(tempDir, '.takt', 'facets', 'instructions');
    const partialsDir = join(tempDir, '.takt', 'facets', 'partials', 'instructions');
    mkdirSync(instructionsDir, { recursive: true });
    mkdirSync(partialsDir, { recursive: true });

    writeFileSync(join(instructionsDir, 'cyclic.md'), '{{include:instructions/first}}');
    writeFileSync(join(partialsDir, 'first.md'), '{{include:instructions/second}}');
    writeFileSync(join(partialsDir, 'second.md'), '{{include:instructions/first}}');

    expect(() => resolveRefToContent('cyclic', undefined, tempDir, 'instructions', context))
      .toThrow();
  });

  it('should NOT expand includes in inline content (no sourcePath)', () => {
    const resolvedMap = { 'my-policy': 'Inline with {{include:policies/something}}' };
    const content = resolveRefToContent('my-policy', resolvedMap, tempDir, 'policies', context);
    expect(content).toBe('Inline with {{include:policies/something}}');
  });

  it('should prefer project partial over builtin partial with the same name', () => {
    const instructionsDir = join(tempDir, '.takt', 'facets', 'instructions');
    const projectPartialsDir = join(tempDir, '.takt', 'facets', 'partials', 'instructions');
    mkdirSync(instructionsDir, { recursive: true });
    mkdirSync(projectPartialsDir, { recursive: true });

    writeFileSync(join(projectPartialsDir, 'implement-common.md'), 'Project version');
    writeFileSync(join(instructionsDir, 'test.md'),
      '{{include:instructions/implement-common}}');

    const content = resolveRefToContent('test', undefined, tempDir, 'instructions', context);
    expect(content).toBe('Project version');
  });

  it('should resolve includes from the source facet layer in package workflows', () => {
    const repertoireDir = join(tempDir, 'repertoire');
    const workflowDir = join(repertoireDir, '@nrslib', 'pkg', 'workflows');
    context = { projectDir: tempDir, lang: 'ja', workflowDir, repertoireDir };

    const instructionsDir = join(tempDir, '.takt', 'facets', 'instructions');
    const projectPartialsDir = join(tempDir, '.takt', 'facets', 'partials', 'instructions');
    const packagePartialsDir = join(repertoireDir, '@nrslib', 'pkg', 'facets', 'partials', 'instructions');
    mkdirSync(instructionsDir, { recursive: true });
    mkdirSync(projectPartialsDir, { recursive: true });
    mkdirSync(packagePartialsDir, { recursive: true });

    writeFileSync(join(packagePartialsDir, 'shared.md'), 'Package version');
    writeFileSync(join(projectPartialsDir, 'shared.md'), 'Project version');
    writeFileSync(join(instructionsDir, 'test.md'), '{{include:instructions/shared}}');

    const content = resolveRefToContent('test', undefined, workflowDir, 'instructions', context);
    expect(content).toBe('Project version');
  });

});
