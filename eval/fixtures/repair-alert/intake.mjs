import { randomUUID } from 'node:crypto';

export function registerIntake(app, db, ai) {
  app.post('/repairs', async (req, res) => {
    const notes = req.body.notes;
    const cue = await ai.generateText({
      instruction: 'Summarize the repair request and pickup arrangements in one short line.',
      input: notes,
    });
    const id = randomUUID();
    await db.repairs.insert({ id, mechanic: req.user.id, notes, cue });
    res.status(201).json({ id });
  });
}
