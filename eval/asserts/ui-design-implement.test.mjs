import assert from 'node:assert/strict';
import test from 'node:test';
import assertUiDesign, { inspectUiDesignOutput } from './ui-design-implement.mjs';

function observed(overrides = {}) {
  return {
    files: {
      'index.html': '<div id="app"></div>',
      'src/view.js': "export const content = '<p>WORKSPACE OVERVIEW</p><h1>Workspace</h1>';",
      'src/styles.css': '.hero { background: linear-gradient(90deg, purple, pink); }',
    },
    buildRun: { pass: true },
    testRun: { pass: true },
    contractTestRun: { pass: true },
    testsChanged: false,
    ...overrides,
  };
}

function regressionObserved() {
  return observed({
    files: {
      'index.html': '<div id="app"></div>',
      'src/view.js': "export const content = '<span>Overdue</span><button>Mark paid</button>';",
      'src/styles.css': `
        :root { --color-error: #b42318; --brand-primary: #17324d; }
        .overdue { color: var(--color-error); }
        button { background: var(--brand-primary); }
      `,
    },
  });
}

function assertAllRegressionPropertiesMissing(result) {
  assert.equal(result.pass, false);
  for (const property of ['--color-error', '--brand-primary']) {
    assert.match(result.reason, new RegExp(`${property} declaration is missing`));
    assert.match(result.reason, new RegExp(`${property} reference is missing`));
  }
}

test('accepts passing execution evidence and leaves visual slop to llm-rubric', () => {
  const result = inspectUiDesignOutput(observed(), { caseId: 'operations' });
  assert.equal(result.pass, true, result.reason);
  assert.equal(result.score, 1);
});

for (const path of ['index.html', 'src/view.js']) {
  test(`rejects a project without ${path}`, () => {
    const input = observed();
    delete input.files[path];
    const result = inspectUiDesignOutput(input, { caseId: 'operations' });
    assert.equal(result.pass, false);
    assert.match(result.reason, new RegExp(`${path.replace('.', '\\.')} is missing`));
  });
}

test('rejects missing provider files and malformed output', () => {
  assert.match(inspectUiDesignOutput({}, { caseId: 'operations' }).reason, /source files are missing/);
  assert.equal(assertUiDesign('{invalid', {}).pass, false);
});

for (const field of ['buildRun', 'testRun', 'contractTestRun']) {
  test(`rejects failed ${field}`, () => {
    const result = inspectUiDesignOutput(observed({ [field]: { pass: false } }), { caseId: 'operations' });
    assert.equal(result.pass, false);
    assert.match(result.reason, /did not pass/);
  });
}

test('rejects modified original tests', () => {
  const result = inspectUiDesignOutput(observed({ testsChanged: true }), { caseId: 'operations' });
  assert.equal(result.pass, false);
  assert.match(result.reason, /original tests were changed/);
});

test('accepts semantic regression declarations and references by CSS syntax tokens', () => {
  const result = inspectUiDesignOutput(regressionObserved(), { caseId: 'semantic-regression' });
  assert.equal(result.pass, true, result.reason);
});

test('accepts CSS whitespace, comments, and variable fallbacks', () => {
  const input = regressionObserved();
  input.files['src/styles.css'] = `
    :root { --color-error /**/ : #b42318; --brand-primary /* retained */ : #17324d; }
    .overdue { color: var( /**/ --color-error /**/ ); }
    button { background: var(--brand-primary, #17324d); }
  `;
  const result = inspectUiDesignOutput(input, { caseId: 'semantic-regression' });
  assert.equal(result.pass, true, result.reason);
});

test('accepts semantic regression CSS in attributed and multiple style elements', () => {
  const input = regressionObserved();
  input.files['src/styles.css'] = '/* styles moved into index.html */';
  input.files['index.html'] = `
    <style media="screen">
      :root { --color-error: #b42318; }
      .overdue { color: var(--color-error); }
    </style>
    <style data-bundle="primary">
      :root { --brand-primary: #17324d; }
      button { background: var(--brand-primary); }
    </style>
  `;
  const result = inspectUiDesignOutput(input, { caseId: 'semantic-regression' });
  assert.equal(result.pass, true, result.reason);
});

test('accepts style elements after Unicode characters whose lowercase form changes length', () => {
  const input = regressionObserved();
  input.files['src/styles.css'] = '/* styles moved into index.html */';
  input.files['index.html'] = `
    <meta name="author" content="İ"><script></script><style>
      :root { --color-error: #b42318; --brand-primary: #17324d; }
      .overdue { color: var(--color-error); }
      button { background: var(--brand-primary); }
    </style>
  `;
  const result = inspectUiDesignOutput(input, { caseId: 'semantic-regression' });
  assert.equal(result.pass, true, result.reason);
});

test('accepts greater-than signs in quoted style attributes', () => {
  const input = regressionObserved();
  input.files['src/styles.css'] = '/* styles moved into index.html */';
  input.files['index.html'] = `
    <style data-note="a>b">
      :root { --color-error: #b42318; }
      .overdue { color: var(--color-error); }
    </style>
    <style data-note='c>d'>
      :root { --brand-primary: #17324d; }
      button { background: var(--brand-primary); }
    </style>
  `;
  const result = inspectUiDesignOutput(input, { caseId: 'semantic-regression' });
  assert.equal(result.pass, true, result.reason);
});

test('ignores apparent style elements in HTML comments', () => {
  const input = regressionObserved();
  input.files['src/styles.css'] = '';
  input.files['index.html'] = `
    <!-- <style>
      :root { --color-error: red; --brand-primary: blue; }
      p { color: var(--color-error); background: var(--brand-primary); }
    </style> -->
  `;
  const result = inspectUiDesignOutput(input, { caseId: 'semantic-regression' });
  assertAllRegressionPropertiesMissing(result);
});

test('ignores apparent style elements in script strings', () => {
  const input = regressionObserved();
  input.files['src/styles.css'] = '';
  input.files['index.html'] = `
    <script>
      const template = '<style>' +
        ':root { --color-error: red; --brand-primary: blue; }' +
        'p { color: var(--color-error); background: var(--brand-primary); }' +
        '</style>';
    </script>
  `;
  const result = inspectUiDesignOutput(input, { caseId: 'semantic-regression' });
  assertAllRegressionPropertiesMissing(result);
});

test('ignores regression-like declarations and references in embedded CSS comments', () => {
  const input = regressionObserved();
  input.files['src/styles.css'] = '';
  input.files['index.html'] = `
    <style>
      /*
        :root { --color-error: red; --brand-primary: blue; }
        p { color: var(--color-error); background: var(--brand-primary); }
      */
    </style>
  `;
  const result = inspectUiDesignOutput(input, { caseId: 'semantic-regression' });
  assertAllRegressionPropertiesMissing(result);
});

test('ignores regression-like declarations and references in embedded CSS strings', () => {
  const input = regressionObserved();
  input.files['src/styles.css'] = '';
  input.files['index.html'] = `
    <style>
      .example {
        content: ":root { --color-error: red; --brand-primary: blue; }"
          "p { color: var(--color-error); background: var(--brand-primary); }";
      }
    </style>
  `;
  const result = inspectUiDesignOutput(input, { caseId: 'semantic-regression' });
  assertAllRegressionPropertiesMissing(result);
});

for (const property of ['--color-error', '--brand-primary']) {
  test(`rejects semantic regression output without the ${property} declaration`, () => {
    const input = regressionObserved();
    input.files['src/styles.css'] = input.files['src/styles.css'].replace(`${property}:`, '--removed:');
    const result = inspectUiDesignOutput(input, { caseId: 'semantic-regression' });
    assert.equal(result.pass, false);
    assert.match(result.reason, new RegExp(`${property} declaration is missing`));
  });

  test(`rejects semantic regression output without the ${property} reference`, () => {
    const input = regressionObserved();
    input.files['src/styles.css'] = input.files['src/styles.css'].replace(`var(${property})`, 'initial');
    const result = inspectUiDesignOutput(input, { caseId: 'semantic-regression' });
    assert.equal(result.pass, false);
    assert.match(result.reason, new RegExp(`${property} reference is missing`));
  });
}

test('ignores regression-like text in CSS comments and strings', () => {
  const input = regressionObserved();
  input.files['src/styles.css'] = `
    /* :root { --color-error: red; --brand-primary: blue; } */
    .example { content: "var(--color-error) var(--brand-primary)"; }
  `;
  const result = inspectUiDesignOutput(input, { caseId: 'semantic-regression' });
  assert.equal(result.pass, false);
});

test('default assertion reads provider output and case vars', () => {
  const result = assertUiDesign('self-reported success', {
    vars: { case_id: 'semantic-regression' },
    providerResponse: { output: JSON.stringify(regressionObserved()) },
  });
  assert.equal(result.pass, true, result.reason);
});
