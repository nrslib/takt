import assert from 'node:assert/strict';
import { AsyncResource } from 'node:async_hooks';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createHttp2Server } from 'node:http2';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { mock } from 'node:test';
import { pathToFileURL } from 'node:url';
import { importManagedModules } from '../../infra/managed-providers/package.ts';
import { runWithPiSessionDispatch, wrapPiDispatchFetch } from '../../infra/pi/session-dispatch.ts';
import { SessionDiscardedBeforeDispatch } from '../../shared/types/session-dispatch.ts';

const modules = realpathSync(process.argv[2] ?? 'node_modules');
const codingDist = join(modules, '@earendil-works/pi-coding-agent/dist');
const aiDist = join(modules, '@earendil-works/pi-ai/dist');
const [, ai] = await importManagedModules('pi', [join(codingDist, 'index.js'), join(aiDist, 'index.js')]);
const legacy = ['1.4.0', '1.5.0', '1.5.2'].includes(ai.PI_AI_VERSION);
const sessionId = 'resume-fixture';
const context = { messages: [{ role: 'user', content: 'old history', timestamp: 1 }] };
const base = {
  id: 'fixture', name: 'fixture', input: ['text'], reasoning: false,
  contextWindow: 8192, maxTokens: 1024,
  cost: { input: 1, output: 1, cacheRead: 0.1, cacheWrite: 1 },
};

let discarded;
let dispatches;
let calls;
let refuseRetry;
let flipOnResponse;
let strictFallback;
let authCalls = 0;
const guard = {
  validate(candidate) {
    if (discarded && candidate === sessionId) throw new SessionDiscardedBeforeDispatch(candidate);
  },
  markDispatched() { dispatches++; },
};
function reset({ retry = false, discardAfterResponse = false, strict = false } = {}) {
  discarded = false;
  dispatches = 0;
  calls = [];
  refuseRetry = retry;
  flipOnResponse = discardAfterResponse;
  strictFallback = strict;
}

async function handleRequest(request, response) {
  if (request.url === '/fixture-auth') {
    authCalls++;
    response.writeHead(204).end();
    return;
  }
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const body = Buffer.concat(chunks).toString();
  calls.push({
    path: request.url,
    old: body.includes('old history'),
    ...(request.url === '/messages' ? { envelope: JSON.parse(body) } : {}),
    signed: request.headers.authorization?.startsWith('AWS4-HMAC-SHA256') === true,
    strict: body.includes('"strict":true'),
  });
  const first = (refuseRetry || strictFallback) && calls.length === 1;
  if (first && flipOnResponse) discarded = true;
  const status = first && !strictFallback ? 429 : 400;
  const error = first ? (strictFallback ? 'The compiled grammar is too large' : 'first throttle') : 'fixture rejection';
  response.writeHead(status, {
    'content-type': 'application/json',
    'x-amzn-errortype': status === 429 ? 'ThrottlingException' : 'ValidationException',
    'x-amzn-requestid': 'fixture-attempt-' + calls.length,
    'retry-after': '0',
  }).end(JSON.stringify({ message: error, error: { code: status, message: error } }));
}
const server = createServer(handleRequest);
const http2Server = createHttp2Server(handleRequest);
const http2Sessions = new Set();
http2Server.on('session', (session) => {
  http2Sessions.add(session);
  session.once('close', () => http2Sessions.delete(session));
});
server.listen(0, '127.0.0.1');
http2Server.listen(0, '127.0.0.1');
await once(server, 'listening');
if (!http2Server.listening) await once(http2Server, 'listening');
const endpoint = 'http://127.0.0.1:' + server.address().port;
const http2Endpoint = 'http://127.0.0.1:' + http2Server.address().port;

async function streamFor(api) {
  return (await import(pathToFileURL(join(aiDist, 'api', api + '.js')).href)).stream;
}

try {
  const cases = [
    ['mistral-conversations', 'mistral'],
    ['pi-messages', 'radius'],
    ['google-generative-ai', 'google'],
    ['google-vertex', 'google-vertex'],
    ['bedrock-converse-stream', 'amazon-bedrock'],
    ['anthropic-messages', 'anthropic'],
    ['azure-openai-responses', 'azure-openai'],
    ['openai-completions', 'openai'],
    ['openai-responses', 'openai'],
  ];
  if (!legacy) cases.push(['google-interactions', 'google-ai-ultra']);
  for (const [api, provider] of cases) {
    const bedrock = provider === 'amazon-bedrock';
    const sdkGoogle = api === 'google-generative-ai' || api === 'google-vertex';
    const stream = await streamFor(api);
    const basePath = legacy && sdkGoogle ? '/v1beta' : provider === 'azure-openai' ? '/openai/v1' : '';
    const model = { ...base, api, provider, baseUrl: endpoint + basePath };
    const options = {
      sessionId,
      ...(bedrock ? {
        // Static fixture keys exercise the normal signing middleware on loopback.
        env: { AWS_ACCESS_KEY_ID: 'fixture', AWS_SECRET_ACCESS_KEY: 'fixture',
          AWS_REGION: 'us-east-1', AWS_BEDROCK_FORCE_HTTP1: '1', NO_PROXY: '127.0.0.1' },
      } : { apiKey: 'fixture', headers: { Authorization: 'Bearer fixture' } }),
    };
    const usesFetch = !bedrock && !(legacy && sdkGoogle);
    function run(onPayload, maxRetries = 0, overrides = {}) {
      return runWithPiSessionDispatch(guard, sessionId, () =>
        stream(overrides.model ?? model, overrides.context ?? context, {
          ...options, ...overrides.options, onPayload, maxRetries,
          ...(usesFetch ? { fetch: wrapPiDispatchFetch(globalThis.fetch) } : {}),
        }).result());
    }

    reset();
    await assert.rejects(
      run(() => { discarded = true; }).then((result) => {
        assert.fail(`${api} finished without a dispatch rejection (requests=${calls.length}, dispatches=${dispatches}): ${result.errorMessage}`);
      }),
      SessionDiscardedBeforeDispatch,
    );
    assert.equal(calls.length, 0, api);
    assert.equal(dispatches, 0, api);

    reset();
    const result = await run();
    assert.match(result.errorMessage, /fixture rejection/, api);
    assert.equal(calls.length, 1, api);
    assert.equal(calls[0].old, true, api);
    if (api === 'pi-messages') {
      assert.deepEqual(calls[0].envelope.context.messages, context.messages);
      assert.equal(calls[0].envelope.options.sessionId, sessionId);
    }
    if (bedrock) assert.equal(calls[0].signed, true);
    assert.equal(dispatches, 1, api);

    if (api !== 'pi-messages' && api !== 'mistral-conversations') {
      reset({ retry: true, discardAfterResponse: true });
      const resultBeforeRetry = await run(undefined, 1);
      assert.match(resultBeforeRetry.errorMessage, /first throttle/, api);
      assert.equal(calls.length, 1, api);
      assert.equal(dispatches, 1, api);
      if (bedrock) {
        assert.equal(resultBeforeRetry.stopReason, 'error');
        const failure = resultBeforeRetry.diagnostics?.find(({ type }) => type === 'bedrock_response_failure');
        assert.deepEqual(failure?.details, {
          status: 429, errorCode: 'ThrottlingException', requestId: 'fixture-attempt-1',
        });
      }

      reset({ retry: true });
      const normalRetry = await run(undefined, 1);
      assert.match(normalRetry.errorMessage, /fixture rejection/, api);
      assert.equal(calls.length, 2, api);
    }

    if (bedrock) {
      const strictModel = { ...model, compat: { supportsStrictMode: true } };
      const strictContext = { messages: [{
        role: 'system', content: '', timestamp: 0,
        toolsAdded: [{
          name: 'lookup', description: 'Lookup a fixture', parameters: { type: 'object', properties: {} },
          constrainedSampling: { type: 'json_schema', strict: 'prefer' },
        }],
      }, ...context.messages] };
      // Pi 1.4.0 predates the fallback from strict tools on a grammar error.
      for (const discardAfterResponse of ai.PI_AI_VERSION === '1.4.0' ? [] : [false, true]) {
        ai.cleanupSessionResources(sessionId);
        reset({ strict: true, discardAfterResponse });
        const outcome = await run(undefined, 0, { model: strictModel, context: strictContext });
        assert.equal(calls.length, discardAfterResponse ? 1 : 2, outcome.errorMessage);
        assert.ok(calls[0].strict);
        if (discardAfterResponse) {
          assert.match(outcome.errorMessage, /compiled grammar is too large/);
          const failure = outcome.diagnostics?.find(({ type }) => type === 'bedrock_response_failure');
          assert.deepEqual(failure?.details, {
            status: 400, errorCode: 'ValidationException', requestId: 'fixture-attempt-1',
          });
        } else {
          assert.equal(calls[1].strict, false);
        }
      }

      reset();
      const http2 = {
        model: { ...model, baseUrl: http2Endpoint },
        options: { env: { ...options.env, AWS_BEDROCK_FORCE_HTTP1: '0' } },
      };
      await assert.rejects(run(() => { discarded = true; }, 0, http2), SessionDiscardedBeforeDispatch);
      assert.equal(calls.length, 0);
      reset();
      await run(undefined, 0, http2);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].signed, true);

      const requireFromPi = createRequire(join(aiDist, 'api', 'bedrock-converse-stream.js'));
      const { NodeHttpHandler, NodeHttp2Handler } = requireFromPi('@smithy/node-http-handler');
      const observed = [];
      for (const [Handler, overrides] of [[NodeHttpHandler, {}], [NodeHttp2Handler, http2]]) {
        for (const discard of [false, true]) {
          reset();
          const configuring = Promise.withResolvers();
          const configured = Promise.withResolvers();
          const originalHandle = Handler.prototype.handle;
          const handle = mock.method(Handler.prototype, 'handle', function (...args) {
            this.configProvider = this.configProvider.then(async (configuration) => {
              configuring.resolve();
              await configured.promise;
              return configuration;
            });
            return originalHandle.apply(this, args);
          });
          try {
            const attempt = run(undefined, 0, overrides).then(
              () => false,
              (error) => {
                if (!(error instanceof SessionDiscardedBeforeDispatch)) throw error;
                return true;
              },
            );
            await Promise.race([
              configuring.promise,
              attempt.then(() => assert.fail(Handler.name + ' finished before resolving settings')),
            ]);
            discarded = discard;
            configured.resolve();
            const stopped = await attempt;
            observed.push({ handler: Handler.name, discard, stopped, requests: calls.length, dispatches });
            if (!discard) assert.ok(calls[0].signed);
          } finally {
            configured.resolve();
            handle.mock.restore();
          }
        }
      }
      assert.deepEqual(observed, [NodeHttpHandler, NodeHttp2Handler].flatMap(({ name: handler }) => [
        { handler, discard: false, stopped: false, requests: 1, dispatches: 1 },
        { handler, discard: true, stopped: true, requests: 0, dispatches: 0 },
      ]));
    }
  }

  const vertex = await streamFor('google-vertex');
  const googleRequire = createRequire(join(modules, '@google/genai/package.json'));
  const { GoogleAuth } = googleRequire('google-auth-library');
  for (const discard of [false, true]) {
    reset();
    authCalls = 0;
    const headers = mock.method(GoogleAuth.prototype, 'getRequestHeaders', async () => {
      await fetch(endpoint + '/fixture-auth');
      discarded = discard;
      return new Headers({ authorization: 'Bearer fixture' });
    });
    try {
      const execute = () => runWithPiSessionDispatch(guard, sessionId, async () => {
        const model = { ...base, api: 'google-vertex', provider: 'google-vertex', baseUrl: endpoint };
        await vertex(model, context, {
          project: 'fixture', location: 'us-central1', sessionId,
          ...(legacy ? {} : { fetch: wrapPiDispatchFetch(globalThis.fetch) }),
        }).result();
      });
      if (discard) await assert.rejects(execute(), SessionDiscardedBeforeDispatch);
      else await execute();
      assert.equal(authCalls, 1);
      assert.equal(calls.length, discard ? 0 : 1);
      assert.equal(dispatches, discard ? 0 : 1);
    } finally {
      headers.mock.restore();
    }
  }

  if (legacy) {
    await mkdir('.tmp', { recursive: true });
    const outside = await mkdtemp(join(process.cwd(), '.tmp', 'pi-google-outside-'));
    try {
      const copiedSource = join(outside, 'index.mjs');
      await copyFile(join(modules, '@google/genai/dist/node/index.mjs'), copiedSource);
      await symlink(modules, join(outside, 'node_modules'), 'junction');
      const { GoogleGenAI } = await import(pathToFileURL(copiedSource).href);
      const otherClient = new GoogleGenAI({ apiKey: 'fixture', httpOptions: { baseUrl: endpoint, apiVersion: '' } });
      reset();
      discarded = true;
      await runWithPiSessionDispatch(guard, sessionId, async () => {
        await assert.rejects(otherClient.models.generateContentStream({
          model: 'fixture', contents: 'old history',
        }), /fixture rejection/);
      });
      assert.equal(calls.length, 1, 'module outside the managed generation must stay uninstrumented');
      assert.equal(dispatches, 0);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  }

  const { CacheWarmer } = await import(pathToFileURL(join(codingDist, 'core/cache-warmer.js')).href);
  const radius = await streamFor('pi-messages');
  for (const discard of [false, true]) {
    reset();
    const bodies = [];
    const warmer = new CacheWarmer({
      streamSimple(model, history, options) {
        return radius(model, history, {
          ...options,
          fetch: wrapPiDispatchFetch(async (_input, init) => {
            bodies.push(JSON.parse(init.body));
            return new Response('fixture rejection', { status: 400 });
          }),
        });
      },
    }, { getBranch: () => [] }, () => 'always', async () => 'warm');
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    // Node's fake clock calls timers from tick(), outside the context in which
    // a real timer runs. Preserve the scheduling context for this fixture.
    const mockedSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (callback, delay, ...args) =>
      mockedSetTimeout(AsyncResource.bind(callback), delay, ...args);
    try {
      await runWithPiSessionDispatch(guard, sessionId, async () => {
        warmer.start({
          model: { ...base, api: 'pi-messages', provider: 'radius', baseUrl: endpoint, promptCache: { short: 300 } },
          context, options: { apiKey: 'fixture', sessionId },
        }, () => true);
      });
      discarded = discard;
      mock.timers.tick(280_000);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(bodies.length, discard ? 0 : 1);
      if (!discard) {
        assert.ok(JSON.stringify(bodies[0].context).includes('old history'));
        assert.equal(bodies[0].options.sessionId, sessionId);
      }
      assert.equal(dispatches, 0, 'cache warming is not a foreground dispatch');
    } finally {
      warmer.cancel();
      globalThis.setTimeout = mockedSetTimeout;
      mock.timers.reset();
    }
  }
  console.log('Pi transport dispatch passed');
} finally {
  server.closeAllConnections();
  server.close();
  for (const session of http2Sessions) session.destroy();
  http2Server.close();
}
