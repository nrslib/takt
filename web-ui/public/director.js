import { getDirectorOperation, getDirectorState, getDirectorLog, getDirectorWorkers, getSession, sendDirectorCommand } from './api.js';
import { byId, showAgentDetail, showAgentTree, showBoard, showChat, showInquiries, showProposal, showAgentLog, workerStatus } from './director-view.js';

const DIRECTOR = 'director';
const UPDATE_MS = 4_000;
const OPERATION_CONFIRMATION_MS = 60_000;
const initialInventory = { managers: [], goals: [], inquiries: [], running: false, incomplete: false };

let surface = 'conversation';
let target = DIRECTOR;
let goal = null;
let inventory = initialInventory;
let page = null;
let before = null;
let request = null;
let nextUpdate;
let session;
let inventoryKey = '';
let historyKey = '';
let proposalKey = '';
let inquiryKey = '';
let selectedAgent = DIRECTOR;
let selectedTask = null;
let workers = [];
let agentKey = '';
let agentLogKey = null;
const filters = { manager: '', repository: '' };
const drafts = new Map();
const sends = new Set();
const proposalSends = new Map();

const control = byId('message');
const sendButton = byId('send');
const conversationTitle = byId('conversation-title');
const navButtons = Array.from(document.querySelectorAll('[data-surface]'));
const draftKey = () => JSON.stringify([target, goal?.id]);
const proposalRequestKey = (destination, revision) => JSON.stringify([destination, revision]);
const chatOpen = () => surface === 'conversation' || surface === 'board' && goal !== null;
const conversationName = () => target === DIRECTOR ? 'Director' : inventory.managers.find(({ id }) => id === target)?.name ?? 'Manager';

function showConnection(message, retry = false) {
  byId('connection-feedback').hidden = message === '';
  byId('connection-status').textContent = message;
  byId('refresh').hidden = !retry;
}

function updateComposer() {
  const available = page !== null && !page.incomplete && (goal === null || inventory.goals.some(({ id }) => id === goal.id));
  sendButton.disabled = !available || sends.has(draftKey()) || control.value.trim() === '';
}

function showConversation() {
  conversationTitle.textContent = `${conversationName()}との会話`;
  byId('goal-chat-tools').hidden = goal === null;
  byId('close-goal').hidden = surface !== 'board';
  byId('goal-manager').setAttribute('aria-pressed', String(target !== DIRECTOR));
  byId('goal-director').setAttribute('aria-pressed', String(target === DIRECTOR));
  byId('goal-description').textContent = goal === null ? '' : [goal.objective, goal.repository, goal.goalId].join(' · ');
  const reference = byId('goal-reference');
  reference.hidden = goal === null;
  reference.textContent = goal?.objective ?? '';
  control.value = drafts.get(draftKey()) ?? '';
  updateComposer();
}

function render() {
  byId('surface').dataset.view = surface;
  for (const name of ['board', 'agents', 'inbox']) byId(name).hidden = surface !== name;
  byId('conversation').hidden = !chatOpen();
  for (const item of navButtons) {
    if (item.dataset.surface === surface && (surface !== 'conversation' || target === DIRECTOR)) item.setAttribute('aria-current', 'page');
    else item.removeAttribute('aria-current');
  }
}

function hideHistory() {
  before = null;
  page = null;
  historyKey = '';
  proposalKey = '';
  byId('turn-status').textContent = '';
  byId('send-status').textContent = '';
  showChat(null, conversationName(), false);
  showProposal(null, submitProposal);
}

function navigate(next, { destination = DIRECTOR, selectedGoal = null, returnTo } = {}) {
  surface = next;
  agentLogKey = null;
  showAgentLog(null);
  target = destination;
  goal = selectedGoal;
  inventoryKey = '';
  hideHistory();
  if (chatOpen()) showConversation();
  render();
  paintInventory(inventory);
  if (returnTo !== undefined) returnTo.focus({ preventScroll: true });
  else (chatOpen() ? conversationTitle : byId(`${next}-title`)).focus({ preventScroll: true });
  refresh();
}

function openGoal(selected) {
  byId('goal-details').open = false;
  navigate('board', { destination: selected.managerId, selectedGoal: selected });
}

function changeHistory(cursor) {
  before = cursor;
  refresh();
}

function paintInventory(next) {
  inventory = next;
  if (!next.managers.some(({ id }) => id === filters.manager)) filters.manager = '';
  const repositoryOptions = next.managers.find(({ id }) => id === filters.manager)?.repositories;
  if (!repositoryOptions?.some(({ id }) => id === filters.repository)) filters.repository = '';
  const count = byId('inquiry-count');
  count.hidden = next.inquiries.length === 0;
  count.textContent = String(next.inquiries.length);
  const key = JSON.stringify([surface, next.managers, next.goals, filters, goal?.id]);
  if (inventoryKey !== key) {
    inventoryKey = key;
    if (surface === 'board') showBoard(next, filters, goal?.id, openGoal);
  }
  if (surface === 'inbox') {
    const key = JSON.stringify(next.inquiries);
    if (inquiryKey !== key) {
      inquiryKey = key;
      showInquiries(next.inquiries, answerInquiry, recheckInquiry);
    }
  }
}

function paintHistory(next) {
  page = next;
  const key = JSON.stringify([target, before, page.messages, page.next]);
  if (key !== historyKey) {
    historyKey = key;
    showChat(page, conversationName(), before !== null);
  }
  byId('turn-status').textContent = page.running ? '応答中' : '';
  paintProposal();
  updateComposer();
}

function paintProposal() {
  const destination = target;
  const proposal = page?.proposal ?? null;
  const submission = proposal === null ? undefined : proposalSends.get(proposalRequestKey(destination, proposal.revision));
  const recheck = submission?.receipt === undefined ? undefined : () => recheckProposal(destination, proposal);
  const plan = JSON.stringify([destination, proposal, submission !== undefined, recheck !== undefined]);
  if (proposalKey !== plan) {
    proposalKey = plan;
    showProposal(proposal, submitProposal, submission !== undefined, recheck);
    if (submission !== undefined) byId('send-status').textContent = submission.message;
  }
}

function currentAgent() {
  if (selectedAgent === DIRECTOR) {
    return { name: 'Director', description: inventory.running ? 'Director · 応答中' : 'Director · 待機中' };
  }
  const worker = workers.find(({ name }) => `worker:${name}` === selectedAgent);
  if (worker !== undefined) {
    const type = worker.kind === 'builtin' ? 'ローカル（builtin）' : 'リモート';
    const status = workerStatus(worker);
    return { name: worker.name, description: [type, 'Worker', status].join(' · '), tasks: worker.tasks };
  }
  const manager = inventory.managers.find(({ id }) => id === selectedAgent);
  if (manager === undefined) return null;
  const status = workers.some(({ tasks }) => tasks.some((task) => task.managerId === manager.id && task.status === 'running'))
    ? '担当タスクを実行中' : undefined;
  return { name: manager.name, description: ['Manager', status, ...manager.repositories.map(({ name }) => name)].filter(Boolean).join(' · ') };
}

function paintAgents() {
  let agent = currentAgent();
  if (agent === null) {
    selectedAgent = DIRECTOR;
    agent = currentAgent();
  }
  if (!agent.tasks?.some(({ id }) => id === selectedTask)) selectedTask = agent.tasks?.[0]?.id ?? null;
  const key = JSON.stringify([inventory.running, inventory.managers, workers, selectedAgent, selectedTask]);
  if (agentKey !== key) {
    agentKey = key;
    showAgentTree(inventory, workers, selectedAgent, selectAgent);
    showAgentDetail(agent, selectedTask, selectTask);
  }
  const subject = agent.tasks === undefined ? { agent: selectedAgent }
    : selectedTask === null ? null : { task: selectedTask };
  const logKey = JSON.stringify([selectedAgent, subject]);
  if (logKey !== agentLogKey) {
    agentLogKey = logKey;
    showAgentLog({ status: subject === null ? 'unassigned' : 'loading' });
  }
  return { subject, logKey };
}

function selectAgent(id) {
  selectedAgent = id;
  selectedTask = null;
  paintAgents();
  refresh();
}

function selectTask(id) {
  selectedTask = id;
  paintAgents();
  refresh();
}

async function poll(controller) {
  const { signal } = controller;
  const destination = chatOpen() ? target : null;
  try {
    session ??= getSession().catch((error) => { session = undefined; throw error; });
    await session;
    if (signal.aborted) return;
    const state = await getDirectorState(destination, before, signal);
    if (signal.aborted) return;
    paintInventory(state.inventory);
    if (state.conversation !== undefined) paintHistory(state.conversation);
    showConnection(state.inventory.incomplete || state.conversation?.incomplete ? '一部のデータを読み込めませんでした。' : '');
    if (surface === 'agents') {
      const result = await getDirectorWorkers(signal);
      if (signal.aborted) return;
      workers = result.workers;
      const { subject, logKey } = paintAgents();
      if (subject !== null) {
        const log = await getDirectorLog(subject, signal);
        if (!signal.aborted && logKey === agentLogKey) showAgentLog(log);
      }
    }
  } catch (error) {
    if (!signal.aborted) {
      if (surface === 'agents') showAgentLog({ status: 'unavailable' });
      showConnection(error.message, true);
      sendButton.disabled = true;
    }
  } finally {
    if (!signal.aborted) nextUpdate = setTimeout(refresh, UPDATE_MS);
  }
}

function refresh() {
  clearTimeout(nextUpdate);
  request?.abort();
  request = new AbortController();
  void poll(request);
}

async function sendMessage(event) {
  event.preventDefault();
  const draft = control.value;
  const text = draft.trim();
  const key = draftKey();
  if (!chatOpen() || sendButton.disabled || sends.has(key) || text === '') return;
  const command = { kind: 'message', target, goal: goal?.id, text };
  sends.add(key);
  updateComposer();
  const status = byId('send-status');
  status.textContent = '送信中';
  try {
    await sendDirectorCommand(command);
    if (drafts.get(key) === draft) drafts.delete(key);
    if (key === draftKey() && chatOpen()) {
      control.value = drafts.get(key) ?? '';
      status.textContent = '';
      before = null;
    }
    refresh();
  } catch (error) {
    if (key === draftKey() && chatOpen()) status.textContent = error.message;
  } finally {
    sends.delete(key);
    updateComposer();
  }
}

function waitForOperationCheck(signal) {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, UPDATE_MS);
    signal.addEventListener('abort', finish, { once: true });
  });
}

async function submitAndCheck(command, report) {
  return checkOperation(await sendDirectorCommand(command), report);
}

async function checkOperation(receipt, report, immediately = false) {
  report('処理結果を確認しています。');
  const confirmation = new AbortController();
  const { signal } = confirmation;
  const timeout = setTimeout(() => confirmation.abort(), OPERATION_CONFIRMATION_MS);
  try {
    while (!signal.aborted) {
      if (!immediately) await waitForOperationCheck(signal);
      immediately = false;
      if (signal.aborted) break;
      let result;
      try { result = await getDirectorOperation(receipt, signal); }
      catch (error) {
        if (signal.aborted) break;
        if (error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429) {
          return { status: 'unconfirmed', message: `処理結果を確認できませんでした。 ${error.message}`, receipt };
        }
        report('処理結果を取得できません。確認を続けています。');
        continue;
      }
      if (signal.aborted) break;
      if (result.status === 'unconfirmed') return { ...result, receipt };
      if (result.status === 'failed' || result.status === 'saved' || result.status === 'completed') return result;
      report('処理結果を確認しています。');
    }
    return { status: 'unconfirmed', message: '制限時間内に処理結果を確認できませんでした。', receipt };
  } finally {
    clearTimeout(timeout);
  }
}

async function submitProposal(proposal, approve) {
  const destination = target;
  if (!chatOpen() || page?.proposal?.revision !== proposal.revision || proposalSends.has(proposalRequestKey(destination, proposal.revision))) return;
  const command = { kind: 'proposal', target: destination, revision: proposal.revision, approve };
  await settleProposal(destination, proposal.revision, (report) => submitAndCheck(command, report));
}

async function recheckProposal(destination, proposal) {
  const receipt = proposalSends.get(proposalRequestKey(destination, proposal.revision))?.receipt;
  if (receipt === undefined) return;
  await settleProposal(destination, proposal.revision, (report) => checkOperation(receipt, report, true), receipt);
}

async function settleProposal(destination, revision, run, previousReceipt) {
  const key = proposalRequestKey(destination, revision);
  const submission = { message: previousReceipt === undefined ? '送信中' : '処理結果を確認しています。', receipt: undefined };
  proposalSends.set(key, submission);
  paintProposal();
  const showStatus = (message) => {
    submission.message = message;
    if (target === destination && chatOpen()) byId('send-status').textContent = message;
  };
  try {
    const result = await run(showStatus);
    if (result.status === 'unconfirmed') submission.receipt = result.receipt;
    showStatus(result.message || (result.status === 'failed' ? '処理に失敗しました。' : '完了しました。'));
    if ((result.status === 'completed' || result.status === 'saved') && target === destination && page?.proposal?.revision === revision) {
      page = { ...page, proposal: null };
    }
    refresh();
  } catch (error) {
    submission.receipt = previousReceipt;
    showStatus(error.message);
  } finally {
    if (submission.receipt === undefined) proposalSends.delete(key);
    if (chatOpen()) paintProposal();
  }
}

async function answerInquiry(inquiry, text, report, showStatus) {
  if (surface !== 'inbox' || !inventory.inquiries.some(({ id }) => id === inquiry)) throw new Error('問い合わせを確認できません。');
  const result = await submitAndCheck({ kind: 'inquiry', inquiry, text, report }, showStatus);
  refresh();
  return result;
}

async function recheckInquiry(receipt, showStatus) {
  const result = await checkOperation(receipt, showStatus, true);
  refresh();
  return result;
}

for (const item of navButtons) item.addEventListener('click', () => navigate(item.dataset.surface));
byId('refresh').addEventListener('click', refresh);
byId('composer').addEventListener('submit', sendMessage);
control.addEventListener('input', () => {
  drafts.set(draftKey(), control.value);
  updateComposer();
});
byId('older-messages').addEventListener('click', () => {
  if (page?.next != null) changeHistory(page.next);
});
byId('latest-messages').addEventListener('click', () => changeHistory(null));
byId('goal-manager').addEventListener('click', () => {
  if (goal !== null && target !== goal.managerId) navigate('board', { destination: goal.managerId, selectedGoal: goal });
});
byId('goal-director').addEventListener('click', () => {
  if (goal !== null && target !== DIRECTOR) navigate('board', { selectedGoal: goal });
});
byId('close-goal').addEventListener('click', () => {
  const id = goal?.id;
  navigate('board', { returnTo: byId('board-title') });
  Array.from(byId('board-rows').querySelectorAll('[data-focus-key]')).find((card) => card.dataset.focusKey === id)?.focus();
});
byId('manager-filter').addEventListener('change', (event) => {
  filters.manager = event.target.value;
  filters.repository = '';
  paintInventory(inventory);
});
byId('repository-filter').addEventListener('change', (event) => {
  filters.repository = event.target.value;
  paintInventory(inventory);
});
byId('agent-chat').addEventListener('click', () => {
  const agent = currentAgent();
  if (agent !== null && agent.tasks === undefined) navigate('conversation', { destination: selectedAgent });
});
window.addEventListener('pagehide', () => {
  request?.abort();
  clearTimeout(nextUpdate);
});
window.addEventListener('pageshow', (event) => { if (event.persisted) refresh(); });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    request?.abort();
    clearTimeout(nextUpdate);
  } else refresh();
});
showConnection('読み込み中');
refresh();
