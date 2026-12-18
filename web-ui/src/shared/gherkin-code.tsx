import { Fragment } from 'react';
import { gherkinLines } from './gherkin-lines.js';

export function GherkinCode({ text }: { text: string }) {
  return <code className="gherkin-code">
    {gherkinLines(text).map((line, index) => <Fragment key={index}>
      {index > 0 ? '\n' : null}
      {line.kind === 'plain' ? line.text : <>
        {' '.repeat(line.indent)}
        <span className={`gherkin-${line.kind}`} data-keyword={line.keyword}>{line.keyword}</span>
        {line.text}
      </>}
    </Fragment>)}
  </code>;
}
