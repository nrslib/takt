export interface RunReportForSummary {
  readonly filename: string;
  readonly content: string;
}

export interface RunReportSummary {
  readonly fulfilledRequirements: readonly string[];
  readonly unresolvedFindingCount: number;
  readonly reviewHistory: readonly string[];
  readonly unverifiedGates: readonly string[];
}

type ReportContract = 'supervisor-validation' | 'review-decision' | 'supervisor-summary';

const SUPERVISOR_VALIDATION_FILENAME = 'supervisor-validation.md';
const REVIEW_RESOLUTION_FILENAME = 'review-resolution.md';
const SUMMARY_FILENAME = 'summary.md';

const REPORT_SECTION_NAMES = {
  supervisorValidationRequirements: [
    '要件充足チェック',
    'Requirements Fulfillment Check',
    'Requirement Fulfillment Check',
  ],
  supervisorValidationFindings: [
    '前段 finding の再評価',
    '前段の指摘の再評価',
    'Re-evaluation of Prior Findings',
  ],
  reviewDecisionRequirements: [
    '要件の判定根拠',
    '要件との照合',
    'Requirement Decision Grounds',
    'Requirement Check',
  ],
  reviewDecisionFindings: [
    '指摘ごとの裁定',
    '指摘ごとの判断',
    'Finding Dispositions',
    'Decision for Each Finding',
  ],
  reviewDecisionInheritedProblems: [
    '引き継いだ問題の状態',
    'Inherited Problem Status',
  ],
  reviewDecisionHistory: [
    '判定の要約',
    'Decision Summary',
    '修正する問題',
    'Problems to Repair',
    '修正の経過',
    'Repair History',
    '固定版の参照先',
    'Fixed-Version References',
  ],
  supervisorSummaryRequirements: [
    '要件充足',
    'Requirement Fulfillment',
  ],
  supervisorSummaryFindings: [
    '前段 finding',
    'Preceding Findings',
  ],
  reviewHistory: [
    'レビュー履歴',
    'Review History',
    '前段 finding の再評価',
    '前段の指摘の再評価',
    'Re-evaluation of Prior Findings',
  ],
  unverified: [
    '判定不能の理由（BLOCKED の場合）',
    '判定不能の理由',
    '判定不能',
    '未解決の前提',
    '外部確認待ち',
    '外部確認待ち（BLOCKED の場合）',
    '環境上確認不能',
    'Reason the Decision Cannot Be Made (when BLOCKED)',
    'Reason the Decision Cannot Be Made',
    'Unresolved Premises',
    'Awaiting External Confirmation',
    'Awaiting External Confirmation (when BLOCKED)',
    'Cannot Verify in This Environment',
  ],
} as const;

interface ReportSections {
  readonly requirements: readonly string[];
  readonly findings: readonly string[];
  readonly reviewHistory: readonly string[];
  readonly unverified: readonly string[];
}

const REPORT_SECTIONS: Record<ReportContract, ReportSections> = {
  'supervisor-validation': {
    requirements: REPORT_SECTION_NAMES.supervisorValidationRequirements,
    findings: REPORT_SECTION_NAMES.supervisorValidationFindings,
    reviewHistory: REPORT_SECTION_NAMES.reviewHistory,
    unverified: REPORT_SECTION_NAMES.unverified,
  },
  'review-decision': {
    requirements: REPORT_SECTION_NAMES.reviewDecisionRequirements,
    findings: REPORT_SECTION_NAMES.reviewDecisionFindings,
    reviewHistory: [
      ...REPORT_SECTION_NAMES.reviewHistory,
      ...REPORT_SECTION_NAMES.reviewDecisionHistory,
      ...REPORT_SECTION_NAMES.reviewDecisionInheritedProblems,
    ],
    unverified: REPORT_SECTION_NAMES.unverified,
  },
  'supervisor-summary': {
    requirements: REPORT_SECTION_NAMES.supervisorSummaryRequirements,
    findings: REPORT_SECTION_NAMES.supervisorSummaryFindings,
    reviewHistory: REPORT_SECTION_NAMES.reviewHistory,
    unverified: REPORT_SECTION_NAMES.unverified,
  },
};

const FULFILLED_STATUS = /^(?:充足|fulfilled|satisfied)$/i;
const REQUIREMENT_EVIDENCE_COLUMN = /根拠|証拠|evidence|grounds/i;
const UNRESOLVED_STATUS = /(?:未解決|未解消|未確認|未対応|修正する|今回の修正対象にする|同じ問題へ統合|環境上確認不能|外部確認待ち|unresolved|open|actionable|unverified|repair|merge into same problem|cannot verify in this environment|awaiting external confirmation)/i;

interface FenceMarker {
  readonly character: '`' | '~';
  readonly length: number;
  readonly info: string;
}

function parseFenceMarker(line: string): FenceMarker | undefined {
  const match = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
  if (!match) return undefined;
  return {
    character: match[1]![0] as '`' | '~',
    length: match[1]!.length,
    info: match[2]!.trim(),
  };
}

function outsideMarkdownFence(content: string): string {
  let sourceLines = content.split(/\r?\n/);
  const firstNonEmpty = sourceLines.findIndex((line) => line.trim().length > 0);
  let lastNonEmpty = -1;
  for (let index = sourceLines.length - 1; index >= 0; index -= 1) {
    if (sourceLines[index]!.trim().length > 0) {
      lastNonEmpty = index;
      break;
    }
  }

  const wrapperOpening = firstNonEmpty === -1 ? undefined : parseFenceMarker(sourceLines[firstNonEmpty]!);
  const wrapperClosing = lastNonEmpty === -1 ? undefined : parseFenceMarker(sourceLines[lastNonEmpty]!);
  if (
    wrapperOpening !== undefined
    && wrapperOpening.length >= 3
    && /^(?:markdown|md)?$/i.test(wrapperOpening.info)
    && wrapperClosing?.character === wrapperOpening.character
    && wrapperClosing.length >= wrapperOpening.length
    && wrapperClosing.info === ''
  ) {
    sourceLines = sourceLines.slice(firstNonEmpty + 1, lastNonEmpty);
  }

  let activeFence: FenceMarker | undefined;
  const lines: string[] = [];
  for (const line of sourceLines) {
    const fence = parseFenceMarker(line);
    if (activeFence === undefined) {
      if (fence !== undefined) {
        activeFence = fence;
        continue;
      }
      lines.push(line);
      continue;
    }

    if (
      fence !== undefined
      && fence.character === activeFence.character
      && fence.length >= activeFence.length
      && fence.info === ''
    ) {
      activeFence = undefined;
    }
  }
  return lines.join('\n');
}

function getHeading(line: string): string | undefined {
  return line.match(/^#{1,6}\s+(.+?)\s*#*\s*$/)?.[1];
}

function getHeadings(content: string): Set<string> {
  return new Set(
    outsideMarkdownFence(content)
      .split(/\r?\n/)
      .map(getHeading)
      .filter((heading): heading is string => heading !== undefined),
  );
}

function sectionContent(content: string, names: readonly string[]): string[] {
  const nameSet = new Set(names);
  let active = false;
  const result: string[] = [];

  for (const line of outsideMarkdownFence(content).split(/\r?\n/)) {
    const heading = getHeading(line);
    if (heading !== undefined) {
      active = nameSet.has(heading);
      continue;
    }
    if (active) {
      result.push(line);
    }
  }
  return result;
}

function parseTableRows(lines: readonly string[]): string[][] {
  return lines
    .map((line) => line.trim())
    .filter((line) => line.startsWith('|') && line.endsWith('|'))
    .map((line) => line.slice(1, -1).split('|').map((cell) => cell.trim()))
    .filter((cells) => !cells.every((cell) => /^:?-{2,}:?$/.test(cell)));
}

function findHeaderIndex(rows: readonly string[][], matcher: RegExp): number {
  return rows.findIndex((row) => row.some((cell) => matcher.test(cell)));
}

function findColumn(row: readonly string[], matcher: RegExp): number {
  return row.findIndex((cell) => matcher.test(cell));
}

function cleanCell(value: string | undefined): string {
  return value?.replace(/\s+/g, ' ').trim() ?? '';
}

function hasRequirementEvidence(evidence: string): boolean {
  // Japanese particles may directly follow the status, while compound words and identifiers are evidence text.
  const leadingStatus = /^(?:未確認(?=\p{Script=Hiragana})|(?:not verified|unverified|未確認)(?![\p{L}\p{M}\p{N}_]|[./-][\p{L}\p{N}]))/iu.exec(evidence)?.[0];
  if (leadingStatus === undefined) return evidence !== '';
  const continuation = evidence.slice(leadingStatus.length);
  return /^(?:\s+labels?\b|\s*(?:の\s*)?ラベル|\s*(?:\([^()]*ラベル\)|（[^（）]*ラベル）)\s*[はがをの])/iu.test(continuation);
}

function fulfilledRequirements(lines: readonly string[]): string[] {
  const rows = parseTableRows(lines);
  const headerIndex = findHeaderIndex(rows, /要件|requirement|subject|対象/i);
  if (headerIndex >= 0) {
    const header = rows[headerIndex]!;
    const requirementColumn = findColumn(header, /要件|requirement|subject|対象/i);
    const statusColumn = findColumn(header, /充足|status|状態/i);
    const evidenceColumn = findColumn(header, REQUIREMENT_EVIDENCE_COLUMN);
    if (requirementColumn >= 0 && statusColumn >= 0) {
      return rows
        .slice(headerIndex + 1)
        .filter((row) => FULFILLED_STATUS.test(cleanCell(row[statusColumn]))
          && (evidenceColumn < 0 || hasRequirementEvidence(cleanCell(row[evidenceColumn]))))
        .map((row) => cleanCell(row[requirementColumn]))
        .filter((value) => value.length > 0);
    }
  }

  return lines
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('|'))
    .filter((line) => /(?:^|[-:：])\s*(?:充足|fulfilled|satisfied)(?:\s|$)/i.test(line))
    .map((line) => line.replace(/^[-*]\s*/, '').trim());
}

function unresolvedFindingCount(lines: readonly string[]): number {
  const rows = parseTableRows(lines);
  const headerIndex = findHeaderIndex(rows, /finding|解消状態|resolution|status|状態|disposition|裁定|今回の扱い|treatment/i);
  if (headerIndex >= 0) {
    const statusColumn = findColumn(
      rows[headerIndex]!,
      /解消状態|resolution|status|状態|disposition|裁定|今回の扱い|treatment/i,
    );
    if (statusColumn >= 0) {
      return rows
        .slice(headerIndex + 1)
        .filter((row) => UNRESOLVED_STATUS.test(cleanCell(row[statusColumn])))
        .length;
    }
  }

  return lines.filter((line) => UNRESOLVED_STATUS.test(line)).length;
}

function meaningfulLines(lines: readonly string[]): string[] {
  const tableSeparator = /^\|?\s*:?-{2,}(?:\s*\|\s*:?-{2,})+\s*\|?$/;
  return lines
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .filter((line, index, nonEmptyLines) => !tableSeparator.test(line)
      && !(line.startsWith('|') && tableSeparator.test(nonEmptyLines[index + 1] ?? '')));
}

function isNoItemsStatement(line: string): boolean {
  return /^[-*]?\s*(?:なし|該当なし|none)(?:\s*[。.!]|\s*$)/i.test(line.trim());
}

function hasTableWithColumns(
  lines: readonly string[],
  firstColumnMatcher: RegExp,
  statusColumnMatcher: RegExp,
): boolean {
  return parseTableRows(lines).some((row) => (
    findColumn(row, firstColumnMatcher) >= 0
    && findColumn(row, statusColumnMatcher) >= 0
  ));
}

function isParseableReport(report: RunReportForSummary, contract: ReportContract): boolean {
  const sections = REPORT_SECTIONS[contract];
  const requirements = sectionContent(report.content, sections.requirements);
  const findings = sectionContent(report.content, sections.findings);
  const unverified = sectionContent(report.content, sections.unverified);

  if (contract === 'review-decision') {
    const inheritedProblems = sectionContent(report.content, REPORT_SECTION_NAMES.reviewDecisionInheritedProblems);
    if (
      hasTableWithColumns(inheritedProblems, /問題ID|problem id/i, /現在の状態|current status/i)
      || hasTableWithColumns(findings, /finding/i, /裁定|disposition|今回の扱い|treatment/i)
    ) {
      return true;
    }
  }

  if (contract === 'review-decision' || contract === 'supervisor-validation') {
    return hasTableWithColumns(
      requirements,
      /要件|requirement|subject|対象/i,
      /充足|status|状態/i,
    );
  }

  return [requirements, findings, unverified]
    .some((lines) => meaningfulLines(lines).length > 0);
}

function getOccurrence(filename: string): number {
  const occurrences = [...filename.matchAll(/(?:^|\/)iteration-(\d+)(?:--|\/)/g)]
    .map((match) => Number(match[1]));
  return occurrences.length > 0 ? Math.max(...occurrences) : -1;
}

function getContract(report: RunReportForSummary): ReportContract | undefined {
  const basename = report.filename.split('/').pop();
  if (basename === SUPERVISOR_VALIDATION_FILENAME) {
    const headings = getHeadings(report.content);
    return REPORT_SECTION_NAMES.supervisorValidationRequirements.some((name) => headings.has(name))
      || REPORT_SECTION_NAMES.supervisorValidationFindings.some((name) => headings.has(name))
      || REPORT_SECTION_NAMES.unverified.some((name) => headings.has(name))
      ? 'supervisor-validation'
      : undefined;
  }
  if (basename === SUMMARY_FILENAME) {
    const headings = getHeadings(report.content);
    return REPORT_SECTION_NAMES.supervisorSummaryRequirements.some((name) => headings.has(name))
      || REPORT_SECTION_NAMES.supervisorSummaryFindings.some((name) => headings.has(name))
      ? 'supervisor-summary'
      : undefined;
  }
  if (basename !== REVIEW_RESOLUTION_FILENAME) {
    return undefined;
  }

  const headings = getHeadings(report.content);
  if ([
    ...REPORT_SECTION_NAMES.reviewDecisionRequirements,
    ...REPORT_SECTION_NAMES.reviewDecisionInheritedProblems,
    ...REPORT_SECTION_NAMES.reviewDecisionFindings,
  ].some((name) => headings.has(name))) {
    return 'review-decision';
  }
  if (REPORT_SECTION_NAMES.supervisorValidationRequirements.some((name) => headings.has(name))) {
    return 'supervisor-validation';
  }
  return undefined;
}

interface ReportCandidate {
  readonly filename: string;
  readonly contract: ReportContract;
}

const CONTRACT_PRIORITY: readonly ReportContract[] = [
  'supervisor-validation',
  'review-decision',
  'supervisor-summary',
];

function compareReportCandidates(left: ReportCandidate, right: ReportCandidate): number {
  const occurrenceOrder = getOccurrence(right.filename) - getOccurrence(left.filename);
  if (occurrenceOrder !== 0) return occurrenceOrder;
  const depthOrder = left.filename.split('/').length - right.filename.split('/').length;
  if (depthOrder !== 0) return depthOrder;
  const leftScope = left.filename.split('/').slice(0, -1).join('/');
  const rightScope = right.filename.split('/').slice(0, -1).join('/');
  const scopeOrder = leftScope.localeCompare(rightScope);
  if (scopeOrder !== 0) return scopeOrder;
  const contractOrder = CONTRACT_PRIORITY.indexOf(left.contract) - CONTRACT_PRIORITY.indexOf(right.contract);
  if (contractOrder !== 0) return contractOrder;
  return left.filename.localeCompare(right.filename);
}

function possibleReportContracts(filename: string): readonly ReportContract[] {
  switch (filename.split('/').pop()) {
    case SUPERVISOR_VALIDATION_FILENAME: return ['supervisor-validation'];
    case REVIEW_RESOLUTION_FILENAME: return ['review-decision', 'supervisor-validation'];
    case SUMMARY_FILENAME: return ['supervisor-summary'];
    default: return [];
  }
}

function selectFinalReport(
  reports: readonly RunReportForSummary[],
  omittedFilenames: readonly string[],
): { report: RunReportForSummary; contract: ReportContract } | undefined {
  const candidates = reports.flatMap((report) => {
    const contract = getContract(report);
    return contract === undefined
      ? []
      : [{ filename: report.filename, report, contract }];
  });
  candidates.sort(compareReportCandidates);
  const primary = candidates[0];
  if (primary === undefined || !isParseableReport(primary.report, primary.contract)) return undefined;
  const couldOutrankPrimary = omittedFilenames.some((filename) => possibleReportContracts(filename)
    .some((contract) => compareReportCandidates({ filename, contract }, primary) < 0));
  return couldOutrankPrimary ? undefined : primary;
}

export function readRunRequirementResults(
  reports: readonly RunReportForSummary[],
  omittedFilenames: readonly string[] = [],
): readonly { criterion: string; result: string }[] {
  const selected = selectFinalReport(reports, omittedFilenames);
  if (selected === undefined) return [];
  const { report, contract } = selected;
  const lines = sectionContent(report.content, REPORT_SECTIONS[contract].requirements);
  const rows = parseTableRows(lines);
  const headerIndex = findHeaderIndex(rows, /要件|requirement|subject|対象/i);
  const header = rows[headerIndex];
  if (header !== undefined) {
    const criterionColumn = findColumn(header, /要件|requirement|subject|対象/i);
    const resultColumn = findColumn(header, /充足|status|状態/i);
    const evidenceColumn = findColumn(header, REQUIREMENT_EVIDENCE_COLUMN);
    if (criterionColumn >= 0 && resultColumn >= 0) {
      return rows.slice(headerIndex + 1).flatMap((row) => {
        const criterion = cleanCell(row[criterionColumn]);
        if (criterion.length === 0) return [];
        const status = cleanCell(row[resultColumn]);
        const evidence = cleanCell(row[evidenceColumn]);
        return [{ criterion, result: [status && hasRequirementEvidence(evidence) ? status : 'Unverified', evidence, report.filename].filter(Boolean).join(' · ') }];
      });
    }
  }
  return meaningfulLines(lines).filter((line) => /^[-*+]\s+/u.test(line) && !isNoItemsStatement(line)).map((line) => {
    const item = line.replace(/^[-*+]\s+/u, '');
    const parts = /^(.+?)(?:\s+[—–-]\s+|[:：]\s*)\**(根拠のある逸脱|逸脱|未充足|充足|判定不能|未確認|unfulfilled|fulfilled|satisfied|failed|grounded deviation|deviation|unverified|undecidable)\**\s*(?:(?:[。—–:：-]\s*)(.*))?$/iu.exec(item);
    const criterion = cleanCell((parts?.[1] ?? item).replace(/^\*\*(.+)\*\*$/u, '$1'));
    const evidence = cleanCell(parts?.[3]);
    const status = evidence === '' ? 'Unverified' : parts?.[2];
    return { criterion, result: [status, evidence, report.filename].filter(Boolean).join(' · ') };
  });
}

const TEST_COMMAND = /\b(?:(?:npm|pnpm|bun)\s+(?:run\s+)?test\b|pytest\b|(?:npx\s+)?vitest\b)/iu;
const TEST_RESULT = /^(?:成功|失敗|未実行|未実施|pass(?:ed)?|fail(?:ed)?|not run|(?:すべて|いずれも)?\s*終了コード\s*[:：]?\s*-?\d+|exit code\s*[:：]?\s*-?\d+)(?=$|[\s。．.（(、,])/iu;
const TEST_RESULT_COLUMN = /^(?:結果|状態|result|outcome|status)$/iu;
const TEST_SECTIONS = ['品質ゲート', 'Quality Gates', 'テスト結果', 'Test Results', '検証結果', 'Verification Results'];

export function readRunTestResults(report: RunReportForSummary): string[] {
  const lines = sectionContent(report.content, TEST_SECTIONS);
  const results: string[] = [];
  let resultColumn = -1;
  for (const row of parseTableRows(lines)) {
    const header = findColumn(row, TEST_RESULT_COLUMN);
    if (header !== -1) {
      resultColumn = header;
      continue;
    }
    const command = row.find((cell) => TEST_COMMAND.test(cell));
    const status = resultColumn === -1 ? row.find((cell) => TEST_RESULT.test(cell)) : row[resultColumn];
    if (command !== undefined && status !== undefined && TEST_RESULT.test(status)) {
      results.push(`${report.filename}: ${command} — ${status}`);
    }
  }
  for (const line of lines) {
    const item = /^\s*[-*+]\s+(.+)$/u.exec(line)?.[1];
    if (item === undefined) continue;
    for (const separator of [...item.matchAll(/[—–:：]/gu)].reverse()) {
      const status = item.slice(separator.index + separator[0].length).trimStart();
      if (!TEST_RESULT.test(status)) continue;
      const command = item.slice(0, separator.index).trimEnd();
      if (TEST_COMMAND.test(command)) results.push(`${report.filename}: ${command}: ${status}`);
      break;
    }
  }
  return results;
}

export function summarizeRunReports(
  reports: readonly RunReportForSummary[],
  omittedFilenames: readonly string[] = [],
): RunReportSummary | null {
  const selected = selectFinalReport(reports, omittedFilenames);
  if (selected === undefined) {
    return null;
  }

  const { report, contract } = selected;
  const sections = REPORT_SECTIONS[contract];
  const requirements = sectionContent(report.content, sections.requirements);
  const findingLines = sectionContent(report.content, sections.findings);
  const reviewHistory = sectionContent(report.content, sections.reviewHistory);
  const unverifiedGates = sectionContent(report.content, sections.unverified);
  const resultHeadings = [...getHeadings(report.content)]
    .filter((heading) => /^(?:結果|Result):\s*\S/i.test(heading));

  return {
    fulfilledRequirements: fulfilledRequirements(requirements),
    unresolvedFindingCount: unresolvedFindingCount(findingLines),
    reviewHistory: [
      ...resultHeadings,
      ...meaningfulLines(reviewHistory),
    ],
    unverifiedGates: meaningfulLines(unverifiedGates)
      .filter((line) => !isNoItemsStatement(line)),
  };
}

export function formatRunReportSummary(summary: RunReportSummary): string {
  const sections = [
    '## 最終裁定サマリー',
    '### 充足要件',
    ...(summary.fulfilledRequirements.length > 0 ? summary.fulfilledRequirements : ['記録なし']),
    `### 未解決 finding: ${summary.unresolvedFindingCount}件`,
    '### レビュー履歴',
    ...(summary.reviewHistory.length > 0 ? summary.reviewHistory : ['記録なし']),
  ];

  if (summary.unverifiedGates.length > 0) {
    sections.push('### 未実証ゲート', ...summary.unverifiedGates);
  }

  return sections.join('\n');
}
