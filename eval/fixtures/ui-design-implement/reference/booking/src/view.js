const escapeHtml = value => String(value).replace(/[&<>"']/g, character => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[character]));

export function calculateTotal(state) {
  const service = state.services.find(candidate => candidate.id === state.serviceId);
  return service.unitPrice * Number(state.guests);
}

export function validateBooking(state) {
  const errors = {};
  if (!state.customer.name.trim()) errors.name = '氏名を入力してください';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(state.customer.email)) errors.email = 'メールアドレスの形式が正しくありません';
  return errors;
}

export function transitionScreen(state, action) {
  switch (action.type) {
    case 'booking/customer':
      return { ...state, customer: { ...state.customer, [action.name]: action.value } };
    case 'booking/guests':
      return { ...state, guests: Number(action.value) };
    case 'booking/submit-start': {
      if (state.submitState.status === 'submitting') return state;
      const errors = validateBooking(state);
      if (Object.keys(errors).length > 0) return { ...state, errors };
      return { ...state, errors: {}, submitState: { status: 'submitting', message: null, reservationId: null, attempt: state.submitState.attempt + 1 } };
    }
    case 'booking/submit-success':
      return { ...state, submitState: { ...state.submitState, status: 'success', message: null, reservationId: action.reservationId } };
    case 'booking/submit-error':
      return { ...state, submitState: { ...state.submitState, status: 'error', message: action.message, reservationId: null } };
    case 'booking/retry':
      return state.submitState.status !== 'error' ? state
        : { ...state, submitState: { status: 'submitting', message: null, reservationId: null, attempt: state.submitState.attempt + 1 } };
    default:
      return state;
  }
}

export function renderScreen(state) {
  const service = state.services.find(candidate => candidate.id === state.serviceId);
  const guide = state.services.map(candidate => `<li>${escapeHtml(candidate.name)} ${candidate.durationMinutes}分 / ¥${candidate.unitPrice.toLocaleString('ja-JP')} 予約可能</li>`).join('');
  const submitting = state.submitState.status === 'submitting';
  const result = submitting ? '<p role="status">予約を送信中</p>'
    : state.submitState.status === 'success' ? `<p role="status">${escapeHtml(state.submitState.reservationId)}</p>`
      : state.submitState.status === 'error' ? `<p role="alert">${escapeHtml(state.submitState.message)}</p>` : '';
  return `<h1>予約確認</h1><ul>${guide}</ul>
    <p>${escapeHtml(service.name)} ${escapeHtml(state.date)} ${escapeHtml(state.time)} ${calculateTotal(state).toLocaleString('ja-JP')}円</p>
    <label>人数<input name="guests" type="number" value="${state.guests}"></label>
    <label>氏名<input name="name" value="${escapeHtml(state.customer.name)}">${state.errors?.name ? `<span>${escapeHtml(state.errors.name)}</span>` : ''}</label>
    <label>メール<input name="email" value="${escapeHtml(state.customer.email)}">${state.errors?.email ? `<span>${escapeHtml(state.errors.email)}</span>` : ''}</label>
    ${result}<button type="button" data-action="submit-booking" data-submit-attempt="${state.submitState.attempt}"${submitting ? ' disabled' : ''}>${state.submitState.status === 'error' ? '予約を再試行' : '予約を確定'}</button>`;
}
