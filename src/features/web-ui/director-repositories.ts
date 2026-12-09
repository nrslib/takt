import { conversationId } from '../../infra/conversations/identity.js';
import { DaemonRouting, routeAssignment } from '../daemon/routing.js';

export async function currentRepositoryOwners(routing: DaemonRouting, onReadError: (error: unknown) => void): Promise<Map<string, string>> {
  const routes = await routing.routes(onReadError);
  return new Map(routes.map((route) => [route.repositoryDirectory, conversationId(routeAssignment(route))]));
}
