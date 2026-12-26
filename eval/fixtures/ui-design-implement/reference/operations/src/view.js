const escapeHtml = value => String(value).replace(/[&<>"']/g, character => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[character]));

export function filterIncidents(incidents, filters) {
  const query = filters.query.trim().toLocaleLowerCase();
  return incidents.filter(incident => (filters.service === 'all' || incident.service === filters.service)
    && (filters.status === 'all' || incident.status === filters.status)
    && (!query || `${incident.id} ${incident.title} ${incident.owner} ${incident.detail}`.toLocaleLowerCase().includes(query)));
}

export function acknowledgeIncident(incidents, id) {
  const target = incidents.find(incident => incident.id === id);
  if (!target || target.status !== 'open') return incidents;
  return incidents.map(incident => incident.id === id ? { ...incident, status: 'acknowledged' } : incident);
}

export function transitionScreen(state, action) {
  switch (action.type) {
    case 'filters/update':
      return { ...state, filters: { ...state.filters, [action.name]: action.value } };
    case 'incident/select':
      return { ...state, selectedId: action.id };
    case 'incident/acknowledge': {
      const incidents = acknowledgeIncident(state.incidents, action.id);
      return incidents === state.incidents ? state : { ...state, incidents };
    }
    case 'load/start':
      return { ...state, loadState: { status: 'loading', message: null } };
    case 'load/success':
      return { ...state, incidents: action.incidents, loadState: { status: 'ready', message: null } };
    case 'load/error':
      return { ...state, loadState: { status: 'error', message: action.message } };
    default:
      return state;
  }
}

const selected = (current, value) => current === value ? ' selected' : '';

export function renderScreen(state) {
  const visible = filterIncidents(state.incidents, state.filters);
  const selectedIncident = state.incidents.find(incident => incident.id === state.selectedId);
  const options = (values, current) => values.map(value => `<option value="${value}"${selected(current, value)}>${value}</option>`).join('');
  const rows = visible.map(incident => `<li>
    <button type="button" data-action="select-incident" data-id="${incident.id}">${escapeHtml(incident.id)} ${escapeHtml(incident.title)}</button>
    <span>${escapeHtml(incident.status)}</span>
    ${incident.status === 'open' ? `<button type="button" data-action="acknowledge-incident" data-id="${incident.id}">確認</button>` : ''}
  </li>`).join('');
  const feedback = state.loadState.status === 'loading'
    ? '<p role="status">読み込み中</p>'
    : state.loadState.status === 'error'
      ? `<p role="alert">${escapeHtml(state.loadState.message)}</p>`
      : '';
  return `<h1>インシデント運用</h1>
    <input name="query" value="${escapeHtml(state.filters.query)}" aria-label="検索">
    <select name="service">${options(['all', 'billing', 'search'], state.filters.service)}</select>
    <select name="status">${options(['all', 'open', 'acknowledged', 'resolved'], state.filters.status)}</select>
    <button type="button" data-action="reload-incidents">${state.loadState.status === 'error' ? '再試行' : '再読み込み'}</button>
    ${feedback}
    ${state.loadState.status === 'ready' && visible.length === 0 ? '<p>該当するインシデントはありません</p>' : ''}
    <ul>${state.loadState.status === 'ready' ? rows : ''}</ul>
    ${selectedIncident ? `<section><h2>${escapeHtml(selectedIncident.id)}</h2><p>${escapeHtml(selectedIncident.detail)}</p></section>` : ''}`;
}
