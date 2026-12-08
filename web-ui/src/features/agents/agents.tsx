import { useRef, type ReactNode, type RefObject } from 'react';
import type { Inventory, Worker } from '../../../../src/features/web-ui/director-api.js';
import { DIRECTOR } from '../../shared/director-target.js';
import { useFocusItem, useListFocus } from '../../shared/list-focus.js';
import { MarkdownView } from '../../shared/markdown-view.js';
import { managerWorking, workerId, workerStatus, type Agent } from './agent-model.js';
import type { DisplayLog, WorkerAvailability } from './use-agent-log.js';

const LOG_STATUS = {
  available: '',
  unavailable: '実行ログを取得できません。',
  incomplete: '実行ログの一部または全体を取得できません。',
  empty: '実行ログはまだありません。',
  loading: '実行ログを読み込み中',
  unassigned: '実行中のタスクはありません。',
} satisfies Record<DisplayLog['status'], string>;
const TIME = new Intl.DateTimeFormat('ja-JP', { hour: '2-digit', minute: '2-digit', second: '2-digit' });

export function Agents({ inventory, workers, agent, task, log, workerAvailability, logError, headingRef, onAgent, onTask, onChat, onRefresh }: {
  inventory: Inventory;
  workers: readonly Worker[];
  agent: Agent;
  task: string | null;
  log: DisplayLog;
  workerAvailability: WorkerAvailability;
  logError: string | undefined;
  headingRef: RefObject<HTMLHeadingElement | null>;
  onAgent: (id: string) => void;
  onTask: (id: string) => void;
  onChat: (id: string) => void;
  onRefresh: () => void;
}) {
  return (
    <section id="agents" aria-labelledby="agents-title">
      <header className="heading"><h1 id="agents-title" tabIndex={-1} ref={headingRef}>Agents</h1></header>
      <div className="agent-layout">
        <div>
          <AgentTree inventory={inventory} workers={workers} selected={agent.id} onSelect={onAgent} headingRef={headingRef} />
          {(workerAvailability === 'unavailable' || workerAvailability === 'unsupported') && <div className="worker-feedback actions">
            <p className="small" role="status">{workerAvailability === 'unsupported'
              ? '接続中の daemon は Worker の状態取得に対応していません。' : 'Worker の状態を取得できません。'}</p>
            {workerAvailability === 'unavailable' && <button type="button" aria-label="Worker の状態を再取得" onClick={onRefresh}>再試行</button>}
          </div>}
        </div>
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
          <ActivityLog log={log} richText={agent.kind === 'conversation'} error={logError} onRetry={onRefresh} />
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

function ActivityLog({ log, richText, error, onRetry }: {
  log: DisplayLog;
  richText: boolean;
  error: string | undefined;
  onRetry: () => void;
}) {
  return (
    <>
      <ol id="agent-log" className="agent-log" aria-label="実行ログ" tabIndex={0} hidden={!log.events?.length}>
        {log.events?.map(({ timestamp, step, type, status, message }, index) => {
          const date = timestamp === undefined ? Number.NaN : Date.parse(timestamp);
          const valid = Number.isFinite(date);
          return (
            <li key={`${index}:${timestamp}:${type}`}>
              <time dateTime={valid ? timestamp : undefined}>{valid ? TIME.format(date) : ''}</time>
              <div>
                <strong>{[step, type, status].filter(Boolean).join(' · ')}</strong>
                {message !== '' && (richText && type !== 'ツール' ? <MarkdownView text={message} /> : <p className="raw-log">{message}</p>)}
              </div>
            </li>
          );
        })}
      </ol>
      <div className="actions">
        <p id="agent-status" className="small" role="status">{error ?? LOG_STATUS[log.status]}</p>
        {error !== undefined && <button type="button" aria-label="実行ログを再取得" onClick={onRetry}>再試行</button>}
      </div>
    </>
  );
}
