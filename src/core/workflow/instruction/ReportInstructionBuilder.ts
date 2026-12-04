/**
 * Phase 2 instruction builder (report output)
 *
 * Builds the instruction for the report output phase.
 * Assembles template variables and renders a single complete template.
 */

import type { WorkflowStep, Language } from '../../models/types.js';
import type { InstructionContext } from './instruction-context.js';
import { buildGitRules } from './instruction-context.js';
import { replaceTemplatePlaceholders } from './escape.js';
import {
  isOutputContractItem,
  renderReportContext,
  renderReportOutputInstruction,
} from './InstructionBuilder.js';
import { loadTemplate } from '../../../shared/prompts/index.js';
import { renderPhaseContext } from '../../../shared/prompts/phase-context.js';
import type { InjectedReport, Phase1ReportInputs } from './prepared-instruction.js';
import type { Phase1ExecutionLogReference } from '../phase1-execution-log.js';
import type { CommandQualityGateEvidence } from '../quality-gates/types.js';
import { escapeMachineCheckResultTags, renderMachineCheckReviewResults } from '../machine-checks/review-results.js';

/**
 * Context for building report phase instruction.
 */
export interface ReportInstructionContext {
  workflowAssignment?: import('../workflow-prompt-context.js').WorkflowAssignment;
  injectedReports?: readonly InjectedReport[];
  reportInputs?: Phase1ReportInputs;
  userInputs?: readonly string[];
  /** Working directory */
  cwd: string;
  /** Original workflow task. */
  task?: string;
  /** Report directory path */
  reportDir: string;
  /** Step iteration (for {step_iteration} replacement) */
  stepIteration: number;
  machineCheckEntrySequence?: number;
  machineCheckDisplayId?: (uses: string) => string;
  /** Language */
  language?: Language;
  /** Target report file name (when generating a single report) */
  targetFile?: string;
  /** Latest Phase 1 work result, supplied regardless of report session reuse. */
  lastResponse?: string;
  /** Engine-managed reference to evidence from the current Phase 1 execution. */
  phase1ExecutionLog?: Phase1ExecutionLogReference;
  beforeReportGateEvidence?: readonly CommandQualityGateEvidence[];
  machineCheckEvidence?: readonly import('../../models/machine-check-types.js').MachineCheckEvidence[];
  /** Advisory diagnostics emitted by the reviewer completion check. */
  completionRetryDiagnostic?: string;
  /** Engine-computed changed file set for `{review_scope}` in output contracts. */
  reviewScope?: InstructionContext['reviewScope'];
}

/**
 * Builds Phase 2 (report output) instructions.
 *
 * Renders a single complete template with all variables.
 */
export class ReportInstructionBuilder {
  constructor(
    private readonly step: WorkflowStep,
    private readonly context: ReportInstructionContext,
  ) {}

  build(): string {
    if (!this.step.outputContracts || this.step.outputContracts.length === 0) {
      throw new Error(`ReportInstructionBuilder called for step "${this.step.name}" which has no output contracts`);
    }

    const language = this.context.language ?? 'en';
    const gitRules = buildGitRules(this.step.allowGitCommit, language, 'phase2');
    const hasGitRules = gitRules.length > 0;

    let reportContext: string;
    if (this.context.targetFile) {
      reportContext = `- Report Directory: ${this.context.reportDir}/\n- Report File: ${this.context.reportDir}/${this.context.targetFile}`;
    } else {
      reportContext = renderReportContext(this.step.outputContracts, this.context.reportDir);
    }

    let reportOutput = '';
    let hasReportOutput = false;
    const instrContext: InstructionContext = {
      task: this.context.task ?? '',
      iteration: 0,
      maxSteps: 0,
      stepIteration: this.context.stepIteration,
      cwd: this.context.cwd,
      projectCwd: this.context.cwd,
      userInputs: [...(this.context.reportInputs?.userInputs ?? this.context.userInputs ?? [])],
      reportDir: this.context.reportDir,
      language,
      reviewScope: this.context.reviewScope,
      // phase 2 は「これから書く」フェーズ。契約テンプレート内の {report:X} が
      // 自分自身（未作成）を指す構成を存在検証で落とさない。consumer 保護
      // （実行前の欠落検出）は phase 1 のインストラクション側で行われる。
      validateReportReferences: false,
    };

    const targetContract = this.context.targetFile
      ? this.step.outputContracts.find((entry) => entry.name === this.context.targetFile)
      : this.step.outputContracts[0];

    if (targetContract && isOutputContractItem(targetContract) && targetContract.order) {
      reportOutput = replaceTemplatePlaceholders(targetContract.order.trimEnd(), this.step, instrContext);
      hasReportOutput = true;
    } else if (!this.context.targetFile) {
      const output = renderReportOutputInstruction(this.step, instrContext, language);
      if (output) {
        reportOutput = output;
        hasReportOutput = true;
      }
    }

    let outputContract = '';
    let hasOutputContract = false;
    if (targetContract && isOutputContractItem(targetContract) && targetContract.format) {
      outputContract = replaceTemplatePlaceholders(targetContract.format.trimEnd(), this.step, instrContext);
      hasOutputContract = true;
    }
    const variables = {
      phaseContext: renderPhaseContext(this.context.workflowAssignment ?? {
        stepName: this.step.name,
        stepIteration: this.context.stepIteration,
      }, 2, language),
      workingDirectory: this.context.cwd,
      hasTask: this.context.task != null && this.context.task.trim().length > 0,
      task: this.context.task ?? '',
      hasUserInputs: instrContext.userInputs.length > 0,
      userInputs: JSON.stringify(instrContext.userInputs),
      hasPreviousResponse: (this.context.reportInputs?.previousResponse?.length ?? 0) > 0,
      previousResponse: JSON.stringify(this.context.reportInputs?.previousResponse ?? ''),
      hasGitRules,
      hasInjectedReports: (this.context.injectedReports?.length ?? 0) > 0,
      injectedReports: this.context.injectedReports?.map((report) =>
        JSON.stringify(report),
      ).join('\n\n') ?? '',
      gitRules,
      reportContext,
      lastResponse: this.context.lastResponse?.trim()
        ? this.context.lastResponse
        : language === 'ja' ? '今回の作業フェーズの回答を取得できませんでした。' : 'The response from the current work phase could not be retrieved.',
      hasPhase1ExecutionLog: this.context.phase1ExecutionLog !== undefined,
      phase1ExecutionLogPath: this.context.phase1ExecutionLog?.path ?? '',
      phase1ExecutionLogBytes: String(this.context.phase1ExecutionLog?.byteSize ?? 0),
      hasBeforeReportGateEvidence: (this.context.beforeReportGateEvidence?.length ?? 0) > 0,
      beforeReportGateEvidence: JSON.stringify(this.context.beforeReportGateEvidence ?? []),
      hasCompletionRetryDiagnostic:
        this.context.completionRetryDiagnostic !== undefined,
      completionRetryDiagnostic: this.context.completionRetryDiagnostic ?? '',
      hasReportOutput,
      reportOutput,
      hasOutputContract,
      outputContract,
    };
    return loadTemplate('perform_phase2_message', language, {
      ...escapeMachineCheckResultTags(variables),
      machineCheckEvidence: renderMachineCheckReviewResults({
        step: this.step,
        entrySequence: this.context.machineCheckEntrySequence,
        evidence: this.context.machineCheckEvidence,
        reviewScope: this.context.reviewScope,
        displayCheckId: this.context.machineCheckDisplayId,
        directiveCheckIds: this.context.reportInputs?.directiveCheckIds
          ?? this.step.policyContents?.flatMap((content) => content.machineCheckIds ?? []) ?? [],
      }),
    });
  }

}
