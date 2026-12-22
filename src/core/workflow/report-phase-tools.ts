import type { RunAgentOptions } from '../../agents/runner.js';
import { PI_INSPECTION_TOOLS } from '../../infra/providers/pi-tool-policy.js';

export function reportPhaseEventTools(provider: RunAgentOptions['resolvedProvider']): readonly string[] {
  switch (provider) {
    case 'claude':
    case 'claude-sdk':
    case 'claude-headless':
    case 'claude-terminal':
      return ['Read', 'Glob', 'Grep', 'Bash'];
    case 'mock':
      return ['Read', 'Glob', 'Grep'];
    case 'codex':
      return ['Bash'];
    case 'opencode':
      return ['read', 'list', 'glob', 'grep'];
    case 'pi':
      return PI_INSPECTION_TOOLS;
    case 'deepseek-harness':
      // DSH exposes read-only inspection tools under these lowercase names.
      return ['read', 'glob', 'grep', 'list'];
    case 'copilot':
      return ['view', 'glob', 'grep'];
    case 'kiro':
      // Kiro V3 ACP tool kinds: file reads are `read`, grep/glob/list are `search`.
      return ['read', 'search'];
    case 'cursor':
      return ['readToolCall', 'lsToolCall', 'globToolCall', 'grepToolCall',
        'semSearchToolCall', 'readLintsToolCall', 'readTodosToolCall'];
    case 'devin':
      return ['read', 'glob', 'grep'];
    default:
      return [];
  }
}

export function reportPhaseToolsMatchByKindOnly(provider: RunAgentOptions['resolvedProvider']): boolean {
  return provider === 'kiro';
}
