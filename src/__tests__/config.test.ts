/**
 * Tests for config functions
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, rmSync, writeFileSync, existsSync, readFileSync, symlinkSync, lstatSync } from 'node:fs';
import { join, relative } from 'node:path';
import { tmpdir, homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import {
  getBuiltinWorkflow,
  loadAllWorkflows,
  loadWorkflow,
  listWorkflows,
  loadPersonaPromptFromPath,
  getProjectConfigDir,
  getBuiltinPersonasDir,
  getBuiltinWorkflowsDir,
  loadInputHistory,
  saveInputHistory,
  addToInputHistory,
  getInputHistoryPath,
  MAX_INPUT_HISTORY,
  // Persona session functions
  type PersonaSessionData,
  loadPersonaSessions,
  updatePersonaSession,
  getPersonaSessionsPath,
  // Worktree session functions
  getWorktreeSessionsDir,
  encodeWorktreePath,
  getWorktreeSessionPath,
  loadWorktreeSessions,
  updateWorktreeSession,
  getLanguage,
  loadProjectConfig,
  saveProjectConfig,
  isVerboseMode,
  resolveConfigValue,
  invalidateGlobalConfigCache,
  invalidateAllResolvedConfigCache,
} from '../infra/config/index.js';
import {
  getWorkflowPathTrustInfo,
  getWorkflowTrustInfo,
} from '../infra/config/loaders/workflowTrustSource.js';

let isolatedGlobalConfigDir: string;
let originalTaktConfigDirForFile: string | undefined;

describe('daemon builtin worker configuration', () => {
  it('treats empty and comment-only account config as unassigned and rejects other non-object values', async () => {
    const { readManagerGithubAccounts } = await import('../infra/config/global/managerGithubAccounts.js');
    const configPath = join(isolatedGlobalConfigDir, 'config.yaml');
    for (const content of ['', '# only a comment\n']) {
      writeFileSync(configPath, content);
      expect(await readManagerGithubAccounts(isolatedGlobalConfigDir)).toEqual({});
    }
    for (const content of ['scalar\n', '- item\n']) {
      writeFileSync(configPath, content);
      await expect(readManagerGithubAccounts(isolatedGlobalConfigDir)).rejects.toThrow('Invalid daemon configuration');
    }
  });

  it('reads a missing account configuration as unassigned and creates it on assignment', async () => {
    const { saveManagerGithubAccount, readManagerGithubAccounts } = await import('../infra/config/global/managerGithubAccounts.js');
    const { readManagerGithubAccountsSync } = await import('../infra/config/global/managerGithubAccountsSync.js');
    rmSync(join(isolatedGlobalConfigDir, 'config.yaml'));
    expect(await readManagerGithubAccounts(isolatedGlobalConfigDir)).toEqual({});
    expect(readManagerGithubAccountsSync(isolatedGlobalConfigDir)).toEqual({});
    const id = `manager-${'a'.repeat(64)}`;
    await saveManagerGithubAccount(isolatedGlobalConfigDir, id, 'account-a', new AbortController().signal);
    expect(await readManagerGithubAccounts(isolatedGlobalConfigDir)).toEqual({ [id]: 'account-a' });
    expect(readManagerGithubAccountsSync(isolatedGlobalConfigDir)).toEqual({ [id]: 'account-a' });
  });

  it('serializes account updates and removal while preserving a symlink and unrelated configuration', async () => {
    const { saveManagerGithubAccount, readManagerGithubAccounts } = await import('../infra/config/global/managerGithubAccounts.js');
    const { readManagerGithubAccountsSync } = await import('../infra/config/global/managerGithubAccountsSync.js');
    const configPath = join(isolatedGlobalConfigDir, 'config.yaml');
    const target = join(isolatedGlobalConfigDir, 'actual.yaml');
    writeFileSync(target, '# keep comment\nlanguage: ja\ndaemon:\n  builtin_worker:\n    concurrency: 2\n');
    rmSync(configPath);
    symlinkSync(target, configPath);
    const a = `manager-${'a'.repeat(64)}`; const b = `manager-${'b'.repeat(64)}`;
    const signal = new AbortController().signal;
    await Promise.all([saveManagerGithubAccount(isolatedGlobalConfigDir, a, 'account-a', signal),
      saveManagerGithubAccount(isolatedGlobalConfigDir, b, 'account-b', signal)]);
    expect(await readManagerGithubAccounts(isolatedGlobalConfigDir)).toEqual({ [a]: 'account-a', [b]: 'account-b' });
    expect(readManagerGithubAccountsSync(isolatedGlobalConfigDir)).toEqual({ [a]: 'account-a', [b]: 'account-b' });
    await saveManagerGithubAccount(isolatedGlobalConfigDir, a, null, signal);
    expect(await readManagerGithubAccounts(isolatedGlobalConfigDir)).toEqual({ [b]: 'account-b' });
    expect(lstatSync(configPath).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, 'utf8')).toContain('# keep comment');
    expect(readFileSync(target, 'utf8')).toContain('concurrency: 2');
    const previous = readFileSync(target, 'utf8');
    await expect(saveManagerGithubAccount(isolatedGlobalConfigDir, a, 'account-a', AbortSignal.abort())).rejects.toThrow();
    expect(readFileSync(target, 'utf8')).toBe(previous);
    writeFileSync(target, 'daemon: [invalid]\n');
    await expect(readManagerGithubAccounts(isolatedGlobalConfigDir)).rejects.toThrow();
    expect(() => readManagerGithubAccountsSync(isolatedGlobalConfigDir)).toThrow();
  });

  it('recovers an abandoned account lock through both synchronous and asynchronous paths', async () => {
    const { withManagerGithubAccountsLockSync } = await import('../infra/config/global/managerGithubAccountsSync.js');
    const { saveManagerGithubAccount } = await import('../infra/config/global/managerGithubAccounts.js');
    const { managerGithubConfigLockFilename } = await import('../infra/config/global/managerGithubAccountConfig.js');
    const lockPath = join(isolatedGlobalConfigDir, managerGithubConfigLockFilename);
    const staleLock = JSON.stringify({ pid: 2_147_483_647, token: 'dead-owner' });

    writeFileSync(lockPath, staleLock);
    expect(withManagerGithubAccountsLockSync(isolatedGlobalConfigDir, () => 'sync-recovered')).toBe('sync-recovered');
    expect(existsSync(lockPath)).toBe(false);

    writeFileSync(lockPath, staleLock);
    await saveManagerGithubAccount(isolatedGlobalConfigDir, `manager-${'a'.repeat(64)}`, 'account-a', new AbortController().signal);
    expect(existsSync(lockPath)).toBe(false);
  });

  it('round-trips manager GitHub usernames while preserving unrelated daemon settings', async () => {
    const { loadGlobalConfig, saveGlobalConfig } = await import('../infra/config/global/globalConfig.js');
    const { readDaemonConfiguration } = await import('../features/daemon/configuration.js');
    const accounts = { [`manager-${'a'.repeat(64)}`]: 'masanobu-naruse', [`manager-${'b'.repeat(64)}`]: 'nrslib' };
    const configPath = join(isolatedGlobalConfigDir, 'config.yaml');
    writeFileSync(configPath, `language: ja\ndaemon:\n  builtin_worker:\n    concurrency: 2\n  manager_github_accounts:\n${Object.entries(accounts).map(([id, account]) => `    ${id}: ${account}\n`).join('')}`);
    invalidateGlobalConfigCache();
    const loaded = loadGlobalConfig();
    expect(loaded).toMatchObject({ daemon: { managerGithubAccounts: accounts, builtinWorker: { concurrency: 2 } } });

    saveGlobalConfig(loaded);
    expect(await readDaemonConfiguration(configPath)).toMatchObject({ language: 'ja',
      daemon: { manager_github_accounts: accounts, builtin_worker: { concurrency: 2 } } });
    invalidateGlobalConfigCache();
    expect(loadGlobalConfig()).toMatchObject({ daemon: { managerGithubAccounts: accounts } });
  });

  it('preserves account updates when saving a stale global config snapshot', async () => {
    const { loadGlobalConfig, saveGlobalConfig } = await import('../infra/config/global/globalConfig.js');
    const { readManagerGithubAccounts, saveManagerGithubAccount } = await import('../infra/config/global/managerGithubAccounts.js');
    const configPath = join(isolatedGlobalConfigDir, 'config.yaml');
    writeFileSync(configPath, 'language: en\n');
    invalidateGlobalConfigCache();
    const stale = loadGlobalConfig();
    const id = `manager-${'c'.repeat(64)}`;
    await saveManagerGithubAccount(isolatedGlobalConfigDir, id, 'account-c', new AbortController().signal);

    expect(loadGlobalConfig().daemon?.managerGithubAccounts).toEqual({ [id]: 'account-c' });
    saveGlobalConfig(stale);

    expect(await readManagerGithubAccounts(isolatedGlobalConfigDir)).toEqual({ [id]: 'account-c' });
    expect(readFileSync(configPath, 'utf8')).toContain('language: en');
  });

  it('rejects a conflicting manager account move without running the assignment change', async () => {
    const { readManagerGithubAccounts, saveManagerGithubAccount, withManagerGithubAccountMove } =
      await import('../infra/config/global/managerGithubAccounts.js');
    const source = `manager-${'e'.repeat(64)}`;
    const target = `manager-${'f'.repeat(64)}`;
    const signal = new AbortController().signal;
    await saveManagerGithubAccount(isolatedGlobalConfigDir, source, 'account-a', signal);
    await saveManagerGithubAccount(isolatedGlobalConfigDir, target, 'account-b', signal);
    const action = vi.fn(async () => 'workspace-created');

    await expect(withManagerGithubAccountMove(isolatedGlobalConfigDir, source, target, signal, action))
      .rejects.toThrow('conflicts with the target Manager');
    expect(action).not.toHaveBeenCalled();
    expect(await readManagerGithubAccounts(isolatedGlobalConfigDir)).toEqual({ [source]: 'account-a', [target]: 'account-b' });
  });

  it('preserves both Manager assignments when publication succeeded before the action failed', async () => {
    const { readManagerGithubAccounts, saveManagerGithubAccount, withManagerGithubAccountMove } =
      await import('../infra/config/global/managerGithubAccounts.js');
    const source = `manager-${'1'.repeat(64)}`;
    const target = `manager-${'2'.repeat(64)}`;
    const signal = new AbortController().signal;
    await saveManagerGithubAccount(isolatedGlobalConfigDir, source, 'account-a', signal);
    const actionError = new Error('directory sync failed after publication');

    await expect(withManagerGithubAccountMove(isolatedGlobalConfigDir, source, target, signal,
      async () => { throw actionError; }, async () => true)).rejects.toBe(actionError);

    expect(await readManagerGithubAccounts(isolatedGlobalConfigDir)).toEqual({ [source]: 'account-a', [target]: 'account-a' });
  });

  it('preserves both Manager assignments when workspace publication cannot be verified', async () => {
    const { readManagerGithubAccounts, saveManagerGithubAccount, withManagerGithubAccountMove } =
      await import('../infra/config/global/managerGithubAccounts.js');
    const source = `manager-${'3'.repeat(64)}`;
    const target = `manager-${'4'.repeat(64)}`;
    const signal = new AbortController().signal;
    await saveManagerGithubAccount(isolatedGlobalConfigDir, source, 'account-a', signal);
    const actionError = new Error('workspace creation failed');
    const verificationError = Object.assign(new Error('permission denied'), { code: 'EACCES' });

    await expect(withManagerGithubAccountMove(isolatedGlobalConfigDir, source, target, signal,
      async () => { throw actionError; }, async () => { throw verificationError; }))
      .rejects.toMatchObject({ errors: [actionError, verificationError] });

    expect(await readManagerGithubAccounts(isolatedGlobalConfigDir)).toEqual({ [source]: 'account-a', [target]: 'account-a' });
  });

  it('serializes concurrent asynchronous lock-recovery sections', async () => {
    const { withManagerGithubAccountRecoveryGuard } = await import('../infra/config/global/managerGithubAccountsRecovery.js');
    let active = 0;
    let maximumActive = 0;
    const recover = async () => {
      active++;
      maximumActive = Math.max(maximumActive, active);
      await new Promise((resolve) => setTimeout(resolve, 20));
      active--;
    };

    await Promise.all([
      withManagerGithubAccountRecoveryGuard(isolatedGlobalConfigDir, new AbortController().signal, recover),
      withManagerGithubAccountRecoveryGuard(isolatedGlobalConfigDir, new AbortController().signal, recover),
    ]);

    expect(maximumActive).toBe(1);
  });

  it('uses the save attempt cancellation for a live recovery guard after the generic wait limit', async () => {
    const { withManagerGithubAccountRecoveryGuard } = await import('../infra/config/global/managerGithubAccountsRecovery.js');
    const { managerGithubConfigRecoveryLockFilename } = await import('../infra/config/global/managerGithubAccountConfig.js');
    const path = join(isolatedGlobalConfigDir, managerGithubConfigRecoveryLockFilename);
    const content = JSON.stringify({ pid: process.pid, token: 'live-guard' });
    writeFileSync(path, content);
    const attempt = new AbortController();
    const expired = new DOMException('I/O deadline exceeded', 'TimeoutError');
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const originalKill = process.kill.bind(process);
    const ownerCheck = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid !== process.pid || signal !== 0) return originalKill(pid, signal);
      now += 30_000;
      attempt.abort(expired);
      return true;
    });
    const recover = vi.fn(async () => undefined);
    try {
      await expect(withManagerGithubAccountRecoveryGuard(isolatedGlobalConfigDir, attempt.signal, recover,
        { useSignalDeadline: true })).rejects.toBe(expired);
      expect(recover).not.toHaveBeenCalled();
      expect(readFileSync(path, 'utf8')).toBe(content);
    } finally { ownerCheck.mockRestore(); clock.mockRestore(); }
  });

  it.each(['sync', 'async'] as const)('recovers a recovery guard left by a dead process (%s)', async (mode) => {
    const { managerGithubConfigRecoveryLockFilename } = await import('../infra/config/global/managerGithubAccountConfig.js');
    const guardPath = join(isolatedGlobalConfigDir, managerGithubConfigRecoveryLockFilename);
    const stalePid = 999_999;
    const kill = process.kill.bind(process);
    const ownerCheck = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid === stalePid && signal === 0) throw Object.assign(new Error('Dead fixture process'), { code: 'ESRCH' });
      return kill(pid, signal);
    });
    try {
      writeFileSync(guardPath, JSON.stringify({ pid: stalePid, token: 'abandoned-guard' }));

      const result = mode === 'sync'
        ? (await import('../infra/config/global/managerGithubAccountsRecoverySync.js'))
          .withManagerGithubAccountRecoveryGuardSync(isolatedGlobalConfigDir, () => 'sync-recovered')
        : await (await import('../infra/config/global/managerGithubAccountsRecovery.js'))
          .withManagerGithubAccountRecoveryGuard(isolatedGlobalConfigDir, new AbortController().signal,
            async () => 'async-recovered');

      expect(result).toBe(`${mode}-recovered`);
      expect(existsSync(guardPath)).toBe(false);
      expect(ownerCheck).toHaveBeenCalledWith(stalePid, 0);
    } finally { ownerCheck.mockRestore(); }
  });

  it('rejects account updates that would exceed the config capacity without changing the file', async () => {
    const { saveManagerGithubAccount } = await import('../infra/config/global/managerGithubAccounts.js');
    const { maxManagerGithubConfigBytes } = await import('../infra/config/global/managerGithubAccountConfig.js');
    const configPath = join(isolatedGlobalConfigDir, 'config.yaml');
    const prefix = 'language: en\n#';
    const content = prefix + 'x'.repeat(maxManagerGithubConfigBytes - Buffer.byteLength(prefix, 'utf8') - 1) + '\n';
    writeFileSync(configPath, content);
    const id = `manager-${'d'.repeat(64)}`;

    await expect(saveManagerGithubAccount(isolatedGlobalConfigDir, id, 'account-d', new AbortController().signal))
      .rejects.toThrow('Daemon configuration exceeds capacity');
    expect(readFileSync(configPath, 'utf8')).toBe(content);
  });

  it('rejects global config saves whose serialized contents exceed capacity without changing the file', async () => {
    const { loadGlobalConfig, saveGlobalConfig } = await import('../infra/config/global/globalConfig.js');
    const { maxManagerGithubConfigBytes } = await import('../infra/config/global/managerGithubAccountConfig.js');
    const configPath = join(isolatedGlobalConfigDir, 'config.yaml');
    const prefix = 'language: en\nmodel: ';
    const content = prefix + 'a'.repeat(maxManagerGithubConfigBytes - Buffer.byteLength(`${prefix}\n`, 'utf8') - 8) + '\n';
    writeFileSync(configPath, content);
    invalidateGlobalConfigCache();
    const loaded = loadGlobalConfig();

    expect(() => saveGlobalConfig({ ...loaded, telemetry: { routingDecisions: true } }))
      .toThrow('Daemon configuration exceeds capacity');
    expect(readFileSync(configPath, 'utf8')).toBe(content);
  });

  it.each([0, 3])('loads, saves and reloads builtin concurrency %s through both configuration readers', async (concurrency) => {
    const { loadGlobalConfig, saveGlobalConfig } = await import('../infra/config/global/globalConfig.js');
    const { readDaemonConfiguration } = await import('../features/daemon/configuration.js');
    const configPath = join(isolatedGlobalConfigDir, 'config.yaml');
    writeFileSync(configPath, `language: en\ndaemon:\n  builtin_worker:\n    concurrency: ${concurrency}\n`);
    invalidateGlobalConfigCache();

    const loaded = loadGlobalConfig();
    expect(loaded).toHaveProperty('daemon.builtinWorker.concurrency', concurrency);
    expect(await readDaemonConfiguration(configPath)).toHaveProperty('daemon.builtin_worker.concurrency', concurrency);

    saveGlobalConfig(loaded);
    invalidateGlobalConfigCache();
    expect(loadGlobalConfig()).toHaveProperty('daemon.builtinWorker.concurrency', concurrency);
    expect(await readDaemonConfiguration(configPath)).toHaveProperty('daemon.builtin_worker.concurrency', concurrency);
  });

  it('preserves omitted builtin concurrency through a save and reload', async () => {
    const { loadGlobalConfig, saveGlobalConfig } = await import('../infra/config/global/globalConfig.js');
    const { readDaemonConfiguration } = await import('../features/daemon/configuration.js');
    const configPath = join(isolatedGlobalConfigDir, 'config.yaml');
    const loaded = loadGlobalConfig();
    expect(loaded).not.toHaveProperty('daemon.builtinWorker.concurrency');
    saveGlobalConfig(loaded);
    invalidateGlobalConfigCache();
    expect(loadGlobalConfig()).not.toHaveProperty('daemon.builtinWorker.concurrency');
    expect(await readDaemonConfiguration(configPath)).not.toHaveProperty('daemon.builtin_worker.concurrency');
  });

  it.each([-1, 0.5])('rejects invalid builtin concurrency %s at the asynchronous daemon reader', async (concurrency) => {
    const { readDaemonConfiguration } = await import('../features/daemon/configuration.js');
    const configPath = join(isolatedGlobalConfigDir, 'config.yaml');
    writeFileSync(configPath, `daemon:\n  builtin_worker:\n    concurrency: ${concurrency}\n`);
    await expect(readDaemonConfiguration(configPath)).rejects.toThrow();
  });
});

describe('daemon remote worker configuration', () => {
  it('atomically saves through a symlink without replacing it', async () => {
    const { loadGlobalConfig, saveGlobalConfig } = await import('../infra/config/global/globalConfig.js');
    const configPath = join(isolatedGlobalConfigDir, 'config.yaml');
    const target = join(isolatedGlobalConfigDir, 'linked-config.yaml');
    writeFileSync(target, 'language: en\n');
    rmSync(configPath);
    symlinkSync(target, configPath);
    invalidateGlobalConfigCache();

    saveGlobalConfig(loadGlobalConfig());

    expect(lstatSync(configPath).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, 'utf8')).toContain('language: en');
  });

  it('preserves the remote listener and builtin capacity through both configuration readers and a save', async () => {
    const { loadGlobalConfig, saveGlobalConfig } = await import('../infra/config/global/globalConfig.js');
    const { readDaemonConfiguration } = await import('../features/daemon/configuration.js');
    const configPath = join(isolatedGlobalConfigDir, 'config.yaml');
    writeFileSync(configPath, 'language: en\ndaemon:\n  builtin_worker:\n    concurrency: 0\n  remote_worker:\n    host: 127.0.0.1\n    port: 43210\n');
    invalidateGlobalConfigCache();

    const loaded = loadGlobalConfig();
    expect(loaded).toHaveProperty('daemon.builtinWorker.concurrency', 0);
    expect(loaded).toHaveProperty('daemon.remoteWorker', { host: '127.0.0.1', port: 43210 });
    expect(await readDaemonConfiguration(configPath)).toHaveProperty('daemon.remote_worker', {
      host: '127.0.0.1', port: 43210,
    });

    saveGlobalConfig(loaded);
    invalidateGlobalConfigCache();
    expect(loadGlobalConfig()).toHaveProperty('daemon.remoteWorker', { host: '127.0.0.1', port: 43210 });
    const saved = await readDaemonConfiguration(configPath);
    expect(saved).toHaveProperty('daemon.remote_worker', { host: '127.0.0.1', port: 43210 });
    expect(saved).toHaveProperty('daemon.builtin_worker.concurrency', 0);
  });

  it('preserves repositories excluded from remote workers through a save', async () => {
    const { loadGlobalConfig, saveGlobalConfig } = await import('../infra/config/global/globalConfig.js');
    const { readDaemonConfiguration } = await import('../features/daemon/configuration.js');
    const configPath = join(isolatedGlobalConfigDir, 'config.yaml');
    writeFileSync(configPath, 'language: en\ndaemon:\n  remote_worker:\n    host: 127.0.0.1\n    port: 43210\n    credentials:\n      git: ${GIT_TOKEN}\n    exclude_repositories:\n      - example-org/*\n      - example-user/app\n');
    invalidateGlobalConfigCache();

    const loaded = loadGlobalConfig();
    expect(loaded.daemon?.remoteWorker?.excludeRepositories).toEqual(['example-org/*', 'example-user/app']);
    saveGlobalConfig(loaded);
    expect(await readDaemonConfiguration(configPath)).toHaveProperty('daemon.remote_worker', {
      host: '127.0.0.1', port: 43210, credentials: { git: '${GIT_TOKEN}' },
      exclude_repositories: ['example-org/*', 'example-user/app'],
    });
  });

  it.each(['example-org', '*', '*/app', 'example-org/app*', 'https://github.com/example-org/app', 'example-org/app.git',
    './example-org/app', '../*', 'example-org/./app', 'example-org/..'])(
    'rejects %s as a repository excluded from remote workers', async (pattern) => {
      const { loadGlobalConfig } = await import('../infra/config/global/globalConfig.js');
      writeFileSync(join(isolatedGlobalConfigDir, 'config.yaml'),
        `language: en\ndaemon:\n  remote_worker:\n    host: 127.0.0.1\n    port: 43210\n    exclude_repositories:\n      - '${pattern}'\n`);
      invalidateGlobalConfigCache();
      expect(() => loadGlobalConfig()).toThrow(/exclude_repositories/);
    });

  it('keeps the remote listener absent when no remote worker configuration was supplied', async () => {
    const { loadGlobalConfig, saveGlobalConfig } = await import('../infra/config/global/globalConfig.js');
    const { readDaemonConfiguration } = await import('../features/daemon/configuration.js');
    const configPath = join(isolatedGlobalConfigDir, 'config.yaml');
    const loaded = loadGlobalConfig();
    expect(loaded).not.toHaveProperty('daemon.remoteWorker');
    saveGlobalConfig(loaded);
    invalidateGlobalConfigCache();
    expect(loadGlobalConfig()).not.toHaveProperty('daemon.remoteWorker');
    expect(await readDaemonConfiguration(configPath)).not.toHaveProperty('daemon.remote_worker');
  });
});

function disableBuiltinWorkflowsForFixtureTests(): void {
  writeFileSync(
    join(isolatedGlobalConfigDir, 'config.yaml'),
    'language: en\nenable_builtin_workflows: false\n',
    'utf-8',
  );
  invalidateGlobalConfigCache();
  invalidateAllResolvedConfigCache();
}

beforeEach(() => {
  originalTaktConfigDirForFile = process.env.TAKT_CONFIG_DIR;
  isolatedGlobalConfigDir = join(tmpdir(), `takt-config-test-global-${randomUUID()}`);
  mkdirSync(isolatedGlobalConfigDir, { recursive: true });
  process.env.TAKT_CONFIG_DIR = isolatedGlobalConfigDir;
  writeFileSync(join(isolatedGlobalConfigDir, 'config.yaml'), 'language: en\n', 'utf-8');
  invalidateGlobalConfigCache();
});

afterEach(() => {
  if (originalTaktConfigDirForFile === undefined) {
    delete process.env.TAKT_CONFIG_DIR;
  } else {
    process.env.TAKT_CONFIG_DIR = originalTaktConfigDirForFile;
  }
  invalidateGlobalConfigCache();
  if (existsSync(isolatedGlobalConfigDir)) {
    rmSync(isolatedGlobalConfigDir, { recursive: true, force: true });
  }
});

describe('getBuiltinWorkflow', () => {
  it('should preserve builtin trust for privileged builtin workflows inside the repo tree', () => {
    const workflow = getBuiltinWorkflow('auto-improvement-loop', process.cwd());

    expect(workflow).not.toBeNull();
    expect(getWorkflowTrustInfo(workflow!, process.cwd())).toMatchObject({
      source: 'builtin',
      isProjectTrustRoot: false,
      isProjectWorkflowRoot: false,
    });
  });

  it('should return null for non-existent workflow names', () => {
    expect(getBuiltinWorkflow('nonexistent-workflow', process.cwd())).toBeNull();
    expect(getBuiltinWorkflow('unknown', process.cwd())).toBeNull();
    expect(getBuiltinWorkflow('', process.cwd())).toBeNull();
  });

  it('should reject builtin workflow names that traverse outside the builtin directory', () => {
    const projectDir = join(tmpdir(), `takt-config-project-${randomUUID()}`);
    const maliciousWorkflowPath = join(projectDir, '.takt', 'workflows', 'evil.yaml');

    try {
      mkdirSync(join(projectDir, '.takt', 'workflows'), { recursive: true });
      writeFileSync(maliciousWorkflowPath, `name: evil
max_steps: 10
initial_step: exploit
steps:
  - name: exploit
    kind: system
    command: echo exploit
    rules:
      - condition: done
        next: COMPLETE
`, 'utf-8');

      const traversalName = relative(
        getBuiltinWorkflowsDir('en'),
        maliciousWorkflowPath,
      ).replace(/\.ya?ml$/, '');

      expect(getBuiltinWorkflow(traversalName, projectDir)).toBeNull();
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('should not treat non-language builtin subtrees as builtin trust roots', () => {
    const trustInfo = getWorkflowPathTrustInfo(
      join(process.cwd(), 'builtins', 'project', 'workflows', 'not-a-builtin.yaml'),
      process.cwd(),
    );

    expect(trustInfo.source).not.toBe('builtin');
  });
});

describe('loadAllWorkflows', () => {
  let testDir: string;

  beforeEach(() => {
    disableBuiltinWorkflowsForFixtureTests();
    testDir = join(tmpdir(), `takt-test-${randomUUID()}`);
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  it('should load project-local workflows when cwd is provided', () => {
    const workflowsDir = join(testDir, '.takt', 'workflows');
    mkdirSync(workflowsDir, { recursive: true });

    const sampleWorkflow = `
name: test-workflow
description: Test workflow
max_steps: 10
steps:
  - name: step1
    persona: coder
    instruction: "{task}"
    rules:
      - condition: Task completed
        next: COMPLETE
`;
    writeFileSync(join(workflowsDir, 'test.yaml'), sampleWorkflow);

    const workflows = loadAllWorkflows(testDir);

    expect(workflows.has('test')).toBe(true);
  });
});

describe('loadWorkflow workflow_overrides.personas integration', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(tmpdir(), `takt-test-${randomUUID()}`);
    mkdirSync(join(testDir, '.takt', 'workflows'), { recursive: true });
  });

  afterEach(() => {
    invalidateGlobalConfigCache();
    invalidateAllResolvedConfigCache();
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  it('should apply persona quality gates from global then project configs', () => {
    writeFileSync(
      join(isolatedGlobalConfigDir, 'config.yaml'),
      [
        'language: en',
        'workflow_overrides:',
        '  personas:',
        '    coder:',
        '      quality_gates:',
        '        - "Global persona gate"',
      ].join('\n'),
      'utf-8',
    );
    writeFileSync(
      join(testDir, '.takt', 'config.yaml'),
      [
        'workflow_overrides:',
        '  personas:',
        '    coder:',
        '      quality_gates:',
        '        - "Project persona gate"',
      ].join('\n'),
      'utf-8',
    );
    writeFileSync(
      join(testDir, '.takt', 'workflows', 'persona-gates.yaml'),
      [
        'name: persona-gates',
        'description: Persona quality gates integration test',
        'max_steps: 3',
        'initial_step: implement',
        'steps:',
        '  - name: implement',
        '    persona: coder',
        '    edit: true',
        '    quality_gates:',
        '      - "YAML gate"',
        '    rules:',
        '      - condition: Done',
        '        next: COMPLETE',
        '    instruction: "{task}"',
      ].join('\n'),
      'utf-8',
    );
    invalidateGlobalConfigCache();
    invalidateAllResolvedConfigCache();

    const workflow = loadWorkflow('persona-gates', testDir);

    const step = workflow?.steps.find((currentStep) => currentStep.name === 'implement');
    expect(step?.qualityGates).toEqual([
      'Global persona gate',
      'Project persona gate',
      'YAML gate',
    ]);
  });

  it('should apply persona quality gates when step persona uses personas section alias key', () => {
    writeFileSync(
      join(isolatedGlobalConfigDir, 'config.yaml'),
      [
        'language: en',
        'workflow_overrides:',
        '  personas:',
        '    coder:',
        '      quality_gates:',
        '        - "Alias key gate"',
      ].join('\n'),
      'utf-8',
    );
    mkdirSync(join(testDir, '.takt', 'workflows', 'personas'), { recursive: true });
    writeFileSync(join(testDir, '.takt', 'workflows', 'personas', 'implementer.md'), 'Implementer persona', 'utf-8');
    writeFileSync(
      join(testDir, '.takt', 'workflows', 'persona-alias-key.yaml'),
      [
        'name: persona-alias-key',
        'description: personas alias key should drive override matching',
        'max_steps: 3',
        'initial_step: implement',
        'personas:',
        '  coder: ./personas/implementer.md',
        'steps:',
        '  - name: implement',
        '    persona: coder',
        '    quality_gates:',
        '      - "YAML gate"',
        '    rules:',
        '      - condition: Done',
        '        next: COMPLETE',
        '    instruction: "{task}"',
      ].join('\n'),
      'utf-8',
    );
    invalidateGlobalConfigCache();
    invalidateAllResolvedConfigCache();

    const workflow = loadWorkflow('persona-alias-key', testDir);

    const step = workflow?.steps.find((currentStep) => currentStep.name === 'implement');
    expect(step?.qualityGates).toEqual(['Alias key gate', 'YAML gate']);
  });

  it('should apply persona quality gates for path personas using basename key', () => {
    writeFileSync(
      join(isolatedGlobalConfigDir, 'config.yaml'),
      [
        'language: en',
        'workflow_overrides:',
        '  personas:',
        '    implementer:',
        '      quality_gates:',
        '        - "Path basename gate"',
      ].join('\n'),
      'utf-8',
    );
    mkdirSync(join(testDir, '.takt', 'workflows', 'personas'), { recursive: true });
    writeFileSync(join(testDir, '.takt', 'workflows', 'personas', 'implementer.md'), 'Implementer persona', 'utf-8');
    writeFileSync(
      join(testDir, '.takt', 'workflows', 'persona-path-key.yaml'),
      [
        'name: persona-path-key',
        'description: path personas should match overrides by basename',
        'max_steps: 3',
        'initial_step: implement',
        'steps:',
        '  - name: implement',
        '    persona: ./personas/implementer.md',
        '    quality_gates:',
        '      - "YAML gate"',
        '    rules:',
        '      - condition: Done',
        '        next: COMPLETE',
        '    instruction: "{task}"',
      ].join('\n'),
      'utf-8',
    );
    invalidateGlobalConfigCache();
    invalidateAllResolvedConfigCache();

    const workflow = loadWorkflow('persona-path-key', testDir);

    const step = workflow?.steps.find((currentStep) => currentStep.name === 'implement');
    expect(step?.qualityGates).toEqual(['Path basename gate', 'YAML gate']);
  });

  it('should not apply persona quality gates when persona does not match', () => {
    writeFileSync(
      join(isolatedGlobalConfigDir, 'config.yaml'),
      [
        'language: en',
        'workflow_overrides:',
        '  personas:',
        '    reviewer:',
        '      quality_gates:',
        '        - "Reviewer gate"',
      ].join('\n'),
      'utf-8',
    );
    writeFileSync(
      join(testDir, '.takt', 'workflows', 'persona-mismatch.yaml'),
      [
        'name: persona-mismatch',
        'description: Persona mismatch integration test',
        'max_steps: 3',
        'initial_step: implement',
        'steps:',
        '  - name: implement',
        '    persona: coder',
        '    quality_gates:',
        '      - "YAML gate"',
        '    rules:',
        '      - condition: Done',
        '        next: COMPLETE',
        '    instruction: "{task}"',
      ].join('\n'),
      'utf-8',
    );
    invalidateGlobalConfigCache();
    invalidateAllResolvedConfigCache();

    const workflow = loadWorkflow('persona-mismatch', testDir);

    const step = workflow?.steps.find((currentStep) => currentStep.name === 'implement');
    expect(step?.qualityGates).toEqual(['YAML gate']);
  });

  it('should not apply persona quality gates when step has no persona', () => {
    writeFileSync(
      join(isolatedGlobalConfigDir, 'config.yaml'),
      [
        'language: en',
        'workflow_overrides:',
        '  personas:',
        '    reviewer:',
        '      quality_gates:',
        '        - "Reviewer gate"',
      ].join('\n'),
      'utf-8',
    );
    writeFileSync(
      join(testDir, '.takt', 'workflows', 'no-persona-reviewer.yaml'),
      [
        'name: no-persona-reviewer',
        'description: No persona step should not match persona overrides',
        'max_steps: 3',
        'initial_step: reviewer',
        'steps:',
        '  - name: reviewer',
        '    quality_gates:',
        '      - "YAML gate"',
        '    rules:',
        '      - condition: Done',
        '        next: COMPLETE',
        '    instruction: "{task}"',
      ].join('\n'),
      'utf-8',
    );
    invalidateGlobalConfigCache();
    invalidateAllResolvedConfigCache();

    const workflow = loadWorkflow('no-persona-reviewer', testDir);

    const step = workflow?.steps.find((currentStep) => currentStep.name === 'reviewer');
    expect(step?.qualityGates).toEqual(['YAML gate']);
  });

  it('should not apply persona quality gates from persona_name without persona', () => {
    writeFileSync(
      join(isolatedGlobalConfigDir, 'config.yaml'),
      [
        'language: en',
        'workflow_overrides:',
        '  personas:',
        '    reviewer:',
        '      quality_gates:',
        '        - "Reviewer gate"',
      ].join('\n'),
      'utf-8',
    );
    writeFileSync(
      join(testDir, '.takt', 'workflows', 'persona-name-only.yaml'),
      [
        'name: persona-name-only',
        'description: persona_name should be display-only for persona overrides',
        'max_steps: 3',
        'initial_step: review',
        'steps:',
        '  - name: review',
        '    persona_name: reviewer',
        '    quality_gates:',
        '      - "YAML gate"',
        '    rules:',
        '      - condition: Done',
        '        next: COMPLETE',
        '    instruction: "{task}"',
      ].join('\n'),
      'utf-8',
    );
    invalidateGlobalConfigCache();
    invalidateAllResolvedConfigCache();

    const workflow = loadWorkflow('persona-name-only', testDir);

    const step = workflow?.steps.find((currentStep) => currentStep.name === 'review');
    expect(step?.qualityGates).toEqual(['YAML gate']);
  });

  it('should throw when step persona is an empty string', () => {
    writeFileSync(
      join(testDir, '.takt', 'workflows', 'empty-persona.yaml'),
      [
        'name: empty-persona',
        'description: Empty persona should fail fast',
        'max_steps: 3',
        'initial_step: implement',
        'steps:',
        '  - name: implement',
        '    persona: "   "',
        '    rules:',
        '      - condition: Done',
        '        next: COMPLETE',
        '    instruction: "{task}"',
      ].join('\n'),
      'utf-8',
    );
    invalidateGlobalConfigCache();
    invalidateAllResolvedConfigCache();

    expect(() => loadWorkflow('empty-persona', testDir)).toThrow('Step "implement" has an empty persona value');
  });

  it('should throw when step persona_name is an empty string', () => {
    writeFileSync(
      join(testDir, '.takt', 'workflows', 'empty-persona-name.yaml'),
      [
        'name: empty-persona-name',
        'description: Empty persona_name should fail fast',
        'max_steps: 3',
        'initial_step: implement',
        'steps:',
        '  - name: implement',
        '    persona: coder',
        '    persona_name: "   "',
        '    rules:',
        '      - condition: Done',
        '        next: COMPLETE',
        '    instruction: "{task}"',
      ].join('\n'),
      'utf-8',
    );
    invalidateGlobalConfigCache();
    invalidateAllResolvedConfigCache();

    expect(() => loadWorkflow('empty-persona-name', testDir)).toThrow('Step "implement" has an empty persona_name value');
  });
});

describe('listWorkflows', () => {
  let testDir: string;

  beforeEach(() => {
    disableBuiltinWorkflowsForFixtureTests();
    testDir = join(tmpdir(), `takt-test-${randomUUID()}`);
    const workflowsDir = join(testDir, '.takt', 'workflows');
    mkdirSync(workflowsDir, { recursive: true });
    const workflow = [
      'name: test-workflow',
      'max_steps: 1',
      'steps:',
      '  - name: implement',
      '    instruction: "{task}"',
    ].join('\n');
    writeFileSync(join(workflowsDir, 'zeta.yaml'), workflow, 'utf-8');
    writeFileSync(join(workflowsDir, 'alpha.yaml'), workflow, 'utf-8');
  });

  afterEach(() => {
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  it('should include project workflows', () => {
    const workflows = listWorkflows(testDir);
    expect(workflows).toContain('alpha');
    expect(workflows).toContain('zeta');
  });

  it('should return sorted list', () => {
    const workflows = listWorkflows(testDir);
    const sorted = [...workflows].sort();
    expect(workflows).toEqual(sorted);
  });
});

describe('loadPersonaPromptFromPath (builtin paths)', () => {
  it('should load persona prompt from builtin resources path', () => {
    const lang = getLanguage();
    const builtinPersonasDir = getBuiltinPersonasDir(lang);
    const personaPath = join(builtinPersonasDir, 'coder.md');

    if (existsSync(personaPath)) {
      const prompt = loadPersonaPromptFromPath(personaPath, process.cwd());
      expect(prompt).toBeTruthy();
      expect(typeof prompt).toBe('string');
    }
  });

  it('should reject persona prompt paths outside allowed roots', () => {
    expect(() => loadPersonaPromptFromPath('/tmp/not-allowed-persona.md', process.cwd())).toThrow(/not allowed/i);
  });
});

describe('loadProjectConfig provider_options', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(tmpdir(), `takt-test-${randomUUID()}`);
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  it('should normalize provider_options into providerOptions (camelCase)', () => {
    const projectConfigDir = getProjectConfigDir(testDir);
    mkdirSync(projectConfigDir, { recursive: true });
    writeFileSync(join(projectConfigDir, 'config.yaml'), [
      'provider_options:',
      '  codex:',
      '    network_access: true',
      '  claude:',
      '    sandbox:',
      '      allow_unsandboxed_commands: true',
    ].join('\n'));

    const config = loadProjectConfig(testDir);

    expect(config.providerOptions).toEqual({
      codex: { networkAccess: true },
      claude: { sandbox: { allowUnsandboxedCommands: true } },
    });
  });

  it('should apply TAKT_PROVIDER_OPTIONS_* env overrides for project config', () => {
    const original = process.env.TAKT_PROVIDER_OPTIONS_CODEX_NETWORK_ACCESS;
    process.env.TAKT_PROVIDER_OPTIONS_CODEX_NETWORK_ACCESS = 'false';

    const config = loadProjectConfig(testDir);
    expect(config.providerOptions).toEqual({
      codex: { networkAccess: false },
    });

    if (original === undefined) {
      delete process.env.TAKT_PROVIDER_OPTIONS_CODEX_NETWORK_ACCESS;
    } else {
      process.env.TAKT_PROVIDER_OPTIONS_CODEX_NETWORK_ACCESS = original;
    }
  });

  it('should throw when provider block uses claude with network_access', () => {
    const projectConfigDir = getProjectConfigDir(testDir);
    mkdirSync(projectConfigDir, { recursive: true });
    writeFileSync(join(projectConfigDir, 'config.yaml'), [
      'provider:',
      '  type: claude',
      '  network_access: true',
    ].join('\n'));

    expect(() => loadProjectConfig(testDir)).toThrow(/network_access/);
  });

  it('should normalize project provider block into provider/model/providerOptions', () => {
    const projectConfigDir = getProjectConfigDir(testDir);
    mkdirSync(projectConfigDir, { recursive: true });
    writeFileSync(join(projectConfigDir, 'config.yaml'), [
      'provider:',
      '  type: codex',
      '  model: gpt-5.3',
      '  network_access: false',
    ].join('\n'));

    const config = loadProjectConfig(testDir);

    expect(config.provider).toBe('codex');
    expect(config.model).toBe('gpt-5.3');
    expect(config.providerOptions).toEqual({
      codex: { networkAccess: false },
    });
  });

  it('should allow claude sandbox in project provider block and normalize providerOptions', () => {
    const projectConfigDir = getProjectConfigDir(testDir);
    mkdirSync(projectConfigDir, { recursive: true });
    writeFileSync(join(projectConfigDir, 'config.yaml'), [
      'provider:',
      '  type: claude',
      '  model: sonnet',
      '  sandbox:',
      '    allow_unsandboxed_commands: true',
      '    excluded_commands:',
      '      - ./gradlew',
    ].join('\n'));

    const config = loadProjectConfig(testDir);

    expect(config.provider).toBe('claude');
    expect(config.model).toBe('sonnet');
    expect(config.providerOptions).toEqual({
      claude: {
        sandbox: {
          allowUnsandboxedCommands: true,
          excludedCommands: ['./gradlew'],
        },
      },
    });
  });

  it('should throw when provider block uses codex with sandbox', () => {
    const projectConfigDir = getProjectConfigDir(testDir);
    mkdirSync(projectConfigDir, { recursive: true });
    writeFileSync(join(projectConfigDir, 'config.yaml'), [
      'provider:',
      '  type: codex',
      '  sandbox:',
      '    allow_unsandboxed_commands: true',
    ].join('\n'));

    expect(() => loadProjectConfig(testDir)).toThrow(/sandbox/);
  });

  it('should throw when provider block contains unknown fields', () => {
    const projectConfigDir = getProjectConfigDir(testDir);
    mkdirSync(projectConfigDir, { recursive: true });
    writeFileSync(join(projectConfigDir, 'config.yaml'), [
      'provider:',
      '  type: codex',
      '  unknown_option: true',
    ].join('\n'));

    expect(() => loadProjectConfig(testDir)).toThrow(/Configuration error: invalid provider/);
  });

  it('should throw when project provider has unsupported type', () => {
    const projectConfigDir = getProjectConfigDir(testDir);
    mkdirSync(projectConfigDir, { recursive: true });
    writeFileSync(join(projectConfigDir, 'config.yaml'), [
      'provider: invalid-provider',
    ].join('\n'));

    expect(() => loadProjectConfig(testDir)).toThrow(/provider/);
  });
});

describe('analytics config resolution', () => {
  let testDir: string;
  let originalTaktConfigDir: string | undefined;
  let originalAnalyticsEnabled: string | undefined;
  let originalAnalyticsEventsPath: string | undefined;
  let originalAnalyticsRetentionDays: string | undefined;

  beforeEach(() => {
    testDir = join(tmpdir(), `takt-test-${randomUUID()}`);
    mkdirSync(testDir, { recursive: true });
    originalTaktConfigDir = process.env.TAKT_CONFIG_DIR;
    originalAnalyticsEnabled = process.env.TAKT_ANALYTICS_ENABLED;
    originalAnalyticsEventsPath = process.env.TAKT_ANALYTICS_EVENTS_PATH;
    originalAnalyticsRetentionDays = process.env.TAKT_ANALYTICS_RETENTION_DAYS;
    process.env.TAKT_CONFIG_DIR = join(testDir, 'global-takt');
    delete process.env.TAKT_ANALYTICS_ENABLED;
    delete process.env.TAKT_ANALYTICS_EVENTS_PATH;
    delete process.env.TAKT_ANALYTICS_RETENTION_DAYS;
    invalidateGlobalConfigCache();
  });

  afterEach(() => {
    if (originalTaktConfigDir === undefined) {
      delete process.env.TAKT_CONFIG_DIR;
    } else {
      process.env.TAKT_CONFIG_DIR = originalTaktConfigDir;
    }
    if (originalAnalyticsEnabled === undefined) {
      delete process.env.TAKT_ANALYTICS_ENABLED;
    } else {
      process.env.TAKT_ANALYTICS_ENABLED = originalAnalyticsEnabled;
    }
    if (originalAnalyticsEventsPath === undefined) {
      delete process.env.TAKT_ANALYTICS_EVENTS_PATH;
    } else {
      process.env.TAKT_ANALYTICS_EVENTS_PATH = originalAnalyticsEventsPath;
    }
    if (originalAnalyticsRetentionDays === undefined) {
      delete process.env.TAKT_ANALYTICS_RETENTION_DAYS;
    } else {
      process.env.TAKT_ANALYTICS_RETENTION_DAYS = originalAnalyticsRetentionDays;
    }
    invalidateGlobalConfigCache();

    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  it('should normalize project analytics config from snake_case', () => {
    const projectConfigDir = getProjectConfigDir(testDir);
    mkdirSync(projectConfigDir, { recursive: true });
    writeFileSync(join(projectConfigDir, 'config.yaml'), [
      'analytics:',
      '  enabled: false',
      '  events_path: .takt/project-analytics/events',
      '  retention_days: 7',
    ].join('\n'));

    const config = loadProjectConfig(testDir);

    expect(config.analytics).toEqual({
      enabled: false,
      eventsPath: '.takt/project-analytics/events',
      retentionDays: 7,
    });
  });

  it('should apply TAKT_ANALYTICS_* env overrides for project config', () => {
    process.env.TAKT_ANALYTICS_ENABLED = 'true';
    process.env.TAKT_ANALYTICS_EVENTS_PATH = '/tmp/project-analytics';
    process.env.TAKT_ANALYTICS_RETENTION_DAYS = '5';

    const config = loadProjectConfig(testDir);
    expect(config.analytics).toEqual({
      enabled: true,
      eventsPath: '/tmp/project-analytics',
      retentionDays: 5,
    });
  });

  it('should merge analytics as project > global in resolveConfigValue', () => {
    const globalConfigDir = process.env.TAKT_CONFIG_DIR!;
    mkdirSync(globalConfigDir, { recursive: true });
    writeFileSync(join(globalConfigDir, 'config.yaml'), [
      'language: ja',
      'analytics:',
      '  enabled: true',
      '  events_path: /tmp/global-analytics',
      '  retention_days: 30',
    ].join('\n'));

    const projectConfigDir = getProjectConfigDir(testDir);
    mkdirSync(projectConfigDir, { recursive: true });
    writeFileSync(join(projectConfigDir, 'config.yaml'), [
      'analytics:',
      '  events_path: /tmp/project-analytics',
      '  retention_days: 14',
    ].join('\n'));

    const analytics = resolveConfigValue(testDir, 'analytics');
    expect(analytics).toEqual({
      enabled: true,
      eventsPath: '/tmp/project-analytics',
      retentionDays: 14,
    });
  });

  it('should resolve language as project > global in resolveConfigValue', () => {
    const globalConfigDir = process.env.TAKT_CONFIG_DIR!;
    mkdirSync(globalConfigDir, { recursive: true });
    writeFileSync(join(globalConfigDir, 'config.yaml'), 'language: en\n');

    const projectConfigDir = getProjectConfigDir(testDir);
    mkdirSync(projectConfigDir, { recursive: true });
    writeFileSync(join(projectConfigDir, 'config.yaml'), 'language: ja\n');

    expect(resolveConfigValue(testDir, 'language')).toBe('ja');
  });

  it('should expand "~/" in global analytics.events_path when resolved', () => {
    const globalConfigDir = process.env.TAKT_CONFIG_DIR!;
    mkdirSync(globalConfigDir, { recursive: true });
    writeFileSync(join(globalConfigDir, 'config.yaml'), [
      'language: ja',
      'analytics:',
      '  enabled: true',
      '  events_path: ~/.takt/global-analytics',
      '  retention_days: 30',
    ].join('\n'));

    const analytics = resolveConfigValue(testDir, 'analytics');

    expect(analytics).toEqual({
      enabled: true,
      eventsPath: join(homedir(), '.takt/global-analytics'),
      retentionDays: 30,
    });
  });

  it('should expand "~/" in project analytics.events_path and keep project precedence', () => {
    const globalConfigDir = process.env.TAKT_CONFIG_DIR!;
    mkdirSync(globalConfigDir, { recursive: true });
    writeFileSync(join(globalConfigDir, 'config.yaml'), [
      'language: ja',
      'analytics:',
      '  enabled: true',
      '  events_path: ~/.takt/global-analytics',
      '  retention_days: 30',
    ].join('\n'));

    const projectConfigDir = getProjectConfigDir(testDir);
    mkdirSync(projectConfigDir, { recursive: true });
    writeFileSync(join(projectConfigDir, 'config.yaml'), [
      'analytics:',
      '  events_path: ~/.takt/project-analytics',
      '  retention_days: 14',
    ].join('\n'));

    const analytics = resolveConfigValue(testDir, 'analytics');

    expect(analytics).toEqual({
      enabled: true,
      eventsPath: join(homedir(), '.takt/project-analytics'),
      retentionDays: 14,
    });
  });
});

describe('isVerboseMode', () => {
  let testDir: string;
  let originalTaktConfigDir: string | undefined;
  let originalTaktLoggingDebug: string | undefined;
  let originalTaktLoggingTrace: string | undefined;

  beforeEach(() => {
    testDir = join(tmpdir(), `takt-test-${randomUUID()}`);
    mkdirSync(testDir, { recursive: true });
    originalTaktConfigDir = process.env.TAKT_CONFIG_DIR;
    originalTaktLoggingDebug = process.env.TAKT_LOGGING_DEBUG;
    originalTaktLoggingTrace = process.env.TAKT_LOGGING_TRACE;
    process.env.TAKT_CONFIG_DIR = join(testDir, 'global-takt');
    delete process.env.TAKT_LOGGING_DEBUG;
    delete process.env.TAKT_LOGGING_TRACE;
    invalidateGlobalConfigCache();
  });

  afterEach(() => {
    if (originalTaktConfigDir === undefined) {
      delete process.env.TAKT_CONFIG_DIR;
    } else {
      process.env.TAKT_CONFIG_DIR = originalTaktConfigDir;
    }
    if (originalTaktLoggingDebug === undefined) {
      delete process.env.TAKT_LOGGING_DEBUG;
    } else {
      process.env.TAKT_LOGGING_DEBUG = originalTaktLoggingDebug;
    }
    if (originalTaktLoggingTrace === undefined) {
      delete process.env.TAKT_LOGGING_TRACE;
    } else {
      process.env.TAKT_LOGGING_TRACE = originalTaktLoggingTrace;
    }

    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  it('should return false when neither project nor global logging.debug is set', () => {
    expect(isVerboseMode(testDir)).toBe(false);
  });

  it('should return true when global logging.debug is enabled', () => {
    const globalConfigDir = process.env.TAKT_CONFIG_DIR!;
    mkdirSync(globalConfigDir, { recursive: true });
    writeFileSync(
      join(globalConfigDir, 'config.yaml'),
      [
        'language: en',
        'logging:',
        '  debug: true',
      ].join('\n'),
      'utf-8',
    );

    expect(isVerboseMode(testDir)).toBe(true);
  });

  it('should return true when global logging.trace is enabled', () => {
    const globalConfigDir = process.env.TAKT_CONFIG_DIR!;
    mkdirSync(globalConfigDir, { recursive: true });
    writeFileSync(
      join(globalConfigDir, 'config.yaml'),
      [
        'language: en',
        'logging:',
        '  trace: true',
      ].join('\n'),
      'utf-8',
    );

    expect(isVerboseMode(testDir)).toBe(true);
  });

  it('should return true when TAKT_LOGGING_DEBUG=true is set', () => {
    process.env.TAKT_LOGGING_DEBUG = 'true';

    expect(isVerboseMode(testDir)).toBe(true);
  });

  it('should return true when TAKT_LOGGING_TRACE=true is set', () => {
    process.env.TAKT_LOGGING_TRACE = 'true';

    expect(isVerboseMode(testDir)).toBe(true);
  });

  it('should return true when global logging.level is debug', () => {
    const globalConfigDir = process.env.TAKT_CONFIG_DIR!;
    mkdirSync(globalConfigDir, { recursive: true });
    writeFileSync(
      join(globalConfigDir, 'config.yaml'),
      [
        'language: en',
        'logging:',
        '  level: debug',
      ].join('\n'),
      'utf-8',
    );

    expect(isVerboseMode(testDir)).toBe(true);
  });
});

describe('loadInputHistory', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(tmpdir(), `takt-test-${randomUUID()}`);
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  it('should return empty array when no history exists', () => {
    const history = loadInputHistory(testDir);

    expect(history).toEqual([]);
  });

  it('should load saved history entries', () => {
    const configDir = getProjectConfigDir(testDir);
    mkdirSync(configDir, { recursive: true });
    const entries = ['"first entry"', '"second entry"'];
    writeFileSync(getInputHistoryPath(testDir), entries.join('\n'));

    const history = loadInputHistory(testDir);

    expect(history).toEqual(['first entry', 'second entry']);
  });

  it('should handle multi-line entries', () => {
    const configDir = getProjectConfigDir(testDir);
    mkdirSync(configDir, { recursive: true });
    const multiLine = 'line1\nline2\nline3';
    writeFileSync(getInputHistoryPath(testDir), JSON.stringify(multiLine));

    const history = loadInputHistory(testDir);

    expect(history).toHaveLength(1);
    expect(history[0]).toBe('line1\nline2\nline3');
  });
});

describe('saveInputHistory', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(tmpdir(), `takt-test-${randomUUID()}`);
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  it('should save history entries', () => {
    saveInputHistory(testDir, ['entry1', 'entry2']);

    const content = readFileSync(getInputHistoryPath(testDir), 'utf-8');
    expect(content).toBe('"entry1"\n"entry2"');
  });

  it('should create config directory if not exists', () => {
    const configDir = getProjectConfigDir(testDir);
    expect(existsSync(configDir)).toBe(false);

    saveInputHistory(testDir, ['test']);

    expect(existsSync(configDir)).toBe(true);
  });

  it('should preserve multi-line entries', () => {
    const multiLine = 'line1\nline2';
    saveInputHistory(testDir, [multiLine]);

    const history = loadInputHistory(testDir);

    expect(history[0]).toBe('line1\nline2');
  });
});

describe('addToInputHistory', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(tmpdir(), `takt-test-${randomUUID()}`);
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  it('should add new entry to history', () => {
    addToInputHistory(testDir, 'first');
    addToInputHistory(testDir, 'second');

    const history = loadInputHistory(testDir);

    expect(history).toEqual(['first', 'second']);
  });

  it('should not add consecutive duplicates', () => {
    addToInputHistory(testDir, 'same');
    addToInputHistory(testDir, 'same');

    const history = loadInputHistory(testDir);

    expect(history).toEqual(['same']);
  });

  it('should allow non-consecutive duplicates', () => {
    addToInputHistory(testDir, 'first');
    addToInputHistory(testDir, 'second');
    addToInputHistory(testDir, 'first');

    const history = loadInputHistory(testDir);

    expect(history).toEqual(['first', 'second', 'first']);
  });
});

describe('saveInputHistory - edge cases', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(tmpdir(), `takt-test-${randomUUID()}`);
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  it('should trim history to MAX_INPUT_HISTORY entries', () => {
    const entries = Array.from({ length: 150 }, (_, i) => `entry${i}`);
    saveInputHistory(testDir, entries);

    const history = loadInputHistory(testDir);

    expect(history).toHaveLength(MAX_INPUT_HISTORY);
    // First 50 entries should be trimmed, keeping entries 50-149
    expect(history[0]).toBe('entry50');
    expect(history[MAX_INPUT_HISTORY - 1]).toBe('entry149');
  });

  it('should handle empty history array', () => {
    saveInputHistory(testDir, []);

    const history = loadInputHistory(testDir);

    expect(history).toEqual([]);
  });
});

describe('loadInputHistory - edge cases', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(tmpdir(), `takt-test-${randomUUID()}`);
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  it('should skip invalid JSON entries', () => {
    const configDir = getProjectConfigDir(testDir);
    mkdirSync(configDir, { recursive: true });
    // Mix of valid JSON and invalid entries
    const content = '"valid entry"\ninvalid json\n"another valid"';
    writeFileSync(getInputHistoryPath(testDir), content);

    const history = loadInputHistory(testDir);

    // Invalid entries should be skipped
    expect(history).toEqual(['valid entry', 'another valid']);
  });

  it('should handle completely corrupted file', () => {
    const configDir = getProjectConfigDir(testDir);
    mkdirSync(configDir, { recursive: true });
    // All invalid JSON
    const content = 'not json\nalso not json\nstill not json';
    writeFileSync(getInputHistoryPath(testDir), content);

    const history = loadInputHistory(testDir);

    // All entries should be skipped
    expect(history).toEqual([]);
  });

  it('should handle file with only whitespace lines', () => {
    const configDir = getProjectConfigDir(testDir);
    mkdirSync(configDir, { recursive: true });
    const content = '   \n\n  \n';
    writeFileSync(getInputHistoryPath(testDir), content);

    const history = loadInputHistory(testDir);

    expect(history).toEqual([]);
  });
});

describe('saveProjectConfig - gitignore copy', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(tmpdir(), `takt-test-${randomUUID()}`);
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  it('should copy .gitignore when creating new config', () => {
    saveProjectConfig(testDir, {});

    const configDir = getProjectConfigDir(testDir);
    const gitignorePath = join(configDir, '.gitignore');

    expect(existsSync(gitignorePath)).toBe(true);
  });

  it('should copy .gitignore to existing config directory without one', () => {
    // Create config directory without .gitignore
    const configDir = getProjectConfigDir(testDir);
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'config.yaml'), '');

    // Save config should still copy .gitignore
    saveProjectConfig(testDir, {});

    const gitignorePath = join(configDir, '.gitignore');
    expect(existsSync(gitignorePath)).toBe(true);
  });

  it('should not overwrite existing .gitignore', () => {
    const configDir = getProjectConfigDir(testDir);
    mkdirSync(configDir, { recursive: true });
    const customContent = '# Custom gitignore\nmy-custom-file';
    writeFileSync(join(configDir, '.gitignore'), customContent);

    saveProjectConfig(testDir, {});

    const gitignorePath = join(configDir, '.gitignore');
    const content = readFileSync(gitignorePath, 'utf-8');
    expect(content).toBe(customContent);
  });
});

// ============ Worktree Sessions ============

describe('encodeWorktreePath', () => {
  it('should replace slashes with dashes', () => {
    const encoded = encodeWorktreePath('/project/.takt/worktrees/my-task');

    expect(encoded).not.toContain('/');
    expect(encoded).toBe('-project-.takt-worktrees-my-task');
  });

  it('should handle Windows-style paths', () => {
    const encoded = encodeWorktreePath('C:\\project\\worktrees\\task');

    expect(encoded).not.toContain('\\');
    expect(encoded).not.toContain(':');
  });

  it('should produce consistent output for same input', () => {
    const path = '/project/.takt/worktrees/feature-x';
    const encoded1 = encodeWorktreePath(path);
    const encoded2 = encodeWorktreePath(path);

    expect(encoded1).toBe(encoded2);
  });
});

describe('getWorktreeSessionsDir', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(tmpdir(), `takt-test-${randomUUID()}`);
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  it('should return path inside .takt directory', () => {
    const sessionsDir = getWorktreeSessionsDir(testDir);

    expect(sessionsDir).toContain('.takt');
    expect(sessionsDir).toContain('worktree-sessions');
  });
});

describe('getWorktreeSessionPath', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(tmpdir(), `takt-test-${randomUUID()}`);
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  it('should return .json file path', () => {
    const sessionPath = getWorktreeSessionPath(testDir, '/worktree/path');

    expect(sessionPath).toMatch(/\.json$/);
  });

  it('should include encoded worktree path in filename', () => {
    const worktreePath = '/project/.takt/worktrees/my-feature';
    const sessionPath = getWorktreeSessionPath(testDir, worktreePath);

    expect(sessionPath).toContain('worktree-sessions');
  });
});

describe('loadWorktreeSessions', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(tmpdir(), `takt-test-${randomUUID()}`);
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  it('should return empty object when no session file exists', () => {
    const sessions = loadWorktreeSessions(testDir, '/some/worktree');

    expect(sessions).toEqual({});
  });

  it('should load saved sessions from file', () => {
    const worktreePath = '/project/worktree';
    const sessionsDir = getWorktreeSessionsDir(testDir);
    mkdirSync(sessionsDir, { recursive: true });

    const sessionPath = getWorktreeSessionPath(testDir, worktreePath);
    const data = {
      personaSessions: { coder: 'session-123', reviewer: 'session-456' },
      updatedAt: new Date().toISOString(),
    };
    writeFileSync(sessionPath, JSON.stringify(data));

    const sessions = loadWorktreeSessions(testDir, worktreePath);

    expect(sessions).toEqual({ coder: 'session-123', reviewer: 'session-456' });
  });

  it('should reject corrupted JSON without changing the stored file', () => {
    const worktreePath = '/project/worktree';
    const sessionsDir = getWorktreeSessionsDir(testDir);
    mkdirSync(sessionsDir, { recursive: true });

    const sessionPath = getWorktreeSessionPath(testDir, worktreePath);
    writeFileSync(sessionPath, 'not valid json');

    expect(() => loadWorktreeSessions(testDir, worktreePath)).toThrow(`Invalid session file: ${sessionPath}`);
    expect(() => updateWorktreeSession(testDir, worktreePath, 'coder', 'new-session')).toThrow(`Invalid session file: ${sessionPath}`);
    expect(readFileSync(sessionPath, 'utf-8')).toBe('not valid json');
  });
});

describe('updateWorktreeSession', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(tmpdir(), `takt-test-${randomUUID()}`);
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  it('should create session file if not exists', () => {
    const worktreePath = '/project/worktree';

    updateWorktreeSession(testDir, worktreePath, 'coder', 'session-abc');

    const sessions = loadWorktreeSessions(testDir, worktreePath);
    expect(sessions).toEqual({ coder: 'session-abc' });
  });

  it('should update existing session', () => {
    const worktreePath = '/project/worktree';

    updateWorktreeSession(testDir, worktreePath, 'coder', 'session-1');
    updateWorktreeSession(testDir, worktreePath, 'coder', 'session-2');

    const sessions = loadWorktreeSessions(testDir, worktreePath);
    expect(sessions.coder).toBe('session-2');
  });

  it('should preserve other agent sessions when updating one', () => {
    const worktreePath = '/project/worktree';

    updateWorktreeSession(testDir, worktreePath, 'coder', 'coder-session');
    updateWorktreeSession(testDir, worktreePath, 'reviewer', 'reviewer-session');

    const sessions = loadWorktreeSessions(testDir, worktreePath);
    expect(sessions).toEqual({
      coder: 'coder-session',
      reviewer: 'reviewer-session',
    });
  });

  it('should create worktree-sessions directory if not exists', () => {
    const worktreePath = '/project/worktree';
    const sessionsDir = getWorktreeSessionsDir(testDir);
    expect(existsSync(sessionsDir)).toBe(false);

    updateWorktreeSession(testDir, worktreePath, 'coder', 'session-xyz');

    expect(existsSync(sessionsDir)).toBe(true);
  });

  it('should keep sessions isolated between different worktrees', () => {
    const worktree1 = '/project/worktree-1';
    const worktree2 = '/project/worktree-2';

    updateWorktreeSession(testDir, worktree1, 'coder', 'wt1-session');
    updateWorktreeSession(testDir, worktree2, 'coder', 'wt2-session');

    const sessions1 = loadWorktreeSessions(testDir, worktree1);
    const sessions2 = loadWorktreeSessions(testDir, worktree2);

    expect(sessions1.coder).toBe('wt1-session');
    expect(sessions2.coder).toBe('wt2-session');
  });
});

describe('provider-based session management', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(tmpdir(), `takt-test-${randomUUID()}`);
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  describe('loadPersonaSessions with provider', () => {
    it('should return sessions when provider matches', () => {
      updatePersonaSession(testDir, 'coder', 'session-1', 'claude');

      const sessions = loadPersonaSessions(testDir, 'claude');
      expect(sessions.coder).toBe('session-1');
    });

    it('should share new sessions between the SDK and its alias', () => {
      updatePersonaSession(testDir, 'coder', 'sdk-session', 'claude');
      expect(loadPersonaSessions(testDir, 'claude-sdk')['coder:claude-sdk']).toBe('sdk-session');
      updatePersonaSession(testDir, 'reviewer', 'review-session', 'claude-sdk');
      expect(loadPersonaSessions(testDir, 'claude').coder).toBe('sdk-session');
      expect(loadPersonaSessions(testDir, 'claude-headless')).toEqual({});
    });

    it('should not resume historical headless sessions through the SDK alias', () => {
      const path = getPersonaSessionsPath(testDir);
      mkdirSync(getProjectConfigDir(testDir), { recursive: true });
      writeFileSync(path, JSON.stringify({
        provider: 'claude',
        personaSessions: { coder: 'old-headless-session', 'coder:claude': 'old-headless-session' },
      }));
      expect(loadPersonaSessions(testDir, 'claude')).toEqual({});
      expect(loadPersonaSessions(testDir, 'claude-sdk')).toEqual({});
      updatePersonaSession(testDir, 'reviewer', 'new-sdk-session', 'claude');
      expect(loadPersonaSessions(testDir, 'claude').coder).toBeUndefined();
    });

    it('should return empty when provider has changed', () => {
      updatePersonaSession(testDir, 'coder', 'session-1', 'claude');

      const sessions = loadPersonaSessions(testDir, 'codex');
      expect(sessions).toEqual({});
    });

    it('should return sessions when no provider is specified (legacy)', () => {
      updatePersonaSession(testDir, 'coder', 'session-1');

      const sessions = loadPersonaSessions(testDir);
      expect(sessions.coder).toBe('session-1');
    });
  });

  describe('updatePersonaSession with provider', () => {
    it('should discard old sessions when provider changes', () => {
      updatePersonaSession(testDir, 'coder', 'claude-session', 'claude');
      updatePersonaSession(testDir, 'coder', 'codex-session', 'codex');

      const sessions = loadPersonaSessions(testDir, 'codex');
      expect(sessions.coder).toBe('codex-session');
      expect(sessions['coder:codex']).toBe('codex-session');
      // Old claude sessions should not remain
      expect(sessions['coder:claude-sdk']).toBeUndefined();
    });

    it('should store provider in session data', () => {
      updatePersonaSession(testDir, 'coder', 'session-1', 'claude');

      const path = getPersonaSessionsPath(testDir);
      const data = JSON.parse(readFileSync(path, 'utf-8')) as PersonaSessionData;
      expect(data.provider).toBe('claude-sdk');
    });
  });

  describe('loadWorktreeSessions with provider', () => {
    it('should return sessions when provider matches', () => {
      const worktreePath = '/project/worktree';
      updateWorktreeSession(testDir, worktreePath, 'coder', 'session-1', 'claude');

      const sessions = loadWorktreeSessions(testDir, worktreePath, 'claude');
      expect(sessions.coder).toBe('session-1');
    });

    it('should return empty when provider has changed', () => {
      const worktreePath = '/project/worktree';
      updateWorktreeSession(testDir, worktreePath, 'coder', 'session-1', 'claude');

      const sessions = loadWorktreeSessions(testDir, worktreePath, 'codex');
      expect(sessions).toEqual({});
    });
  });

  describe('updateWorktreeSession with provider', () => {
    it('should discard old sessions when provider changes', () => {
      const worktreePath = '/project/worktree';
      updateWorktreeSession(testDir, worktreePath, 'coder', 'claude-session', 'claude');
      updateWorktreeSession(testDir, worktreePath, 'coder', 'codex-session', 'codex');

      const sessions = loadWorktreeSessions(testDir, worktreePath, 'codex');
      expect(sessions.coder).toBe('codex-session');
      expect(sessions['coder:codex']).toBe('codex-session');
      expect(sessions['coder:claude-sdk']).toBeUndefined();
    });

    it('should store provider in session data', () => {
      const worktreePath = '/project/worktree';
      updateWorktreeSession(testDir, worktreePath, 'coder', 'session-1', 'claude');

      const sessionPath = getWorktreeSessionPath(testDir, worktreePath);
      const data = JSON.parse(readFileSync(sessionPath, 'utf-8')) as PersonaSessionData;
      expect(data.provider).toBe('claude-sdk');
    });
  });
});

describe('loadProjectConfig snake_case normalization', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(tmpdir(), `takt-test-${randomUUID()}`);
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  it('should normalize auto_pr → autoPr and remove snake_case key', () => {
    const projectConfigDir = getProjectConfigDir(testDir);
    mkdirSync(projectConfigDir, { recursive: true });
    writeFileSync(join(projectConfigDir, 'config.yaml'), 'auto_pr: true\n');

    const config = loadProjectConfig(testDir);

    expect(config.autoPr).toBe(true);
    expect((config as Record<string, unknown>).auto_pr).toBeUndefined();
  });

  it('should normalize draft_pr → draftPr and remove snake_case key', () => {
    const projectConfigDir = getProjectConfigDir(testDir);
    mkdirSync(projectConfigDir, { recursive: true });
    writeFileSync(join(projectConfigDir, 'config.yaml'), 'draft_pr: true\n');

    const config = loadProjectConfig(testDir);

    expect(config.draftPr).toBe(true);
    expect((config as Record<string, unknown>).draft_pr).toBeUndefined();
  });

  it('should normalize base_branch → baseBranch and remove snake_case key', () => {
    const projectConfigDir = getProjectConfigDir(testDir);
    mkdirSync(projectConfigDir, { recursive: true });
    writeFileSync(join(projectConfigDir, 'config.yaml'), 'base_branch: main\n');

    const config = loadProjectConfig(testDir);

    expect(config.baseBranch).toBe('main');
    expect((config as Record<string, unknown>).base_branch).toBeUndefined();
  });
});

describe('loadProjectConfig submodules', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(tmpdir(), `takt-test-${randomUUID()}`);
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  it('should normalize case-insensitive submodules all to canonical all', () => {
    const projectConfigDir = getProjectConfigDir(testDir);
    mkdirSync(projectConfigDir, { recursive: true });
    writeFileSync(join(projectConfigDir, 'config.yaml'), 'submodules: ALL\n');

    const config = loadProjectConfig(testDir);

    expect(config.submodules).toBe('all');
    expect(config.withSubmodules).toBeUndefined();
  });

  it('should keep explicit submodule path list as target set', () => {
    const projectConfigDir = getProjectConfigDir(testDir);
    mkdirSync(projectConfigDir, { recursive: true });
    writeFileSync(join(projectConfigDir, 'config.yaml'), [
      'submodules:',
      '  - path/a',
      '  - path/b',
    ].join('\n'));

    const config = loadProjectConfig(testDir);

    expect(config.submodules).toEqual(['path/a', 'path/b']);
    expect(config.withSubmodules).toBeUndefined();
  });

  it('should reject wildcard-only path in submodules', () => {
    const projectConfigDir = getProjectConfigDir(testDir);
    mkdirSync(projectConfigDir, { recursive: true });
    writeFileSync(join(projectConfigDir, 'config.yaml'), [
      'submodules:',
      '  - "*"',
    ].join('\n'));

    expect(() => loadProjectConfig(testDir)).toThrow('Invalid submodules');
  });

  it('should reject wildcard-like path in submodules', () => {
    const projectConfigDir = getProjectConfigDir(testDir);
    mkdirSync(projectConfigDir, { recursive: true });
    writeFileSync(join(projectConfigDir, 'config.yaml'), [
      'submodules:',
      '  - libs/*',
    ].join('\n'));

    expect(() => loadProjectConfig(testDir)).toThrow('Invalid submodules');
  });

  it('should prefer submodules over with_submodules', () => {
    const projectConfigDir = getProjectConfigDir(testDir);
    mkdirSync(projectConfigDir, { recursive: true });
    writeFileSync(join(projectConfigDir, 'config.yaml'), [
      'submodules:',
      '  - path/a',
      'with_submodules: true',
    ].join('\n'));

    const config = loadProjectConfig(testDir);

    expect(config.submodules).toEqual(['path/a']);
    expect(config.withSubmodules).toBeUndefined();
  });

  it('should treat with_submodules true as fallback full acquisition when submodules is unset', () => {
    const projectConfigDir = getProjectConfigDir(testDir);
    mkdirSync(projectConfigDir, { recursive: true });
    writeFileSync(join(projectConfigDir, 'config.yaml'), 'with_submodules: true\n');

    const config = loadProjectConfig(testDir);

    expect(config.submodules).toBeUndefined();
    expect(config.withSubmodules).toBe(true);
  });
});

describe('saveProjectConfig snake_case denormalization', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(tmpdir(), `takt-test-${randomUUID()}`);
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  it('should persist autoPr as auto_pr and reload correctly', () => {
    saveProjectConfig(testDir, { autoPr: true });

    const saved = loadProjectConfig(testDir);

    expect(saved.autoPr).toBe(true);
    expect((saved as Record<string, unknown>).auto_pr).toBeUndefined();
  });

  it('should persist draftPr as draft_pr and reload correctly', () => {
    saveProjectConfig(testDir, { draftPr: true });

    const saved = loadProjectConfig(testDir);

    expect(saved.draftPr).toBe(true);
    expect((saved as Record<string, unknown>).draft_pr).toBeUndefined();
  });

  it('should persist baseBranch as base_branch and reload correctly', () => {
    saveProjectConfig(testDir, { baseBranch: 'main' });

    const saved = loadProjectConfig(testDir);

    expect(saved.baseBranch).toBe('main');
    expect((saved as Record<string, unknown>).base_branch).toBeUndefined();
  });

  it('should persist withSubmodules as with_submodules and reload correctly', () => {
    saveProjectConfig(testDir, { withSubmodules: true });

    const saved = loadProjectConfig(testDir);

    expect(saved.withSubmodules).toBe(true);
    expect((saved as Record<string, unknown>).with_submodules).toBeUndefined();
  });

  it('should persist submodules and ignore with_submodules when both are provided', () => {
    saveProjectConfig(testDir, { submodules: ['path/a'], withSubmodules: true });

    const projectConfigDir = getProjectConfigDir(testDir);
    const content = readFileSync(join(projectConfigDir, 'config.yaml'), 'utf-8');
    const saved = loadProjectConfig(testDir);

    expect(content).toContain('submodules:');
    expect(content).not.toContain('with_submodules:');
    expect(saved.submodules).toEqual(['path/a']);
    expect(saved.withSubmodules).toBeUndefined();
  });

  it('should persist concurrency and reload correctly', () => {
    saveProjectConfig(testDir, { concurrency: 3 });

    const saved = loadProjectConfig(testDir);

    expect(saved.concurrency).toBe(3);
  });

  it('should not write camelCase keys to YAML file', () => {
    saveProjectConfig(testDir, { autoPr: true, draftPr: false, baseBranch: 'develop' });

    const projectConfigDir = getProjectConfigDir(testDir);
    const content = readFileSync(join(projectConfigDir, 'config.yaml'), 'utf-8');

    expect(content).toContain('auto_pr:');
    expect(content).toContain('draft_pr:');
    expect(content).toContain('base_branch:');
    expect(content).not.toContain('withSubmodules:');
    expect(content).not.toContain('autoPr:');
    expect(content).not.toContain('draftPr:');
    expect(content).not.toContain('baseBranch:');
  });
});

describe('resolveConfigValue autoPr/draftPr/baseBranch/concurrency from project config', () => {
  let testDir: string;
  let originalTaktConfigDir: string | undefined;

  beforeEach(() => {
    testDir = join(tmpdir(), `takt-test-${randomUUID()}`);
    mkdirSync(testDir, { recursive: true });
    originalTaktConfigDir = process.env.TAKT_CONFIG_DIR;
    process.env.TAKT_CONFIG_DIR = join(testDir, 'global-takt');
    invalidateGlobalConfigCache();
  });

  afterEach(() => {
    if (originalTaktConfigDir === undefined) {
      delete process.env.TAKT_CONFIG_DIR;
    } else {
      process.env.TAKT_CONFIG_DIR = originalTaktConfigDir;
    }
    invalidateGlobalConfigCache();

    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  it('should resolve autoPr from project config written in snake_case YAML', () => {
    const projectConfigDir = getProjectConfigDir(testDir);
    mkdirSync(projectConfigDir, { recursive: true });
    writeFileSync(join(projectConfigDir, 'config.yaml'), 'auto_pr: true\n');

    expect(resolveConfigValue(testDir, 'autoPr')).toBe(true);
  });

  it('should resolve draftPr from project config written in snake_case YAML', () => {
    const projectConfigDir = getProjectConfigDir(testDir);
    mkdirSync(projectConfigDir, { recursive: true });
    writeFileSync(join(projectConfigDir, 'config.yaml'), 'draft_pr: true\n');

    expect(resolveConfigValue(testDir, 'draftPr')).toBe(true);
  });

  it('should resolve allowGitHooks and allowGitFilters from project config written in snake_case YAML', () => {
    const projectConfigDir = getProjectConfigDir(testDir);
    mkdirSync(projectConfigDir, { recursive: true });
    writeFileSync(join(projectConfigDir, 'config.yaml'), 'allow_git_hooks: true\nallow_git_filters: true\n');

    expect(resolveConfigValue(testDir, 'allowGitHooks')).toBe(true);
    expect(resolveConfigValue(testDir, 'allowGitFilters')).toBe(true);
  });

  it('should resolve baseBranch from project config written in snake_case YAML', () => {
    const projectConfigDir = getProjectConfigDir(testDir);
    mkdirSync(projectConfigDir, { recursive: true });
    writeFileSync(join(projectConfigDir, 'config.yaml'), 'base_branch: main\n');

    expect(resolveConfigValue(testDir, 'baseBranch')).toBe('main');
  });

  it('should resolve concurrency from project config', () => {
    const projectConfigDir = getProjectConfigDir(testDir);
    mkdirSync(projectConfigDir, { recursive: true });
    writeFileSync(join(projectConfigDir, 'config.yaml'), 'concurrency: 3\n');

    expect(resolveConfigValue(testDir, 'concurrency')).toBe(3);
  });
});
