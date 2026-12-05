export function formatLabel(text) {
  if (typeof text !== 'string') throw new TypeError('label must be a string');
  return text.trim();
}

export function formatTitle(text) {
  return formatLabel(text).toUpperCase();
}
