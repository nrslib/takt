import { DIRECTOR } from './director-target.js';
import { getDirectorAcceptance } from '../../public/api.js';
import type { DirectorCommand } from '../../../src/features/web-ui/director-api.js';

type SavedCommand = Exclude<DirectorCommand, { kind: 'interrupt-response' }>;
export type AcceptanceReference = { id: string; target?: string };
export const UNCONFIRMED_ACCEPTANCE = '送信の受付を確認できませんでした。';

export function prepareSubmission<T extends SavedCommand>(command: T, supported: boolean): T {
  return supported ? { ...command, clientOperationId: crypto.randomUUID() } : command;
}

export function acceptanceReference(command: SavedCommand): AcceptanceReference | undefined {
  if (command.clientOperationId === undefined) return undefined;
  const target = command.kind === 'create-proposal' ? DIRECTOR : 'target' in command ? command.target : undefined;
  return { id: command.clientOperationId, target };
}

export function isDefinitiveRejection(error: unknown): boolean {
  return error instanceof Error && 'status' in error && typeof error.status === 'number'
    && [400, 401, 403, 404, 409, 422].includes(error.status);
}

export async function checkAcceptance(reference: AcceptanceReference, lifetime?: AbortSignal) {
  const deadline = AbortSignal.timeout(10_000);
  const result = await getDirectorAcceptance(reference, lifetime === undefined ? deadline : AbortSignal.any([deadline, lifetime]));
  return result.status === 'accepted' ? result.receipt : undefined;
}

export const RELEASE_UNCONFIRMED_LABEL = '確認待ちを解除';

export function confirmReleaseWithoutReceipt(): boolean {
  return window.confirm('受付結果は不明です。会話や現在の状態を確認して二重送信を避けてください。確認待ちを解除しますか？');
}
