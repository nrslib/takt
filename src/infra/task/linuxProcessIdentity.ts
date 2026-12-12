import { readFileSync } from 'node:fs';
import { parseLinuxProcessIdentity } from '../processIdentity.js';

export function readLinuxProcessIdentity(pid: number): { startTime: string } | undefined {
  const bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8');
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  return parseLinuxProcessIdentity(pid, bootId, stat);
}
