import { describe, expect, it, vi } from 'vitest';
import ts from 'typescript';
import { findRedundantOptionalCalls } from '../../builtins/checks/ai-antipattern/redundant-optional-call/scripts/js/check.mjs';

vi.mock('typescript', async (importOriginal) => {
  const { default: actual } = await importOriginal<{ default: typeof ts }>();
  return { default: { ...actual, createSourceFile: vi.fn(actual.createSourceFile) } };
});

describe('redundant optional call machine check', () => {
  it('detects matching awaited branches with a condition-linked options argument', () => {
    const findings = findRedundantOptionalCalls(`
      if (options.format !== undefined) {
        await processFile(input, output, { format: options.format });
      } else {
        await processFile(input, output);
      }
    `);

    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ line: 2 });
    expect(findings[0]?.message).toContain('not proof of a semantic bug');
  });

  it('detects matching calls with identical type arguments', () => {
    const findings = findRedundantOptionalCalls(`
      if (options.format !== undefined) {
        processFile<string>(input, { format: options.format });
      } else {
        processFile<string>(input);
      }
    `);

    expect(findings).toHaveLength(1);
  });

  it('detects the defined options call in the else branch of an undefined check', () => {
    const findings = findRedundantOptionalCalls(`
      if (options.format === undefined) {
        processFile(input, output);
      } else {
        processFile(input, output, { format: options.format });
      }
    `);

    expect(findings).toHaveLength(1);
  });

  it('accepts a truthiness condition tied to the options value', () => {
    const findings = findRedundantOptionalCalls(`
      if (options.format) {
        processFile(input, { format: options.format });
      } else {
        processFile(input);
      }
    `);

    expect(findings).toHaveLength(1);
  });

  it('detects an options property whose key differs from the condition value', () => {
    expect(findRedundantOptionalCalls('if (x) f(a, {opt: x}); else f(a);')).toHaveLength(1);
  });

  it.each([
    'if ((opt)) f(a, {opt}); else f(a);',
    'if ((((opt)))) f(a, {opt}); else f(a);',
    'if (((opt !== undefined))) f(a, {opt}); else f(a);',
    'if (((undefined === opt))) f(a); else f(a, {opt});',
  ])('detects a condition wrapped in parentheses in %s', (source) => {
    expect(findRedundantOptionalCalls(source)).toHaveLength(1);
  });

  it('detects a shorthand property tied to the branch condition', () => {
    const findings = findRedundantOptionalCalls(`
      if (format) {
        processFile(input, { format });
      } else {
        processFile(input);
      }
    `);

    expect(findings).toHaveLength(1);
  });

  it.each([
    ['different callees', 'if (options.format !== undefined) { first(input, { format: options.format }); } else { second(input); }'],
    ['different common arguments', 'if (options.format !== undefined) { processFile(other, { format: options.format }); } else { processFile(input); }'],
    ['different type arguments', 'if (options.format !== undefined) { processFile<string>(input, { format: options.format }); } else { processFile<number>(input); }'],
    ['type arguments only in the longer branch', 'if (options.format !== undefined) { processFile<string>(input, { format: options.format }); } else { processFile(input); }'],
    ['type arguments only in the shorter branch', 'if (options.format !== undefined) { processFile(input, { format: options.format }); } else { processFile<string>(input); }'],
    ['spread arguments', 'if (options.format !== undefined) { processFile(...input, { format: options.format }); } else { processFile(...input); }'],
    ['multiple statements', 'if (options.format !== undefined) { prepare(); processFile(input, { format: options.format }); } else { processFile(input); }'],
    ['different await behavior', 'if (options.format !== undefined) { await processFile(input, { format: options.format }); } else { processFile(input); }'],
    ['an unrelated options value', 'if (options.format !== undefined) { processFile(input, { format: options.other }); } else { processFile(input); }'],
    ['a parenthesized compound condition', 'if ((opt && enabled)) f(a, {opt}); else f(a);'],
    ['a computed options key', 'if (format) { processFile(input, { [getKey()]: format }); } else { processFile(input); }'],
    ['multiple options properties', 'if (options.format !== undefined) { processFile(input, { format: options.format, other: true }); } else { processFile(input); }'],
    ['return statements', 'if (options.format !== undefined) { return processFile(input, { format: options.format }); } else { return processFile(input); }'],
  ])('does not report %s', (_name, source) => {
    expect(findRedundantOptionalCalls(source)).toEqual([]);
  });

  it('fails instead of passing malformed source', () => {
    expect(() => findRedundantOptionalCalls('if (format) run({ format }); else run();\nconst broken = ;')).toThrow('Could not parse');
  });

  it('fails when the parser does not expose diagnostics', () => {
    const createSourceFile = vi.mocked(ts.createSourceFile);
    const parse = createSourceFile.getMockImplementation()!;
    createSourceFile.mockImplementationOnce((...args) => {
      const sourceFile = parse(...args);
      Object.defineProperty(sourceFile, 'parseDiagnostics', { value: undefined });
      return sourceFile;
    });

    expect(() => findRedundantOptionalCalls('if (format) run({ format }); else run();')).toThrow('Could not parse');
  });
});
