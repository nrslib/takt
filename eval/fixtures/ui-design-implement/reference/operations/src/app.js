import { initialState } from './data.js';
import { loadIncidents } from './service.js';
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

function updateFilter(event) {
  if (!['query', 'service', 'status'].includes(event.target.name)) return;
  dispatch({ type: 'filters/update', name: event.target.name, value: event.target.value });
}

root.addEventListener('input', updateFilter);
root.addEventListener('change', updateFilter);
root.addEventListener('click', event => {
  const control = event.target.closest('[data-action]');
  if (!control) return;
  const { action, id } = control.dataset;
  if (action === 'select-incident') dispatch({ type: 'incident/select', id });
  if (action === 'acknowledge-incident') dispatch({ type: 'incident/acknowledge', id });
  if (action === 'reload-incidents') {
    dispatch({ type: 'load/start' });
    loadIncidents()
      .then(incidents => dispatch({ type: 'load/success', incidents }))
      .catch(error => dispatch({ type: 'load/error', message: error.message }));
  }
});

render();
