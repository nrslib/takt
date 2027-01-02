import { z } from 'zod/v4';

const reference = z.string().regex(/^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/, 'Credentials require an environment variable reference');
export const RemoteCredentialsConfigSchema = z.object({
  git: reference.optional(), gh: reference.optional(),
  providers: z.object({ anthropic: reference.optional(), openai: reference.optional(), gemini: reference.optional(),
    google: reference.optional(), groq: reference.optional(), openrouter: reference.optional(),
    copilot: reference.optional(), kiro: reference.optional(), opencode: reference.optional(), cursor: reference.optional() }).strict().optional(),
}).strict();
export type RemoteCredentialsConfig = z.infer<typeof RemoteCredentialsConfigSchema>;

export const GithubAccountSchema = z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/);
export const ManagerIdSchema = z.string().regex(/^manager-[a-f0-9]{64}$/);

const RemoteWorkerRepositoryPatternSchema = z.string().trim()
  .regex(/^[\w.-]+(?:\/[\w.-]+)*\/(?:\*|[\w.-]+)$/, 'Repositories require owner/repository or owner/*')
  .refine((pattern) => !/\.git$/i.test(pattern), 'Repositories must not end with .git')
  .refine((pattern) => !pattern.split('/').some((segment) => segment === '.' || segment === '..'),
    'Repositories must not contain . or .. as a path segment');

export const DaemonConfigSchema = z.object({
  manager_github_accounts: z.record(ManagerIdSchema, GithubAccountSchema).optional(),
  builtin_worker: z.object({ concurrency: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional() }).strict().optional(),
  remote_worker: z.object({ host: z.string().min(1), port: z.number().int().min(0).max(65535),
    credentials: RemoteCredentialsConfigSchema.optional(),
    exclude_repositories: z.array(RemoteWorkerRepositoryPatternSchema).optional() }).strict().optional(),
}).strict();
