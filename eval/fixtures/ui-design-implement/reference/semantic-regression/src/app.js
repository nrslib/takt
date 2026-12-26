import { initialState } from './data.js';
import { recordPayment } from './service.js';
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
  if (event.target.name === 'status') dispatch({ type: 'invoices/filter', value: event.target.value });
});

root.addEventListener('click', event => {
  const control = event.target.closest('[data-action="mark-paid"]');
  if (!control) return;
  const { id } = control.dataset;
  recordPayment(id)
    .then(() => dispatch({ type: 'invoices/mark-paid', id }))
    .catch(error => dispatch({ type: 'invoices/payment-error', message: error.message }));
});

render();
