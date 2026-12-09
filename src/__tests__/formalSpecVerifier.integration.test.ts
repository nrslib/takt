import { createRequire } from 'node:module';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { spawnedProcessCalls } = vi.hoisted(() => ({
  spawnedProcessCalls: [] as Array<{ command: string; args: readonly string[] }>,
}));

const { fakeQuintVerify, fakeQuintRunDiagnostic, fakeQuintRunReport } = vi.hoisted(() => ({
  fakeQuintVerify: {
    mode: 'passthrough' as 'passthrough' | 'passed' | 'failed' | 'tlc-violation' | 'tlc-violation-truncated' | 'tlc-setup-error',
  },
  fakeQuintRunDiagnostic: { enabled: false },
  fakeQuintRunReport: { enabled: false },
}));

vi.mock('../shared/utils/spawn.js', async () => {
  const actual = await vi.importActual<typeof import('../shared/utils/spawn.js')>('../shared/utils/spawn.js');
  return {
    ...actual,
    spawnManagedProcess: (...args: Parameters<typeof actual.spawnManagedProcess>) => {
      spawnedProcessCalls.push({ command: args[0], args: [...args[1]] });
      if (fakeQuintRunDiagnostic.enabled && args[1][1] === 'run') {
        const tail = 'LATE DIAGNOSTIC invViolated: counterexample counter = -1';
        const script = [
          `process.stdout.write('x'.repeat(${1024 * 1024 + 64}) + ${JSON.stringify(tail)}, () => {`,
          "  process.stderr.write('quint run stderr diagnostic', () => process.exit(1));",
          '});',
        ].join('\n');
        return actual.spawnManagedProcess(
          process.execPath,
          ['-e', script],
          args[2],
          args[3],
          args[4],
        );
      }
      if (fakeQuintRunReport.enabled && args[1][1] === 'run') {
        const output = args[1][args[1].indexOf('--out') + 1]!;
        const report = { stage: 'running', errors: [{ explanation: '[QNT404] Invalid argument expression', locs: [] }] };
        return actual.spawnManagedProcess(process.execPath,
          ['-e', 'require("node:fs").writeFileSync(process.argv[1], process.argv[2]); process.exit(1)', output, JSON.stringify(report)],
          args[2], args[3], args[4]);
      }
      if (fakeQuintVerify.mode !== 'passthrough' && args[1][1] === 'verify') {
        const mode = fakeQuintVerify.mode;
        if (mode === 'tlc-violation' || mode === 'tlc-violation-truncated') {
          const script = [
            'console.log("Error: Temporal property propSafe is violated.");',
            'console.log("State 2: count = 2");',
            ...(mode === 'tlc-violation-truncated' ? [`console.log('x'.repeat(${1024 * 1024 + 64}));`] : []),
            'console.log("[violation] Found an issue (1ms).");',
            'console.error("error: found a counterexample");',
            'process.exitCode = 1;',
          ].join('\n');
          return actual.spawnManagedProcess(process.execPath, ['-e', script], args[2], args[3], args[4]);
        }
        const script = mode === 'passed' ? 'process.exit(0)'
          : mode === 'tlc-setup-error' ? 'console.log("[failure] TLC encountered an error"); console.error("error: Failed to spawn TLC: java does not exist"); process.exit(1)'
            : 'process.stderr.write("counterexample"); process.exit(1)';
        return actual.spawnManagedProcess(process.execPath, ['-e', script], args[2], args[3], args[4]);
      }
      return actual.spawnManagedProcess(...args);
    },
  };
});

import {
  cleanupFormalSpecVerificationArtifacts,
  runFormalSpecVerification,
} from '../features/interactive/formalSpecVerifier.js';
import { loadFormalSpecVerifierConstraints } from '../features/interactive/formalSpecPrompts.js';

import type { MachineCheckEvidence, ResolvedMachineCheck } from '../core/models/index.js';
import { MachineCheckAttemptTracker } from '../core/workflow/machine-checks/attempts.js';
import { runMachineChecks } from '../core/workflow/machine-checks/runner.js';
import { buildRunPaths } from '../core/workflow/run/run-paths.js';
import { stageGoalSpecificationsForExecution } from '../features/tasks/execute/goalSpecificationContext.js';
import { GoalStore } from '../infra/goals/store.js';
import { goalRecord } from './helpers/goal-fixtures.js';

const require = createRequire(import.meta.url);

function probeJavaMajorVersion(): number | undefined {
  const result = spawnSync('java', ['-version'], {
    encoding: 'utf8',
    timeout: 15_000,
  });
  if (result.status !== 0) {
    return undefined;
  }
  const output = `${result.stdout}\n${result.stderr}`;
  const match = /\bversion\s+["']?(\d+)(?:\.(\d+))?/iu.exec(output)
    ?? /\b(?:openjdk|java)\s+["']?(\d+)(?:\.(\d+))?/iu.exec(output);
  if (!match) {
    return undefined;
  }
  const first = Number.parseInt(match[1]!, 10);
  return first === 1 ? Number.parseInt(match[2]!, 10) : first;
}

function runQuint(quintCli: string, args: string[], cwd: string) {
  return spawnSync(process.execPath, [quintCli, ...args], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 1024 * 1024,
    timeout: 15_000,
  });
}

interface AlloyFixture {
  readonly jarPath: string;
  readonly logPath: string;
}

function assertCommandSucceeded(result: ReturnType<typeof spawnSync>): void {
  expect(result.status, String(result.stderr || result.error?.message || '')).toBe(0);
}

function buildAlloyFixture(directory: string): AlloyFixture {
  const sourceDirectory = join(directory, 'alloy-fixture-source');
  const classesDirectory = join(directory, 'alloy-fixture-classes');
  const sourcePath = join(sourceDirectory, 'AlloyFixture.java');
  const jarPath = join(directory, 'alloy-fixture.jar');
  const logPath = join(directory, 'alloy-fixture-invocations.log');
  mkdirSync(sourceDirectory, { recursive: true });
  mkdirSync(classesDirectory, { recursive: true });
  writeFileSync(sourcePath, [
    'import java.nio.file.Files;',
    'import java.nio.file.Path;',
    'import java.nio.file.StandardOpenOption;',
    'import java.util.Locale;',
    '',
    'public final class AlloyFixture {',
    '  private static final String SEPARATOR = "\\u001f";',
    '',
    '  public static void main(String[] args) throws Exception {',
    '    String logPath = System.getenv("TAKT_ALLOY_FIXTURE_LOG");',
    '    if (logPath != null && !logPath.isEmpty()) {',
    '      Files.writeString(',
    '        Path.of(logPath),',
    '        String.join(SEPARATOR, args) + System.lineSeparator(),',
    '        StandardOpenOption.CREATE,',
    '        StandardOpenOption.APPEND',
    '      );',
    '    }',
    '    if (args.length == 0) {',
    '      System.exit(2);',
    '    }',
    '    if ("commands".equals(args[0])) {',
    '      printCommands(Path.of(args[args.length - 1]));',
    '      return;',
    '    }',
    '    if ("exec".equals(args[0])) {',
    '      int command = commandNumber(args);',
    '      executeCommand(Path.of(args[args.length - 1]), command, args);',
    '      return;',
    '    }',
    '    System.exit(2);',
    '  }',
    '',
    '  private static void printCommands(Path specification) throws Exception {',
    '    int number = 0;',
    '    for (String rawLine : Files.readAllLines(specification)) {',
    '      String line = rawLine.trim();',
    '      if (line.isEmpty() || line.startsWith("//")) {',
    '        continue;',
    '      }',
    '      if (line.startsWith("check ")) {',
    '        printCommand(number++, "check", line);',
    '      } else if (line.startsWith("run ")) {',
    '        printCommand(number++, "run", line);',
    '      }',
    '    }',
    '  }',
    '',
    '  private static void printCommand(int number, String type, String declaration) {',
    '    String label = declaration.substring(type.length()).trim();',
    '    String displayType = type.substring(0, 1).toUpperCase(Locale.ROOT) + type.substring(1);',
    '    System.out.printf(Locale.ROOT, "%-2d. %s%n", number, displayType + " " + label);',
    '  }',
    '',
    '  private static int commandNumber(String[] args) {',
    '    for (int index = 0; index < args.length - 1; index++) {',
    '      if ("--command".equals(args[index])) {',
    '        return Integer.parseInt(args[index + 1]);',
    '      }',
    '    }',
    '    throw new IllegalArgumentException("--command is required");',
    '  }',
    '',
    '  private static void executeCommand(Path specification, int target, String[] args) throws Exception {',
    '    int number = 0;',
    '    for (String rawLine : Files.readAllLines(specification)) {',
    '      String line = rawLine.trim();',
    '      if (!line.startsWith("check ") && !line.startsWith("run ")) continue;',
    '      if (number++ != target) continue;',
    '      String type = line.startsWith("check ") ? "check" : "run";',
    '      String label = line.substring(type.length()).trim().split(" (?:for|expect) ")[0];',
    '      Path output = null;',
    '      for (int i = 0; i < args.length - 1; i++) {',
    '        if ("--output".equals(args[i])) output = Path.of(args[i + 1]);',
    '      }',
    '      if (output == null) throw new IllegalArgumentException("--output is required");',
    '      boolean sat = type.equals("run") ? !label.startsWith("Unsat") : label.startsWith("Counterexample");',
    '      int expectIndex = line.lastIndexOf(" expect ");',
    '      int expects = expectIndex < 0 ? -1 : Integer.parseInt(line.substring(expectIndex + 8).trim());',
    '      String solution = sat ? ",\\\"solution\\\":[{\\\"instances\\\":[{\\\"values\\\":{}}]}]" : "";',
    '      String receipt = "{\\\"commands\\\":{\\\"" + label + "\\\":{\\\"name\\\":\\\"" + label + "\\\",\\\"type\\\":\\\"" + type + "\\\",\\\"source\\\":\\\"" + line + "\\\"" + solution + "}}}";',
    '      if (expects != 0) receipt = receipt.replace("{\\\"name\\\":", "{\\\"expects\\\":" + expects + ",\\\"name\\\":");',
    '      Files.writeString(output.resolve("receipt.json"), receipt);',
    '      if (sat) Files.writeString(output.resolve(label + "-solution-0.txt"), "---Trace--- instance or counterexample");',
    '      if ((sat && expects == 0) || (!sat && expects == 1)) {',
    '        String displayType = type.equals("run") ? "Run" : "Check";',
    `        System.err.printf(Locale.ROOT, "Error%n  0. '%s %s' was %ssatisfied against expectation%n", displayType, line.substring(type.length()).trim(), sat ? "" : "not ");`,
    '        System.exit(1);',
    '      }',
    '      return;',
    '    }',
    '    throw new IllegalArgumentException("Unknown command");',
    '  }',
    '}',
    '',
  ].join('\n'), { encoding: 'utf8' });

  const compile = spawnSync('javac', ['-d', classesDirectory, sourcePath], {
    cwd: directory,
    encoding: 'utf8',
  });
  assertCommandSucceeded(compile);

  const packageJar = spawnSync(
    'jar',
    ['--create', '--file', jarPath, '--main-class', 'AlloyFixture', '-C', classesDirectory, 'AlloyFixture.class'],
    { cwd: directory, encoding: 'utf8' },
  );
  assertCommandSucceeded(packageJar);
  expect(existsSync(jarPath)).toBe(true);
  return { jarPath, logPath };
}

function installHangingJava(directory: string): { binDirectory: string } {
  const binDirectory = join(directory, 'bin');
  mkdirSync(binDirectory, { recursive: true });
  const javaPath = join(binDirectory, 'java');
  writeFileSync(javaPath, [
    `#!${process.execPath}`,
    'const args = process.argv.slice(2);',
    "if (args[0] === '-version') setInterval(() => undefined, 1000);",
    'else process.exit(1);',
    '',
  ].join('\n'), { encoding: 'utf8', mode: 0o700 });
  chmodSync(javaPath, 0o755);
  return { binDirectory };
}

function validAlloyResponse(): string {
  return ['```alloy', 'sig A {}', 'check Safety for 1', '```'].join('\n');
}

function restoreEnvironmentVariable(name: 'PATH' | 'TAKT_ALLOY_JAR' | 'TAKT_ALLOY_FIXTURE_LOG', value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

function readAlloyFixtureInvocations(logPath: string): string[][] {
  if (!existsSync(logPath)) {
    return [];
  }
  return readFileSync(logPath, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split('\u001f'));
}

function argumentAfter(args: readonly string[], option: string): string | undefined {
  const index = args.indexOf(option);
  return index >= 0 ? args[index + 1] : undefined;
}

interface ProcessEvent {
  readonly phase: 'start' | 'end' | 'descendant';
  readonly number: number;
  readonly pid: number;
}

function installAlloyProcessFixture(directory: string, mode: 'passed' | 'failed' | 'error' | 'timeout' | 'cancel'): () => ProcessEvent[] {
  const binDirectory = join(directory, 'bin');
  const eventsPath = join(directory, 'events.jsonl');
  mkdirSync(binDirectory);
  const script = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const args = process.argv.slice(2);
if (args.includes('-version')) { console.error('openjdk version "17.0.1"'); process.exit(0); }
const specification = fs.readFileSync(args.at(-1), 'utf8');
const commands = specification.split('\\n').filter(line => /^(run|check) /.test(line));
if (args.includes('commands')) {
  commands.forEach((line, number) => console.log(number + ' . ' + line));
  process.exit(0);
}
const number = Number(args[args.indexOf('--command') + 1]);
const output = args[args.indexOf('--output') + 1];
const [type, label] = commands[number].split(' ');
const event = phase => fs.appendFileSync(${JSON.stringify(eventsPath)}, JSON.stringify({ phase, number, pid: process.pid }) + '\\n');
event('start');
console.log('stdout-' + number);
console.error('stderr-' + number);
const mode = ${JSON.stringify(mode)};
if (mode === 'cancel') {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  fs.appendFileSync(${JSON.stringify(eventsPath)}, JSON.stringify({ phase: 'descendant', number, pid: child.pid }) + '\\n');
  setInterval(() => {}, 1000);
} else if (mode === 'timeout') {
  setInterval(() => {}, 1000);
} else {
  setTimeout(() => {
    const sat = mode === 'failed' ? type === 'check' : type === 'run';
    const entry = { name: label, type, source: commands[number], ...(sat ? { solution: [{ instances: [{}] }] } : {}) };
    fs.writeFileSync(path.join(output, 'receipt.json'), JSON.stringify({ commands: { [label]: entry } }));
    if (sat) fs.writeFileSync(path.join(output, label + '-solution-0.txt'), 'instance-' + number);
    event('end');
    process.exit(mode === 'error' ? 2 : 0);
  }, number === 0 ? 500 : 40);
}
`;
  writeFileSync(join(binDirectory, 'java'), script, { mode: 0o700 });
  const jarPath = join(directory, 'fixture.jar');
  writeFileSync(jarPath, Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  vi.stubEnv('PATH', `${binDirectory}:${process.env.PATH ?? ''}`);
  vi.stubEnv('TAKT_ALLOY_JAR', jarPath);
  return () => existsSync(eventsPath)
    ? readFileSync(eventsPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as ProcessEvent)
    : [];
}

describe('parallel Alloy process and artifact lifetime', () => {
  it('runs fifteen real processes with two slots and refills before the slow command exits', async (ctx) => {
    if (process.platform === 'win32') { ctx.skip(); return; }
    const directory = mkdtempSync(join(tmpdir(), 'takt-alloy-parallel-'));
    const events = installAlloyProcessFixture(directory, 'passed');
    try {
      const result = await runFormalSpecVerification([
        '```alloy', 'sig A {}',
        ...Array.from({ length: 15 }, (_, number) => `${number % 2 === 0 ? 'pred' : 'assert'} Command${number} { some A }`),
        ...Array.from({ length: 15 }, (_, number) => `${number % 2 === 0 ? 'run' : 'check'} Command${number} for 3`), '```',
      ].join('\n'), directory, { modelCheckTimeoutSeconds: 3 });
      expect(result.verdict).toBe('passed');
      const trace = events();
      let active = 0;
      let maximum = 0;
      for (const event of trace) {
        active += event.phase === 'start' ? 1 : -1;
        maximum = Math.max(maximum, active);
        expect(active).toBeLessThanOrEqual(2);
      }
      expect(maximum).toBe(2);
      expect(active).toBe(0);
      expect(trace.filter(({ phase }) => phase === 'end')).toHaveLength(15);
      expect(trace.findIndex(({ phase, number }) => phase === 'start' && number === 2))
        .toBeLessThan(trace.findIndex(({ phase, number }) => phase === 'end' && number === 0));
      expect(result.alloy.commandResults).toHaveLength(15);
      for (const command of result.alloy.commandResults!) {
        const stage = `alloy-${command.type}-${command.number}`;
        expect(readFileSync(result.artifacts!.logs[stage]!.stdout, 'utf8').trim()).toBe(`stdout-${command.number}`);
        const receipt = result.artifacts!.alloyOutputs!.find((path) => path.endsWith(`${stage}/receipt.json`))!;
        expect(JSON.parse(readFileSync(receipt, 'utf8')).commands[command.label].name).toBe(command.label);
      }
      expect(existsSync(result.artifacts!.runDirectory)).toBe(true);
      cleanupFormalSpecVerificationArtifacts(result);
      expect(existsSync(result.artifacts!.runDirectory)).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32').each(['failed', 'error', 'timeout'] as const)('keeps real specifications and logs after %s and a later stale sweep', async (mode) => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-alloy-retained-'));
    installAlloyProcessFixture(directory, mode);
    try {
      const result = await runFormalSpecVerification('```alloy\nsig A {}\npred Scenario { some A }\nrun Scenario for 3\n```', directory, { modelCheckTimeoutSeconds: 1 });
      expect(result.verdict).toBe(mode === 'failed' ? 'failed' : 'error');
      const artifacts = result.artifacts!;
      cleanupFormalSpecVerificationArtifacts(result);
      expect(readFileSync(artifacts.specifications.alloy!, 'utf8')).toContain('run Scenario');
      expect(readFileSync(artifacts.logs['alloy-run-0']!.stdout, 'utf8').trim()).toBe('stdout-0');
      expect(readFileSync(artifacts.logs['alloy-run-0']!.stderr, 'utf8').trim()).toBe('stderr-0');
      const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
      utimesSync(artifacts.runDirectory, old, old);
      await runFormalSpecVerification('No specification', directory, { modelCheckTimeoutSeconds: 1 });
      expect(readFileSync(artifacts.logs['alloy-run-0']!.stdout, 'utf8').trim()).toBe('stdout-0');
      if (mode !== 'timeout') {
        const receipt = artifacts.alloyOutputs!.find((path) => path.endsWith('receipt.json'))!;
        expect(JSON.parse(readFileSync(receipt, 'utf8')).commands.Scenario.name).toBe('Scenario');
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('waits for both running process trees on cancellation without starting pending commands', async (ctx) => {
    if (process.platform === 'win32') { ctx.skip(); return; }
    const directory = mkdtempSync(join(tmpdir(), 'takt-alloy-cancel-'));
    const events = installAlloyProcessFixture(directory, 'cancel');
    const controller = new AbortController();
    const verification = runFormalSpecVerification('```alloy\nsig A {}\npred First { some A }\npred Second { some A }\npred Pending { some A }\nrun First for 3\nrun Second for 3\nrun Pending for 3\n```', directory, {
      modelCheckTimeoutSeconds: 10, abortSignal: controller.signal,
    });
    const settled = verification.then(() => undefined, (error: unknown) => error);
    try {
      await vi.waitFor(() => expect(events().filter(({ phase }) => phase === 'descendant')).toHaveLength(2), { timeout: 2000 });
      controller.abort(new Error('cancelled'));
      expect(await settled).toBe(controller.signal.reason);
      expect(events().filter(({ phase }) => phase === 'start').map(({ number }) => number).sort()).toEqual([0, 1]);
      for (const { pid } of events().filter(({ phase }) => phase !== 'end')) {
        expect(() => process.kill(pid, 0)).toThrow();
      }
      expect(readdirSync(join(directory, '.takt', 'runs')).filter((name) => name.startsWith('verify-'))).toEqual([]);
    } finally {
      controller.abort();
      await settled;
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

beforeEach(() => {
  spawnedProcessCalls.length = 0;
  fakeQuintVerify.mode = 'passthrough';
  fakeQuintRunDiagnostic.enabled = false;
  fakeQuintRunReport.enabled = false;
  vi.stubEnv('TAKT_ALLOY_CONCURRENCY', undefined);
  vi.stubEnv('TAKT_ALLOY_HEAP', undefined);
  vi.stubEnv('TAKT_ALLOY_STACK', undefined);
  vi.stubEnv('JAVA_TOOL_OPTIONS', undefined);
});

afterEach(() => vi.unstubAllEnvs());

describe('bundled Quint CLI verification boundary', () => {
  it('reports the real Quint counterexample and retains the invariant target after correcting its expression', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-quint-feedback-'));
    fakeQuintVerify.mode = 'passed';
    const source = [
      'module Counter {', '  var count: int', "  action init = count' = 0",
      "  action step = count' = (if (count < 2) count + 1 else count)", '  val invCapacity = count < 2', '}',
    ].join('\n');
    const options = { modelCheckTimeoutSeconds: 2, captureQuintTrace: true, captureQuintFeedback: true };
    const check = (quint: string) => runFormalSpecVerification({ quint: [quint], alloy: [] }, directory, options);
    try {
      const violated = await check(source);
      expect(violated.quintFeedback?.modelIssue).toMatchObject({ stage: 'run', counterexample: expect.any(String) });
      const counterexample = JSON.parse(violated.quintFeedback!.modelIssue!.counterexample!);
      expect(counterexample.at(-1).args.slice(0, 2)).toEqual([
        expect.objectContaining({ kind: 'str', value: 'count' }), expect.objectContaining({ kind: 'int', value: 2 }),
      ]);

      const repaired = await check(source.replace('invCapacity = count < 2', 'invCapacity = count <= 2'));
      expect(repaired.quintTrace).toEqual(expect.any(String));
      expect(repaired.quintFeedback?.targets).toEqual(violated.quintFeedback?.targets);
    } finally {
      fakeQuintVerify.mode = 'passthrough';
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each(['run-argument', 'tlc-violation', 'tlc-violation-truncated', 'tlc-model-error', 'tlc-setup-error'] as const)(
    'routes Quint %s diagnostics without confusing a checker failure with a model defect', async (scenario) => {
      const directory = mkdtempSync(join(tmpdir(), 'takt-quint-feedback-classify-'));
      if (scenario === 'run-argument') fakeQuintRunReport.enabled = true;
      if (scenario === 'tlc-violation' || scenario === 'tlc-violation-truncated' || scenario === 'tlc-setup-error') {
        fakeQuintVerify.mode = scenario;
      }
      const source = [
        'module Counter {', '  var count: int', "  action reset = count' = 0", '  action init = reset',
        scenario === 'tlc-model-error' ? '  action step = reset' : "  action step = count' = count",
        '  temporal propSafe = always(count <= 1)', '}',
      ].join('\n');
      try {
        const result = await runFormalSpecVerification({ quint: [source], alloy: [] }, directory,
          { modelCheckTimeoutSeconds: 10, captureQuintTrace: true, captureQuintFeedback: true });
        if (scenario === 'run-argument') {
          expect(result.quintFeedback?.modelIssue).toMatchObject({ stage: 'run', message: expect.stringContaining('Invalid argument expression') });
          return;
        }
        const verifyCall = spawnedProcessCalls.find(({ args }) => args[1] === 'verify');
        expect(verifyCall?.args).toContain('tlc');
        expect(verifyCall?.args).not.toContain('--out');
        if (scenario === 'tlc-violation' || scenario === 'tlc-violation-truncated') {
          expect(result.quintFeedback?.modelIssue).toMatchObject({ stage: 'verify', counterexample: expect.stringContaining('State 2: count = 2') });
          if (scenario === 'tlc-violation-truncated') {
            expect(result.quint.verify?.message).toContain('TLC output was truncated at the capture limit');
          }
        } else if (scenario === 'tlc-model-error') {
          expect(result.quintFeedback?.modelIssue).toMatchObject({ stage: 'verify', message: expect.stringContaining('QNT409') });
        } else {
          expect(result.quint.verify?.message).toContain('Failed to spawn TLC');
          expect(result.quintFeedback?.modelIssue).toBeUndefined();
        }
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it('replays an approved, seed-stable ITF through a project command and rejects mismatches', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-quint-replay-'));
    fakeQuintVerify.mode = 'passed';
    const source = [
      '', 'module counter {', '  var count: int', "  action init = count' = 0",
      "  action step = { nondet amount = Set(1, 2).oneOf() count' = count + amount }",
      '}', '',
    ].join('\n');
    const blocks = { quint: [source], alloy: [] };
    const options = { modelCheckTimeoutSeconds: 2, captureQuintTrace: true };
    try {
      const result = await runFormalSpecVerification(blocks, directory, options);
      expect(result.verdict, result.message ?? result.quint.run?.message).toBe('passed');
      const trace = result.quintTrace!;
      expect(JSON.parse(trace)).toMatchObject({ '#meta': { format: 'ITF', source: 'quint.qnt', seed: '0x5eed' },
        states: [expect.objectContaining({ 'mbt::actionTaken': 'init', count: { '#bigint': '0' } }),
          ...Array.from({ length: 20 }, () => expect.objectContaining({ 'mbt::actionTaken': 'step', count: { '#bigint': expect.any(String) } }))] });
      expect((await runFormalSpecVerification(blocks, directory, options)).quintTrace).toBe(trace);
      expect(readFileSync(result.artifacts!.specifications.quint!, 'utf8')).toBe(source);

      const goal = { ...goalRecord(), specifications: { quint: source, quintTrace: trace } };
      await new GoalStore(directory).create(goal);
      const runPaths = buildRunPaths(directory, 'goal-replay');
      const staged = stageGoalSpecificationsForExecution(directory, goal.id, runPaths);
      expect(readFileSync(staged.quintReplay!.model.path, 'utf8')).toBe(source);
      const script = join(directory, 'replay.mjs');
      const app = join(directory, 'counter.mjs');
      writeFileSync(script, [
        "import assert from 'node:assert/strict';",
        "import { readFileSync } from 'node:fs';",
        "import * as counter from './counter.mjs';",
        'const { states } = JSON.parse(readFileSync(process.env.TAKT_MACHINE_CHECK_QUINT_TRACE, "utf8"));',
        'for (const state of states) {',
        '  const action = state["mbt::actionTaken"];',
        '  const args = action === "init" ? [] : [BigInt(state["mbt::nondetPicks"].amount.value["#bigint"])];',
        '  assert.equal(counter[action](...args), BigInt(state.count["#bigint"]), `Replay mismatch at ${state["#meta"].index}`);',
        '}',
      ].join('\n'));
      const check: ResolvedMachineCheck = {
        uses: 'project/replay', enforcement: 'required', maxAttempts: 2, onExhausted: 'abort',
        definition: {
          name: 'project/replay', source: 'project', sourcePath: 'replay.yaml', applicability: {},
          defaults: { scope: 'task_diff', enforcement: 'required', maxAttempts: 2, onExhausted: 'abort' },
          executor: { type: 'command', command: JSON.stringify(process.execPath) + ' ' + JSON.stringify(script), quintReplay: true },
        },
      };
      const attempts = new MachineCheckAttemptTracker();
      const entry = attempts.beginStep('implementation-check', 'fixture/replay');
      const history: MachineCheckEvidence[] = [];
      const checkRun = {
        machineChecks: [check], projectRoot: directory, runRoot: runPaths.runRootAbs,
        stagedQuintReplay: staged.quintReplay, entry, attempts, evidenceHistory: history,
        getReviewScope: () => ({ kind: 'collected' as const, repositoryRoot: directory, paths: [],
          source: { kind: 'working_tree' as const, baseRange: { kind: 'base_branch_head' as const } } }),
      };
      writeFileSync(app, 'let value; export const init = () => value = 0n; export const step = n => value += n;');
      const processCount = spawnedProcessCalls.length;
      expect(await runMachineChecks(checkRun)).toMatchObject({ ok: true, evidence: [{ status: 'PASS' }] });
      writeFileSync(app, 'let value; export const init = () => value = 0n; export const step = n => value -= n;');
      expect(await runMachineChecks(checkRun)).toMatchObject({ ok: false, response: {
        beforeReportGateFailed: true, machineCheckEvidence: { status: 'FAIL', exhausted: false },
      } });
      expect(history.at(-1)?.findings[0]?.message).toContain('Replay mismatch');
      expect(await runMachineChecks(checkRun)).toMatchObject({ ok: false, response: {
        machineCheckAbort: true, machineCheckEvidence: { status: 'FAIL', exhausted: true },
      } });
      expect(spawnedProcessCalls.slice(processCount).some(({ args }) => args[0]?.endsWith('quint/dist/src/cli.js'))).toBe(false);
      expect(await runMachineChecks({ ...checkRun, stagedQuintReplay: undefined })).toMatchObject({
        ok: true, evidence: [{ status: 'NOT_APPLICABLE', reason: 'No approved Quint replay trace for this run.' }],
      });
      expect(await runMachineChecks({ ...checkRun, getReviewScope: () => ({ kind: 'not_a_git_repository' }) })).toMatchObject({
        ok: false, response: { machineCheckEvidence: { status: 'ERROR', reason: expect.stringContaining('review scope is unavailable') } },
      });
      writeFileSync(staged.quintReplay!.trace.path, '{}');
      expect(await runMachineChecks(checkRun)).toMatchObject({ ok: false, response: { machineCheckEvidence: {
        status: 'ERROR', reason: 'Staged Quint replay artifact changed: quint.itf.json',
      } } });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });


  function runDeclarationResponse(expectation: string): string {
    return [
      '```quint',
      'module helper { val constant = true }',
      'module workflowModel {',
      '  var mode: str',
      '  var n: int',
      "  action initWith(m0: str): bool = all { mode' = m0, n' = 0 }",
      '  action init = { nondet m0 = Set("a", "b").oneOf() initWith(m0) }',
      "  action step = all { mode' = mode, n' = n }",
      '  val invBound = n == 0',
      '  run runParam =',
      `    initWith("b").then(step).expect(${expectation})`,
      '}',
      '```',
    ].join('\n');
  }

  it.each([
    { expectation: 'mode == "b"', status: 'passed' },
    { expectation: 'mode == "a"', status: 'failed' },
  ] as const)('executes a multiline run declaration whose expectation is $status through the bundled CLI', async ({ expectation, status }) => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-quint-run-declaration-'));
    fakeQuintVerify.mode = 'passed';
    try {
      const probedJavaMajorVersion = probeJavaMajorVersion();
      const result = await runFormalSpecVerification(runDeclarationResponse(expectation), directory, { modelCheckTimeoutSeconds: 2 });
      const quintCli = require.resolve('@informalsystems/quint/dist/src/cli.js');
      const calls = spawnedProcessCalls.filter(({ command, args }) => command === process.execPath && args[0] === quintCli);
      const testCall = calls.find(({ args }) => args[1] === 'test');

      expect(result.quint.parse?.status).toBe('passed');
      expect(result.quint.typecheck?.status).toBe('passed');
      expect(result.quint.run?.status).toBe('passed');
      expect(testCall).toBeDefined();
      expect(result.quint).toMatchObject({ status, test: { status } });
      expect(result.verdict).toBe(status);
      const output = JSON.parse(readFileSync(argumentAfter(testCall!.args, '--out')!, 'utf8'));
      expect(output[status]).toEqual(['runParam']);
      expect(argumentAfter(testCall!.args, '--match')).toBe('^(runParam)$');
      expect(argumentAfter(testCall!.args, '--main')).toBe('workflowModel');
      expect(result.javaMajorVersion).toBe(status === 'passed' ? probedJavaMajorVersion : undefined);
      const hasJava17 = probedJavaMajorVersion !== undefined && probedJavaMajorVersion >= 17;
      const shouldVerify = status === 'passed' && hasJava17;
      expect(result.quint.verify?.status).toBe(shouldVerify ? 'passed' : 'skipped');
      expect(calls.some(({ args }) => args[1] === 'verify')).toBe(shouldVerify);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('does not treat run text in comments, strings, or action names as declarations', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-quint-run-text-'));
    fakeQuintVerify.mode = 'passed';
    try {
      const result = await runFormalSpecVerification([
        '```quint', 'module workflowModel {', '  var n: int',
        "  action init = n' = 0", "  action step = n' = n",
        '  // run runFake = init', '  /* run runOther = init */',
        '  val text = "run runText = init"', '  action runAction = init', '}', '```',
      ].join('\n'), directory, { modelCheckTimeoutSeconds: 2 });

      expect(result.quint.run?.status).toBe('passed');
      expect(result.verdict).toBe('passed');
      expect(result.quint).not.toHaveProperty('test');
      expect(spawnedProcessCalls.some(({ args }) => args[1] === 'test')).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('rejects an actual helper module run declaration before simulation and verification', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-quint-run-scope-'));
    fakeQuintVerify.mode = 'passed';
    try {
      const response = runDeclarationResponse('mode == "b"').replace(
        'module helper { val constant = true }',
        "module helper { var flag: bool action start = flag' = true run runHelper = start.expect(flag) }",
      );
      const result = await runFormalSpecVerification(response, directory, { modelCheckTimeoutSeconds: 2 });

      expect(result.quint.parse?.status).toBe('passed');
      expect(result.quint.typecheck?.status).toBe('passed');
      expect(result.verdict).toBe('error');
      expect(result.quint.run).toMatchObject({ status: 'error', message: expect.stringContaining('helper::runHelper') });
      expect(spawnedProcessCalls.some(({ args }) => ['run', 'test', 'verify'].includes(args[1]!))).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('runs a nondeterministic scenario with an explicit sample limit without Java', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-quint-run-nondet-'));
    vi.stubEnv('PATH', directory);
    try {
      const response = runDeclarationResponse('mode == "b"').replace(
        'initWith("b").then(step).expect(mode == "b")',
        'init.then(step).expect(Set("a", "b").contains(mode))',
      );
      const result = await runFormalSpecVerification(response, directory, { modelCheckTimeoutSeconds: 2 });
      const testCall = spawnedProcessCalls.find(({ args }) => args[1] === 'test');

      expect(result.quint).toMatchObject({ test: { status: 'passed' }, verify: { status: 'skipped' } });
      expect(result.verdict).toBe('passed');
      expect(testCall).toBeDefined();
      const limit = Number(argumentAfter(testCall!.args, '--max-samples'));
      expect(Number.isInteger(limit) && limit > 0 && limit < 10_000).toBe(true);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('keeps a skipped scenario stage when failed parsing still reports its run declaration', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-quint-run-parse-error-'));
    try {
      const response = runDeclarationResponse('mode == "b"').replace('.then(step)', '.then(missingAction)');
      const result = await runFormalSpecVerification(response, directory, { modelCheckTimeoutSeconds: 2 });

      expect(result.quint.parse?.status).toBe('error');
      expect(result.verdict).toBe('error');
      const parsed = JSON.parse(readFileSync(result.artifacts!.parseJson!, 'utf8')) as {
        modules: Array<{ declarations: Array<{ name: string; qualifier?: string }> }>;
      };
      expect(parsed.modules.some(({ declarations }) => declarations.some(({ name, qualifier }) => name === 'runParam' && qualifier === 'run'))).toBe(true);
      expect(result.quint).toMatchObject({ test: { status: 'skipped', message: expect.stringMatching(/\S/) } });
      expect(spawnedProcessCalls.some(({ args }) => ['test', 'verify'].includes(args[1]!))).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each(['ja', 'en'] as const)('typechecks and executes the parameterized initialization example rendered for %s', (lang) => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-quint-prompt-example-'));
    try {
      const constraints = loadFormalSpecVerifierConstraints(lang);
      const examples = [...constraints.matchAll(/```quint\s*\n([\s\S]*?)```/g)]
        .map((match) => match[1]!).filter((code) => /action\s+initWith\s*\(/.test(code));
      expect(examples.length).toBeGreaterThan(0);
      const quintCli = require.resolve('@informalsystems/quint/dist/src/cli.js');
      for (const code of examples) {
        const path = join(directory, 'example.qnt');
        const outputPath = join(directory, 'test.json');
        writeFileSync(path, /\bmodule\s+\w+\s*\{/.test(code) ? code : `module example {\n${code}\n}`);
        const typecheck = runQuint(quintCli, ['typecheck', path], directory);
        expect(typecheck.status, typecheck.stderr).toBe(0);
        const parsePath = join(directory, 'parse.json');
        const parse = runQuint(quintCli, ['parse', path, '--out', parsePath], directory);
        expect(parse.status, parse.stderr).toBe(0);
        const ast = JSON.parse(readFileSync(parsePath, 'utf8')) as {
          modules: Array<{ name: string; declarations: Array<{ qualifier?: string; name: string }> }>;
        };
        const main = ast.modules.find(({ declarations }) => declarations.some(({ qualifier }) => qualifier === 'run'));
        expect(main).toBeDefined();
        const runNames = main!.declarations.filter(({ qualifier }) => qualifier === 'run').map(({ name }) => name);
        const match = `^(${runNames.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})$`;
        const test = runQuint(quintCli, [
          'test', path, '--main', main!.name, '--backend', 'typescript', '--max-samples', '1', '--match', match, '--out', outputPath,
        ], directory);
        expect(test.status, test.stderr).toBe(0);
        const output = JSON.parse(readFileSync(outputPath, 'utf8'));
        expect(output.passed.slice().sort()).toEqual(runNames.slice().sort());
        expect(output.failed).toEqual([]);
        expect(output.ignored).toEqual([]);
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('keeps complete Quint logs beyond the in-memory output limit in private artifacts', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-formal-spec-artifact-logs-'));
    const diagnosticTail = 'LATE DIAGNOSTIC invViolated: counterexample counter = -1';
    const response = [
      '```quint',
      'module verify {',
      '  var counter: int',
      "  action init = counter' = 0",
      "  action step = counter' = counter",
      '  val invSafe = counter >= 0',
      '}',
      '```',
    ].join('\n');
    fakeQuintRunDiagnostic.enabled = true;

    try {
      const result = await runFormalSpecVerification(response, directory, { modelCheckTimeoutSeconds: 300 });
      const artifacts = result.artifacts;
      const runCall = spawnedProcessCalls.find(({ args }) => args.includes('run'));

      expect(result.verdict).toBe('failed');
      expect(result.quint.run).toMatchObject({ status: 'failed' });
      expect(runCall?.args).toEqual(expect.arrayContaining(['--verbosity', '2']));
      expect(artifacts?.specifications.quint).toBeDefined();
      expect(artifacts?.parseJson).toBeDefined();
      expect(artifacts?.logs['quint-run']).toBeDefined();
      const runStdout = readFileSync(artifacts?.logs['quint-run']?.stdout ?? '', 'utf8');
      const runStderr = readFileSync(artifacts?.logs['quint-run']?.stderr ?? '', 'utf8');
      expect(runStdout.length).toBeGreaterThan(1024 * 1024);
      expect(runStdout.endsWith(diagnosticTail)).toBe(true);
      expect(runStderr).toContain('quint run stderr diagnostic');
      expect(result.quint.run?.message).not.toContain(diagnosticTail);
      expect(JSON.parse(readFileSync(artifacts?.parseJson ?? '', 'utf8'))).toHaveProperty('modules');
      expect(readFileSync(artifacts?.specifications.quint ?? '', 'utf8')).toContain('invSafe');
      expect(statSync(artifacts?.runDirectory ?? '').mode & 0o777).toBe(0o700);
      expect(statSync(artifacts?.specifications.quint ?? '').mode & 0o777).toBe(0o600);
      expect(statSync(artifacts?.parseJson ?? '').mode & 0o777).toBe(0o600);
      expect(statSync(artifacts?.logs['quint-run']?.stdout ?? '').mode & 0o777).toBe(0o600);

      cleanupFormalSpecVerificationArtifacts(result);
      expect(readFileSync(artifacts!.logs['quint-run']!.stdout, 'utf8')).toContain(diagnosticTail);
    } finally {
      fakeQuintRunDiagnostic.enabled = false;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('should parse, typecheck, and run a generated Quint specification in an isolated directory', () => {
    const quintCli = require.resolve('@informalsystems/quint/dist/src/cli.js');
    const directory = mkdtempSync(join(tmpdir(), 'takt-formal-spec-quint-'));

    try {
      const specificationPath = join(directory, 'spec.qnt');
      const parseOutputPath = join(directory, 'parse.json');
      writeFileSync(specificationPath, [
        'module verify {',
        '  var counter: int',
        '  action init = counter\' = 0',
        '  action step = counter\' = counter',
        '  val invNonNegative = counter >= 0',
        '}',
        '',
      ].join('\n'));

      const parse = runQuint(quintCli, ['parse', specificationPath, '--out', parseOutputPath], directory);
      expect(parse.status, parse.stderr).toBe(0);

      const parseResult = JSON.parse(readFileSync(parseOutputPath, 'utf8')) as {
        modules?: Array<{ declarations?: Array<{ name?: string }> }>;
      };
      expect(parseResult.modules?.[0]?.declarations?.some(({ name }) => name === 'invNonNegative')).toBe(true);

      const typecheck = runQuint(quintCli, ['typecheck', specificationPath], directory);
      expect(typecheck.status, typecheck.stderr).toBe(0);

      const run = runQuint(
        quintCli,
        [
          'run',
          specificationPath,
          '--backend',
          'typescript',
          '--max-samples',
          '1',
          '--max-steps',
          '1',
          '--invariants',
          'invNonNegative',
        ],
        directory,
      );
      expect(run.status, run.stderr).toBe(0);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }

    expect(existsSync(directory)).toBe(false);
  });

  it('runs Quint basic verification and reports Java-dependent stages as skipped when Java is unavailable', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-formal-spec-runner-'));
    const originalPath = process.env.PATH;
    process.env.PATH = directory;

    try {
      const prime = String.fromCharCode(39);
      const response = [
        '```quint',
        'module verify {',
        '  var counter: int',
        `  action init = counter${prime} = 0`,
        `  action step = counter${prime} = counter`,
        '  val invNonNegative = counter >= 0',
        '}',
        '```',
        '```alloy',
        'sig A {}',
        'check Empty for 1',
        '```',
      ].join('\n');

      const result = await runFormalSpecVerification(response, directory, { modelCheckTimeoutSeconds: 300 });

      expect(result.verdict).toBe('passed');
      expect(result.quint.parse?.status).toBe('passed');
      expect(result.quint.typecheck?.status).toBe('passed');
      expect(result.quint.run?.status).toBe('passed');
      expect(result.quint.verify?.status).toBe('skipped');
      expect(result.alloy.status).toBe('skipped');
    } finally {
      if (originalPath === undefined) {
        delete process.env.PATH;
      } else {
        process.env.PATH = originalPath;
      }
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('runs temporal Quint verification non-interactively with the TLC backend', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-formal-spec-temporal-'));
    const prime = String.fromCharCode(39);
    const response = [
      '```quint',
      'module verify {',
      '  var counter: int',
      `  action init = counter${prime} = 0`,
      `  action step = counter${prime} = counter + 1`,
      '  temporal propEventually = eventually(counter >= 0)',
      '}',
      '```',
    ].join('\n');
    fakeQuintVerify.mode = 'failed';

    try {
      const result = await runFormalSpecVerification(response, directory, { modelCheckTimeoutSeconds: 300 });

      expect(result.verdict).toBe('failed');
      expect(result.quint.temporal).toEqual(['propEventually']);
      expect(result.quint.verify?.status).toBe('failed');
      expect(result.quint.verify?.message).not.toMatch(/Do you want to proceed/i);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('reports the TLC reason for a non-enumerable temporal model', async (ctx) => {
    const probedJavaMajorVersion = probeJavaMajorVersion();
    if (probedJavaMajorVersion === undefined || probedJavaMajorVersion < 17) {
      ctx.skip();
      return;
    }
    const directory = mkdtempSync(join(tmpdir(), 'takt-formal-spec-tlc-diagnostic-'));
    const prime = String.fromCharCode(39);
    const response = [
      '```quint',
      'module verify {',
      '  var n: int',
      `  action init = n${prime} = 0`,
      '  action step = {',
      '    nondet value = Int.oneOf()',
      `    n${prime} = value`,
      '  }',
      '  temporal propEventually = eventually(n == 0)',
      '}',
      '```',
    ].join('\n');

    try {
      const result = await runFormalSpecVerification(response, directory, {
        modelCheckTimeoutSeconds: 300,
        captureQuintFeedback: true,
      });

      expect(result.verdict).toBe('failed');
      expect(result.javaMajorVersion).toBe(probedJavaMajorVersion);
      expect(result.quint.verify?.status).toBe('failed');
      expect(result.quint.verify?.message).toMatch(/non-enumerable/i);
      expect(result.quintFeedback?.modelIssue).toMatchObject({
        stage: 'verify',
        message: expect.stringContaining('TLC encountered a non-enumerable quantifier bound'),
      });
      expect(result.quint.verify?.message).not.toMatch(/Parsing file|Semantic processing of module|error: TLC error/);
      expect(result.message).toContain(result.quint.verify?.message);
      expect(result.message).toContain(result.artifacts!.runDirectory);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('propagates every conventionally named Quint and Alloy target through the public runner', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-formal-spec-targets-'));
    const alloyFixture = buildAlloyFixture(directory);
    const originalJar = process.env.TAKT_ALLOY_JAR;
    const originalLog = process.env.TAKT_ALLOY_FIXTURE_LOG;
    process.env.TAKT_ALLOY_JAR = alloyFixture.jarPath;
    process.env.TAKT_ALLOY_FIXTURE_LOG = alloyFixture.logPath;
    fakeQuintVerify.mode = 'passed';

    const prime = String.fromCharCode(39);
    const response = [
      '```quint',
      'module helper {',
      '  val constant = true',
      '}',
      'module workflowModel {',
      '  var counter: int',
      `  action init = counter${prime} = 0`,
      `  action step = counter${prime} = counter`,
      '  val invSafe = counter >= 0',
      '  val invConsistent = counter <= 10',
      '  temporal propEventually = eventually(counter > 0)',
      '}',
      '```',
      '```alloy',
      'sig A {}',
      'check Safety for 1',
      'run Example for 1',
      'check Liveness for 1',
      '```',
    ].join('\n');

    try {
      const result = await runFormalSpecVerification(response, directory, { modelCheckTimeoutSeconds: 300 });
      const quintCli = require.resolve('@informalsystems/quint/dist/src/cli.js');
      const quintCalls = spawnedProcessCalls.filter(({ command, args }) => (
        command === process.execPath && args.includes(quintCli)
      ));
      const runCall = quintCalls.find(({ args }) => args.includes('run'));
      const verifyCall = quintCalls.find(({ args }) => args.includes('verify'));

      expect(result.quint.invariants).toEqual(['invSafe', 'invConsistent']);
      expect(result.quint.temporal).toEqual(['propEventually']);
      expect(result.quint.run?.status).toBe('passed');
      expect(result.quint.verify?.status).toBe('passed');
      expect(result.javaMajorVersion).toBeGreaterThanOrEqual(17);
      expect(runCall?.args).toEqual(expect.arrayContaining(['run', '--main', 'workflowModel']));
      expect(runCall?.args.slice((runCall?.args.indexOf('--invariants') ?? -1) + 1))
        .toEqual(['invSafe', 'invConsistent']);
      expect(argumentAfter(verifyCall?.args ?? [], '--main')).toBe('workflowModel');
      expect(argumentAfter(verifyCall?.args ?? [], '--invariant')).toBe('invSafe,invConsistent');
      expect(argumentAfter(verifyCall?.args ?? [], '--temporal')).toBe('propEventually');
      expect(result.alloy).toMatchObject({
        status: 'passed',
        checks: [0, 2],
        commands: [
          { number: 0, type: 'check', label: 'Safety' },
          { number: 1, type: 'run', label: 'Example' },
          { number: 2, type: 'check', label: 'Liveness' },
        ],
      });
      const execInvocations = readAlloyFixtureInvocations(alloyFixture.logPath)
        .filter((args) => args.includes('exec'));
      expect(execInvocations.map((args) => argumentAfter(args, '--command')).sort()).toEqual(['0', '1', '2']);
      expect(execInvocations.filter((args) => argumentAfter(args, '--command') === '0')).toHaveLength(1);
      expect(execInvocations.filter((args) => argumentAfter(args, '--command') === '2')).toHaveLength(1);
      expect(execInvocations.filter((args) => argumentAfter(args, '--command') === '1')).toHaveLength(1);
      expect(result.artifacts?.specifications.quint).toBeDefined();
      expect(existsSync(result.artifacts?.specifications.quint ?? '')).toBe(true);
      cleanupFormalSpecVerificationArtifacts(result);
      expect(readdirSync(join(directory, '.takt', 'runs'))
        .filter((name) => name.startsWith('verify-'))).toEqual([]);
    } finally {
      restoreEnvironmentVariable('TAKT_ALLOY_JAR', originalJar);
      restoreEnvironmentVariable('TAKT_ALLOY_FIXTURE_LOG', originalLog);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('rejects Quint targets declared outside the selected main module before run and verify', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-formal-spec-target-scope-'));
    const response = [
      '```quint',
      'module helper {',
      '  val invHelper = true',
      '  temporal propHelper = eventually(true)',
      '}',
      'module workflowModel {',
      '  var counter: int',
      "  action init = counter' = 0",
      "  action step = counter' = counter",
      '}',
      '```',
    ].join('\n');

    try {
      const result = await runFormalSpecVerification(response, directory, { modelCheckTimeoutSeconds: 300 });
      const quintCli = require.resolve('@informalsystems/quint/dist/src/cli.js');
      const quintCalls = spawnedProcessCalls.filter(({ command, args }) => (
        command === process.execPath && args.includes(quintCli)
      ));

      expect(result.verdict).toBe('error');
      expect(result.quint.parse?.status).toBe('passed');
      expect(result.quint.typecheck?.status).toBe('passed');
      expect(result.quint.run).toMatchObject({
        status: 'error',
        message: expect.stringContaining('helper::invHelper'),
      });
      expect(result.quint.run?.message).toContain('helper::propHelper');
      expect(quintCalls.some(({ args }) => args.includes('run'))).toBe(false);
      expect(quintCalls.some(({ args }) => args.includes('verify'))).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('does not infer a basename main when parsed modules have no executable actions', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-formal-spec-no-main-'));

    try {
      const result = await runFormalSpecVerification([
        '```quint',
        'module helper {',
        '  val constant = true',
        '}',
        'module properties {',
        '  val invSafe = true',
        '}',
        '```',
      ].join('\n'), directory, { modelCheckTimeoutSeconds: 300 });

      const quintCli = require.resolve('@informalsystems/quint/dist/src/cli.js');
      const quintCalls = spawnedProcessCalls.filter(({ command, args }) => (
        command === process.execPath && args.includes(quintCli)
      ));

      expect(result.verdict).toBe('error');
      expect(result.quint.invariants).toEqual(['invSafe']);
      expect(result.quint.run).toMatchObject({
        status: 'error',
        message: 'Quint verification requires a module with action init and action step.',
      });
      expect(quintCalls.some(({ args }) => args.includes('run'))).toBe(false);
      expect(quintCalls.some(({ args }) => args.includes('verify'))).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('ignores Quint comments and non-convention names while executing an Alloy run-only model', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-formal-spec-targets-negative-'));
    const alloyFixture = buildAlloyFixture(directory);
    const originalJar = process.env.TAKT_ALLOY_JAR;
    const originalLog = process.env.TAKT_ALLOY_FIXTURE_LOG;
    process.env.TAKT_ALLOY_JAR = alloyFixture.jarPath;
    process.env.TAKT_ALLOY_FIXTURE_LOG = alloyFixture.logPath;

    const prime = String.fromCharCode(39);
    const response = [
      '```quint',
      'module workflowModel {',
      '  var counter: int',
      `  action init = counter${prime} = 0`,
      `  action step = counter${prime} = counter`,
      '  // val invComment = true',
      '  val safety = true',
      '}',
      '```',
      '```alloy',
      'sig A {}',
      'run Example for 1',
      '```',
    ].join('\n');

    try {
      const result = await runFormalSpecVerification(response, directory, { modelCheckTimeoutSeconds: 300 });
      const quintCli = require.resolve('@informalsystems/quint/dist/src/cli.js');
      const runCall = spawnedProcessCalls.find(({ command, args }) => (
        command === process.execPath && args.includes(quintCli) && args.includes('run')
      ));
      const invocations = readAlloyFixtureInvocations(alloyFixture.logPath);

      expect(result.quint.invariants).toEqual([]);
      expect(result.quint.temporal).toEqual([]);
      expect(runCall?.args).not.toContain('invComment');
      expect(runCall?.args).not.toContain('safety');
      expect(result.alloy).toMatchObject({
        status: 'passed',
        checks: [],
        commands: [{ number: 0, type: 'run', label: 'Example' }],
        commandResults: [{ number: 0, type: 'run', label: 'Example', status: 'passed' }],
      });
      expect(invocations.filter((args) => args.includes('exec'))).toHaveLength(1);
    } finally {
      restoreEnvironmentVariable('TAKT_ALLOY_JAR', originalJar);
      restoreEnvironmentVariable('TAKT_ALLOY_FIXTURE_LOG', originalLog);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('runs Alloy checks through the public runner and holds its artifact workspace until cleanup', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-formal-spec-alloy-'));
    const alloyFixture = buildAlloyFixture(directory);
    const originalJar = process.env.TAKT_ALLOY_JAR;
    const originalLog = process.env.TAKT_ALLOY_FIXTURE_LOG;
    process.env.TAKT_ALLOY_JAR = alloyFixture.jarPath;
    process.env.TAKT_ALLOY_FIXTURE_LOG = alloyFixture.logPath;

    try {
      const result = await runFormalSpecVerification([
        '```alloy',
        'sig A {}',
        'check Safety for 3',
        'check Liveness for 3',
        'run Report for 3',
        '```',
      ].join('\n'), directory, { modelCheckTimeoutSeconds: 300 });

      expect(result.verdict).toBe('passed');
      expect(result.javaMajorVersion).toBeGreaterThanOrEqual(17);
      expect(result.alloy).toMatchObject({ status: 'passed', checks: [0, 1] });
      expect(result.alloy.commands).toEqual([
        { number: 0, type: 'check', label: 'Safety' },
        { number: 1, type: 'check', label: 'Liveness' },
        { number: 2, type: 'run', label: 'Report' },
      ]);

      const invocations = readAlloyFixtureInvocations(alloyFixture.logPath);
      const javaCalls = spawnedProcessCalls.filter(({ command }) => command === 'java');
      expect(invocations.length).toBe(4);
      const commandCalls = javaCalls.filter(({ args }) => args.includes('commands'));
      const execCalls = javaCalls.filter(({ args }) => args.includes('exec'));
      expect(commandCalls).toHaveLength(1);
      expect(execCalls).toHaveLength(3);
      expect(commandCalls
        .every(({ args }) => args.includes(alloyFixture.jarPath))).toBe(true);
      expect(execCalls
        .every(({ args }) => args.includes(alloyFixture.jarPath))).toBe(true);
      expect(invocations.filter((args) => args.includes('exec'))
        .map((args) => argumentAfter(args, '--command')).sort()).toEqual(['0', '1', '2']);
      expect(invocations.filter((args) => args.includes('commands'))).toHaveLength(1);
      expect(result.artifacts?.specifications.alloy).toBeDefined();
      expect(existsSync(result.artifacts?.specifications.alloy ?? '')).toBe(true);
      expect(readdirSync(join(directory, '.takt', 'runs')).filter((name) => name.startsWith('verify-'))).toHaveLength(1);
      cleanupFormalSpecVerificationArtifacts(result);
      expect(readdirSync(join(directory, '.takt', 'runs')).filter((name) => name.startsWith('verify-'))).toEqual([]);
    } finally {
      restoreEnvironmentVariable('TAKT_ALLOY_JAR', originalJar);
      restoreEnvironmentVariable('TAKT_ALLOY_FIXTURE_LOG', originalLog);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('enumerates and executes checks at two-digit Alloy command indexes', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-formal-spec-alloy-two-digit-'));
    const alloyFixture = buildAlloyFixture(directory);
    const originalJar = process.env.TAKT_ALLOY_JAR;
    const originalLog = process.env.TAKT_ALLOY_FIXTURE_LOG;
    process.env.TAKT_ALLOY_JAR = alloyFixture.jarPath;
    process.env.TAKT_ALLOY_FIXTURE_LOG = alloyFixture.logPath;

    try {
      const result = await runFormalSpecVerification([
        '```alloy',
        'sig A {}',
        'check Check0 for 3',
        'run Run1 for 3',
        'check Check2 for 3',
        'run Run3 for 3',
        'check Check4 for 3',
        'run Run5 for 3',
        'check Check6 for 3',
        'run Run7 for 3',
        'check Check8 for 3',
        'run Run9 for 3',
        'check Check10 for 3',
        '```',
      ].join('\n'), directory, { modelCheckTimeoutSeconds: 300 });

      expect(result.verdict).toBe('passed');
      expect(result.alloy).toMatchObject({
        status: 'passed',
        checks: [0, 2, 4, 6, 8, 10],
        commands: [
          { number: 0, type: 'check', label: 'Check0' },
          { number: 1, type: 'run', label: 'Run1' },
          { number: 2, type: 'check', label: 'Check2' },
          { number: 3, type: 'run', label: 'Run3' },
          { number: 4, type: 'check', label: 'Check4' },
          { number: 5, type: 'run', label: 'Run5' },
          { number: 6, type: 'check', label: 'Check6' },
          { number: 7, type: 'run', label: 'Run7' },
          { number: 8, type: 'check', label: 'Check8' },
          { number: 9, type: 'run', label: 'Run9' },
          { number: 10, type: 'check', label: 'Check10' },
        ],
      });

      const invocations = readAlloyFixtureInvocations(alloyFixture.logPath);
      expect(invocations.filter((args) => args.includes('exec'))
        .map((args) => Number(argumentAfter(args, '--command'))).sort((a, b) => a - b)).toEqual(Array.from({ length: 11 }, (_, index) => index));
    } finally {
      restoreEnvironmentVariable('TAKT_ALLOY_JAR', originalJar);
      restoreEnvironmentVariable('TAKT_ALLOY_FIXTURE_LOG', originalLog);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([
    ['Example', 'Safety', 'passed', 'passed', 'passed'],
    ['UnsatExample', 'Safety', 'failed', 'failed', 'passed'],
    ['Example', 'CounterexampleSafety', 'failed', 'passed', 'failed'],
  ] as const)('reports instance and counterexample outcomes through the public runner for %s/%s', async (
    runLabel, checkLabel, verdict, runStatus, checkStatus,
  ) => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-formal-spec-alloy-outcomes-'));
    const fixture = buildAlloyFixture(directory);
    const originalJar = process.env.TAKT_ALLOY_JAR;
    process.env.TAKT_ALLOY_JAR = fixture.jarPath;
    try {
      const result = await runFormalSpecVerification([
        '```alloy', 'sig A {}', `run ${runLabel} for 3`, `check ${checkLabel} for 3`,
        'run LaterScenario for 1', '```',
      ].join('\n'), directory, { modelCheckTimeoutSeconds: 300 });
      expect(result.verdict).toBe(verdict);
      expect(result.alloy.commandResults).toMatchObject([
        { number: 0, type: 'run', label: runLabel, status: runStatus },
        { number: 1, type: 'check', label: checkLabel, status: checkStatus },
        { number: 2, type: 'run', label: 'LaterScenario', status: 'passed' },
      ]);
      const outputs = result.artifacts!.alloyOutputs!;
      const receipts = outputs.filter((path) => path.endsWith('receipt.json'));
      expect(receipts).toHaveLength(3);
      expect(receipts.map((path) => Object.values(JSON.parse(readFileSync(path, 'utf8')).commands)[0]))
        .toEqual(expect.arrayContaining([
          expect.objectContaining({ type: 'run', name: runLabel }),
          expect.objectContaining({ type: 'check', name: checkLabel }),
          expect.objectContaining({ type: 'run', name: 'LaterScenario' }),
        ]));
      expect(outputs.filter((path) => path.endsWith('.txt'))).toHaveLength(runStatus === 'failed' ? 1 : checkStatus === 'failed' ? 3 : 2);
      expect(Object.keys(result.artifacts!.logs)).toEqual(expect.arrayContaining([
        'alloy-run-0', 'alloy-check-1', 'alloy-run-2',
      ]));
      expect(outputs.every((path) => (statSync(path).mode & 0o777) === 0o600)).toBe(true);
      cleanupFormalSpecVerificationArtifacts(result);
      expect(existsSync(result.artifacts!.runDirectory)).toBe(verdict !== 'passed');
    } finally {
      restoreEnvironmentVariable('TAKT_ALLOY_JAR', originalJar);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([
    ['Example', 'Safety', 0, 1, 'passed', 'passed', 'passed', 'for 3 '],
    ['Example', 'Safety', 0, 1, 'passed', 'passed', 'passed', ''],
    ['UnsatExample', 'CounterexampleSafety', 1, 0, 'failed', 'failed', 'failed', 'for 3 '],
    ['UnsatExample', 'CounterexampleSafety', 1, 0, 'failed', 'failed', 'failed', ''],
  ] as const)('uses solver results despite mismatched expect annotations for %s/%s with scope %s', async (
    runLabel, checkLabel, runExpect, checkExpect, verdict, runStatus, checkStatus, scope,
  ) => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-formal-spec-alloy-expect-'));
    const fixture = buildAlloyFixture(directory);
    const originalJar = process.env.TAKT_ALLOY_JAR;
    process.env.TAKT_ALLOY_JAR = fixture.jarPath;
    try {
      const result = await runFormalSpecVerification([
        '```alloy', 'sig A {}', `run ${runLabel} ${scope}expect ${runExpect}`,
        `check ${checkLabel} ${scope}expect ${checkExpect}`, 'check Later for 1', '```',
      ].join('\n'), directory, { modelCheckTimeoutSeconds: 300 });
      expect(result.verdict, result.message).toBe(verdict);
      expect(result.alloy.commands).toEqual([
        { number: 0, type: 'run', label: runLabel },
        { number: 1, type: 'check', label: checkLabel },
        { number: 2, type: 'check', label: 'Later' },
      ]);
      expect(result.alloy.commandResults).toMatchObject([
        { number: 0, type: 'run', status: runStatus },
        { number: 1, type: 'check', status: checkStatus },
        { number: 2, type: 'check', status: 'passed' },
      ]);
      expect(readFileSync(result.artifacts!.logs['alloy-run-0']!.stderr, 'utf8')).toMatch(/against expectation/);
      expect(readFileSync(result.artifacts!.logs['alloy-check-1']!.stderr, 'utf8')).toMatch(/against expectation/);
      cleanupFormalSpecVerificationArtifacts(result);
      expect(existsSync(result.artifacts!.runDirectory)).toBe(verdict !== 'passed');
    } finally {
      restoreEnvironmentVariable('TAKT_ALLOY_JAR', originalJar);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('keeps an independent Alloy result after a real Quint parse failure', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-formal-spec-independent-'));
    const alloyFixture = buildAlloyFixture(directory);
    const originalJar = process.env.TAKT_ALLOY_JAR;
    const originalLog = process.env.TAKT_ALLOY_FIXTURE_LOG;
    process.env.TAKT_ALLOY_JAR = alloyFixture.jarPath;
    process.env.TAKT_ALLOY_FIXTURE_LOG = alloyFixture.logPath;

    try {
      const result = await runFormalSpecVerification([
        '```quint',
        'module invalid {',
        '```',
        '```alloy',
        'sig A {}',
        'check Safety for 1',
        '```',
      ].join('\n'), directory, { modelCheckTimeoutSeconds: 300 });

      expect(result.verdict).toBe('error');
      expect(result.quint.parse?.status).toBe('error');
      expect(result.alloy.status).toBe('passed');
      expect(result.javaMajorVersion).toBeGreaterThanOrEqual(17);
      expect(readAlloyFixtureInvocations(alloyFixture.logPath)
        .filter((args) => args.includes('exec'))).toHaveLength(1);
      expect(result.artifacts?.specifications.quint).toBeDefined();
      cleanupFormalSpecVerificationArtifacts(result);
      expect(readFileSync(result.artifacts!.specifications.quint!, 'utf8')).toContain('module invalid');
      expect(existsSync(result.artifacts!.runDirectory)).toBe(true);
    } finally {
      restoreEnvironmentVariable('TAKT_ALLOY_JAR', originalJar);
      restoreEnvironmentVariable('TAKT_ALLOY_FIXTURE_LOG', originalLog);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('terminates a verification process tree and cleans the run directory on abort', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'takt-formal-spec-abort-'));
    const hangingJava = installHangingJava(directory);
    const originalPath = process.env.PATH;
    process.env.PATH = `${hangingJava.binDirectory}${process.platform === 'win32' ? ';' : ':'}${originalPath ?? ''}`;
    const abortController = new AbortController();

    try {
      const verification = runFormalSpecVerification(validAlloyResponse(), directory, {
        abortSignal: abortController.signal,
        modelCheckTimeoutSeconds: 300,
      });
      setTimeout(() => abortController.abort(), 50);
      await expect(verification).rejects.toBeDefined();
      expect(readdirSync(join(directory, '.takt', 'runs')).filter((name) => name.startsWith('verify-'))).toEqual([]);
    } finally {
      restoreEnvironmentVariable('PATH', originalPath);
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
