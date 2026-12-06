import { createRenderer } from './renderer.mjs';

export function openBoard({ getSettings, paint }) {
  const renderer = createRenderer({ getSettings, paint });
  const rows = new Map();

  return {
    show(id, text) {
      rows.set(id, text);
      renderer.render('board', id, text);
    },
    receipt(id, text) {
      renderer.render('receipt', id, text);
    },
    settingsChanged() {
      for (const [id, text] of rows) {
        renderer.render('board', id, text);
      }
    },
  };
}
