import { runGitCommandAbortable } from '../../task/clone-exec.js';
import { buildSafeGitEnvironment } from '../../task/git-environment.js';
import { pushGoalPrCloneHead, type GoalPrClonePushIdentity } from '../../goals/repository-push.js';

interface CacciaCloneGitOptions {
  readonly cwd: string;
  readonly headRepositoryUrl: string;
  readonly headRepositoryPushUrls: readonly string[];
  readonly allowGitHooks?: boolean;
  readonly allowGitFilters?: boolean;
  readonly abortSignal?: AbortSignal;
  readonly goalPrClonePush?: GoalPrClonePushIdentity;
}

export interface CacciaGitOperations {
  fetch(refspec: string): Promise<void>;
  push(refspec: string, onPushSucceeded?: () => void): Promise<void>;
}

export async function createCacciaCloneGitOperations(options: CacciaCloneGitOptions): Promise<{
  headRepositoryUrl: string;
  headRepositoryPushUrls: string[];
  operations: CacciaGitOperations;
}> {
  return {
    headRepositoryUrl: options.headRepositoryUrl,
    headRepositoryPushUrls: [...options.headRepositoryPushUrls],
    operations: {
      async fetch(refspec) {
        const env = await buildSafeGitEnvironment(options.cwd, { ...options, allowGitFilters: false });
        await runGitCommandAbortable(options.cwd, ['fetch', '--no-tags', 'origin', refspec], options.abortSignal, env);
      },
      async push(refspec, onPushSucceeded) {
        if (options.goalPrClonePush !== undefined) {
          await pushGoalPrCloneHead(options, options.goalPrClonePush, refspec, onPushSucceeded);
          options.abortSignal?.throwIfAborted();
          return;
        }
        let firstFailure: unknown;
        const env = await buildSafeGitEnvironment(options.cwd, options);
        // git push origin と同じく、通常の拒否後も残りのpush先を試行する。
        for (const url of options.headRepositoryPushUrls) {
          options.abortSignal?.throwIfAborted();
          try {
            await runGitCommandAbortable(options.cwd, ['push', url, refspec], options.abortSignal, env);
          } catch (error) {
            if (options.abortSignal?.aborted) throw error;
            firstFailure ??= error;
            continue;
          }
          onPushSucceeded?.();
          options.abortSignal?.throwIfAborted();
        }
        if (firstFailure !== undefined) throw firstFailure;
      },
    },
  };
}
