import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';

interface ExecutionEnvironment {
  resolve(): NodeJS.ProcessEnv;
  readonly secrets: Set<string>;
  assignedGithubAccount: boolean;
}
const environment = new AsyncLocalStorage<ExecutionEnvironment>();

type ExecutionEnvironmentRefresher = <T>(action: () => Promise<T>, signal?: AbortSignal) => Promise<T>;
const refresher = new AsyncLocalStorage<ExecutionEnvironmentRefresher>();

export function withExecutionEnvironmentRefresher<T>(refresh: ExecutionEnvironmentRefresher, action: () => T): T {
  return refresher.run(refresh, action);
}

export function withRefreshedExecutionEnvironment<T>(action: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const refresh = refresher.getStore();
  if (refresh === undefined) return action();
  const priorSecrets = executionEnvironmentSecrets();
  return refresh(() => {
    registerExecutionSecrets(priorSecrets);
    return action();
  }, signal);
}

export function withExecutionEnvironment<T>(env: NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv), action: () => T): T {
  const source = typeof env === 'function' ? env : () => ({ ...env });
  const context: ExecutionEnvironment = {
    resolve: () => {
      const resolved = source();
      context.assignedGithubAccount = Object.hasOwn(resolved, 'GH_TOKEN') || Object.hasOwn(resolved, 'GITHUB_TOKEN');
      return resolved;
    },
    secrets: new Set(),
    assignedGithubAccount: false,
  };
  return environment.run(context, () => {
    executionEnvironment({});
    return action();
  });
}

export function hasAssignedGithubAccount(): boolean {
  return environment.getStore()?.assignedGithubAccount ?? false;
}

export function executionEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const context = environment.getStore();
  if (context === undefined) return { ...source };
  const env = context.resolve();
  registerExecutionSecrets([env.GH_TOKEN, env.GITHUB_TOKEN]);
  return { ...source, ...env };
}

export function registerExecutionSecrets(values: readonly (string | undefined)[]): void {
  const context = environment.getStore();
  if (context === undefined) return;
  for (const value of values) if (value !== undefined && value.length > 0) context.secrets.add(value);
}

export function executionEnvironmentSecrets(): readonly string[] {
  return [...(environment.getStore()?.secrets ?? [])];
}

export function executionEnvironmentIdentity(snapshot?: NodeJS.ProcessEnv): string {
  return createHash('sha256').update(JSON.stringify(snapshot ?? executionEnvironment({}))).digest('hex');
}
