#!/usr/bin/env node

import { availableParallelism } from 'node:os';
import { basename, isAbsolute, posix, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  heavyParallelIntegrationTestFiles,
  lightIntegrationTestFiles,
  parallelIntegrationTestFiles,
  serialGitTestFiles,
  serialWorkflowTestFiles,
} from './test-classification.mjs';
import { resolveNpmInvocation } from './npm-invocation.mjs';
import { runTeedCommand } from './teed-command.mjs';
import {
  BIRPC_REMEASURE_ON_CI_ENV,
  isBirpcNoiseOnlyFailure,
} from './vitest-birpc-noise.mjs';

const MAX_LOCAL_UNIT_SHARDS = 8;
// Keep headroom for the npm parent, the OS, and test setup on low-core machines.
const LOCAL_PARALLELISM_HEADROOM = 2;
const NO_ARG_UNIT_RUN_OPTIONS = ['--maxWorkers=1'];
const INTEGRATION_NOTICE = '[takt] Fast unit gate only. After implementation run "npm run test:it" for light integration coverage. If you add or change an integration test, run the classification contract by itself with "npm test -- src/__tests__/releaseVerificationWiring.test.ts". Pull-request CI runs the full Heavy IT gate. If you add or change a heavy integration test, run that file directly with "npm test -- <test-file>" before handoff.';
const PARALLEL_TEST_SCRIPTS = new Set([
  'test:unit:parallel',
  'test:it:light',
  'test:it:heavy:parallel',
]);
const TESTS_REQUIRING_BUILD = new Set([
  'src/__tests__/pr-summary.integration.test.ts',
  'src/__tests__/it-goal-mcp.test.ts',
]);
const SERIAL_TEST_SCRIPTS = [
  'test:it:heavy:serial:git',
  'test:it:heavy:serial:workflow',
];
const VITEST_OPTIONS_WITH_REQUIRED_VALUE = new Set([
  '-c',
  '-r',
  '-t',
  '--attachmentsDir',
  '--bail',
  '--browser',
  '--config',
  '--configLoader',
  '--diff',
  '--dir',
  '--environment',
  '--exclude',
  '--hookTimeout',
  '--maxConcurrency',
  '--maxWorkers',
  '--minWorkers',
  '--mode',
  '--outputFile',
  '--pool',
  '--poolOptions',
  '--project',
  '--reporter',
  '--retry',
  '--root',
  '--sequence',
  '--shard',
  '--slowTestThreshold',
  '--testNamePattern',
  '--test-name-pattern',
  '--testTimeout',
  '--teardownTimeout',
  '--workspace',
]);
const VITEST_OPTIONS_WITH_OPTIONAL_VALUE = new Set([
  '--api',
  '--changed',
  '--inspect',
  '--inspectBrk',
  '--mergeReports',
  '--silent',
]);
const VITEST_OPTIONAL_BOOLEAN_OPTIONS = new Set([
  '--api',
  '--changed',
  '--inspect',
  '--inspectBrk',
  '--silent',
]);

export function resolveLocalUnitShardCount(availableParallelismCount) {
  if (!Number.isInteger(availableParallelismCount) || availableParallelismCount < 1) {
    throw new RangeError(`availableParallelism must be a positive integer: ${availableParallelismCount}`);
  }
  return Math.min(
    MAX_LOCAL_UNIT_SHARDS,
    Math.max(1, availableParallelismCount - LOCAL_PARALLELISM_HEADROOM),
  );
}

export function selectNpmTestRuns(args, unitShardCount) {
  return selectResolvedRuns(splitTestTargets(args), unitShardCount);
}

function selectResolvedRuns(targets, unitShardCount) {
  if (!hasExplicitTargets(targets)) {
    if (targets.shared.length > 0) return buildDefaultRuns(targets.shared);
    const resolvedUnitShardCount = unitShardCount
      ?? resolveLocalUnitShardCount(availableParallelism());
    return createUnitShardRuns(resolvedUnitShardCount).map((shard) => ({
      npmArgs: ['run', 'test:unit:parallel', '--ignore-scripts', '--', `--shard=${shard}`, ...NO_ARG_UNIT_RUN_OPTIONS],
    }));
  }

  return [
    buildTargetedRun('test:unit:parallel', targets.shared, targets.unit),
    buildTargetedRun('test:it:light', targets.shared, targets.lightIntegration),
    buildTargetedRun('test:it:heavy:parallel', targets.shared, targets.heavyIntegration),
    buildTargetedRun('test:it:heavy:serial:git', targets.shared, targets.serialGit),
    buildTargetedRun('test:it:heavy:serial:workflow', targets.shared, targets.serialWorkflow),
  ].filter((run) => run !== undefined);
}

function createUnitShardRuns(unitShardCount) {
  if (!Number.isInteger(unitShardCount) || unitShardCount < 1) {
    throw new RangeError(`unitShardCount must be a positive integer: ${unitShardCount}`);
  }
  return Array.from(
    { length: unitShardCount },
    (_, index) => `${index + 1}/${unitShardCount}`,
  );
}

function buildDefaultRuns(shared) {
  const separator = shared.length > 0 ? ['--', ...shared] : [];
  return [{ npmArgs: ['run', 'test:unit:parallel', '--ignore-scripts', ...separator] }];
}

function hasExplicitTargets(targets) {
  return targets.unit.length > 0
    || targets.lightIntegration.length > 0
    || targets.heavyIntegration.length > 0
    || targets.serialGit.length > 0
    || targets.serialWorkflow.length > 0;
}

function splitTestTargets(args) {
  const shared = [];
  const unit = [];
  const lightIntegration = [];
  const heavyIntegration = [];
  const serialGit = [];
  const serialWorkflow = [];

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];

    if (arg.startsWith('-')) {
      shared.push(arg);
      if (isRequiredValueOption(arg) && index + 1 < args.length) {
        shared.push(args[index + 1]);
        index += 1;
      } else if (isOptionalValueOption(arg)) {
        const value = args[index + 1];
        if (isTestFileTarget(value)) {
          shared[shared.length - 1] = normalizeOptionalOptionWithoutValue(arg);
        } else if (value !== undefined && !value.startsWith('-')) {
          shared.push(value);
          index += 1;
        }
      }
    } else {
      const { file, location } = splitTestLocation(arg);
      const target = { file: normalizeTestTarget(file), location };
      if (serialGitTestFiles.includes(target.file)) {
        serialGit.push(target);
      } else if (serialWorkflowTestFiles.includes(target.file)) {
        serialWorkflow.push(target);
      } else if (lightIntegrationTestFiles.includes(target.file)) {
        lightIntegration.push(target);
      } else if (isHeavyIntegrationTestTarget(target.file)) {
        heavyIntegration.push(target);
      } else {
        unit.push(target);
      }
    }
  }

  return { shared, unit, lightIntegration, heavyIntegration, serialGit, serialWorkflow };
}

function buildTargetedRun(script, shared, targets) {
  if (targets.length === 0) {
    return undefined;
  }
  const scriptArgs = ['test:unit:parallel', 'test:it:heavy:parallel'].includes(script)
    ? ['run', script, '--ignore-scripts']
    : ['run', script];
  return { npmArgs: [...scriptArgs, '--', ...shared, ...targets.map(({ file, location }) => file + location)] };
}

function isRequiredValueOption(arg) {
  return VITEST_OPTIONS_WITH_REQUIRED_VALUE.has(arg);
}

function isOptionalValueOption(arg) {
  return VITEST_OPTIONS_WITH_OPTIONAL_VALUE.has(arg);
}

function normalizeOptionalOptionWithoutValue(arg) {
  if (VITEST_OPTIONAL_BOOLEAN_OPTIONS.has(arg)) {
    return `${arg}=true`;
  }
  return arg;
}

function isTestFileTarget(arg) {
  if (arg === undefined || arg.startsWith('-')) {
    return false;
  }
  const fileName = basename(splitTestLocation(arg).file);
  return fileName.endsWith('.test.ts')
    || fileName.endsWith('.test.tsx')
    || fileName.endsWith('.spec.ts')
    || fileName.endsWith('.spec.tsx');
}

function splitTestLocation(arg) {
  const suffix = /:\d+$/u.exec(arg);
  return suffix === null ? { file: arg, location: '' }
    : { file: arg.slice(0, suffix.index), location: suffix[0] };
}

function isHeavyIntegrationTestTarget(target) {
  const fileName = basename(target);
  return fileName.startsWith('it-')
    || fileName.endsWith('.integration.test.ts')
    || fileName.endsWith('-integration.test.ts')
    || fileName.endsWith('.regression.test.ts')
    || fileName.endsWith('.performance.test.ts')
    || heavyParallelIntegrationTestFiles.includes(target);
}

function normalizeTestTarget(arg) {
  const slashNormalized = arg.replaceAll('\\', '/');
  const workspaceRelative = isAbsolute(slashNormalized)
    ? relative(process.cwd(), slashNormalized).replaceAll('\\', '/')
    : slashNormalized.includes('/') ? posix.normalize(slashNormalized) : slashNormalized;
  if (workspaceRelative.includes('/')) {
    return workspaceRelative;
  }
  const classifiedTargets = new Set([
    ...parallelIntegrationTestFiles,
    ...serialGitTestFiles,
    ...serialWorkflowTestFiles,
    ...TESTS_REQUIRING_BUILD,
  ]);
  const matchingClassifiedTargets = [...classifiedTargets].filter((target) => basename(target) === workspaceRelative);
  return matchingClassifiedTargets.length === 1
    ? matchingClassifiedTargets[0]
    : workspaceRelative;
}

async function runNpmCommand(npmArgs) {
  const invocation = resolveNpmInvocation(process.execPath, process.env.npm_execpath);
  // Shard output is teed rather than inherited so a non-zero exit can be read
  // back and classified before it is reported as a failure.
  try {
    return await runTeedCommand(invocation.executable, [...invocation.args, ...npmArgs]);
  } catch (error) {
    console.error(`[takt] Failed to start npm ${npmArgs.join(' ')}: ${error.message}`);
    return {
      code: 1,
      signal: null,
      output: '',
    };
  }
}

async function remeasureBirpcNoiseShards(results, runCommand) {
  const isCI = Boolean(process.env.CI);
  const remeasureOnCI = process.env[BIRPC_REMEASURE_ON_CI_ENV] === '1';
  const settled = [];
  for (const { run, result } of results) {
    if (result.code === 0 || !isBirpcNoiseOnlyFailure({
      output: result.output,
      isCI,
      remeasureOnCI,
    })) {
      settled.push({ run, result });
      continue;
    }
    console.error(
      `[takt] npm ${run.npmArgs.join(' ')} exited ${result.code} with every test passed and only birpc noise; re-measuring this shard once`,
    );
    settled.push({ run, result: await runCommand(run.npmArgs) });
  }
  return settled;
}

export async function executeNpmTestRuns(runs, runCommand) {
  const indexedRuns = runs.map((run, index) => ({ run, index }));
  const parallelRuns = indexedRuns.filter(({ run }) => PARALLEL_TEST_SCRIPTS.has(run.npmArgs[1]));
  const serialRuns = SERIAL_TEST_SCRIPTS.flatMap((script) =>
    indexedRuns.filter(({ run }) => run.npmArgs[1] === script));
  if (parallelRuns.length + serialRuns.length !== runs.length) {
    const unknownScripts = indexedRuns
      .filter(({ run }) => !PARALLEL_TEST_SCRIPTS.has(run.npmArgs[1]) && !SERIAL_TEST_SCRIPTS.includes(run.npmArgs[1]))
      .map(({ run }) => run.npmArgs[1] ?? '(missing)');
    throw new Error(`Unknown npm test runner classification: ${[...new Set(unknownScripts)].join(', ')}`);
  }
  const executeRun = async (run) => ({
    ...run,
    result: await runCommand(run.run.npmArgs),
  });
  const results = await Promise.all(parallelRuns.map(executeRun));
  for (const run of serialRuns) {
    results.push(await executeRun(run));
  }
  return results.sort((left, right) => left.index - right.index);
}

export async function runNpmTest(args, runCommand = runNpmCommand, unitShardCount) {
  const targets = splitTestTargets(args);
  if (!hasExplicitTargets(targets)) {
    console.log(INTEGRATION_NOTICE);
  }
  const needsBuild = targets.heavyIntegration.some(({ file }) => TESTS_REQUIRING_BUILD.has(file));
  // The test type check also imports declarations from dist.
  const preparation = needsBuild ? ['build', 'test:types'] : ['test:types'];
  for (const script of preparation) {
    const npmArgs = ['run', script];
    const result = await runCommand(npmArgs);
    if (result.code !== 0) {
      reportFailedCommand(npmArgs, result);
      return result.code;
    }
  }
  const results = await executeNpmTestRuns(selectResolvedRuns(targets, unitShardCount), runCommand);

  const failed = (await remeasureBirpcNoiseShards(results, runCommand))
    .filter(({ result }) => result.code !== 0);
  for (const { run, result } of failed) {
    reportFailedCommand(run.npmArgs, result);
  }

  return failed[0]?.result.code ?? 0;
}

function reportFailedCommand(npmArgs, result) {
  const suffix = result.signal ? ` signal=${result.signal}` : '';
  console.error(`[takt] npm ${npmArgs.join(' ')} failed with exit=${result.code}${suffix}`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const code = await runNpmTest(process.argv.slice(2));
  process.exit(code);
}
