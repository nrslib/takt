import type { Inventory, LogSubject, Worker } from '../../../../src/features/web-ui/director-api.js';
import type { WorkerAvailability } from './use-agent-log.js';
import { DIRECTOR } from '../../shared/director-target.js';

type AgentTask = Worker['tasks'][number];
export type Agent = {
  id: string;
  name: string;
  description: string;
} & ({ kind: 'conversation' } | { kind: 'worker'; tasks: readonly AgentTask[]; lastTask?: Worker['lastTask']; historyIncomplete?: true });

const WORKER_STATUS = {
  ready: '待機中',
  connected: '接続中',
  disconnected: '未接続',
} satisfies Record<Worker['status'], string>;

export function workerId(worker: Pick<Worker, 'name'>): string { return `worker:${worker.name}`; }

export function workerName(worker: Worker): string { return worker.kind === 'builtin' ? 'Local Worker' : worker.name; }

export function workerDescription(worker: Worker): string {
  return worker.kind === 'builtin' ? workerStatus(worker) : `Remote · ${workerStatus(worker)}`;
}

function workerStatus(worker: Worker): string {
  if (worker.tasks.some(({ status }) => status === 'running')) return '作業中';
  if (worker.tasks.some(({ status }) => status === 'incomplete')) return '実行状況を取得できません';
  if (worker.tasks.some(({ status }) => status === 'unobserved')) return '実行状況不明';
  if (worker.tasks.length > 0) return 'タスク割り当て中';
  if (worker.historyIncomplete) return '実行状況不明';
  return worker.status === 'disconnected' ? WORKER_STATUS.disconnected : WORKER_STATUS.ready;
}

export function managerStatus(inventory: Inventory, workers: readonly Worker[], availability: WorkerAvailability, id: string): string {
  if (availability !== 'available') return '実行状況不明';
  const tasks = workers.flatMap((worker) => worker.tasks.filter(({ managerId }) => managerId === id));
  if (tasks.some(({ status }) => status === 'running')) return '作業中';
  if (inventory.incomplete || tasks.some(({ status }) => status !== 'reserved') || workers.some(({ historyIncomplete }) => historyIncomplete)
    || !workers.some(({ status }) => status !== 'disconnected')) return '実行状況不明';
  return tasks.length > 0 ? 'タスク割り当て中' : '待機中';
}

export function describeAgent(inventory: Inventory, workers: readonly Worker[], availability: WorkerAvailability, id: string): Agent {
  const worker = workers.find((candidate) => workerId(candidate) === id);
  if (worker !== undefined) {
    return { id, kind: 'worker', name: workerName(worker), description: availability === 'available' ? workerDescription(worker) : '実行状況不明', tasks: worker.tasks, lastTask: worker.lastTask, historyIncomplete: worker.historyIncomplete };
  }
  const manager = inventory.managers.find((candidate) => candidate.id === id);
  if (manager !== undefined) {
    const description = ['Manager', managerStatus(inventory, workers, availability, id), ...manager.repositories.map(({ name }) => name)].join(' · ');
    return { id, kind: 'conversation', name: manager.name, description };
  }
  return { id: DIRECTOR, kind: 'conversation', name: 'Director', description: `Director · ${inventory.running ? '応答中' : '待機中'}` };
}

export function agentLogSubject(agent: Agent, task: string | null): LogSubject | null {
  if (agent.kind === 'conversation') return { agent: agent.id };
  return task === null ? null : { task };
}
