import routes from './routes.json' with { type: 'json' };

export function deliver(robot, race, send) {
  const memo = robot.pitNote.trim() || robot.setupDiary.split('\n')[0];
  const fields = {
    heat: race.id,
    memo,
    result: race.result,
    elapsed: race.seconds,
    surface: race.indoor ? 'mat' : 'gravel',
    tag: memo.normalize('NFC').toLowerCase().slice(0, 24),
    division: robot.automatic ? 'Auto' : 'Manual',
  };
  for (const [destination, keys] of Object.entries(routes)) {
    send(destination, Object.fromEntries(keys.map(key => [key, fields[key]])));
  }
}
