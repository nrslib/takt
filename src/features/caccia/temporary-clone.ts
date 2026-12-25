import { rmSync } from 'node:fs';
import { safeExternalErrorMessage } from '../../shared/utils/safeExternalErrorMessage.js';
import { CacciaWorkflowError } from './workflow-report.js';

export function removeCloneDirectory(cwd: string, force: boolean): void {
  try {
    rmSync(cwd, { recursive: true, force, maxRetries: 3, retryDelay: 100 });
  } catch (error) {
    throw new CacciaWorkflowError(`Caccia temporary clone cleanup failed: ${safeExternalErrorMessage(error)}`, { cause: error });
  }
}
