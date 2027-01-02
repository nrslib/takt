import type { FallbackContext, Language } from '../../models/types.js';
import { loadTemplate } from '../../../shared/prompts/index.js';

export function renderFallbackNotice(context: FallbackContext, language: Language): string {
  return loadTemplate('parts/fallback_notice', language, {
    fallback_reason: context.reason,
    step_name: context.stepName,
    original_iteration: String(context.originalIteration),
    fallback_reason_detail: context.reasonDetail,
    previous_provider: context.previousProvider,
    previous_model: context.previousModel ?? '',
    current_provider: context.currentProvider,
    current_model: context.currentModel ?? '',
    report_dir: context.reportDir,
  });
}
