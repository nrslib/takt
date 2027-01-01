import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import fixPrompt from './fix-loop-convergence-prompt.mjs';

// Exercise the project's actual fix guidance alongside the builtin instruction.
export default async function repairTestExecutionPrompt({ vars }) {
  const config = parse(readFileSync(new URL('../.takt/config.yaml', import.meta.url), 'utf8'));
  const { quality_gates: gates } = config.workflow_overrides.steps.fix;
  return [
    await fixPrompt({ vars }),
    readFileSync(new URL('../builtins/ja/facets/policies/takt-testing.md', import.meta.url), 'utf8'),
    ...gates.map(gate => typeof gate === 'string' ? gate : gate.guidance),
  ].join('\n');
}
