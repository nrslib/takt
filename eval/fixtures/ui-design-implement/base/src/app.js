import { initialState } from './data.js';
import { renderScreen } from './view.js';

const root = document.querySelector('#app');
let state = initialState;

function render() {
  root.innerHTML = renderScreen(state);
}

render();
