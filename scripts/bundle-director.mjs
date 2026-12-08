import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import { fileURLToPath } from 'node:url';
import { build, context, stop } from 'esbuild';

const options = {
  entryPoints: ['web-ui/director/main.tsx'],
  bundle: true,
  minify: true,
  platform: 'browser',
  format: 'esm',
  target: 'es2022',
  outfile: 'dist/web-ui/director.js',
  logLevel: 'info',
};

async function watch(serverCompilerArgs) {
  const bundle = await context(options);
  const tsc = fileURLToPath(import.meta.resolve('typescript/lib/tsc.js'));
  const compilers = [serverCompilerArgs, ['-p', 'web-ui/director/tsconfig.json']].map((args) =>
    spawn(process.execPath, [tsc, '--watch', '--preserveWatchOutput', ...args], { stdio: 'inherit' }));
  let stopping = false;

  function shutdown(status) {
    if (stopping) return;
    stopping = true;
    process.exitCode = status;
    for (const compiler of compilers) {
      if (compiler.exitCode === null && compiler.signalCode === null) compiler.kill();
    }
    void bundle.dispose().finally(stop).catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
  }

  function fail(error) {
    console.error(error);
    shutdown(1);
  }

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => shutdown(128 + constants.signals[signal]));
  }
  for (const compiler of compilers) {
    compiler.once('error', fail);
    compiler.once('exit', (status, signal) => shutdown(status ?? 128 + constants.signals[signal]));
  }
  try {
    await bundle.watch();
  } catch (error) {
    if (!stopping) fail(error);
  }
}

if (process.argv[2] === '--watch') await watch(process.argv.slice(3));
else await build(options);
