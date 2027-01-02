import type { executeAgent } from '../../index.js';

type PublicAgentOptions = Parameters<typeof executeAgent>[2];

const options = { cwd: '.' } satisfies PublicAgentOptions;
const recoveryOptions = {
  cwd: '.',
  // @ts-expect-error Phase 1 recovery belongs to the internal workflow runner.
  phase1Recovery: { failureReason: 'resume refused', tools: [] },
} satisfies PublicAgentOptions;

void options;
void recoveryOptions;
