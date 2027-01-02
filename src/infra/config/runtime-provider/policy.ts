/**
 * Runtime-v1 provider section validation (issue #1136).
 *
 * `validateRuntimeProviderSection` takes a validated `provider` section, resolves every
 * `extends` chain, and validates all profile/pool references up front — unknown references,
 * cyclic `extends`, missing providers, and OpenCode profiles missing models fail fast (before any
 * agent runs), never via a silent fallback.
 *
 * Runtime-v1 resolution itself (defaults/personas/tags/steps → provider/model, plus the
 * same-priority tag conflict fail-fast) is compiled into the shared engine-options bundle by
 * `environment.ts` and enforced at the single per-step resolution seam
 * (`resolveStepProviderModel`); this module only performs the up-front reference validation.
 */

import type {
  RuntimeProviderSection,
  RuntimeProviderProfile,
  RuntimeProviderAssignment,
} from './schema.js';
import { hasActiveProviderContent } from './schema.js';
import type { RoutingTier } from '../../../core/models/config-types.js';
import type { ContextWindowSetting } from '../../../core/models/workflow-provider-options.js';
import { validateProviderModelRequirements } from '../../../core/workflow/provider-model-requirements.js';

export interface FlatProfile {
  provider?: string;
  model?: string;
  contextWindow?: ContextWindowSetting;
  options?: Record<string, unknown>;
  capabilities?: string | string[];
  capabilitiesOriginProfile?: string;
  permissionMode?: 'readonly' | 'edit' | 'full';
}

export interface RuntimeProviderAssignmentOrigins {
  readonly defaults?: string;
  readonly targets?: string;
}

export class RuntimeRoutingRuleError extends Error {
  constructor(readonly rule: 'unknownInternalAgent' | 'internalAgentPool' | 'missingRouterProfile'
    | 'missingRoutingTier' | 'missingFallbackProfile' | 'fallbackOutsidePool' | 'conflictingRoutingTiers', message: string) {
    super(message);
  }
}

const internalAgentSeats = {
  selector: 'selector',
  assistant: 'assistant',
  'loop-judge': 'loopJudge',
  'manager-final-review': 'managerFinalReview',
  'review-completion-judge': 'completionRetryJudge',
} as const;

export function validateInternalAgentAssignment(key: string, assignment: RuntimeProviderAssignment) {
  if (!Object.hasOwn(internalAgentSeats, key)) {
    throw new RuntimeRoutingRuleError('unknownInternalAgent',
      `runtime.yaml \`provider.targets.internal_agents\` supports only ${Object.keys(internalAgentSeats)
        .map((name) => `\`${name}\``)
        .join(', ')}, got "${key}"`,
    );
  }
  if (assignment.pool !== undefined) {
    throw new RuntimeRoutingRuleError('internalAgentPool',
      `runtime.yaml \`provider.targets.internal_agents.${key}\` cannot use a \`pool\`; internal agents require a fixed \`profile\``,
    );
  }
  return internalAgentSeats[key as keyof typeof internalAgentSeats];
}

export function requireRouterProfile(profile: string | undefined): string {
  if (profile === undefined) {
    throw new RuntimeRoutingRuleError('missingRouterProfile', 'runtime.yaml `provider.auto_routing` requires a `router_profile`');
  }
  return profile;
}

const ROUTING_TIERS: readonly string[] = ['low', 'medium', 'high'] satisfies readonly RoutingTier[];

export function requireRoutingTier(tier: string | undefined, poolName: string, profileName: string): RoutingTier {
  if (tier === undefined) {
    throw new RuntimeRoutingRuleError('missingRoutingTier',
      `runtime.yaml \`provider.auto_routing.pools.${poolName}\` candidate "${profileName}" requires a \`tier\``,
    );
  }
  if (!ROUTING_TIERS.includes(tier)) {
    throw new Error(
      `runtime.yaml \`provider.auto_routing.pools.${poolName}\` candidate "${profileName}" tier "${tier}" must be one of: ${ROUTING_TIERS.join(', ')}`,
    );
  }
  return tier as RoutingTier;
}

export function validateRoutingTierConsistency(profileName: string, previousTier: RoutingTier | undefined, tier: RoutingTier): void {
  if (previousTier !== undefined && previousTier !== tier) {
    throw new RuntimeRoutingRuleError('conflictingRoutingTiers',
      `runtime.yaml auto_routing profile "${profileName}" is used with conflicting tiers "${previousTier}" and "${tier}"`,
    );
  }
}

export function validatePoolFallback(poolName: string, candidates: readonly { profile: string }[], fallback: string | undefined): string {
  if (fallback === undefined) {
    throw new RuntimeRoutingRuleError('missingFallbackProfile',
      `runtime.yaml \`provider.auto_routing.pools.${poolName}\` requires a \`fallback_profile\``,
    );
  }
  if (!candidates.some(({ profile }) => profile === fallback)) {
    throw new RuntimeRoutingRuleError('fallbackOutsidePool',
      `runtime.yaml \`provider.auto_routing.pools.${poolName}.fallback_profile\` "${fallback}" must be one of the pool candidates`,
    );
  }
  return fallback;
}

/**
 * Validate every profile/pool reference in the section up front. Throws on unknown
 * references, cyclic `extends`, missing providers, and OpenCode profiles missing models.
 */
export function validateRuntimeProviderSection(
  section: RuntimeProviderSection, origins?: RuntimeProviderAssignmentOrigins,
  validateProfile?: (name: string, profile: FlatProfile) => void,
): void {
  if (hasActiveProviderContent(section) && section.defaults === undefined) {
    throw new Error('runtime.yaml active provider section must specify `provider.defaults`');
  }

  if (section.defaults !== undefined && 'pool' in section.defaults) {
    throw new Error('runtime.yaml `provider.defaults.pool` is not allowed; use `profile` or `ladder`');
  }

  const flatProfiles = flattenProfiles(section.profiles ?? {});
  const poolNames = new Set(Object.keys(section.auto_routing?.pools ?? {}));
  validateReferences(section, flatProfiles, poolNames, origins, validateProfile);
}

/** Resolve every `extends` chain into flat profiles; throw on cycles and unknown parents. */
export function flattenProfiles(
  profiles: Record<string, RuntimeProviderProfile>,
): Map<string, FlatProfile> {
  const cache = new Map<string, FlatProfile>();
  const resolving = new Set<string>();

  function resolve(name: string): FlatProfile {
    const cached = cache.get(name);
    if (cached) {
      return cached;
    }
    const profile = profiles[name];
    if (!profile) {
      throw new Error(`Unknown profile "${name}" referenced by \`extends\``);
    }
    if (resolving.has(name)) {
      throw new Error(`Cyclic \`extends\` chain detected at profile "${name}"`);
    }
    resolving.add(name);
    const flat: FlatProfile = profile.extends ? { ...resolve(profile.extends) } : {};
    if (profile.provider !== undefined) {
      flat.provider = profile.provider;
    }
    if (profile.model !== undefined) {
      flat.model = profile.model;
    }
    if (profile.context_window !== undefined) {
      flat.contextWindow = profile.context_window;
    }
    if (profile.options !== undefined) {
      flat.options = profile.options;
    }
    if (profile.capabilities !== undefined) {
      flat.capabilities = Array.isArray(profile.capabilities)
        ? [...profile.capabilities]
        : profile.capabilities;
      flat.capabilitiesOriginProfile = name;
    }
    if (profile.permission_mode !== undefined) {
      flat.permissionMode = profile.permission_mode;
    }
    resolving.delete(name);
    cache.set(name, flat);
    return flat;
  }

  for (const name of Object.keys(profiles)) {
    resolve(name);
  }
  return cache;
}

function validateReferences(
  section: RuntimeProviderSection,
  flatProfiles: Map<string, FlatProfile>,
  poolNames: Set<string>,
  origins?: RuntimeProviderAssignmentOrigins,
  validateProfile?: (name: string, profile: FlatProfile) => void,
): void {
  const validatedProfiles = new Set<string>();
  const assertProfile = (name: string, referencedBy: string): void => {
    const profile = flatProfiles.get(name);
    if (!profile) {
      throw new Error(`Unknown profile "${name}" referenced by ${referencedBy}`);
    }
    if (!profile.provider) {
      throw new Error(
        `Profile "${name}" referenced by ${referencedBy} must define \`provider\``,
      );
    }
    if (profile.model === undefined) {
      try {
        validateProviderModelRequirements(profile.provider, profile.model);
      } catch (error) {
        throw new Error(`Profile "${name}" referenced by ${referencedBy}: ${(error as Error).message}`);
      }
    }
    if (validateProfile !== undefined && !validatedProfiles.has(name)) {
      validateProfile(name, profile);
      validatedProfiles.add(name);
    }
  };
  const assertPool = (name: string, referencedBy: string): void => {
    if (!poolNames.has(name)) {
      throw new Error(`Unknown pool "${name}" referenced by ${referencedBy}`);
    }
  };
  const assertAssignment = (assignment: RuntimeProviderAssignment, referencedBy: string): void => {
    if (assignment.profile !== undefined) {
      assertProfile(assignment.profile, referencedBy);
    } else if (assignment.pool !== undefined) {
      assertPool(assignment.pool, referencedBy);
    } else if (assignment.ladder !== undefined) {
      // Every stage of a ladder must resolve to a fully-defined profile up front (CT-LAD-5); an
      // unresolved or incomplete stage fails fast here, never at the moment a promotion advances.
      const seenProfiles = new Set<string>();
      assignment.ladder.forEach((profileName, stage) => {
        assertProfile(profileName, `${referencedBy} ladder[${stage}]`);
        // Promotion is a monotonic escalation, so a stage that repeats an earlier profile is a
        // self-reference / cycle in the ladder — the author asked for "stronger than itself".
        if (seenProfiles.has(profileName)) {
          throw new Error(
            `Profile "${profileName}" is repeated by ${referencedBy} ladder[${stage}]; a ladder must escalate to a different profile at every stage`,
          );
        }
        seenProfiles.add(profileName);
      });
    }
  };

  const assertTargetMaps = (
    targets: RuntimeProviderSection['targets'] | undefined,
    referencedBy: string,
  ): void => {
    for (const [mapName, map] of Object.entries(targets ?? {})) {
      if (map === undefined) {
        continue;
      }
      for (const [key, assignment] of Object.entries(map)) {
        assertAssignment(assignment, `${referencedBy}.${mapName}.${key}`);
      }
    }
  };

  if (section.defaults) {
    assertAssignment(section.defaults, origins?.defaults ?? 'defaults');
  }

  assertTargetMaps(section.targets, origins?.targets ?? 'targets');

  for (const [assignmentName, assignmentSet] of Object.entries(section.assignments ?? {})) {
    if (assignmentSet.defaults !== undefined) {
      assertAssignment(assignmentSet.defaults, `assignments.${assignmentName}.defaults`);
    }
    assertTargetMaps(assignmentSet.targets, `assignments.${assignmentName}.targets`);
  }

  const autoRouting = section.auto_routing;
  if (autoRouting) {
    if (autoRouting.router_profile !== undefined) {
      assertProfile(autoRouting.router_profile, 'auto_routing.router_profile');
    }
    for (const [poolName, pool] of Object.entries(autoRouting.pools ?? {})) {
      for (const candidate of pool.candidates) {
        assertProfile(candidate.profile, `auto_routing.pools.${poolName} candidate`);
      }
      if (pool.fallback_profile !== undefined) {
        assertProfile(pool.fallback_profile, `auto_routing.pools.${poolName}.fallback_profile`);
      }
    }
  }
}
