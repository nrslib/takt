import { initialState } from './data.js';
import { saveSettings } from './service.js';
import { renderScreen, transitionScreen } from './view.js';

const root = document.querySelector('#app');
let state = initialState;

function render() {
  root.innerHTML = renderScreen(state);
}

function dispatch(action) {
  state = transitionScreen(state, action);
  render();
}

root.addEventListener('change', event => {
  const { name, value, checked, type } = event.target;
  if (!name) return;
  dispatch({ type: 'settings/update', name, value: type === 'checkbox' ? checked : value });
});

root.addEventListener('click', event => {
  const control = event.target.closest('[data-action="save-settings"]');
  if (!control) return;
  dispatch({ type: 'settings/save-start' });
  if (state.saveState.status !== 'saving') return;
  const settings = state.settings;
  saveSettings(settings)
    .then(() => dispatch({ type: 'settings/save-success' }))
    .catch(error => dispatch({ type: 'settings/save-error', message: error.message }));
});

render();
