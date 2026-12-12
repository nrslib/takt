import { isScalar } from 'yaml';
import { ProjectConfigSchema } from '../../../core/models/config-schemas.js';
import { parseProjectConfigYaml, readProjectConfigYaml, updateProjectConfigYaml } from './configYaml.js';

export const ProjectConcurrencySchema = ProjectConfigSchema.shape.concurrency.unwrap();

export async function readProjectConcurrency(projectDirectory: string): Promise<number | null> {
  const { content } = await readProjectConfigYaml(projectDirectory);
  const value: unknown = parseProjectConfigYaml(content).toJS();
  return ProjectConfigSchema.shape.concurrency.parse(
    typeof value === 'object' && value !== null && 'concurrency' in value ? value.concurrency : undefined,
  ) ?? null;
}

export async function saveProjectConcurrency(projectDirectory: string, concurrency: number, lockDirectory: string,
  signal: AbortSignal): Promise<number> {
  const value = ProjectConcurrencySchema.parse(concurrency);
  await updateProjectConfigYaml(projectDirectory, lockDirectory, signal, ({ content }) => {
    const document = parseProjectConfigYaml(content);
    const current = document.get('concurrency', true);
    if (isScalar(current) && current.value === value) return content;
    if (isScalar(current) && current.anchor !== undefined) throw new Error('Concurrency has a YAML anchor');
    document.set('concurrency', value);
    return document.toString();
  });
  return value;
}
