export async function loadDevices() {
  const response = await fetch('/api/devices');
  if (!response.ok) throw new Error('端末を取得できませんでした');
  const body = await response.json();
  return body.devices;
}
