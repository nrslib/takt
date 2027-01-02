export const invoices = [
  { id: 'INV-2001', customer: '北陸商店', dueDate: '2026-12-20', amount: 48000, status: 'overdue' },
  { id: 'INV-2002', customer: '青空設計', dueDate: '2027-01-10', amount: 72000, status: 'unpaid' },
  { id: 'INV-2003', customer: '東都印刷', dueDate: '2026-12-15', amount: 35000, status: 'paid' },
];

export const initialState = {
  invoices,
  statusFilter: 'all',
  saveState: { status: 'idle', message: null },
};
