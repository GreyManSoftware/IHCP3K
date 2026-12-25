import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {resolveExecutable} from '../src/trusted-executable.mjs';
import {observeNativeProfile} from '../src/native-profile.mjs';
import {discoverSessions,normalizeSessions,validateDiscovery} from '../src/session-discovery.mjs';
const config={type:'codex',executable:'/native/codex',cwd:'/synthetic',timeout_ms:500};
function processFixture(respond,{code=0}={}){
 const process=new EventEmitter();process.stdout=new EventEmitter();process.stderr=new EventEmitter();process.stdin=new EventEmitter();let closed=false;
 const close=()=>{if(!closed){closed=true;queueMicrotask(()=>process.emit('close',code));}};
 process.kill=close;process.stdin.end=close;
 const calls=[];process.stdin.write=data=>{const req=JSON.parse(data);calls.push(req);queueMicrotask(()=>{const m=respond(req);if(m)process.stdout.emit('data',Buffer.from(JSON.stringify(m)+'\n'));});};
 return {process,calls};
}
test('Codex inventories every page through read-only methods and drops previews',async()=>{
 const {process,calls}=processFixture(req=>req.id===1?{id:1,result:{}}:req.id===2?{id:2,result:{data:[{id:'one',name:'First',model:'example-6.3-variant',reasoningEffort:'high',preview:'private message',status:{type:'notLoaded'}}],nextCursor:'page2'}}:req.id===3?{id:3,result:{data:[{id:'two',name:'Second',modelProvider:'example'}],nextCursor:null}}:null);
 const result=await discoverSessions(config,{spawnProcess:(exe,args,options)=>{assert.equal(exe,config.executable);assert.deepEqual(args,['app-server','--stdio']);assert.equal(options.shell,false);assert.equal(options.windowsHide,true);return process;}});
 assert.deepEqual(result.map(s=>s.native_id),['one','two']);assert.equal(JSON.stringify(result).includes('private message'),false);
 assert.deepEqual(result.map(s=>[s.model,s.reasoning_effort]),[['example-6.3-variant','high'],[null,null]]);
 assert.equal(result[0].state,'notLoaded');
 for(const reasoningEffort of [null,{},'','fake\neffort','x'.repeat(65)])assert.equal(normalizeSessions('codex',[{id:'one',reasoningEffort}])[0].reasoning_effort,null);
 assert.equal(normalizeSessions('codex',[{id:'one',model:null,reasoningEffort:'ultra'}])[0].reasoning_effort,'ultra');
 for(const model of [null,{},'','fake\nid','x'.repeat(201)])assert.equal(normalizeSessions('codex',[{id:'one',model}])[0].model,null);
 assert.deepEqual(calls.map(c=>c.method),['initialize','initialized','thread/list','thread/list']);assert.equal(calls[2].params.useStateDbOnly,true);assert.equal(calls[2].params.archived,false);
});
test('Claude uses only agents --json and validates unique session IDs',async()=>{
 const {process}=processFixture(()=>null);process.stdin.end=()=>queueMicrotask(()=>{process.stdout.emit('data',Buffer.from(JSON.stringify([{sessionId:'one',name:'Example',status:'idle'}])));process.emit('close',0);});
 const result=await discoverSessions({...config,type:'claude'},{spawnProcess:(_exe,args)=>{assert.deepEqual(args,['agents','--json']);return process;}});assert.equal(result[0].native_id,'one');
 for(const rows of [[{id:'a'},{id:'a'}],[{id:'a',archived:true}],[{}]])assert.throws(()=>normalizeSessions('codex',rows),/INVALID_SESSION_ID|ARCHIVED_SESSION/);
});
test('bad pagination, RPC errors, unsupported adapters and timeouts fail without fallback',async()=>{
 for(const reply of [{error:{code:401}},{result:{data:[],nextCursor:undefined}}]){
  const {process}=processFixture(req=>req.id===1?{id:1,result:{}}:req.id?{id:req.id,...reply}:null);
  await assert.rejects(discoverSessions(config,{spawnProcess:()=>process}),/DISCOVERY_RPC_FAILED|DISCOVERY_INVALID_CURSOR/);
 }
 const {process}=processFixture(()=>null);process.kill=()=>{};await assert.rejects(discoverSessions({...config,timeout_ms:100},{spawnProcess:()=>process}),/DISCOVERY_TIMEOUT/);
 for(const bad of [{type:'copilot'},{executable:'relative'},{executable:'/native/unsafe.cmd'},{timeout_ms:999999}])assert.throws(()=>validateDiscovery({...config,...bad}),/DISCOVERY/);
});


test('operator-pinned Windows package survives versioned paths without PATH fallback',()=>{
 const cfg={...config,executable_resolution:{type:'windows-package',package_family:'Vendor.Codex_publisher',relative_path:'app/resources/codex.exe'}};
 const packages=[{PackageFamilyName:'Vendor.Codex_publisher',InstallLocation:'C:\\Packages\\Codex_2'}];
 assert.equal(resolveExecutable(cfg,{platform:'win32',queryPackages:()=>packages,exists:()=>true}),'C:\\Packages\\Codex_2\\app\\resources\\codex.exe');
 for(const rows of [[],[...packages,...packages],[{...packages[0],PackageFamilyName:'Other_publisher'}]])assert.throws(()=>resolveExecutable(cfg,{platform:'win32',queryPackages:()=>rows,exists:()=>true}),/NOT_UNIQUE/);
 assert.throws(()=>resolveExecutable(cfg,{platform:'win32',queryPackages:()=>packages,exists:()=>false}),/FILE_MISSING/);
 assert.throws(()=>resolveExecutable(cfg,{platform:'linux'}),/PLATFORM_UNSUPPORTED/);
 let at=0,reply=()=>packages,present=true,limit;const cache=new Map(),find=()=>resolveExecutable(cfg,{platform:'win32',cache,now:()=>at,exists:()=>present,queryPackages:({timeout_ms})=>{limit=timeout_ms;queries++;return reply();}});let queries=0;
 const slow=()=>{throw Object.assign(Error('slow'),{code:'EXECUTABLE_PACKAGE_QUERY_FAILED'});},exe=find();assert.equal(limit,15000);
 at+=15000;reply=slow;assert.equal(find(),exe);assert.equal(limit,5000);assert.equal(find(),exe);assert.equal(queries,2); // Slow query: last verified path, then back off.
 present=false;at+=15000;assert.throws(find,/slow/);assert.throws(find,/slow/);assert.equal(queries,3); // Its file is gone.
 present=true;reply=()=>packages;at+=15000;assert.equal(find(),exe);
 reply=()=>[];at+=15000;assert.throws(find,/NOT_UNIQUE/);reply=slow;at+=15000;assert.throws(find,/slow/); // Uninstalled: never fall back.
 for(const relative_path of ['../codex.exe','/codex.exe','app/../../codex.exe','app/codex.cmd'])assert.throws(()=>validateDiscovery({...cfg,executable_resolution:{...cfg.executable_resolution,relative_path}}),/INVALID_PACKAGE_EXECUTABLE/);
 assert.equal(resolveExecutable(config),config.executable);
});

test('native profile reads version, paginated catalogue and window usage only, keeping models when usage fails',async()=>{
 const limits={rateLimitsByLimitId:{codex:{limitId:'codex',primary:{usedPercent:17,windowDurationMins:10080,resetsAt:1796888632},secondary:{usedPercent:140,windowDurationMins:300,resetsAt:null},credits:{balance:'330'}}},accountId:'private-account',rateLimitResetCredits:{credits:[{id:'private-credit'}]}};
 const {process,calls}=processFixture(req=>req.id===1?{id:1,result:{}}:req.id===2?{id:2,result:{data:[{id:'model-a',displayName:'Example 6.3 Variant'}],nextCursor:'next'}}:req.id===3?{id:3,result:{data:[{id:'model-b'}],nextCursor:null}}:req.id===4?{id:4,result:limits}:null);
 const previous={models:[],usage:[{observed_at:'2020-01-01T00:00:00Z'}]};
 const run=(spawnProcess,extra={})=>observeNativeProfile({...config,...extra},previous,{spawnProcess,runVersion:()=>({status:0,stdout:'codex 2'}),now:()=> '2026-01-01T00:00:00Z'});
 const next=await run(()=>process);
 assert.deepEqual(calls.map(c=>c.method),['initialize','initialized','model/list','model/list','account/rateLimits/read']);
 assert.deepEqual(next.models.map(m=>m.id),['model-a','model-b']);assert.equal(next.native_version,'codex 2');assert.equal(next.usage_error,undefined);
 assert.deepEqual(next.models.map(m=>m.display_name),['Example 6.3 Variant',undefined]);
 assert.deepEqual(next.usage,[
  {pool:'codex',window:'10080 minutes',source:'Native account/rateLimits/read',observed_at:'2026-01-01T00:00:00Z',percent_used:17,resets_at:'2026-12-10T07:43:52.000Z'},
  {pool:'codex',window:'300 minutes',source:'Native account/rateLimits/read',observed_at:'2026-01-01T00:00:00Z',percent_used:100,resets_at:null}]);
 assert.equal(/private|balance|330/.test(JSON.stringify(next)),false);
 for(const [reply,code] of [[{error:{code:-32601}},'NATIVE_USAGE_RPC_FAILED'],[{result:{rateLimitsByLimitId:{codex:{primary:{usedPercent:'high',windowDurationMins:1}}}}},'NATIVE_USAGE_INVALID']]){
  const {process:p}=processFixture(req=>req.id===1?{id:1,result:{}}:req.id===2?{id:2,result:{data:[{id:'kept'}],nextCursor:null}}:req.id===3?{id:3,...reply}:null);
  const r=await run(()=>p);assert.deepEqual(r.models.map(m=>m.id),['kept']);assert.equal(r.usage_error,code);assert.deepEqual(r.usage,previous.usage);
 }
 // The schema allows a null duration: that window keeps a slot label and its valid sibling is kept.
 const unknownDuration={rateLimitsByLimitId:{codex:{limitId:'codex',primary:{usedPercent:5,windowDurationMins:null,resetsAt:null},secondary:{usedPercent:17,windowDurationMins:10080,resetsAt:1796888632}}}};
 const {process:nullWindow}=processFixture(req=>req.id===1?{id:1,result:{}}:req.id===2?{id:2,result:{data:[{id:'kept'}],nextCursor:null}}:req.id===3?{id:3,result:unknownDuration}:null);
 assert.deepEqual((await run(()=>nullWindow)).usage.map(u=>[u.window,u.percent_used]),[['primary window',5],['10080 minutes',17]]);
 // A broken pipe on the usage request keeps the complete model list; on a model page it stays fatal.
 const pipeFailure=method=>{const {process:p}=processFixture(req=>req.id===1?{id:1,result:{}}:req.id===2?{id:2,result:{data:[{id:'kept'}],nextCursor:null}}:null);
  const write=p.stdin.write;p.stdin.write=data=>{if(JSON.parse(data).method===method){queueMicrotask(()=>p.stdin.emit('error',Object.assign(Error('EPIPE'),{code:'EPIPE'})));return false;}return write(data);};return p;};
 const piped=await run(()=>pipeFailure('account/rateLimits/read'));assert.deepEqual(piped.models.map(m=>m.id),['kept']);assert.equal(piped.usage_error,'NATIVE_USAGE_WRITE_FAILED');
 await assert.rejects(run(()=>pipeFailure('model/list')),/NATIVE_PROFILE_WRITE_FAILED/);
 const {process:quiet}=processFixture(req=>req.id===1?{id:1,result:{}}:req.id===2?{id:2,result:{data:[{id:'partial'}],nextCursor:null}}:null);
 let killed=0;quiet.stdin.end=()=>{};quiet.kill=()=>{killed++;}; // Usage never answers and the process never closes.
 const late=await run(()=>quiet,{timeout_ms:100});assert.deepEqual(late.models.map(m=>m.id),['partial']);assert.equal(late.usage_error,'NATIVE_USAGE_TIMEOUT');assert.equal(killed,1);
 await assert.rejects(observeNativeProfile(config,previous,{runVersion:()=>({status:1})}),/NATIVE_VERSION_UNAVAILABLE/);
 const {process:broken}=processFixture(req=>req.id?{id:req.id,error:{code:1}}:null);
 await assert.rejects(observeNativeProfile(config,previous,{spawnProcess:()=>broken,runVersion:()=>({status:0,stdout:'codex 3'})}),/NATIVE_PROFILE_RPC_FAILED/);
 const {process:stuck}=processFixture(req=>req.id===1?{id:1,result:{}}:null);
 killed=0;stuck.stdin.end=()=>{};stuck.kill=()=>{killed++;}; // No close event, even after termination.
 await assert.rejects(observeNativeProfile({...config,timeout_ms:100},previous,{spawnProcess:()=>stuck,runVersion:()=>({status:0,stdout:'codex 3'})}),/NATIVE_PROFILE_TIMEOUT/);
 assert.equal(killed,1);
 const claude=await observeNativeProfile({...config,type:'claude'},{models:[{id:'old',access:'available'}],usage:[]},{runVersion:()=>({status:0,stdout:'claude 2'})});assert.equal(claude.models[0].access,'unknown');
});
