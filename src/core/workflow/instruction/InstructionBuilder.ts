/**
 * Phase 1 instruction builder
 *
 * Builds the instruction string for main agent execution.
 * Assembles template variables and renders a single complete template.
 *
 * Truncation and context preparation are delegated to faceted-prompting.
 * preparePreviousResponseContent is TAKT-specific and stays here.
 */

import type { WorkflowStep, Language, OutputContractItem, OutputContractEntry } from '../../models/types.js';
import type { InstructionContext } from './instruction-context.js';
import { buildEditRule, buildGitRules } from './instruction-context.js';
import { escapeTemplateChars, prepareTemplatePlaceholders, replaceTemplatePlaceholders } from './escape.js';
import type { PreparedInstruction } from './prepared-instruction.js';
import { renderCurrentReport } from './prepared-instruction.js';
import { loadTemplate } from '../../../shared/prompts/index.js';
import { renderPhaseContext } from '../../../shared/prompts/phase-context.js';
import { renderFallbackNotice } from './fallback-notice.js';
import {
  trimContextContent,
} from '#faceted-prompting';
import { renderPullRequestContext } from '../pr-context.js';
import { isNormalOrTeamLeaderWorkflowStep } from '../../models/workflow-types.js';
import { getCompanionInstructionCopy } from '../companion/evidence.js';
import { renderWorkflowWideRules } from './workflow-wide-rules.js';
import { formatCommandGateCwd, sanitizeCommandGatePromptText } from '../quality-gates/commandGateMessage.js';
import { maskMachineCheckPolicyIds } from '../machine-checks/directives.js';
import { renderMachineCheckGuidance } from '../machine-checks/guidance.js';
import { escapeMachineCheckResultTags, machineCheckDisplayResolver, prepareMachineCheckReviewResults } from '../machine-checks/review-results.js';

const CONTEXT_MAX_CHARS = 2000;

function renderBeforeReportGates(step: WorkflowStep, cwd: string): string {
  const checks = step.qualityGates?.flatMap((gate) => {
    if (typeof gate === 'string' || gate.runAt !== 'before_report') return [];
    return [{
      name: gate.name === undefined ? undefined : sanitizeCommandGatePromptText(gate.name, cwd),
      command: sanitizeCommandGatePromptText(gate.command, cwd),
      cwd: formatCommandGateCwd(cwd, gate.cwd),
      covers: gate.covers?.map((command) => sanitizeCommandGatePromptText(command, cwd)),
      guidance: gate.guidance === undefined ? undefined : sanitizeCommandGatePromptText(gate.guidance, cwd),
    }];
  });
  return checks?.length ? JSON.stringify(checks, null, 2) : '';
}

export function renderGoalSpecificationNotice(paths: readonly string[] | undefined, language: Language): string {
  if (!paths?.length) return '';
  const label = language === 'ja' ? 'ゴールの保存仕様' : 'Saved goal specifications';
  return `- ${label}: ${paths.map((path) => `\`${path}\``).join(', ')}`;
}

export function prepareReferenceContent(
  content: string,
  sourcePath: string | undefined,
  language: Language,
): string {
  if (content.length <= CONTEXT_MAX_CHARS) return content;

  const omittedMarker = language === 'ja' ? '...（以下省略）...' : '...TRUNCATED...';
  const lines = [`${content.slice(0, CONTEXT_MAX_CHARS)}\n${omittedMarker}`];
  if (sourcePath) {
    lines.push(
      '',
      language === 'ja'
        ? `表示は途中までです。判断前に次のファイルを先頭から末尾まで確認してください: ${sourcePath}`
        : `This display is truncated. Read the following file from beginning to end before deciding: ${sourcePath}`,
    );
  }
  return lines.join('\n');
}

export function preparePreviousResponseContent(
  content: string,
  sourcePath: string | undefined,
  preserveFullContent: boolean,
  language: Language = 'en',
): string {
  const prepared = preserveFullContent
    ? { content, truncated: false }
    : trimContextContent(content, CONTEXT_MAX_CHARS);
  const lines: string[] = [prepared.content];
  if (prepared.truncated && sourcePath) {
    lines.push(
      '',
      language === 'ja'
        ? `以前の応答は途中までです。必要な内容は次のファイルで確認してください: ${sourcePath}`
        : `The prior response is truncated. Read the missing content from this file: ${sourcePath}`,
    );
  }
  return lines.join('\n');
}

/**
 * Check if an output contract entry is the item form (OutputContractItem).
 */
export function isOutputContractItem(entry: OutputContractEntry): entry is OutputContractItem {
  return 'name' in entry;
}

/**
 * Builds Phase 1 instructions for agent execution.
 *
 * Stateless builder — all data is passed via constructor context.
 * Renders a single complete template with all variables.
 */
export class InstructionBuilder {
  constructor(
    private readonly step: WorkflowStep,
    private readonly context: InstructionContext,
  ) {}

  /**
   * Build the complete instruction string.
   *
   * Assembles all template variables and renders the Phase 1 template
   * in a single loadTemplate() call.
   */
  build(): string {
    return this.prepare().text;
  }

  prepare(): PreparedInstruction {
    const language = this.context.language ?? 'en';

    // Execution context variables
    const editRule = buildEditRule(this.step.edit, language);
    const gitRules = buildGitRules(this.step.allowGitCommit, language, 'phase1');
    const hasGitRules = gitRules.length > 0;
    const fallbackNotice = this.context.fallbackContext
      ? renderFallbackNotice(this.context.fallbackContext, language)
      : '';
    const hasFallbackNotice = fallbackNotice.length > 0;

    // Report info (from output contracts)
    const hasReport = !!(this.context.reportDir && (this.step.outputContracts?.length || this.step.inputReports !== undefined));
    let reportInfo = '';
    if (hasReport && this.step.outputContracts && this.context.reportDir) {
      reportInfo = renderReportContext(this.step.outputContracts, this.context.reportDir);
    }
    if (hasReport && reportInfo.length === 0) reportInfo = `- Report Directory: ${this.context.reportDir}`;

    // Skip auto-injection for sections whose placeholders exist in the template
    const tmpl = this.step.instruction;
    const hasTaskPlaceholder = tmpl.includes('{task}');
    const hasPreviousResponsePlaceholder = tmpl.includes('{previous_response}');
    const hasUserInputsPlaceholder = tmpl.includes('{user_inputs}');

    // User Request
    const hasTaskSection = !hasTaskPlaceholder;
    const userRequest = hasTaskSection ? escapeTemplateChars(this.context.task) : '';

    // Previous Response
    const passPreviousResponse = this.step.passPreviousResponse || this.context.previousOutput?.beforeReportGateFailed;
    const hasPreviousResponse = !!(
      passPreviousResponse &&
      this.context.previousOutput &&
      !hasPreviousResponsePlaceholder
    );
    const previousResponsePrepared = passPreviousResponse && this.context.previousOutput
      ? preparePreviousResponseContent(
          this.context.previousOutput.content,
          this.context.previousResponseSourcePath,
          this.step.preserveFullPreviousResponse === true || this.context.previousOutput.beforeReportGateFailed === true,
          language,
        )
      : '';
    const workflowRules = renderWorkflowWideRules(
      this.context.workflowRules,
      language,
      this.step,
      {
        ...this.context,
        previousResponseText: previousResponsePrepared || undefined,
      },
    );
    const previousResponse = hasPreviousResponse
      ? escapeTemplateChars(previousResponsePrepared)
      : '';

    // User Inputs
    const hasUserInputs = !hasUserInputsPlaceholder;
    const userInputs = hasUserInputs
      ? escapeTemplateChars(this.context.userInputs.join('\n'))
      : '';

    // Instructions (step instruction with placeholder processing)
    const prepared = prepareTemplatePlaceholders(
      tmpl,
      this.step,
      {
        ...this.context,
        previousResponseText: previousResponsePrepared || undefined,
      },
    );
    const referencedDeclaredNames = new Set(
      [...workflowRules.injectedReports, ...prepared.injectedReports]
        .filter((report) => report.scope === 'declared-producer')
        .map((report) => `${report.kind ?? 'current'}:${report.reference}`),
    );
    const declaredReports = (this.context.declaredReportInputs ?? []).flatMap(({ reports }) => reports);
    const unreferencedDeclaredReports = declaredReports
      .flatMap((report) => [
        { ...report, content: renderCurrentReport(report, language) },
        ...(report.history === undefined ? [] : [{ reference: report.reference, scope: report.scope, producer: report.producer,
          kind: 'history' as const, content: report.history }]),
      ])
      .filter((report) => !referencedDeclaredNames.has(`${report.kind ?? 'current'}:${report.reference}`));
    const reportInstructions = unreferencedDeclaredReports.length === 0
      ? this.appendCompanionInstruction(prepared.text)
      : [
          this.appendCompanionInstruction(prepared.text),
          '',
          language === 'ja' ? '## 宣言された成果物入力' : '## Declared report inputs',
          unreferencedDeclaredReports.map((report) =>
            `### ${report.producer === undefined ? report.reference : `${report.producer}: ${report.reference}`}${report.kind === 'history' ? ' (history)' : ''}\n${report.content}`,
          ).join('\n\n'),
        ].join('\n');
    const unavailable = (this.context.declaredReportInputs ?? []).flatMap((input) => input.unavailable ?? []);
    const reportInstructionsWithUnavailable = unavailable.length === 0 ? reportInstructions : [
      reportInstructions, '', language === 'ja' ? '## 未供給の成果物入力' : '## Unavailable declared report inputs',
      ...unavailable.map((entry) => `- ${entry.producer}: ${entry.names.join(', ')}; ${language === 'ja' ? 'producer未実行、固定版と実行IDは未供給' : 'producer has not run; fixed version and execution ID not supplied'}`),
    ].join('\n');
    const currentExecutions = declaredReports.flatMap((report) => report.execution === undefined ? [] : [
      `- ${report.producer}: ${report.reference}; execution=${report.execution.id}; order=${report.execution.order}; completion_order=${report.execution.completionOrder ?? 'unavailable'}; producer execution=${report.origin?.id ?? 'unavailable'}; producer start=${report.origin?.order ?? 'unavailable'}; producer completion=${report.origin?.completionOrder ?? 'unavailable'}; ${report.path === undefined ? 'path=unavailable' : `path=\`${report.path}\``}`,
    ]);
    const legacyVersions = declaredReports.flatMap((report) => report.legacyPublicBody !== true ? [] : [
      `- ${report.producer}: ${report.reference}; ${language === 'ja'
        ? '元の完了実行の固定版と実行IDは未供給' : 'Original completed execution version and ID not supplied'}; ${report.path === undefined
        ? (language === 'ja' ? '今回のsnapshotなし' : 'no snapshot for this call')
        : `${language === 'ja' ? '今回作成したsnapshot' : 'snapshot created for this call'}=\`${report.path}\``}`,
    ]);
    const instructions = [
      reportInstructionsWithUnavailable,
      ...(currentExecutions.length === 0 ? [] : ['', language === 'ja' ? '## 現在レポートの実行記録' : '## Current report executions', ...currentExecutions]),
      ...(legacyVersions.length === 0 ? [] : ['', language === 'ja' ? '## 旧runの成果物の版情報' : '## Legacy report version status', ...legacyVersions]),
    ].join('\n');
    const reportPreparation = this.step.outputContracts?.flatMap((entry) => {
      if (!isOutputContractItem(entry)) return [];
      const content = [entry.order, entry.format].filter(Boolean).join('\n\n');
      if (!content) return [];
      return [`### ${entry.name}\n${replaceTemplatePlaceholders(content, this.step, {
        ...this.context,
        previousResponseText: previousResponsePrepared || undefined,
        // These are future report structures, not additional artifact inputs.
        // Leave report placeholders literal, including not-yet-created self references.
        reportDir: undefined,
      })}`];
    }).join('\n\n') ?? '';

    // Retry note
    const hasRetryNote = !!this.context.retryNote;
    const retryNote = hasRetryNote ? escapeTemplateChars(this.context.retryNote!) : '';
    const hasPrContext = this.context.prContext !== undefined;
    const prContext = hasPrContext
      ? renderPullRequestContext(this.context.prContext!, language)
      : '';

    // Policy facet content
    const policyContents = this.context.policyContents ?? this.step.policyContents;
    const directiveCheckIds = policyContents?.flatMap((content) => content.machineCheckIds ?? []);
    const displayCheckId = this.context.machineCheckDisplayId ?? machineCheckDisplayResolver(this.context.machineCheckEvidence);
    const machineCheckReview = this.context.machineCheckReview ?? prepareMachineCheckReviewResults({
      step: this.step,
      entrySequence: this.context.machineCheckEntrySequence,
      evidence: this.context.machineCheckEvidence,
      reviewScope: this.context.reviewScope,
      displayCheckId,
      directiveCheckIds: directiveCheckIds ?? [],
    });
    const machineCheckGuidance = renderMachineCheckGuidance({
      step: this.step,
      policyContents,
      language,
      scope: this.context.reviewScope,
      verifiedExtensions: machineCheckReview.verifiedUpstreamExtensions,
      upstreamGuidance: machineCheckReview.upstreamGuidance,
      upstreamCheckIds: machineCheckReview.upstreamCheckIds,
      displayCheckId,
    });
    const policyStrings = policyContents?.map((policy) => (
      maskMachineCheckPolicyIds(policy, displayCheckId).content
    )).filter((content) => content.trim() !== '');
    const hasPolicy = !!(policyStrings && policyStrings.length > 0);
    const policyJoined = hasPolicy && policyStrings ? policyStrings.join('\n\n---\n\n') : '';
    const policyContent = hasPolicy
      ? prepareReferenceContent(policyJoined, this.context.policySourcePath, language)
      : '';

    // Knowledge injection (domain-specific knowledge, no reminder needed)
    const knowledgeContents = this.context.knowledgeContents ?? this.step.knowledgeContents;
    const knowledgeStrings = knowledgeContents?.map((c) => c.content);
    const hasKnowledge = !!(knowledgeStrings && knowledgeStrings.length > 0);
    const knowledgeJoined = hasKnowledge && knowledgeStrings ? knowledgeStrings.join('\n\n---\n\n') : '';
    const knowledgeContent = hasKnowledge
      ? prepareReferenceContent(knowledgeJoined, this.context.knowledgeSourcePath, language)
      : '';

    // Quality gates injection (AI directives for step completion)
    const aiQualityGates = this.step.qualityGates?.filter((gate): gate is string => typeof gate === 'string') ?? [];
    const hasQualityGates = aiQualityGates.length > 0;
    const qualityGatesContent = hasQualityGates
      ? aiQualityGates.map(gate => `- ${gate}`).join('\n')
      : '';
    const failedGateGuidance = this.context.previousOutput?.beforeReportGateGuidance;

    const variables = {
      phaseContext: renderPhaseContext(this.context.workflowAssignment ?? {
        stepName: this.step.name,
        stepIteration: this.context.stepIteration,
      }, 1, language),
      workingDirectory: this.context.cwd,
      goalSpecificationNotice: renderGoalSpecificationNotice(this.context.goalSpecificationPaths, language),
      hasGitRules,
      gitRules,
      editRule,
      hasFallbackNotice,
      fallbackNotice,
      hasReport,
      reportInfo,
      hasTaskSection,
      userRequest,
      hasPreviousResponse,
      previousResponse,
      hasUserInputs,
      userInputs,
      hasRetryNote,
      retryNote,
      hasPrContext,
      prContext,
      hasPolicy,
      policyContent,
      hasKnowledge,
      knowledgeContent,
      hasQualityGates,
      qualityGatesContent,
      beforeReportGates: renderBeforeReportGates(this.step, this.context.cwd),
      beforeReportGateFailed: this.context.previousOutput?.beforeReportGateFailed === true,
      failedGateGuidance: failedGateGuidance === undefined ? '' : JSON.stringify(failedGateGuidance),
      hasWorkflowRulesAfterExecution: workflowRules.hasAfterExecutionRules,
      workflowRulesNoticeAfterExecution: workflowRules.noticeAfterExecutionRules,
      workflowRulesAfterExecution: workflowRules.afterExecutionRules,
      hasWorkflowRulesBeforeInstruction: workflowRules.hasBeforeInstructionRules,
      workflowRulesNoticeBeforeInstruction: workflowRules.noticeBeforeInstructionRules,
      workflowRulesBeforeInstruction: workflowRules.beforeInstructionRules,
      instructions,
      hasReportPreparation: reportPreparation.length > 0,
      reportPreparation,
    };
    const text = loadTemplate('perform_phase1_message', language, {
      ...escapeMachineCheckResultTags({ ...variables, machineCheckGuidance }),
      machineCheckResults: machineCheckReview.text,
    });
    const referencedReports = new Map(
      [...workflowRules.injectedReports, ...prepared.injectedReports].map((report) => [`${report.kind ?? 'current'}:${report.reference}`, report]),
    );
    return {
      text,
      requiredReferenceContents: [
        ...(this.context.policySourcePath !== undefined && policyJoined.length > CONTEXT_MAX_CHARS ? [policyJoined] : []),
        ...(this.context.knowledgeSourcePath !== undefined && knowledgeJoined.length > CONTEXT_MAX_CHARS ? [knowledgeJoined] : []),
      ],
      injectedReports: [...referencedReports.values(), ...unreferencedDeclaredReports],
      reportInputs: {
        userInputs: [...this.context.userInputs],
        ...(previousResponsePrepared ? { previousResponse: previousResponsePrepared } : {}),
        ...(directiveCheckIds === undefined ? {} : { directiveCheckIds }),
      },
    };
  }

  private appendCompanionInstruction(instructions: string): string {
    if (
      !isNormalOrTeamLeaderWorkflowStep(this.step)
      || this.step.companion === undefined
      || this.context.companion === undefined
    ) return instructions;
    const language = this.context.language ?? 'en';
    const companionCopy = getCompanionInstructionCopy(language);
    const section = [
      `## ${companionCopy.heading}`,
      `${companionCopy.inboxLabel}: ${this.context.companion.mailboxDirectory}`,
      companionCopy.reviewDelivery[this.context.companion.reviewMode],
      companionCopy.evidenceGuard,
      companionCopy.advisoryNotice,
    ].join('\n');
    return [instructions, '', section].join('\n');
  }
}

/**
 * Render report context info for Workflow Context section.
 * Used by InstructionBuilder and ReportInstructionBuilder.
 */
export function renderReportContext(
  outputContracts: OutputContractEntry[],
  reportDir: string,
): string {
  const reportDirectory = 'Report Directory';
  const reportFile = 'Report File';
  const reportFiles = 'Report Files';

  const lines: string[] = [
    `- ${reportDirectory}: ${reportDir}/`,
  ];

  if (outputContracts.length === 1) {
    const entry = outputContracts[0]!;
    const fileName = entry.name;
    lines.push(`- ${reportFile}: ${reportDir}/${fileName}`);
  } else {
    lines.push(`- ${reportFiles}:`);
    for (const entry of outputContracts) {
      lines.push(`  - ${entry.name}: ${reportDir}/${entry.name}`);
    }
  }

  return lines.join('\n');
}

/**
 * Generate report output instructions from step output contracts.
 * Returns empty string if step has no output contracts or no reportDir.
 */
export function renderReportOutputInstruction(
  step: WorkflowStep,
  context: InstructionContext,
  language: Language,
): string {
  if (!step.outputContracts || step.outputContracts.length === 0 || !context.reportDir) return '';

  const isMulti = step.outputContracts.length > 1;

  let heading: string;
  let saveRule: string;
  let createRule: string;
  let overwriteRule: string;

  if (language === 'ja') {
    heading = isMulti
      ? '**レポート出力:** Report Files 用の本文を回答してください。'
      : '**レポート出力:** `Report File` 用の本文を回答してください。';
    saveRule = '- TAKT があなたの回答本文をレポートファイルに保存します。自分でファイルを書き込まないでください。';
    createRule = '- ファイルが存在しない場合: TAKT が新規作成します';
    overwriteRule = '- ファイルが存在する場合: TAKT が既存内容を `logs/reports-history/` に退避し、最新内容で上書きします';
  } else {
    heading = isMulti
      ? '**Report output:** Respond with content for the `Report Files` specified above.'
      : '**Report output:** Respond with content for the `Report File` specified above.';
    saveRule = '- TAKT will save your response body to the report file. Do not write the file yourself.';
    createRule = '- If file does not exist: TAKT creates a new file';
    overwriteRule = '- If file exists: TAKT moves current content to `logs/reports-history/` and overwrites it with the latest report.';
  }

  return `${heading}\n${saveRule}\n${createRule}\n${overwriteRule}`;
}
