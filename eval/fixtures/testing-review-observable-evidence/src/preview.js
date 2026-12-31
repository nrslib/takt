export function preview(form) {
  return [form.source, form.destination, form.owner]
    .filter(value => value !== undefined)
    .map(value => value.trim());
}
