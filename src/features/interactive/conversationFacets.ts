import { resolveInternalFacet, type FacetResolutionContext } from '../../infra/config/loaders/resource-resolver.js';

type ConversationRole = 'manager' | 'director';
type ConversationFacetKind = 'personas' | 'policies' | 'knowledge' | 'instructions';

export function resolveConversationFacet(role: ConversationRole, kind: ConversationFacetKind, context: FacetResolutionContext): string {
  const facet = resolveInternalFacet(role, kind, context, {
    default: { name: role, template: `${role}/${kind}/conversation` },
    expandIncludes: kind === 'instructions',
  });
  if (facet === undefined) throw new Error(`Missing ${role} facet: ${kind}`);
  return facet;
}

export function resolveConversationFacets(role: ConversationRole, context: FacetResolutionContext) {
  return {
    persona: resolveConversationFacet(role, 'personas', context),
    policy: resolveConversationFacet(role, 'policies', context),
    knowledge: resolveConversationFacet(role, 'knowledge', context),
    instruction: resolveConversationFacet(role, 'instructions', context),
  };
}
