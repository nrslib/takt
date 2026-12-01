import { Minimatch } from 'minimatch';

export function compileMachineCheckGlob(pattern: string): Minimatch {
  // Match the case recorded in repository paths, regardless of filesystem behavior.
  return new Minimatch(pattern, {
    dot: true,
    windowsPathsNoEscape: true,
    nonegate: true,
    nocomment: true,
    optimizationLevel: 2,
    platform: process.platform,
  });
}
