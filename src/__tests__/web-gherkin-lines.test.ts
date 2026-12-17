import { describe, expect, it } from 'vitest';
import { gherkinLines } from '../../web-ui/src/shared/gherkin-lines.js';

describe('Gherkin preview lines', () => {
  it('preserves Doc Strings, tables and keyword-like text', () => {
    const lines = [
      'Feature: Import',
      'Scenario: Read input',
      'Given    a payload',
      '  """json',
      '    Then keep leading spaces',
      '\t  And keep tabs',
      '  """',
      '  | Given a value |',
      'Then: this is prose',
      'And\t the payload is read',
    ];
    const formatted = gherkinLines(lines.join('\r\n'));
    expect(formatted.slice(3, 9)).toEqual(lines.slice(3, 9).map((text) => ({ kind: 'plain', text })));
    expect(formatted[2]).toEqual({ kind: 'step', keyword: 'Given', indent: 4, text: ' a payload' });
    expect(formatted[9]).toEqual({ kind: 'step', keyword: 'And', indent: 4, text: ' the payload is read' });
  });

  it('preserves localized Gherkin as written', () => {
    const lines = ['# language: ja', '機能: 申請', '  シナリオ: Given を本文として使う', '    * 申請中'];
    expect(gherkinLines(lines.join('\n'))).toEqual(lines.map((text) => ({ kind: 'plain', text })));
  });

  it('resets the rule indentation at the next feature', () => {
    const source = 'Feature: Original\nRule: Input\nScenario Outline: Read\nThen read <file>\nExamples:\nFeature: Other\nExample: New case\nBut it fails';
    expect(gherkinLines(source)).toMatchObject([
      { keyword: 'Feature', indent: 0 }, { keyword: 'Rule', indent: 2 },
      { keyword: 'Scenario Outline', indent: 4 }, { keyword: 'Then', indent: 6 },
      { keyword: 'Examples', indent: 6 }, { keyword: 'Feature', indent: 0 },
      { keyword: 'Example', indent: 2 }, { keyword: 'But', indent: 4 },
    ]);
  });
});
