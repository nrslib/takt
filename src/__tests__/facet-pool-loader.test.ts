import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { invalidateAllResolvedConfigCache, invalidateGlobalConfigCache } from '../infra/config/index.js';
import { getGlobalFacetPoolsDir, getProjectFacetPoolsDir, getBuiltinLanguageFacetPoolsDir, getBuiltinSharedFacetPoolsDir } from '../infra/config/paths.js';
import { loadWorkflowFromFile } from '../infra/config/loaders/workflowFileLoader.js';
import { loadWorkflowByIdentifier, resolveWorkflowCallTarget } from '../infra/config/loaders/workflowLoader.js';
import { composeDynamicFacets } from '../core/workflow/dynamic-facets/dynamicFacetComposer.js';
import { inspectWorkflowFile } from '../infra/config/loaders/workflowDoctor.js';
import { getWorkflowDescription } from '../infra/config/loaders/workflowPreview.js';
import type { AgentWorkflowStep, MachineCheckEvidence, WorkflowState } from '../core/models/types.js';
import { isNormalAgentWorkflowStep } from '../core/models/workflow-types.js';
import { DynamicFacetSelectorCoordinator } from '../core/workflow/dynamic-facets/dynamicFacetSelectorCoordinator.js';
import { DynamicFacetSelectionStore } from '../core/workflow/dynamic-facets/dynamicFacetSelectionStore.js';
import type { WorkflowEngineOptions } from '../core/workflow/types.js';
import { InstructionBuilder } from '../core/workflow/instruction/InstructionBuilder.js';
import { ReportInstructionBuilder } from '../core/workflow/instruction/ReportInstructionBuilder.js';
import { executeStructuredAgent } from '../agents/structured-caller/transport.js';
import { parseMachineCheckReviewResults } from './helpers/machine-check-review-results.js';
import { makeInstructionContext } from './test-helpers.js';

vi.mock('../agents/structured-caller/transport.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../agents/structured-caller/transport.js')>();
  return { ...actual, executeStructuredAgent: vi.fn() };
});

const COMPLETE_CALLER_RULES = `
    rules:
      - condition: done
        next: COMPLETE`;

const BACKEND_KNOWLEDGE_CONTENT = '# backend-api knowledge\n';
const TRANSACTION_POLICY_CONTENT = '# transaction-correctness policy\n';
const SIBLING_POLICY_CONTENT = '# sibling policy\n';
const POOL_TRANSACTION_POLICY_CONTENT = '# POOL transaction-correctness\n';

function writeFile(root: string, relativePath: string, content: string): string {
  const filePath = join(root, relativePath);
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, 'utf-8');
  return filePath;
}

function writeWorkflow(root: string, name: string, body: string, initialStep: string): string {
  return writeFile(root, `.takt/workflows/${name}.yaml`, `name: ${name}
initial_step: ${initialStep}
max_steps: 3
${body}
`);
}

function writeProjectPool(root: string, name: string, content: string): string {
  const fileName = name.endsWith('.yaml') || name.endsWith('.yml') ? name : `${name}.yaml`;
  return writeFile(root, `.takt/facet-pools/${fileName}`, content);
}

function writeGlobalPool(root: string, name: string, content: string): string {
  return writeFile(root, `facet-pools/${name}.yaml`, content);
}

function writeFacet(root: string, relativePath: string, content: string): string {
  return writeFile(root, relativePath, content);
}

function errorMessage(action: () => unknown): string {
  try {
    action();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('Expected action to throw');
}

function selectionState(stepName = 'edit', workflowName = 'machine-check-pool'): WorkflowState {
  return {
    workflowName,
    currentStep: stepName,
    iteration: 1,
    stepOutputs: new Map(),
    structuredOutputs: new Map(),
    systemContexts: new Map(),
    effectResults: new Map(),
    userInputs: [],
    personaSessions: new Map(),
    stepIterations: new Map([[stepName, 1]]),
    restoredStepIterationNames: new Set(),
    dynamicParallelSelections: new Map(),
    dynamicFacetSelections: new Map(),
    status: 'running',
  };
}

async function selectFacets(
  workflowInput: string | ReturnType<typeof loadWorkflowFromFile>,
  projectDir: string,
  { poolName = 'review', selectedId = 'review', stepName = 'edit', task = 'Review', workflowName = 'machine-check-pool' } = {},
) {
  const workflow = typeof workflowInput === 'string'
    ? loadWorkflowFromFile(workflowInput, projectDir)
    : workflowInput;
  const step = workflow.steps.find((candidate) => candidate.name === stepName);
  const pool = workflow.facetPools?.[poolName];
  if (step === undefined || pool === undefined || !('dynamicFacets' in step)) {
    throw new Error('Expected a dynamic facet step and compiled pool');
  }
  vi.mocked(executeStructuredAgent).mockResolvedValueOnce({
    persona: 'selector',
    status: 'done',
    content: '',
    timestamp: new Date(),
    structuredOutput: { selected_ids: [selectedId], rationale: 'Selected facet is relevant' },
  });
  const coordinator = new DynamicFacetSelectorCoordinator({
    engineOptions: {
      projectCwd: projectDir,
      selectorProvider: {
        provider: 'mock',
        providerSource: 'step',
        model: 'mock',
        modelSource: 'step',
        providerOptions: {},
      },
    } as unknown as WorkflowEngineOptions,
    failureDir: join(projectDir, '.takt', 'runs', 'run', 'failures'),
    selectionStore: new DynamicFacetSelectionStore(new Map()),
    getWorkflowReference: () => workflowName,
    workflowCallPath: [],
    commitSelection: vi.fn().mockResolvedValue(undefined),
    getReportDirectory: () => '.takt/reports',
    getReportsRootDirectory: () => '.takt/reports',
    getReportNames: () => [],
    getCwd: () => projectDir,
    inputReader: {
      readInputs: vi.fn().mockResolvedValue({
        reportDirectory: '.takt/reports',
        reportNames: [],
        changedPaths: ['src/input.ts'],
      }),
    } as unknown as ConstructorParameters<typeof DynamicFacetSelectorCoordinator>[0]['inputReader'],
  });
  const result = await coordinator.resolveDynamicFacets(step, selectionState(stepName, workflowName), task, pool);
  return { result, step, pool };
}

const INLINE_POOL_WORKFLOW = `
policies:
  coding: ../../facets/policies/coding.md
  architecture: ../../facets/knowledge/architecture.md
  transaction-correctness: ../../facets/policies/transaction-correctness.md
knowledge:
  architecture: ../../facets/knowledge/architecture.md
  backend-api: ../../facets/knowledge/backend-api.md
  database-transaction: ../../facets/knowledge/database-transaction.md
facet_pools:
  fix:
    candidates:
      - id: backend
        description: API、repository、server-side実装を扱う
        knowledge: backend-api
      - id: transaction
        description: transaction境界、rollback、排他制御を扱う
        policy: transaction-correctness
        knowledge: database-transaction
      - id: backward-compatibility
        description: 公開APIやschemaの互換性を維持する
        policy: transaction-correctness
steps:
  - name: fix
    persona: coder
    policy: [coding]
    knowledge: [architecture]
    dynamic_facets:
      pool: fix
      max_selected: 3
    instruction: fix
    edit: true${COMPLETE_CALLER_RULES}
`;

const EXTERNAL_POOL_WORKFLOW = `
policies:
  coding: ../../facets/policies/coding.md
knowledge:
  architecture: ../../facets/knowledge/architecture.md
facet_pools:
  fix:
    uses: implementation-fix
steps:
  - name: fix
    persona: coder
    policy: [coding]
    knowledge: [architecture]
    dynamic_facets:
      pool: fix
      max_selected: 3
    instruction: fix
    edit: true${COMPLETE_CALLER_RULES}
`;

const EXTERNAL_POOL_BODY = `policies:
  transaction-correctness: ./facets/policies/transaction-correctness.md
  backward-compatibility: ./facets/policies/backward-compatibility.md
knowledge:
  backend-api: ./facets/knowledge/backend-api.md
  database-transaction: ./facets/knowledge/database-transaction.md
candidates:
  - id: backend
    description: API、repository、server-side実装を扱う
    knowledge: backend-api
  - id: transaction
    description: transaction境界、rollback、排他制御を扱う
    policy: transaction-correctness
    knowledge: database-transaction
  - id: backward-compatibility
    description: 公開APIやschemaの互換性を維持する
    policy: backward-compatibility
`;

const STATIC_PARALLEL_CHILD_WORKFLOW = `
policies:
  coding: ../../facets/policies/coding.md
knowledge:
  architecture: ../../facets/knowledge/architecture.md
facet_pools:
  fix:
    candidates:
      - id: backend
        description: backend
        knowledge: architecture
steps:
  - name: parallel-parent
    parallel:
      - name: child
        persona: coder
        instruction: child
        dynamic_facets:
          pool: fix
          max_selected: 1
        rules:
          - condition: done
            next: COMPLETE
    rules:
      - condition: done
        next: COMPLETE
`;

const DYNAMIC_PARALLEL_CHILD_WORKFLOW = `
policies:
  coding: ../../facets/policies/coding.md
knowledge:
  architecture: ../../facets/knowledge/architecture.md
facet_pools:
  fix:
    candidates:
      - id: backend
        description: backend
        knowledge: architecture
steps:
  - name: parallel-parent
    parallel:
      fixed:
        - name: fixed-child
          persona: coder
          instruction: fixed
          dynamic_facets:
            pool: fix
            max_selected: 1
          rules:
            - condition: done
              next: COMPLETE
      pool:
        - name: pool-child
          description: pool child
          persona: coder
          instruction: pool
          dynamic_facets:
            pool: fix
          rules:
            - condition: done
              next: COMPLETE
    rules:
      - condition: done
        next: COMPLETE
`;

describe('facet_pools loader (C-INLINE-POOL, C-EXTERNAL-POOL, C-POOL-NORMALIZE, C-POOL-LOOKUP, C-POOL-PROVENANCE)', () => {
  let projectDir: string;
  let globalConfigDir: string;
  let previousConfigDir: string | undefined;

  beforeEach(() => {
    previousConfigDir = process.env.TAKT_CONFIG_DIR;
    projectDir = mkdtempSync(join(tmpdir(), 'takt-facet-pool-project-'));
    globalConfigDir = mkdtempSync(join(tmpdir(), 'takt-facet-pool-global-'));
    process.env.TAKT_CONFIG_DIR = globalConfigDir;
    invalidateGlobalConfigCache();
    invalidateAllResolvedConfigCache();
    writeFacet(projectDir, 'facets/policies/coding.md', '# coding policy\n');
    writeFacet(projectDir, 'facets/policies/transaction-correctness.md', TRANSACTION_POLICY_CONTENT);
    writeFacet(projectDir, 'facets/policies/backward-compatibility.md', '# backward-compatibility policy\n');
    writeFacet(projectDir, 'facets/knowledge/architecture.md', '# architecture knowledge\n');
    writeFacet(projectDir, 'facets/knowledge/backend-api.md', BACKEND_KNOWLEDGE_CONTENT);
    writeFacet(projectDir, 'facets/knowledge/database-transaction.md', '# database-transaction knowledge\n');
  });

  afterEach(() => {
    rmSync(projectDir, { recursive: true, force: true });
    rmSync(globalConfigDir, { recursive: true, force: true });
    if (previousConfigDir === undefined) {
      delete process.env.TAKT_CONFIG_DIR;
    } else {
      process.env.TAKT_CONFIG_DIR = previousConfigDir;
    }
    invalidateGlobalConfigCache();
    invalidateAllResolvedConfigCache();
  });

  describe('C-INLINE-POOL: inline facet_pools.<name>', () => {
    it('should load an inline pool and resolve candidate facets through workflow-local sections (alias + bare facet lookup)', () => {
      const workflowPath = writeWorkflow(projectDir, 'inline-pool', INLINE_POOL_WORKFLOW, 'fix');
      const workflow = loadWorkflowFromFile(workflowPath, projectDir);

      expect(workflow.facetPools).toBeDefined();
      const pool = workflow.facetPools?.fix;
      expect(pool).toBeDefined();
      expect(pool?.source).toBe('inline');
      expect(pool?.candidates.map((c) => c.id)).toEqual(['backend', 'transaction', 'backward-compatibility']);
      // backend candidate resolves knowledge:backend-api to workflow-local section content
      const backend = pool?.candidates.find((c) => c.id === 'backend');
      expect(backend?.knowledgeRefs).toEqual(['backend-api']);
      // S1: the alias resolves to the workflow section's facet file body, not the ref name.
      expect(backend?.resolvedKnowledgeContents?.[0]?.content).toBe(BACKEND_KNOWLEDGE_CONTENT);
      expect(backend?.resolvedKnowledgeContents?.[0]?.sourcePath).toBeDefined();
    });

    it('should resolve a bare facet name in an inline pool via the builtin/global layer when not in workflow sections', () => {
      const workflowPath = writeWorkflow(projectDir, 'inline-pool', INLINE_POOL_WORKFLOW, 'fix');
      const workflow = loadWorkflowFromFile(workflowPath, projectDir);
      // transaction candidate's policy:transaction-correctness is aliased via workflow policies section
      const transaction = workflow.facetPools?.fix?.candidates.find((c) => c.id === 'transaction');
      expect(transaction?.policyRefs).toEqual(['transaction-correctness']);
      expect(transaction?.resolvedPolicyContents?.[0]?.content).toBe(TRANSACTION_POLICY_CONTENT);
    });
  });

  describe('C-EXTERNAL-POOL: external `uses`', () => {
    it('uses a pool mapping before the same-named local facet and resolves unmapped candidate facets in order', () => {
      writeProjectPool(projectDir, 'implementation-fix', `policies:
  review: ./custom/review.md
candidates:
  - id: backend
    description: Review backend changes
    policy: [review, coding]
    knowledge: backend
`);
      const reviewPath = writeFacet(projectDir, '.takt/facet-pools/custom/review.md', '# Mapped review\n');
      writeFacet(projectDir, '.takt/facets/policies/review.md', '# Local review\n');
      const codingPath = writeFacet(projectDir, '.takt/facets/policies/coding.md', '# Local coding\n');
      const backendPath = writeFacet(projectDir, '.takt/facets/knowledge/backend.md', '# Local backend\n');
      writeFacet(projectDir, '.takt/facet-pools/facets/knowledge/backend.md', '# Pool directory backend\n');

      const workflowPath = writeWorkflow(
        projectDir, 'external-pool-local', EXTERNAL_POOL_WORKFLOW.replace('max_selected: 3', 'max_selected: 1'), 'fix',
      );
      const candidate = loadWorkflowFromFile(workflowPath, projectDir).facetPools?.fix?.candidates[0];

      expect(candidate?.resolvedPolicyContents).toEqual([
        { sourcePath: reviewPath, refName: 'review', content: '# Mapped review\n' },
        { sourcePath: codingPath, refName: 'coding', content: '# Local coding\n' },
      ]);
      expect(candidate?.resolvedKnowledgeContents).toEqual([
        { sourcePath: backendPath, refName: 'backend', content: '# Local backend\n' },
      ]);
    });

    it('fails when an explicit mapping points at a missing file even if the local name exists', () => {
      writeProjectPool(projectDir, 'implementation-fix', `policies:
  review: ./custom/missing.md
candidates:
  - id: review
    description: Review changes
    policy: review
`);
      writeFacet(projectDir, '.takt/facets/policies/review.md', '# Local review\n');
      const workflowPath = writeWorkflow(
        projectDir, 'external-pool-missing-map', EXTERNAL_POOL_WORKFLOW.replace('max_selected: 3', 'max_selected: 1'), 'fix',
      );

      expect(() => loadWorkflowFromFile(workflowPath, projectDir)).toThrow(/missing\.md/);
    });

    it('rejects a bare facet that points outside the pool resource root through a symlink', () => {
      writeProjectPool(projectDir, 'implementation-fix', `candidates:
  - id: review
    description: Review changes
    policy: review
`);
      const outsidePath = writeFacet(projectDir, 'facets/policies/review.md', '# Project review\n');
      mkdirSync(join(projectDir, '.takt/facets/policies'), { recursive: true });
      symlinkSync(outsidePath, join(projectDir, '.takt/facets/policies/review.md'));
      const workflowPath = writeWorkflow(
        projectDir, 'external-pool-link', EXTERNAL_POOL_WORKFLOW.replace('max_selected: 3', 'max_selected: 1'), 'fix',
      );

      expect(() => loadWorkflowFromFile(workflowPath, projectDir)).toThrow(/pool source layer root/);
    });

    it('should load an external pool resource and resolve candidate facets from the pool file directory', () => {
      // External pool lives in project facet-pools/ with its own facets dir alongside
      writeProjectPool(projectDir, 'implementation-fix', EXTERNAL_POOL_BODY);
      writeFacet(projectDir, '.takt/facet-pools/facets/policies/transaction-correctness.md', '# ext transaction-correctness\n');
      writeFacet(projectDir, '.takt/facet-pools/facets/policies/backward-compatibility.md', '# ext backward-compatibility\n');
      writeFacet(projectDir, '.takt/facet-pools/facets/knowledge/backend-api.md', '# ext backend-api\n');
      writeFacet(projectDir, '.takt/facet-pools/facets/knowledge/database-transaction.md', '# ext database-transaction\n');

      const workflowPath = writeWorkflow(projectDir, 'external-pool', EXTERNAL_POOL_WORKFLOW, 'fix');
      const workflow = loadWorkflowFromFile(workflowPath, projectDir);

      expect(workflow.facetPools).toBeDefined();
      const pool = workflow.facetPools?.fix;
      expect(pool?.candidates.map((c) => c.id)).toEqual(['backend', 'transaction', 'backward-compatibility']);
    });

    it('should resolve an external pool facet parent beside the source without capturing the caller layer', () => {
      const poolBody = `policies:
  child-policy: ./facets/policies/child-policy.md
candidates:
  - id: child
    description: child policy
    policy: child-policy
`;
      writeProjectPool(projectDir, 'implementation-fix', poolBody);
      writeFacet(
        projectDir,
        '.takt/facet-pools/facets/policies/child-policy.md',
        '{extends:base-policy}\n# Pool child\n',
      );
      writeFacet(projectDir, '.takt/facet-pools/facets/policies/base-policy.md', '# Pool base\n');
      writeFacet(projectDir, 'facets/policies/base-policy.md', '# Caller base\n');

      const workflowPath = writeWorkflow(
        projectDir,
        'external-pool-sibling-parent',
        EXTERNAL_POOL_WORKFLOW.replace('max_selected: 3', 'max_selected: 1'),
        'fix',
      );
      const workflow = loadWorkflowFromFile(workflowPath, projectDir);

      expect(workflow.facetPools?.fix?.candidates[0]?.resolvedPolicyContents?.[0]?.content)
        .toBe('# Pool base\n\n# Pool child\n');
    });

    it('should reject a symlinked external pool facet parent instead of reading outside the pool', () => {
      const poolBody = `policies:
  child-policy: ./facets/policies/child-policy.md
candidates:
  - id: child
    description: child policy
    policy: child-policy
`;
      writeProjectPool(projectDir, 'implementation-fix', poolBody);
      writeFacet(
        projectDir,
        '.takt/facet-pools/facets/policies/child-policy.md',
        '{extends:base-policy}\n# Pool child\n',
      );
      const outsideParentPath = writeFacet(projectDir, 'secrets/base-policy.md', '# Outside base\n');
      symlinkSync(
        outsideParentPath,
        join(projectDir, '.takt/facet-pools/facets/policies/base-policy.md'),
      );

      const workflowPath = writeWorkflow(
        projectDir,
        'external-pool-symlink-parent',
        EXTERNAL_POOL_WORKFLOW.replace('max_selected: 3', 'max_selected: 1'),
        'fix',
      );

      expect(() => loadWorkflowFromFile(workflowPath, projectDir)).toThrow(
        /Facet inheritance parent must stay beside the source facet and must not use symlinks/,
      );
    });

    it('should reject an external pool parent reference that escapes the sibling facet namespace', () => {
      const poolBody = `policies:
  child-policy: ./facets/policies/child-policy.md
candidates:
  - id: child
    description: child policy
    policy: child-policy
`;
      writeProjectPool(projectDir, 'implementation-fix', poolBody);
      writeFacet(
        projectDir,
        '.takt/facet-pools/facets/policies/child-policy.md',
        '{extends:../outside-policy}\n# Pool child\n',
      );
      writeFacet(projectDir, '.takt/facet-pools/facets/outside-policy.md', '# Outside policy\n');

      const workflowPath = writeWorkflow(
        projectDir,
        'external-pool-traversal-parent',
        EXTERNAL_POOL_WORKFLOW.replace('max_selected: 3', 'max_selected: 1'),
        'fix',
      );

      expect(() => loadWorkflowFromFile(workflowPath, projectDir)).toThrow(
        /only bare facet names are supported/,
      );
    });

    it('should NOT capture a same-named alias from the caller workflow (C-EXTERNAL-POOL 暗黙 capture 拒否)', () => {
      // Caller defines a policy alias "transaction-correctness" pointing to a DIFFERENT file.
      // External pool defines its own "transaction-correctness" pointing to its own file.
      // The resolved candidate facet content must come from the pool's file, not the caller's.
      writeProjectPool(projectDir, 'implementation-fix', EXTERNAL_POOL_BODY);
      writeFacet(projectDir, '.takt/facet-pools/facets/policies/transaction-correctness.md', POOL_TRANSACTION_POLICY_CONTENT);
      writeFacet(projectDir, '.takt/facet-pools/facets/policies/backward-compatibility.md', '# POOL backward-compatibility\n');
      writeFacet(projectDir, '.takt/facet-pools/facets/knowledge/backend-api.md', '# POOL backend-api\n');
      writeFacet(projectDir, '.takt/facet-pools/facets/knowledge/database-transaction.md', '# POOL database-transaction\n');

      const callerWorkflow = `
policies:
  coding: ../../facets/policies/coding.md
  transaction-correctness: ../../facets/policies/transaction-correctness.md
knowledge:
  architecture: ../../facets/knowledge/architecture.md
facet_pools:
  fix:
    uses: implementation-fix
steps:
  - name: fix
    persona: coder
    policy: [coding]
    knowledge: [architecture]
    dynamic_facets:
      pool: fix
      max_selected: 3
    instruction: fix
    edit: true${COMPLETE_CALLER_RULES}
`;
      const workflowPath = writeWorkflow(projectDir, 'external-pool-no-capture', callerWorkflow, 'fix');
      const workflow = loadWorkflowFromFile(workflowPath, projectDir);

      const transaction = workflow.facetPools?.fix?.candidates.find((c) => c.id === 'transaction');
      // The candidate's resolved policy content must reference the POOL's transaction-correctness file,
      // proving the caller's same-named alias was not captured.
      expect(transaction?.resolvedPolicyContents?.[0]?.content).toBe(POOL_TRANSACTION_POLICY_CONTENT);
    });

    it('should reject nested uses/params/$param in an external pool (C-EXTERNAL-NESTED)', () => {
      const nestedPoolBody = `policies:
  transaction-correctness: ./facets/policies/transaction-correctness.md
knowledge:
  backend-api: ./facets/knowledge/backend-api.md
candidates:
  - id: backend
    description: backend
    knowledge: backend-api
uses: another-pool
`;
      writeProjectPool(projectDir, 'implementation-fix', nestedPoolBody);
      const workflowPath = writeWorkflow(projectDir, 'external-pool-nested', EXTERNAL_POOL_WORKFLOW, 'fix');
      expect(() => loadWorkflowFromFile(workflowPath, projectDir)).toThrow();
    });

    it('rejects an unmapped name missing from the pool resource root even when it exists elsewhere', () => {
      const poolBodyWithBare = `policies:
  transaction-correctness: ./facets/policies/transaction-correctness.md
knowledge:
  backend-api: ./facets/knowledge/backend-api.md
candidates:
  - id: backend
    description: backend
    knowledge: backend-api
  - id: orphan
    description: orphan candidate
    policy: orphan-policy
`;
      writeProjectPool(projectDir, 'implementation-fix', poolBodyWithBare);
      writeFacet(projectDir, '.takt/facet-pools/facets/policies/transaction-correctness.md', '# ext\n');
      writeFacet(projectDir, '.takt/facet-pools/facets/knowledge/backend-api.md', '# ext\n');
      // Caller project facet that the pool must NOT capture.
      writeFacet(projectDir, 'facets/policies/orphan-policy.md', '# caller orphan policy\n');
      writeFacet(projectDir, '.takt/facet-pools/facets/policies/orphan-policy.md', '# pool directory policy\n');
      writeFacet(globalConfigDir, 'facets/policies/orphan-policy.md', '# global policy\n');

      const callerWorkflow = `
policies:
  coding: ../../facets/policies/coding.md
  orphan-policy: ../../facets/policies/orphan-policy.md
knowledge:
  architecture: ../../facets/knowledge/architecture.md
facet_pools:
  fix:
    uses: implementation-fix
steps:
  - name: fix
    persona: coder
    policy: [coding]
    knowledge: [architecture]
    dynamic_facets:
      pool: fix
      max_selected: 3
    instruction: fix
    edit: true${COMPLETE_CALLER_RULES}
`;
      const workflowPath = writeWorkflow(projectDir, 'external-pool-bare-fail', callerWorkflow, 'fix');
      expect(() => loadWorkflowFromFile(workflowPath, projectDir)).toThrow(/unknown policy "orphan-policy"/);
    });
  });

  describe('C-POOL-NORMALIZE: inline and external normalize to the same ResolvedFacetPool shape', () => {
    it('should produce the same ResolvedFacetPool shape for inline and external definitions', () => {
      // Inline
      const inlinePath = writeWorkflow(projectDir, 'inline-pool-norm', INLINE_POOL_WORKFLOW, 'fix');
      const inlineWorkflow = loadWorkflowFromFile(inlinePath, projectDir);
      const inlinePool = inlineWorkflow.facetPools?.fix;

      // External
      writeProjectPool(projectDir, 'implementation-fix', EXTERNAL_POOL_BODY);
      writeFacet(projectDir, '.takt/facet-pools/facets/policies/transaction-correctness.md', '# ext transaction-correctness\n');
      writeFacet(projectDir, '.takt/facet-pools/facets/policies/backward-compatibility.md', '# ext backward-compatibility\n');
      writeFacet(projectDir, '.takt/facet-pools/facets/knowledge/backend-api.md', '# ext backend-api\n');
      writeFacet(projectDir, '.takt/facet-pools/facets/knowledge/database-transaction.md', '# ext database-transaction\n');
      const externalPath = writeWorkflow(projectDir, 'external-pool-norm', EXTERNAL_POOL_WORKFLOW, 'fix');
      const externalWorkflow = loadWorkflowFromFile(externalPath, projectDir);
      const externalPool = externalWorkflow.facetPools?.fix;

      // Both pools have the same candidate ids and the same structural shape.
      expect(inlinePool?.candidates.map((c) => c.id)).toEqual(externalPool?.candidates.map((c) => c.id));
      // ResolvedFacetPool carries a `source` discriminator used by preview; inline/external
      // are normalized to the same shape while preserving their origin metadata (order.md:339).
      expect(inlinePool?.source).toBe('inline');
      expect(externalPool?.source).toBe('external');
    });
  });

  describe('DFP-002/DFP-006: parallel child dynamic facet loading', () => {
    it('should retain dynamic facets on static parallel children during normalization (DFP-002)', () => {
      const workflowPath = writeWorkflow(
        projectDir,
        'static-parallel-facets',
        STATIC_PARALLEL_CHILD_WORKFLOW,
        'parallel-parent',
      );
      const workflow = loadWorkflowFromFile(workflowPath, projectDir);
      const parent = workflow.steps[0];

      if (!parent || !('parallel' in parent) || parent.parallel === undefined || !Array.isArray(parent.parallel)) {
        throw new Error('Expected a static parallel workflow step');
      }
      const child = parent.parallel[0];
      if (child === undefined || !isNormalAgentWorkflowStep(child)) {
        throw new Error('Expected a normal static parallel child');
      }
      expect(child.dynamicFacets).toEqual({ pool: 'fix', maxSelected: 1 });
    });

    it('should retain dynamic facets on dynamic parallel fixed and pool children during normalization (DFP-002)', () => {
      const workflowPath = writeWorkflow(
        projectDir,
        'dynamic-parallel-facets',
        DYNAMIC_PARALLEL_CHILD_WORKFLOW,
        'parallel-parent',
      );
      const workflow = loadWorkflowFromFile(workflowPath, projectDir);
      const parent = workflow.steps[0];

      if (!parent || !('parallel' in parent) || parent.parallel === undefined || Array.isArray(parent.parallel)) {
        throw new Error('Expected a dynamic parallel workflow step');
      }
      expect(parent.parallel.fixed[0]?.dynamicFacets).toEqual({ pool: 'fix', maxSelected: 1 });
      expect(parent.parallel.pool[0]?.dynamicFacets).toEqual({ pool: 'fix' });
    });

    it('should reject an unknown facet pool on a nested static parallel child (DFP-006)', () => {
      const workflow = STATIC_PARALLEL_CHILD_WORKFLOW.replace('pool: fix', 'pool: missing');
      const workflowPath = writeWorkflow(projectDir, 'static-parallel-missing-pool', workflow, 'parallel-parent');

      const error = errorMessage(() => loadWorkflowFromFile(workflowPath, projectDir));
      expect(error).toContain('unknown facet pool "missing"');
      expect(error).toContain('parallel');
    });

    it('should reject an unknown facet pool on a dynamic parallel fixed child (DFP-017)', () => {
      const workflow = DYNAMIC_PARALLEL_CHILD_WORKFLOW.replace(
        'dynamic_facets:\n            pool: fix\n            max_selected: 1',
        'dynamic_facets:\n            pool: missing\n            max_selected: 1',
      );
      const workflowPath = writeWorkflow(projectDir, 'dynamic-parallel-fixed-missing-pool', workflow, 'parallel-parent');

      const error = errorMessage(() => loadWorkflowFromFile(workflowPath, projectDir));
      expect(error).toContain('unknown facet pool "missing"');
      expect(error).toContain('parallel');
    });

    it('should reject max_selected exceeding candidates on a dynamic parallel fixed child (DFP-017)', () => {
      const workflow = DYNAMIC_PARALLEL_CHILD_WORKFLOW.replace(
        'dynamic_facets:\n            pool: fix\n            max_selected: 1',
        'dynamic_facets:\n            pool: fix\n            max_selected: 2',
      );
      const workflowPath = writeWorkflow(projectDir, 'dynamic-parallel-fixed-max-selected', workflow, 'parallel-parent');

      const error = errorMessage(() => loadWorkflowFromFile(workflowPath, projectDir));
      expect(error).toContain('exceeds candidate count');
      expect(error).toContain('parallel');
    });

    it('should reject max_selected exceeding candidates on a nested dynamic pool child (DFP-006)', () => {
      const workflow = DYNAMIC_PARALLEL_CHILD_WORKFLOW.replace(
        'pool: fix\n          rules:',
        'pool: fix\n            max_selected: 2\n          rules:',
      );
      const workflowPath = writeWorkflow(projectDir, 'dynamic-parallel-max-selected', workflow, 'parallel-parent');

      const error = errorMessage(() => loadWorkflowFromFile(workflowPath, projectDir));
      expect(error).toContain('exceeds candidate count');
      expect(error).toContain('parallel');
    });
  });

  describe('C-POOL-LOOKUP: exploration order and trust boundary', () => {
    it('should resolve a bare name in .yaml then .yml extension order (C-POOL-LOOKUP: bare name 拡張子順)', () => {
      // Provide both .yaml and .yml; .yaml should win.
      writeProjectPool(projectDir, 'implementation-fix.yaml', EXTERNAL_POOL_BODY);
      writeProjectPool(projectDir, 'implementation-fix.yml', `policies:
  other: ./facets/policies/other.md
knowledge:
  other: ./facets/knowledge/other.md
candidates:
  - id: other
    description: other
    knowledge: other
`);
      writeFacet(projectDir, '.takt/facet-pools/facets/policies/transaction-correctness.md', '# ext\n');
      writeFacet(projectDir, '.takt/facet-pools/facets/policies/backward-compatibility.md', '# ext\n');
      writeFacet(projectDir, '.takt/facet-pools/facets/knowledge/backend-api.md', '# ext\n');
      writeFacet(projectDir, '.takt/facet-pools/facets/knowledge/database-transaction.md', '# ext\n');

      const workflowPath = writeWorkflow(projectDir, 'ext-yaml-order', EXTERNAL_POOL_WORKFLOW, 'fix');
      const workflow = loadWorkflowFromFile(workflowPath, projectDir);

      expect(workflow.facetPools?.fix?.candidates.map((c) => c.id)).toEqual(['backend', 'transaction', 'backward-compatibility']);
    });

    it('should prefer project-local pool over global pool (C-POOL-LOOKUP: project > global)', () => {
      writeProjectPool(projectDir, 'implementation-fix', EXTERNAL_POOL_BODY);
      writeGlobalPool(globalConfigDir, 'implementation-fix', `policies:
  global-pool: ./facets/policies/global-pool.md
knowledge:
  global-pool: ./facets/knowledge/global-pool.md
candidates:
  - id: global-only
    description: global-only candidate
    knowledge: global-pool
`);
      writeFacet(projectDir, '.takt/facet-pools/facets/policies/transaction-correctness.md', '# ext\n');
      writeFacet(projectDir, '.takt/facet-pools/facets/policies/backward-compatibility.md', '# ext\n');
      writeFacet(projectDir, '.takt/facet-pools/facets/knowledge/backend-api.md', '# ext\n');
      writeFacet(projectDir, '.takt/facet-pools/facets/knowledge/database-transaction.md', '# ext\n');

      const workflowPath = writeWorkflow(projectDir, 'ext-project-over-global', EXTERNAL_POOL_WORKFLOW, 'fix');
      const workflow = loadWorkflowFromFile(workflowPath, projectDir);

      expect(workflow.facetPools?.fix?.candidates.map((c) => c.id)).toEqual(['backend', 'transaction', 'backward-compatibility']);
    });

    it('resolves a global pool candidate from the global resource root even when the project has a matching facet', () => {
      writeGlobalPool(globalConfigDir, 'implementation-fix', `candidates:
  - id: backend
    description: Backend work
    knowledge: backend-api
`);
      const backend = writeFacet(globalConfigDir, 'facets/knowledge/backend-api.md', '# Global backend\n');
      writeFacet(projectDir, '.takt/facets/knowledge/backend-api.md', '# Project backend\n');

      const workflowPath = writeWorkflow(
        projectDir, 'ext-global-fallback', EXTERNAL_POOL_WORKFLOW.replace('max_selected: 3', 'max_selected: 1'), 'fix',
      );
      const workflow = loadWorkflowFromFile(workflowPath, projectDir);

      expect(workflow.facetPools?.fix?.candidates[0]?.resolvedKnowledgeContents[0]?.sourcePath).toBe(backend);
    });

    it('should reject a symlinked candidate directory (C-POOL-LOOKUP: symlink 拒否)', () => {
      // Create a symlinked facet-pools dir pointing to a real dir.
      const realDir = mkdtempSync(join(tmpdir(), 'takt-facet-pool-real-'));
      writeFileSync(join(realDir, 'implementation-fix.yaml'), EXTERNAL_POOL_BODY, 'utf-8');
      mkdirSync(join(realDir, 'facets/policies'), { recursive: true });
      writeFileSync(join(realDir, 'facets/policies/transaction-correctness.md'), '# real\n');
      mkdirSync(join(realDir, 'facets/knowledge'), { recursive: true });
      writeFileSync(join(realDir, 'facets/knowledge/backend-api.md'), '# real\n');
      writeFileSync(join(realDir, 'facets/policies/backward-compatibility.md'), '# real\n');
      writeFileSync(join(realDir, 'facets/knowledge/database-transaction.md'), '# real\n');

      mkdirSync(join(projectDir, '.takt'), { recursive: true });
      symlinkSync(realDir, join(projectDir, '.takt', 'facet-pools'));

      const workflowPath = writeWorkflow(projectDir, 'ext-symlink', EXTERNAL_POOL_WORKFLOW, 'fix');
      expect(() => loadWorkflowFromFile(workflowPath, projectDir)).toThrow();
    });

    it('should reject a missing external pool reference (C-LOAD-FAILFAST: dynamic_facets.pool が未知)', () => {
      const workflowPath = writeWorkflow(projectDir, 'ext-missing', EXTERNAL_POOL_WORKFLOW, 'fix');
      expect(() => loadWorkflowFromFile(workflowPath, projectDir)).toThrow();
    });

    it('should reject an external pool reference that escapes the candidate root via traversal (C-POOL-LOOKUP: traversal 拒否)', () => {
      // A scoped ref like @owner/repo/name is required for traversal; bare names with ".." are rejected at parse.
      // Here we test that a pool file located outside the candidate dir is not resolved by a bare name.
      // We write a pool outside the facet-pools dir and reference it by bare name; it must not be found.
      const workflow = `
facet_pools:
  fix:
    uses: ../escape
steps:
  - name: fix
    persona: coder
    instruction: fix
    edit: true${COMPLETE_CALLER_RULES}
`;
      const workflowPath = writeWorkflow(projectDir, 'ext-traversal', workflow, 'fix');
      expect(() => loadWorkflowFromFile(workflowPath, projectDir)).toThrow();
    });

    it('should reject an external pool map value that traverses outside the pool source layer root (C-POOL-LOOKUP: map 値 traversal 拒否)', () => {
      // The pool lives in .takt/facet-pools/ so the pool source layer root is .takt/.
      // A map value like ../../secrets/leaked.md escapes .takt/ and must fail-fast at load.
      const traversalPoolBody = `policies:
  leaked: ../../secrets/leaked.md
knowledge:
  backend-api: ./facets/knowledge/backend-api.md
candidates:
  - id: backend
    description: backend
    knowledge: backend-api
`;
      writeProjectPool(projectDir, 'implementation-fix', traversalPoolBody);
      writeFacet(projectDir, '.takt/facet-pools/facets/knowledge/backend-api.md', '# ext backend-api\n');
      // Place the secret file outside .takt/ so it resolves but must be rejected.
      writeFacet(projectDir, 'secrets/leaked.md', 'SECRET-CONTENT-LEAKED');

      const workflowPath = writeWorkflow(projectDir, 'ext-map-traversal', EXTERNAL_POOL_WORKFLOW, 'fix');
      expect(() => loadWorkflowFromFile(workflowPath, projectDir)).toThrow(/pool source layer root/);
    });

    it('should reject an external pool candidate ref that traverses outside the pool source layer root (C-POOL-LOOKUP: candidate ref traversal 拒否)', () => {
      // Candidate policy ref is a resource path form (./, ../, /, ~/ or .md suffix) that escapes root.
      // Pool lives in .takt/facet-pools/ so root is .takt/. ../../secrets/leaked.md escapes .takt/.
      const traversalCandidatePoolBody = `policies:
  transaction-correctness: ./facets/policies/transaction-correctness.md
knowledge:
  backend-api: ./facets/knowledge/backend-api.md
candidates:
  - id: leaky
    description: leaky candidate
    policy: ../../secrets/leaked.md
`;
      writeProjectPool(projectDir, 'implementation-fix', traversalCandidatePoolBody);
      writeFacet(projectDir, '.takt/facet-pools/facets/policies/transaction-correctness.md', '# ext\n');
      writeFacet(projectDir, '.takt/facet-pools/facets/knowledge/backend-api.md', '# ext\n');
      writeFacet(projectDir, 'secrets/leaked.md', 'SECRET-CONTENT-LEAKED');

      const workflowPath = writeWorkflow(projectDir, 'ext-candidate-traversal', EXTERNAL_POOL_WORKFLOW, 'fix');
      expect(() => loadWorkflowFromFile(workflowPath, projectDir)).toThrow(/pool source layer root/);
    });

    it('should allow a legitimate sibling ../facets/... reference inside the pool source layer root (C-POOL-LOOKUP: root 内 sibling 参照許可)', () => {
      // Pool lives in .takt/facet-pools/; root is .takt/. A ../facets/... reference resolves into
      // .takt/facets/... which stays inside .takt/ and must be allowed (project sibling reference).
      const siblingPoolBody = `policies:
  sibling-policy: ../facets/policies/sibling-policy.md
knowledge:
  backend-api: ./facets/knowledge/backend-api.md
candidates:
  - id: backend
    description: backend
    policy: sibling-policy
    knowledge: backend-api
`;
      writeProjectPool(projectDir, 'implementation-fix', siblingPoolBody);
      writeFacet(projectDir, '.takt/facet-pools/facets/knowledge/backend-api.md', '# ext backend-api\n');
      writeFacet(projectDir, '.takt/facets/policies/sibling-policy.md', SIBLING_POLICY_CONTENT);

      const siblingWorkflow = `
facet_pools:
  fix:
    uses: implementation-fix
steps:
  - name: fix
    persona: coder
    dynamic_facets:
      pool: fix
      max_selected: 1
    instruction: fix
    edit: true${COMPLETE_CALLER_RULES}
`;
      const workflowPath = writeWorkflow(projectDir, 'ext-sibling-ok', siblingWorkflow, 'fix');
      const workflow = loadWorkflowFromFile(workflowPath, projectDir);
      const candidate = workflow.facetPools?.fix?.candidates.find((c) => c.id === 'backend');
      expect(candidate?.resolvedPolicyContents?.[0]?.content).toBe(SIBLING_POLICY_CONTENT);
    });

    it('should reject an external pool map value with an absolute path (C-POOL-LOOKUP: 絶対パス 拒否)', () => {
      const absPoolBody = `policies:
  leaked: /etc/passwd
knowledge:
  backend-api: ./facets/knowledge/backend-api.md
candidates:
  - id: backend
    description: backend
    knowledge: backend-api
`;
      writeProjectPool(projectDir, 'implementation-fix', absPoolBody);
      writeFacet(projectDir, '.takt/facet-pools/facets/knowledge/backend-api.md', '# ext\n');

      const workflowPath = writeWorkflow(projectDir, 'ext-absolute-path', EXTERNAL_POOL_WORKFLOW, 'fix');
      expect(() => loadWorkflowFromFile(workflowPath, projectDir)).toThrow();
    });
  });

  describe('C-POOL-PROVENANCE: doctor/preview track pool source', () => {
    it('doctor should report the external pool source path and dependency (C-DOCTOR-POOL, C-POOL-PROVENANCE)', () => {
      writeProjectPool(projectDir, 'implementation-fix', EXTERNAL_POOL_BODY);
      writeFacet(projectDir, '.takt/facet-pools/facets/policies/transaction-correctness.md', '# ext\n');
      writeFacet(projectDir, '.takt/facet-pools/facets/policies/backward-compatibility.md', '# ext\n');
      writeFacet(projectDir, '.takt/facet-pools/facets/knowledge/backend-api.md', '# ext\n');
      writeFacet(projectDir, '.takt/facet-pools/facets/knowledge/database-transaction.md', '# ext\n');

      const workflowPath = writeWorkflow(projectDir, 'ext-doctor', EXTERNAL_POOL_WORKFLOW, 'fix');
      const report = inspectWorkflowFile(workflowPath, projectDir);

      // No error diagnostics expected when everything resolves.
      expect(report.diagnostics.some((d) => d.level === 'error')).toBe(false);
    });

    it('doctor should report a missing external pool reference as an error (C-DOCTOR-POOL: 未知 pool)', () => {
      const workflowPath = writeWorkflow(projectDir, 'ext-doctor-missing', EXTERNAL_POOL_WORKFLOW, 'fix');
      const report = inspectWorkflowFile(workflowPath, projectDir);
      expect(report.diagnostics.some((d) => d.level === 'error')).toBe(true);
    });

    it('doctor should not report errors for an inline pool with valid relative .md paths (C-DOCTOR-POOL: 正常系)', () => {
      writeFacet(projectDir, 'facets/policies/coding.md', '# coding\n');
      writeFacet(projectDir, 'facets/knowledge/architecture.md', '# architecture\n');
      writeFacet(projectDir, 'facets/policies/transaction-correctness.md', '# transaction\n');
      writeFacet(projectDir, 'facets/knowledge/backend-api.md', '# backend\n');
      writeFacet(projectDir, 'facets/knowledge/database-transaction.md', '# database\n');

      const workflowPath = writeWorkflow(projectDir, 'inline-doctor-ok', INLINE_POOL_WORKFLOW, 'fix');
      const report = inspectWorkflowFile(workflowPath, projectDir);
      expect(report.diagnostics.some((d) => d.level === 'error')).toBe(false);
    });

    it('doctor should report an error for an inline pool referencing a non-existent .md file (C-DOCTOR-POOL: 存在しない.md)', () => {
      const workflow = `
policies:
  coding: ../../facets/policies/coding.md
  missing: ../../facets/policies/does-not-exist.md
knowledge:
  architecture: ../../facets/knowledge/architecture.md
facet_pools:
  fix:
    candidates:
      - id: broken
        description: references a missing file
        policy: missing
      - id: ok
        description: valid candidate
        policy: coding
steps:
  - name: fix
    persona: coder
    policy: [coding]
    knowledge: [architecture]
    dynamic_facets:
      pool: fix
      max_selected: 3
    instruction: fix
    edit: true${COMPLETE_CALLER_RULES}
`;
      writeFacet(projectDir, 'facets/policies/coding.md', '# coding\n');
      writeFacet(projectDir, 'facets/knowledge/architecture.md', '# architecture\n');

      const workflowPath = writeWorkflow(projectDir, 'inline-doctor-missing-md', workflow, 'fix');
      const report = inspectWorkflowFile(workflowPath, projectDir);
      expect(report.diagnostics.some((d) => d.level === 'error')).toBe(true);
      const errorDiag = report.diagnostics.find((d) => d.level === 'error');
      expect(errorDiag?.message).toContain('does-not-exist.md');
    });

    it('preview should include dynamic pool name, candidate IDs, and source (C-PREVIEW-POOL)', () => {
      writeProjectPool(projectDir, 'implementation-fix', EXTERNAL_POOL_BODY);
      writeFacet(projectDir, '.takt/facet-pools/facets/policies/transaction-correctness.md', '# ext\n');
      writeFacet(projectDir, '.takt/facet-pools/facets/policies/backward-compatibility.md', '# ext\n');
      writeFacet(projectDir, '.takt/facet-pools/facets/knowledge/backend-api.md', '# ext\n');
      writeFacet(projectDir, '.takt/facet-pools/facets/knowledge/database-transaction.md', '# ext\n');

      const workflowPath = writeWorkflow(projectDir, 'ext-preview', EXTERNAL_POOL_WORKFLOW, 'fix');
      const preview = getWorkflowDescription(workflowPath, projectDir, 5);

      const step = preview.stepPreviews.find((s) => s.name === 'fix');
      expect(step).toBeDefined();
      expect(step?.dynamicFacets?.pool).toBe('fix');
      const candidateIds = step?.dynamicFacets?.candidates?.map((c) => c.id) ?? [];
      expect(candidateIds).toEqual(
        expect.arrayContaining(['backend', 'transaction', 'backward-compatibility']),
      );
    });

    it('preview should report source: external for external pools and source: inline for inline pools (S4)', () => {
      // External pool
      writeProjectPool(projectDir, 'implementation-fix', EXTERNAL_POOL_BODY);
      writeFacet(projectDir, '.takt/facet-pools/facets/policies/transaction-correctness.md', '# ext\n');
      writeFacet(projectDir, '.takt/facet-pools/facets/policies/backward-compatibility.md', '# ext\n');
      writeFacet(projectDir, '.takt/facet-pools/facets/knowledge/backend-api.md', '# ext\n');
      writeFacet(projectDir, '.takt/facet-pools/facets/knowledge/database-transaction.md', '# ext\n');
      const externalPath = writeWorkflow(projectDir, 'ext-preview-src', EXTERNAL_POOL_WORKFLOW, 'fix');
      const externalPreview = getWorkflowDescription(externalPath, projectDir, 5);
      const externalStep = externalPreview.stepPreviews.find((s) => s.name === 'fix');
      expect(externalStep?.dynamicFacets?.source).toBe('external');

      // Inline pool (with .md path references, which previously misclassified as external)
      const inlinePath = writeWorkflow(projectDir, 'inline-preview-src', INLINE_POOL_WORKFLOW, 'fix');
      const inlinePreview = getWorkflowDescription(inlinePath, projectDir, 5);
      const inlineStep = inlinePreview.stepPreviews.find((s) => s.name === 'fix');
      expect(inlineStep?.dynamicFacets?.source).toBe('inline');
    });
  });

  describe('C-LOAD-FAILFAST: max_selected exceeds candidate count (L1)', () => {
    it('should reject max_selected greater than candidate count at load time', () => {
      const workflow = `
policies:
  coding: ../../facets/policies/coding.md
knowledge:
  architecture: ../../facets/knowledge/architecture.md
facet_pools:
  fix:
    candidates:
      - id: a
        description: a
        policy: coding
      - id: b
        description: b
        knowledge: architecture
steps:
  - name: fix
    persona: coder
    policy: [coding]
    knowledge: [architecture]
    dynamic_facets:
      pool: fix
      max_selected: 5
    instruction: fix
    edit: true${COMPLETE_CALLER_RULES}
`;
      const workflowPath = writeWorkflow(projectDir, 'max-selected-exceeds', workflow, 'fix');
      expect(() => loadWorkflowFromFile(workflowPath, projectDir)).toThrow(/exceeds candidate count/);
    });
  });

  describe('builtin frontend pool composition through implementation call paths', () => {
    it.each([
      ['ja', 'default', 'coding-facets'],
      ['en', 'default', 'coding-facets'],
      ['ja', 'takt-default', 'takt-coding-facets'],
      ['en', 'takt-default', 'takt-coding-facets'],
    ])('resolves and deduplicates every candidate through %s %s', (language, workflowId, poolName) => {
      writeFile(projectDir, '.takt/config.yaml', `language: ${language}\n`);
      invalidateGlobalConfigCache();
      invalidateAllResolvedConfigCache();
      const parent = loadWorkflowByIdentifier(workflowId, projectDir);
      const develop = parent?.steps.find((step) => step.name === parent.initialStep);
      if (!parent || develop?.kind !== 'workflow_call') throw new Error(`Missing ${workflowId} develop call`);
      const core = resolveWorkflowCallTarget(parent, develop, projectDir);
      const implementCall = core?.steps.find((step) => step.name === 'implement');
      if (!core || implementCall?.kind !== 'workflow_call') throw new Error('Missing implementation call');
      const implementation = resolveWorkflowCallTarget(core, implementCall, projectDir);
      const implement = implementation?.steps.find((step) => step.name === 'implement');
      if (!implement || !isNormalAgentWorkflowStep(implement)) throw new Error('Missing implementation step');
      expect(implement.dynamicFacets?.pool).toBe(poolName);
      const poolReference = implement.dynamicFacets?.pool;
      if (!poolReference) throw new Error('Missing implementation pool reference');
      const pool = implementation?.facetPools?.[poolReference];
      if (!pool || pool.candidates.length === 0) throw new Error(`Missing compiled ${poolReference} pool`);

      for (const candidate of pool.candidates) {
        expect(candidate.resolvedPolicyContents).toHaveLength(candidate.policyRefs.length);
        expect(candidate.resolvedKnowledgeContents).toHaveLength(candidate.knowledgeRefs.length);
        for (const resolved of [...candidate.resolvedPolicyContents, ...candidate.resolvedKnowledgeContents]) {
          expect(resolved.content.trim().length).toBeGreaterThan(0);
          expect(resolved.sourcePath).toEqual(expect.any(String));
        }
        if (candidate.resolvedPolicyContents.length === 0 || candidate.resolvedKnowledgeContents.length === 0) continue;
        const fixedPolicy = candidate.resolvedPolicyContents[0]!;
        const fixedKnowledge = candidate.resolvedKnowledgeContents[0]!;
        const composed = composeDynamicFacets(pool, [candidate.id], {
          policyContents: [fixedPolicy],
          knowledgeContents: [fixedKnowledge],
        });
        expect(composed.policyContents).toHaveLength(candidate.resolvedPolicyContents.length);
        expect(composed.knowledgeContents).toHaveLength(candidate.resolvedKnowledgeContents.length);
        expect(composed.policyContents.filter((content) => content === fixedPolicy.content)).toHaveLength(1);
        expect(composed.knowledgeContents.filter((content) => content === fixedKnowledge.content)).toHaveLength(1);
        expect(composed.policyContents).toEqual(expect.arrayContaining(
          candidate.resolvedPolicyContents.map(({ content }) => content),
        ));
        expect(composed.knowledgeContents).toEqual(expect.arrayContaining(
          candidate.resolvedKnowledgeContents.map(({ content }) => content),
        ));
      }
    });

    it('composes selected ui-design policy and knowledge exactly once through the production selector path', async () => {
      writeFile(projectDir, '.takt/config.yaml', 'language: ja\n');
      invalidateGlobalConfigCache();
      invalidateAllResolvedConfigCache();
      const parent = loadWorkflowByIdentifier('default', projectDir);
      const develop = parent?.steps.find((step) => step.name === parent.initialStep);
      if (!parent || develop?.kind !== 'workflow_call') throw new Error('Missing default develop call');
      const core = resolveWorkflowCallTarget(parent, develop, projectDir);
      const implementCall = core?.steps.find((step) => step.name === 'implement');
      if (!core || implementCall?.kind !== 'workflow_call') throw new Error('Missing implementation call');
      const implementation = resolveWorkflowCallTarget(core, implementCall, projectDir);
      if (!implementation) throw new Error('Missing implementation workflow');

      const { result, pool } = await selectFacets(implementation, projectDir, {
        poolName: 'coding-facets',
        selectedId: 'frontend',
        stepName: 'implement',
        task: 'Implement a UI',
        workflowName: 'development-implement-dynamic',
      });
      const frontend = pool.candidates.find((candidate) => candidate.id === 'frontend');
      const uiDesignPolicy = frontend?.resolvedPolicyContents.find(({ sourcePath }) => sourcePath && basename(sourcePath) === 'ui-design.md');
      const uiDesignKnowledge = frontend?.resolvedKnowledgeContents.find(({ sourcePath }) => sourcePath && basename(sourcePath) === 'ui-design.md');
      expect(result.selectedIds).toEqual(['frontend']);
      expect(uiDesignPolicy).toBeDefined();
      expect(uiDesignKnowledge).toBeDefined();
      expect(result.effectivePolicyContents.filter((content) => content === uiDesignPolicy?.content)).toHaveLength(1);
      expect(result.effectiveKnowledgeContents.filter((content) => content === uiDesignKnowledge?.content)).toHaveLength(1);
    });
  });

  describe('machine check directives in facet pools', () => {
    const checkId = 'ai-antipattern/redundant-optional-call';

    it.each(['bare', 'mapped'] as const)('expands the same pool-local machine check include through a %s policy reference', (kind) => {
      const localPath = writeFacet(projectDir, '.takt/facets/policies/review.md', 'Review body\n{{include:policies/common}}\n');
      writeFacet(projectDir, '.takt/facets/partials/policies/common.md', `Pool partial\n{{machine_check:${checkId}}}\n`);
      writeFacet(globalConfigDir, 'facets/partials/policies/common.md', 'Global partial\n');
      const mappings = kind === 'mapped' ? 'policies:\n  review: ../facets/policies/review.md\n' : '';
      writeProjectPool(projectDir, 'implementation-fix', `${mappings}candidates:
  - id: review
    description: Review changes
    policy: review
`);
      const workflowPath = writeWorkflow(
        projectDir, `external-pool-${kind}-include`, EXTERNAL_POOL_WORKFLOW.replace('max_selected: 3', 'max_selected: 1'), 'fix',
      );

      const candidate = loadWorkflowFromFile(workflowPath, projectDir).facetPools?.fix?.candidates[0];
      expect(candidate?.resolvedPolicyContents[0]).toMatchObject({
        sourcePath: localPath,
        refName: 'review',
        machineCheckIds: [checkId],
      });
      expect(candidate?.resolvedPolicyContents[0]?.content.trim()).toBe('Review body\nPool partial');
    });

    function writeDirectivePoolWorkflow(kind: 'inline' | 'external', uses = checkId): string {
      const policy = `Rule body\n{{machine_check:${uses}}}\n`;
      if (kind === 'inline') {
        writeFacet(projectDir, 'facets/policies/review.md', policy);
      } else {
        writeFacet(projectDir, '.takt/facets/policies/review.md', policy);
        writeProjectPool(projectDir, 'review-pool', `candidates:
  - id: review
    description: Review with machine checks
    policy: review
`);
      }
      const pool = kind === 'inline'
        ? `review:
    policies:
      review: ../../facets/policies/review.md
    candidates:
      - id: review
        description: Review with machine checks
        policy: review`
        : 'review:\n    uses: review-pool';
      return writeWorkflow(projectDir, `machine-check-${kind}-pool`, `facet_pools:
  ${pool}
steps:
  - name: edit
    instruction: Review the source
    dynamic_facets:
      pool: review
      max_selected: 1
    edit: true${COMPLETE_CALLER_RULES}
`, 'edit');
    }

    async function selectDirectiveStep(workflowPath: string): Promise<AgentWorkflowStep> {
      const { result, step } = await selectFacets(workflowPath, projectDir);
      expect(result.machineCheckIds).toEqual([checkId]);
      return {
        ...step,
        outputContracts: [{ name: 'report.md', format: 'Review findings' }],
        policyContents: result.effectivePolicyContents.map((content, index) => ({
          content,
          ...(index === 0 ? { machineCheckIds: result.machineCheckIds } : {}),
        })),
        knowledgeContents: result.effectiveKnowledgeContents.map((content) => ({ content })),
      } as AgentWorkflowStep;
    }

    type ReviewView = {
      current_results: Array<{ check_id: string; status: string; attempts: MachineCheckEvidence[] }>;
      upstream_results?: Array<{
        check_id: string;
        status: string;
        attempts: MachineCheckEvidence[];
        latest_result: MachineCheckEvidence;
      }>;
      previous_results: MachineCheckEvidence[];
    };

    function reviewView(instruction: string): ReviewView {
      return parseMachineCheckReviewResults(instruction) as ReviewView;
    }

    it.each(['inline', 'external'] as const)('keeps the selected %s pool directive identity through Phase 1, Phase 2, and re-entry', async (kind) => {
      const step = await selectDirectiveStep(writeDirectivePoolWorkflow(kind));
      const previous: MachineCheckEvidence = {
        uses: checkId,
        stepName: 'edit',
        entrySequence: 1,
        enforcement: 'required',
        onExhausted: 'abort',
        status: 'PASS',
        attempt: 1,
        artifactSequence: 1,
        maxAttempts: 3,
        exhausted: false,
        continuedAfterExhaustion: false,
        startedAt: '2026-01-01T00:00:00.000Z',
        completedAt: '2026-01-01T00:00:01.000Z',
        findings: [],
      };
      const initialContext = makeInstructionContext({ stepIteration: 1, machineCheckEntrySequence: 1 });
      const reentryContext = makeInstructionContext({
        stepIteration: 2,
        machineCheckEntrySequence: 2,
        machineCheckEvidence: [previous],
      });

      for (const context of [initialContext, reentryContext]) {
        const work = reviewView(new InstructionBuilder(step, context).build());
        const report = reviewView(new ReportInstructionBuilder(step, {
          ...context,
          reportDir: '.takt/reports',
        }).build());
        for (const view of [work, report]) {
          expect(view.current_results).toEqual([
            expect.objectContaining({ check_id: checkId, status: 'NOT_RUN', attempts: [] }),
            expect.objectContaining({ check_id: 'ai-antipattern/empty-catch', status: 'NOT_RUN', attempts: [] }),
          ]);
          if (context === initialContext) {
            expect(view.upstream_results).toBeUndefined();
          } else {
            expect(view.upstream_results).toEqual([{
              check_id: checkId, status: 'PASS', attempts: [previous], latest_result: previous,
            }]);
          }
          expect(view.previous_results).toEqual([]);
        }
      }
    });

    it.each(['inline', 'external'] as const)('accepts a valid %s pool directive through inspectWorkflowFile', (kind) => {
      const report = inspectWorkflowFile(writeDirectivePoolWorkflow(kind), projectDir);

      expect(report.diagnostics).toEqual([]);
    });

    it('reports an unknown pool directive through inspectWorkflowFile', () => {
      const report = inspectWorkflowFile(writeDirectivePoolWorkflow('inline', 'missing/check'), projectDir);

      expect(report.diagnostics).toEqual([
        expect.objectContaining({ level: 'error', message: expect.stringContaining('Unknown machine check') }),
      ]);
    });
  });
});
