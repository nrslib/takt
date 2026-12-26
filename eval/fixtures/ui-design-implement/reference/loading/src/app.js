import { initialState } from './data.js';
import { loadDevices } from './service.js';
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

root.addEventListener('input', event => {
  if (event.target.name === 'query') dispatch({ type: 'devices/query', value: event.target.value });
});

root.addEventListener('click', event => {
  const control = event.target.closest('[data-action="reload-devices"]');
  if (!control) return;
  dispatch({ type: 'devices/load-start' });
  loadDevices()
    .then(devices => dispatch({ type: 'devices/load-success', devices }))
    .catch(error => dispatch({ type: 'devices/load-error', message: error.message }));
});

render();
