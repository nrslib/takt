/**
 * Commander program setup
 *
 * Creates the Command instance, registers global options,
 * and sets up the preAction hook for initialization.
 */

import { Command, InvalidArgumentError, Option } from 'commander';
import { packageVersion } from '../../shared/package-info.js';
import { PROVIDER_TYPES, type ProviderType } from '../../shared/types/provider.js';
import { runUpdateCheck } from './updateCheck.js';
import { UPDATE_NOTIFIER_DISABLED_ARG } from '../../shared/utils/updateNotifierProcess.js';
import { withTaktVersion } from '../../shared/utils/taktVersionNote.js';

const cliVersion = packageVersion;

export { cliVersion };

export const program = new Command();
program.exitOverride();
// Before any subcommand exists: subcommands share this output configuration.
program.configureOutput({
  outputError: (message, write) => write(`${withTaktVersion(message.trimEnd())}\n`),
});

let updateCheckStarted = false;

function parseProviderOption(value: string): ProviderType {
  const provider = PROVIDER_TYPES.find((candidate) => candidate === value);
  if (provider !== undefined) {
    return provider;
  }
  if (value === 'auto') {
    throw new InvalidArgumentError(
      'provider: auto has been removed; set --provider to a concrete provider and configure auto_routing separately.',
    );
  }
  throw new InvalidArgumentError(`Allowed choices are ${PROVIDER_TYPES.join(', ')}.`);
}

program
  .name('takt')
  .description('TAKT: TAKT Agent Koordination Topology')
  .version(cliVersion);

// --- Global options ---
program
  .option('-i, --issue <number>', 'Issue number (equivalent to #N)', (val: string) => parseInt(val, 10))
  .option('--pr <number>', 'PR number to fetch review comments and fix', (val: string) => parseInt(val, 10))
  .option('-w, --workflow <name>', 'Workflow name or path to workflow file')
  .option('-b, --branch <name>', 'Branch name (auto-generated if omitted)')
  .option('--auto-pr', 'Create PR after successful execution')
  .option('--draft', 'Create PR as draft (requires --auto-pr or auto_pr config)')
  .option('--repo <owner/repo>', 'Repository (defaults to current)')
  .addOption(new Option(
    '--provider <name>',
    `Override agent provider (${PROVIDER_TYPES.join('|')})`,
  ).choices([...PROVIDER_TYPES]).argParser(parseProviderOption))
  .addOption(new Option('--auto-strategy <strategy>', 'Auto routing strategy (cost|balanced|performance)')
    .choices(['cost', 'balanced', 'performance']))
  .option('--model <name>', 'Override agent model')
  .option('--runtime-assignment <name>', 'Select a named runtime provider assignment for this invocation')
  .option('--runtime-file <path>', 'Select a runtime provider configuration file for this invocation')
  .option('-t, --task <string>', 'Task content (as alternative to issue reference)')
  .option('--pipeline', 'Pipeline mode: non-interactive, no worktree, direct branch creation')
  .option('--skip-git', 'Skip branch creation, commit, and push (pipeline mode)')
  .option('-q, --quiet', 'Minimal output mode: suppress AI output (for CI)')
  .option(UPDATE_NOTIFIER_DISABLED_ARG, 'Disable update notifications')
  .option('-c, --continue', 'Continue from the last assistant session')
  // Declared in this order so the default stays undefined: neither flag means
  // "TUI when a terminal is attached", which routing decides.
  .option('--tui', 'Require the Ink-based TUI for the task conversation (fails without a TTY)');

program
  .argument('[task]', 'Task to execute (or issue reference like "#6")')
  .action(async (task?: string) => {
    const { executeDefaultAction } = await import('./routing.js');
    await executeDefaultAction(task);
  });

/**
 * Run pre-action hook: common initialization for all commands.
 * Exported for use in slash-command fallback logic.
 */
export async function runPreActionHook(suppressVerboseConsole = false): Promise<void> {
  const { assertConfigDirsDoNotCollide, initializeCliExecutionContext } = await import('./initialization.js');
  assertConfigDirsDoNotCollide(process.cwd());
  await scheduleUpdateCheck();
  await initializeCliExecutionContext(program, cliVersion, suppressVerboseConsole);
}

export async function scheduleUpdateCheck(): Promise<void> {
  if (updateCheckStarted) return;
  updateCheckStarted = true;
  await runUpdateCheck(cliVersion);
}

program.hook('preSubcommand', async (_command, subcommand) => {
  if (!['manager', 'director'].includes(subcommand.name())) return;
  const [{ resolveConfigValue }, { getLabel }] = await Promise.all([
    import('../../infra/config/index.js'),
    import('../../shared/i18n/index.js'),
  ]);
  subcommand.configureHelp({
    commandDescription: () => {
      const lang = resolveConfigValue(process.cwd(), 'language');
      const name = subcommand.name();
      return [
        getLabel(`${name}.description`, lang),
        '',
        getLabel(`${name}.costNotice`, lang),
        ...(name === 'director' ? ['', getLabel('director.goalProposalCommandHelp', lang)] : []),
      ].join('\n');
    },
  });
});

// Common initialization for all commands
program.hook('preAction', async (_command, actionCommand) => {
  if (['daemon', 'worker'].includes(actionCommand.name()) || ['daemon', 'worker'].includes(actionCommand.parent?.name() ?? '')) return;
  await runPreActionHook(['manager', 'director'].includes(actionCommand.name()));
});
