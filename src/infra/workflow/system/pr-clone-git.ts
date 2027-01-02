import type { PrGitOperations } from '../../../core/workflow/system/pr-execution-context.js';
import { runGitCommandAbortable } from '../../task/clone-exec.js';
import { buildSafeGitEnvironment } from '../../task/git-environment.js';
import { pushGoalPrCloneHead, type GoalPrClonePushIdentity } from '../../goals/repository-push.js';
import { observeRemoteHeadBeforePush } from '../../goals/git-command.js';

interface PrCloneGitOptions {
  readonly cwd: string;
  readonly headRepositoryUrl: string;
  readonly headRepositoryPushUrls: readonly string[];
  readonly baseRepositoryUrl: string;
  readonly allowGitHooks?: boolean;
  readonly allowGitFilters?: boolean;
  readonly abortSignal?: AbortSignal;
  readonly goalPrClonePush?: GoalPrClonePushIdentity;
}

export async function createPrCloneGitOperations(options: PrCloneGitOptions): Promise<{
  headRepositoryUrl: string;
  headRepositoryPushUrls: string[];
  baseRepositoryUrl: string;
  operations: PrGitOperations;
}> {
  return {
    headRepositoryUrl: options.headRepositoryUrl,
    headRepositoryPushUrls: [...options.headRepositoryPushUrls],
    baseRepositoryUrl: options.baseRepositoryUrl,
    operations: {
      async fetch(remote, refspec) {
        const env = await buildSafeGitEnvironment(options.cwd, { ...options, allowGitFilters: false });
        await runGitCommandAbortable(options.cwd, ['fetch', '--force', remote === 'origin' ? options.headRepositoryUrl : options.baseRepositoryUrl, refspec], options.abortSignal, env);
      },
      async push(refspec, pushOptions) {
        if (options.goalPrClonePush !== undefined) {
          return pushGoalPrCloneHead(options, options.goalPrClonePush, refspec, undefined, pushOptions);
        }
        const env = await buildSafeGitEnvironment(options.cwd, options);
        const previousHead = pushOptions?.observePreviousHead === true
          ? await observeRemoteHeadBeforePush(options.cwd, options.headRepositoryPushUrls, refspec.slice(refspec.indexOf(':') + 1),
            { signal: options.abortSignal, env })
          : undefined;
        for (const url of options.headRepositoryPushUrls) {
          await runGitCommandAbortable(options.cwd, ['push', url, refspec], options.abortSignal, env);
        }
        return previousHead;
      },
    },
  };
}
