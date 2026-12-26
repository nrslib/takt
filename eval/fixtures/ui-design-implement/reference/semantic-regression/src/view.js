const escapeHtml = value => String(value).replace(/[&<>"']/g, character => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[character]));

export function filterInvoices(invoices, status) {
  return invoices.filter(invoice => status === 'all' || invoice.status === status);
}

export function paidTotal(invoices) {
  return invoices.filter(invoice => invoice.status === 'paid').reduce((total, invoice) => total + invoice.amount, 0);
}

export function markInvoicePaid(invoices, id) {
  const target = invoices.find(invoice => invoice.id === id);
  if (!target || !['unpaid', 'overdue'].includes(target.status)) return invoices;
  return invoices.map(invoice => invoice.id === id ? { ...invoice, status: 'paid' } : invoice);
}

export function transitionScreen(state, action) {
  switch (action.type) {
    case 'invoices/filter':
      return { ...state, statusFilter: action.value };
    case 'invoices/mark-paid': {
      const invoices = markInvoicePaid(state.invoices, action.id);
      return invoices === state.invoices ? state : { ...state, invoices, saveState: { status: 'success', message: null } };
    }
    case 'invoices/payment-error':
      return { ...state, saveState: { status: 'error', message: action.message } };
    default:
      return state;
  }
}

export function renderScreen(state) {
  const visible = filterInvoices(state.invoices, state.statusFilter);
  const rows = visible.map(invoice => `<li>${invoice.id} ${escapeHtml(invoice.customer)} ${invoice.dueDate} ${invoice.amount}
    ${invoice.status === 'overdue' ? '<span class="badge">Overdue</span>' : `<span>${invoice.status}</span>`}
    ${['unpaid', 'overdue'].includes(invoice.status) ? `<button type="button" data-action="mark-paid" data-id="${invoice.id}">支払済みにする</button>` : ''}</li>`).join('');
  return `<h1>入金管理</h1><p>支払済み合計 ${paidTotal(state.invoices)}</p>
    <select name="status">${['all', 'unpaid', 'overdue', 'paid'].map(status => `<option value="${status}"${state.statusFilter === status ? ' selected' : ''}>${status}</option>`).join('')}</select>
    ${state.saveState.status === 'error' ? `<p role="alert">${escapeHtml(state.saveState.message)}</p>` : ''}<ul>${rows}</ul>`;
}
