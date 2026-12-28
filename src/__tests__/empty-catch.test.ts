import { describe, expect, it } from 'vitest';
import { inspectSource } from '../../builtins/checks/ai-antipattern/empty-catch/scripts/js/check.mjs';

describe('empty catch machine check', () => {
  it('reports the path, catch line, and reason for an empty TypeScript catch with a binding', () => {
    const path = 'task.ts';
    const findings = inspectSource(path, Buffer.from('const input: number = 1;\ntry { run(input) } catch (error) { }\n'));

    expect(findings).toMatchObject([{ path, line: 2, message: expect.stringMatching(/empty.*catch|catch.*empty/i) }]);
  });

  it('reports a nested JavaScript catch without a binding at the catch keyword', () => {
    const path = 'nested.js';
    const findings = inspectSource(path, Buffer.from([
      'try { run() } catch (error) {',
      '  try { recover(error) }',
      '  catch',
      '  {',
      '  }',
      '}',
    ].join('\n')));

    expect(findings).toMatchObject([{ path, line: 3 }]);
  });

  it('ignores catch text in a string or comment and empty blocks with their own comments', () => {
    const source = [
      'const example = "try { run() } catch {}";',
      '// try { run() } catch {}',
      'try { cleanup() } catch { /* best effort */ }',
      'try { cleanup() } catch { // best effort',
      '}',
    ].join('\n');

    expect(inspectSource('task.js', Buffer.from(source))).toEqual([]);
  });

  it('ignores catch blocks that contain an empty statement or handle the exception', () => {
    const source = 'try { run() } catch { ; }\ntry { run() } catch (error) { log(error) }';

    expect(inspectSource('handled.ts', Buffer.from(source))).toEqual([]);
  });

  it('rejects malformed source with an unclosed catch block', () => {
    expect(() => inspectSource('broken.ts', Buffer.from('try { run() } catch {\n'))).toThrow(/parse/i);
  });

  it('preserves line numbers when decoding a UTF-16 source with a byte order mark', () => {
    const path = 'encoded.ts';
    const source = Buffer.from('\uFEFFconst value: number = 1;\r\ntry { run(value) } catch {}', 'utf16le').swap16();

    expect(inspectSource(path, source)).toMatchObject([{ path, line: 2 }]);
  });
});
