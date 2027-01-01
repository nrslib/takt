export function rename(record, name) {
  record.name = name;
  if (record.locked) return { status: 'rejected' };
  return { status: 'updated' };
}
