import { spawn, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../shared/utils/private-file.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../shared/utils/private-file.js')>()),
  writePrivateFileWithMode: vi.fn(
    (await importOriginal<typeof import('../shared/utils/private-file.js')>())
      .writePrivateFileWithMode,
  ),
  readRegularFileNoFollow: vi.fn(
    (await importOriginal<typeof import('../shared/utils/private-file.js')>())
      .readRegularFileNoFollow,
  ),
}));

import { OperationJournalConflictError } from '../core/workflow/operations/operation-recovery-error.js';
import { createOperationJournalStore } from '../infra/workflow/operation-journal-store.js';
import {
  type OperationJournalStore,
  type OperationOwner,
} from '../core/workflow/operations/operation-journal-types.js';
import {
  PrivateArtifactPublicationConflictError,
  readRegularFileNoFollow,
  writePrivateFileWithMode,
} from '../shared/utils/private-file.js';

interface ChildProcessResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

interface ManagedChildProcess {
  readonly result: Promise<ChildProcessResult>;
  waitForMessage(type: string): Promise<void>;
  send(type: string): void;
  terminate(): void;
}

const activeChildProcesses = new Set<ChildProcess>();

async function terminateActiveChildProcesses(): Promise<void> {
  const children = [...activeChildProcesses];
  for (const child of children) {
    child.kill('SIGTERM');
  }
  await Promise.all(children.map((child) =>
    new Promise<void>((resolveClose) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolveClose();
        return;
      }
      child.once('close', () => resolveClose());
    })
  ));
}

function runTypeScriptProcess(script: string): ManagedChildProcess {
  const child = spawn(
    process.execPath,
    ['--import', 'tsx/esm', '--input-type=module', '--eval', script],
    { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] },
  );
  activeChildProcesses.add(child);
  let stdout = '';
  let stderr = '';
  let closed = false;
  const receivedMessages = new Set<string>();
  const messageWaiters = new Map<string, {
    readonly resolve: () => void;
    readonly reject: (error: Error) => void;
  }>();
  child.stdout?.setEncoding('utf-8');
  child.stderr?.setEncoding('utf-8');
  child.stdout?.on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.on('data', (chunk: string) => {
    stderr += chunk;
  });
  child.on('message', (message: unknown) => {
    if (
      message === null
      || typeof message !== 'object'
      || typeof (message as { type?: unknown }).type !== 'string'
    ) {
      return;
    }
    const type = (message as { type: string }).type;
    const waiter = messageWaiters.get(type);
    if (waiter === undefined) {
      receivedMessages.add(type);
      return;
    }
    messageWaiters.delete(type);
    waiter.resolve();
  });
  const result = new Promise<ChildProcessResult>((resolveResult, reject) => {
    child.on('error', reject);
    child.on('close', (exitCode) => {
      closed = true;
      activeChildProcesses.delete(child);
      const earlyExit = new Error(
        `Child process exited before barrier: exit=${exitCode}, stderr=${stderr}`,
      );
      for (const waiter of messageWaiters.values()) {
        waiter.reject(earlyExit);
      }
      messageWaiters.clear();
      resolveResult({ exitCode, stdout, stderr });
    });
  });
  return {
    result,
    waitForMessage(type: string): Promise<void> {
      if (receivedMessages.delete(type)) {
        return Promise.resolve();
      }
      if (closed) {
        return Promise.reject(new Error(
          `Child process already exited before message "${type}": ${stderr}`,
        ));
      }
      return new Promise<void>((resolveMessage, rejectMessage) => {
        messageWaiters.set(type, { resolve: resolveMessage, reject: rejectMessage });
      });
    },
    send(type: string): void {
      if (!child.connected) {
        throw new Error(`Child process is not connected for message "${type}": ${stderr}`);
      }
      child.send({ type });
    },
    terminate(): void {
      if (!closed) {
        child.kill('SIGTERM');
      }
    },
  };
}

function runStoreProcess(
  journalPath: string,
  operation: string,
): ManagedChildProcess {
  const storeModule = resolve(
    'src/infra/workflow/operation-journal-store.ts',
  );
  const storeModuleUrl = pathToFileURL(storeModule).href;
  const script = `
    import { createOperationJournalStore } from ${JSON.stringify(storeModuleUrl)};
    const waitForParentMessage = (expected) =>
      new Promise((resolveMessage, rejectMessage) => {
        const onMessage = (message) => {
          if (
            message !== null
            && typeof message === 'object'
            && message.type === expected
          ) {
            process.off('message', onMessage);
            process.off('disconnect', onDisconnect);
            resolveMessage();
          }
        };
        const onDisconnect = () => {
          process.off('message', onMessage);
          rejectMessage(new Error('Parent disconnected before message: ' + expected));
        };
        process.on('message', onMessage);
        process.once('disconnect', onDisconnect);
      });
    const sendToParent = (type) => {
      if (process.send === undefined) throw new Error('IPC channel is unavailable');
      process.send({ type });
    };
    const store = createOperationJournalStore(${JSON.stringify(journalPath)});
    const main = async () => {
      try {
        sendToParent('ready');
        await waitForParentMessage('start');
        const result = ${operation};
        process.stdout.write(JSON.stringify(result));
      } catch (error) {
        process.stderr.write(JSON.stringify({
          name: error instanceof Error ? error.name : 'UnknownError',
          message: error instanceof Error ? error.message : String(error),
        }));
        process.exitCode = 2;
      } finally {
        if (process.connected) process.disconnect();
      }
    };
    void main();
  `;
  return runTypeScriptProcess(script);
}

function runInternalStoreProcess(journalPath: string, body: string): ManagedChildProcess {
  const storeModule = resolve(
    'src/infra/workflow/operation-journal-store.ts',
  );
  const storeModuleUrl = pathToFileURL(storeModule).href;
  const script = `
    import { existsSync } from 'node:fs';
    import { createOperationJournalStore } from ${JSON.stringify(storeModuleUrl)};
    const waitForFile = (path, timeoutMs = 5_000) => {
      const deadline = Date.now() + timeoutMs;
      while (!existsSync(path)) {
        if (Date.now() >= deadline) {
          throw new Error('Timed out waiting for file: ' + path);
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    };
    const waitForParentMessage = (expected) =>
      new Promise((resolveMessage, rejectMessage) => {
        const onMessage = (message) => {
          if (
            message !== null
            && typeof message === 'object'
            && message.type === expected
          ) {
            process.off('message', onMessage);
            process.off('disconnect', onDisconnect);
            resolveMessage();
          }
        };
        const onDisconnect = () => {
          process.off('message', onMessage);
          rejectMessage(new Error('Parent disconnected before message: ' + expected));
        };
        process.on('message', onMessage);
        process.once('disconnect', onDisconnect);
      });
    const sendToParent = (type) => {
      if (process.send === undefined) throw new Error('IPC channel is unavailable');
      process.send({ type });
    };
    const store = createOperationJournalStore(${JSON.stringify(journalPath)});
    const main = async () => {
      try {
        ${body}
      } catch (error) {
        process.stderr.write(JSON.stringify({
          name: error instanceof Error ? error.name : 'UnknownError',
          message: error instanceof Error ? error.message : String(error),
        }));
        process.exitCode = 2;
      } finally {
        if (process.connected) process.disconnect();
      }
    };
    void main();
  `;
  return runTypeScriptProcess(script);
}

function parseChildError(result: ChildProcessResult): {
  readonly name: string;
  readonly message: string;
} {
  return JSON.parse(result.stderr) as { readonly name: string; readonly message: string };
}

const LOCK_SWAP_CONFLICT = 'Operation journal lock identity changed while reading';

// 敗者は、勝者の書き込み後の状態を読んで負けることも、読み取り中にロックを
// 差し替えられて負けることもある。どちらになるかはタイミングで決まる。
function expectConcurrentLoss(
  result: ChildProcessResult,
  expectedDetail: string,
): void {
  const { name, message } = parseChildError(result);
  expect(name, message).toBe('OperationJournalConflictError');
  if (message.includes(LOCK_SWAP_CONFLICT)) {
    return;
  }
  expect(message).toContain(expectedDetail);
}

describe('operation journal store', () => {
  let tempDir: string;
  let journalPath: string;
  let store: OperationJournalStore;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'takt-operation-journal-'));
    journalPath = join(tempDir, 'state', 'operation-journal.json');
    store = createOperationJournalStore(journalPath);
  });

  afterEach(async () => {
    await terminateActiveChildProcesses();
    rmSync(tempDir, { recursive: true, force: true });
  });

  function createParent(claimToken = 'claim-a'): OperationOwner {
    const parent = store.createParent({
      id: 'parent-1',
      kind: 'team-leader-run',
      claimToken,
      stage: 'reserved',
      payload: { task: 'implement' },
    });
    return parent.owner;
  }

  it('persists one parent with multiple independently addressable children', () => {
    const owner = createParent();
    store.createChild({
      parentId: 'parent-1',
      owner,
      expectedParentRevision: 0,
      expectedParentStage: 'reserved',
      id: 'child-1',
      kind: 'part',
      stage: 'reserved',
      payload: { index: 0 },
    });
    store.createChild({
      parentId: 'parent-1',
      owner,
      expectedParentRevision: 1,
      expectedParentStage: 'reserved',
      id: 'child-2',
      kind: 'part',
      stage: 'reserved',
      payload: { index: 1 },
    });

    expect(store.listChildren('parent-1').map((child) => child.id)).toEqual([
      'child-1',
      'child-2',
    ]);
    expect(store.getChild('parent-1', 'child-2').payload).toEqual({ index: 1 });

    const reopened = createOperationJournalStore(journalPath);
    expect(reopened.getParent('parent-1').children).toHaveLength(2);
    expect(reopened.listParents().map((parent) => parent.id)).toEqual(['parent-1']);
    if (process.platform !== 'win32') {
      expect(statSync(journalPath).mode & 0o777).toBe(0o600);
    }
    expect(existsSync(`${journalPath}.lock`)).toBe(false);
  });

  it('rejects journal revisions that cannot account for persisted mutations', () => {
    createParent();
    const invalidChildRevision = {
      version: 1,
      parents: [{
        id: 'parent-1',
        kind: 'team-leader-run',
        revision: 2,
        stage: 'reserved',
        payload: {},
        owner: { generation: 0, claimToken: 'claim-a' },
        children: [{
          id: 'child-1',
          kind: 'part',
          revision: 0,
          stage: 'request_started',
          payload: {},
          attempts: [{
            id: 'attempt-1',
            attemptToken: 'attempt-1',
            sequence: 1,
            status: 'started',
            payload: {},
          }],
        }],
      }],
    };
    writeFileSync(journalPath, JSON.stringify(invalidChildRevision), { mode: 0o600 });
    expect(() => store.getParent('parent-1')).toThrow(
      /child revision cannot be lower than its attempt count/,
    );

    const invalidParentRevision = {
      version: 1,
      parents: [{
        id: 'parent-1',
        kind: 'team-leader-run',
        revision: 1,
        stage: 'reserved',
        payload: {},
        owner: { generation: 1, claimToken: 'claim-b' },
        children: [{
          id: 'child-1',
          kind: 'part',
          revision: 1,
          stage: 'request_started',
          payload: {},
          attempts: [],
        }],
      }],
    };
    writeFileSync(journalPath, JSON.stringify(invalidParentRevision), { mode: 0o600 });
    expect(() => store.getParent('parent-1')).toThrow(
      /parent revision cannot be lower than 3/,
    );
  });

  it('uses revision and stage as a fenced compare-and-set boundary', () => {
    const owner = createParent();
    store.createChild({
      parentId: 'parent-1',
      owner,
      expectedParentRevision: 0,
      expectedParentStage: 'reserved',
      id: 'child-1',
      kind: 'part',
      stage: 'reserved',
      payload: {},
    });

    const started = store.compareAndSetChild({
      parentId: 'parent-1',
      owner,
      expectedParentRevision: 1,
      expectedParentStage: 'reserved',
      childId: 'child-1',
      expectedRevision: 0,
      expectedStage: 'reserved',
      nextStage: 'request_started',
      payload: { requestId: 'request-1' },
    });

    expect(started.revision).toBe(1);
    expect(started.stage).toBe('request_started');
    expect(() => store.compareAndSetChild({
      parentId: 'parent-1',
      owner,
      expectedParentRevision: 2,
      expectedParentStage: 'reserved',
      childId: 'child-1',
      expectedRevision: 0,
      expectedStage: 'reserved',
      nextStage: 'accepted',
      payload: {},
    })).toThrow(OperationJournalConflictError);
    const workerStarted = store.compareAndSetChild({
      parentId: 'parent-1',
      owner,
      expectedParentRevision: 2,
      expectedParentStage: 'reserved',
      childId: 'child-1',
      expectedRevision: 1,
      expectedStage: 'request_started',
      nextStage: 'worker_started',
      payload: {},
    });

    const applied = store.compareAndSetChild({
      parentId: 'parent-1',
      owner,
      expectedParentRevision: 3,
      expectedParentStage: 'reserved',
      childId: 'child-1',
      expectedRevision: workerStarted.revision,
      expectedStage: workerStarted.stage,
      nextStage: 'applied',
      payload: { output: 'done' },
    });
    expect(() => store.compareAndSetChild({
      parentId: 'parent-1',
      owner,
      expectedParentRevision: 4,
      expectedParentStage: 'reserved',
      childId: 'child-1',
      expectedRevision: applied.revision,
      expectedStage: 'applied',
      nextStage: 'accepted',
      payload: {},
    })).toThrow(/cannot move/);
  });

  it('keeps attempt history append-only across reopen', () => {
    const owner = createParent();
    store.createChild({
      parentId: 'parent-1',
      owner,
      expectedParentRevision: 0,
      expectedParentStage: 'reserved',
      id: 'child-1',
      kind: 'part',
      stage: 'request_started',
      payload: {},
    });

    const first = store.appendAttempt({
      parentId: 'parent-1',
      owner,
      expectedParentRevision: 1,
      expectedParentStage: 'reserved',
      childId: 'child-1',
      expectedRevision: 0,
      expectedStage: 'request_started',
      nextStage: 'request_started',
      payload: { activeAttempt: 'attempt-1' },
      attempt: {
        id: 'attempt-event-1',
        attemptToken: 'attempt-1',
        status: 'started',
        payload: { provider: 'codex' },
      },
    });
    const second = store.appendAttempt({
      parentId: 'parent-1',
      owner,
      expectedParentRevision: 2,
      expectedParentStage: 'reserved',
      childId: 'child-1',
      expectedRevision: first.revision,
      expectedStage: first.stage,
      nextStage: 'request_started',
      payload: { activeAttempt: null },
      attempt: {
        id: 'attempt-event-2',
        attemptToken: 'attempt-1',
        status: 'rejected',
        payload: { reason: 'invalid-output' },
      },
    });

    expect(second.attempts).toMatchObject([
      { id: 'attempt-event-1', sequence: 1, status: 'started' },
      { id: 'attempt-event-2', sequence: 2, status: 'rejected' },
    ]);
    expect(() => store.appendAttempt({
      parentId: 'parent-1',
      owner,
      expectedParentRevision: 3,
      expectedParentStage: 'reserved',
      childId: 'child-1',
      expectedRevision: second.revision,
      expectedStage: second.stage,
      nextStage: 'request_started',
      payload: {},
      attempt: {
        id: 'attempt-event-1',
        attemptToken: 'attempt-2',
        status: 'started',
        payload: {},
      },
    })).toThrow(/already exists/);

    const reopened = createOperationJournalStore(journalPath);
    expect(reopened.getChild('parent-1', 'child-1').attempts).toEqual(second.attempts);
  });

  it('fences stale owners through A to B to C claims', () => {
    const ownerA = createParent('claim-a');
    const parentB = store.claimParent({
      parentId: 'parent-1',
      expectedOwner: ownerA,
      expectedRevision: 0,
      expectedStage: 'reserved',
      nextClaimToken: 'claim-b',
    });
    const ownerB = parentB.owner;

    expect(ownerB).toEqual({ generation: 1, claimToken: 'claim-b' });
    expect(() => store.claimParent({
      parentId: 'parent-1',
      expectedOwner: ownerA,
      expectedRevision: 0,
      expectedStage: 'reserved',
      nextClaimToken: 'stale-claim',
    })).toThrow(OperationJournalConflictError);

    const ownerC = store.claimParent({
      parentId: 'parent-1',
      expectedOwner: ownerB,
      expectedRevision: 1,
      expectedStage: 'reserved',
      nextClaimToken: 'claim-c',
    }).owner;
    expect(ownerC).toEqual({ generation: 2, claimToken: 'claim-c' });
    expect(() => store.createChild({
      parentId: 'parent-1',
      owner: ownerB,
      expectedParentRevision: 2,
      expectedParentStage: 'reserved',
      id: 'stale-child',
      kind: 'part',
      stage: 'reserved',
      payload: {},
    })).toThrow(OperationJournalConflictError);

    expect(store.createChild({
      parentId: 'parent-1',
      owner: ownerC,
      expectedParentRevision: 2,
      expectedParentStage: 'reserved',
      id: 'current-child',
      kind: 'part',
      stage: 'reserved',
      payload: {},
    }).id).toBe('current-child');
  });

  it('seals every child mutation and ownership claim after the parent becomes terminal', () => {
    const owner = createParent();
    store.createChild({
      parentId: 'parent-1',
      owner,
      expectedParentRevision: 0,
      expectedParentStage: 'reserved',
      id: 'child-1',
      kind: 'part',
      stage: 'reserved',
      payload: {},
    });
    const terminated = store.compareAndSetParent({
      parentId: 'parent-1',
      owner,
      expectedRevision: 1,
      expectedStage: 'reserved',
      nextStage: 'terminated',
      payload: { reason: 'cancelled' },
    });

    expect(() => store.claimParent({
      parentId: 'parent-1',
      expectedOwner: owner,
      expectedRevision: terminated.revision,
      expectedStage: terminated.stage,
      nextClaimToken: 'late-owner',
    })).toThrow(/sealed/);
    expect(() => store.createChild({
      parentId: 'parent-1',
      owner,
      expectedParentRevision: terminated.revision,
      expectedParentStage: terminated.stage,
      id: 'late-child',
      kind: 'part',
      stage: 'reserved',
      payload: {},
    })).toThrow(/sealed/);
    expect(() => store.compareAndSetChild({
      parentId: 'parent-1',
      owner,
      expectedParentRevision: terminated.revision,
      expectedParentStage: terminated.stage,
      childId: 'child-1',
      expectedRevision: 0,
      expectedStage: 'reserved',
      nextStage: 'accepted',
      payload: {},
    })).toThrow(/sealed/);
    expect(() => store.appendAttempt({
      parentId: 'parent-1',
      owner,
      expectedParentRevision: terminated.revision,
      expectedParentStage: terminated.stage,
      childId: 'child-1',
      expectedRevision: 0,
      expectedStage: 'reserved',
      nextStage: 'reserved',
      payload: {},
      attempt: {
        id: 'late-attempt',
        attemptToken: 'late-attempt',
        status: 'late',
        payload: {},
      },
    })).toThrow(/sealed/);
    expect(store.getParent('parent-1')).toEqual(terminated);
  });

  it('creates one fenced successor without mutating its terminal predecessor', () => {
    const owner = createParent();
    const worker = store.createChild({
      parentId: 'parent-1',
      owner,
      expectedParentRevision: 0,
      expectedParentStage: 'reserved',
      id: 'worker',
      kind: 'part',
      stage: 'worker_started',
      payload: { requestDigest: 'a'.repeat(64) },
    });
    const predecessor = store.compareAndSetParent({
      parentId: 'parent-1',
      owner,
      expectedRevision: 1,
      expectedStage: 'reserved',
      nextStage: 'terminated',
      payload: { error: { name: 'ManualRestartRequiredError' } },
    });
    const successorInput = {
      predecessorParentId: predecessor.id,
      expectedPredecessorOwner: predecessor.owner,
      expectedPredecessorRevision: predecessor.revision,
      successorParentId: 'parent-1:attempt:2',
      successorClaimToken: 'claim-b',
      successorPayload: { predecessorParentId: predecessor.id },
      children: [{
        id: worker.id,
        expectedRevision: worker.revision,
        expectedStage: worker.stage,
        nextStage: 'reserved' as const,
        resetReason: 'orphan_worker_after_dispatch' as const,
        payload: worker.payload,
      }],
    };

    const successor = store.createParentSuccessor(successorInput);

    expect(store.getParent(predecessor.id)).toEqual(predecessor);
    expect(successor).toMatchObject({
      stage: 'running',
      owner: { generation: 1, claimToken: 'claim-b' },
      children: [{ id: 'worker', stage: 'reserved' }],
    });
    expect(() => store.createParentSuccessor(successorInput)).toThrow(/already exists/);
    expect(() => store.compareAndSetChild({
      parentId: successor.id,
      owner,
      expectedParentRevision: successor.revision,
      expectedParentStage: successor.stage,
      childId: 'worker',
      expectedRevision: worker.revision,
      expectedStage: 'reserved',
      nextStage: 'worker_started',
      payload: worker.payload,
    })).toThrow(/owner changed/);
  });

  it('reserves an applied child only while atomically materializing a parent successor', () => {
    const owner = createParent();
    const applied = store.createChild({
      parentId: 'parent-1',
      owner,
      expectedParentRevision: 0,
      expectedParentStage: 'reserved',
      id: 'failed-worker',
      kind: 'part',
      stage: 'applied',
      payload: { applied: { response: { status: 'error' } } },
    });
    const predecessor = store.compareAndSetParent({
      parentId: 'parent-1',
      owner,
      expectedRevision: 1,
      expectedStage: 'reserved',
      nextStage: 'terminated',
      payload: { error: { recoveryCode: 'explicit_part_failure' } },
    });

    expect(() => store.createParentSuccessor({
      predecessorParentId: predecessor.id,
      expectedPredecessorOwner: predecessor.owner,
      expectedPredecessorRevision: predecessor.revision,
      successorParentId: 'parent-1:invalid-successor',
      successorClaimToken: 'claim-invalid',
      successorPayload: {},
      children: [{
        id: applied.id,
        expectedRevision: applied.revision,
        expectedStage: 'applied',
        nextStage: 'reserved',
        payload: applied.payload,
      }],
    })).toThrow(/cannot materialize from stage/);

    const successor = store.createParentSuccessor({
      predecessorParentId: predecessor.id,
      expectedPredecessorOwner: predecessor.owner,
      expectedPredecessorRevision: predecessor.revision,
      successorParentId: 'parent-1:attempt:2',
      successorClaimToken: 'claim-b',
      successorPayload: { predecessorParentId: predecessor.id },
      children: [{
        id: applied.id,
        expectedRevision: applied.revision,
        expectedStage: 'applied',
        nextStage: 'reserved',
        resetReason: 'explicit_part_failure',
        payload: { retryOf: predecessor.id },
      }],
    });

    expect(store.getParent(predecessor.id).children[0]).toEqual(applied);
    expect(successor.children[0]).toMatchObject({
      id: applied.id,
      stage: 'reserved',
      payload: { retryOf: predecessor.id },
    });
    expect(() => store.compareAndSetChild({
      parentId: predecessor.id,
      owner: predecessor.owner,
      expectedParentRevision: predecessor.revision,
      expectedParentStage: 'terminated',
      childId: applied.id,
      expectedRevision: applied.revision,
      expectedStage: 'applied',
      nextStage: 'reserved',
      payload: applied.payload,
    })).toThrow(/sealed/);
  });

  it('rejects a reset reason on an unchanged successor child', () => {
    const owner = createParent();
    const child = store.createChild({
      parentId: 'parent-1',
      owner,
      expectedParentRevision: 0,
      expectedParentStage: 'reserved',
      id: 'unchanged',
      kind: 'part',
      stage: 'completed',
      payload: { result: 'done' },
    });
    const predecessor = store.compareAndSetParent({
      parentId: 'parent-1',
      owner,
      expectedRevision: 1,
      expectedStage: 'reserved',
      nextStage: 'terminated',
      payload: { error: {} },
    });

    expect(() => store.createParentSuccessor({
      predecessorParentId: predecessor.id,
      expectedPredecessorOwner: predecessor.owner,
      expectedPredecessorRevision: predecessor.revision,
      successorParentId: 'parent-1:attempt:2',
      successorClaimToken: 'claim-b',
      successorPayload: {},
      children: [{
        id: child.id,
        expectedRevision: child.revision,
        expectedStage: child.stage,
        nextStage: child.stage,
        resetReason: 'explicit_part_failure',
        payload: child.payload,
      }],
    })).toThrow(/cannot declare reset reason/);
  });

  it('allows exactly one concurrent process to claim the same parent revision', async () => {
    const owner = createParent();
    const baseInput = {
      parentId: 'parent-1',
      expectedOwner: owner,
      expectedRevision: 0,
      expectedStage: 'reserved',
    };
    const processes = [
      runStoreProcess(
        journalPath,
        `store.claimParent(${JSON.stringify({ ...baseInput, nextClaimToken: 'claim-b' })})`,
      ),
      runStoreProcess(
        journalPath,
        `store.claimParent(${JSON.stringify({ ...baseInput, nextClaimToken: 'claim-c' })})`,
      ),
    ];
    await Promise.all(processes.map((process) => process.waitForMessage('ready')));
    for (const process of processes) {
      process.send('start');
    }
    const results = await Promise.all(processes.map((process) => process.result));

    expect(results.map((result) => result.exitCode).sort()).toEqual([0, 2]);
    const loser = results.find((result) => result.exitCode === 2);
    if (loser === undefined) {
      throw new Error('Concurrent claim did not produce a losing process');
    }
    expectConcurrentLoss(loser, 'owner changed');
    const finalParent = store.getParent('parent-1');
    expect(finalParent.revision).toBe(1);
    expect(finalParent.owner.generation).toBe(1);
    expect(['claim-b', 'claim-c']).toContain(finalParent.owner.claimToken);
  });

  it('reports a domain conflict when a lock disappears between inspection and open', () => {
    createParent();
    const lockPath = `${journalPath}.lock`;
    writeFileSync(lockPath, JSON.stringify({ version: 1, pid: process.pid, token: 'owner' }));
    const cause = new PrivateArtifactPublicationConflictError('lock disappeared while opening');
    vi.mocked(readRegularFileNoFollow).mockImplementationOnce(() => {
      rmSync(lockPath);
      throw cause;
    });

    expect(() => store.getParent('parent-1')).toThrow(OperationJournalConflictError);
    expect(store.getParent('parent-1').id).toBe('parent-1');
  });

  it('reports a domain conflict when a lock disappears before the real open', async () => {
    createParent();
    const lockPath = `${journalPath}.lock`;
    writeFileSync(lockPath, JSON.stringify({ version: 1, pid: process.pid, token: 'owner' }));
    const actual = await vi.importActual<typeof import('../shared/utils/private-file.js')>(
      '../shared/utils/private-file.js',
    );
    vi.mocked(readRegularFileNoFollow).mockImplementationOnce((path, expectedStat) => {
      rmSync(lockPath);
      return actual.readRegularFileNoFollow(path, expectedStat);
    });

    expect(() => store.getParent('parent-1')).toThrow(OperationJournalConflictError);
    expect(store.getParent('parent-1').id).toBe('parent-1');
  });

  it('allows exactly one concurrent process to update the same parent and child revisions', async () => {
    const owner = createParent();
    store.createChild({
      parentId: 'parent-1',
      owner,
      expectedParentRevision: 0,
      expectedParentStage: 'reserved',
      id: 'child-1',
      kind: 'part',
      stage: 'reserved',
      payload: {},
    });
    const baseInput = {
      parentId: 'parent-1',
      owner,
      expectedParentRevision: 1,
      expectedParentStage: 'reserved',
      childId: 'child-1',
      expectedRevision: 0,
      expectedStage: 'reserved',
      nextStage: 'request_started',
    };
    const processes = [
      runStoreProcess(
        journalPath,
        `store.compareAndSetChild(${JSON.stringify({
          ...baseInput,
          payload: { requestId: 'request-a' },
        })})`,
      ),
      runStoreProcess(
        journalPath,
        `store.compareAndSetChild(${JSON.stringify({
          ...baseInput,
          payload: { requestId: 'request-b' },
        })})`,
      ),
    ];
    await Promise.all(processes.map((process) => process.waitForMessage('ready')));
    for (const process of processes) {
      process.send('start');
    }
    const results = await Promise.all(processes.map((process) => process.result));

    expect(results.map((result) => result.exitCode).sort()).toEqual([0, 2]);
    const loser = results.find((result) => result.exitCode === 2);
    if (loser === undefined) {
      throw new Error('Concurrent child CAS did not produce a losing process');
    }
    expectConcurrentLoss(loser, 'Operation "parent-1" changed');
    expect(store.getParent('parent-1').revision).toBe(2);
    expect(store.getChild('parent-1', 'child-1').revision).toBe(1);
  });

  it('leaves the previous journal intact when atomic publication fails', () => {
    const owner = createParent();
    const before = readFileSync(journalPath, 'utf-8');
    vi.mocked(writePrivateFileWithMode).mockImplementationOnce(() => {
      throw new Error('injected publication failure');
    });

    expect(() => store.compareAndSetParent({
      parentId: 'parent-1',
      owner,
      expectedRevision: 0,
      expectedStage: 'reserved',
      nextStage: 'accepted',
      payload: { shouldNotPersist: true },
    })).toThrow('injected publication failure');

    expect(readFileSync(journalPath, 'utf-8')).toBe(before);
    expect(createOperationJournalStore(journalPath).getParent('parent-1').revision).toBe(0);
    expect(existsSync(`${journalPath}.lock`)).toBe(false);
  });

  it('recovers a lock whose holder process no longer exists', () => {
    const stateDir = join(tempDir, 'state');
    store.createParent({
      id: 'initial-parent',
      kind: 'team-leader-run',
      claimToken: 'initial-owner',
      stage: 'reserved',
      payload: {},
    });
    writeFileSync(
      `${journalPath}.lock`,
      `${JSON.stringify({ version: 1, pid: 2147483647, token: 'orphan' })}\n`,
      { mode: 0o600 },
    );

    const recovered = createOperationJournalStore(journalPath);
    recovered.createParent({
      id: 'recovered-parent',
      kind: 'team-leader-run',
      claimToken: 'recovered-owner',
      stage: 'reserved',
      payload: {},
    });

    expect(existsSync(`${journalPath}.lock`)).toBe(false);
    expect(readFileSync(journalPath, 'utf-8')).toContain('"recovered-parent"');
    expect(statSync(stateDir).isDirectory()).toBe(true);
  });

  it('compacts obsolete recovery election records while retaining the current election', () => {
    createParent();
    const lockPath = `${journalPath}.lock`;
    const recoveryPath = `${lockPath}.recovery`;
    writeFileSync(
      lockPath,
      `${JSON.stringify({ version: 1, pid: 2147483647, token: 'stale-owner' })}\n`,
      { mode: 0o600 },
    );
    const obsoleteRecords = Array.from({ length: 300 }, (_, index) => {
      const claim = {
        version: 1,
        kind: 'claim',
        lockKey: 'obsolete-lock',
        pid: 2147483647,
        token: `obsolete-${index}`,
      };
      return `${JSON.stringify(claim)}\n${JSON.stringify({ ...claim, kind: 'release' })}\n`;
    }).join('');
    writeFileSync(recoveryPath, obsoleteRecords, { mode: 0o600 });

    expect(store.getParent('parent-1').id).toBe('parent-1');

    const retainedLines = readFileSync(recoveryPath, 'utf-8')
      .split('\n')
      .filter((line) => line.length > 0);
    expect(retainedLines).toHaveLength(2);
    expect(retainedLines.every((line) => !line.includes('obsolete-lock'))).toBe(true);
  });

  it('bounds child-process waits for recovery test barriers', async () => {
    const missingPath = join(tempDir, 'missing-recovery-barrier');
    const child = runInternalStoreProcess(
      journalPath,
      `waitForFile(${JSON.stringify(missingPath)}, 50);`,
    );

    const result = await child.result;

    expect(result.exitCode).toBe(2);
    expect(parseChildError(result).message).toBe(
      `Timed out waiting for file: ${missingPath}`,
    );
  });

  it('serializes two stale-lock recoverers without removing a newly acquired owner lock', async () => {
    createParent();
    const lockPath = `${journalPath}.lock`;
    writeFileSync(
      lockPath,
      `${JSON.stringify({ version: 1, pid: 2147483647, token: 'stale-owner' })}\n`,
      { mode: 0o600 },
    );
    const ownerReleasePath = join(tempDir, 'new-owner-release');
    const recoveryA = runInternalStoreProcess(journalPath, `
      const internal = store;
      const snapshot = internal.readLockSnapshot(${JSON.stringify(lockPath)});
      if (snapshot === undefined) throw new Error('stale lock snapshot A is missing');
      sendToParent('ready');
      await waitForParentMessage('start');
      internal.recoverFileLock(snapshot, Date.now() + 10_000);
      sendToParent('done');
    `);
    const recoveryB = runInternalStoreProcess(journalPath, `
      const internal = store;
      const snapshot = internal.readLockSnapshot(${JSON.stringify(lockPath)});
      if (snapshot === undefined) throw new Error('stale lock snapshot B is missing');
      sendToParent('ready');
      await waitForParentMessage('start');
      internal.recoverFileLock(snapshot, Date.now() + 10_000);
      sendToParent('done');
    `);

    await Promise.all([
      recoveryA.waitForMessage('ready'),
      recoveryB.waitForMessage('ready'),
    ]);
    recoveryA.send('start');
    await recoveryA.waitForMessage('done');

    const newOwner = runInternalStoreProcess(journalPath, `
      const internal = store;
      internal.withLock(() => {
        sendToParent('held');
        waitForFile(${JSON.stringify(ownerReleasePath)});
      });
    `);
    await newOwner.waitForMessage('held');
    const newOwnerLock = readFileSync(lockPath, 'utf-8');

    recoveryB.send('start');
    await recoveryB.waitForMessage('done');
    expect(readFileSync(lockPath, 'utf-8')).toBe(newOwnerLock);

    writeFileSync(ownerReleasePath, '');
    const [resultA, resultB, ownerResult] = await Promise.all([
      recoveryA.result,
      recoveryB.result,
      newOwner.result,
    ]);
    expect([resultA.exitCode, resultB.exitCode, ownerResult.exitCode]).toEqual([0, 0, 0]);
    expect(existsSync(lockPath)).toBe(false);
  }, 30_000);

  it('continues recovery after the elected recovery process stops', async () => {
    createParent();
    const lockPath = `${journalPath}.lock`;
    writeFileSync(
      lockPath,
      `${JSON.stringify({ version: 1, pid: 2147483647, token: 'stale-owner' })}\n`,
      { mode: 0o600 },
    );
    const leader = runInternalStoreProcess(journalPath, `
      const internal = store;
      const snapshot = internal.readLockSnapshot(${JSON.stringify(lockPath)});
      if (snapshot === undefined) throw new Error('stale lock snapshot is missing');
      internal.appendRecoveryElectionRecord({
        version: 1,
        kind: 'claim',
        lockKey: internal.createRecoveryLockKey(snapshot),
        pid: process.pid,
        token: 'crashed-recovery-leader',
      });
      sendToParent('claimed');
      await waitForParentMessage('stop');
    `);
    await leader.waitForMessage('claimed');
    leader.terminate();
    const stopped = await leader.result;
    expect(stopped.exitCode).toBeNull();

    expect(store.getParent('parent-1').id).toBe('parent-1');
    expect(existsSync(lockPath)).toBe(false);
    expect(readFileSync(`${lockPath}.recovery`, 'utf-8')).toContain(
      '"token":"crashed-recovery-leader"',
    );
  }, 30_000);

  it('ignores partial and malformed recovery election records', () => {
    createParent();
    const lockPath = `${journalPath}.lock`;
    writeFileSync(
      lockPath,
      `${JSON.stringify({ version: 1, pid: 2147483647, token: 'stale-owner' })}\n`,
      { mode: 0o600 },
    );
    writeFileSync(
      `${lockPath}.recovery`,
      '{"version":1,"kind":"claim"\nnot-json\n',
      { mode: 0o600 },
    );

    expect(store.getParent('parent-1').id).toBe('parent-1');
    expect(existsSync(lockPath)).toBe(false);
  });

  it.skipIf(process.platform === 'win32')(
    'rejects a symbolic-link recovery election log without touching its target',
    () => {
      createParent();
      const lockPath = `${journalPath}.lock`;
      const recoveryTarget = join(tempDir, 'outside-recovery-target');
      writeFileSync(
        lockPath,
        `${JSON.stringify({ version: 1, pid: 2147483647, token: 'stale-owner' })}\n`,
        { mode: 0o600 },
      );
      writeFileSync(recoveryTarget, 'outside\n', { mode: 0o600 });
      symlinkSync(recoveryTarget, `${lockPath}.recovery`);

      expect(() => store.getParent('parent-1')).toThrow();
      expect(readFileSync(recoveryTarget, 'utf-8')).toBe('outside\n');
      expect(existsSync(lockPath)).toBe(true);
    },
  );

  it('recovers partial and malformed locks after the bounded publication grace period', () => {
    createParent();
    const lockPath = `${journalPath}.lock`;

    writeFileSync(lockPath, '', { mode: 0o600 });
    expect(store.getParent('parent-1').id).toBe('parent-1');

    writeFileSync(lockPath, '{not-json}\n', { mode: 0o600 });
    expect(store.getParent('parent-1').id).toBe('parent-1');
    expect(existsSync(lockPath)).toBe(false);
  });

  it('never removes an old lock held by a living process', () => {
    createParent();
    const lockPath = `${journalPath}.lock`;
    const content = `${JSON.stringify({
      version: 1,
      pid: process.pid,
      token: 'live-owner',
    })}\n`;
    writeFileSync(lockPath, content, { mode: 0o600 });
    const old = new Date(Date.now() - 60_000);
    utimesSync(lockPath, old, old);

    const shortTimeoutStore = createOperationJournalStore(journalPath, { lockTimeoutMs: 300 });
    expect(() => shortTimeoutStore.getParent('parent-1')).toThrow(/timed out waiting for lock/);
    expect(readFileSync(lockPath, 'utf-8')).toBe(content);
  });

  it.skipIf(process.platform === 'win32')('rejects a symbolic-link lock without touching its target', () => {
    createParent();
    const lockTarget = join(tempDir, 'outside-lock-target');
    const lockPath = `${journalPath}.lock`;
    writeFileSync(lockTarget, 'outside\n', { mode: 0o600 });
    symlinkSync(lockTarget, lockPath);

    expect(() => store.getParent('parent-1')).toThrow();
    expect(lstatSync(lockPath).isSymbolicLink()).toBe(true);
    expect(readFileSync(lockTarget, 'utf-8')).toBe('outside\n');
  });
});
