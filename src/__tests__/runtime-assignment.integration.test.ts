import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';

const doubles = vi.hoisted(() => ({
  initGlobalDirs: vi.fn(),
  initProjectDirs: vi.fn(),
  initGitProvider: vi.fn(),
  spawn: vi.fn(),
  executeWorkflow: vi.fn(),
  selectOption: vi.fn(),
  promptInput: vi.fn(),
}));

vi.mock('../infra/config/global/initialization.js', () => ({
  initGlobalDirs: doubles.initGlobalDirs,
  initProjectDirs: doubles.initProjectDirs,
}));
vi.mock('../infra/git/index.js', () => ({ initGitProvider: doubles.initGitProvider }));
vi.mock('../shared/prompt/index.js', () => ({
  selectOptionWithDefault: doubles.selectOption,
  promptInput: doubles.promptInput,
}));
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: doubles.spawn,
}));
vi.mock('../features/tasks/execute/workflowExecution.js', () => ({
  executeWorkflow: doubles.executeWorkflow,
  executeWorkflowForRun: vi.fn(),
}));

describe('runtime assignment invocation', () => {
  let projectCwd: string;
  let globalDir: string;
  let projectDir: string;
  let stdinIsTTY: PropertyDescriptor | undefined;

  function writeRuntime(dir: string, content: unknown): void {
    writeFileSync(join(dir, 'runtime.yaml'), stringifyYaml(content));
  }

  function runtimeFixture() {
    return {
      version: 1,
      companion: { enabled: false },
      loop_analysis: { enabled: true, output: 'file' },
      provider: {
        defaults: { profile: 'base' },
        profiles: {
          base: { provider: 'mock', model: 'base-model' },
          directory: { provider: 'mock', model: 'directory-model' },
          cost: { provider: 'codex', model: 'cost-model', options: { reasoning_effort: 'low' } },
        },
        targets: { internal_agents: { selector: { profile: 'base' } } },
        assignments: {
          directory: { defaults: { profile: 'directory' } },
          cost: { defaults: { profile: 'cost' }, targets: {
            internal_agents: { selector: { profile: 'cost' }, assistant: { profile: 'cost' } },
          } },
        },
        directories: { [projectCwd]: 'directory' },
      },
    };
  }

  async function initialize(runtimeAssignment?: string, runtimeFilePath?: string): Promise<void> {
    const { initializeCliExecutionContext } = await import('../app/cli/initialization.js');
    const command = new Command()
      .option('--runtime-assignment <name>')
      .option('--runtime-file <path>');
    const args = [
      ...(runtimeAssignment === undefined ? [] : ['--runtime-assignment', runtimeAssignment]),
      ...(runtimeFilePath === undefined ? [] : ['--runtime-file', runtimeFilePath]),
    ];
    command.parseOptions(args);
    await initializeCliExecutionContext(command, '1.0.0');
  }

  async function workflowEnvironment() {
    const { resolveRuntimeEnvironment } = await import('../infra/config/runtime-provider/provider-environment.js');
    return resolveRuntimeEnvironment({
      projectCwd,
      legacySignals: [],
      legacy: {
        provider: undefined, providerSource: 'default', model: undefined, modelSource: 'default',
        personaProviders: undefined, providerRouting: undefined, autoRouting: undefined, providerOptions: undefined,
      },
    }).providerEnvironment;
  }

  beforeEach(async () => {
    stdinIsTTY = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
    vi.resetModules();
    vi.resetAllMocks();
    projectCwd = mkdtempSync(join(tmpdir(), 'takt-assignment-invocation-'));
    const paths = await import('../infra/config/paths.js');
    globalDir = paths.getGlobalConfigDir();
    projectDir = paths.getProjectConfigDir(projectCwd);
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(globalDir, 'config.yaml'), 'language: en\n');
    writeFileSync(join(projectDir, 'config.yaml'), 'language: en\n');
    writeRuntime(projectDir, runtimeFixture());
    vi.spyOn(process, 'cwd').mockReturnValue(projectCwd);
    doubles.initGlobalDirs.mockResolvedValue(undefined);
    doubles.spawn.mockReturnValue({ once: vi.fn(), unref: vi.fn() });
  });

  afterEach(() => {
    if (stdinIsTTY === undefined) {
      Reflect.deleteProperty(process.stdin, 'isTTY');
    } else {
      Object.defineProperty(process.stdin, 'isTTY', stdinIsTTY);
    }
    vi.restoreAllMocks();
    rmSync(projectCwd, { recursive: true, force: true });
  });

  async function prepareFirstRun(): Promise<void> {
    rmSync(join(globalDir, 'config.yaml'));
    expect(existsSync(join(globalDir, 'runtime.yaml'))).toBe(false);
    writeRuntime(projectDir, { version: 1, provider: {
      defaults: { profile: 'base' },
      profiles: { base: { provider: 'mock', model: 'base-model' } },
      assignments: { cost: { defaults: { profile: 'default' } } },
    } });
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    doubles.selectOption.mockResolvedValueOnce('en').mockResolvedValueOnce('codex').mockResolvedValueOnce('gpt-5');
    const actual = await vi.importActual<typeof import('../infra/config/global/initialization.js')>(
      '../infra/config/global/initialization.js',
    );
    doubles.initGlobalDirs.mockImplementation(actual.initGlobalDirs);
  }

  function writeTaskAssignmentRuntime(): void {
    const fixture = runtimeFixture();
    writeRuntime(projectDir, { ...fixture, provider: {
      ...fixture.provider,
      defaults: { assignment: 'a' },
      directories: {},
      assignments: {
        a: { defaults: { profile: 'base' } },
        b: { defaults: { profile: 'cost' } },
      },
    } });
  }

  function writeSingleAssignmentRuntime(): void {
    const fixture = runtimeFixture();
    writeRuntime(projectDir, { ...fixture, provider: {
      ...fixture.provider,
      defaults: { assignment: 'a' },
      directories: {},
      assignments: { a: { defaults: { profile: 'base' } } },
    } });
  }

  async function taskAssignmentResolver() {
    const { getGlobalConfigDir, getProjectConfigDir } = await import('../infra/config/paths.js');
    const invocation = await import('../infra/config/runtime-provider/invocation.js');
    const paths = { globalConfigDir: getGlobalConfigDir(), projectConfigDir: getProjectConfigDir(projectCwd) };
    const resolvedProfile = () =>
      invocation.resolveInvocationRuntimeProviderFileWithOrigins(paths).runtimeFile?.provider?.defaults?.profile;
    return { ...invocation, resolvedProfile };
  }

  async function observeTaskSaveProviders() {
    writeFileSync(join(projectDir, 'config.yaml'), 'language: en\nbranch_name_strategy: ai\n');
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    const preflight = await import('../infra/managed-providers/preflight.js');
    const providers = await import('../infra/providers/index.js');
    const { MockProvider } = await import('../infra/providers/mock.js');
    const provider = new MockProvider();
    const call = vi.fn().mockResolvedValue({ content: 'generated-task-name' });
    vi.spyOn(provider, 'setup').mockReturnValue({ call });
    const getProvider = vi.spyOn(providers, 'getProvider').mockReturnValue(provider);
    const checkProviders = vi.spyOn(preflight, 'checkManagedProviders').mockResolvedValue(undefined);
    return { getProvider, call, checkProviders };
  }

  it('resolves the selected assignment from the profiles generated by first-run setup', async () => {
    await prepareFirstRun();
    const { initializeCliExecutionContext } = await import('../app/cli/initialization.js');
    const action = vi.fn(async () => {
      expect(await workflowEnvironment()).toMatchObject({ provider: 'codex', model: 'gpt-5' });
    });
    const command = new Command().option('--runtime-assignment <name>')
      .hook('preAction', (root) => initializeCliExecutionContext(root, '1.0.0')).action(action);

    await command.parseAsync(['--runtime-assignment', 'cost'], { from: 'user' });

    expect(action).toHaveBeenCalledOnce();
    expect(existsSync(join(globalDir, 'config.yaml'))).toBe(true);
    expect(existsSync(join(globalDir, 'runtime.yaml'))).toBe(true);
    expect(doubles.selectOption).toHaveBeenCalledTimes(3);
    const { resolveSelectorProviderForProject } = await import('../infra/config/selectorProviderResolution.js');
    const { resolveAssistantProviderModel } = await import('../features/interactive/assistantConfig.js');
    const { resolveNonWorkflowProviderModel } = await import('../infra/config/nonWorkflowProvider.js');
    const { resolveAuxiliaryProviderEnvironment } = await import('../infra/config/runtime-provider/provider-environment.js');
    const results = [
      await workflowEnvironment(),
      resolveSelectorProviderForProject(projectCwd),
      resolveAssistantProviderModel(projectCwd),
      resolveNonWorkflowProviderModel(projectCwd),
      resolveAuxiliaryProviderEnvironment(projectCwd, { name: 'test-workflow' }),
    ];
    for (const result of results) expect(result).toMatchObject({ provider: 'codex', model: 'gpt-5' });

    await initialize();

    expect(await workflowEnvironment()).toMatchObject({ provider: 'mock', model: 'base-model' });
    expect(resolveAssistantProviderModel(projectCwd)).toMatchObject({ provider: 'mock', model: 'base-model' });
    expect(resolveSelectorProviderForProject(projectCwd)).toMatchObject({ provider: 'mock', model: 'base-model' });
    expect(resolveNonWorkflowProviderModel(projectCwd)).toMatchObject({ provider: 'mock', model: 'base-model' });
    expect(resolveAuxiliaryProviderEnvironment(projectCwd, { name: 'test-workflow' }))
      .toMatchObject({ provider: 'mock', model: 'base-model' });
  });

  it('stops first-run setup failure without publishing a selection or running the action', async () => {
    await initialize('cost');
    await prepareFirstRun();
    doubles.selectOption.mockReset().mockRejectedValueOnce(new Error('setup input failed'));
    doubles.initProjectDirs.mockClear();
    doubles.initGitProvider.mockClear();
    const { initializeCliExecutionContext, getCliExecutionContext } = await import('../app/cli/initialization.js');
    const { getInvocationRuntimeAssignment } = await import('../infra/config/runtime-provider/invocation.js');
    const action = vi.fn();
    const command = new Command().option('--runtime-assignment <name>')
      .hook('preAction', (root) => initializeCliExecutionContext(root, '1.0.0')).action(action);

    await expect(command.parseAsync(['--runtime-assignment', 'cost'], { from: 'user' }))
      .rejects.toThrow('setup input failed');

    expect(action).not.toHaveBeenCalled();
    expect(doubles.initProjectDirs).not.toHaveBeenCalled();
    expect(doubles.initGitProvider).not.toHaveBeenCalled();
    expect(getInvocationRuntimeAssignment()).toBeUndefined();
    expect(() => getCliExecutionContext()).toThrow();
    expect(existsSync(join(globalDir, 'config.yaml'))).toBe(false);
    expect(existsSync(join(globalDir, 'runtime.yaml'))).toBe(false);

    doubles.selectOption.mockResolvedValueOnce('en').mockResolvedValueOnce('codex').mockResolvedValueOnce('gpt-5');
    await initialize();
    expect(await workflowEnvironment()).toMatchObject({ provider: 'mock', model: 'base-model' });
  });

  it('uses one CLI selection for workflow, selector, assistant and non-workflow resolution', async () => {
    await initialize('cost');
    const { resolveSelectorProviderForProject } = await import('../infra/config/selectorProviderResolution.js');
    const { resolveAssistantProviderModel } = await import('../features/interactive/assistantConfig.js');
    const { resolveNonWorkflowProviderModel } = await import('../infra/config/nonWorkflowProvider.js');
    const { resolveAuxiliaryProviderEnvironment } = await import('../infra/config/runtime-provider/provider-environment.js');

    const results = [
      await workflowEnvironment(),
      resolveSelectorProviderForProject(projectCwd),
      resolveAssistantProviderModel(projectCwd),
      resolveNonWorkflowProviderModel(projectCwd),
      resolveAuxiliaryProviderEnvironment(projectCwd, { name: 'test-workflow' }),
    ];

    for (const result of results) expect(result).toMatchObject({
      provider: 'codex', model: 'cost-model', providerOptions: { codex: { reasoningEffort: 'low' } },
    });
  });

  it('uses the default assignment across workflow and non-workflow resolvers', async () => {
    const fixture = runtimeFixture();
    writeRuntime(projectDir, { ...fixture, provider: {
      ...fixture.provider, defaults: { assignment: 'cost' }, directories: {},
      assignments: { ...fixture.provider.assignments, cost: {
        ...fixture.provider.assignments.cost,
        targets: { internal_agents: { selector: { profile: 'cost' }, assistant: { profile: 'base' } } },
      } },
    } });
    await initialize();
    const { resolveSelectorProviderForProject } = await import('../infra/config/selectorProviderResolution.js');
    const { resolveAssistantProviderModel } = await import('../features/interactive/assistantConfig.js');
    const { resolveNonWorkflowProviderModel } = await import('../infra/config/nonWorkflowProvider.js');
    const { resolveAuxiliaryProviderEnvironment } = await import('../infra/config/runtime-provider/provider-environment.js');
    const results = [
      await workflowEnvironment(),
      resolveSelectorProviderForProject(projectCwd),
      resolveNonWorkflowProviderModel(projectCwd),
      resolveAuxiliaryProviderEnvironment(projectCwd, { name: 'test-workflow' }),
    ];
    for (const result of results) expect(result).toMatchObject({
      provider: 'codex', model: 'cost-model', providerOptions: { codex: { reasoningEffort: 'low' } },
    });
    expect(resolveAssistantProviderModel(projectCwd)).toMatchObject({ provider: 'mock', model: 'base-model' });
    writeRuntime(projectDir, { ...fixture, provider: {
      ...fixture.provider, defaults: { assignment: 'cost' }, directories: {},
    } });
    await initialize();
    expect(resolveAssistantProviderModel(projectCwd)).toMatchObject({ provider: 'codex', model: 'cost-model' });
  });

  it.each(['defaults', 'targets'] as const)('reports the source of inherited %s in both resolution paths', async (field) => {
    const fixture = runtimeFixture();
    const write = (profile: string) => writeRuntime(projectDir, { ...fixture, provider: {
      ...fixture.provider,
      defaults: { profile: field === 'defaults' ? profile : 'base' },
      targets: { internal_agents: { assistant: { profile: field === 'targets' ? profile : 'base' } } },
      assignments: { partial: field === 'defaults'
        ? { targets: { internal_agents: { selector: { profile: 'base' } } } }
        : { defaults: { profile: 'base' } } },
      directories: {},
    } });
    const { resolveAssistantProviderModel } = await import('../features/interactive/assistantConfig.js');
    write('base');
    await initialize('partial');
    await expect(workflowEnvironment()).resolves.toMatchObject({ provider: 'mock', model: 'base-model' });
    expect(resolveAssistantProviderModel(projectCwd)).toMatchObject({ provider: 'mock', model: 'base-model' });
    write('missing');
    await initialize('partial');
    const source = field === 'defaults' ? 'defaults' : 'targets.internal_agents.assistant';
    await expect(workflowEnvironment()).rejects.toThrow(`Unknown profile "missing" referenced by ${source}`);
    expect(() => resolveAssistantProviderModel(projectCwd)).toThrow(`Unknown profile "missing" referenced by ${source}`);
  });

  it('preserves selected assignment origins in the invocation cache for both resolution paths', async () => {
    const fixture = runtimeFixture();
    writeRuntime(projectDir, { ...fixture, provider: {
      ...fixture.provider,
      assignments: { ...fixture.provider.assignments, cost: { defaults: { profile: 'missing' } } },
    } });
    await initialize('cost');
    const { resolveAssistantProviderModel } = await import('../features/interactive/assistantConfig.js');
    const error = 'Unknown profile "missing" referenced by assignments.cost.defaults';
    await expect(workflowEnvironment()).rejects.toThrow(error);
    expect(() => resolveAssistantProviderModel(projectCwd)).toThrow(error);
  });

  it('keeps provider and model overrides above the default assignment', async () => {
    const fixture = runtimeFixture();
    writeRuntime(projectDir, { ...fixture, provider: {
      ...fixture.provider, defaults: { assignment: 'cost' }, directories: {},
    } });
    await initialize();
    const { resolveRuntimeEnvironment } = await import('../infra/config/runtime-provider/provider-environment.js');
    const { resolveAssistantProviderModel } = await import('../features/interactive/assistantConfig.js');
    const overridden = resolveRuntimeEnvironment({ projectCwd, legacySignals: [], legacy: {
      provider: 'mock', providerSource: 'cli', model: 'override-model', modelSource: 'cli',
      personaProviders: undefined, providerRouting: undefined, autoRouting: undefined, providerOptions: undefined,
    } }).providerEnvironment;
    expect(overridden).toMatchObject({ provider: 'mock', model: 'override-model' });
    expect(overridden.providerOptions).toBeUndefined();
    expect(resolveAssistantProviderModel(projectCwd, { model: 'model-only' })).toMatchObject({
      provider: 'codex', model: 'model-only', providerOptions: { codex: { reasoningEffort: 'low' } },
    });
  });

  it('uses --runtime-file instead of project runtime.yaml across runtime resolvers and the analysis worker', async () => {
    const runtimeFilePath = 'runtime.cost.yaml';
    const selectedRuntimeYaml = stringifyYaml({
      version: 1,
      companion: { enabled: false },
      loop_analysis: { enabled: true, output: 'file' },
      provider: {
        defaults: { profile: 'selected' },
        profiles: { selected: { provider: 'mock', model: 'selected-model' } },
        targets: { internal_agents: {
          selector: { profile: 'selected' },
          assistant: { profile: 'selected' },
        } },
      },
    });
    writeFileSync(join(projectCwd, runtimeFilePath), selectedRuntimeYaml);

    await initialize(undefined, runtimeFilePath);

    const { getInvocationRuntimeFilePath } = await import('../infra/config/runtime-provider/invocation.js');
    expect(getInvocationRuntimeFilePath()).toBe(join(projectCwd, runtimeFilePath));
    const { resolveSelectorProviderForProject } = await import('../infra/config/selectorProviderResolution.js');
    const { resolveAssistantProviderModel } = await import('../features/interactive/assistantConfig.js');
    const { resolveNonWorkflowProviderModel } = await import('../infra/config/nonWorkflowProvider.js');
    const { resolveAuxiliaryProviderEnvironment } = await import('../infra/config/runtime-provider/provider-environment.js');
    const results = [
      await workflowEnvironment(),
      resolveSelectorProviderForProject(projectCwd),
      resolveAssistantProviderModel(projectCwd),
      resolveNonWorkflowProviderModel(projectCwd),
      resolveAuxiliaryProviderEnvironment(projectCwd, { name: 'test-workflow' }),
    ];
    for (const result of results) expect(result).toMatchObject({ provider: 'mock', model: 'selected-model' });

    const { createLoopAnalysisScheduler } = await import('../features/tasks/execute/loopAnalysis.js');
    const { readLoopAnalysisJob } = await import('../features/tasks/execute/loopAnalysisJob.js');
    const sourceRunDirectory = join(projectDir, 'runs', 'selected-runtime');
    mkdirSync(sourceRunDirectory, { recursive: true });
    createLoopAnalysisScheduler({ projectCwd })?.(sourceRunDirectory);
    const jobDirectory = join(sourceRunDirectory, '.takt-report-internal', 'loop-analysis');
    const jobs = readdirSync(jobDirectory).filter((file) => file.endsWith('.job.json'));
    expect(jobs).toHaveLength(1);
    expect(readLoopAnalysisJob(join(jobDirectory, jobs[0]!)).runtimeFilePath)
      .toBe(join(projectCwd, runtimeFilePath));
    expect(readFileSync(join(projectCwd, runtimeFilePath), 'utf8')).toBe(selectedRuntimeYaml);

    await initialize();
    expect(getInvocationRuntimeFilePath()).toBeUndefined();
    expect(await workflowEnvironment()).toMatchObject({ provider: 'mock', model: 'directory-model' });
  });

  it('rejects a missing --runtime-file before setup instead of falling back to project runtime.yaml', async () => {
    const selectedFile = join(projectCwd, 'missing-runtime.yaml');
    const { initializeCliExecutionContext } = await import('../app/cli/initialization.js');
    const action = vi.fn();
    const command = new Command().option('--runtime-file <path>')
      .hook('preAction', (root) => initializeCliExecutionContext(root, '1.0.0')).action(action);

    await expect(command.parseAsync(['--runtime-file', selectedFile], { from: 'user' }))
      .rejects.toThrow(new RegExp(`${selectedFile}.*(?:ENOENT|no such file)`, 'i'));

    expect(action).not.toHaveBeenCalled();
    expect(doubles.initGlobalDirs).not.toHaveBeenCalled();
    expect(doubles.initProjectDirs).not.toHaveBeenCalled();
    expect(doubles.initGitProvider).not.toHaveBeenCalled();
  });

  it('hands the invocation selection to the detached analysis job', async () => {
    await initialize('cost');
    const { createLoopAnalysisScheduler } = await import('../features/tasks/execute/loopAnalysis.js');
    const { readLoopAnalysisJob } = await import('../features/tasks/execute/loopAnalysisJob.js');
    const sourceRunDirectory = join(projectDir, 'runs', 'source-run');
    mkdirSync(sourceRunDirectory, { recursive: true });

    const scheduler = createLoopAnalysisScheduler({ projectCwd });
    expect(scheduler).toBeTypeOf('function');
    scheduler?.(sourceRunDirectory);

    const directory = join(sourceRunDirectory, '.takt-report-internal', 'loop-analysis');
    const jobs = readdirSync(directory).filter((file) => file.endsWith('.job.json'));
    expect(jobs).toHaveLength(1);
    expect(readLoopAnalysisJob(join(directory, jobs[0]!))).toMatchObject({ runtimeAssignment: 'cost' });
    expect(doubles.spawn).toHaveBeenCalledTimes(1);
  });

  it('keeps provider and model overrides above the selected assignment', async () => {
    await initialize('cost');
    const { resolveRuntimeEnvironment } = await import('../infra/config/runtime-provider/provider-environment.js');
    const { resolveAssistantProviderModel } = await import('../features/interactive/assistantConfig.js');
    const overridden = resolveRuntimeEnvironment({ projectCwd, legacySignals: [], legacy: {
      provider: 'mock', providerSource: 'cli', model: 'override-model', modelSource: 'cli',
      personaProviders: undefined, providerRouting: undefined, autoRouting: undefined, providerOptions: undefined,
    } }).providerEnvironment;

    expect(overridden).toMatchObject({ provider: 'mock', model: 'override-model' });
    expect(overridden.providerOptions).toBeUndefined();
    expect(resolveAssistantProviderModel(projectCwd, { model: 'model-only' })).toMatchObject({
      provider: 'codex', model: 'model-only', providerOptions: { codex: { reasoningEffort: 'low' } },
    });
  });

  it('rejects the invocation name at another project boundary instead of using that project directory assignment', async () => {
    await initialize('cost');
    const otherCwd = join(projectCwd, 'other-project');
    const otherConfigDir = join(otherCwd, '.takt');
    mkdirSync(otherConfigDir, { recursive: true });
    writeRuntime(otherConfigDir, { version: 1, provider: {
      defaults: { profile: 'base' }, profiles: { base: { provider: 'mock', model: 'other-model' } },
      assignments: { directory: { defaults: { profile: 'base' } } },
      directories: { [otherCwd]: 'directory' },
    } });
    const { resolveNonWorkflowProviderModel } = await import('../infra/config/nonWorkflowProvider.js');

    expect(() => resolveNonWorkflowProviderModel(otherCwd)).toThrow('cost');
  });

  it('uses the default assignment when the analysis job has no explicit selection', async () => {
    const fixture = runtimeFixture();
    writeRuntime(projectDir, { ...fixture, provider: {
      ...fixture.provider, defaults: { assignment: 'cost' }, directories: {},
    } });
    await initialize('directory');
    const jobPath = join(projectCwd, 'analysis.job.json');
    const reportDirectory = join(projectDir, 'runs', 'analysis', 'reports');
    mkdirSync(reportDirectory, { recursive: true });
    writeFileSync(join(reportDirectory, 'loop-analysis.md'), '# Analysis\n');
    writeFileSync(jobPath, JSON.stringify({
      version: 1, projectCwd, sourceRunDirectory: join(projectDir, 'runs', 'source'),
      output: 'file', parentPid: process.pid,
    }), { mode: 0o600 });
    const observedProvider = vi.fn();
    doubles.executeWorkflow.mockImplementation(async (workflow, _task, cwd, options) => {
      const { prepareWorkflowProviderEnvironment } = await import('../infra/config/runtime-provider/execution-preparation.js');
      observedProvider(prepareWorkflowProviderEnvironment(options.projectCwd, cwd, workflow, options).providerEnvironment);
      return { success: true, reportDirectory };
    });
    const { executeLoopAnalysisJob } = await import('../features/tasks/execute/loopAnalysisWorker.js');

    await executeLoopAnalysisJob(jobPath);

    expect(observedProvider).toHaveBeenCalledWith(expect.objectContaining({
      provider: 'codex', model: 'cost-model', providerOptions: { codex: { reasoningEffort: 'low' } },
    }));
  });

  it('restores the job selection before resolving the analysis workflow provider', async () => {
    const jobPath = join(projectCwd, 'analysis.job.json');
    const reportDirectory = join(projectDir, 'runs', 'analysis', 'reports');
    mkdirSync(reportDirectory, { recursive: true });
    writeFileSync(join(reportDirectory, 'loop-analysis.md'), '# Analysis\n');
    writeFileSync(jobPath, JSON.stringify({
      version: 1, projectCwd, sourceRunDirectory: join(projectDir, 'runs', 'source'),
      output: 'file', parentPid: process.pid, runtimeAssignment: 'cost',
    }), { mode: 0o600 });
    const observedProvider = vi.fn();
    doubles.executeWorkflow.mockImplementation(async (workflow, _task, cwd, options) => {
      const { prepareWorkflowProviderEnvironment } = await import('../infra/config/runtime-provider/execution-preparation.js');
      observedProvider(prepareWorkflowProviderEnvironment(options.projectCwd, cwd, workflow, options).providerEnvironment);
      return { success: true, reportDirectory };
    });
    const { executeLoopAnalysisJob } = await import('../features/tasks/execute/loopAnalysisWorker.js');

    await executeLoopAnalysisJob(jobPath);

    expect(observedProvider).toHaveBeenCalledWith(expect.objectContaining({
      provider: 'codex', model: 'cost-model', providerOptions: { codex: { reasoningEffort: 'low' } },
    }));
  });

  it('persists an unavailable worker assignment failure before analysis starts', async () => {
    const jobPath = join(projectCwd, 'analysis.job.json');
    writeFileSync(jobPath, JSON.stringify({
      version: 1, projectCwd, sourceRunDirectory: join(projectDir, 'runs', 'source'),
      output: 'file', parentPid: process.pid, runtimeAssignment: 'typo',
    }), { mode: 0o600 });
    const { runLoopAnalysisWorker } = await import('../features/tasks/execute/loopAnalysisWorker.js');

    await expect(runLoopAnalysisWorker(jobPath)).rejects.toThrow('typo');

    expect(doubles.executeWorkflow).not.toHaveBeenCalled();
    const failures = readFileSync(join(projectCwd, 'worker-errors.jsonl'), 'utf8').trim().split('\n')
      .map((line) => JSON.parse(line) as { error: string });
    expect(failures).toHaveLength(1);
    expect(failures[0]?.error).toContain('typo');
  });

  it.each([
    ['unknown name', 'typo', 'defined'],
    ['assignments omitted', 'cost', 'no-assignments'],
    ['legacy provider', 'cost', 'legacy'],
    ['inactive provider', 'cost', 'inactive'],
    ['MCP without provider', 'cost', 'mcp-only'],
  ])('rejects %s before initialization writes or the command action starts', async (_label, name, mode) => {
    await prepareFirstRun();
    if (mode === 'no-assignments') writeRuntime(projectDir, { version: 1, provider: {
      defaults: { profile: 'base' }, profiles: { base: { provider: 'mock' } },
    } });
    if (mode === 'legacy') {
      writeRuntime(projectDir, { version: 1 });
    }
    if (mode === 'inactive') writeRuntime(projectDir, { version: 1, provider: {} });
    if (mode === 'mcp-only') writeRuntime(projectDir, { version: 1, mcp: {
      servers: { tools: { command: 'test-tools' } },
    } });
    const { initializeCliExecutionContext } = await import('../app/cli/initialization.js');
    const action = vi.fn();
    const command = new Command().option('--runtime-assignment <name>')
      .hook('preAction', (root) => initializeCliExecutionContext(root, '1.0.0')).action(action);

    const startup = command.parseAsync(['--runtime-assignment', name], { from: 'user' });
    await expect(startup).rejects.toThrow(name);
    await expect(startup).rejects.toThrow(mode === 'defined' ? 'cost' : /no assignments/i);

    expect(doubles.selectOption).not.toHaveBeenCalled();
    expect(doubles.promptInput).not.toHaveBeenCalled();
    expect(existsSync(join(globalDir, 'config.yaml'))).toBe(false);
    expect(existsSync(join(globalDir, 'runtime.yaml'))).toBe(false);
    expect(action).not.toHaveBeenCalled();
    expect(doubles.initGlobalDirs).not.toHaveBeenCalled();
    expect(doubles.initProjectDirs).not.toHaveBeenCalled();
  });

  it('keeps runtime and config files unchanged and does not carry selection into an unspecified invocation', async () => {
    const files = [join(globalDir, 'config.yaml'), join(projectDir, 'config.yaml'), join(projectDir, 'runtime.yaml')];
    const original = files.map((file) => readFileSync(file, 'utf8'));
    await initialize('cost');
    expect(await workflowEnvironment()).toMatchObject({ provider: 'codex', model: 'cost-model' });

    await initialize();

    expect(await workflowEnvironment()).toMatchObject({ provider: 'mock', model: 'directory-model' });
    expect(files.map((file) => readFileSync(file, 'utf8'))).toEqual(original);
  });

  it('uses the task runtime assignment inside withTaskRuntimeAssignment', async () => {
    writeTaskAssignmentRuntime();
    const { initializeRuntimeAssignmentInvocation, resolvedProfile, withTaskRuntimeAssignment } =
      await taskAssignmentResolver();
    initializeRuntimeAssignmentInvocation(projectCwd, undefined);

    expect(resolvedProfile()).toBe('base');
    expect(withTaskRuntimeAssignment('b', resolvedProfile)).toBe('cost');
    expect(resolvedProfile()).toBe('base');

    initializeRuntimeAssignmentInvocation(projectCwd, undefined);
  });

  it('keeps the CLI runtime assignment over the task runtime assignment', async () => {
    writeTaskAssignmentRuntime();
    await initialize('a');
    const {
      getInvocationRuntimeAssignment,
      initializeRuntimeAssignmentInvocation,
      resolvedProfile,
      withTaskRuntimeAssignment,
    } = await taskAssignmentResolver();

    expect(getInvocationRuntimeAssignment()).toBe('a');
    expect(withTaskRuntimeAssignment('b', resolvedProfile)).toBe('base');
    expect(withTaskRuntimeAssignment('b', () => getInvocationRuntimeAssignment())).toBe('a');

    initializeRuntimeAssignmentInvocation(projectCwd, undefined);
  });

  it('returns the task runtime assignment from getInvocationRuntimeAssignment', async () => {
    const { getInvocationRuntimeAssignment, initializeRuntimeAssignmentInvocation, withTaskRuntimeAssignment } =
      await taskAssignmentResolver();
    initializeRuntimeAssignmentInvocation(projectCwd, undefined);

    expect(getInvocationRuntimeAssignment()).toBeUndefined();
    expect(withTaskRuntimeAssignment('b', () => getInvocationRuntimeAssignment())).toBe('b');

    initializeRuntimeAssignmentInvocation(projectCwd, undefined);
  });

  it('does not leak the task runtime assignment between concurrent actions', async () => {
    const { getInvocationRuntimeAssignment, initializeRuntimeAssignmentInvocation, withTaskRuntimeAssignment } =
      await taskAssignmentResolver();
    initializeRuntimeAssignmentInvocation(projectCwd, undefined);

    const results = await Promise.all([
      withTaskRuntimeAssignment('a', async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return getInvocationRuntimeAssignment();
      }),
      withTaskRuntimeAssignment('b', async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
        return getInvocationRuntimeAssignment();
      }),
    ]);

    expect(results).toEqual(['a', 'b']);

    initializeRuntimeAssignmentInvocation(projectCwd, undefined);
  });

  it('keeps the outer task runtime assignment when undefined is given', async () => {
    const { getInvocationRuntimeAssignment, initializeRuntimeAssignmentInvocation, withTaskRuntimeAssignment } =
      await taskAssignmentResolver();
    initializeRuntimeAssignmentInvocation(projectCwd, undefined);

    expect(withTaskRuntimeAssignment('b', () =>
      withTaskRuntimeAssignment(undefined, () => getInvocationRuntimeAssignment()))).toBe('b');

    initializeRuntimeAssignmentInvocation(projectCwd, undefined);
  });

  it('rejects an unknown task runtime assignment', async () => {
    writeTaskAssignmentRuntime();
    const { initializeRuntimeAssignmentInvocation, resolveInvocationRuntimeProviderFileWithOrigins, withTaskRuntimeAssignment } =
      await taskAssignmentResolver();
    const { getGlobalConfigDir, getProjectConfigDir } = await import('../infra/config/paths.js');
    const paths = { globalConfigDir: getGlobalConfigDir(), projectConfigDir: getProjectConfigDir(projectCwd) };
    initializeRuntimeAssignmentInvocation(projectCwd, undefined);

    expect(() => withTaskRuntimeAssignment('missing', () =>
      resolveInvocationRuntimeProviderFileWithOrigins(paths)))
      .toThrow('Cannot select runtime assignment "missing"');

    initializeRuntimeAssignmentInvocation(projectCwd, undefined);
  });

  it('applies the task runtime assignment to a CLI runtime file', async () => {
    const selectedFile = 'runtime.task.yaml';
    writeFileSync(join(projectCwd, selectedFile), stringifyYaml({
      version: 1,
      companion: { enabled: false },
      loop_analysis: { enabled: true, output: 'file' },
      provider: {
        defaults: { assignment: 'a' },
        profiles: {
          base: { provider: 'mock', model: 'selected-base-model' },
          cost: { provider: 'codex', model: 'selected-cost-model' },
        },
        assignments: {
          a: { defaults: { profile: 'cost' } },
          b: { defaults: { profile: 'base' } },
        },
        directories: {},
      },
    }));
    const { initializeRuntimeAssignmentInvocation, resolvedProfile, withTaskRuntimeAssignment } =
      await taskAssignmentResolver();
    initializeRuntimeAssignmentInvocation(projectCwd, undefined, selectedFile);

    expect(withTaskRuntimeAssignment('b', resolvedProfile)).toBe('base');
    expect(withTaskRuntimeAssignment('a', resolvedProfile)).toBe('cost');

    initializeRuntimeAssignmentInvocation(projectCwd, undefined);
  });

  it('rejects an unknown task runtime assignment at save time without adding the task', async () => {
    writeSingleAssignmentRuntime();
    const { saveEnqueuedTaskFile } = await import('../infra/task/enqueuedTaskFile.js');

    await expect(saveEnqueuedTaskFile(projectCwd, 'Task: unknown runtime assignment', {
      runtimeAssignment: 'missing',
    })).rejects.toThrow('Cannot select runtime assignment "missing"');

    expect(existsSync(join(projectDir, 'tasks.yaml'))).toBe(false);
  });

  it('rejects an unknown saved task runtime assignment even with a CLI assignment', async () => {
    writeSingleAssignmentRuntime();
    await initialize('a');
    const { saveEnqueuedTaskFile } = await import('../infra/task/enqueuedTaskFile.js');

    await expect(saveEnqueuedTaskFile(projectCwd, 'Task with unknown assignment', {
      runtimeAssignment: 'missing',
    })).rejects.toThrow('Cannot select runtime assignment "missing"');

    expect(existsSync(join(projectDir, 'tasks.yaml'))).toBe(false);
    expect(existsSync(join(projectDir, 'tasks'))).toBe(false);
  });

  it('uses the directory assignment to check and name a child task saved without an assignment', async () => {
    const { getProvider, call, checkProviders } = await observeTaskSaveProviders();
    const { getInvocationRuntimeAssignment, withTaskRuntimeAssignment } = await taskAssignmentResolver();
    const { saveEnqueuedTaskFile } = await import('../infra/task/enqueuedTaskFile.js');

    const created = await withTaskRuntimeAssignment('cost', async () => {
      const result = await saveEnqueuedTaskFile(projectCwd, 'Child task');
      expect(getInvocationRuntimeAssignment()).toBe('cost');
      return result;
    });

    expect(checkProviders).toHaveBeenNthCalledWith(1, new Set(['mock']), undefined, undefined);
    expect(checkProviders).toHaveBeenNthCalledWith(2, ['mock'], undefined);
    expect(getProvider).toHaveBeenCalledWith('mock');
    expect(call).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ model: 'directory-model' }));
    expect(parseYaml(readFileSync(created.tasksFile, 'utf8')).tasks[0]).not.toHaveProperty('runtime_assignment');
  });

  it.skipIf(process.platform === 'win32')('saves a task whose workflow reads a project policy through a linked .takt', async ({ onTestFinished }) => {
    await observeTaskSaveProviders();
    const workflow = 'linked-project-policy';
    const workflows = join(projectDir, 'workflows');
    const policies = join(projectDir, 'facets', 'policies');
    mkdirSync(workflows, { recursive: true });
    mkdirSync(policies, { recursive: true });
    writeFileSync(join(policies, 'local-review.md'), 'Review locally.\n\n{{machine_check:ai-antipattern/redundant-optional-call}}\n');
    writeFileSync(join(workflows, `${workflow}.yaml`), stringifyYaml({
      name: workflow,
      steps: [{
        name: 'review',
        instruction: 'Review the source.',
        policy: 'local-review',
        rules: [{ condition: 'when(true)', next: 'COMPLETE' }],
      }],
    }));
    const external = mkdtempSync(join(tmpdir(), 'takt-task-linked-config-'));
    onTestFinished(() => rmSync(external, { recursive: true, force: true }));
    const target = join(external, '.takt');
    renameSync(projectDir, target);
    symlinkSync(target, projectDir, 'dir');
    const { saveEnqueuedTaskFile } = await import('../infra/task/enqueuedTaskFile.js');

    const created = await saveEnqueuedTaskFile(projectCwd, 'Review the source', { workflow });

    expect(created.tasksFile).toBe(join(projectDir, 'tasks.yaml'));
    expect(parseYaml(readFileSync(join(target, 'tasks.yaml'), 'utf8')).tasks[0]).toMatchObject({
      name: created.taskName,
      workflow,
    });
  });

  it('checks workflow and naming providers in the saved task runtime assignment', async () => {
    const { getProvider, call, checkProviders } = await observeTaskSaveProviders();
    const { saveTaskFile } = await import('../features/tasks/add/index.js');

    const created = await saveTaskFile(projectCwd, 'Task with explicit assignment', { runtimeAssignment: 'cost' });

    expect(checkProviders).toHaveBeenNthCalledWith(1, new Set(['codex']), undefined, undefined);
    expect(checkProviders).toHaveBeenNthCalledWith(2, ['codex'], undefined, undefined);
    expect(getProvider).toHaveBeenCalledWith('codex');
    expect(call).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ model: 'cost-model' }));
    expect(parseYaml(readFileSync(created.tasksFile, 'utf8')).tasks[0]).toMatchObject({ runtime_assignment: 'cost' });
  });

  it('raises a dedicated error type with unchanged message for an unknown assignment', async () => {
    writeSingleAssignmentRuntime();
    const { initializeRuntimeAssignmentInvocation, resolveInvocationRuntimeProviderFileWithOrigins, withTaskRuntimeAssignment } =
      await taskAssignmentResolver();
    const { RuntimeAssignmentSelectionError } = await import('../infra/config/runtime-provider/loader.js');
    const { getGlobalConfigDir, getProjectConfigDir } = await import('../infra/config/paths.js');
    const paths = { globalConfigDir: getGlobalConfigDir(), projectConfigDir: getProjectConfigDir(projectCwd) };
    initializeRuntimeAssignmentInvocation(projectCwd, undefined);

    let captured: unknown;
    try {
      withTaskRuntimeAssignment('missing', () => resolveInvocationRuntimeProviderFileWithOrigins(paths));
    } catch (error) {
      captured = error;
    }

    expect(captured).toBeInstanceOf(RuntimeAssignmentSelectionError);
    expect((captured as InstanceType<typeof RuntimeAssignmentSelectionError>).assignmentName).toBe('missing');
    expect((captured as Error).message).toBe('Cannot select runtime assignment "missing". Available assignments: a.');

    initializeRuntimeAssignmentInvocation(projectCwd, undefined);
  });

  it.each([
    ['provider.defaults.assignment', (fixture: ReturnType<typeof runtimeFixture>) => ({ ...fixture, provider: {
      ...fixture.provider, directories: {}, defaults: { assignment: 'missing' },
    } })],
    ['provider.directories', (fixture: ReturnType<typeof runtimeFixture>) => ({ ...fixture, provider: {
      ...fixture.provider, defaults: { profile: 'base' }, directories: { [projectCwd]: 'missing' },
    } })],
  ])('keeps a non-assignment configuration error for %s as a plain Error', async (_label, build) => {
    writeRuntime(projectDir, build(runtimeFixture()));
    const { initializeRuntimeAssignmentInvocation, resolveInvocationRuntimeProviderFileWithOrigins, withTaskRuntimeAssignment } =
      await taskAssignmentResolver();
    const { RuntimeAssignmentSelectionError } = await import('../infra/config/runtime-provider/loader.js');
    const { getGlobalConfigDir, getProjectConfigDir } = await import('../infra/config/paths.js');
    const paths = { globalConfigDir: getGlobalConfigDir(), projectConfigDir: getProjectConfigDir(projectCwd) };
    initializeRuntimeAssignmentInvocation(projectCwd, undefined);

    let captured: unknown;
    try {
      withTaskRuntimeAssignment('missing', () => resolveInvocationRuntimeProviderFileWithOrigins(paths));
    } catch (error) {
      captured = error;
    }

    expect(captured).toBeInstanceOf(Error);
    expect(captured).not.toBeInstanceOf(RuntimeAssignmentSelectionError);
    expect((captured as Error).message).toMatch(/references unknown assignment/u);

    initializeRuntimeAssignmentInvocation(projectCwd, undefined);
  });
});
