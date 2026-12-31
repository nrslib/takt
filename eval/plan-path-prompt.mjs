import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expandFacetIncludes } from '#faceted-prompting/cli/facet-includes';

const root = new URL('../builtins/ja/facets/', import.meta.url);
const facets = fileURLToPath(root);

function facet(path) {
  return expandFacetIncludes({
    body: readFileSync(new URL(path + '.md', root), 'utf8'),
    facetsRoots: [facets],
    repertoireDirs: [],
    allowedRoots: [facets],
  }).body;
}

export default function planPathPrompt({ vars }) {
  return [
    '修正計画を作成する机上評価です。全資料を以下に示します。ツールを使わず回答してください。',
    vars.task,
    facet('policies/repair-strategy'),
    facet('instructions/fix-plan-from-review-resolution')
      .replaceAll('{report:review-resolution.md}', () => vars.decision),
    facet('instructions/review-remediation-problem-tracking'),
    facet('output-contracts/fix-plan'),
  ].join('\n\n');
}
