import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

it('checks Pi model transports immediately before sending and keeps the previous retry failure', async () => {
  const fixture = fileURLToPath(new URL('./fixtures/pi-transport-dispatch.mjs', import.meta.url));
  // Use the ESM loader so the managed SDK's CommonJS hooks remain active.
  const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx/esm', fixture], {
    env: { AWS_MAX_ATTEMPTS: '2' },
    timeout: 60_000,
  });
  expect(stdout).toContain('Pi transport dispatch passed');
});
