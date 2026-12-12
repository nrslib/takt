/**
 * CLI subcommand definitions
 */

import { join } from 'node:path';
import { InvalidArgumentError, type Command } from 'commander';
import type { Language } from '../../core/models/config-types.js';
import type { RoutingTelemetryStatus } from '../../infra/config/global/globalConfigAccessors.js';
import { parseFacetType, VALID_FACET_TYPES } from '../../features/config/facetTypes.js';
import { isDeletableTaskStatus, type DeletableTaskStatus } from '../../features/tasks/list/taskDeleteSelection.js';
import { getLabel } from '../../shared/i18n/index.js';
import { sanitizeTerminalText } from '../../shared/utils/text.js';
import { getErrorMessage } from '../../shared/utils/error.js';
import { withTaktVersion } from '../../shared/utils/taktVersionNote.js';
import { program } from './program.js';
import { resolveAgentOverrides, resolveWorkflowCliOption } from './helpers.js';

export function parseUiPort(value: string): number {
  if (!/^\d+$/u.test(value)) {
    throw new InvalidArgumentError('Port must be a decimal integer between 0 and 65535');
  }
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new InvalidArgumentError('Port must be an integer between 0 and 65535');
  }
  return port;
}

export type UiAction = 'start' | 'stop' | 'restart';

export function parseUiAction(value: string): UiAction {
  if (value === 'start' || value === 'stop' || value === 'restart') return value;
  throw new InvalidArgumentError('UI action must be start, stop, or restart');
}

export function parsePullRequestNumber(value: string): number {
  if (!/^\d+$/u.test(value)) {
    throw new InvalidArgumentError('Pull request number must be a positive integer');
  }
  const prNumber = Number(value);
  if (!Number.isSafeInteger(prNumber) || prNumber < 1) {
    throw new InvalidArgumentError('Pull request number must be a positive integer');
  }
  return prNumber;
}

export function parseMergeConcurrency(value: string): number {
  if (!/^\d+$/u.test(value)) throw new InvalidArgumentError('Merge concurrency must be a positive integer');
  const concurrency = Number(value);
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new InvalidArgumentError('Merge concurrency must be a positive safe integer');
  }
  return concurrency;
}

function parseMergeArgument(value: string): number | string {
  if (/^\d+$/u.test(value)) return parsePullRequestNumber(value);
  if (value.trim().length === 0) throw new InvalidArgumentError('PR selection text must not be empty');
  return value;
}

const workerCommand = program.command('worker')
  .description('Connect a remote worker to a daemon using --url and TAKT_WORKER_TOKEN or --token-file; manage registrations with add, list and remove')
  .option('--url <url>', 'Daemon URL (HTTPS is required outside localhost)')
  .option('--token <token>', 'Worker registration token (deprecated: visible to ps; use TAKT_WORKER_TOKEN or --token-file)')
  .option('--token-file <path>', 'Read the worker registration token from a file only the owner can read (mode 600)')
  .action(async (options: { url?: string; token?: string; tokenFile?: string }) => {
    if (options.url === undefined) throw new Error('Worker startup requires --url');
    const { resolveWorkerToken } = await import('../../features/workerPool/workerToken.js');
    let resolved: ReturnType<typeof resolveWorkerToken>;
    try {
      resolved = resolveWorkerToken({ token: options.token, tokenFile: options.tokenFile }, process.env);
    } catch (error) {
      process.stderr.write(`${withTaktVersion(sanitizeTerminalText(getErrorMessage(error)))}\n`);
      process.exitCode = 1;
      return;
    }
    const { token, warnings } = resolved;
    for (const warning of warnings) process.stderr.write(`${warning}\n`);
    const { startWorker } = await import('../../features/workerPool/workerCommands.js');
    await startWorker(options.url, token);
  });
workerCommand.command('add').description('Register a worker and print its token once')
  .argument('<name>', 'Worker name').option('--concurrency <number>', 'Maximum concurrent tasks', (value: string) => {
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new InvalidArgumentError('Worker concurrency must be a nonnegative safe integer');
    return Number(value);
  }).action(async (name: string, options: { concurrency?: number }) => {
    if (options.concurrency === undefined) throw new Error('Worker registration requires --concurrency');
    const { addWorker } = await import('../../features/workerPool/workerCommands.js');
    await addWorker(name, options.concurrency);
  });
workerCommand.command('list').description('List worker names and concurrency without tokens').action(async () => {
  const { listWorkers } = await import('../../features/workerPool/workerCommands.js');
  await listWorkers();
});
workerCommand.command('remove').description('Remove a worker registration and disconnect it')
  .argument('<name>', 'Worker name').action(async (name: string) => {
    const { removeWorker } = await import('../../features/workerPool/workerCommands.js');
    await removeWorker(name);
  });

program
  .command('daemon')
  .description('Run the manager daemon (started automatically by takt manager; use takt daemon stop to stop it)')
  .option('--resident', 'Keep the daemon running without work or TUI connections', false)
  .action(async (options: { resident: boolean }) => {
    const { runDaemonForeground } = await import('../../features/daemon/lifecycle.js');
    await runDaemonForeground(options.resident);
  })
  .command('stop')
  .description('Stop the manager daemon')
  .action(async () => {
    const { stopDaemon } = await import('../../features/daemon/lifecycle.js');
    await stopDaemon();
  });

program
  .command('director')
  .description('Open the director conversation TUI')
  .action(async () => {
    const { getCliExecutionContext } = await import('./initialization.js');
    const { runDirector } = await import('../../features/director/runDirector.js');
    await runDirector({ cwd: getCliExecutionContext().cwd, agentOverrides: resolveAgentOverrides(program) });
  });

program
  .command('manager')
  .description('Open the manager conversation TUI')
  .action(async () => {
    const { getCliExecutionContext } = await import('./initialization.js');
    const { runManager } = await import('../../features/manager/runManager.js');
    await runManager({ cwd: getCliExecutionContext().cwd, agentOverrides: resolveAgentOverrides(program) });
  });

program
  .command('run')
  .description('Run all pending tasks from .takt/tasks.yaml')
  .option('--ignore-exceed', 'Ignore workflow max_steps and continue running tasks')
  .action(async (_opts, command) => {
    const { getCliExecutionContext } = await import('./initialization.js');
    const { runAllTasks } = await import('../../features/tasks/execute/runAllTasks.js');
    const opts = command.optsWithGlobals();
    await runAllTasks(getCliExecutionContext().cwd, {
      ...resolveAgentOverrides(program),
      ...(opts.ignoreExceed === true ? { ignoreExceed: true } : {}),
    });
  });

program
  .command('install')
  .description('Install a managed provider runtime')
  .argument('[component]', 'Provider runtime to install (claude-sdk, codex, opencode, pi, deepseek-harness)')
  .option('--force', 'Reinstall the managed runtime even when it passes integrity checks')
  .action(async (component?: string, opts?: { force?: boolean }) => {
    if (component === undefined) {
      if (opts?.force === true) throw new Error('--force requires deepseek-harness');
      const { executeDefaultAction } = await import('./routing.js');
      await executeDefaultAction('install');
      return;
    }
    const { managedProviderFor } = await import('../../infra/managed-providers/definitions.js');
    const provider = managedProviderFor(component);
    if (provider === undefined) {
      throw new Error(`Unsupported install target: ${component}`);
    }
    const controller = new AbortController();
    let interrupted: NodeJS.Signals | undefined;
    const onSigint = (): void => {
      if (interrupted !== undefined) return;
      interrupted = 'SIGINT';
      controller.abort(new Error(`${provider} installation interrupted by SIGINT.`));
    };
    const onSigterm = (): void => {
      if (interrupted !== undefined) return;
      interrupted = 'SIGTERM';
      controller.abort(new Error(`${provider} installation interrupted by SIGTERM.`));
    };
    process.on('SIGINT', onSigint);
    process.on('SIGTERM', onSigterm);
    try {
      const { installProvider } = await import('../../infra/managed-providers/loader.js');
      const { success } = await import('../../shared/ui/index.js');
      await installProvider(provider, { signal: controller.signal, force: opts?.force === true });
      if (interrupted !== undefined) return;
      success(`${provider} SDK/runtime is ready.`);
    } catch (error) {
      if (interrupted === undefined) throw error;
    } finally {
      process.removeListener('SIGINT', onSigint);
      process.removeListener('SIGTERM', onSigterm);
      if (interrupted !== undefined) process.exitCode = interrupted === 'SIGINT' ? 130 : 143;
    }
  });

program
  .command('update')
  .description('Update installed managed providers to the versions pinned by TAKT')
  .argument('[provider]', 'Update one provider; omit to update all installed providers with version drift')
  .action(async (component?: string) => {
    const { MANAGED_PROVIDERS, managedProviderFor } = await import('../../infra/managed-providers/definitions.js');
    const provider = component === undefined ? undefined : managedProviderFor(component);
    if (component !== undefined && provider === undefined) throw new Error(`Unsupported update target: ${component}`);
    const { inspectProviderInstallation, installProvider } = await import('../../infra/managed-providers/loader.js');
    const controller = new AbortController();
    let interrupted: NodeJS.Signals | undefined;
    const onSigint = (): void => { interrupted ??= 'SIGINT'; controller.abort(new Error('Managed provider update interrupted.')); };
    const onSigterm = (): void => { interrupted ??= 'SIGTERM'; controller.abort(new Error('Managed provider update interrupted.')); };
    process.on('SIGINT', onSigint);
    process.on('SIGTERM', onSigterm);
    try {
      for (const target of provider === undefined ? MANAGED_PROVIDERS : [provider]) {
        controller.signal.throwIfAborted();
        const inspected = await inspectProviderInstallation(target);
        if (inspected.state === 'incompatible') throw inspected.cause;
        if (inspected.state === 'stale') await installProvider(target, { signal: controller.signal });
      }
    } catch (error) {
      if (interrupted === undefined) throw error;
    } finally {
      process.removeListener('SIGINT', onSigint);
      process.removeListener('SIGTERM', onSigterm);
      if (interrupted !== undefined) process.exitCode = interrupted === 'SIGINT' ? 130 : 143;
    }
  });

program
  .command('caccia')
  .description('Wait for and resolve CodeRabbit review threads on a pull request')
  .argument('<pr-number>', 'Pull request number', parsePullRequestNumber)
  .action(async (prNumber: number) => {
    const { getCliExecutionContext } = await import('./initialization.js');
    const { getLabel } = await import('../../shared/i18n/index.js');
    const { resolveConfigValue } = await import('../../infra/config/index.js');
    const { resolveCacciaSettings, runCaccia } = await import('../../features/caccia/index.js');
    const { info, success, warn, error: logError } = await import('../../shared/ui/index.js');
    const { getErrorMessage, sanitizeTerminalText } = await import('../../shared/utils/index.js');
    const projectCwd = getCliExecutionContext().cwd;
    let language: Language | undefined;

    try {
      language = resolveConfigValue(projectCwd, 'language');
      const result = await runCaccia({
        entry: 'standalone',
        prNumber,
        projectCwd,
        settings: resolveCacciaSettings(resolveConfigValue(projectCwd, 'caccia')),
      });
      if (result.outcome === 'success') {
        success(getLabel('caccia.success', language));
      } else if (result.outcome === 'limit') {
        logError(getLabel('caccia.limit', language, { count: String(result.unresolvedCount) }));
      } else if (result.outcome === 'skipped') {
        if (result.reason === undefined) {
          throw new Error('Caccia skipped without a reason');
        }
        warn(getLabel('caccia.skipped', language, { reason: sanitizeTerminalText(result.reason) }));
      } else {
        info(getLabel('caccia.notRun', language));
      }
      process.exitCode = result.exitCode ?? 1;
    } catch (err) {
      logError(getLabel('caccia.failed', language, { error: sanitizeTerminalText(getErrorMessage(err)) }));
      process.exitCode = 1;
    }
  });

program
  .command('watch')
  .description('Watch for tasks and auto-execute')
  .option('--ignore-exceed', 'Ignore workflow max_steps and continue running tasks')
  .action(async (_opts, command) => {
    const { getCliExecutionContext } = await import('./initialization.js');
    const { watchTasks } = await import('../../features/tasks/watch/index.js');
    const opts = command.optsWithGlobals();
    await watchTasks(getCliExecutionContext().cwd, {
      ...resolveAgentOverrides(program),
      ...(opts.ignoreExceed === true ? { ignoreExceed: true } : {}),
    });
  });

program
  .command('merge')
  .description('Run a merge workflow for a pull request or one batch of open pull requests')
  .argument('[pr-number-or-text]', 'Pull request number (ignores selection conditions) or AI selection text', parseMergeArgument)
  .allowExcessArguments(false)
  .option('--author <login>', 'Filter by author')
  .option('--label <label>', 'Require every specified label', (value: string, previous: string[]) => [...previous, value], [])
  .option('--base <branch>', 'Filter by base branch')
  .option('--head <pattern>', 'Filter by head branch (* wildcard)')
  .option('--managed-by-takt', 'Select TAKT-managed pull requests')
  .option('--include-forks', 'Include pull requests from forks (requires threat checks)')
  .option('--include-draft', 'Include draft pull requests')
  .option('--workflow <name-or-path>', 'Workflow to execute')
  .option('--concurrency <count>', 'Maximum concurrent pull request workflows', parseMergeConcurrency)
  .action(async (prNumberOrText: number | string | undefined, opts) => {
    const { getCliExecutionContext } = await import('./initialization.js');
    const { resolveConfigValue } = await import('../../infra/config/index.js');
    const { runMerge, resolveMergeSettings } = await import('../../features/merge/index.js');
    const { info, error: logError } = await import('../../shared/ui/index.js');
    const { getErrorMessage, sanitizeTerminalText } = await import('../../shared/utils/index.js');
    const projectCwd = getCliExecutionContext().cwd;
    const where = {
      ...(opts.author === undefined ? {} : { author: opts.author }),
      ...(opts.label.length === 0 ? {} : { labels: opts.label }),
      ...(opts.base === undefined ? {} : { base_branch: opts.base }),
      ...(opts.head === undefined ? {} : { head_branch: opts.head }),
      ...(opts.managedByTakt === undefined ? {} : { managed_by_takt: opts.managedByTakt }),
    };
    try {
      const settings = resolveMergeSettings(resolveConfigValue(projectCwd, 'merge'));
      const result = await runMerge({
        projectCwd, settings,
        prNumber: typeof prNumberOrText === 'number' ? prNumberOrText : undefined,
        ...(typeof prNumberOrText === 'string' ? {
          selectionText: prNumberOrText,
          onSelectionResult: (results: readonly import('../../features/merge/selection.js').PrSelectionResult[]) => {
            for (const result of results) {
              info(result.selected
                ? `Selected PR #${result.number}: ${sanitizeTerminalText(result.reason)}`
                : `Excluded PR #${result.number}`);
            }
          },
        } : {}),
        concurrency: opts.concurrency ?? settings.concurrency,
        workflow: opts.workflow, includeDraft: opts.includeDraft, includeForks: opts.includeForks,
        ...(Object.keys(where).length === 0 ? {} : { where }),
      });
      info(`Processed: ${result.processedCount}, merged: ${result.mergedCount}, prepared: ${result.preparedCount}`);
      process.exitCode = result.exitCode;
    } catch (error) {
      logError(sanitizeTerminalText(getErrorMessage(error)));
      process.exitCode = 1;
    }
  });

program
  .command('add')
  .description('Add a new task')
  .argument('[task]', 'Task description or issue reference (e.g. "#28")')
  .action(async (task: string | undefined, commandOrOpts?: Command | { opts?: () => Record<string, unknown> }) => {
    const { getCliExecutionContext } = await import('./initialization.js');
    const { addTask } = await import('../../features/tasks/add/index.js');
    const { error: logError } = await import('../../shared/ui/index.js');
    const optsWithGlobals = (
      commandOrOpts && 'optsWithGlobals' in commandOrOpts && typeof commandOrOpts.optsWithGlobals === 'function'
    )
      ? commandOrOpts.optsWithGlobals.bind(commandOrOpts)
      : undefined;
    const opts = optsWithGlobals
      ? optsWithGlobals()
      : (typeof commandOrOpts?.opts === 'function' ? commandOrOpts.opts() : program.opts());
    let workflow: string | undefined;
    try {
      workflow = resolveWorkflowCliOption(opts as Record<string, unknown>);
    } catch (error) {
      logError(error instanceof Error ? error.message : String(error));
      process.exit(1);
    }
    const addTaskOptions = {
      ...(opts.pr !== undefined ? { prNumber: opts.pr as number } : {}),
      ...(workflow !== undefined ? { workflow } : {}),
    };
    await addTask(
      getCliExecutionContext().cwd,
      opts.issue !== undefined ? `#${opts.issue}` : task,
      Object.keys(addTaskOptions).length > 0 ? addTaskOptions : undefined,
    );
  });

program
  .command('list')
  .description('List task branches (merge/delete)')
  .option('--non-interactive', 'Run list in non-interactive mode')
  .option('--action <action>', 'Non-interactive action (diff|sync|try|merge|delete)')
  .option('--status <status...>', getLabel('taskDeletion.statusOption'), (value: string, previous: DeletableTaskStatus[] = []) => {
    if (!isDeletableTaskStatus(value)) {
      throw new InvalidArgumentError(getLabel('taskDeletion.invalidStatus', undefined, { status: sanitizeTerminalText(value) }));
    }
    return [...previous, value];
  })
  .option('--goal <goalId>', getLabel('taskDeletion.goalOption'))
  .option('--format <format>', 'Output format for non-interactive list (text|json)')
  .option('--yes', 'Skip confirmation prompts in non-interactive mode')
  .action(async (_opts, command) => {
    const { getCliExecutionContext } = await import('./initialization.js');
    const { listTasks } = await import('../../features/tasks/list/index.js');
    const opts = command.optsWithGlobals();
    await listTasks(
      getCliExecutionContext().cwd,
      resolveAgentOverrides(program),
      {
        enabled: opts.nonInteractive === true,
        action: opts.action as string | undefined,
        status: opts.status as DeletableTaskStatus[] | undefined,
        goal: opts.goal as string | undefined,
        branch: opts.branch as string | undefined,
        format: opts.format as string | undefined,
        yes: opts.yes === true,
      },
    );
  });

program
  .command('resume')
  .description('Resume the latest failed or aborted direct run')
  .action(async () => {
    const { getCliExecutionContext } = await import('./initialization.js');
    const { resumeDirectRun } = await import('../../features/tasks/resume/index.js');
    await resumeDirectRun(getCliExecutionContext().cwd, resolveAgentOverrides(program));
  });

program
  .command('exec')
  .description('Start instant multi-agent exec mode')
  .argument('[preset]', 'Exec preset name')
  .option('--list', 'List exec presets')
  .action(async (preset: string | undefined, opts: { list?: boolean }) => {
    const { getCliExecutionContext } = await import('./initialization.js');
    const { runExecCommand } = await import('../../features/exec/command.js');
    await runExecCommand(getCliExecutionContext().cwd, {
      preset,
      list: opts.list === true,
      agentOverrides: resolveAgentOverrides(program),
    });
  });

program
  .command('make')
  .description('Start interactive Workflow Maker')
  .action(async () => {
    const { getCliExecutionContext } = await import('./initialization.js');
    const { runWorkflowMakerCommand } = await import('../../features/workflowMaker/index.js');
    await runWorkflowMakerCommand(getCliExecutionContext().cwd, {
      agentOverrides: resolveAgentOverrides(program),
    });
  });

program
  .command('ui')
  .description('Start, stop, or restart the local TAKT Web UI')
  .argument('[action]', 'UI action (start|stop|restart)', parseUiAction, 'start')
  .option('--port <number>', 'Local HTTP port', parseUiPort, 20525)
  .action(async (action: UiAction, opts: { port: number }) => {
    const { openWebUi, restartWebUi, stopWebUi } = await import('../../features/web-ui/index.js');
    const { info, warn } = await import('../../shared/ui/index.js');
    if (action === 'stop') {
      const result = await stopWebUi();
      info(result.disposition === 'stopped'
        ? `TAKT Web UI stopped: ${result.instance.origin}`
        : 'TAKT Web UI is not running');
      return;
    }
    warn('TAKT Web UI は実験的機能です。予告なく仕様が変更されることがあります。');
    if (action === 'restart') {
      const { origin } = await restartWebUi({ port: opts.port });
      info(`TAKT Web UI restarted: ${origin}`);
      return;
    }
    const result = await openWebUi({
      port: opts.port,
    });
    if (result.disposition === 'existing') {
      info(`TAKT Web UI is already running: ${result.instance.origin} (PID ${result.instance.pid})`);
      return;
    }
    info(`TAKT Web UI: ${result.origin}`);
  });

program
  .command('clear')
  .description('Clear agent conversation sessions')
  .action(async () => {
    const { getCliExecutionContext } = await import('./initialization.js');
    const { clearPersonaSessions } = await import('../../infra/config/project/sessionStore.js');
    const { success } = await import('../../shared/ui/index.js');
    clearPersonaSessions(getCliExecutionContext().cwd);
    success('Agent sessions cleared');
  });

program
  .command('eject')
  .description('Copy builtin workflow or facet for customization (default: project .takt/)')
  .argument('[typeOrName]', `Workflow name, or facet type (${VALID_FACET_TYPES.join(', ')})`)
  .argument('[facetName]', 'Facet name (when first arg is a facet type)')
  .option('--global', 'Eject to ~/.takt/ instead of project .takt/')
  .action(async (typeOrName: string | undefined, facetName: string | undefined, opts: { global?: boolean }) => {
    const { getCliExecutionContext } = await import('./initialization.js');
    const { ejectBuiltin, ejectFacet } = await import('../../features/config/ejectBuiltin.js');
    const ejectOptions = { global: opts.global, projectDir: getCliExecutionContext().cwd };

    if (typeOrName && facetName) {
      const facetType = parseFacetType(typeOrName);
      if (!facetType) {
        const { sanitizeTerminalText } = await import('../../shared/utils/text.js');
        console.error(withTaktVersion(`Invalid facet type: ${sanitizeTerminalText(typeOrName)}. Valid types: ${VALID_FACET_TYPES.join(', ')}`));
        process.exitCode = 1;
        return;
      }
      await ejectFacet(facetType, facetName, ejectOptions);
    } else {
      await ejectBuiltin(typeOrName, ejectOptions);
    }
  });

const reset = program
  .command('reset')
  .description('Reset settings to defaults');

reset
  .command('config')
  .description('Reset global config to builtin template (with backup)')
  .action(async () => {
    const { resetConfigToDefault } = await import('../../features/config/resetConfig.js');
    await resetConfigToDefault();
  });

reset
  .command('categories')
  .description('Reset workflow categories to builtin defaults')
  .action(async () => {
    const { getCliExecutionContext } = await import('./initialization.js');
    const { resetCategoriesToDefault } = await import('../../features/config/resetCategories.js');
    await resetCategoriesToDefault(getCliExecutionContext().cwd);
  });

program
  .command('prompt')
  .description('Preview assembled prompts for each step and phase')
  .argument('[workflow]', 'Workflow name or path (defaults to "default")')
  .action(async (workflow?: string) => {
    const { getCliExecutionContext } = await import('./initialization.js');
    const { previewPrompts } = await import('../../features/prompt/preview.js');
    await previewPrompts(
      getCliExecutionContext().cwd,
      workflow,
      resolveAgentOverrides(program),
    );
  });

program
  .command('export-cc')
  .description('Export takt workflows/agents as Claude Code Skill (~/.claude/)')
  .action(async () => {
    const { deploySkill } = await import('../../features/config/deploySkill.js');
    await deploySkill();
  });

program
  .command('export-codex')
  .description('Export takt workflows/agents as Codex Skill (~/.agents/)')
  .action(async () => {
    const { deploySkillCodex } = await import('../../features/config/deploySkillCodex.js');
    await deploySkillCodex();
  });

program
  .command('catalog')
  .description('List available facets (personas, policies, knowledge, instructions, output-contracts)')
  .argument('[type]', 'Facet type to list')
  .action(async (type?: string) => {
    const { getCliExecutionContext } = await import('./initialization.js');
    const { showCatalog } = await import('../../features/catalog/catalogFacets.js');
    showCatalog(getCliExecutionContext().cwd, type);
  });

const workflow = program
  .command('workflow')
  .description('Workflow authoring utilities');

workflow
  .command('init')
  .description('Initialize a new workflow scaffold')
  .argument('<name>', 'Workflow name')
  .option('--description <text>', 'Workflow description')
  .option('--steps <count>', 'Initial number of steps', (value: string) => parseInt(value, 10))
  .option('--template <kind>', 'Template kind (minimal|faceted)')
  .option('--global', 'Create in ~/.takt/workflows instead of project .takt/workflows')
  .action(async (name: string, opts: {
    description?: string;
    global?: boolean;
    steps?: number;
    template?: 'minimal' | 'faceted';
  }) => {
    const { getCliExecutionContext } = await import('./initialization.js');
    const { initWorkflowCommand } = await import('../../features/workflowAuthoring/init.js');
    await initWorkflowCommand(name, {
      description: opts.description,
      global: opts.global,
      steps: opts.steps,
      template: opts.template,
      projectDir: getCliExecutionContext().cwd,
    });
  });

workflow
  .command('doctor')
  .description('Validate workflow definitions')
  .argument('[targets...]', 'Workflow names or YAML paths')
  .action(async (targets: string[] | undefined) => {
    const { getCliExecutionContext } = await import('./initialization.js');
    const { doctorWorkflowCommand } = await import('../../features/workflowAuthoring/doctor.js');
    await doctorWorkflowCommand(
      targets ?? [],
      getCliExecutionContext().cwd,
      resolveAgentOverrides(program),
    );
  });

workflow
  .command('inspect')
  .description('Inspect workflow configuration and resolution sources')
  .argument('[target]', 'Workflow name or YAML path')
  .action(async (target?: string) => {
    const { getCliExecutionContext } = await import('./initialization.js');
    const { inspectWorkflowCommand } = await import('../../features/workflowAuthoring/inspect.js');
    await inspectWorkflowCommand(
      target,
      getCliExecutionContext().cwd,
      resolveAgentOverrides(program),
    );
  });

const workflowBundle = workflow
  .command('bundle')
  .description('Manage immutable workflow execution bundles');

workflowBundle
  .command('attach')
  .description('Attach a bundle to a legacy run from an explicit historical source tree')
  .argument('<run>', 'Legacy run slug')
  .option('--source-root <path>', 'Historical checkout or source archive root')
  .option('--root-workflow <path>', 'Root workflow YAML path inside the historical source root')
  .option('--dry-run', 'Validate the historical bundle without publishing it')
  .action(async (run: string, opts: { sourceRoot?: string; rootWorkflow?: string; dryRun?: boolean }) => {
    if (opts.sourceRoot === undefined || opts.rootWorkflow === undefined) {
      throw new Error('workflow bundle attach requires --source-root and --root-workflow');
    }
    const { getCliExecutionContext } = await import('./initialization.js');
    const { attachLegacyWorkflowExecutionBundle } = await import('../../features/workflowAuthoring/attachExecutionBundle.js');
    const { success } = await import('../../shared/ui/index.js');
    const result = attachLegacyWorkflowExecutionBundle({
      projectDir: getCliExecutionContext().cwd,
      runSlug: run,
      sourceRoot: opts.sourceRoot,
      rootWorkflow: opts.rootWorkflow,
      dryRun: opts.dryRun === true,
    });
    success(opts.dryRun === true
      ? `Validated workflow execution bundle for ${result.runSlug} (${result.nodeCount} nodes)`
      : `Attached workflow execution bundle to ${result.runSlug} (${result.nodeCount} nodes)`);
  });

const metrics = program
  .command('metrics')
  .description('Show analytics metrics');

metrics
  .command('review')
  .description('Show review quality metrics')
  .option('--since <duration>', 'Time window (e.g. "7d", "30d")', '30d')
  .action(async (opts: { since: string }) => {
    const { getCliExecutionContext } = await import('./initialization.js');
    const { getGlobalConfigDir } = await import('../../infra/config/paths.js');
    const { resolveConfigValue } = await import('../../infra/config/resolveConfigValue.js');
    const { computeReviewMetrics, formatReviewMetrics, parseSinceDuration } = await import('../../features/analytics/metrics.js');
    const { info } = await import('../../shared/ui/index.js');
    const analytics = resolveConfigValue(getCliExecutionContext().cwd, 'analytics');
    const eventsDir = analytics?.eventsPath ?? join(getGlobalConfigDir(), 'analytics', 'events');
    const durationMs = parseSinceDuration(opts.since);
    const sinceMs = Date.now() - durationMs;
    const result = computeReviewMetrics(eventsDir, sinceMs);
    info(formatReviewMetrics(result));
  });

program
  .command('purge')
  .description('Purge old analytics event files')
  .option('--retention-days <days>', 'Retention period in days', '30')
  .action(async (opts: { retentionDays: string }) => {
    const { getCliExecutionContext } = await import('./initialization.js');
    const { getGlobalConfigDir } = await import('../../infra/config/paths.js');
    const { resolveConfigValue } = await import('../../infra/config/resolveConfigValue.js');
    const { purgeOldEvents } = await import('../../features/analytics/purge.js');
    const { info, success } = await import('../../shared/ui/index.js');
    const analytics = resolveConfigValue(getCliExecutionContext().cwd, 'analytics');
    const eventsDir = analytics?.eventsPath ?? join(getGlobalConfigDir(), 'analytics', 'events');
    const retentionDays = analytics?.retentionDays ?? parseInt(opts.retentionDays, 10);
    const deleted = purgeOldEvents(eventsDir, retentionDays, new Date());
    if (deleted.length === 0) {
      info('No files to purge.');
    } else {
      const { sanitizeTerminalText } = await import('../../shared/utils/text.js');
      success(`Purged ${deleted.length} file(s): ${sanitizeTerminalText(deleted.join(', '))}`);
    }
  });

const telemetry = program
  .command('telemetry')
  .description('Manage TAKT local routing event recording');

telemetry
  .command('status')
  .description('Show local routing event recording status')
  .action(async () => {
    const { getCliExecutionContext } = await import('./initialization.js');
    const { getRoutingTelemetryStatus } = await import('../../infra/config/global/globalConfigAccessors.js');
    const { info } = await import('../../shared/ui/index.js');
    info(formatRoutingTelemetryStatus(getRoutingTelemetryStatus(getCliExecutionContext().cwd)));
  });

telemetry
  .command('enable')
  .description('Enable local routing event recording')
  .action(async () => {
    const { getCliExecutionContext } = await import('./initialization.js');
    const { enableRoutingTelemetry } = await import('../../infra/config/global/globalConfigAccessors.js');
    const { info } = await import('../../shared/ui/index.js');
    const status = enableRoutingTelemetry(getCliExecutionContext().cwd);
    info(formatRoutingTelemetryStatus(status));
  });

telemetry
  .command('disable')
  .description('Disable local routing event recording')
  .action(async () => {
    const { getCliExecutionContext } = await import('./initialization.js');
    const { disableRoutingTelemetry } = await import('../../infra/config/global/globalConfigAccessors.js');
    const { success } = await import('../../shared/ui/index.js');
    const status = disableRoutingTelemetry(getCliExecutionContext().cwd);
    success(formatRoutingTelemetryStatus(status));
  });

const repertoire = program
  .command('repertoire')
  .description('Manage repertoire packages');

repertoire
  .command('add')
  .description('Install a repertoire package from GitHub')
  .argument('<spec>', 'Package spec (e.g. github:{owner}/{repo}@{ref})')
  .action(async (spec: string) => {
    const { repertoireAddCommand } = await import('../../commands/repertoire/add.js');
    await repertoireAddCommand(spec);
  });

repertoire
  .command('remove')
  .description('Remove an installed repertoire package')
  .argument('<scope>', 'Package scope (e.g. @{owner}/{repo})')
  .action(async (scope: string) => {
    const { repertoireRemoveCommand } = await import('../../commands/repertoire/remove.js');
    await repertoireRemoveCommand(scope);
  });

repertoire
  .command('list')
  .description('List installed repertoire packages')
  .action(async () => {
    const { repertoireListCommand } = await import('../../commands/repertoire/list.js');
    await repertoireListCommand();
  });

function formatRoutingTelemetryStatus(status: RoutingTelemetryStatus): string {
  const state = status.localRecordingEnabled ? 'enabled' : 'disabled';
  return `Routing decision recording is local only and writes to .takt/events. Local recording: ${state}.`;
}
