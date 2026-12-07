import { z } from 'zod/v4';

const workerStatus = z.enum(['ready', 'connected', 'disconnected']);
const worker = z.object({
  name: z.string().min(1),
  kind: z.enum(['builtin', 'remote']),
  status: workerStatus,
  registrationGeneration: z.string().optional(),
}).strict();
const assignment = z.object({
  projectId: z.string().min(1),
  taskName: z.string().min(1),
  workerName: z.string().min(1),
  registrationGeneration: z.string().optional(),
}).strict();

export const WorkerPoolInspectionSchema = z.object({
  workers: z.array(worker),
  assignments: z.array(assignment),
}).strict();

export type WorkerPoolInspection = z.infer<typeof WorkerPoolInspectionSchema>;
export type InspectedWorker = z.infer<typeof worker>;
export type WorkerPoolInspector = () => Promise<WorkerPoolInspection>;
