import { randomUUID } from 'node:crypto';
import * as nodeModule from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { guardPiBedrockClient, piBedrockRequestDispatch } from './bedrock-dispatch.js';
import {
  currentPiSessionDispatch,
  fetchPiGoogleGeneration,
  isPiSessionDiscarded,
  runPiCacheRefresh,
} from './session-dispatch.js';

const registeredModules = new Map<string, (source: string) => string>();
const bridgeKey = `takt.pi.transport-dispatch.${randomUUID()}`;
let registered = false;

function replaceStatement(source: string, statement: string, replacement: string): string {
  const start = source.indexOf(statement);
  if (start === -1 || source.indexOf(statement, start + statement.length) !== -1) {
    throw new Error(`Unexpected managed Pi transport source: ${statement}`);
  }
  return source.slice(0, start) + replacement + source.slice(start + statement.length);
}

function bindDispatchHelpers(source: string, names: string): string {
  return `const { ${names} } = globalThis[Symbol.for(${JSON.stringify(bridgeKey)})];\n${source}`;
}

/** The two supported SDK versions use the same statements at these boundaries. */
function instrumentCodexTransport(source: string): string {
  function replace(statement: string, replacement: string): void {
    source = replaceStatement(source, statement, replacement);
  }

  replace('socket = new WebSocketCtor(url, { headers: wsHeaders });',
    'currentPiSessionDispatch()?.validate(); socket = new WebSocketCtor(url, { headers: wsHeaders });');
  replace('socket.send(JSON.stringify({ type: "response.create", ...requestBody }));',
    'currentPiSessionDispatch()?.validate(); socket.send(JSON.stringify({ type: "response.create", ...requestBody })); currentPiSessionDispatch()?.markDispatched();');

  replace('let startEmitted = false;', 'let startEmitted = false; let previousTransportError;');
  replace('const aborted = options?.signal?.aborted;',
    'if (isPiSessionDiscarded(error)) throw previousTransportError ?? error; previousTransportError = error; const aborted = options?.signal?.aborted;');
  replace('let lastError;', 'let lastError; let retryableResponse;');
  replace('response = await (options?.fetch ?? globalThis.fetch)(resolveCodexUrl(model.baseUrl), {',
    'currentPiSessionDispatch()?.validate(); const request = (options?.fetch ?? globalThis.fetch)(resolveCodexUrl(model.baseUrl), {');
  replace('signal: combinedSignal.signal,\n                        });',
    'signal: combinedSignal.signal,\n                        });\n                        currentPiSessionDispatch()?.markDispatched();\n                        response = await request;');
  replace('const retryAfterDelayMs = getRetryAfterDelayMs(response.headers);',
    'if (currentPiSessionDispatch()) retryableResponse = new Response(errorText, { status: response.status, statusText: response.statusText }); const retryAfterDelayMs = getRetryAfterDelayMs(response.headers);');
  replace('lastError = error instanceof Error ? error : new Error(String(error));',
    `if (isPiSessionDiscarded(error)) {
        if (!retryableResponse) throw lastError ?? previousTransportError ?? error;
        const info = await parseErrorResponse(retryableResponse);
        throw new Error(info.friendlyMessage || info.message);
      }
      retryableResponse = undefined;
      lastError = error instanceof Error ? error : new Error(String(error));`);

  return bindDispatchHelpers(source, 'currentPiSessionDispatch, isPiSessionDiscarded');
}

export function usesLegacyPiGoogleTransport(version: string): boolean {
  return version === '1.4.0' || version === '1.5.0' || version === '1.5.2';
}

function instrumentBedrockTransport(source: string, version: string): string {
  source = replaceStatement(source, 'let responseRequestId;', 'let responseRequestId; let restoreDispatchError;');
  source = replaceStatement(source, 'const client = new BedrockRuntimeClient(config);',
    'const client = new BedrockRuntimeClient(config); restoreDispatchError = guardPiBedrockClient(client);');
  const finalize = version === '1.4.0' ? 'for (const block of output.content) {' : 'flushOpenBlocks(openBlocks, output);';
  source = replaceStatement(source, `catch (error) {\n            ${finalize}`,
    `catch (failure) {\n            const error = restoreDispatchError?.(failure) ?? failure;\n            ${finalize}`);
  return bindDispatchHelpers(source, 'guardPiBedrockClient');
}

function instrumentBedrockHttpHandlers(source: string): string {
  // Configuration and the HTTP/1.1 agent can resolve asynchronously inside handle().
  // Check before allocating per-request resources and mark only once the request starts.
  source = replaceStatement(source, 'socketWarningTimeoutId = timing.setTimeout(() => {',
    'const taktDispatch = piBedrockRequestDispatch(request); taktDispatch?.validate(); socketWarningTimeoutId = timing.setTimeout(() => {');
  source = replaceStatement(source, 'req.on("error", (err) => {',
    'taktDispatch?.markDispatched(); req.on("error", (err) => {');
  source = replaceStatement(source, 'const ref = useIsolatedSession',
    'const taktDispatch = piBedrockRequestDispatch(request); taktDispatch?.validate(); const ref = useIsolatedSession');
  source = replaceStatement(source, 'if (effectiveRequestTimeout) {',
    'taktDispatch?.markDispatched(); if (effectiveRequestTimeout) {');
  return bindDispatchHelpers(source, 'piBedrockRequestDispatch');
}

function instrumentProviderRetry(source: string): string {
  source = replaceStatement(source, 'let retriesRemaining = maxRetries;', 'let retriesRemaining = maxRetries; let previousAttemptError;');
  source = replaceStatement(source, 'throw createAbortError();\n            if (',
    'throw createAbortError();\n            if (isPiSessionDiscarded(error)) throw previousAttemptError ?? error;\n            if (');
  source = replaceStatement(source, 'retriesRemaining--;', 'previousAttemptError = error; retriesRemaining--;');
  return bindDispatchHelpers(source, 'isPiSessionDiscarded');
}

function instrumentGoogleTransport(source: string, legacy: boolean): string {
  if (legacy) {
    source = replaceStatement(source,
      'response = await fetch(url, Object.assign(Object.assign({}, requestInit), { signal: attempt.signal }));',
      'response = await fetchPiGoogleGeneration(fetch, url, Object.assign(Object.assign({}, requestInit), { signal: attempt.signal }));');
  }
  source = replaceStatement(source, 'return pRetry(runFetch, {', 'let previousAttemptError; return pRetry(runFetch, {');
  source = replaceStatement(source, 'onFailedAttempt: (info) => {\n                var _a;',
    'onFailedAttempt: (info) => {\n                var _a;\n                if (isPiSessionDiscarded(info.error ?? info)) throw previousAttemptError ?? info.error ?? info;\n                previousAttemptError = info.error ?? info;');
  return bindDispatchHelpers(source, legacy ? 'fetchPiGoogleGeneration, isPiSessionDiscarded' : 'isPiSessionDiscarded');
}

function instrumentCacheWarmer(source: string): string {
  source = replaceStatement(source, 'const message = await this.models', 'const message = await runPiCacheRefresh(() => this.models');
  source = replaceStatement(source, '.result();', '.result());');
  return bindDispatchHelpers(source, 'runPiCacheRefresh');
}

/** Register before the verified Pi entry points can load these modules. */
export function registerPiTransportDispatchHooks(
  codingEntry: string,
  aiEntry: string,
  googleEntry: string,
  bedrockHttpHandlers: readonly string[],
  version: string,
): void {
  const aiDirectory = dirname(aiEntry);
  registeredModules.set(pathToFileURL(join(aiDirectory, 'api', 'openai-codex-responses.js')).href, instrumentCodexTransport);
  registeredModules.set(pathToFileURL(join(aiDirectory, 'api', 'bedrock-converse-stream.js')).href,
    (source) => instrumentBedrockTransport(source, version));
  for (const handler of bedrockHttpHandlers) {
    registeredModules.set(pathToFileURL(handler).href, instrumentBedrockHttpHandlers);
  }
  registeredModules.set(pathToFileURL(join(aiDirectory, 'utils', 'provider-retry.js')).href, instrumentProviderRetry);
  registeredModules.set(pathToFileURL(join(dirname(codingEntry), 'core', 'cache-warmer.js')).href, instrumentCacheWarmer);
  registeredModules.set(pathToFileURL(googleEntry).href,
    (source) => instrumentGoogleTransport(source, usesLegacyPiGoogleTransport(version)));
  if (registered) return;
  // SDK files are loaded by Node, even when TAKT runs through a source loader.
  // Resolve the same request-local state without loading TAKT a second time.
  Object.defineProperty(globalThis, Symbol.for(bridgeKey), {
    value: Object.freeze({
      currentPiSessionDispatch, fetchPiGoogleGeneration, guardPiBedrockClient,
      isPiSessionDiscarded, piBedrockRequestDispatch, runPiCacheRefresh,
    }),
  });
  nodeModule.registerHooks({
    load(url, context, nextLoad) {
      const loaded = nextLoad(url, context);
      const instrument = registeredModules.get(url);
      if (instrument === undefined) return loaded;
      if ((loaded.format !== 'module' && loaded.format !== 'commonjs') || loaded.source === undefined || loaded.source === null) {
        throw new Error(`Managed Pi source is unavailable: ${url}`);
      }
      const source = typeof loaded.source === 'string' ? loaded.source : new TextDecoder().decode(loaded.source);
      return { ...loaded, source: instrument(source) };
    },
  });
  registered = true;
}
