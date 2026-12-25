import settings from './alert.json' with { type: 'json' };

export function registerDispatch(app, db, push) {
  app.post('/repairs/:id/remind', async (req, res) => {
    const job = await db.repairs.findOne({ id: req.params.id, mechanic: req.user.id });
    if (!job) return res.sendStatus(404);
    await push(job.mechanic, {
      line: job[settings.line].replace(/\s+/g, ' ').trim().slice(0, 64),
      channel: settings.channel,
    });
    res.sendStatus(204);
  });
}
