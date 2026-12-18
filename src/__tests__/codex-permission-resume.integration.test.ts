vi.mock('../infra/managed-providers/loader.js', () => import('./helpers/managed-sdk.js'));
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readCodexCurrentPermission } from '../infra/codex/current-permission.js';
import { CodexProvider } from '../infra/providers/codex.js';
import { runPhase1WithEmptyRecovery, type Phase1Attempt } from '../core/workflow/engine/phase1-empty-recovery.js';
import type { StreamEvent } from '../shared/types/provider.js';

describe.skipIf(process.platform === 'win32')('current Codex permissions through native CLI', () => {
  let root: string;
  let executable: string;
  let state: string;
  let log: string;
  let env: Record<string, string>;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'takt-current-permission-'));
    executable = join(root, 'codex');
    state = join(root, 'permission.json');
    log = join(root, 'calls.jsonl');
    mkdirSync(join(root, 'home'));
    env = { PATH: process.env.PATH!, HOME: root, CODEX_HOME: join(root, 'home') };
    vi.stubEnv('HOME', root);
    vi.stubEnv('CODEX_HOME', env.CODEX_HOME);
    writeFileSync(executable, `#!${process.execPath}
const fs=require('node:fs'),readline=require('node:readline'),path=require('node:path');
const root=process.env.HOME,state=JSON.parse(fs.readFileSync(path.join(root,'permission.json'),'utf8'));
const log=v=>fs.appendFileSync(path.join(root,'calls.jsonl'),JSON.stringify(v)+'\\n');
log({pid:process.pid,args:process.argv.slice(2)});
if(state.mode==='hang' && process.argv.includes('app-server')) {
 const child=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
 log({pid:child.pid});
}
if(process.argv.includes('app-server')) {
 const input=readline.createInterface({input:process.stdin});
 input.on('line',line=>{
  const q=JSON.parse(line); log({method:q.method,params:q.params});
  if(state.mode==='hang')return;
  if(state.mode==='exit')process.exit(23);
  if(state.mode==='invalid'){console.log('{');return;}
  if(q.id===undefined)return;
  if(state.mode==='rpc-error'){console.log(JSON.stringify({id:q.id,error:{code:-1,message:'sensitive'}}));return;}
  const result=q.id===1?{}:q.method==='config/read'?{config:{default_permissions:state.name??null,mcp_servers:state.servers??{}}}:
   {thread:{ephemeral:true},activePermissionProfile:state.active??null,sandbox:state.policy};
  console.log(JSON.stringify({id:q.id,result}));
 });
} else {
 console.log(JSON.stringify({type:'thread.started',thread_id:state.thread??'same-session'}));
 console.log(JSON.stringify({type:'item.completed',item:{id:'msg',type:'agent_message',text:'done'}}));
 console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:1,output_tokens:1,cached_input_tokens:0}}));
}
`, { mode: 0o700 });
    vi.stubEnv('TAKT_CODEX_CLI_PATH', executable);
    writeFileSync(state, JSON.stringify({ name: 'writer' }));
  });
  afterEach(() => { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });
  const calls = () => readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as {
    pid?: number; args?: string[]; method?: string; params?: Record<string, unknown>;
  });
  const read = (abortSignal?: AbortSignal) => readCodexCurrentPermission({
    executablePath: executable, cwd: root, env, configOverrides: [], abortSignal,
  });
  const assertClosed = () => {
    for (const call of calls()) if (call.pid !== undefined) expect(() => process.kill(call.pid!, 0)).toThrow();
  };

  it('uses updated default selection on the same SDK session after reports and fresh report retry', async () => {
    const agent = new CodexProvider().setup({ name: 'coder' });
    const base = { cwd: root, childProcessEnv: env, providerOptions: { codex: { permissionControl: 'codex' as const } } };
    const first = await agent.call('Implement', { ...base, executionPhase: 1 });
    expect(first.error).toBeUndefined();
    expect(first).toMatchObject({ status: 'done', sessionId: 'same-session' });
    const report = await agent.call('Report', { ...base, executionPhase: 2, sessionId: first.sessionId });
    expect(report.status).toBe('done');
    expect(await agent.call('Resume', { ...base, executionPhase: 1, sessionId: first.sessionId })).toMatchObject({ status: 'done', sessionId: first.sessionId });
    writeFileSync(state, JSON.stringify({ name: 'reader' }));
    expect(await agent.call('Retry', { ...base, executionPhase: 1, sessionId: first.sessionId })).toMatchObject({ status: 'done', sessionId: first.sessionId });
    writeFileSync(state, JSON.stringify({ name: 'writer', thread: 'report-session' }));
    const fresh = await agent.call('Fresh report', { ...base, executionPhase: 2 });
    expect(fresh).toMatchObject({ status: 'done', sessionId: 'report-session' });
    expect(await agent.call('Resume report session', { ...base, executionPhase: 1, sessionId: fresh.sessionId })).toMatchObject({ status: 'done', sessionId: fresh.sessionId });
    writeFileSync(state, JSON.stringify({ name: 'reader', thread: 'report-session' }));
    expect(await agent.call('Restricted retry', { ...base, executionPhase: 1, sessionId: fresh.sessionId })).toMatchObject({ status: 'done', sessionId: fresh.sessionId });
    const exec = calls().filter((call) => call.args?.includes('exec')).map((call) => call.args!);
    expect(exec).toHaveLength(7);
    expect(exec[1]).toContain('read-only');
    expect(exec[2]).toContain('default_permissions="writer"');
    expect(exec[3]).toContain('default_permissions="reader"');
    expect(exec[4]).toContain('read-only');
    expect(exec[5]).toContain('default_permissions="writer"');
    expect(exec[6]).toContain('default_permissions="reader"');
    for (const index of [2,3,5,6]) {
      const args=exec[index]!;
      expect(args.slice(args.indexOf('resume'),args.indexOf('resume')+2)).toEqual(['resume',index<4?'same-session':'report-session']);
      expect(args).not.toContain('--sandbox');
    }
  });

  it('obtains effective defaults with an ephemeral native thread and no model turn', async () => {
    const policy = { type: 'workspaceWrite', writableRoots: ['/extra'], networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true };
    writeFileSync(state, JSON.stringify({ policy, servers: { ambient: { enabled: true } } }));
    expect(await read()).toEqual({ kind: 'sandbox', policy });
    expect(calls().filter((call)=>call.method).map((call)=>call.method)).toEqual(['initialize','initialized','config/read','thread/start']);
    expect(calls().find((call)=>call.method==='thread/start')?.params).toMatchObject({
      ephemeral: true, cwd: root, approvalPolicy: 'never',
      config: { mcp_servers: { ambient: { enabled: false } }, features: { hooks: false } },
    });
    assertClosed();
  });

  it.each([
    { mode: 'workspace-write', policy: { type: 'workspaceWrite', writableRoots: ['/extra'], networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true } },
    { mode: 'read-only', policy: { type: 'readOnly', networkAccess: false } },
    { mode: 'danger-full-access', policy: { type: 'dangerFullAccess' } },
  ])('passes the current $mode sandbox through Provider and SDK to exec', async ({ mode, policy }) => {
    writeFileSync(state, JSON.stringify({ policy }));
    const response = await new CodexProvider().setup({ name: 'coder' }).call('Resume', {
      cwd: root, executionPhase: 1, sessionId: 'same-session', childProcessEnv: env,
      providerOptions: { codex: { permissionControl: 'codex' } },
    });
    expect(response).toMatchObject({ status: 'done', sessionId: 'same-session' });
    const args = calls().find((call) => call.args?.includes('exec'))!.args!;
    expect(args.slice(args.indexOf('--sandbox'), args.indexOf('--sandbox') + 2)).toEqual(['--sandbox', mode]);
    expect(args.slice(args.indexOf('resume'), args.indexOf('resume') + 2)).toEqual(['resume', 'same-session']);
    if (mode === 'workspace-write') {
      expect(args).toContain('sandbox_workspace_write.writable_roots=["/extra"]');
      expect(args).toContain('sandbox_workspace_write.network_access=false');
      expect(args).toContain('sandbox_workspace_write.exclude_tmpdir_env_var=true');
      expect(args).toContain('sandbox_workspace_write.exclude_slash_tmp=true');
    }
  });

  it.each(['invalid','rpc-error','exit'] as const)('stops before exec when native acquisition fails: %s', async (mode) => {
    writeFileSync(state, JSON.stringify({ mode }));
    const result=await new CodexProvider().setup({name:'coder'}).call('Resume',{
      cwd:root,sessionId:'same-session',executionPhase:1,childProcessEnv:env,providerOptions:{codex:{permissionControl:'codex'}},
    });
    expect(result).toMatchObject({status:'error',failureCategory:'provider_error'});
    expect(calls().some((call)=>call.args?.includes('exec'))).toBe(false);
    assertClosed();
  });

  it('preserves the saved session without retry when native acquisition is externally aborted', async () => {
    writeFileSync(state, JSON.stringify({ mode: 'hang' }));
    const controller = new AbortController();
    const events: StreamEvent[] = [];
    const sessions = new Map([['coder:codex', 'same-session']]);
    const agent = new CodexProvider().setup({ name: 'coder' });
    const execute = vi.fn((attempt: Phase1Attempt) => agent.call(attempt.instruction, {
      cwd: root, sessionId: attempt.sessionId, executionPhase: 1, childProcessEnv: env,
      abortSignal: controller.signal, onStream: (event) => events.push(event),
      providerOptions: { codex: { permissionControl: 'codex' } },
    }));
    const discardSession = vi.fn((sessionId: string | undefined) => {
      if (sessions.get('coder:codex') === sessionId) sessions.delete('coder:codex');
    });
    const pending = runPhase1WithEmptyRecovery({
      instruction: 'Resume', initialSessionId: sessions.get('coder:codex'), execute, discardSession,
    });
    await vi.waitFor(() => expect(calls().some((call) => call.method === 'initialize')).toBe(true));
    controller.abort(new Error('Workflow cancelled'));
    const result = await pending;
    expect(result.response).toMatchObject({ status: 'error', failureCategory: 'external_abort', sessionId: 'same-session' });
    expect(result.finalAttempt.sequence).toBe(1);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(discardSession).not.toHaveBeenCalled();
    expect(sessions.get('coder:codex')).toBe('same-session');
    expect(events.filter((event) => event.type === 'result')).toEqual([
      expect.objectContaining({ data: expect.objectContaining({ success: false, failureCategory: 'external_abort' }) }),
    ]);
    expect(calls().some((call) => call.args?.includes('exec'))).toBe(false);
    await vi.waitFor(assertClosed);
  });

  it.each([
    { reason: new Error('Workflow cancelled'), category: 'external_abort' },
    { reason: new Error('Part timeout after 2500ms'), category: 'part_timeout' },
  ])('classifies an already aborted signal as $category without starting native acquisition', async ({ reason, category }) => {
    const events: StreamEvent[] = [];
    const result = await new CodexProvider().setup({ name: 'coder' }).call('Resume', {
      cwd: root, sessionId: 'same-session', executionPhase: 1, childProcessEnv: env,
      abortSignal: AbortSignal.abort(reason), onStream: (event) => events.push(event),
      providerOptions: { codex: { permissionControl: 'codex' } },
    });
    expect(result).toMatchObject({ status: 'error', failureCategory: category, sessionId: 'same-session' });
    expect(events.filter((event) => event.type === 'result')).toEqual([
      expect.objectContaining({ data: expect.objectContaining({ success: false, failureCategory: category }) }),
    ]);
    expect(existsSync(log)).toBe(false);
  });

  it('returns when the native executable cannot start', async () => {
    rmSync(executable);
    await expect(read()).rejects.toThrow();
    expect(existsSync(log)).toBe(false);
  });

  it('terminates the native process group when acquisition times out', async () => {
    writeFileSync(state, JSON.stringify({ mode: 'hang' }));
    await expect(read()).rejects.toThrow();
    await vi.waitFor(assertClosed);
  }, 40_000);
});
