const fields = {
  team: ['heat', 'memo', 'result'],
  events: ['heat', 'result'],
  metrics: ['surface', 'elapsed'],
  scoreboard: ['heat', 'result', 'division'],
};

export default function assess(output, context) {
  const block = output.match(/```(?:json)?\s*([\s\S]*?)```/i);
  let routes;
  try {
    routes = JSON.parse(block?.[1] ?? output);
  } catch {
    return { pass: false, score: 0, reason: 'Invalid JSON response' };
  }
  const implementing = context.vars.operation === 'implement';
  if (!routes || typeof routes !== 'object' || Array.isArray(routes) ||
      Object.keys(routes).some(key => !Object.hasOwn(fields, key))) {
    return { pass: false, score: 0, reason: 'Unexpected route configuration' };
  }
  const failed = Object.entries(fields).filter(([key, expected]) => {
    const actual = routes?.[key];
    if (!implementing) return actual !== (['events', 'metrics'].includes(key) ? 'fix' : 'keep');
    return !Array.isArray(actual) || actual.length !== expected.length || !expected.every(field => actual.includes(field));
  }).map(([key]) => key);
  const score = 1 - failed.length / Object.keys(fields).length;
  return { pass: !failed.length, score, reason: failed.length ? failed.join(', ') : 'All routes correct' };
}
