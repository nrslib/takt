import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const PROCESS_TERMINATION_GRACE_MS = 500;
// Windows needs to start PowerShell for discovery and verification. Reserve a
// command budget for each phase instead of letting discovery starve taskkill.
const WINDOWS_COMMAND_TIMEOUT_MS = 5_000;
const WINDOWS_DISCOVERY_AND_CLEANUP_MS = 3 * WINDOWS_COMMAND_TIMEOUT_MS;
export const PROCESS_TREE_CLEANUP_GRACE_MS = process.platform === 'win32'
  ? WINDOWS_DISCOVERY_AND_CLEANUP_MS + WINDOWS_COMMAND_TIMEOUT_MS
  : 5_000;
const PROCESS_EXIT_POLL_MS = 10;
const WINDOWS_PROCESS_EXIT_POLL_MS = 100;
const WINDOWS_PROCESS_FIELDS = 'ProcessId,ParentProcessId,CreationDate';
const WINDOWS_PROCESS_PROJECTION = "ProcessId,ParentProcessId,@{Name='CreationDate';Expression={$_.CreationDate.ToUniversalTime().ToString('o')}}";

export function startProcessTreeCleanup(pid) {
  return terminateProcessTree(pid);
}

function writeCleanupWarning(message) {
  return new Promise((resolve, reject) => {
    try {
      process.stderr.write(`Warning: ${message}\n`, (error) => {
        if (error !== undefined && error !== null) {
          reject(error);
          return;
        }
        resolve();
      });
    } catch (error) {
      reject(error);
    }
  });
}

export async function terminateProcessTree(pid) {
  try {
    if (pid === undefined) {
      throw new Error('Child process did not expose a PID');
    }
    if (process.platform === 'win32') {
      await terminateWindowsProcessTreeInternal(pid, execFileAsync);
      return;
    }
    await terminatePosixProcessTree(pid);
  } catch (error) {
    await reportCleanupFailure(error);
  }
}

async function terminatePosixProcessTree(pid) {
  const deadline = Date.now() + PROCESS_TREE_CLEANUP_GRACE_MS;
  let firstError;
  try {
    signalProcessGroup(pid, 'SIGTERM');
  } catch (error) {
    firstError = error;
  }
  try {
    await waitForProcessGroupExit(
      pid,
      Math.min(PROCESS_TERMINATION_GRACE_MS, Math.max(0, deadline - Date.now())),
    );
  } catch (error) {
    firstError ??= error;
  }
  try {
    signalProcessGroup(pid, 'SIGKILL');
  } catch (error) {
    firstError ??= error;
  }
  let exited = false;
  try {
    exited = await waitForProcessGroupExit(pid, Math.max(0, deadline - Date.now()));
  } catch (error) {
    firstError ??= error;
  }
  if (firstError !== undefined) {
    throw firstError;
  }
  if (!exited) {
    throw new Error(`Process group ${pid} remained alive after SIGKILL`);
  }
}

export async function terminateWindowsProcessTree(pid, executeFile) {
  try {
    await terminateWindowsProcessTreeInternal(pid, executeFile);
  } catch (error) {
    await reportCleanupFailure(error);
  }
}

async function terminateWindowsProcessTreeInternal(pid, executeFile) {
  const deadline = Date.now() + WINDOWS_DISCOVERY_AND_CLEANUP_MS;
  const failures = [];
  let snapshot = await listWindowsProcesses(executeFile, deadline);
  // A per-command timeout can leave time to retry the read-only snapshot and
  // still verify process identities before terminating anything.
  if (snapshot.status === 'deadline' && Date.now() < deadline) {
    snapshot = await listWindowsProcesses(executeFile, deadline);
  }
  if (snapshot.status === 'deadline') {
    recordFailure(failures, 'WMI process snapshot deadline exceeded');
    throw createWindowsProcessTreeError(pid, [], true, failures);
  }
  if (snapshot.status === 'unavailable') {
    recordFailure(failures, formatUnavailable('WMI process snapshot', snapshot.error));
    throw createWindowsProcessTreeError(pid, [], false, failures);
  }

  const { processes: processTree, unsafeEdges } = collectWindowsProcessTree(pid, snapshot.processes);
  if (processTree.length === 0) return;

  const root = processTree.find((processInfo) => processInfo.pid === pid);
  if (root !== undefined) {
    const identity = await matchingWindowsProcesses([root], executeFile, deadline);
    if (identity.status !== 'available') {
      recordFailure(failures, identity.status === 'deadline'
        ? 'WMI root identity query deadline exceeded'
        : formatUnavailable('WMI root identity query', identity.error));
    } else if (identity.processes.length > 0) {
      const taskkill = await taskkillBestEffort([pid], executeFile, deadline, !unsafeEdges);
      recordCommandFailure(failures, 'taskkill root', taskkill);
    }
  }

  const descendants = processTree.filter((processInfo) => processInfo.pid !== pid).reverse();
  if (descendants.length > 0) {
    const identities = await matchingWindowsProcesses(descendants, executeFile, deadline);
    if (identities.status !== 'available') {
      recordFailure(failures, identities.status === 'deadline'
        ? 'WMI descendant identity query deadline exceeded'
        : formatUnavailable('WMI descendant identity query', identities.error));
    } else if (identities.processes.length > 0) {
      const descendantIds = identities.processes.map(({ pid: processId }) => processId);
      const taskkill = await taskkillBestEffort(descendantIds, executeFile, deadline, !unsafeEdges);
      recordCommandFailure(failures, `taskkill descendants ${descendantIds.join(', ')}`, taskkill);
    }
  }

  const remaining = await waitForWindowsProcessTreeExit(processTree, executeFile, deadline);
  if (remaining.status === 'unavailable') {
    recordFailure(failures, formatUnavailable('WMI final process query', remaining.error));
  } else if (remaining.status === 'deadline') {
    recordFailure(failures, 'WMI final process query deadline exceeded');
  }
  const processTreeGone = remaining.status === 'complete' && remaining.processes.length === 0;
  const effectiveFailures = processTreeGone
    ? failures.filter(({ ignoreWhenProcessAbsent }) => !ignoreWhenProcessAbsent)
    : failures;
  if (remaining.status === 'deadline' || effectiveFailures.length > 0 || remaining.processes.length > 0) {
    throw createWindowsProcessTreeError(
      pid,
      remaining.status === 'complete' ? [] : remaining.processes,
      remaining.status === 'deadline',
      effectiveFailures,
    );
  }
}

async function reportCleanupFailure(error) {
  const detail = error instanceof Error ? error.message : String(error);
  try {
    await writeCleanupWarning(`Process tree cleanup warning: ${detail}`);
  } catch (warningError) {
    throw new AggregateError(
      [error, warningError],
      'Process tree cleanup failed while reporting the warning',
    );
  }
  throw error;
}

async function taskkillBestEffort(processIds, executeFile, deadline, includeTree) {
  return executeWindowsCommand(
    executeFile,
    'taskkill',
    [...processIds.flatMap((pid) => ['/PID', String(pid)]), ...(includeTree ? ['/T'] : []), '/F'],
    deadline,
  );
}

async function listWindowsProcesses(executeFile, deadline) {
  return queryWindowsProcesses(executeFile, windowsProcessQuery([]), deadline);
}

async function waitForWindowsProcessTreeExit(processTree, executeFile, deadline) {
  if (processTree.length === 0) {
    return { status: 'complete', processes: [] };
  }
  while (true) {
    const currentProcesses = await queryWindowsProcesses(
      executeFile,
      windowsProcessQuery(processTree.map(({ pid }) => pid)),
      deadline,
    );
    if (currentProcesses.status === 'deadline') {
      return { status: 'deadline', processes: processTree };
    }
    if (currentProcesses.status === 'unavailable') {
      return { status: 'unavailable', error: currentProcesses.error, processes: [] };
    }
    const currentCreationDates = new Map(
      currentProcesses.processes.map((processInfo) => [processInfo.pid, processInfo.creationDate]),
    );
    const remaining = processTree.filter(
      (processInfo) => currentCreationDates.get(processInfo.pid) === processInfo.creationDate,
    );
    if (remaining.length === 0) {
      return { status: 'complete', processes: [] };
    }
    if (Date.now() >= deadline) {
      return { status: 'deadline', processes: remaining };
    }
    await new Promise((resolve) => setTimeout(
      resolve,
      Math.min(WINDOWS_PROCESS_EXIT_POLL_MS, Math.max(1, deadline - Date.now())),
    ));
  }
}

function windowsProcessQuery(processIds) {
  const filter = processIds.length > 0
    ? ` WHERE ${processIds.map((pid) => `ProcessId = ${pid}`).join(' OR ')}`
    : '';
  return `Get-CimInstance -Query "SELECT ${WINDOWS_PROCESS_FIELDS} FROM Win32_Process${filter}" -ErrorAction Stop | Select-Object ${WINDOWS_PROCESS_PROJECTION} | ConvertTo-Json -Compress`;
}

async function matchingWindowsProcesses(originals, executeFile, deadline) {
  const current = await queryWindowsProcesses(
    executeFile,
    windowsProcessQuery(originals.map(({ pid }) => pid)),
    deadline,
  );
  if (current.status !== 'available') return current;
  return { status: 'available', processes: originals.filter((original) => current.processes.some(
    (processInfo) => processInfo.pid === original.pid && processInfo.creationDate === original.creationDate,
  )) };
}

async function queryWindowsProcesses(executeFile, command, deadline) {
  const result = await executeWindowsCommand(
    executeFile,
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      command,
    ],
    deadline,
  );
  if (result.status === 'deadline') {
    return { status: 'deadline' };
  }
  if (result.status === 'failed') {
    return { status: 'unavailable', error: result.error };
  }
  try {
    return { status: 'available', processes: parseWindowsProcesses(result.value) };
  } catch (error) {
    return { status: 'unavailable', error };
  }
}

async function executeWindowsCommand(executeFile, file, args, deadline) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    return { status: 'deadline' };
  }
  const timeout = Math.min(WINDOWS_COMMAND_TIMEOUT_MS, remaining);
  let timeoutId;
  const command = Promise.resolve()
    .then(() => executeFile(file, args, { timeout }))
    .then(
      (value) => ({ status: 'completed', value }),
      (error) => ({ status: 'failed', error }),
    );
  try {
    return await Promise.race([
      command,
      new Promise((resolve) => {
        timeoutId = setTimeout(() => resolve({ status: 'deadline' }), timeout);
      }),
    ]);
  } finally {
    clearTimeout(timeoutId);
  }
}

function recordCommandFailure(failures, label, result) {
  if (result.status === 'failed') {
    recordFailure(
      failures,
      `${label} failed: ${formatError(result.error)}`,
      label.startsWith('taskkill ') && isWindowsProcessNotFoundError(result.error),
    );
  } else if (result.status === 'deadline') {
    recordFailure(failures, `${label} deadline exceeded`);
  }
}

function recordFailure(failures, detail, ignoreWhenProcessAbsent = false) {
  failures.push({ detail, ignoreWhenProcessAbsent });
}

function isWindowsProcessNotFoundError(error) {
  const details = [
    formatError(error),
    typeof error?.stderr === 'string' ? error.stderr : '',
  ].join('\n');
  return /\bnot found\b/i.test(details) || /\bno running instance\b/i.test(details);
}

function formatUnavailable(label, error) {
  return `${label} unavailable: ${formatError(error)}`;
}

function formatError(error) {
  return error instanceof Error ? error.message : String(error ?? 'unknown error');
}

function createWindowsProcessTreeError(pid, processes, deadlineExceeded, failures) {
  const retained = processes.map(({ pid: processId }) => processId).join(', ');
  const details = failures.map(({ detail }) => detail).join('; ');
  if (retained.length > 0) {
    const suffix = deadlineExceeded ? ' (cleanup deadline exceeded)' : '';
    return new Error(
      `Windows process tree ${pid} retained processes: ${retained}${suffix}${details ? `; ${details}` : ''}`,
    );
  }
  if (details.length > 0) {
    return new Error(`Windows process tree ${pid} cleanup failed: ${details}`);
  }
  return new Error(`Windows process tree ${pid} cleanup deadline exceeded`);
}

function parseWindowsProcesses(result) {
  const stdout = typeof result?.stdout === 'string' ? result.stdout.trim() : '';
  if (stdout.length === 0) {
    return [];
  }
  const parsed = JSON.parse(stdout);
  const processes = Array.isArray(parsed) ? parsed : [parsed];
  const seenPids = new Set();
  return processes.map((processInfo) => {
    const pid = Number(processInfo?.ProcessId);
    const parentProcessId = Number(processInfo?.ParentProcessId);
    const creationDate = processInfo?.CreationDate;
    if (!Number.isInteger(pid) || !Number.isInteger(parentProcessId)
      || typeof creationDate !== 'string'
      || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{7}Z$/.test(creationDate)
      || !Number.isFinite(Date.parse(creationDate))) {
      throw new Error('Invalid WMI process identity');
    }
    if (seenPids.has(pid)) {
      throw new Error(`Duplicate WMI process ID ${pid}`);
    }
    seenPids.add(pid);
    return { pid, parentProcessId, creationDate };
  });
}

function collectWindowsProcessTree(rootPid, processes) {
  const processesByPid = new Map();
  const childrenByParent = new Map();
  for (const processInfo of processes) {
    processesByPid.set(processInfo.pid, processInfo);
    const children = childrenByParent.get(processInfo.parentProcessId) ?? [];
    children.push(processInfo);
    childrenByParent.set(processInfo.parentProcessId, children);
  }
  const root = processesByPid.get(rootPid);
  const processTree = root === undefined ? [] : [root];
  const visited = new Set([rootPid]);
  let unsafeEdges = false;
  const pending = [...(childrenByParent.get(rootPid) ?? [])];
  while (pending.length > 0) {
    const processInfo = pending.pop();
    if (visited.has(processInfo.pid)) {
      unsafeEdges = true;
      continue;
    }
    const parent = processesByPid.get(processInfo.parentProcessId);
    if (parent !== undefined && processInfo.creationDate <= parent.creationDate) {
      unsafeEdges = true;
      continue;
    }
    visited.add(processInfo.pid);
    processTree.push(processInfo);
    for (const child of childrenByParent.get(processInfo.pid) ?? []) pending.push(child);
  }
  return { processes: processTree, unsafeEdges };
}

function signalProcessGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if (error.code !== 'ESRCH' && error.code !== 'EPERM') {
      throw error;
    }
  }
}

async function waitForProcessGroupExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (isProcessGroupAlive(pid)) {
    if (Date.now() >= deadline) {
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, PROCESS_EXIT_POLL_MS));
  }
  return true;
}

function isProcessGroupAlive(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code === 'EPERM') return true;
    throw error;
  }
}
