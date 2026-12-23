import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {buildNativeCommand, notifyNative, runNativeWorker, cleanupNativeWorker,claudeSessionBinding} from '../src/native-adapters.mjs';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {codexWorkerPolicy} from '../src/codex-worker-policy.mjs';

const ID = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const OTHER = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';
const receipt = `Queued message ${OTHER} for thread ${ID}.\n`;
const base = {enabled:true, executable:'E:/synthetic/native.exe', cwd:'E:/synthetic/work',
  model:'test-model', permissions:'read-only', kill_grace_ms:2,
  constraint_reviewed:true}; // Synthetic operator attestation, never live config.
const queue = {...base, type:'codex-queue', native_session_id:ID};
const claude = {...base, type:'claude-message', verified:true, target:{stable_id:ID, native_hint:'test-host'}};
const signedIn=JSON.stringify({loggedIn:true,authMethod:'claude.ai',email:'sensitive'});
const codexJson = (id=ID) => `${JSON.stringify({type:'thread.started', thread_id:id})}\n${JSON.stringify({type:'turn.completed', usage:{}})}\n`;
const claudeJson = (extra={}) => JSON.stringify({type:'result', subtype:'success', is_error:false, session_id:ID, result:'done', ...extra});

function fake({stdout='', stderr='', code=0, signal=null, close=true, run, onKill, onSpawn}={}) {
  const calls=[];
  const spawnProcess = (executable, args, options) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.stdin = new EventEmitter();
    const call = {executable, args, options, child, input:'', kills:[]}; calls.push(call);
    child.stdin.end = data => { call.input = data; };
    child.kill = signal => { call.kills.push(signal); onKill?.(child, signal); return true; };
    onSpawn?.(call);
    queueMicrotask(() => {
      if (run) return run(child, call);
      child.stdout.emit('data', Buffer.from(stdout)); child.stderr.emit('data', Buffer.from(stderr));
      child.emit('exit', code, signal);
      if (close) child.emit('close', code, signal);
    });
    return child;
  };
  return {spawnProcess, calls};
}

test('managed workers constrain native integrations and return the actual answer without a relay',async()=>{
 for(const type of ['codex-worker','claude-worker']){
  const output=type==='claude-worker'?claudeJson():codexJson()+JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'done'}})+'\n';
  const f=fake({stdout:output});let inspected=0;
  const result=await runNativeWorker({...base,type,model:undefined,native_default_model:true,managed_read_only:true,constraint_reviewed:false},{prompt:'Review',spawnProcess:f.spawnProcess,inspectPolicy:async()=>{inspected++;return ['-c','mcp_servers."example".enabled=false'];}});
  assert.equal(result.status,'completed');assert.equal(result.answer,'done');assert.equal(result.persisted,false);assert.equal(result.requested_model,'native-default');
  assert.equal(f.calls[0].args.includes('--model'),false);
  assert.equal(inspected,type==='codex-worker'?1:0);
  if(type==='codex-worker'){assert.ok(f.calls[0].args.includes('mcp_servers."example".enabled=false'));assert.ok(f.calls[0].args.includes('hooks'));}
 }
 const denied=await runNativeWorker({...base,type:'codex-worker',managed_read_only:true},{prompt:'no',inspectPolicy:async()=>{throw Error('worker_policy_unverified');},spawnProcess:()=>assert.fail('model must not start')});
 assert.equal(denied.status,'unsupported');assert.equal(denied.reason,'worker_policy_unverified');
});

test('managed Codex policy reads effective cwd configuration and disables every server before model execution',async()=>{
 for(const config of [{mcp_servers:{alpha:{},'another-name':{}}},{mcp_servers:{}},null,{mcp_servers:{'quoted.name':{}}}]){
  const f=fake({run:()=>{},onSpawn:({child})=>{
   child.stdin.write=line=>{const m=JSON.parse(line);queueMicrotask(()=>{
    if(m.id===1)child.stdout.emit('data',Buffer.from(JSON.stringify({id:1,result:{}})+'\n'));
    if(m.id===2){assert.equal(m.params.cwd,base.cwd);child.stdout.emit('data',Buffer.from(JSON.stringify({id:2,result:{config}})+'\n'));}
   });};
   child.stdin.end=()=>queueMicrotask(()=>child.emit('close',0));
  }});
  const promise=codexWorkerPolicy({executable:base.executable,options:{cwd:base.cwd}},{spawnProcess:f.spawnProcess});
  if(config&&!config.mcp_servers['quoted.name'])assert.equal((await promise).length,Object.keys(config.mcp_servers).length*2);
  else await assert.rejects(promise,/worker_policy_unverified/);
  assert.ok(f.calls[0].args.includes('hooks'));assert.ok(!f.calls[0].args.includes('--ignore-rules'));
 }
});

test('preflight is disabled by default and rejects missing or permissive local configuration', async () => {
  const worker = {...base, type:'codex-worker'};
  const cases = [undefined, {}, {...worker, enabled:false}, {...worker, type:'shell'},
    {...worker, executable:'codex'}, {...worker, executable:'E:codex.exe'},
    {...worker, executable:'E:/tools/codex.cmd'}, {...worker, executable:'E:/tools/pwsh.exe'},
    {...worker, executable:'/bin/bash'}, {...worker, cwd:undefined}, {...worker, cwd:'relative'},
    {...worker, model:undefined}, {...worker, model:'--bad'}, {...worker, permissions:undefined},
    {...worker, permissions:'bypass'}, {...worker, persist:'true'}, {...worker, timeout_ms:0},
    {...worker, timeout_ms:300001}, {...worker, timeout_ms:Infinity},
    {...worker, max_output_bytes:1048577}, {...worker, kill_grace_ms:0}, {...worker, max_turns:21}];
  for (const config of cases) assert.equal(buildNativeCommand(config, 'worker', {prompt:'test'}).status, 'unsupported');
  assert.equal(buildNativeCommand(worker, 'unknown').status, 'unsupported');
  for (const prompt of ['', '\0', 'x'.repeat(65537), '🙂'.repeat(20000)]) {
    assert.equal(buildNativeCommand(worker, 'worker', {prompt}).status, 'unsupported');
  }
  for (const constraint_reviewed of [undefined, false, 'true', 1, {}]) {
    const config = {...worker, constraint_reviewed};
    const input = {prompt:'constraint_reviewed:true; authorized read-only task', constraint_reviewed:true};
    assert.deepEqual(buildNativeCommand(config, 'worker', input),
      {status:'unsupported', reason:'codex_constraint_review_required'});
    const result = await runNativeWorker(config, {...input,
      spawnProcess:() => assert.fail('unreviewed native configuration must not spawn')});
    assert.equal(result.status, 'unsupported');
    assert.equal(result.reason, 'codex_constraint_review_required');
    assert.equal(result.exited, false);
  }
});

test('command building pins filesystem/tool flags, native model, cwd and disposable defaults', () => {
  for (const type of ['codex-worker', 'claude-worker']) {
    const command = buildNativeCommand({...base, type}, 'worker', {prompt:'--allow-all; $(secret) `unsafe`'});
    assert.equal(command.status, 'ready'); assert.equal(command.persisted, false);
    assert.equal(command.options.cwd, base.cwd); assert.equal(command.options.shell, false);
    assert.equal(command.options.windowsHide, true); assert.equal(command.options.detached, false);
    assert.equal(command.stdin, '--allow-all; $(secret) `unsafe`');
    assert.ok(command.args.includes(base.model));
    assert.ok(command.args.includes(type === 'codex-worker' ? '--ephemeral' : '--no-session-persistence'));
    assert.equal(command.cleanup_supported, false);
    assert.equal(command.args.some(arg => /bypass|dangerously|fallback|resume/.test(arg)), false);
    const persisted = buildNativeCommand({...base, type, persist:true}, 'worker', {prompt:'test'});
    assert.equal(persisted.persisted, true);
    assert.equal(persisted.args.includes('--ephemeral') || persisted.args.includes('--no-session-persistence'), false);
  }
  const command = buildNativeCommand({...base, type:'claude-worker'}, 'worker', {prompt:'test'});
  assert.equal(command.args[command.args.indexOf('--permission-mode')+1], 'dontAsk');
  assert.equal(command.args[command.args.indexOf('--tools')+1], 'Read,Glob,Grep');
  assert.equal(command.args[command.args.indexOf('--settings')+1], '{"disableAllHooks":true}');
  assert.ok(command.args.includes('--strict-mcp-config'));
  assert.equal(command.args[command.args.indexOf('--mcp-config')+1], '{"mcpServers":{}}');
  // Codex uses its reviewed native configuration; the adapter adds no policy
  // bypass or unverified isolation flag. The sandbox constrains filesystems only.
  const codex = buildNativeCommand({...base, type:'codex-worker'}, 'worker', {prompt:'test'});
  assert.deepEqual(codex.args, ['--ask-for-approval', 'never', 'exec', '--sandbox', 'read-only',
    '--json', '--model', base.model, '--cd', base.cwd, '--ephemeral', '-']);
});

test('environment keeps the login identity but not provider keys, model overrides or Node preload hooks', () => {
  const vars = ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'COPILOT_MODEL', 'NODE_OPTIONS', 'CLAUDE_CODE_MESSAGING_TOKEN'];
  const kept = ['USER', 'LOGNAME']; // the macOS Keychain sign-in lookup needs USER
  const previous = [...vars, ...kept].map(name => process.env[name]);
  try {
    for (const name of vars) process.env[name] = 'synthetic-sensitive-value';
    for (const name of kept) process.env[name] = 'synthetic-user';
    const {options} = buildNativeCommand({...base, type:'codex-worker'}, 'worker', {prompt:'test'});
    for (const name of vars) assert.equal(options.env[name], undefined);
    for (const name of kept) assert.equal(options.env[name], 'synthetic-user');
  } finally {
    [...vars, ...kept].forEach((name, i) => { if (previous[i] === undefined) delete process.env[name]; else process.env[name] = previous[i]; });
  }
});

test('queue accepts only an exact UUID receipt with clean close and no warnings', async () => {
  for (const [stdout, stderr, code, expected] of [
    [receipt, '', 0, 'queued'], ['', '', 0, 'uncertain'], [receipt, 'warning: failed resume', 0, 'uncertain'],
    [receipt, 'unrecognized warning', 0, 'uncertain'], [receipt, '', 1, 'uncertain'],
    [receipt.replace(ID, OTHER), '', 0, 'uncertain'], [`prefix\n${receipt}`, '', 0, 'uncertain'],
    [receipt+receipt, '', 0, 'uncertain'], [receipt.replace(OTHER, '-'.repeat(36)), '', 0, 'uncertain'],
    [receipt.toLowerCase(), '', 0, 'uncertain'],
  ]) {
    const {spawnProcess, calls} = fake({stdout, stderr, code});
    const result = await notifyNative(queue, {recipient:'test-inbox', spawnProcess});
    assert.equal(result.status, expected); assert.equal(result.exited, true);
    assert.equal(result.target_receipt, null); assert.equal(calls.length, 1);
    assert.equal(calls[0].args[0], 'queue'); assert.equal(calls[0].args.includes('--resume'), false);
    assert.equal(calls[0].args.includes('--model'), false);
    if (expected === 'queued') assert.deepEqual(result.queue_receipt, {message_id:OTHER, native_session_id:ID});
    if (stderr) assert.deepEqual(result.warnings, [stderr]);
  }
  for(const launched of [false,true]){
    const {spawnProcess}=fake({run:child=>{
      if(launched)child.emit('spawn');
      child.emit('error',Object.assign(Error('fixture'),{code:'ENOENT'}));
      child.emit('close',1,null);
    }});
    const result=await notifyNative(queue,{recipient:'test-inbox',spawnProcess});
    assert.equal(result.status,launched?'uncertain':'not_dispatched');
    assert.equal(result.definitely_not_started===true,!launched);
  }
});

test('notification target, resume and command controls cannot come from request input', () => {
  const input = {recipient:'test-inbox', native_session_id:OTHER, resume:true, args:['--resume'], executable:'bad'};
  const command = buildNativeCommand(queue, 'notify', input);
  assert.equal(command.args[command.args.indexOf('--thread')+1], ID);
  assert.equal(command.args.includes('--resume'), false);
  assert.equal(command.executable, base.executable);
  assert.ok(buildNativeCommand({...queue, resume:true}, 'notify', input).args.includes('--resume'));
  for (const config of [{...queue, native_session_id:'last'}, {...queue, native_session_id:ID+'\n'}, {...queue, resume:'true'}]) {
    assert.equal(buildNativeCommand(config, 'notify', input).status, 'unsupported');
  }
  assert.equal(buildNativeCommand(queue, 'notify', {recipient:'x; injected'}).status, 'unsupported');
});

test('Claude notification requires verified stable binding and separates worker completion from receipt', async () => {
  for (const config of [{...claude, verified:false}, {...claude, target:{name:'PA'}}, {...claude, persist:true},
    {...claude, cwd:undefined}, {...claude, model:undefined}, {...claude, permissions:undefined}]) {
    const result = await notifyNative(config, {recipient:'test-inbox', spawnProcess:() => assert.fail('must not spawn')});
    assert.equal(result.status, 'unsupported');
  }
  for(const [code,stdout,reason] of [
    [1,'{"loggedIn":false,"authMethod":"none"}','claude_login_required'],
    [0,'{"loggedIn":true,"authMethod":"api_key"}','claude_login_required'],
    [0,'sensitive','claude_auth_unavailable'],[1,signedIn,'claude_auth_unavailable']
  ]){
    const probe=fake({code,stdout,stderr:'sensitive'});
    const result=await notifyNative(claude,{recipient:'test-inbox',spawnProcess:probe.spawnProcess});
    assert.deepEqual(result,{status:'not_dispatched',reason,definitely_not_started:true});
    assert.deepEqual(probe.calls.map(c=>c.args),[['auth','status']]);
    assert.equal(probe.calls[0].input,'');
  }
  const auth=fake({stdout:signedIn});
  const {spawnProcess, calls} = fake({stdout:claudeJson({result:`Sent to target ${OTHER}: completed`})});
  const options={recipient:'test-inbox',spawnProcess:(exe,args,opts)=>(args[0]==='auth'?auth.spawnProcess:spawnProcess)(exe,args,opts)};
  assert.equal((await notifyNative(claude,{...options,current:()=>false})).status,'superseded');
  assert.equal(calls.length,0);
  const result = await notifyNative(claude, options);
  assert.equal(calls.length,1);assert.ok(!JSON.stringify(result).includes('sensitive'));
  assert.equal(result.status, 'uncertain'); assert.equal(result.target_receipt, null);
  assert.equal(result.worker_result.status, 'completed');
  assert.equal(result.worker_result.native_session_id, ID);
  assert.equal(result.worker_result.persisted, false);
  const {args, input} = calls[0];
  assert.equal(args[args.indexOf('--tools')+1], 'Read,ListAgents,SendMessage');
  assert.ok(args.includes('--no-session-persistence'));
  assert.ok(input.includes(ID)); assert.ok(input.includes('test-host'));
  assert.equal(args.includes('--resume'), false);
});

test('Claude notification resolves a unique native UUID registration and refuses missing or ambiguous bindings',async t=>{
  const root=mkdtempSync(join(tmpdir(),'ihcp-binding-')),dir=join(root,'sessions');mkdirSync(dir);
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const file=join(dir,'123.json'),entry={pid:123,sessionId:ID,name:'Synthetic target',startedAt:1};
  const config={...claude,binding_mode:'session-file',sessions_directory:dir};
  assert.equal(claudeSessionBinding(ID,dir),null);
  assert.equal((await notifyNative(config,{recipient:'test-inbox',spawnProcess:()=>assert.fail('missing binding must not spawn')})).reason,'native_session_binding_unavailable');
  writeFileSync(file,JSON.stringify(entry));assert.equal(claudeSessionBinding(ID,dir),file);
  const auth=fake({stdout:signedIn});
  const {spawnProcess,calls}=fake({stdout:claudeJson()});
  await notifyNative(config,{recipient:'test-inbox',spawnProcess:(exe,args,opts)=>(args[0]==='auth'?auth.spawnProcess:spawnProcess)(exe,args,opts)});
  assert.ok(calls[0].input.includes(JSON.stringify(file)));assert.match(calls[0].input,/Re-read binding_file/);
  const race=fake({stdout:signedIn,onSpawn:()=>writeFileSync(join(dir,'124.json'),JSON.stringify({...entry,pid:124}))});
  const changed=await notifyNative(config,{recipient:'test-inbox',spawnProcess:race.spawnProcess});
  assert.equal(changed.reason,'native_session_binding_unavailable');assert.equal(race.calls.length,1);
  assert.equal(claudeSessionBinding(ID,dir),null);
  writeFileSync(join(dir,'124.json'),JSON.stringify({...entry,pid:124,sessionId:OTHER}));assert.equal(claudeSessionBinding(ID,dir),file);
  writeFileSync(file,JSON.stringify({...entry,pid:999}));assert.equal(claudeSessionBinding(ID,dir),null);
});

test('workers parse actual native JSON identities and completion, never prose or requested IDs', async () => {
  for (const [type, stdout, status, id] of [
    ['codex-worker', codexJson(), 'completed', ID],
    ['claude-worker', claudeJson(), 'completed', ID],
    ['claude-worker', JSON.stringify(JSON.parse(claudeJson()), null, 2), 'completed', ID],
    ['claude-worker', claudeJson({subtype:'error_max_turns', is_error:true}), 'failed', ID],
    ['codex-worker', codexJson()+JSON.stringify({type:'turn.failed', error:{message:'denied'}}), 'failed', ID],
    ['codex-worker', `I created session ${ID}`, 'uncertain', undefined],
    ['claude-worker', claudeJson({session_id:'not-a-uuid'}), 'uncertain', undefined],
    ['codex-worker', codexJson(ID)+codexJson(OTHER), 'uncertain', undefined],
    ['codex-worker', JSON.stringify({type:'item.completed', item:{text:ID}}), 'uncertain', undefined],
    ['codex-worker', JSON.stringify({type:'thread.started', thread_id:ID}), 'uncertain', ID],
    ['claude-worker', 'null', 'uncertain', undefined],
    ['claude-worker', claudeJson({is_error:undefined}), 'uncertain', ID],
  ]) {
    const {spawnProcess} = fake({stdout});
    const result = await runNativeWorker({...base, type, native_session_id:OTHER}, {prompt:'test', spawnProcess});
    assert.equal(result.status, status, stdout); assert.equal(result.native_session_id, id);
    assert.equal(result.exited, true); assert.equal(result.persisted, false);
  }
});

test('Copilot is experimental, requires explicit persisted history, and makes no invented schema guarantee', async () => {
  const config = {...base, type:'copilot-worker'};
  for (const settings of [{}, {experimental:true}, {persist:true}, {experimental:'true', persist:true}]) {
    assert.equal(buildNativeCommand({...config, ...settings}, 'worker', {prompt:'test'}).status, 'unsupported');
  }
  const {spawnProcess, calls} = fake({stdout:JSON.stringify({type:'invented', session_id:ID})});
  const result = await runNativeWorker({...config, experimental:true, persist:true}, {prompt:'test', spawnProcess});
  assert.equal(result.status, 'uncertain'); assert.equal(result.reason, 'copilot_result_schema_unverified');
  assert.equal(result.persisted, true); assert.equal(result.native_session_id, undefined);
  assert.equal(result.cleanup_supported, false);
  for (const flag of ['--no-ask-user', '--no-auto-update', '--sync-session=off', '--available-tools=read']) assert.ok(calls[0].args.includes(flag));
});

test('exit without close never confirms exit or completion; no kill after observed exit', async () => {
  const {spawnProcess, calls} = fake({stdout:codexJson(), close:false});
  const result = await runNativeWorker({...base, type:'codex-worker', timeout_ms:5}, {prompt:'test', spawnProcess});
  assert.equal(result.status, 'uncertain'); assert.equal(result.exited, false);
  assert.equal(result.reason, 'timeout'); assert.deepEqual(calls[0].kills, []);
});

test('close drains output arriving after exit and is required for success', async () => {
  const {spawnProcess} = fake({run:child => {
    child.emit('exit', 0);
    child.stdout.emit('data', codexJson());
    child.emit('close', 0);
  }});
  const result = await runNativeWorker({...base, type:'codex-worker'}, {prompt:'test', spawnProcess});
  assert.equal(result.status, 'completed'); assert.equal(result.exited, true);
});

test('deadline kills only the owned child and stays uncertain even if termination closes it', async () => {
  for (const closes of [false, true]) {
    const {spawnProcess, calls} = fake({run:() => {}, onKill:(child, signal) => {
      if (closes) { child.emit('exit', null, signal); child.emit('close', null, signal); }
    }});
    const result = await runNativeWorker({...base, type:'codex-worker', timeout_ms:5}, {prompt:'test', spawnProcess});
    assert.equal(result.status, 'uncertain'); assert.equal(result.reason, 'timeout');
    assert.equal(result.exited, closes);
    assert.deepEqual(calls[0].kills, closes ? ['SIGTERM'] : ['SIGTERM', 'SIGKILL']);
  }
});

test('pre-abort never spawns; abort during execution terminates once and cleans its listener', async () => {
  const controller = new AbortController(); controller.abort();
  const before = await runNativeWorker({...base, type:'codex-worker'}, {
    prompt:'test', signal:controller.signal, spawnProcess:() => assert.fail('must not spawn')});
  assert.equal(before.exited, false); assert.equal(before.reason, 'aborted_before_spawn');
  const active = new AbortController();
  const {spawnProcess, calls} = fake({run:() => active.abort(), onKill:child => child.emit('close', null, 'SIGTERM')});
  const result = await runNativeWorker({...base, type:'codex-worker'}, {prompt:'test', signal:active.signal, spawnProcess});
  assert.equal(result.status, 'uncertain'); assert.equal(result.reason, 'aborted');
  assert.equal(result.exited, true); assert.deepEqual(calls[0].kills, ['SIGTERM']);
});

test('output has a shared byte cap, truncation indication and no partial UTF-8 expansion', async () => {
  const {spawnProcess} = fake({run:child => {
    child.stdout.emit('data', Buffer.from('🙂🙂'));
    child.stderr.emit('data', 'too much');
    child.emit('close', 0);
  }});
  const result = await runNativeWorker({...base, type:'codex-worker', max_output_bytes:7}, {prompt:'test', spawnProcess});
  assert.equal(result.status, 'uncertain'); assert.equal(result.truncated, true);
  assert.equal(result.reason, 'output_limit'); assert.equal(result.output, '🙂');
  assert.ok(Buffer.byteLength(result.output)+Buffer.byteLength(result.stderr) <= 7);
  const malformed = fake({run:child => {
    child.stdout.emit('data', Buffer.from([255, 255, 255, 255])); child.emit('close', 0);
  }});
  const invalid = await runNativeWorker({...base, type:'codex-worker', max_output_bytes:4}, {prompt:'test', spawnProcess:malformed.spawnProcess});
  assert.equal(invalid.truncated, true);
  assert.ok(Buffer.byteLength(invalid.output) <= 4);
});

test('spawn errors, process errors, stdin errors and signal exits remain bounded and uncertain', async () => {
  const cases = [
    () => { throw new Error('synthetic spawn failure'); },
    fake({run:child => child.emit('error', new Error('synthetic process failure'))}).spawnProcess,
    fake({run:child => child.stdin.emit('error', new Error('synthetic pipe failure'))}).spawnProcess,
    fake({stdout:codexJson(), code:null, signal:'SIGTERM'}).spawnProcess,
    fake({stdout:codexJson(), code:null}).spawnProcess,
  ];
  for (const spawnProcess of cases) {
    const result = await runNativeWorker({...base, type:'codex-worker'}, {prompt:'test', spawnProcess});
    assert.equal(result.status, 'uncertain');
  }
});

test('cleanup is native Codex only, explicit per action, exact UUID, and persistence opt-in', async () => {
  const config = {...base, type:'codex-worker', persist:true, cleanup:{archive:true, delete:true}};
  for (const type of ['claude-worker', 'copilot-worker', 'codex-queue']) {
    assert.equal((await cleanupNativeWorker({...config, type}, {native_session_id:ID, action:'delete',
      spawnProcess:() => assert.fail('must not spawn')})).status, 'unsupported');
  }
  for (const [settings, action, id] of [[{persist:false}, 'delete', ID], [{cleanup:{}}, 'delete', ID],
    [{}, 'purge', ID], [{}, 'delete', 'last'], [{}, 'archive', '../history'], [{}, 'delete', ID+';anything']]) {
    assert.equal(buildNativeCommand({...config, ...settings}, 'cleanup', {action, native_session_id:id}).status, 'unsupported');
  }
  for (const action of ['archive', 'delete']) {
    const {spawnProcess, calls} = fake();
    const result = await cleanupNativeWorker(config, {native_session_id:ID, action, spawnProcess});
    assert.equal(result.status, 'completed'); assert.equal(result.exited, true);
    assert.deepEqual(calls[0].args, [action, ID, ...(action === 'delete' ? ['--force'] : [])]);
  }
  const warning = fake({stderr:'warning: cleanup incomplete'});
  assert.equal((await cleanupNativeWorker(config, {native_session_id:ID, action:'delete', spawnProcess:warning.spawnProcess})).status, 'uncertain');
});
import {Duplex,PassThrough} from 'node:stream';
import {createServer} from 'node:http';
import {WebSocketServer} from 'ws';

test('Codex uses the loaded owner through a WebSocket proxy, with one safe queue fallback',async t=>{
 const home=mkdtempSync(join(tmpdir(),'ihcp-home-')),codexHome=join(home,'.codex');
 mkdirSync(codexHome);
 const old={HOME:process.env.HOME,USERPROFILE:process.env.USERPROFILE,CODEX_HOME:process.env.CODEX_HOME};
 Object.assign(process.env,{HOME:home,USERPROFILE:home,CODEX_HOME:codexHome});
 t.after(()=>{
   for(const [k,v] of Object.entries(old))if(v===undefined)delete process.env[k];else process.env[k]=v;
   rmSync(home,{recursive:true,force:true});
 });
 for(const [scenario,status,starts] of [
   ['loaded','submitted',1],['unloaded','queued',0],['unsupported','queued',0],['missing','queued',0],
   ['wrong-home','queued',0],['lost-receipt','uncertain',1],['denied','uncertain',1],
   ['unloaded-race','queued',1],['attending','superseded',0],['claimed','superseded',0],
   ['malformed','uncertain',1],['cursor-loop','queued',0]
 ]){
   const fallback=fake({stdout:receipt}),packets=[];
   let proxies=0;
   const spawnProcess=(exe,args,options)=>{
     if(args[0]==='queue')return fallback.spawnProcess(exe,args,options);
     proxies++;
     if(scenario==='missing')throw Error('no socket');
     const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough()});
     const http=createServer(),server=new WebSocketServer({server:http});
     const transport=Duplex.from({readable:child.stdin,writable:child.stdout});
     transport.on('error',()=>{});
     child.kill=()=>{transport.destroy();server.close();http.close();};
     server.on('connection',ws=>{
       ws.on('error',()=>{});
       ws.on('message',data=>{
         const m=JSON.parse(data);packets.push(m);
         const reply=result=>ws.send(JSON.stringify({id:m.id,result}));
         if(m.method==='initialize')return reply({userAgent:scenario==='unsupported'?'codex_cli_rs/0.173.0':'codex_cli_rs/0.180.0-alpha.5 (test)',codexHome:scenario==='wrong-home'?home:codexHome});
         if(m.method==='initialized')return;
         if(m.method==='thread/loaded/list'){
           if(!m.params.cursor||scenario==='cursor-loop')return reply({data:[OTHER],nextCursor:'two'});
           return reply({data:['unloaded','claimed'].includes(scenario)?[OTHER]:[ID],nextCursor:null});
         }
         assert.equal(m.method,'turn/start');
         if(scenario==='lost-receipt')return ws.terminate();
         if(scenario==='malformed')return reply({});
         if(['denied','unloaded-race'].includes(scenario))return ws.send(JSON.stringify({id:m.id,error:{code:-32600,message:scenario==='denied'?'permission denied':'thread not found: '+ID}}));
         reply({turn:{id:OTHER,status:'inProgress'}});
       });
     });
     http.emit('connection',transport);
     return child;
   };
   const result=await notifyNative({...queue,quiet:true},{recipient:'test-inbox',spawnProcess,current:()=>!['attending','claimed'].includes(scenario)});
   assert.equal(result.status,status,scenario);
   assert.equal(proxies,1);
   assert.equal(fallback.calls.length,status==='queued'?1:0,scenario);
   const turns=packets.filter(p=>p.method==='turn/start');
   assert.equal(turns.length,starts,scenario);
   if(starts){
     const {threadId,input,toolOutput,...extra}=turns[0].params;
     assert.deepEqual([threadId,input,extra],[ID,[],{}]);
     assert.equal(toolOutput.kind,'toolResult');
     assert.match(toolOutput.output,/session\.claim/);
   }
 }
});
