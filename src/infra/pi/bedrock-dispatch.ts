import { currentPiSessionDispatch, isPiSessionDiscarded } from './session-dispatch.js';

type RequestHandler = { handle(request: object, ...args: unknown[]): Promise<unknown> };
type Attempt = (args: unknown) => Promise<unknown>;
interface BedrockClient {
  config: { requestHandler: RequestHandler };
  middlewareStack: {
    addRelativeTo(middleware: (next: Attempt) => Attempt, options: {
      name: string;
      relation: 'after';
      toMiddleware: string;
    }): void;
  };
}

const requests = new WeakMap<object, NonNullable<ReturnType<typeof currentPiSessionDispatch>>>();

export function piBedrockRequestDispatch(request: object): ReturnType<typeof currentPiSessionDispatch> {
  return requests.get(request);
}

/** Keep the SDK's selected transport and its own retry strategy. */
export function guardPiBedrockClient(client: BedrockClient): (error: unknown) => unknown {
  const dispatch = currentPiSessionDispatch();
  if (dispatch === undefined) return (error) => error;

  const handler = client.config.requestHandler;
  const send: RequestHandler['handle'] = async (request, ...args) => {
    requests.set(request, dispatch);
    try {
      return await handler.handle(request, ...args);
    } finally {
      requests.delete(request);
    }
  };
  client.config.requestHandler = new Proxy(handler, {
    get(target, key) {
      if (key === 'handle') return send;
      const value: unknown = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  // Observe the deserialized error inside the SDK's retry loop. Returning it
  // only after the adapter exits its own fallback loop avoids retrying it again.
  let previousError: unknown;
  client.middlewareStack.addRelativeTo((next) => async (args) => {
    try {
      return await next(args);
    } catch (error) {
      if (!isPiSessionDiscarded(error)) previousError = error;
      throw error;
    }
  }, { name: 'taktPiSessionDispatch', relation: 'after', toMiddleware: 'retryMiddleware' });
  return (error) => isPiSessionDiscarded(error) ? previousError ?? error : error;
}
