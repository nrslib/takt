export function parseMachineCheckReviewResults(instruction: string): unknown {
  const section = instruction.split(/^##[ \t]+/m)
    .find((part) => /^Machine check results[ \t]*\r?\n/.test(part));
  if (section === undefined) throw new Error('Missing Machine check results section');
  const jsonStart = section.search(/^[ \t]*\{/m);
  if (jsonStart < 0) throw new Error('Missing machine check results JSON');

  const json = section.slice(jsonStart);
  let depth = 0;
  // Match quoted strings as a whole so braces inside them do not affect the object boundary.
  for (const match of json.matchAll(/"(?:[^"\\]|\\.)*"|[{}]/gs)) {
    if (match[0] === '{') {
      depth++;
    } else if (match[0] === '}') {
      depth--;
      if (depth === 0) return JSON.parse(json.slice(0, match.index + 1)) as unknown;
    }
  }
  throw new Error('Unterminated machine check results JSON');
}
