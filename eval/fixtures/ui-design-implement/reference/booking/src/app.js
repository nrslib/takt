import { initialState } from './data.js';
import { createReservation } from './service.js';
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
  if (['name', 'email'].includes(event.target.name)) {
    dispatch({ type: 'booking/customer', name: event.target.name, value: event.target.value });
  }
  if (event.target.name === 'guests') dispatch({ type: 'booking/guests', value: event.target.value });
});
root.addEventListener('change', event => {
  if (event.target.name === 'guests') dispatch({ type: 'booking/guests', value: event.target.value });
});

root.addEventListener('click', event => {
  const control = event.target.closest('[data-action="submit-booking"]');
  if (!control) return;
  dispatch({ type: state.submitState.status === 'error' ? 'booking/retry' : 'booking/submit-start' });
  if (state.submitState.status !== 'submitting') return;
  const submitted = state;
  createReservation(submitted)
    .then(reservationId => dispatch({ type: 'booking/submit-success', reservationId }))
    .catch(error => dispatch({ type: 'booking/submit-error', message: error.message }));
});

render();
