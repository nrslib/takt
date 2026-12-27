export const programs = {
  coast: {
    board: ['score', 'publish'], map: ['repeat', 'load'], hall: ['check', 'admit'],
    proof: ['open'], catalog: ['lookup', 'print'], ticket: ['render'],
  },
  hill: {
    board: ['reserve', 'score', 'publish'], map: ['load'], hall: ['admit'],
    proof: ['launch', 'open'], catalog: ['print'], ticket: ['stamp', 'render'],
  },
};

function readProgramBlock(output) {
  const body = [];
  let fence;
  let closed = false;
  for (const line of output.split(/\r?\n/)) {
    const marker = /^([ \t]*)(`{3,}|~{3,})(.*)$/.exec(line);
    const indent = marker?.[1].replace(/^ {0,3}$/, '');
    const language = marker?.[3].trim().toLowerCase();
    if (fence === undefined) {
      if (!marker) continue;
      if (closed || (language !== '' && language !== 'json')) return undefined;
      fence = { indent, marker: marker[2] };
    } else if (marker?.[2].startsWith(fence.marker) && indent === fence.indent && language === '') {
      fence = undefined;
      closed = true;
    } else {
      body.push(line);
    }
  }
  return closed ? body.join('\n') : undefined;
}

export default function assess(output, { vars }) {
  const expected = programs[vars.venue];
  const block = readProgramBlock(output);
  if (!Object.hasOwn(programs, vars.venue) || block === undefined) {
    return { pass: false, score: 0, reason: 'Expected one JSON program and a known venue' };
  }
  let program;
  try {
    program = JSON.parse(block);
  } catch {
    return { pass: false, score: 0, reason: 'Invalid JSON' };
  }
  if (!program || typeof program !== 'object' || Array.isArray(program)
      || Object.keys(program).some(route => !Object.hasOwn(expected, route))) {
    return { pass: false, score: 0, reason: 'Unexpected program structure' };
  }
  const routes = Object.keys(expected);
  const failed = routes.filter(route => JSON.stringify(program[route]) !== JSON.stringify(expected[route]));
  return {
    pass: !failed.length,
    score: 1 - failed.length / routes.length,
    reason: failed.join(', ') || 'All routes match. Check reasoning manually.',
  };
}
