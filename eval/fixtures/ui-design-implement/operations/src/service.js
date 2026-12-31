export async function loadIncidents() {
  const response = await fetch('/api/incidents');
  if (!response.ok) throw new Error('インシデントを取得できませんでした');
  const body = await response.json();
  return body.incidents;
}
