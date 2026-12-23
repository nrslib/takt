import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderEventLogRecord } from '../core/logging/providerEvent.js';
import { createProviderEventLogger } from '../core/logging/providerEventLogger.js';
import type { AgentResponse, WorkflowConfig, WorkflowResumePoint } from '../core/models/index.js';
import { WorkflowEngine } from '../core/workflow/index.js';
import type { WorkflowStepFailureSummary } from '../core/workflow/types.js';
import { buildWorkflowStepParticipationIdentity } from '../core/workflow/workflow-step-participation-index.js';
import { normalizeRule } from '../infra/config/loaders/workflowRuleNormalizer.js';
import { normalizeWorkflowConfig } from '../infra/config/loaders/workflowParser.js';
import { ClaudeTerminalProvider } from '../infra/providers/claude-terminal.js';
import type { StreamEvent } from '../shared/types/provider.js';
import { DebugLogger } from '../shared/utils/debug.js';
import { registerExecutionSecrets, withExecutionEnvironment } from '../shared/utils/execution-env.js';

const terminalMocks = vi.hoisted(() => ({
  start: vi.fn().mockResolvedValue({ id: 'tmux-session', name: 'takt-claude-terminal' }),
  pasteText: vi.fn().mockResolvedValue(undefined),
  stop: vi.fn().mockResolvedValue(undefined),
  readBaseline: vi.fn().mockResolvedValue({ byteOffset: 0, lineNumberOffset: 0 }),
  findSession: vi.fn().mockResolvedValue({ sessionId: 'claude-session-1' }),
  waitForAssistantResponse: vi.fn().mockResolvedValue({
    sessionId: 'claude-session-1',
    assistantText: 'done',
    events: [],
  }),
}));

vi.mock('../infra/claude/cli-capability.js', () => ({
  assertClaudeSkillsDisableSupported: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../infra/claude-terminal/tmux-backend.js', () => ({
  TmuxTerminalBackend: vi.fn().mockImplementation(function () {
    return {
      start: terminalMocks.start,
      pasteText: terminalMocks.pasteText,
      stop: terminalMocks.stop,
    };
  }),
}));

vi.mock('../infra/claude-terminal/transcript-reader.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../infra/claude-terminal/transcript-reader.js')>();
  return {
    ...actual,
    ProjectClaudeTranscriptReader: vi.fn().mockImplementation(function () {
      return {
        readBaseline: terminalMocks.readBaseline,
        findSession: terminalMocks.findSession,
        waitForAssistantResponse: terminalMocks.waitForAssistantResponse,
      };
    }),
  };
});

function makeConfig(): WorkflowConfig {
  return {
    name: 'claude-terminal-workflow',
    maxSteps: 3,
    initialStep: 'implement',
    steps: [
      {
        name: 'implement',
        personaDisplayName: 'implement',
        instruction: 'Implement {task}',
        provider: 'claude-terminal',
        rules: [normalizeRule({ condition: 'done', next: 'COMPLETE' })],
      },
    ],
  };
}

function makeReportConfig(): WorkflowConfig {
  return {
    name: 'claude-terminal-workflow-report',
    maxSteps: 3,
    initialStep: 'implement',
    steps: [
      {
        name: 'implement',
        personaDisplayName: 'implement',
        instruction: 'Implement {task}',
        provider: 'claude-terminal',
        outputContracts: [{ name: 'report.md', format: '# Report' }],
        rules: [normalizeRule({ condition: 'done', next: 'COMPLETE' })],
      },
    ],
  };
}

function makeMultiRuleConfig(): WorkflowConfig {
  return {
    name: 'claude-terminal-workflow-phase3',
    maxSteps: 3,
    initialStep: 'implement',
    steps: [
      {
        name: 'implement',
        personaDisplayName: 'implement',
        instruction: 'Implement {task}',
        provider: 'claude-terminal',
        rules: [
          normalizeRule({ condition: 'done', next: 'COMPLETE' }),
          normalizeRule({ condition: 'fix', next: 'implement' }),
        ],
      },
    ],
  };
}

function makeReviewFixConfig(): WorkflowConfig {
  return {
    name: 'claude-terminal-workflow-review-fix',
    maxSteps: 3,
    initialStep: 'review',
    steps: [
      {
        name: 'review',
        personaDisplayName: 'review',
        instruction: 'Review {task}',
        provider: 'claude-terminal',
        outputContracts: [{ name: 'review.md', format: '# Review' }],
        rules: [normalizeRule({ condition: 'done', next: 'fix' })],
      },
      {
        name: 'fix',
        personaDisplayName: 'fix',
        instruction: 'Fix using {report:review.md}',
        provider: 'claude-terminal',
        rules: [normalizeRule({ condition: 'done', next: 'COMPLETE' })],
      },
    ],
  };
}

describe('executeWorkflow claude-terminal integration', () => {
  let projectDir: string;
  let globalConfigDir: string;
  let originalTaktConfigDir: string | undefined;

  beforeEach(async () => {
    vi.clearAllMocks();
    terminalMocks.start.mockResolvedValue({ id: 'tmux-session', name: 'takt-claude-terminal' });
    terminalMocks.pasteText.mockResolvedValue(undefined);
    terminalMocks.stop.mockResolvedValue(undefined);
    terminalMocks.readBaseline.mockResolvedValue({ byteOffset: 0, lineNumberOffset: 0 });
    terminalMocks.findSession.mockResolvedValue({ sessionId: 'claude-session-1' });
    terminalMocks.waitForAssistantResponse.mockResolvedValue({
      sessionId: 'claude-session-1',
      assistantText: 'done',
      events: [],
    });
    projectDir = await mkdtemp(join(tmpdir(), 'takt-claude-terminal-workflow-'));
    globalConfigDir = await mkdtemp(join(tmpdir(), 'takt-claude-terminal-global-'));
    originalTaktConfigDir = process.env.TAKT_CONFIG_DIR;
    process.env.TAKT_CONFIG_DIR = globalConfigDir;
  });

  afterEach(async () => {
    if (originalTaktConfigDir === undefined) {
      delete process.env.TAKT_CONFIG_DIR;
    } else {
      process.env.TAKT_CONFIG_DIR = originalTaktConfigDir;
    }
    await rm(projectDir, { recursive: true, force: true });
    await rm(globalConfigDir, { recursive: true, force: true });
  });

  it.each(['sensitive key', 'ordinary key', 'invalid verdict', 'valid response'] as const)(
    'publishes the structured response and diagnostics safely for a %s', async (scenario) => {
      const valid = scenario === 'valid response';
      const invalidVerdict = scenario === 'invalid verdict';
      const credential = valid ? 'defect' : 'fixture-claude-terminal-credential';
      const key = scenario === 'sensitive key' ? credential : 'unexpected_field';
      const payload = valid || invalidVerdict
        ? { decision: valid ? 'defect' : 'unknown' }
        : { [key]: 1, '[REDACTED]': 2 };
      const configDirectory = join(projectDir, '.takt');
      const schemaDirectory = join(configDirectory, 'schemas');
      await mkdir(schemaDirectory, { recursive: true });
      await writeFile(join(configDirectory, 'credentials.yaml'), JSON.stringify({
        mcp: { servers: { auth: { FIXTURE_TERMINAL_TOKEN: credential } } },
      }));
      await writeFile(join(schemaDirectory, 'decision.json'), JSON.stringify({
        type: 'object', properties: { decision: { type: 'string', enum: ['defect', 'external'] } }, additionalProperties: false,
      }));
      terminalMocks.waitForAssistantResponse.mockResolvedValue({
        sessionId: 'claude-session-1',
        assistantText: JSON.stringify(payload),
        events: [],
      });

      const config = normalizeWorkflowConfig({
        name: 'claude-terminal-structured-output', initial_step: 'execute', max_steps: 3,
        schemas: { decision: 'decision' },
        steps: [
          {
            name: 'execute', persona: 'implement', instruction: 'Respond with a decision.',
            structured_output: { schema_ref: 'decision' },
            rules: [{ condition: 'when(structured.execute.decision == "defect")', next: 'fix_ci' }],
          },
          {
            name: 'fix_ci', persona: 'implement', instruction: 'Fix the CI failure.',
            rules: [{ condition: 'always', next: 'COMPLETE' }],
          },
        ],
      }, projectDir);
      const resultEvents: Extract<StreamEvent, { type: 'result' }>[] = [];
      const engine = new WorkflowEngine(config, projectDir, 'task', {
        projectCwd: projectDir, provider: 'claude-terminal',
        providerSource: 'runtime-v1', reportDirName: 'structured-output',
        mcpAssignment: {
          servers: { auth: { command: 'fixture-terminal-mcp', env: { API_TOKEN: '${FIXTURE_TERMINAL_TOKEN}' } } },
          defaults: { servers: ['auth'] },
        },
        onStream: (event) => { if (event.type === 'result') resultEvents.push(event); },
      });
      let failure: WorkflowStepFailureSummary | undefined;
      engine.on('workflow:abort', (_state, _reason, _kind, result) => { failure = result; });
      const startedSteps: string[] = [];
      engine.on('step:start', (step) => { startedSteps.push(step.name); });

      const returned: AgentResponse[] = [];
      const realSetup = ClaudeTerminalProvider.prototype.setup;
      const setup = vi.spyOn(ClaudeTerminalProvider.prototype, 'setup').mockImplementation(function (this: ClaudeTerminalProvider, config) {
        const agent = realSetup.call(this, config);
        return { ...agent, call: async (prompt, options) => {
          const response = await agent.call(prompt, options);
          returned.push(response);
          return response;
        } };
      });
      const debug = vi.spyOn(DebugLogger.prototype, 'writeLog').mockImplementation(() => {});
      try {
        const state = await engine.run();
        expect(terminalMocks.waitForAssistantResponse).toHaveBeenCalled();
        expect(returned.length).toBeGreaterThan(0);
        expect(resultEvents.length).toBeGreaterThan(0);
        if (valid) {
          expect(state.status).toBe('completed');
          expect(state.structuredOutputs.get('execute')?.decision === 'defect').toBe(true);
          expect(startedSteps).toEqual(['execute', 'fix_ci']);
          expect(resultEvents.every(({ data }) => data.success)).toBe(true);
          return;
        }

        expect(state.status).toBe('aborted');
        expect(state.structuredOutputs.has('execute')).toBe(false);
        expect(startedSteps).toEqual(['execute']);
        expect(failure?.failureCategory).toBe('provider_error');
        expect(returned.every((response) => response.status === 'error' && response.failureCategory === 'provider_error')).toBe(true);
        expect(resultEvents.every(({ data }) => !data.success)).toBe(true);

        const log = JSON.stringify(debug.mock.calls.filter(([, component, message]) =>
          component === 'step-executor' && message === 'Structured output failed'));
        const userError = JSON.stringify(failure);
        const stream = JSON.stringify(resultEvents);
        const publicResponses = JSON.stringify(returned);
        expect.soft(userError.includes(credential), 'workflow failure must hide the credential').toBe(false);
        expect.soft(log.includes(credential), 'step diagnostic log must hide the credential').toBe(false);
        expect.soft(stream.includes(credential), 'result event must hide the credential').toBe(false);
        expect.soft(publicResponses.includes(credential), 'public provider response must hide the credential').toBe(false);
        if (invalidVerdict) {
          expect(failure?.error).toMatch(/structured output validation failed.*decision/iu);
          return;
        }

        const publicKey = scenario === 'sensitive key' ? '[REDACTED]' : key;
        for (const diagnostic of [failure?.error, log, ...resultEvents.map(({ data }) => data.error)]) {
          expect(diagnostic?.includes('structured output validation failed')).toBe(true);
          expect(diagnostic?.includes(publicKey)).toBe(true);
        }
        for (const response of returned) {
          const rejected = response.rejectedStructuredOutput;
          expect(Object.keys(rejected ?? {}).length).toBe(2);
          expect(rejected?.['[REDACTED]']).toBe(2);
          expect(rejected?.[scenario === 'sensitive key' ? '[REDACTED]#1' : key]).toBe(1);
        }
      } finally {
        setup.mockRestore();
        debug.mockRestore();
      }
    },
  );

  it('keeps provider-event log redaction independent of credentials loaded for the MCP call', async () => {
    const configDirectory = join(projectDir, '.takt');
    const mcpCredential = 'defect';
    const executionCredential = 'fixture-registered-execution-value';
    await mkdir(configDirectory, { recursive: true });
    await writeFile(join(configDirectory, 'credentials.yaml'), JSON.stringify({
      mcp: { servers: { auth: { FIXTURE_TERMINAL_TOKEN: mcpCredential } } },
    }));
    terminalMocks.waitForAssistantResponse.mockResolvedValue({
      sessionId: 'claude-session-1',
      assistantText: `Found a ${mcpCredential} (${executionCredential})`,
      events: [],
    });
    const logger = createProviderEventLogger({
      logsDir: projectDir, sessionId: 'provider-log', runId: 'fixture-run', enabled: true,
    });
    const streamedText: string[] = [];
    const engine = new WorkflowEngine(makeConfig(), projectDir, 'task', {
      projectCwd: projectDir,
      provider: 'claude-terminal',
      providerSource: 'runtime-v1',
      mcpAssignment: {
        servers: { auth: { command: 'fixture-terminal-mcp', env: { API_TOKEN: '${FIXTURE_TERMINAL_TOKEN}' } } },
        defaults: { servers: ['auth'] },
      },
      onStream: (event) => { if (event.type === 'text') streamedText.push(event.data.text); },
      onProviderStream: (context, event) => logger.logEvent(context, event),
    });

    const state = await withExecutionEnvironment({}, async () => {
      registerExecutionSecrets([executionCredential]);
      const result = await engine.run();
      logger.flush();
      return result;
    });

    expect(state.status).toBe('completed');
    const records = (await readFile(logger.filepath, 'utf8')).trim().split('\n')
      .map((line) => JSON.parse(line) as ProviderEventLogRecord);
    const savedText = records.filter((record) => record.event_type === 'text')
      .map((record) => record.data.text).join('');
    expect(savedText === `Found a ${mcpCredential} ([REDACTED])`).toBe(true);
    expect(streamedText.join('') === 'Found a [REDACTED] ([REDACTED])').toBe(true);
  });

  it('Given workflow root deny ask handler, When claude-terminal runs through executeWorkflow, Then terminal startup is not blocked', async () => {
    const { executeWorkflow } = await import('../features/tasks/execute/workflowExecution.js');

    const result = await executeWorkflow(makeConfig(), 'task', projectDir, {
      projectCwd: projectDir,
      provider: 'claude-terminal',
    });

    expect(result.success).toBe(true);
    expect(terminalMocks.start).toHaveBeenCalledOnce();
    expect(terminalMocks.pasteText).toHaveBeenCalledOnce();
    expect(terminalMocks.waitForAssistantResponse).toHaveBeenCalledOnce();
    expect(terminalMocks.start).toHaveBeenCalledWith(expect.objectContaining({
      cwd: projectDir,
      backend: 'tmux',
    }));
  });

  it('Given global claude sandbox option, When claude-terminal runs, Then sandbox option does not abort the workflow', async () => {
    const { executeWorkflow } = await import('../features/tasks/execute/workflowExecution.js');

    const result = await executeWorkflow(makeConfig(), 'task', projectDir, {
      projectCwd: projectDir,
      provider: 'claude-terminal',
      providerOptions: {
        claude: {
          sandbox: {
            allowUnsandboxedCommands: true,
          },
        },
      },
    });

    expect(result.success).toBe(true);
    expect(terminalMocks.start).toHaveBeenCalledOnce();
  });

  it('Given claude-terminal step with outputContracts, When report phase runs, Then internal maxTurns does not fail the provider', async () => {
    const { executeWorkflow } = await import('../features/tasks/execute/workflowExecution.js');
    terminalMocks.waitForAssistantResponse
      .mockResolvedValueOnce({
        sessionId: 'claude-session-1',
        assistantText: 'done',
        events: [],
      })
      .mockResolvedValueOnce({
        sessionId: 'claude-session-1',
        assistantText: '# report',
        events: [],
      });

    const result = await executeWorkflow(makeReportConfig(), 'task', projectDir, {
      projectCwd: projectDir,
      provider: 'claude-terminal',
    });

    expect(result.success).toBe(true);
    expect(terminalMocks.start).toHaveBeenCalledTimes(2);
    expect(terminalMocks.waitForAssistantResponse).toHaveBeenCalledTimes(2);
  });

  it('Given claude-terminal step with multiple rules, When phase 3 judgment runs, Then internal maxTurns does not fail the provider', async () => {
    const { executeWorkflow } = await import('../features/tasks/execute/workflowExecution.js');
    terminalMocks.waitForAssistantResponse
      .mockResolvedValueOnce({
        sessionId: 'claude-session-1',
        assistantText: 'work complete',
        events: [],
      })
      .mockResolvedValueOnce({
        sessionId: 'claude-session-1',
        assistantText: '{"step":1,"reason":"done"}',
        events: [],
      });

    const result = await executeWorkflow(makeMultiRuleConfig(), 'task', projectDir, {
      projectCwd: projectDir,
      provider: 'claude-terminal',
    });

    expect(result.success).toBe(true);
    expect(terminalMocks.start).toHaveBeenCalledTimes(2);
    expect(terminalMocks.waitForAssistantResponse).toHaveBeenCalledTimes(2);
  });

  it('reportsを作る前に失敗したrunからの再開を停止し、operation lineageは失敗記録に保持する', async () => {
    const { executeWorkflow } = await import('../features/tasks/execute/workflowExecution.js');
    const sourceRunSlug = '20260801-bootstrap-source';
    const failedRunSlug = '20260801-bootstrap-failed';
    const resumedRunSlug = '20260801-bootstrap-resumed';

    await executeWorkflow(makeConfig(), 'source task', projectDir, {
      projectCwd: projectDir,
      provider: 'claude-terminal',
      reportDirName: sourceRunSlug,
    });
    const sourceMetaPath = join(projectDir, '.takt', 'runs', sourceRunSlug, 'meta.json');
    const sourceMeta = JSON.parse(await readFile(sourceMetaPath, 'utf-8')) as {
      status: string;
      operation_journal_run_slug?: string;
    };
    sourceMeta.status = 'failed';
    await writeFile(sourceMetaPath, JSON.stringify(sourceMeta), 'utf-8');
    await expect(executeWorkflow(makeConfig(), 'failed target task', projectDir, {
      projectCwd: projectDir,
      provider: 'claude-terminal',
      reportDirName: failedRunSlug,
      resumeSource: { sourceRunSlug, resumeMode: 'requeue' },
      taskSpec: {
        runSlug: failedRunSlug,
        sourceTaskDir: join(projectDir, 'missing-task-source'),
        attachmentManifest: [{
          relativePath: 'attachments/missing.png',
          kind: 'file',
          contentSha256: 'a'.repeat(64),
        }],
        taskPrompt: 'missing task prompt',
        orderContent: 'missing task',
        stagedOrderContent: 'missing task',
      },
    })).rejects.toThrow();
    const failedMeta = JSON.parse(await readFile(
      join(projectDir, '.takt', 'runs', failedRunSlug, 'meta.json'),
      'utf-8',
    )) as {
      status: string;
      source_run_slug?: string;
      operation_journal_run_slug?: string;
      operation_claim_token?: string;
    };
    expect(failedMeta).toMatchObject({
      status: 'failed',
      source_run_slug: sourceRunSlug,
      operation_journal_run_slug: sourceMeta.operation_journal_run_slug,
      operation_claim_token: expect.any(String),
    });
    const terminalStarts = terminalMocks.start.mock.calls.length;
    await expect(executeWorkflow(makeMultiRuleConfig(), 'resumed target task', projectDir, {
      projectCwd: projectDir,
      provider: 'claude-terminal',
      reportDirName: resumedRunSlug,
      resumeSource: { sourceRunSlug: failedRunSlug, resumeMode: 'requeue' },
    })).rejects.toThrow(/20260801-bootstrap-failed/);
    expect(terminalMocks.start).toHaveBeenCalledTimes(terminalStarts);
    const resumedMeta = JSON.parse(await readFile(
      join(projectDir, '.takt', 'runs', resumedRunSlug, 'meta.json'),
      'utf-8',
    )) as Record<string, unknown>;
    expect(resumedMeta).toMatchObject({
      workflow: 'claude-terminal-workflow-phase3', status: 'failed', iterations: 0,
      source_run_slug: failedRunSlug, operation_journal_run_slug: sourceMeta.operation_journal_run_slug,
    });
  });

  it('元runが存在しない再開はterminalを起動せずfailedを記録する', async () => {
    const { executeWorkflow } = await import('../features/tasks/execute/workflowExecution.js');
    const sourceRunSlug = '20260801-lineage-source-missing';
    const targetRunSlug = '20260801-lineage-missing-target';
    await expect(executeWorkflow(makeConfig(), 'missing source task', projectDir, {
      projectCwd: projectDir, provider: 'claude-terminal', reportDirName: targetRunSlug,
      resumeSource: { sourceRunSlug, resumeMode: 'requeue' },
    })).rejects.toThrow(sourceRunSlug);
    expect(terminalMocks.start).not.toHaveBeenCalled();
    const meta: unknown = JSON.parse(await readFile(join(projectDir, '.takt', 'runs', targetRunSlug, 'meta.json'), 'utf-8'));
    expect(meta).toMatchObject({ status: 'failed', iterations: 0 });
  });

  it('reportsがある場合はoperation lineage不足でもartifact sourceを公開せず後続requeueを同一journalで実行する', async () => {
    const { executeWorkflow } = await import('../features/tasks/execute/workflowExecution.js');
    const sourceRunSlug = '20260801-lineage-source-incomplete';
    const fallbackRunSlug = '20260801-lineage-incomplete-fallback';
    const resumedRunSlug = '20260801-lineage-incomplete-resumed';

    await executeWorkflow(makeConfig(), 'incomplete source task', projectDir, {
      projectCwd: projectDir,
      provider: 'claude-terminal',
      reportDirName: sourceRunSlug,
    });
    const sourceMetaPath = join(projectDir, '.takt', 'runs', sourceRunSlug, 'meta.json');
    const sourceMeta = JSON.parse(await readFile(sourceMetaPath, 'utf-8')) as Record<string, unknown>;
    delete sourceMeta.operation_claim_token;
    await writeFile(sourceMetaPath, JSON.stringify(sourceMeta), 'utf-8');

    const fallback = await executeWorkflow(makeConfig(), 'fallback source task', projectDir, {
      projectCwd: projectDir,
      provider: 'claude-terminal',
      reportDirName: fallbackRunSlug,
      resumeSource: {
        sourceRunSlug,
        resumeMode: 'requeue',
      },
    });
    expect(fallback.success).toBe(true);

    const fallbackMeta = JSON.parse(await readFile(
      join(projectDir, '.takt', 'runs', fallbackRunSlug, 'meta.json'),
      'utf-8',
    )) as Record<string, unknown>;
    expect(fallbackMeta).toMatchObject({
      operation_journal_run_slug: fallbackRunSlug,
      operation_claim_token: expect.any(String),
    });
    expect(fallbackMeta).not.toHaveProperty('source_run_slug');
    expect(fallbackMeta).not.toHaveProperty('resume_mode');

    const resumed = await executeWorkflow(makeConfig(), 'resumed fallback task', projectDir, {
      projectCwd: projectDir,
      provider: 'claude-terminal',
      reportDirName: resumedRunSlug,
      resumeSource: {
        sourceRunSlug: fallbackRunSlug,
        resumeMode: 'requeue',
      },
    });
    expect(resumed.success).toBe(true);

    const resumedMeta = JSON.parse(await readFile(
      join(projectDir, '.takt', 'runs', resumedRunSlug, 'meta.json'),
      'utf-8',
    )) as Record<string, unknown>;
    expect(resumedMeta).toMatchObject({
      source_run_slug: fallbackRunSlug,
      operation_journal_run_slug: fallbackRunSlug,
      operation_claim_token: expect.any(String),
    });
  });

  it('attachment処理で失敗したrunにreportsがなければ後続requeueを停止する', async () => {
    const { executeWorkflow } = await import('../features/tasks/execute/workflowExecution.js');
    const fallbackRunSlug = '20260801-lineage-terminal-fallback';
    const resumedRunSlug = '20260801-lineage-terminal-resumed';
    const missingAttachmentPath = join(
      projectDir,
      'missing-task-source',
      'attachments',
      'missing.png',
    );

    await expect(executeWorkflow(makeConfig(), 'fallback bootstrap failure', projectDir, {
      projectCwd: projectDir,
      provider: 'claude-terminal',
      reportDirName: fallbackRunSlug,
      resumeSource: {
        sourceRunSlug: '20260801-lineage-terminal-source-missing',
        resumeMode: 'requeue',
      },
      taskSpec: {
        runSlug: fallbackRunSlug,
        sourceTaskDir: join(projectDir, 'missing-task-source'),
        attachmentManifest: [{
          relativePath: 'attachments/missing.png',
          kind: 'file',
          contentSha256: 'a'.repeat(64),
        }],
        taskPrompt: 'missing task prompt',
        orderContent: 'missing task',
        stagedOrderContent: 'missing task',
      },
    })).rejects.toThrow(`Task attachment is missing: ${missingAttachmentPath}`);

    const fallbackMeta = JSON.parse(await readFile(
      join(projectDir, '.takt', 'runs', fallbackRunSlug, 'meta.json'),
      'utf-8',
    )) as Record<string, unknown>;
    expect(fallbackMeta).toMatchObject({
      status: 'failed',
      operation_journal_run_slug: fallbackRunSlug,
      operation_claim_token: expect.any(String),
    });
    expect(fallbackMeta).not.toHaveProperty('source_run_slug');
    expect(fallbackMeta).not.toHaveProperty('resume_mode');

    await expect(executeWorkflow(makeConfig(), 'resumed terminal fallback', projectDir, {
      projectCwd: projectDir,
      provider: 'claude-terminal',
      reportDirName: resumedRunSlug,
      resumeSource: {
        sourceRunSlug: fallbackRunSlug,
        resumeMode: 'requeue',
      },
    })).rejects.toThrow(fallbackRunSlug);
    expect(terminalMocks.start).not.toHaveBeenCalled();

    const resumedMeta = JSON.parse(await readFile(
      join(projectDir, '.takt', 'runs', resumedRunSlug, 'meta.json'),
      'utf-8',
    )) as Record<string, unknown>;
    expect(resumedMeta).toMatchObject({
      status: 'failed', iterations: 0,
      source_run_slug: fallbackRunSlug,
      operation_journal_run_slug: fallbackRunSlug,
      operation_claim_token: expect.any(String),
    });
  });

  it('リンクを飛ばしてsnapshotを保存し、最初のfixへreview本文を渡す', async () => {
    const { executeWorkflow } = await import('../features/tasks/execute/workflowExecution.js');
    const workflow = makeReviewFixConfig();
    const sourceRunSlug = '20260801-engine-artifact-source';
    const targetRunSlug = '20260801-engine-artifact-target';
    const sourceRunRoot = join(projectDir, '.takt', 'runs', sourceRunSlug);
    const sourceReports = join(sourceRunRoot, 'reports');
    await mkdir(sourceReports, { recursive: true });
    await writeFile(join(sourceReports, 'review.md'), '# valid review\n', 'utf-8');
    const outsideReport = join(projectDir, 'outside-review.md');
    await writeFile(outsideReport, 'outside', 'utf-8');
    await symlink(outsideReport, join(sourceReports, 'invalid-link.md'));
    await writeFile(join(sourceRunRoot, 'meta.json'), JSON.stringify({
      task: 'source task',
      workflow: workflow.name,
      runSlug: sourceRunSlug,
      runRoot: `.takt/runs/${sourceRunSlug}`,
      reportDirectory: `.takt/runs/${sourceRunSlug}/reports`,
      contextDirectory: `.takt/runs/${sourceRunSlug}/context`,
      logsDirectory: `.takt/runs/${sourceRunSlug}/logs`,
      status: 'failed',
      startTime: '2026-08-01T00:00:00.000Z',
      operation_journal_run_slug: sourceRunSlug,
    }), 'utf-8');

    const resumePoint: WorkflowResumePoint = {
      version: 2,
      stack: [{
        workflow: workflow.name,
        workflow_ref: workflow.name,
        step: 'fix',
        kind: 'agent',
        occurrence: 1,
        step_iterations: { review: 1 },
      }],
      iteration: 1,
      elapsed_ms: 0,
      workflow_call_invocations: {},
      workflow_step_participations: {
        [buildWorkflowStepParticipationIdentity(workflow.name, 'review', [])]: {
          report_names: ['review.md'],
        },
      },
    };
    const result = await executeWorkflow(workflow, 'resume artifact task', projectDir, {
      projectCwd: projectDir,
      provider: 'claude-terminal',
      reportDirName: targetRunSlug,
      startStep: 'fix',
      resumePoint,
      resumeSource: { sourceRunSlug, resumeMode: 'requeue' },
    });

    expect(result.success).toBe(true);
    expect(await readFile(
      join(projectDir, '.takt', 'runs', targetRunSlug, 'reports', 'review.md'),
      'utf-8',
    )).toBe('# valid review\n');
    expect(existsSync(
      join(projectDir, '.takt', 'runs', targetRunSlug, 'reports', 'invalid-link.md'),
    )).toBe(false);
    expect(existsSync(
      join(projectDir, '.takt', 'runs', targetRunSlug, 'reports', 'resume-artifacts.json'),
    )).toBe(true);
    const manifest: unknown = JSON.parse(await readFile(
      join(projectDir, '.takt', 'runs', targetRunSlug, 'reports', 'resume-artifacts.json'), 'utf-8',
    ));
    expect(manifest).toHaveProperty('skippedEntries', [expect.objectContaining({ path: 'invalid-link.md' })]);
    expect(terminalMocks.pasteText.mock.calls.map((args) => args.map(String).join(' ')).join('\n')).toContain('# valid review');
    const targetMeta = JSON.parse(await readFile(
      join(projectDir, '.takt', 'runs', targetRunSlug, 'meta.json'),
      'utf-8',
    )) as Record<string, unknown>;
    expect(targetMeta).not.toHaveProperty('source_run_slug');
    expect(targetMeta).toMatchObject({
      operation_journal_run_slug: targetRunSlug,
      operation_claim_token: expect.any(String),
    });
  });

});
