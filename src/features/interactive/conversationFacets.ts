import { resolveInternalFacet, type FacetResolutionContext } from '../../infra/config/loaders/resource-resolver.js';

const categories = {
  personas: 'persona', policies: 'policy', knowledge: 'knowledge', instructions: 'instruction',
} as const;

type ConversationRole = 'manager' | 'director';

export function resolveConversationFacet(role: ConversationRole, kind: keyof typeof categories, context: FacetResolutionContext): string {
  const facet = resolveInternalFacet(role, kind, context, {
    default: { name: role, template: `${role}_${categories[kind]}` },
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
