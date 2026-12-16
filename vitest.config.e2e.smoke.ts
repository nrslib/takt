import { defineConfig } from 'vitest/config';
import { e2eBaseTestConfig } from './vitest.config.e2e.base';

process.env.TAKT_E2E_PROVIDER = 'mock';

export default defineConfig({
  test: {
    ...e2eBaseTestConfig,
    include: [
      'e2e/specs/direct-task.e2e.ts',
      'e2e/specs/loop-analysis-worker.e2e.ts',
      'e2e/specs/add.e2e.ts',
      'e2e/specs/list-non-interactive.e2e.ts',
      'e2e/specs/cli-help.e2e.ts',
      'e2e/specs/provider-error.e2e.ts',
      'e2e/specs/session-log.e2e.ts',
      'e2e/specs/multi-step-sequential.e2e.ts',
    ],
  },
});
