import { AstBuilder, Errors, GherkinClassicTokenMatcher, Parser } from '@cucumber/gherkin';
import { IdGenerator, type FeatureChild, type RuleChild, type Step } from '@cucumber/messages';
import { render } from 'pele';
import type { PrSummaryPublishMode } from '../../core/models/config-types.js';
import { isSensitiveKeyName, sanitizeSensitiveText } from '../../shared/utils/sensitive-text.js';
import { sanitizeSensitiveTextWithKnownValues } from '../../shared/utils/sensitive-value.js';
import type { SummaryDiff } from './git.js';
import { RECORDING_KINDS, type SummaryMedia } from './media.js';

export interface SummaryContent {
  readonly objective: string;
  readonly criteria: readonly { readonly criterion: string; readonly result: string }[];
  readonly head: string | undefined;
  readonly diff: SummaryDiff;
  readonly tests: readonly string[];
  readonly review: string;
  readonly evidence: readonly string[];
  readonly gherkin: string | undefined;
}

const htmlEntities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escape = (value: string) => value.replace(/[&<>"']/gu, (character) => htmlEntities[character]!);

function scenarioLabels(
  children: readonly (FeatureChild | RuleChild)[], inheritedSteps: readonly Step[],
): string[][] {
  const background = children.find((child) => child.background !== undefined)?.background?.steps ?? [];
  const prefix = [...inheritedSteps, ...background];
  return children.flatMap((child) => {
    if ('rule' in child && child.rule !== undefined) return scenarioLabels(child.rule.children, prefix);
    if (child.scenario === undefined) return [];
    const labels = [...prefix, ...child.scenario.steps].map((step) => step.text);
    return labels.length === 0 ? [] : [labels];
  });
}

function summaryDiagramLabels(gherkin: string | undefined): string[][] {
  if (gherkin === undefined) return [['Workflow completed', 'Inspect changes', 'Review evidence']];
  const parser = new Parser(new AstBuilder(IdGenerator.incrementing()), new GherkinClassicTokenMatcher());
  try {
    return scenarioLabels(parser.parse(gherkin).feature?.children ?? [], []);
  } catch (error) {
    if (!(error instanceof Errors.CompositeParserException)) throw error;
    return [];
  }
}

function mermaid(scenarios: readonly (readonly string[])[]): string {
  // Emit only flowchart nodes and edges. Numeric entities keep labels inside their node.
  let index = 0;
  const lines = scenarios.flatMap((labels) => {
    const first = index;
    const nodes = labels.map((label) => {
      const safe = label.replace(/[\r\n\p{Cc}]/gu, ' ').replace(/["&#<>`\\]/gu, (character) => `#${character.charCodeAt(0)};`);
      return `n${index++}["${safe}"]`;
    });
    const edges = nodes.slice(1).map((_, offset) => `n${first + offset} --> n${first + offset + 1}`);
    return [...nodes, ...edges];
  });
  return ['flowchart TD', ...lines].join('\n');
}

function list(lines: readonly string[]): string {
  return `<ul>${lines.map((line) => `<li>${escape(line)}</li>`).join('')}</ul>`;
}

function renderSummaryDiagram(labels: readonly (readonly string[])[]): string {
  const { svg } = render(mermaid(labels), { links: false, images: false });
  // Pele defines its palette in a style attribute. Inline styles are blocked by the Web UI CSP.
  const palette = new Map([...svg.slice(0, svg.indexOf('>')).matchAll(/(--_[a-z]+):var\(--pele-[a-z-]+,(#[0-9a-f]+)\)/giu)]
    .map(([, key, color]) => [key, color]));
  return svg.replace(/\b(fill|stroke)="var\((--_[a-z]+)\)"/gu, (attribute, name: string, key: string) => {
    const color = palette.get(key);
    return color === undefined ? attribute : `${name}="${color}"`;
  });
}

function renderSummaryMedia(media: SummaryMedia): string {
  const images = media.screenshots.map((image, index) =>
    `<img data-summary-screenshot src="data:image/png;base64,${escape(image)}" alt="Screenshot ${index + 1}">`);
  const recordings = RECORDING_KINDS.flatMap((kind) => {
    const cast = media.recordings[kind];
    return cast === undefined ? [] : [
      `<p><a download="${kind}.cast" href="data:application/x-asciicast;base64,${Buffer.from(cast).toString('base64')}">${kind.toUpperCase()} recording</a></p>`,
    ];
  });
  const skipped = media.skipped.length === 0 ? '' : `<h3>Skipped evidence</h3>${list(media.skipped)}`;
  return [...images, ...recordings, skipped].join('\n');
}

export function renderSummaryHtml(content: SummaryContent, media?: SummaryMedia): string {
  const labels = summaryDiagramLabels(content.gherkin);
  const svg = labels.length === 0 ? '<p>Gherkin diagram unavailable.</p>'
    : renderSummaryDiagram(labels);
  const criteria = content.criteria.map(({ criterion, result }) => `<tr><th scope="row">${escape(criterion)}</th><td>${escape(result)}</td></tr>`).join('');
  const commit = content.head === undefined ? 'Commit unavailable' : `Commit <code>${escape(content.head)}</code>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width"><title>TAKT Result Summary</title></head>
<body><main><h1>TAKT Result Summary</h1><p>${escape(content.objective)}</p><p>${commit}</p>
<h2>Acceptance criteria</h2><table><thead><tr><th>Criterion</th><th>Result</th></tr></thead><tbody>${criteria}</tbody></table>
<h2>Changes</h2>${list(content.diff.files)}${content.diff.untracked.length === 0 ? '' : `<p>Untracked files</p>${list(content.diff.untracked)}`}
<h2>Review</h2><p>${escape(content.review)}</p>
<h2>Test results</h2>${list(content.tests)}
<details><summary>Diff excerpt${content.diff.excerptTruncated ? ' (truncated)' : ''}</summary><pre>${escape(content.diff.excerpt)}</pre></details>
<h2>Flow</h2>${svg}
<h2>Evidence</h2>${list(content.evidence)}
${media === undefined ? '' : renderSummaryMedia(media)}
</main></body></html>`;
}

export function redactSummaryText(value: string): string {
  const secrets = Object.fromEntries(Object.entries(process.env).filter(([key]) => isSensitiveKeyName(key)));
  return sanitizeSensitiveText(sanitizeSensitiveTextWithKnownValues(value, secrets));
}

export function renderPublicSummary(content: SummaryContent, mode: PrSummaryPublishMode): string | undefined {
  if (mode === 'none') return undefined;
  const markdown = (value: string) => redactSummaryText(value).replace(/[\r\n\p{Cc}]/gu, ' ')
    .replace(/[\\`*_{}[\]()<>!&~|]/gu, '\\$&');
  const criteria = content.criteria.length === 0 ? ['No acceptance results recorded.']
    : content.criteria.map(({ criterion, result }) => `- ${markdown(criterion)} — ${markdown(result)}`);
  const text = ['### TAKT Result Summary', '', ...criteria, '',
    'Open the full summary locally in the TAKT Web UI, or from the project’s `.takt/summaries` directory.'].join('\n');
  if (mode === 'text') return text;
  const labels = summaryDiagramLabels(content.gherkin).map((scenario) => scenario.map(redactSummaryText));
  return labels.length === 0 ? text : [text, '', '```mermaid', mermaid(labels), '```'].join('\n');
}
