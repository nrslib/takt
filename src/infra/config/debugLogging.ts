export function isDebugLoggingConfigured(logging: { debug?: boolean; trace?: boolean; level?: string } | undefined): boolean {
  return logging?.debug === true || logging?.trace === true || logging?.level === 'debug';
}
