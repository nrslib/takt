import { hasCode } from '../../daemon/privateFile.js';

export const managerGithubAccountRecoveryGuardStaleMs = 30_000;

export function managerGithubAccountRecoveryOwnerAlive(content: Buffer): boolean | undefined {
  let value: unknown;
  try { value = JSON.parse(content.toString('utf8')) as unknown; } catch { return undefined; }
  if (value === null || typeof value !== 'object' || Array.isArray(value)
    || !('pid' in value) || !Number.isSafeInteger(value.pid) || (value.pid as number) <= 0) return undefined;
  try { process.kill(value.pid as number, 0); return true; }
  catch (error) { return hasCode(error, 'ESRCH') ? false : true; }
}

export function managerGithubAccountRecoveryGuardIsStale(content: Buffer, mtimeMs: number, now = Date.now()): boolean {
  const ownerAlive = managerGithubAccountRecoveryOwnerAlive(content);
  return ownerAlive === false || (ownerAlive === undefined && now - mtimeMs > managerGithubAccountRecoveryGuardStaleMs);
}
