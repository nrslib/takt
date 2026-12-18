import { describe, expect, it } from 'vitest';
import { gitNullDevice } from '../infra/deepseek-harness/git-plugin.js';

describe('deepseek harness git plugin null device', () => {
  it('uses NUL on Windows', () => {
    expect(gitNullDevice('win32')).toBe('NUL');
  });

  it('uses /dev/null on Linux and macOS', () => {
    expect(gitNullDevice('linux')).toBe('/dev/null');
    expect(gitNullDevice('darwin')).toBe('/dev/null');
  });
});
