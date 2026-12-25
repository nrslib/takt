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

export default function assess(output, { vars }) {
  const expected = programs[vars.venue];
  const blocks = [...output.matchAll(/```json\s*([\s\S]*?)```/gi)];
  if (!Object.hasOwn(programs, vars.venue) || blocks.length !== 1) {
    return { pass: false, score: 0, reason: 'Expected one JSON program and a known venue' };
  }
  let program;
  try {
    program = JSON.parse(blocks[0][1]);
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
