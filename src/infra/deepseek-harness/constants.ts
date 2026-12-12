import semver from 'semver';

export const DEEPSEEK_HARNESS_DEFAULT_PROVIDER = 'deepseek-official';
export const DEEPSEEK_HARNESS_DEFAULT_MODEL = 'deepseek-v4-flash';
export const DEEPSEEK_HARNESS_DEFAULT_CREDENTIAL_REFERENCE = 'DEEPSEEK_API_KEY';
export const DEEPSEEK_HARNESS_PUBLIC_BASE_URL = 'https://api.deepseek.com';

export const DEEPSEEK_HARNESS_SDK_VERSION = '0.3.0-alpha.1';
export const DEEPSEEK_HARNESS_RUNTIME_VERSION = '0.3.0-alpha.1';
export const DEEPSEEK_HARNESS_NODE_RANGE = '^24.22.3 || >=26.13.1';

/** Check an exact Node version such as `v24.22.3` against the managed runtime engines range. */
export function isSupportedDeepSeekHarnessNodeVersion(version: string): boolean {
  const valid = semver.valid(version);
  return valid !== null && semver.satisfies(valid, DEEPSEEK_HARNESS_NODE_RANGE);
}

export class DeepSeekHarnessUnsupportedNodeError extends Error {
  constructor(version: string = process.version) {
    super(
      `DeepSeek Harness ${DEEPSEEK_HARNESS_SDK_VERSION} requires Node ${DEEPSEEK_HARNESS_NODE_RANGE}; current version is ${version}. Upgrade Node to a supported version before installing or using DeepSeek Harness.`,
    );
    this.name = 'DeepSeekHarnessUnsupportedNodeError';
  }
}

export function assertSupportedDeepSeekHarnessNodeVersion(version: string = process.version): void {
  if (!isSupportedDeepSeekHarnessNodeVersion(version)) {
    throw new DeepSeekHarnessUnsupportedNodeError(version);
  }
}
