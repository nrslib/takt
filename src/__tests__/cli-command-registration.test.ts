import { describe, expect, it } from 'vitest';
import { program } from '../app/cli/program.js';
import { parsePullRequestNumber, parseUiAction, parseUiPort } from '../app/cli/commands.js';
import { resolveRemovedRootCommand } from '../app/cli/helpers.js';

describe('CLI command registration', () => {
  it('describes --resident in daemon help as keeping the daemon running', () => {
    const daemon = program.commands.find((command) => command.name() === 'daemon');
    const resident = daemon?.options.find((option) => option.long === '--resident');

    expect(resident).toBeDefined();
    expect(resident?.description).toMatch(/running|alive|idle|常駐|自動終了/iu);
    expect(daemon?.helpInformation()).toMatch(/--resident\s+\S/u);
  });

  it.each(['director', 'manager'])('lists %s in root help as a conversation command without a one-shot argument', (name) => {
    const command = program.commands.find((candidate) => candidate.name() === name);
    const helpLine = program.helpInformation().split('\n').find((line) => line.trimStart().startsWith(`${name} `));

    expect(helpLine).toMatch(/conversation TUI/iu);
    expect(helpLine).not.toMatch(/experimental|実験的/iu);
    expect(command?.registeredArguments).toEqual([]);
  });

  it('should register the optional task argument on the root command', () => {
    const argumentNames = program.registeredArguments.map((argument) => argument.name());

    expect(argumentNames).toEqual(['task']);
  });

  it('should keep every existing root subcommand reachable', () => {
    const commandNames = program.commands.map((command) => command.name());

    expect(commandNames).toEqual(expect.arrayContaining([
      'run',
      'watch',
      'add',
      'list',
      'resume',
      'exec',
      'make',
      'ui',
      'clear',
      'eject',
      'reset',
      'prompt',
      'export-cc',
      'export-codex',
      'catalog',
      'workflow',
      'metrics',
      'purge',
      'telemetry',
      'repertoire',
      'caccia',
      'install',
    ]));
  });

  it('should require a PR number for caccia', () => {
    const command = program.commands.find((item) => item.name() === 'caccia');

    expect(command).toBeDefined();
    expect(command?.helpInformation()).toMatch(/<pr-number>/u);
  });

  it('registers --force for the managed install command', () => {
    const command = program.commands.find((item) => item.name() === 'install');

    expect(command?.options.some((option) => option.long === '--force')).toBe(true);
  });

  it('allows updating all installed providers or one explicitly selected provider', () => {
    const command = program.commands.find((item) => item.name() === 'update');
    expect(command).toBeDefined();
    expect(command?.helpInformation()).toMatch(/\[provider\]/u);
  });

  it.each([
    ['1', 1],
    ['4178', 4178],
  ])('accepts positive decimal Caccia PR number %s', (value, expected) => {
    expect(parsePullRequestNumber(value)).toBe(expected);
  });

  it.each(['0', '-1', '+1', '1e2', '1.5', ''])('rejects invalid Caccia PR number %s', (value) => {
    expect(() => parsePullRequestNumber(value)).toThrow(/Pull request number must be/);
  });

  it.each([
    ['0', 0],
    ['4178', 4178],
    ['65535', 65535],
  ])('accepts decimal UI port %s', (value, expected) => {
    expect(parseUiPort(value)).toBe(expected);
  });

  it.each(['', ' ', '1e2', '+80', '-1', '65536'])('rejects invalid UI port %s', (value) => {
    expect(() => parseUiPort(value)).toThrow(/Port must be/);
  });

  it.each(['start', 'stop', 'restart'] as const)('accepts UI action %s', (action) => {
    expect(parseUiAction(action)).toBe(action);
  });

  it.each(['status', 'reload', ''])('rejects invalid UI action %s', (action) => {
    expect(() => parseUiAction(action)).toThrow(/UI action must be/);
  });

  it('uses the reserved Web UI default port', () => {
    const uiCommand = program.commands.find((command) => command.name() === 'ui');
    const portOption = uiCommand?.options.find((option) => option.long === '--port');

    expect(portOption?.defaultValue).toBe(20525);
  });

  it('does not register the removed DeepSeek Harness installer command', () => {
    expect(program.commands.some((command) => command.name() === 'deepseek-harness')).toBe(false);
  });

  it('rejects the removed DeepSeek Harness installer command as unknown input', () => {
    expect(resolveRemovedRootCommand([
      'deepseek-harness',
      'install',
    ])).toBe('deepseek-harness');
  });

  it.each([
    ['reset', ['config', 'categories']],
    ['workflow', ['init', 'doctor', 'inspect', 'bundle']],
    ['metrics', ['review']],
    ['telemetry', ['status', 'enable', 'disable']],
    ['repertoire', ['add', 'remove', 'list']],
  ])('should keep %s subcommands reachable', (rootName, expectedSubcommands) => {
    const rootCommand = program.commands.find((command) => command.name() === rootName);
    const subcommandNames = rootCommand?.commands.map((command) => command.name());

    expect(subcommandNames).toEqual(expectedSubcommands);
  });
});
