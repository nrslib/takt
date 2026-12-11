const LINUX_START_TIME = /^linux-start-v3:([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}):(0|[1-9]\d*)$/;

export function isLinuxProcessStartTime(value: string): boolean {
  const match = LINUX_START_TIME.exec(value);
  return match !== null && match[0] === value && BigInt(match[2]!) <= 0xffffffffffffffffn;
}

export function parseLinuxProcessIdentity(pid: number, bootId: string, stat: string): { startTime: string } | undefined {
  // comm can contain spaces and parentheses; field 3 follows the final closing parenthesis.
  const end = stat.lastIndexOf(')');
  if (!stat.startsWith(`${pid} (`) || end < 0) return undefined;
  const ticks = stat.slice(end + 1).trim().split(/\s+/)[19];
  if (ticks === undefined) return undefined;
  const startTime = `linux-start-v3:${bootId.trim()}:${ticks}`;
  return isLinuxProcessStartTime(startTime) ? { startTime } : undefined;
}

