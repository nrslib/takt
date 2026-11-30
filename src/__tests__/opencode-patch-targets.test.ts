import { describe, expect, it } from 'vitest';
import { parseOpenCodeV1PatchTargets } from '../infra/opencode/patch-targets.js';

const patch = '*** Begin Patch\n*** Add File: main.txt\n+ok\n*** End Patch';

describe('OpenCode v1 patch targets', () => {
  it.each([
    ['ordinary', patch],
    ['surrounding text', `before\n${patch}\nafter`],
    ['fenced', `\x60\x60\x60diff\n${patch}\n\x60\x60\x60`],
    ['heredoc', `<<PATCH\n${patch}\nPATCH`],
    ['quoted heredoc', `cat <<'PATCH'\n${patch}\nPATCH`],
    ['CRLF', patch.replaceAll('\n', '\r\n')],
  ])('accepts the V1 %s envelope', (_name, input) => {
    expect(parseOpenCodeV1PatchTargets(input)).toEqual(['main.txt']);
  });

  it('collects add, update, delete and both sides of move operations', () => {
    expect(parseOpenCodeV1PatchTargets(`*** Begin Patch\n*** Add File: src/日本 語.ts\n+new\n*** Update File: old.ts\n*** Move to: new.ts\n@@\n-old\n+new\n@@ second hunk\n-text\n+updated\n*** Delete File: /reference/secret.txt\n*** End Patch`))
      .toEqual(['src/日本 語.ts', 'old.ts', 'new.ts', '/reference/secret.txt']);
  });

  it('does not interpret header-like added, removed or context text as paths', () => {
    expect(parseOpenCodeV1PatchTargets(`*** Begin Patch\n*** Update File: main.txt\n@@\n-*** Delete File: /reference/old.txt\n+*** Delete File: /reference/new.txt\n *** Delete File: /reference/context.txt\n*** End Patch`)).toEqual(['main.txt']);
  });

  it('does not treat an added header as a second operation', () => {
    expect(parseOpenCodeV1PatchTargets(`*** Begin Patch\n*** Add File: main.txt\n+ok\n+*** Delete File: /reference/secret.txt\n*** End Patch`)).toEqual(['main.txt']);
  });

  it('treats an unprefixed header as a real second operation', () => {
    expect(parseOpenCodeV1PatchTargets(`*** Begin Patch\n*** Add File: main.txt\n+ok\n*** Delete File: /reference/secret.txt\n*** End Patch`)).toEqual(['main.txt', '/reference/secret.txt']);
  });

  it('uses the first V1 marker pair and gives nested-looking markers no extra meaning', () => {
    expect(parseOpenCodeV1PatchTargets(`*** Begin Patch\n*** Begin Patch\n*** Add File: main.txt\n+ok\n*** End Patch\n*** Delete File: /reference/ignored.txt\n*** End Patch`)).toEqual(['main.txt']);
  });

  it('recognizes a move only immediately after an update header', () => {
    expect(parseOpenCodeV1PatchTargets(`*** Begin Patch\n*** Update File: main.txt\n@@\n-old\n+new\n*** Move to: /reference/ignored.txt\n*** End Patch`)).toEqual(['main.txt']);
  });

  it.each([undefined, null, 42, '', 'patch', '*** Begin Patch\n*** Add File: main.txt\n+ok',
    '*** End Patch\n*** Begin Patch', '*** Begin Patch\n*** End Patch',
    '*** Begin Patch\n*** Add File:   \n+ok\n*** End Patch',
    '*** Begin Patch\n*** Update File: main.txt\n*** Move to: \n@@\n-old\n+new\n*** End Patch'])
    ('rejects input without determinable targets: %j', (input) => {
      expect(() => parseOpenCodeV1PatchTargets(input)).toThrow();
    });
});
