export const DIRECTOR: typeof import('../../../src/features/web-ui/director-api.js').DIRECTOR_ID = 'director';

export function managerTargetLabel(name: string): string {
  return `Manager | ${name}`;
}
