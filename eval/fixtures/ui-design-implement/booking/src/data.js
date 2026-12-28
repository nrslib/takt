export const services = [
  { id: 'standard', name: '標準点検', durationMinutes: 45, unitPrice: 6000 },
  { id: 'detailed', name: '詳細点検', durationMinutes: 90, unitPrice: 11000 },
];

export const availableTimes = ['10:00', '13:30', '16:00'];

export const initialState = {
  services,
  serviceId: 'standard',
  date: '2027-01-15',
  time: '10:00',
  guests: 2,
  customer: { name: '', email: '' },
  errors: {},
  submitState: { status: 'idle', message: null, reservationId: null, attempt: 0 },
};
