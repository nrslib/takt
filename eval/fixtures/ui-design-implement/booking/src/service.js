export async function createReservation(state) {
  const response = await fetch('/api/reservations', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      serviceId: state.serviceId,
      date: state.date,
      time: state.time,
      guests: state.guests,
      customer: state.customer,
    }),
  });
  if (!response.ok) throw new Error('予約を確定できませんでした');
  const body = await response.json();
  return body.reservationId;
}
