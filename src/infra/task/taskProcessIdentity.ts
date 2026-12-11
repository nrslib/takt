import { execFileSync } from 'node:child_process';
import { isLinuxProcessStartTime } from '../processIdentity.js';
import { readLinuxProcessIdentity } from './linuxProcessIdentity.js';
import type { ProcessIdentity } from './process.js';

const PS_START = /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) +([1-9]|[12]\d|3[01]) ([01]\d|2[0-3]):([0-5]\d):([0-5]\d) ([1-9]\d{3})$/;

function isPsStartTime(value: string): boolean {
  return PS_START.exec(value)?.[0] === value;
}

let selfIdentity: ProcessIdentity | null | undefined;

function readTaskProcessIdentity(pid: number): ProcessIdentity | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  if (process.platform !== 'darwin' && process.platform !== 'linux') return undefined;
  try {
    if (process.platform === 'linux') return readLinuxProcessIdentity(pid);
    const startTime = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8',
      shell: false,
      timeout: 1_000,
      stdio: ['ignore', 'pipe', 'ignore'],
      // Tasks can be recovered by another invocation with a different locale
      // or timezone. Keep this format separate from existing central locks.
      env: { ...process.env, LC_ALL: 'C', LANG: 'C', TZ: 'UTC' },
    }).trim();
    return isPsStartTime(startTime) ? { startTime } : undefined;
  } catch {
    return undefined;
  }
}

export function getSelfTaskProcessIdentity(): ProcessIdentity | undefined {
  if (selfIdentity === undefined) {
    selfIdentity = readTaskProcessIdentity(process.pid) ?? null;
  }
  return selfIdentity ?? undefined;
}

export function getTaskProcessIdentity(pid: number): ProcessIdentity | undefined {
  return pid === process.pid ? getSelfTaskProcessIdentity() : readTaskProcessIdentity(pid);
}

/** Only comparable start information can prove that a live PID was reused. */
export function hasTaskProcessIdentityMismatch(recorded: ProcessIdentity | undefined, current: ProcessIdentity | undefined): boolean {
  if (recorded === undefined || current === undefined) return false;
  if (process.platform === 'linux') {
    return isLinuxProcessStartTime(recorded.startTime) && isLinuxProcessStartTime(current.startTime)
      && recorded.startTime !== current.startTime;
  }
  return process.platform === 'darwin' && isPsStartTime(recorded.startTime) && isPsStartTime(current.startTime)
    && recorded.startTime !== current.startTime;
}
