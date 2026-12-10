let invalidateCachedConfig: (() => void) | undefined;

export function registerGlobalConfigCacheInvalidator(invalidate: () => void): void {
  invalidateCachedConfig = invalidate;
}

export function invalidateGlobalConfigCache(): void {
  invalidateCachedConfig?.();
}
