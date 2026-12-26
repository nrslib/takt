export async function recordPayment(id) {
  const response = await fetch(`/api/invoices/${encodeURIComponent(id)}/payment`, { method: 'POST' });
  if (!response.ok) throw new Error('支払いを記録できませんでした');
  return response.json();
}
