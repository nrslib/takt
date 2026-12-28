import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { expect, vi } from 'vitest';

export function observeSummaryGitTrace(root: string, cwd: string, scope: 'SYSTEM' | 'GLOBAL', observedArgs?: readonly string[]) {
  const names = ['normal', 'perf', 'event'];
  const targets = names.map((name) => join(root, `trace2-${name}`));
  const emptyConfig = join(root, 'trace-empty.gitconfig');
  const config = join(root, 'trace-enabled.gitconfig');
  writeFileSync(emptyConfig, '');
  writeFileSync(config, ['[trace2]', ...names.map((name, index) => `${name}Target = "${targets[index]}"`), ''].join('\n'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '0');
  vi.stubEnv('GIT_CONFIG_SYSTEM', emptyConfig);
  vi.stubEnv('GIT_CONFIG_GLOBAL', emptyConfig);
  vi.stubEnv(`GIT_CONFIG_${scope}`, config);
  for (const name of ['GIT_TRACE2', 'GIT_TRACE2_PERF', 'GIT_TRACE2_EVENT']) vi.stubEnv(name, undefined);

  const git = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  execFileSync(git, ['config', '--get', 'core.repositoryformatversion'], { cwd, stdio: 'pipe' });
  for (const target of targets) {
    expect(readFileSync(target).length).toBeGreaterThan(0);
    rmSync(target);
  }

  const bin = join(root, 'trace-bin');
  const operations = join(root, 'trace-operations');
  mkdirSync(bin);
  writeFileSync(join(bin, 'git'), `#!${process.execPath}
const { appendFileSync, statSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
const observed = ${JSON.stringify(observedArgs)};
const targets = ${JSON.stringify(targets)};
const sizes = () => targets.map(path => statSync(path, { throwIfNoEntry: false })?.size ?? 0);
const matches = observed === undefined || JSON.stringify(args) === JSON.stringify(observed);
const before = observed && matches ? sizes() : undefined;
const result = spawnSync(${JSON.stringify(git)}, args, { stdio: 'inherit' });
let index = 0;
while (args[index] === '-c') index += 2;
if (matches) {
  const traceWritten = before && sizes().some((size, i) => size !== before[i]);
  appendFileSync(${JSON.stringify(operations)}, (traceWritten ? 'trace written: ' : '') + args[index] + '\\n');
}
process.exit(result.status ?? 1);
`, { mode: 0o700 });
  vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH ?? ''}`);

  return () => {
    if (observedArgs === undefined) expect(targets.map((target) => existsSync(target))).toEqual([false, false, false]);
    return existsSync(operations) ? readFileSync(operations, 'utf8').trim().split('\n') : [];
  };
}
