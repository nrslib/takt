export function recordAction(history, label) {
  history.push({ text: label, kind: 'action' });
}

export function recordNote(history, text) {
  history.push({ text, kind: 'note' });
}

export function save(history) {
  return JSON.stringify(history);
}

export function open(saved) {
  return JSON.parse(saved).map(entry => ({
    text: entry.text,
    badge: entry.kind === 'action' ? '操作' : '',
  }));
}
