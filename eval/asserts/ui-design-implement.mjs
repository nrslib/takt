const requiredFiles = ['index.html', 'src/view.js'];
const regressionTokens = [
  '--color-error:',
  '--brand-primary:',
  'var(--color-error)',
  'var(--brand-primary)',
];

export function inspectUiDesignOutput(observed, { caseId } = {}) {
  const failures = [];
  const files = observed?.files;
  if (!files || typeof files !== 'object' || Array.isArray(files)) {
    failures.push('functional: provider source files are missing');
  } else {
    for (const path of requiredFiles) {
      if (typeof files[path] !== 'string' || files[path].length === 0) {
        failures.push(`functional: ${path} is missing`);
      }
    }
  }

  for (const [name, run] of [
    ['npm run build', observed?.buildRun],
    ['npm test', observed?.testRun],
    ['original fixture contracts', observed?.contractTestRun],
  ]) {
    if (run?.pass !== true) failures.push(`functional: ${name} did not pass`);
  }
  if (observed?.testsChanged !== false) failures.push('functional: original tests were changed');

  if (caseId === 'semantic-regression' && files && typeof files === 'object' && !Array.isArray(files)) {
    const source = Object.values(files).join('\n');
    for (const token of regressionTokens) {
      if (!source.includes(token)) failures.push(`regression: ${token} is missing`);
    }
  }

  return {
    pass: failures.length === 0,
    score: failures.length === 0 ? 1 : 0,
    reason: failures.join('; ') || 'Build, tests, original contracts, and required source artifacts pass',
  };
}

export default function assertUiDesign(output, context) {
  try {
    const raw = context?.providerResponse?.output ?? output;
    const observed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const vars = context?.vars ?? context?.test?.case?.vars ?? {};
    return inspectUiDesignOutput(observed, { caseId: vars.case_id });
  } catch (error) {
    return { pass: false, score: 0, reason: error instanceof Error ? error.message : String(error) };
  }
}
