const escapeHtml = value => String(value).replace(/[&<>"']/g, character => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[character]));

export function updateSetting(state, name, value) {
  return { ...state, settings: { ...state.settings, [name]: value } };
}

export function isDirty(state) {
  return Object.keys(state.settings).some(name => state.settings[name] !== state.savedSettings[name]);
}

export function transitionScreen(state, action) {
  switch (action.type) {
    case 'settings/update':
      return updateSetting(state, action.name, action.value);
    case 'settings/save-start':
      return !isDirty(state) || state.saveState.status === 'saving' ? state
        : { ...state, saveState: { status: 'saving', message: null } };
    case 'settings/save-success':
      return { ...state, savedSettings: state.settings, saveState: { status: 'success', message: null } };
    case 'settings/save-error':
      return { ...state, saveState: { status: 'error', message: action.message } };
    default:
      return state;
  }
}

const selected = (current, value) => current === value ? ' selected' : '';

export function renderScreen(state) {
  const checkboxes = [
    ['emailNotifications', 'メール通知'],
    ['pushNotifications', 'プッシュ通知'],
    ['weeklyDigest', '週次ダイジェスト'],
  ].map(([name, label]) => `<label><input type="checkbox" name="${name}"${state.settings[name] ? ' checked' : ''}>${label}</label>`).join('');
  const options = (values, current) => values.map(value => `<option value="${value}"${selected(current, value)}>${value}</option>`).join('');
  const saving = state.saveState.status === 'saving';
  const feedback = saving ? '<p role="status">保存中</p>'
    : state.saveState.status === 'error' ? `<p role="alert">${escapeHtml(state.saveState.message)}</p>` : '';
  return `<h1>ワークスペース設定</h1>${checkboxes}
    <select name="defaultRole">${options(['viewer', 'member', 'admin'], state.settings.defaultRole)}</select>
    <select name="notificationChannel">${options(['general', 'operations', 'releases'], state.settings.notificationChannel)}</select>
    ${feedback}<button type="button" data-action="save-settings"${!isDirty(state) || saving ? ' disabled' : ''}>設定を保存</button>`;
}
