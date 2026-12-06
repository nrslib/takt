export function createRenderer({ getSettings, paint }) {
  return {
    render(surface, id, text) {
      const { palette = 'neutral', fontSize = 14 } = getSettings();
      paint({ surface, id, text, palette, fontSize });
    },
  };
}
