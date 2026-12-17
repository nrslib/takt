type GherkinLine =
  | { kind: 'plain'; text: string }
  | { kind: 'heading' | 'step'; keyword: string; indent: number; text: string };

const HEADING = /^(Feature|Business Need|Ability|Rule|Background|Scenario Outline|Scenario Template|Scenario|Example|Examples|Scenarios):/u;
const STEP = /^(Given|When|Then|And|But|\*)(?=[ \t])/u;
const DOC_STRING = /^(?:"""|```)/u;

export function gherkinLines(source: string): GherkinLine[] {
  const lines = source.split(/\r?\n/u);
  const language = /^[ \t]*#[ \t]*language:[ \t]*(\S+)/u.exec(lines.find((line) => line.trim() !== '') ?? '')?.[1];
  if (language !== undefined && language !== 'en') return lines.map((text) => ({ kind: 'plain', text }));

  let scenarioIndent = 2;
  let stepIndent = 2;
  let delimiter: string | undefined;

  return lines.map((text) => {
    const content = text.trimStart();
    if (delimiter !== undefined) {
      // Gherkin derives Doc String content from the opening delimiter's indentation.
      if (content.trimEnd() === delimiter) delimiter = undefined;
      return { kind: 'plain', text };
    }
    delimiter = DOC_STRING.exec(content)?.[0];
    if (delimiter !== undefined) return { kind: 'plain', text };

    const heading = HEADING.exec(content);
    if (heading !== null) {
      const keyword = heading[1]!;
      let indent: number;
      switch (keyword) {
        case 'Feature':
        case 'Business Need':
        case 'Ability':
          scenarioIndent = 2;
          stepIndent = 2;
          indent = 0;
          break;
        case 'Rule':
          scenarioIndent = 4;
          stepIndent = 4;
          indent = 2;
          break;
        case 'Examples':
        case 'Scenarios':
          indent = stepIndent;
          break;
        default:
          indent = scenarioIndent;
          stepIndent = indent + 2;
      }
      return { kind: 'heading', keyword, indent, text: content.slice(keyword.length) };
    }

    const step = STEP.exec(content)?.[0];
    return step === undefined ? { kind: 'plain', text }
      : { kind: 'step', keyword: step, indent: stepIndent, text: content.slice(step.length).replace(/^[ \t]+/u, ' ') };
  });
}
