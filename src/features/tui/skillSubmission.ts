import { getLabel } from '../../shared/i18n/index.js';
import { loadSkill, SkillReadError } from './skillFiles.js';
import { composeSkillMessage, parseSkillInput, SKILL_TOOLS } from './skillInput.js';

export async function prepareSkillSubmission(text: string, lang: 'en' | 'ja'): Promise<
  | { readonly kind: 'message'; readonly text: string }
  | { readonly kind: 'error'; readonly message: string }
> {
  const request = parseSkillInput(text);
  if (request === null) return { kind: 'message', text };
  if (request.kind === 'error') {
    return { kind: 'error', message: getLabel(`tui.skills.${request.code}`, lang, { tools: SKILL_TOOLS.join(', ') }) };
  }
  try {
    return { kind: 'message', text: composeSkillMessage(request, await loadSkill(request.tool, request.name)) };
  } catch (error) {
    if (!(error instanceof SkillReadError)) throw error;
    return { kind: 'error', message: getLabel('tui.skills.readFailed', lang, {
      reference: `${request.tool}:${request.name}`, paths: error.paths.join('\n'),
    }) };
  }
}
