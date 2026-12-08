import { useRef, type ReactNode, type RefObject } from 'react';
import type { AgentLog, Inventory, LogSubject, Worker } from '../../src/features/web-ui/director-api.js';
import { useFocusItem, useListFocus } from './list-focus.js';

export const DIRECTOR: typeof import('../../src/features/web-ui/director-api.js').DIRECTOR_ID = 'director';

type AgentTask = Worker['tasks'][number];
export type Agent = {
  id: string;
  name: string;
  description: string;
} & ({ kind: 'conversation' } | { kind: 'worker'; tasks: readonly AgentTask[] });

export type DisplayLog = AgentLog | { status: 'loading' | 'unassigned'; events?: undefined };

const WORKER_STATUS = {
  ready: '待機中',
  connected: '接続中',
  disconnected: '未接続',
} satisfies Record<Worker['status'], string>;
const LOG_STATUS = {
  available: '',
  unavailable: '実行ログを取得できません。',
  incomplete: '実行ログの一部または全体を取得できません。',
  empty: '実行ログはまだありません。',
  loading: '実行ログを読み込み中',
  unassigned: '実行中のタスクはありません。',
} satisfies Record<DisplayLog['status'], string>;
const TIME = new Intl.DateTimeFormat('ja-JP', { hour: '2-digit', minute: '2-digit', second: '2-digit' });

function workerId(worker: Worker): string { return `worker:${worker.name}`; }

function workerStatus(worker: Worker): string {
  if (worker.status !== 'ready') return WORKER_STATUS[worker.status];
  if (worker.tasks.some(({ status }) => status === 'running')) return '作業中';
  if (worker.tasks.some(({ status }) => status === 'incomplete')) return '実行状況を取得できません';
  if (worker.tasks.some(({ status }) => status === 'unobserved')) return '実行状況不明';
  return worker.tasks.length > 0 ? 'タスク割り当て中' : WORKER_STATUS.ready;
}

function managerWorking(workers: readonly Worker[], id: string): boolean {
  return workers.some(({ tasks }) => tasks.some((task) => task.managerId === id && task.status === 'running'));
}

export function describeAgent(inventory: Inventory, workers: readonly Worker[], id: string): Agent {
  const worker = workers.find((candidate) => workerId(candidate) === id);
  if (worker !== undefined) {
    const location = worker.kind === 'builtin' ? 'ローカル（builtin）' : 'リモート';
    return { id, kind: 'worker', name: worker.name, description: `${location} · Worker · ${workerStatus(worker)}`, tasks: worker.tasks };
  }
  const manager = inventory.managers.find((candidate) => candidate.id === id);
  if (manager !== undefined) {
    const status = managerWorking(workers, id) ? ['担当タスクを実行中'] : [];
    const description = ['Manager', ...status, ...manager.repositories.map(({ name }) => name)].join(' · ');
    return { id, kind: 'conversation', name: manager.name, description };
  }
  return { id: DIRECTOR, kind: 'conversation', name: 'Director', description: `Director · ${inventory.running ? '応答中' : '待機中'}` };
}

export function agentLogSubject(agent: Agent, task: string | null): LogSubject | null {
  if (agent.kind === 'conversation') return { agent: agent.id };
  return task === null ? null : { task };
}

export function Agents({ inventory, workers, agent, task, log, headingRef, onAgent, onTask, onChat }: {
  inventory: Inventory;
  workers: readonly Worker[];
  agent: Agent;
  task: string | null;
  log: DisplayLog;
  headingRef: RefObject<HTMLHeadingElement | null>;
  onAgent: (id: string) => void;
  onTask: (id: string) => void;
  onChat: (id: string) => void;
}) {
  return (
    <section id="agents" aria-labelledby="agents-title">
      <header className="heading"><h1 id="agents-title" tabIndex={-1} ref={headingRef}>エージェント</h1></header>
      <div className="agent-layout">
        <AgentTree inventory={inventory} workers={workers} selected={agent.id} onSelect={onAgent} headingRef={headingRef} />
        <section className="agent-inspector" aria-labelledby="agent-name">
          <div className="actions">
            <h2 id="agent-name">{agent.name}</h2>
            {agent.kind === 'conversation' && <button type="button" onClick={() => onChat(agent.id)}>会話を開く</button>}
          </div>
          <p className="small" id="agent-meta">{agent.description}</p>
          <div id="agent-tasks">
            {agent.kind === 'worker' && agent.tasks.map(({ id, name, repository }) => (
              <button key={id} type="button" aria-pressed={id === task} onClick={() => onTask(id)}>{name} · {repository}</button>
            ))}
          </div>
          <ActivityLog log={log} />
        </section>
      </div>
    </section>
  );
}

function AgentTree({ inventory, workers, selected, onSelect, headingRef }: {
  inventory: Inventory;
  workers: readonly Worker[];
  selected: string;
  onSelect: (id: string) => void;
  headingRef: RefObject<HTMLHeadingElement | null>;
}) {
  const tree = useRef<HTMLDivElement>(null);
  const onFocusedRemoval = useListFocus(tree, headingRef);
  const managerIds = new Set(inventory.managers.map(({ id }) => id));
  const freeWorkers = workers.filter((worker) => worker.tasks.every(({ managerId }) => managerId === undefined || !managerIds.has(managerId)));
  const workerNode = (worker: Worker) => {
    const location = worker.kind === 'builtin' ? 'ローカル' : 'リモート';
    const id = workerId(worker);
    return <AgentNode key={id} id={id} name={worker.name} status={`${location} · ${workerStatus(worker)}`} selected={selected}
      onSelect={onSelect} onFocusedRemoval={onFocusedRemoval} />;
  };

  return (
    <div id="agent-tree" className="agent-tree" aria-label="エージェントの関係" ref={tree}>
      <ul>
        <AgentNode id={DIRECTOR} name="Director" status={inventory.running ? '応答中' : '待機中'} selected={selected}
          onSelect={onSelect} onFocusedRemoval={onFocusedRemoval}>
          {inventory.managers.length > 0 && <ul>{inventory.managers.map(({ id, name }) => {
            const assigned = workers.filter(({ tasks }) => tasks.some(({ managerId }) => managerId === id));
            const status = managerWorking(assigned, id) ? 'Manager · 作業中' : 'Manager';
            return <AgentNode key={id} id={id} name={name} status={status} selected={selected} onSelect={onSelect}
              onFocusedRemoval={onFocusedRemoval}>
              {assigned.length > 0 && <ul>{assigned.map(workerNode)}</ul>}
            </AgentNode>;
          })}</ul>}
        </AgentNode>
      </ul>
      {freeWorkers.length > 0 && <section className="agent-free"><h3>未割り当て・担当不明</h3><ul>{freeWorkers.map(workerNode)}</ul></section>}
    </div>
  );
}

function AgentNode({ id, name, status, selected, onSelect, onFocusedRemoval, children }: {
  id: string;
  name: string;
  status: string;
  selected: string;
  onSelect: (id: string) => void;
  onFocusedRemoval: (key: string) => void;
  children?: ReactNode;
}) {
  const ref = useFocusItem(id, onFocusedRemoval);
  return (
    <li>
      <button ref={ref} type="button" className="agent-node" data-focus-key={id} aria-pressed={id === selected} onClick={() => onSelect(id)}>
        <strong>{name}</strong><span className="small agent-state">{status}</span>
      </button>
      {children}
    </li>
  );
}

function ActivityLog({ log }: { log: DisplayLog }) {
  return (
    <>
      <ol id="agent-log" className="agent-log" aria-label="実行ログ" tabIndex={0} hidden={!log.events?.length}>
        {log.events?.map(({ timestamp, step, type, status, message }, index) => {
          const date = timestamp === undefined ? Number.NaN : Date.parse(timestamp);
          const valid = Number.isFinite(date);
          return (
            <li key={`${index}:${timestamp}:${type}`}>
              <time dateTime={valid ? timestamp : undefined}>{valid ? TIME.format(date) : ''}</time>
              <div><strong>{[step, type, status].filter(Boolean).join(' · ')}</strong>{message !== '' && <p>{message}</p>}</div>
            </li>
          );
        })}
      </ol>
      <p id="agent-status" className="small" role="status">{LOG_STATUS[log.status]}</p>
    </>
  );
}
