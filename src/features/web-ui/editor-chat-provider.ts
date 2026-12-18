import { invalidateGlobalConfigCache } from '../../infra/config/global/globalConfig.js';
import { resolveNonWorkflowProviderModel } from '../../infra/config/nonWorkflowProvider.js';
import { withGlobalConfigDirOverride } from '../../infra/config/paths.js';
import { resolveConfigValueWithSource, resolveNonWorkflowProviderOptions } from '../../infra/config/resolveConfigValue.js';
import { providerSupportsIsolatedStructuredExecution } from '../../infra/providers/provider-capabilities.js';

export function resolveEditorChatProvider(directory: string, cwd: string) {
  return withGlobalConfigDirOverride(directory, () => {
    invalidateGlobalConfigCache();
    try {
      const config = resolveNonWorkflowProviderModel(cwd);
      const { provider, model } = config;
      if (provider === undefined || providerSupportsIsolatedStructuredExecution(provider) !== true) {
        return { provider, resolution: undefined };
      }
      const providerOptions = config.runtimeManaged ? config.providerOptions
        : resolveNonWorkflowProviderOptions(cwd, undefined, undefined, provider);
      return {
        resolution: { provider, model, providerOptions: providerOptions ?? {} },
        language: resolveConfigValueWithSource(cwd, 'language').value,
      };
    } finally { invalidateGlobalConfigCache(); }
  });
}
