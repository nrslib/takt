export function renderSummaryMedia(container, media) {
  container.replaceChildren();
  if (media === undefined) return;
  for (const [index, screenshot] of media.screenshots.entries()) {
    const canvas = document.createElement('canvas');
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', 'Screenshot ' + (index + 1));
    canvas.hidden = true;
    container.append(canvas);
    const png = Uint8Array.from(atob(screenshot), (character) => character.charCodeAt(0));
    void createImageBitmap(new Blob([png], { type: 'image/png' })).then((bitmap) => {
      try {
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        canvas.getContext('2d')?.drawImage(bitmap, 0, 0);
        canvas.hidden = false;
      } finally {
        bitmap.close();
      }
    }, () => canvas.remove());
  }
  for (const [kind, recording] of Object.entries(media.recordings)) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = kind.toUpperCase() + ' recording';
    button.addEventListener('click', () => {
      const url = URL.createObjectURL(new Blob([recording], { type: 'application/x-asciicast' }));
      const download = document.createElement('a');
      download.href = url;
      download.download = kind + '.cast';
      download.click();
      setTimeout(() => URL.revokeObjectURL(url), 0);
    });
    container.append(button);
  }
}
