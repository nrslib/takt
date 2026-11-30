import { describe, expect, it } from 'vitest';
import { claudeNativeExecutable } from '../infra/managed-providers/package.js';

describe('managed Claude native CLI selection', () => {
  it('selects the native CLI the integrity check hashes for each platform', () => {
    expect(claudeNativeExecutable('linux', 'x64', '2.39')).toBe('@anthropic-ai/claude-agent-sdk-linux-x64/claude');
    expect(claudeNativeExecutable('linux', 'x64', undefined)).toBe('@anthropic-ai/claude-agent-sdk-linux-x64-musl/claude');
    expect(claudeNativeExecutable('darwin', 'arm64', undefined)).toBe('@anthropic-ai/claude-agent-sdk-darwin-arm64/claude');
    expect(claudeNativeExecutable('win32', 'x64', undefined)).toBe('@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe');
  });
});
