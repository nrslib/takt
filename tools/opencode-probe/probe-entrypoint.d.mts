export function ensureOwnedProbeEntrypoint(
  scriptUrl: string,
  prepareEnvironment?: (environment: NodeJS.ProcessEnv) => void | Promise<void>,
): Promise<void>;
