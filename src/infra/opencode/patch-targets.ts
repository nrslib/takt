const BEGIN = '*** Begin Patch';
const END = '*** End Patch';
const HEADERS = ['*** Add File:', '*** Update File:', '*** Delete File:'] as const;
const MOVE = '*** Move to:';

export function parseOpenCodeV1PatchTargets(patchText: unknown): string[] {
  if (typeof patchText !== 'string') throw new Error('OpenCode patch requires patchText');
  let text = patchText.trim();
  const heredoc = /^(?:cat\s+)?<<['"]?(\w+)['"]?\s*\n([\s\S]*?)\n\1\s*$/.exec(text);
  if (heredoc !== null) text = heredoc[2]!;
  const lines = text.split('\n');
  const start = lines.findIndex(line => line.trim() === BEGIN);
  const end = lines.findIndex(line => line.trim() === END);
  if (start === -1 || end === -1 || start >= end) throw new Error('OpenCode patch has no complete marker pair');

  const targets: string[] = [];
  for (let index = start + 1; index < end; index++) {
    const line = lines[index]!;
    // V1 の本文終端に合わせ、追加・削除・context 行の文字列で誤拒否しない。
    const header = HEADERS.find(value => line.startsWith(value));
    if (header === undefined) continue;
    const target = line.slice(header.length).trim();
    if (target === '') throw new Error('OpenCode patch has an empty target');
    targets.push(target);
    if (header === '*** Update File:' && index + 1 < end && lines[index + 1]!.startsWith(MOVE)) {
      const destination = lines[++index]!.slice(MOVE.length).trim();
      if (destination === '') throw new Error('OpenCode patch has an empty move destination');
      targets.push(destination);
    }
  }
  if (targets.length === 0) throw new Error('OpenCode patch has no targets');
  return targets;
}
