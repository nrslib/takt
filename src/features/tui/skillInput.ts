export const SKILL_PREFIX = '/skill:';
export const SKILL_TOOLS = ['claude', 'codex', 'opencode'] as const;
export type SkillTool = typeof SKILL_TOOLS[number];

export interface SkillRequest {
  readonly kind: 'skill';
  readonly tool: SkillTool;
  readonly name: string;
  readonly instruction: string;
}

export interface SkillInputError {
  readonly kind: 'error';
  readonly code: 'syntax' | 'tool' | 'name';
}

export type SkillCompletionQuery =
  | { readonly kind: 'tool'; readonly prefix: string }
  | { readonly kind: 'name'; readonly tool: SkillTool; readonly prefix: string };

function isSkillTool(value: string): value is SkillTool {
  return SKILL_TOOLS.some((tool) => tool === value);
}

export function isValidSkillName(name: string): boolean {
  return name.length > 0 && name !== '.' && !name.includes('..') && !/[\\/\s\0]/u.test(name);
}

export function parseSkillInput(text: string): SkillRequest | SkillInputError | null {
  if (!text.startsWith(SKILL_PREFIX)) return null;
  const match = /^\/skill:([^:\s]+):([^\s]+)(?:\s+([\s\S]*))?$/u.exec(text);
  if (!match) return { kind: 'error', code: 'syntax' };
  const [, tool, name, instruction] = match;
  if (!isSkillTool(tool!)) return { kind: 'error', code: 'tool' };
  if (!isValidSkillName(name!)) return { kind: 'error', code: 'name' };
  return { kind: 'skill', tool: tool!, name: name!, instruction: instruction ?? '' };
}

export function parseSkillCompletion(text: string): SkillCompletionQuery | null {
  if (!text.startsWith(SKILL_PREFIX) || /\s/u.test(text)) return null;
  const token = text.slice(SKILL_PREFIX.length);
  const separator = token.indexOf(':');
  if (separator === -1) return { kind: 'tool', prefix: token };
  const tool = token.slice(0, separator);
  const prefix = token.slice(separator + 1);
  if (!isSkillTool(tool) || (prefix !== '' && prefix !== '.' && !isValidSkillName(prefix))) return null;
  return { kind: 'name', tool, prefix };
}

export function composeSkillMessage(request: SkillRequest, skill: { readonly directory: string; readonly content: string }): string {
  return [
    `Skill ${request.tool}:${request.name}`,
    `Skill directory: ${skill.directory}`,
    '',
    '<skill>',
    skill.content,
    '</skill>',
    ...(request.instruction === '' ? [] : ['', request.instruction]),
  ].join('\n');
}
