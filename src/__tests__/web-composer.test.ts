import { expect, it } from 'vitest';
import type { ConversationPage } from '../features/web-ui/director-api.js';
import { clearAcceptedDeliveries } from '../../web-ui/src/features/conversation/composer-deliveries.js';

it('clears an accepted Manager proposal request after its operation appears in the conversation', () => {
  type TestDelivery = { phase: 'accepted'; operationId: string } | { phase: 'unconfirmed' };
  const proposalKey = JSON.stringify(['create-proposal', 'manager-target']);
  const deliveries = new Map<string, TestDelivery>([
    [proposalKey, { phase: 'accepted', operationId: 'proposal-operation' }],
    ['manager-scope', { phase: 'accepted', operationId: 'message-operation' }],
    ['other-proposal', { phase: 'accepted', operationId: 'other-operation' }],
    ['unconfirmed', { phase: 'unconfirmed' }],
  ]);
  const latestPage: Pick<ConversationPage, 'messages' | 'runningResponse'> = {
    messages: [{ id: 'proposal-operation', sequence: 1, role: 'user', text: 'Create a goal proposal' }],
  };

  const updated = clearAcceptedDeliveries(deliveries, ['manager-scope', proposalKey], latestPage);

  expect([...updated.keys()]).toEqual(['manager-scope', 'other-proposal', 'unconfirmed']);
  expect(updated).not.toBe(deliveries);
});
