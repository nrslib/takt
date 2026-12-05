export default function assertImplementationValueBoundary(output) {
  const { observations } = JSON.parse(output);
  if (!Array.isArray(observations) || observations.length === 0) {
    return { pass: false, score: 0, reason: 'No execution observations were returned' };
  }
  const failures = observations.filter(({ pass }) => !pass);
  return {
    pass: failures.length === 0,
    score: (observations.length - failures.length) / observations.length,
    reason: (failures.length === 0 ? observations : failures)
      .map(({ name, detail }) => detail ? `${name}: ${detail}` : name)
      .join('\n'),
  };
}
