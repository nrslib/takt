import { writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

const version = 'v22.22.0';
if (process.version !== version || !process.execArgv.includes('--expose-internals')) {
  throw new Error(`Run with Node ${version}: node --expose-internals scripts/generate-node-cli-options.mjs`);
}

const require = createRequire(import.meta.url);
const { getCLIOptionsInfo, types } = require('internal/test/binding').internalBinding('options');
const { options, aliases } = getCLIOptionsInfo();
const flagTypes = new Set([types.kNoOp, types.kV8Option, types.kBoolean]);
const optionNamesWithValue = [...options]
  .filter(([name, option]) => name.startsWith('--') && !flagTypes.has(option.type))
  .map(([name]) => name)
  .sort();
const aliasNames = [...aliases.keys()].sort();
const output = [
  `// Generated from Node.js ${version} getCLIOptionsInfo (src/node_options.cc).`,
  '// Regenerate with the version above: node --expose-internals scripts/generate-node-cli-options.mjs',
  '// Node consumes a value for each option type except NoOp, V8Option and Boolean.',
  'export const nodeCliOptionsWithValue: ReadonlySet<string> = new Set([',
  ...optionNamesWithValue.map((name) => `  ${JSON.stringify(name)},`),
  ']);',
  '',
  'export const nodeCliAliases: ReadonlyMap<string, readonly string[]> = new Map([',
  ...aliasNames.map((name) => `  ${JSON.stringify([name, aliases.get(name)])},`),
  ']);',
  '',
].join('\n');

await writeFile(new URL('../src/core/models/node-cli-options.ts', import.meta.url), output);
