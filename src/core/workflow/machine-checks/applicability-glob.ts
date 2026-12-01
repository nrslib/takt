import { Minimatch } from 'minimatch';

export function compileMachineCheckGlob(pattern: string): Minimatch {
  const windows = process.platform === 'win32';
  // Keep node:path's glob options and include hidden paths in wildcard matches.
  return new Minimatch(pattern, {
    dot: true,
    nocase: windows || process.platform === 'darwin',
    windowsPathsNoEscape: true,
    nonegate: true,
    nocomment: true,
    optimizationLevel: 2,
    platform: process.platform,
    nocaseMagicOnly: true,
  });
}
