import {createHash,randomUUID} from 'node:crypto';
import {ServiceError} from './store.mjs';
import {checkAdmission,RETENTION} from './retention.mjs';
import {discoverSessions,validateDiscovery} from './session-discovery.mjs';
import {buildNativeCommand} from './native-adapters.mjs';
import {remoteWorkConfig} from './remote-work.mjs';
import {resolveExecutable} from './trusted-executable.mjs';
import {existsSync} from 'node:fs';
import {NativeCatalogue} from './native-catalogue.mjs';
const hash=s=>createHash('sha256').update(s).digest('hex');
const check=(v,c)=>{if(!v)throw new ServiceError(c);};
const validId=v=>typeof v==='string'&&/^[a-z][a-z0-9-]{0,63}$/.test(v);
export const sessionAddress=(harness,id)=>'s-'+hash(harness+'\0'+id).slice(0,48);
export class HarnessRegistry{
 constructor(store,{discover=discoverSessions,catalogue}={}){
  this.store=store;this.db=store.db;this.discoverNative=discover;this.inflight=new Map();this.catalogue=catalogue??new NativeCatalogue(store);
  this.db.exec(`CREATE TABLE IF NOT EXISTS harnesses(id TEXT PRIMARY KEY,revision INTEGER NOT NULL,active INTEGER NOT NULL,token_hash TEXT NOT NULL,config_json TEXT NOT NULL,profile_json TEXT NOT NULL,peers_json TEXT NOT NULL,last_scan INTEGER,last_error TEXT);
   CREATE TABLE IF NOT EXISTS harness_sessions(endpoint TEXT PRIMARY KEY REFERENCES endpoints(id),harness TEXT NOT NULL REFERENCES harnesses(id),native_id TEXT NOT NULL,label TEXT NOT NULL,cwd TEXT,state TEXT NOT NULL,seen_at INTEGER NOT NULL,UNIQUE(harness,native_id));
   CREATE TABLE IF NOT EXISTS harness_scans(harness TEXT PRIMARY KEY,token TEXT NOT NULL,deadline INTEGER NOT NULL);`);
  store.harnesses=this;
 }
 authenticate(secret){const h=hash(secret),row=this.db.prepare('SELECT id,revision FROM harnesses WHERE active=1 AND token_hash=?').get(h);return row?{id:'harness:'+row.id,harness:row.id,harness_hash:h,harness_revision:row.revision,permissions:['harness']}:null;}
 active(p){return !p.harness_hash||!!this.db.prepare('SELECT 1 FROM harnesses WHERE id=? AND active=1 AND token_hash=?').get(p.harness,p.harness_hash);}
 row(p){check(this.active(p)&&p.permissions.includes('harness'),'FORBIDDEN');const row=this.db.prepare('SELECT * FROM harnesses WHERE id=? AND active=1').get(p.harness);check(row,'HARNESS_UNREGISTERED');return row;}
 register(p,{harness,credential,discovery,profile,peers=['*'],notification}){
  check(p.permissions.includes('registry'),'FORBIDDEN');check(validId(harness)&&typeof credential==='string'&&/^[A-Za-z0-9_-]{43,128}$/.test(credential),'INVALID_HARNESS');
  check(Array.isArray(peers)&&peers.length<=100&&peers.every(id=>id==='*'||validId(id))&&new Set(peers).size===peers.length,'INVALID_HARNESS_PEERS');
  validateDiscovery(discovery);this.store.directory.validateProfile(profile);
  if(notification===undefined&&discovery.type==='codex')notification={enabled:true,type:'codex-queue'};
  check(notification,'NOTIFICATION_CONFIGURATION_REQUIRED');
  if(notification)check(notification.enabled===true&&['codex-queue','claude-message'].includes(notification.type)&&((discovery.type==='codex'&&notification.type==='codex-queue')||(discovery.type==='claude'&&notification.type==='claude-message')),'INVALID_NOTIFICATION_TEMPLATE');
  check(buildNativeCommand({...notification,executable:discovery.executable,cwd:discovery.cwd,
    native_session_id:'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',target:{stable_id:'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'},
    permissions:'read-only',persist:false},'notify',{recipient:'setup-check'}).status==='ready','INVALID_NOTIFICATION_TEMPLATE');
  const config=notification?{...discovery,notification}:discovery;
  return this.store.transaction(()=>{
   const old=this.db.prepare('SELECT * FROM harnesses WHERE id=?').get(harness);
   check(!this.db.prepare('SELECT 1 FROM harnesses WHERE token_hash=? AND id!=?').get(hash(credential),harness),'CREDENTIAL_ALREADY_USED');
   check(old?.active||this.db.prepare('SELECT count(*) n FROM harnesses WHERE active=1').get().n<16,'HARNESS_LIMIT');
   if(!old)checkAdmission(this.store,'harnesses',RETENTION.maxHarnesses);
   const fields=[hash(credential),JSON.stringify(config),JSON.stringify(profile),JSON.stringify(peers)];
   if(old?.active){check(old.token_hash===fields[0]&&old.config_json===fields[1]&&old.profile_json===fields[2]&&old.peers_json===fields[3],'HARNESS_ALREADY_REGISTERED');return {harness,revision:old.revision,registered:true,reused:true};}
   check(!old||old.token_hash!==fields[0],'FRESH_HARNESS_CREDENTIAL_REQUIRED');
   const revision=(old?.revision??0)+1;
   // Relink invalidates any old mailbox claims even when stable session addresses are reused.
   for(const s of this.db.prepare('SELECT endpoint FROM harness_sessions WHERE harness=?').all(harness))this.disable(s.endpoint);
   this.db.prepare('INSERT INTO harnesses VALUES(?,?,1,?,?,?,?,NULL,NULL) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,active=1,token_hash=excluded.token_hash,config_json=excluded.config_json,profile_json=excluded.profile_json,peers_json=excluded.peers_json,last_scan=NULL,last_error=NULL').run(harness,revision,...fields);
   this.store.directory.audit(p,'register-harness',harness);return {harness,revision,registered:true,reused:false};
  });
 }
 configuration(p,harness){
  check(p.permissions.includes('registry'),'FORBIDDEN');
  const row=this.db.prepare('SELECT * FROM harnesses WHERE id=? AND active=1').get(harness);
  check(row,'HARNESS_UNREGISTERED');
  const {notification,...discovery}=JSON.parse(row.config_json);
  return {harness,revision:row.revision,discovery,notification,profile:JSON.parse(row.profile_json),peers:JSON.parse(row.peers_json)};
 }
 configure(p,{harness,expected_revision,discovery,profile,notification}){
  check(p.permissions.includes('registry'),'FORBIDDEN');validateDiscovery(discovery);this.store.directory.validateProfile(profile);
  return this.store.transaction(()=>{
   const old=this.db.prepare('SELECT * FROM harnesses WHERE id=? AND active=1').get(harness);check(old,'HARNESS_UNREGISTERED');
   const previous=JSON.parse(old.config_json);check(discovery.type===previous.type,'HARNESS_TYPE_CHANGE_REQUIRES_RELINK');
   check(Object.keys(discovery).every(k=>['type','executable','cwd','timeout_ms','max_sessions','transport','executable_resolution'].includes(k)),'INVALID_DISCOVERY_FIELD');
   const template=notification??previous.notification;
   check(template?.enabled===true&&template.type===previous.notification?.type,'INVALID_NOTIFICATION_TEMPLATE');
   check(buildNativeCommand({...template,executable:discovery.executable,cwd:discovery.cwd,native_session_id:'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',target:{stable_id:'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'},permissions:'read-only',persist:false},'notify',{recipient:'setup-check'}).status==='ready','INVALID_NOTIFICATION_TEMPLATE');
   const config=JSON.stringify({...discovery,notification:template}),snapshot=JSON.stringify(profile);
   if(old.config_json===config&&old.profile_json===snapshot)return {harness,revision:old.revision,configured:true,reused:true};
   check(Number.isInteger(expected_revision)&&old.revision===expected_revision,'HARNESS_REVISION_CONFLICT');
   check(Date.parse(profile.observed_at)>=Date.parse(JSON.parse(old.profile_json).observed_at),'STALE_OBSERVATION');
   this.db.prepare('UPDATE harnesses SET config_json=?,profile_json=?,revision=revision+1,last_scan=NULL,last_error=NULL WHERE id=?').run(config,snapshot,harness);
   this.db.prepare('UPDATE endpoints SET profile_json=? WHERE harness=?').run(snapshot,harness);
   this.db.prepare('DELETE FROM harness_scans WHERE harness=?').run(harness);
   this.catalogue.remove(harness);
   this.store.directory.audit(p,'configure-harness',harness);
   return {harness,revision:old.revision+1,configured:true,reused:false};
  });
 }
 notificationFailure(harness){
  const row=this.db.prepare('SELECT value FROM metadata WHERE key=?').get('notification_failure:'+harness);
  return row?JSON.parse(row.value):null;
 }
 recordNotificationFailure(harness,reason){
  const key='notification_failure:'+harness;
  if(reason)this.db.prepare('INSERT OR REPLACE INTO metadata VALUES(?,?)').run(key,JSON.stringify({reason,observed_at:new Date(this.store.now()).toISOString()}));
  else this.db.prepare('DELETE FROM metadata WHERE key=?').run(key);
 }
 // Discovery can succeed while wakes fail, so waiting mail is reported separately.
 notificationHealth(harness){
  const waiting=this.db.prepare("SELECT count(*) AS inboxes,coalesce(sum(w.state='uncertain'),0) AS unconfirmed FROM harness_sessions s JOIN endpoints e ON e.id=s.endpoint AND e.active=1 LEFT JOIN wake_dispatch w ON w.recipient=s.endpoint WHERE s.harness=? AND EXISTS(SELECT 1 FROM messages m WHERE m.recipient=s.endpoint AND m.state='pending')").get(harness);
  const failure=this.notificationFailure(harness);
  return {inboxes_waiting:waiting.inboxes,wakes_unconfirmed:waiting.unconfirmed,error:waiting.inboxes?failure?.reason??null:null,observed_at:waiting.inboxes?failure?.observed_at??null:null};
 }
 health(p){
  const harnesses=this.permitted(p).map(r=>{
   const config=JSON.parse(r.config_json),profile=this.catalogue.profile(r);let executable_error=null;
   try{if(!existsSync(resolveExecutable(config)))executable_error='EXECUTABLE_NOT_FOUND';}catch(e){executable_error=e.code??'EXECUTABLE_RESOLUTION_FAILED';}
   const age_s=r.last_scan===null?null:Math.max(0,(this.store.now()-r.last_scan)/1000);
   return {harness:r.id,revision:r.revision,last_scan:r.last_scan===null?null:new Date(r.last_scan).toISOString(),age_s,stale:age_s===null||age_s>30||!!r.last_error,error:r.last_error,executable_error,notifications:this.notificationHealth(r.id),...(config.type==='codex'?{model_catalogue:this.catalogue.status(r)}:{}),profile_stale:this.store.now()-Date.parse(profile.observed_at)>profile.fresh_for_s*1000};
  });return {healthy:harnesses.every(h=>!h.error&&!h.executable_error&&!h.stale&&!h.notifications.error),harnesses};
 }
 disable(endpoint){
  this.db.prepare('UPDATE endpoints SET active=0,revision=revision+1 WHERE id=? AND active=1').run(endpoint);
  this.db.prepare("UPDATE messages SET state='reconcile',deadline=NULL,generation=generation+1,token_hash=NULL WHERE recipient=? AND state='claimed'").run(endpoint);
  this.db.prepare("UPDATE outbox SET state='reconcile' WHERE recipient=? AND state='claimed'").run(endpoint);
  this.db.prepare("UPDATE wake_dispatch SET state='uncertain',generation=generation+1,token_hash=NULL WHERE recipient=? AND state!='idle'").run(endpoint);
  this.store.clearAttendance(endpoint);
 }
 async refresh(harness,{force=false,signal}={}){
  if(this.inflight.has(harness))return this.inflight.get(harness);
  const row=this.db.prepare('SELECT * FROM harnesses WHERE id=? AND active=1').get(harness);check(row,'HARNESS_UNREGISTERED');
  if(!force&&row.last_scan!==null&&!row.last_error&&this.store.now()-row.last_scan<15000)return;
  const scanToken=randomUUID();
  this.store.transaction(()=>{
   const active=this.db.prepare('SELECT * FROM harness_scans WHERE harness=?').get(harness);
   check(!active||active.deadline<=this.store.now(),'DISCOVERY_BUSY');
   this.db.prepare('INSERT OR REPLACE INTO harness_scans VALUES(?,?,?)').run(harness,scanToken,this.store.now()+(JSON.parse(row.config_json).timeout_ms??15000)+6000);
  });
  const task=(async()=>{
   try{
    const rows=await this.discoverNative(JSON.parse(row.config_json),{signal});
    check(Array.isArray(rows)&&rows.length<=10000,'INVALID_SESSION_INVENTORY');const ids=new Set();
    for(const s of rows){check(typeof s.native_id==='string'&&s.native_id.length>0&&s.native_id.length<=256&&!ids.has(s.native_id)&&typeof s.label==='string'&&typeof s.state==='string','INVALID_SESSION_INVENTORY');ids.add(s.native_id);}
    this.store.transaction(()=>{
     const lease=this.db.prepare('SELECT * FROM harness_scans WHERE harness=?').get(harness);check(lease?.token===scanToken&&lease.deadline>this.store.now(),'DISCOVERY_LEASE_EXPIRED');
     const current=this.db.prepare('SELECT active,revision FROM harnesses WHERE id=?').get(harness);check(current?.active&&current.revision===row.revision,'HARNESS_CHANGED_DURING_DISCOVERY');
     const now=this.store.now(),seen=new Set();
     for(const s of rows){
      const endpoint=sessionAddress(harness,s.native_id);seen.add(endpoint);
      const previous=this.db.prepare('SELECT harness FROM endpoints WHERE id=?').get(endpoint);check(!previous||previous.harness===harness,'SESSION_ID_COLLISION');
      if(!previous)checkAdmission(this.store,'endpoints',RETENTION.maxEndpoints);
      const binding=JSON.stringify({native_session_id:s.native_id,harness,discovered:true,
       model:s.model??null,reasoning_effort:s.reasoning_effort??null});
      this.db.prepare('INSERT INTO endpoints VALUES(?,?,1,1,?,?,?) ON CONFLICT(id) DO UPDATE SET active=1,profile_json=excluded.profile_json,binding_json=excluded.binding_json,last_seen=excluded.last_seen').run(endpoint,harness,row.profile_json,binding,now);
      this.db.prepare('INSERT INTO harness_sessions VALUES(?,?,?,?,?,?,?) ON CONFLICT(endpoint) DO UPDATE SET label=excluded.label,cwd=excluded.cwd,state=excluded.state,seen_at=excluded.seen_at').run(endpoint,harness,s.native_id,s.label.slice(0,200),s.cwd??null,s.state,now);
      this.store.recipients.add(endpoint);
     }
     for(const old of this.db.prepare('SELECT endpoint FROM harness_sessions WHERE harness=?').all(harness))if(!seen.has(old.endpoint))this.disable(old.endpoint);
     this.db.prepare('UPDATE harnesses SET last_scan=?,last_error=NULL WHERE id=?').run(now,harness);
    });
   }catch(e){
    this.store.transaction(()=>this.db.prepare('UPDATE harnesses SET last_error=? WHERE id=? AND revision=? AND active=1 AND EXISTS(SELECT 1 FROM harness_scans WHERE harness=? AND token=?)').run(e.code??'DISCOVERY_FAILED',harness,row.revision,harness,scanToken));throw e;
   }
  })();this.inflight.set(harness,task);try{return await task;}finally{this.inflight.delete(harness);try{this.store.transaction(()=>this.db.prepare('DELETE FROM harness_scans WHERE harness=? AND token=?').run(harness,scanToken));}catch{/* Expired leases are collected on the next maintenance pass. */}}
 }
 permitted(p){const own=this.row(p),peers=JSON.parse(own.peers_json);return this.db.prepare('SELECT * FROM harnesses WHERE active=1 ORDER BY id').all().filter(r=>r.id===own.id||(peers.includes('*')||peers.includes(r.id))&&(JSON.parse(r.peers_json).includes('*')||JSON.parse(r.peers_json).includes(own.id)));}
 async discover(p,{force=false,models=true,models_only=false}={},signal){
  const allowed=this.permitted(p);const observations=[];
  signal=AbortSignal.any([...(signal?[signal]:[]),AbortSignal.timeout(30000)]);
  // Discovery is demand-driven, bounded and does not invoke a model.
  if(!models_only)for(const r of allowed){try{await this.refresh(r.id,{force,signal});}catch{} }
  if(models&&!signal.aborted){
   // Model observation must not delay or invalidate session routing on sends.
   for(const row of this.permitted(p)){
    try{await this.catalogue.refresh(row,JSON.parse(row.config_json),{force,signal});}catch{/* Preserve the last complete catalogue. */}
   }
  }
  this.row(p);
  for(const r of this.permitted(p)){
   const current=this.db.prepare('SELECT * FROM harnesses WHERE id=?').get(r.id);
   const type=JSON.parse(current.config_json).type;
   if(models_only){
    if(type==='codex')observations.push({harness:r.id,type,profile:this.catalogue.profile(current),model_catalogue:this.catalogue.status(current),usage_reading:this.catalogue.usageStatus(current)});
    continue;
   }
   const listing=type==='claude'?{
    session_listing:{scope:'loaded_only',missing_named_chat:'Use the IHCP3K resolve command in a host PTY for an authorized send to an existing Claude Desktop chat. Resolution can open a suspended chat.'}
   }:{model_catalogue:this.catalogue.status(current),usage_reading:this.catalogue.usageStatus(current)};
   observations.push({harness:r.id,type,profile:this.catalogue.profile(current),...listing,last_scan:current.last_scan?new Date(current.last_scan).toISOString():null,error:current.last_error,stale:!!current.last_error||current.last_scan===null||this.store.now()-current.last_scan>30000,
    sessions:this.db.prepare(`SELECT s.endpoint,s.native_id,s.label,s.cwd,s.state,
      json_extract(e.binding_json,'$.model') AS model,
      json_extract(e.binding_json,'$.reasoning_effort') AS reasoning_effort
      FROM harness_sessions s JOIN endpoints e ON e.id=s.endpoint
      WHERE s.harness=? AND e.active=1 ORDER BY s.label,s.endpoint`).all(r.id)});
  }
  return {harnesses:observations};
 }
 async sessionPrincipal(p,sessionId,signal,{retained=false,reply=false}={}){
  const own=this.row(p);let discovery_warning;try{await this.refresh(own.id,{signal});}catch(e){if(!retained||signal?.aborted)throw e;discovery_warning=e.code??'DISCOVERY_FAILED';}this.row(p);
  const source=this.db.prepare('SELECT s.endpoint FROM harness_sessions s JOIN endpoints e ON e.id=s.endpoint WHERE s.harness=? AND (s.native_id=? OR s.endpoint=?) AND e.active=1').get(own.id,sessionId,sessionId);
  check(source,'SESSION_NOT_DISCOVERED');
  const allowed=this.permitted(p).map(r=>r.id),targets=[];
  for(const id of allowed){const row=this.db.prepare('SELECT last_scan,last_error FROM harnesses WHERE id=?').get(id);if(reply||!row.last_error&&row.last_scan!==null&&this.store.now()-row.last_scan<=30000)targets.push(...this.db.prepare('SELECT s.endpoint FROM harness_sessions s JOIN endpoints e ON e.id=s.endpoint WHERE s.harness=? AND e.active=1').all(id).map(r=>r.endpoint));}
  return {...p,...(discovery_warning?{discovery_warning}:{}),id:source.endpoint,endpoint:source.endpoint,permissions:['send','claim','status','wake','discover'],scopes:{send:targets,claim:[source.endpoint],status:[source.endpoint],wake:[source.endpoint],discover:targets}};
 }
 async invoke(p,operation,{session_id,...args},signal){
  if(operation==='exchange'||operation==='wait'||operation==='listen')return this.inboxCall(p,operation,session_id,args,signal);
  // Never use a mutable connection-wide current-session value: clients may share one process.
  if(['request','send','reply','remote_prompt'].includes(operation))await this.discover(p,{models:false},signal);
  const retained=['claim','status','reply','complete','renew','release','requestStatus','withdrawWake','unattend','worker_status','worker_wait','worker_ack'].includes(operation);
  const principal=await this.sessionPrincipal(p,session_id,signal,{retained,reply:operation==='reply'});
  if(operation==='remote_prompt'){
   check(!signal?.aborted,'CANCELLED');
   const target=this.permitted(p).find(r=>r.id===args.harness);
   check(target,'HARNESS_NOT_REGISTERED_OR_PERMITTED');
   check(!target.last_error&&target.last_scan!==null&&this.store.now()-target.last_scan<=30000,'TARGET_DISCOVERY_STALE:'+(target.last_error??'SCAN_REQUIRED'));
   check(this.store.workers,'WORKER_NOT_CONFIGURED');
   const {config,prompt}=remoteWorkConfig(target,args,this.store.workers.defaultDirectory);
   const job=this.store.workers.startConfigured(principal,{adapter:'remote:'+target.id,prompt,idempotency_key:args.idempotency_key},config);
   return {...job,harness:target.id,model:config.model??'native-default',working_folder:config.cwd,permissions:config.permissions,reply_to:principal.endpoint};
  }
  if(['claim','status','attend','unattend','receive'].includes(operation))args.recipient=principal.endpoint;
  if(operation==='claim'||operation==='attend')args.handler_id=principal.endpoint;
  if(['request','send'].includes(operation))this.checkRecipient(p,principal,args.recipient);
  let result;
  if(operation.startsWith('worker_')){check(this.store.workers,'WORKER_NOT_CONFIGURED');result=await this.store.workers[operation.slice(7)](principal,args);}
  else result=await this.store[operation](principal,args,signal);
  if(['request','send','reply'].includes(operation)){
   const recipient=operation==='reply'?result.recipient:args.recipient;
   try{result.native_notification=this.store.notifications?await this.store.notifications.dispatch(recipient):{status:'unconfigured'};}catch{result.native_notification={status:'uncertain'};}
  }
  return {...(Array.isArray(result)?{messages:result}:result),...(principal.discovery_warning?{discovery_warning:principal.discovery_warning,retained_identity:true}:{})};
 }
 async inboxCall(p,operation,session_id,args,signal){
  const timeout=args.timeout_ms??25000;
  check(Number.isInteger(timeout)&&timeout>=0&&timeout<=25000,'INVALID_TIMEOUT');
  if(operation==='exchange')await this.discover(p,{models:false},signal);
  const principal=await this.sessionPrincipal(p,session_id,signal,{retained:operation!=='exchange'}),recipient=principal.endpoint;
  check(!signal?.aborted,'CANCELLED');
  if(operation==='exchange')this.checkRecipient(p,principal,args.recipient);
  const listen=operation==='listen';
  let attendance;
  if(listen&&args.attendance_token){
   attendance={recipient,attendance_token:args.attendance_token};
   this.store.transaction(()=>{this.store.attendedBy(principal,attendance);this.db.prepare('UPDATE attendance SET deadline=? WHERE recipient=?').run(this.store.now()+120000,recipient);});
  }else attendance=this.store.attend(principal,{recipient,handler_id:listen?'ihcp-listen':recipient,lease_s:120});
  let keep=false,request;
  try{
   if(operation==='exchange'){
    request=this.store.request(principal,{recipient:args.recipient,body:args.body,idempotency_key:args.idempotency_key});
    // Attendance exists before the peer can reply, including from another runtime.
    try{request.native_notification=this.store.notifications?await this.store.notifications.dispatch(args.recipient):{status:'unconfigured'};}catch{request.native_notification={status:'uncertain'};}
   }
   if(listen){
    const end=Date.now()+timeout;
    do{
     this.row(p);this.store.attendedBy(principal,attendance);
     if(signal?.aborted)return {status:'cancelled'};
     if(this.store.paused(recipient))return {status:'paused'};
     const count=this.store.pending(recipient);
     if(count){
      // Give the target-owned background task time to surface its completion.
      this.db.prepare('UPDATE attendance SET deadline=? WHERE recipient=?').run(this.store.now()+15000,recipient);
      keep=true;return {status:'pending',pending_count:count,...attendance};
     }
     if(Date.now()>=end){keep=true;return {status:'timeout',...attendance};}
     await this.store.changedWithin(recipient,Math.min(200,end-Date.now()),signal);
    }while(true);
   }
   const result=await this.store.receive(principal,{...attendance,timeout_ms:timeout,limit:20,lease_s:300},signal);
   this.row(p);
   return {...result,...(principal.discovery_warning?{discovery_warning:principal.discovery_warning,retained_identity:true}:{}),...(request?{request_id:request.id,request}:{}),notification_already_dispatched:attendance.notification_already_dispatched??false};
  }finally{
   if(!keep)try{this.store.unattend(principal,attendance);}catch{/* Revocation or expiry already removed/fenced this lease. */}
  }
 }
 checkRecipient(p,principal,recipient){
  if(principal.scopes.send.includes(recipient))return;
  const session=this.db.prepare('SELECT harness FROM harness_sessions WHERE endpoint=?').get(recipient);
  const target=session&&this.permitted(p).find(r=>r.id===session.harness);
  if(target&&(target.last_error||target.last_scan===null||this.store.now()-target.last_scan>30000))throw new ServiceError('RECIPIENT_DISCOVERY_STALE:'+(target.last_error??'SCAN_REQUIRED'));
  throw new ServiceError('RECIPIENT_NOT_DISCOVERED_OR_PERMITTED');
 }
 notificationFor(endpoint){
  const row=this.db.prepare('SELECT h.id AS harness,h.config_json,h.active AS harness_active,h.revision AS harness_revision,e.active,e.revision,s.native_id FROM harness_sessions s JOIN harnesses h ON h.id=s.harness JOIN endpoints e ON e.id=s.endpoint WHERE s.endpoint=?').get(endpoint);
  if(!row?.active||!row.harness_active)return;
  const c=JSON.parse(row.config_json),template=c.notification;if(!template?.enabled)return;
  const common={...template,enabled:true,harness:row.harness,executable:c.executable,executable_resolution:c.executable_resolution,cwd:c.cwd,endpoint_revision:row.revision,persist:false,timeout_ms:Math.min(template.timeout_ms??30000,30000),max_output_bytes:65536,kill_grace_ms:250};
  if(c.type==='codex')return {...common,type:'codex-queue',native_session_id:row.native_id,resume:false,quiet:template.quiet!==false,harness_revision:row.harness_revision};
  // Discovery provides an exact native ID, not a title. A version-specific Claude route
  // must support that ID; a failed match stays pending rather than selecting another chat.
  return {...common,type:'claude-message',target:{stable_id:row.native_id},permissions:'read-only',
    native_session_id:row.native_id,harness_revision:row.harness_revision};
 }
 notificationRecipients(){return this.db.prepare('SELECT s.endpoint FROM harness_sessions s JOIN harnesses h ON h.id=s.harness JOIN endpoints e ON e.id=s.endpoint JOIN messages m ON m.recipient=s.endpoint WHERE h.active=1 AND e.active=1 AND m.state=? GROUP BY s.endpoint LIMIT 100').all('pending').map(r=>r.endpoint);}
 unregister(p){
  const row=this.row(p);
  return this.store.transaction(()=>{
   this.row(p);const sessions=this.db.prepare('SELECT endpoint FROM harness_sessions WHERE harness=?').all(row.id);
   for(const s of sessions)this.disable(s.endpoint);
   this.db.prepare('UPDATE harnesses SET active=0,revision=revision+1,last_error=NULL WHERE id=?').run(row.id);
   this.catalogue.remove(row.id);
   this.store.directory.audit(p,'unregister-harness',row.id);return {harness:row.id,registered:false,sessions_revoked:sessions.length};
  });
 }
}
