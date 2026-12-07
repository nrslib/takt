const LANES = [
  ['attention', '要対応'],
  ['work', '作業中'],
  ['merge', '取り込み待ち'],
  ['done', '終了'],
];

const WORKER_STATUS = {
  ready: '待機中',
  connected: '接続中',
  disconnected: '未接続',
};

export function workerStatus(worker) {
  if (worker.status !== 'ready') return WORKER_STATUS[worker.status];
  if (worker.tasks.some(({ status }) => status === 'running')) return '作業中';
  if (worker.tasks.some(({ status }) => status === 'incomplete')) return '実行状況を取得できません';
  if (worker.tasks.some(({ status }) => status === 'unobserved')) return '実行状況不明';
  return worker.tasks.length > 0 ? 'タスク割り当て中' : WORKER_STATUS.ready;
}

const TIME = new Intl.DateTimeFormat('ja-JP', { hour: '2-digit', minute: '2-digit', second: '2-digit' });

export const byId = (id) => document.getElementById(id);

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className !== undefined) node.className = className;
  return node;
}

function button(text, action, className) {
  const node = element('button', text, className);
  node.type = 'button';
  node.addEventListener('click', action);
  return node;
}

function restoreFocus(container, key) {
  if (key === undefined) return;
  const target = Array.from(container.querySelectorAll('[data-focus-key]')).find((node) => node.dataset.focusKey === key);
  target?.focus({ preventScroll: true });
}

function focusedKey(container) {
  return container.contains(document.activeElement) ? document.activeElement.dataset.focusKey : undefined;
}

function options(select, values, selected) {
  const entries = [element('option', 'すべて')];
  entries[0].value = '';
  for (const { id, name } of values) {
    const option = element('option', name);
    option.value = id;
    entries.push(option);
  }
  select.replaceChildren(...entries);
  select.value = selected;
}

function goalCard(goal, selected, action) {
  const card = button(undefined, () => action(goal), 'goal-card');
  card.setAttribute('aria-pressed', String(goal.id === selected));
  card.dataset.focusKey = goal.id;
  const info = [goal.repository, goal.preparedPrNumber === undefined ? '' : `PR #${goal.preparedPrNumber}`].filter(Boolean).join(' · ');
  card.append(element('strong', goal.objective), element('span', info, 'small'));
  return card;
}

function boardLanes(goals, selected, onGoal, overview) {
  const row = element('div', undefined, overview ? 'lanes lane-overview' : 'lanes');
  for (const [lane, title] of LANES) {
    const members = goals.filter((goal) => goal.lane === lane);
    const section = element('section');
    section.dataset.lane = lane;
    const heading = element('h3', title, 'lane-heading');
    heading.append(element('span', String(members.length), 'small'));
    section.append(heading);
    if (!overview) {
      section.setAttribute('aria-label', title);
      for (const goal of members) section.append(goalCard(goal, selected, onGoal));
    }
    row.append(section);
  }
  return row;
}

export function showBoard(inventory, filters, selected, onGoal) {
  const { managers, goals } = inventory;
  const view = byId('board-rows');
  const focus = focusedKey(view);
  const manager = managers.find(({ id }) => id === filters.manager);
  const visibleManagers = manager === undefined ? managers : [manager];
  const visibleGoals = goals.filter((goal) => (manager === undefined || goal.managerId === manager.id)
    && (filters.repository === '' || goal.repositoryId === filters.repository));
  options(byId('manager-filter'), managers, filters.manager);
  byId('repository-filter-group').hidden = manager === undefined || manager.repositories.length < 2;
  options(byId('repository-filter'), manager?.repositories ?? [], filters.repository);
  const rows = visibleManagers.map(({ id, name }) => {
    const row = element('section', undefined, 'board-row');
    row.append(element('h2', name), boardLanes(visibleGoals.filter((goal) => goal.managerId === id), selected, onGoal, false));
    return row;
  });
  view.replaceChildren(boardLanes(visibleGoals, selected, onGoal, true), ...rows);
  if (visibleGoals.length === 0) view.append(element('p', '表示するゴールはありません。', 'small'));
  restoreFocus(view, focus);
}

export function showChat(page, name, olderPage) {
  const log = byId('messages');
  const followsLatest = log.scrollHeight - log.scrollTop - log.clientHeight < 12;
  if (page === null) log.replaceChildren();
  else {
    const nodes = page.messages.map((message) => {
      const item = element('article', undefined, 'message');
      if (message.role === 'user') item.dataset.user = '';
      item.append(element('header', message.role === 'user' ? 'あなた' : name), element('p', message.text));
      return item;
    });
    log.replaceChildren(...nodes);
    if (nodes.length === 0) log.append(element('p', '発言はありません。', 'small'));
    if (olderPage) log.scrollTop = 0;
    else if (followsLatest) log.scrollTop = log.scrollHeight;
  }
  byId('older-messages').hidden = page?.next == null;
  byId('latest-messages').hidden = !olderPage;
}

export function showProposal(proposal, onProposal, pending = false, recheck) {
  const root = byId('proposal');
  if (proposal === null) {
    root.replaceChildren();
    return;
  }
  const region = element('section', undefined, 'proposal');
  const details = element('dl');
  const fields = [
    ['リポジトリ', [proposal.repository]],
    ['受け入れ条件', proposal.acceptanceCriteria],
    ['制約', proposal.constraints],
    ['対象外', proposal.outOfScope],
  ];
  for (const [name, entries] of fields) {
    if (entries.length > 0) details.append(element('dt', name), element('dd', entries.join('\n')));
  }
  const actions = element('div', undefined, 'scope');
  const approve = button('承認', () => onProposal(proposal, true), 'primary');
  const dismiss = button('見送る', () => onProposal(proposal, false));
  approve.disabled = pending;
  dismiss.disabled = pending;
  actions.append(approve, dismiss);
  if (recheck !== undefined) actions.append(button('結果を確認', recheck));
  region.append(element('h2', '登録案'), element('p', proposal.objective), details, actions);
  root.replaceChildren(region);
}

const submittingInquiries = new Map();
let visibleInquiryIds = new Set();
let lastInquiryResult;

function showInquiryResults() {
  const region = byId('inquiry-results');
  const entries = [...submittingInquiries].flatMap(([id, submission]) =>
    !visibleInquiryIds.has(id) && submission.result !== undefined ? [submission.result] : []);
  if (lastInquiryResult !== undefined && !visibleInquiryIds.has(lastInquiryResult.id)) entries.push(lastInquiryResult.notice);
  if (region.childNodes.length !== entries.length || entries.some((entry, index) => region.childNodes[index] !== entry)) {
    const active = document.activeElement;
    region.replaceChildren(...entries);
    if (region.contains(active)) active.focus({ preventScroll: true });
  }
  region.hidden = entries.length === 0;
}

function inquiryForm(inquiry, details, onAnswer, onRecheck) {
  const form = element('form');
  const replyLabel = element('label', inquiry.kind === 'operation' ? '補足' : '回答');
  const answer = element('textarea');
  answer.dataset.focusKey = `inquiry-answer:${inquiry.id}`;
  answer.rows = 2;
  answer.required = inquiry.kind === 'question';
  replyLabel.append(answer);
  let report;
  if (inquiry.kind === 'operation') {
    report = element('select');
    report.dataset.focusKey = `inquiry-report:${inquiry.id}`;
    report.required = true;
    for (const [value, text] of [['', '選択してください'], ['completed', '完了'], ['unable', '実施できない']]) {
      const option = element('option', text);
      option.value = value;
      report.append(option);
    }
    const label = element('label', '結果 ');
    label.append(report);
    form.append(label);
  } else if (inquiry.options?.length > 0) {
    const choices = element('div', undefined, 'scope');
    for (const option of inquiry.options) {
      choices.append(button(option, () => {
        answer.value = option;
        answer.focus();
      }));
    }
    form.append(choices);
  }
  const submit = element('button', '回答を送信', 'primary');
  const status = element('p', '', 'small');
  status.setAttribute('role', 'status');
  let receipt;
  let checking = false;
  const submission = { details, result: undefined, retryReady: false };
  const recheckAnswer = () => {
    if (receipt === undefined || checking) return;
    void settle((showStatus) => onRecheck(receipt, showStatus));
  };
  const recheck = button('結果を確認', recheckAnswer);
  recheck.hidden = true;
  const detached = element('div', undefined, 'actions');
  const detachedStatus = element('p', '', 'small');
  detachedStatus.setAttribute('role', 'status');
  const detachedRecheck = button('結果を確認', recheckAnswer);
  detached.append(detachedStatus, detachedRecheck);
  form.append(replyLabel, submit, recheck, status);

  async function settle(run) {
    checking = true;
    submit.disabled = true;
    recheck.hidden = true;
    detachedRecheck.disabled = true;
    detachedStatus.textContent = '回答の結果を確認しています。';
    const showStatus = (message) => { status.textContent = message; };
    try {
      const result = await run(showStatus);
      receipt = result.status === 'unconfirmed' ? result.receipt : undefined;
      submission.retryReady = result.status === 'failed';
      submit.disabled = !submission.retryReady;
      showStatus(result.message || (result.status === 'failed' ? '処理に失敗しました。' : '完了しました。'));
      if (receipt === undefined) {
        const notice = element('p', result.status === 'failed' ? '回答は保存されませんでした。' : '回答が保存されました。', 'small');
        notice.setAttribute('role', 'status');
        lastInquiryResult = { id: inquiry.id, notice };
      }
    } catch (error) {
      showStatus(error.message);
      submit.disabled = receipt !== undefined;
    } finally {
      checking = false;
      recheck.hidden = receipt === undefined;
      if (receipt === undefined) {
        submission.result = undefined;
        if (!submission.retryReady || visibleInquiryIds.has(inquiry.id)) submittingInquiries.delete(inquiry.id);
      } else {
        detachedStatus.textContent = '回答の結果を確認できませんでした。';
        detachedRecheck.disabled = false;
        submission.result = detached;
      }
      showInquiryResults();
    }
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (submit.disabled || submittingInquiries.has(inquiry.id)) return;
    const text = answer.value.trim();
    if (inquiry.kind === 'question' && text === '') { answer.focus(); return; }
    submission.result = undefined;
    submission.retryReady = false;
    lastInquiryResult = undefined;
    submittingInquiries.set(inquiry.id, submission);
    showInquiryResults();
    status.textContent = '送信中';
    void settle((showStatus) => onAnswer(inquiry.id, text || undefined, report?.value, showStatus));
  });
  return form;
}

export function showInquiries(inquiries, onAnswer, onRecheck) {
  visibleInquiryIds = new Set(inquiries.map(({ id }) => id));
  showInquiryResults();
  const container = byId('inquiry-list');
  const focus = focusedKey(container);
  const active = document.activeElement;
  const selection = focus !== undefined && active instanceof HTMLTextAreaElement
    ? [active.selectionStart, active.selectionEnd, active.selectionDirection] : null;
  if (inquiries.length === 0) {
    container.replaceChildren(element('p', '回答待ちの問い合わせはありません。', 'small'));
    return;
  }
  const existing = new Map(Array.from(container.querySelectorAll('[data-inquiry]'), (node) => [node.dataset.inquiry, node]));
  const entries = [];
  for (const [kind, title] of [['question', '質問'], ['operation', '操作依頼']]) {
    const members = inquiries.filter((item) => item.kind === kind);
    if (members.length === 0) continue;
    const section = element('section', undefined, 'inquiry-section');
    section.append(element('h2', title));
    for (const inquiry of members) {
      const submission = submittingInquiries.get(inquiry.id);
      const pending = submission?.details;
      if (submission?.retryReady) submittingInquiries.delete(inquiry.id);
      const prior = pending ?? existing.get(inquiry.id);
      const fingerprint = JSON.stringify(inquiry);
      if (pending != null || prior?.dataset.fingerprint === fingerprint) {
        section.append(prior);
        continue;
      }
      const details = element('details', undefined, 'inquiry');
      details.dataset.inquiry = inquiry.id;
      details.dataset.fingerprint = fingerprint;
      details.append(element('summary', inquiry.body));
      if (inquiry.objective !== undefined) details.append(element('p', inquiry.objective, 'small'));
      if (inquiry.recommendation !== undefined) details.append(element('p', inquiry.recommendation, 'small'));
      if (inquiry.operation !== undefined) {
        details.append(element('p', inquiry.operation.toolName), element('pre', inquiry.operation.args));
      }
      details.append(inquiryForm(inquiry, details, onAnswer, onRecheck));
      section.append(details);
    }
    entries.push(section);
  }
  container.replaceChildren(...entries);
  restoreFocus(container, focus);
  if (selection !== null && document.activeElement === active) active.setSelectionRange(...selection);
}

function agentButton(id, title, status, selected, onSelect) {
  const node = button(undefined, () => onSelect(id), 'agent-node');
  node.dataset.focusKey = id;
  node.setAttribute('aria-pressed', String(id === selected));
  node.append(element('strong', title), element('span', status, 'small agent-state'));
  const listItem = element('li');
  listItem.append(node);
  return listItem;
}

export function showAgentTree(inventory, workers, selected, onSelect) {
  const target = byId('agent-tree');
  const focus = focusedKey(target);
  const root = element('ul');
  const director = agentButton('director', 'Director', inventory.running ? '応答中' : '待機中', selected, onSelect);
  const managers = element('ul');
  const workerNode = (worker) => {
    const location = worker.kind === 'builtin' ? 'ローカル' : 'リモート';
    const status = workerStatus(worker);
    return agentButton(`worker:${worker.name}`, worker.name, `${location} · ${status}`, selected, onSelect);
  };
  for (const manager of inventory.managers) {
    const children = workers.filter((worker) => worker.tasks.some((task) => task.managerId === manager.id));
    const active = children.some(({ tasks }) => tasks.some((task) => task.managerId === manager.id && task.status === 'running'));
    const node = agentButton(manager.id, manager.name, active ? 'Manager · 作業中' : 'Manager', selected, onSelect);
    if (children.length > 0) {
      const assignments = element('ul');
      assignments.append(...children.map(workerNode));
      node.append(assignments);
    }
    managers.append(node);
  }
  if (managers.childElementCount > 0) director.append(managers);
  root.append(director);
  target.replaceChildren(root);
  const managerIds = new Set(inventory.managers.map(({ id }) => id));
  const free = workers.filter((worker) => !worker.tasks.some((task) => managerIds.has(task.managerId)));
  if (free.length > 0) {
    const section = element('section', undefined, 'agent-free');
    const nodes = element('ul');
    nodes.append(...free.map(workerNode));
    section.append(element('h3', '未割り当て・担当不明'), nodes);
    target.append(section);
  }
  restoreFocus(target, focus);
}

export function showAgentDetail(agent, selectedTask, onTask) {
  byId('agent-name').textContent = agent.name;
  byId('agent-meta').textContent = agent.description;
  byId('agent-chat').hidden = agent.tasks !== undefined;
  const tasks = byId('agent-tasks');
  const focus = focusedKey(tasks);
  tasks.replaceChildren(...(agent.tasks ?? []).map(({ id, name, repository }) => {
    const item = button(`${name} · ${repository}`, () => onTask(id));
    item.dataset.focusKey = id;
    item.setAttribute('aria-pressed', String(id === selectedTask));
    return item;
  }));
  restoreFocus(tasks, focus);
}

export function showAgentLog(log) {
  const statuses = {
    unavailable: '実行ログを取得できません。',
    incomplete: '実行ログの一部または全体を取得できません。',
    empty: '実行ログはまだありません。',
    loading: '実行ログを読み込み中',
    unassigned: '実行中のタスクはありません。',
  };
  const list = byId('agent-log');
  list.hidden = !log?.events?.length;
  list.replaceChildren(...(log?.events ?? []).map((event) => {
    const item = element('li');
    const date = Date.parse(event.timestamp);
    const time = element('time', Number.isFinite(date) ? TIME.format(date) : '');
    if (Number.isFinite(date)) time.dateTime = event.timestamp;
    const details = element('div');
    details.append(element('strong', [event.step, event.type, event.status].filter(Boolean).join(' · ')));
    if (event.message !== '') details.append(element('p', event.message));
    item.append(time, details);
    return item;
  }));
  byId('agent-status').textContent = statuses[log?.status] ?? '';
}
