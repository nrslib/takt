import { redactExecutionSecrets } from './execution-secrets.js';
/**
 * Error handling utilities
 */

/**
 * Extract error message from unknown error type
 */
export function getErrorMessage(err: unknown): string {
  return redactExecutionSecrets(err instanceof Error ? err.message : String(err));
}
