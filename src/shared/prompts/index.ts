/**
 * Markdown template loader
 *
 * Loads prompt strings from Markdown template files (.md),
 * applies {{variable}} substitution and {{#if}}...{{else}}...{{/if}}
 * conditional blocks.
 *
 * Templates are organized in language subdirectories:
 *   {lang}/{name}.md  — localized templates
 *
 * Template engine functions (processConditionals, substituteVariables,
 * renderTemplate) are delegated to faceted-prompting.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Language } from '../../core/models/types.js';
import { renderTemplate } from '#faceted-prompting';
import { expandFacetIncludes } from '#faceted-prompting/cli/facet-includes';

export { renderTemplate } from '#faceted-prompting';

/** Cached raw template text (before variable substitution) */
const templateCache = new Map<string, string>();
const templateDirectory = dirname(fileURLToPath(import.meta.url));
const internalParts = {
  'instructions/compatibility-decision': 'parts/compatibility_decision',
  'instructions/goal-compatibility': 'parts/goal_compatibility',
  'instructions/goal-proposal-gherkin': 'parts/goal_proposal_gherkin',
  'instructions/manager-specification-notation': 'manager/parts/specification_notation',
  'output-contracts/human-notification': 'parts/human_notification',
};

/**
 * Resolve template file path.
 *
 * Loads `{lang}/{name}.md`.
 * Throws if the file does not exist.
 */
export function resolveTemplatePath(name: string, lang: Language): string {
  const localizedPath = join(templateDirectory, lang, `${name}.md`);
  if (existsSync(localizedPath)) {
    return localizedPath;
  }

  throw new Error(
    `Template not found: ${name} (lang: ${lang})`,
  );
}

/**
 * Strip HTML meta comments (<!-- ... -->) from template content.
 */
function stripMetaComments(content: string): string {
  return content
    .replace(/^<!-- markdownlint-disable MD041 -->\r?\n/, '')
    .replace(/<!--[\s\S]*?-->/g, '');
}

/**
 * Read raw template text with caching.
 */
function readTemplate(filePath: string): string {
  const cached = templateCache.get(filePath);
  if (cached !== undefined) return cached;

  const raw = readFileSync(filePath, 'utf-8');
  const content = stripMetaComments(raw);
  templateCache.set(filePath, content);
  return content;
}

/** Locate bundled prompt parts by their facet include names. */
export function getBundledPromptIncludeFallback(lang: Language) {
  const root = join(templateDirectory, lang);
  const paths = new Map(Object.entries(internalParts).map(([ref, name]) =>
    [ref, join(root, `${name}.md`)]));
  return { root, paths };
}

/** Expand includes with bundled prompt parts as fallbacks. */
export function expandPromptIncludes(body: string, lang: Language, facetsRoots: readonly string[]): string {
  const { root, paths } = getBundledPromptIncludeFallback(lang);
  return expandFacetIncludes({
    body, facetsRoots, repertoireDirs: [], allowedRoots: facetsRoots,
    fallback: { paths, allowedRoots: [root] },
  }).body;
}

/**
 * Load a Markdown template, apply variable substitution and conditional blocks.
 *
 * @param name  Template name (without extension), e.g. 'score_interactive_system_prompt'
 * @param lang  Language ('en' | 'ja').
 * @param vars  Variable values to substitute
 * @returns Final prompt string
 */
export function loadTemplate(
  name: string,
  lang: Language,
  vars?: Record<string, string | boolean | null>,
): string {
  const filePath = resolveTemplatePath(name, lang);
  const facetsRoot = join(templateDirectory, '..', '..', '..', 'builtins', lang, 'facets');
  const raw = expandPromptIncludes(readTemplate(filePath), lang, [facetsRoot]);

  if (vars) {
    const templateVars: Record<string, string | boolean> = {};
    for (const [key, value] of Object.entries(vars)) {
      if (value !== null) {
        templateVars[key] = value;
      }
    }
    return renderTemplate(raw, templateVars);
  }
  return raw;
}

/** Reset cache (for tests) */
export function _resetCache(): void {
  templateCache.clear();
}

/**
 * Wrap an instruction with the JSON-schema-in-prompt fallback contract
 * (fenced JSON block matching the given schema).
 *
 * Shared by StepExecutor.buildPhase1Instruction (providers without native
 * structured-output support) and the OpenCode client's post-degradation
 * calls (src/infra/opencode/attempt-runner.ts), so the two call
 * sites can never drift on the wrapping contract.
 */
export function buildStructuredJsonSchemaInstruction(
  instruction: string,
  schema: Record<string, unknown>,
  lang: Language = 'en',
): string {
  return loadTemplate('parts/structured_json_schema_instruction', lang, {
    instruction,
    schemaJson: JSON.stringify(schema, null, 2),
  });
}
