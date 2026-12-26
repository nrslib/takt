import { useRef, useState, type ReactNode, type RefObject } from 'react';
import type { Inventory, Worker, WorkerLastTask } from '../../../../src/features/web-ui/director-api.js';
import { DIRECTOR } from '../../shared/director-target.js';
import { useFocusItem, useListFocus } from '../../shared/list-focus.js';
import { MarkdownView } from '../../shared/markdown-view.js';
import { WorkerWorkflowPreview } from './components/worker-workflow-preview.js';
import { managerStatus, workerDescription, workerId, workerName, type Agent } from './agent-model.js';
import type { DisplayLog, WorkerAvailability } from './use-agent-log.js';
import { t } from '../../../public/i18n.js';

const LOG_STATUS = {
  available: '',
  unavailable: '実行ログを取得できません。',
  incomplete: '実行ログの一部または全体を取得できません。',
  empty: '実行ログはまだありません。',
  loading: '実行ログを読み込み中',
  unassigned: '実行中のタスクはありません。',
} satisfies Record<DisplayLog['status'], string>;
const TIME = new Intl.DateTimeFormat('ja-JP', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const TASK_STATUS = {
  running: '実行中',
  reserved: '割り当て済み',
  incomplete: '取得できません',
  unobserved: '未確認',
} satisfies Record<Worker['tasks'][number]['status'], string>;
const COMPLETED_TIME = new Intl.DateTimeFormat('ja-JP', { dateStyle: 'short', timeStyle: 'medium' });
const FINISHED_STATUS = { completed: '完了', failed: '失敗', exceeded: '実行上限', pr_failed: 'PR作成失敗' } satisfies Record<WorkerLastTask['status'], string>;
const PHASE_LABELS = new Map([[1, '実行'], [2, 'レポート'], [3, '判定']]);
const WORKER_EVENT_LABELS = new Map([
  ['workflow_start', 'ワークフロー開始'],
  ['workflow_complete', 'ワークフロー完了'],
  ['workflow_abort', 'ワークフロー中止'],
  ['workflow_call_start', '子ワークフロー開始'],
  ['workflow_call_complete', '子ワークフロー終了'],
  ['step_start', 'ステップ開始'],
  ['step_complete', 'ステップ終了'],
  ['phase_start', 'フェーズ開始'],
  ['phase_complete', 'フェーズ終了'],
]);

export function Agents({ inventory, workers, agent, task, log, workerAvailability, boardRunUnavailable, logError, headingRef, onSelect, onChat, onRefresh }: {
  inventory: Inventory;
  workers: readonly Worker[];
  agent: Agent;
  task: string | null;
  log: DisplayLog;
  workerAvailability: WorkerAvailability;
  boardRunUnavailable: boolean;
  logError: string | undefined;
  headingRef: RefObject<HTMLHeadingElement | null>;
  onSelect: (id: string, task: string | null) => void;
  onChat: (id: string) => void;
  onRefresh: () => void;
}) {
  const taskSwitches = useRef<HTMLDivElement>(null);
  const inspectorHeading = useRef<HTMLHeadingElement>(null);
  const [preview, setPreview] = useState<{ task: string; name: string; trigger: HTMLButtonElement }>();
  const previewChanged = preview !== undefined && workerAvailability === 'available' && preview.task !== task;
  if (previewChanged) setPreview(undefined);
  const onFocusedTaskRemoval = useListFocus(taskSwitches, inspectorHeading);
  const workflowName = log.run?.workflow;
  const selectedTask = agent.kind === 'worker' ? agent.tasks.find(({ id }) => id === task) : undefined;
  const recent = agent.kind === 'worker' && workerAvailability === 'available' ? agent.lastTask : undefined;
  const selectedRecent = recent !== undefined && recent.id === task;
  const showWorkerOverview = !boardRunUnavailable && agent.kind === 'worker' && workerAvailability === 'available' && selectedTask === undefined;
  const showWorkerLog = selectedRecent || selectedTask !== undefined && workerAvailability === 'available';
  const showConversation = !boardRunUnavailable && agent.kind === 'conversation';
  const onFocusedRecentRemoval = useFocusItem(recent?.id ?? '', onFocusedTaskRemoval);
  return (
    <section id="agents" aria-labelledby="agents-title">
      <header className="heading"><h1 id="agents-title" tabIndex={-1} ref={headingRef}>Agents</h1></header>
      <div className="agent-layout">
        <div>
          <AgentTree inventory={inventory} workers={workers} availability={workerAvailability} selected={boardRunUnavailable ? null : task ?? agent.id}
            onSelect={onSelect} headingRef={headingRef} />
          {(workerAvailability === 'unavailable' || workerAvailability === 'unsupported') && <div className="worker-feedback actions">
            <p className="small" role="status">{workerAvailability === 'unsupported'
              ? '接続中の daemon は Worker の状態取得に対応していません。' : 'Worker の状態を取得できません。'}</p>
            {workerAvailability === 'unavailable' && <button type="button" aria-label="Worker の状態を再取得" onClick={onRefresh}>再試行</button>}
          </div>}
        </div>
        <section className="agent-inspector" aria-labelledby="agent-name">
          <div className="actions">
            <h2 id="agent-name" tabIndex={-1} ref={inspectorHeading}>{boardRunUnavailable ? '実行ログ' : agent.name}</h2>
            {showConversation && <button type="button" onClick={() => onChat(agent.id)}>会話を開く</button>}
          </div>
          {!boardRunUnavailable && <p className="small" id="agent-meta">{agent.description}</p>}
          {agent.kind === 'worker' && workerAvailability === 'available' && selectedTask !== undefined && (
            <section id="agent-tasks" aria-label="現在のタスク">
              <h3>{selectedTask.name}</h3>
              <dl>
                <dt>リポジトリ</dt><dd>{selectedTask.repository}</dd>
                <dt>状態</dt><dd>{TASK_STATUS[selectedTask.status]}</dd>
                {workflowName !== undefined && <><dt>ワークフロー</dt><dd>
                  <button type="button" className="agent-workflow-link" aria-label={`${workflowName} のフローを表示`} aria-haspopup="dialog"
                    onClick={(event) => setPreview({ task: selectedTask.id, name: workflowName, trigger: event.currentTarget })}>{workflowName}</button>
                </dd></>}
                {log.run?.currentStep !== undefined && <><dt>ステップ</dt><dd>{log.run.currentStep}</dd></>}
                {log.run?.phase !== undefined && <><dt>フェーズ</dt><dd>{PHASE_LABELS.get(log.run.phase) ?? log.run.phase}</dd></>}
              </dl>
            </section>
          )}
          {showWorkerOverview && <>
            {agent.tasks.length === 0 && <p className="small">{agent.historyIncomplete
              ? 'タスクの状況を確認できません。' : '実行中のタスクはありません。'}</p>}
            {recent !== undefined && <section aria-label="直近の終了タスク">
              <h3>直近の終了タスク</h3>
              <div ref={taskSwitches}>
                <button type="button" ref={onFocusedRecentRemoval} data-focus-key={recent.id} aria-pressed={selectedRecent}
                  onClick={() => onSelect(agent.id, recent.id)}>{recent.name}</button>
              </div>
              <p className="small">{recent.repository} · {FINISHED_STATUS[recent.status]} · <time dateTime={recent.completedAt}>
                {COMPLETED_TIME.format(new Date(recent.completedAt))}
              </time></p>
            </section>}
          </>}
          {boardRunUnavailable && workerAvailability === 'loading' && <p className="small" role="status">実行ログを読み込み中</p>}
          {boardRunUnavailable && workerAvailability === 'available' && <p className="small" role="status">Boardで選んだ実行は終了したか、取得できません。</p>}
          {showWorkerLog && <h3>実行ログ</h3>}
          {(showConversation || showWorkerLog) && <ActivityLog log={log} richText={showConversation} error={logError} onRetry={onRefresh} />}
          {preview !== undefined && !previewChanged && <WorkerWorkflowPreview key={preview.task} {...preview}
            fallbackFocus={inspectorHeading} onClose={() => setPreview(undefined)} />}
        </section>
      </div>
    </section>
  );
}

function AgentTree({ inventory, workers, availability, selected, onSelect, headingRef }: {
  inventory: Inventory;
  workers: readonly Worker[];
  availability: WorkerAvailability;
  selected: string | null;
  onSelect: (id: string, task: string | null) => void;
  headingRef: RefObject<HTMLHeadingElement | null>;
}) {
  const tree = useRef<HTMLDivElement>(null);
  const onFocusedRemoval = useListFocus(tree, headingRef);
  const managerIds = new Set(inventory.managers.map(({ id }) => id));
  const unassignedTasks = (worker: Worker) => worker.tasks.filter(({ managerId }) => managerId === undefined || !managerIds.has(managerId));
  const unassigned = workers.filter((worker) => worker.tasks.length === 0 || unassignedTasks(worker).length > 0);
  const observed = unassigned.filter((worker) => availability === 'available' && !worker.historyIncomplete && worker.tasks.length === 0);
  const idle = observed.filter(({ status }) => status !== 'disconnected');
  const offline = observed.filter(({ status }) => status === 'disconnected');
  const unknown = unassigned.filter((worker) => !observed.includes(worker));
  const selectAgent = (id: string) => onSelect(id, null);
  const workerNode = (worker: Worker, tasks: readonly Worker['tasks'][number][], branch: string) => {
    const id = workerId(worker);
    return <AgentNode key={id} id={id} focusKey={`${branch}:${id}`} name={workerName(worker)}
      status={availability === 'available' ? workerDescription(worker) : '実行状況不明'} selected={selected}
      onSelect={selectAgent} onFocusedRemoval={onFocusedRemoval}>
      {availability === 'available' && tasks.length > 0 && <ul>{tasks.map((task) => (
        <AgentNode key={task.id} id={task.id} name={task.name} status={`${task.repository} · ${TASK_STATUS[task.status]}`}
          selected={selected} onSelect={() => onSelect(id, task.id)} onFocusedRemoval={onFocusedRemoval} />
      ))}</ul>}
    </AgentNode>;
  };

  return (
    <div id="agent-tree" className="agent-tree" aria-label="エージェントの関係" ref={tree}>
      <ul>
        <AgentNode id={DIRECTOR} name="Director" status={inventory.running ? '応答中' : '待機中'} selected={selected}
          onSelect={selectAgent} onFocusedRemoval={onFocusedRemoval}>
          {inventory.managers.length > 0 && <ul>{inventory.managers.map(({ id, name }) => {
            const assigned = workers.filter(({ tasks }) => tasks.some(({ managerId }) => managerId === id));
            const status = managerStatus(inventory, workers, availability, id);
            return <AgentNode key={id} id={id} name={name} status={status} selected={selected} onSelect={selectAgent}
              onFocusedRemoval={onFocusedRemoval}>
              {assigned.length > 0 && <ul>{assigned.map((worker) => workerNode(worker, worker.tasks.filter(({ managerId }) => managerId === id), id))}</ul>}
            </AgentNode>;
          })}</ul>}
        </AgentNode>
      </ul>
      {idle.length > 0 && <section className="agent-free"><h3>待機中の Worker</h3><ul>{idle.map((worker) => workerNode(worker, [], 'idle'))}</ul></section>}
      {offline.length > 0 && <section className="agent-free"><h3>未接続の Worker</h3><ul>{offline.map((worker) => workerNode(worker, [], 'offline'))}</ul></section>}
      {unknown.length > 0 && <section className="agent-free"><h3>担当未確認の Worker</h3><ul>{unknown.map((worker) => workerNode(worker, unassignedTasks(worker), 'unknown'))}</ul></section>}
    </div>
  );
}

function AgentNode({ id, focusKey = id, name, status, selected, onSelect, onFocusedRemoval, children }: {
  id: string;
  focusKey?: string;
  name: string;
  status: string;
  selected: string | null;
  onSelect: (id: string) => void;
  onFocusedRemoval: (key: string) => void;
  children?: ReactNode;
}) {
  const ref = useFocusItem(focusKey, onFocusedRemoval);
  return (
    <li>
      <button ref={ref} type="button" className="agent-node" data-focus-key={focusKey} aria-pressed={id === selected} onClick={() => onSelect(id)}>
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
  const statusMessage = !richText && log.status === 'available' && !log.events?.some(({ message }) => message.trim() !== '')
    ? '本文はまだ記録されていません。' : LOG_STATUS[log.status];
  return (
    <>
      <ol id="agent-log" className="agent-log" aria-label="実行ログ" tabIndex={0} hidden={!log.events?.length}>
        {log.events?.map(({ timestamp, step, type, phase, status, message, goalProposalMode }, index) => {
          const date = timestamp === undefined ? Number.NaN : Date.parse(timestamp);
          const valid = Number.isFinite(date);
          const label = goalProposalMode !== undefined ? t(`director.proposal.operation.${goalProposalMode}`)
            : richText ? type : WORKER_EVENT_LABELS.get(type) ?? type;
          const phaseLabel = phase === undefined ? undefined : PHASE_LABELS.get(phase);
          return (
            <li key={`${index}:${timestamp}:${type}`}>
              <time dateTime={valid ? timestamp : undefined}>{valid ? TIME.format(date) : ''}</time>
              <div>
                <strong>{[step, label, phaseLabel, status].filter(Boolean).join(' · ')}</strong>
                {message !== '' && (richText && type !== 'ツール' && goalProposalMode === undefined
                  ? <MarkdownView text={message} /> : <p className="raw-log">{message}</p>)}
              </div>
            </li>
          );
        })}
      </ol>
      <div className="actions">
        <p id="agent-status" className="small" role="status">{error ?? statusMessage}</p>
        {error !== undefined && <button type="button" aria-label="実行ログを再取得" onClick={onRetry}>再試行</button>}
      </div>
    </>
  );
}
