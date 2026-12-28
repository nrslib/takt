const escapeHtml = value => String(value).replace(/[&<>"']/g, character => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[character]));

export function filterDevices(devices, query) {
  const normalized = query.trim().toLocaleLowerCase();
  return devices.filter(device => !normalized || `${device.name} ${device.assignee}`.toLocaleLowerCase().includes(normalized));
}

export function transitionScreen(state, action) {
  switch (action.type) {
    case 'devices/query':
      return { ...state, query: action.value };
    case 'devices/load-start':
      return { ...state, loadState: { status: 'loading', message: null } };
    case 'devices/load-success':
      return { ...state, devices: action.devices, loadState: { status: 'ready', message: null } };
    case 'devices/load-error':
      return { ...state, loadState: { status: 'error', message: action.message } };
    default:
      return state;
  }
}

export function renderScreen(state) {
  const visible = filterDevices(state.devices, state.query);
  const feedback = state.loadState.status === 'loading' ? '<p role="status">読み込み中</p>'
    : state.loadState.status === 'error' ? `<p role="alert">${escapeHtml(state.loadState.message)}</p>` : '';
  const rows = visible.map(device => `<li>${escapeHtml(device.id)} ${escapeHtml(device.name)} ${escapeHtml(device.kind)} ${escapeHtml(device.assignee)} ${escapeHtml(device.lastCheckedAt)}</li>`).join('');
  return `<header><h1>端末カタログ</h1></header>
    <input name="query" value="${escapeHtml(state.query)}" aria-label="端末を検索">
    <button type="button" data-action="reload-devices">${state.loadState.status === 'error' ? '再試行' : '再読み込み'}</button>${feedback}
    ${state.loadState.status === 'ready' && visible.length === 0 ? '<p>端末が見つかりません</p>' : ''}
    <ul>${state.loadState.status === 'ready' ? rows : ''}</ul>`;
}
