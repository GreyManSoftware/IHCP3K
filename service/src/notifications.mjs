import {notifyNative,buildNativeCommand} from './native-adapters.mjs';
import {resolveExecutable} from './trusted-executable.mjs';

const AUTH_FAILURES=['claude_login_required','claude_auth_unavailable'];
const AUTH_RECHECK_MS=300000;

// No model polling. A live runtime observes only explicitly configured inboxes.
export class Notifications {
 constructor(store,configs={},notify=notifyNative,preflight=buildNativeCommand,resolve=resolveExecutable){this.resolve=resolve;this.store=store;this.configs=configs;this.notify=notify;this.preflight=preflight;this.active=new Map();this.stopping=false;}
 async tick(){
   if(this.stopping)return;
   for(const recipient of [...new Set([...Object.keys(this.configs),...(this.store.harnesses?.notificationRecipients()??[])])].slice(0,100))this.start(recipient,{background:true});
 }
 start(recipient,{background=false}={}){
     let config;try{config=this.store.harnesses?.notificationFor(recipient)??this.configs[recipient];}catch(e){return {status:'unavailable',reason:e.code??'EXECUTABLE_RESOLUTION_FAILED'};}
     if(this.stopping||!config)return {status:'unconfigured'};
     if(this.active.has(recipient))return this.active.get(recipient);
     if(!this.store.pending(recipient))return {status:'no_pending_mail'};
     const endpoint=this.store.db.prepare('SELECT revision,active FROM endpoints WHERE id=?').get(recipient);
     if(!endpoint?.active||endpoint.revision!==config.endpoint_revision)return {status:'binding_requires_review'};
     if((config.timeout_ms??30000)>30000)return {status:'unsupported',reason:'notification_timeout_limit'};
     const preflight=this.preflight(config,'notify',{recipient});
     if(preflight.status!=='ready')return {status:'unsupported',reason:preflight.reason};
     // The timer waits between sign-in checks; an explicit send always checks again.
     const failure=background&&config.harness?this.store.harnesses.notificationFailure(config.harness):null;
     if(failure&&this.store.now()-Date.parse(failure.observed_at)<AUTH_RECHECK_MS)return {status:'not_dispatched',reason:failure.reason};
     const p={id:'runtime-wake',permissions:['wake'],scopes:{wake:[recipient]}};
     let reservation;try{reservation=this.store.reserveWake(p,{recipient,retry_unconfirmed:config.type==='claude-message'});}catch{return {status:'unavailable'};}
     if(!reservation.reserved)return {status:reservation.state,
       ...(reservation.state==='uncertain'?{reason:'prior_notification_unconfirmed'}:{})};
     const abort=new AbortController();
     // A different process can attend, claim, pause or relink during the proxy handshake.
     const current=()=>this.store.transaction(()=>{
       const wake=this.store.db.prepare("SELECT 1 FROM wake_dispatch WHERE recipient=? AND generation=? AND state='reserved' AND deadline>?").get(recipient,reservation.generation,this.store.now());
       const binding=this.store.db.prepare('SELECT 1 FROM endpoints WHERE id=? AND active=1 AND revision=?').get(recipient,config.endpoint_revision);
       const owner=config.harness_revision===undefined||this.store.db.prepare('SELECT 1 FROM harness_sessions s JOIN harnesses h ON h.id=s.harness WHERE s.endpoint=? AND h.active=1 AND h.revision=? AND s.native_id=?').get(recipient,config.harness_revision,config.native_session_id);
       return !!(wake&&binding&&owner&&!this.store.paused(recipient)&&!this.store.attendance(recipient)&&this.store.pending(recipient));
     });
     // Finding a packaged helper starts a process. Only the runtime holding the reservation
     // does it, so queued mail and other runtimes never repeat the lookup.
     const send=()=>{
       let executable;try{executable=this.resolve(config);}catch(e){return {status:'unavailable',reason:e.code??'EXECUTABLE_RESOLUTION_FAILED',definitely_not_started:true};}
       if(config.executable_resolution&&!current())return {status:'superseded'}; // The lookup can be slow.
       const {executable_resolution,...rest}=config;return this.notify({...rest,executable},{recipient,signal:abort.signal,current});
     };
     const task=Promise.resolve().then(send).catch(()=>({status:'uncertain'})).then(result=>{
       const state=result.status==='superseded'?'superseded':['queued','submitted'].includes(result.status)?'queued':result.definitely_not_started===true?'not_dispatched':'uncertain';
       try{this.store.recordWake(p,{recipient,...reservation,result:state});}catch{/* A claim/relink may already have fenced this result. */}
       const reason=[...AUTH_FAILURES,'native_session_binding_unavailable'].includes(result.reason)||/^EXECUTABLE_[A-Z_]+$/.test(result.reason)?result.reason:null;
       // Only a launch proves sign-in works again; a missing chat or superseded attempt says nothing about it.
       if(config.harness&&(AUTH_FAILURES.includes(reason)||['queued','submitted','uncertain'].includes(result.status)))
         try{this.store.harnesses.recordNotificationFailure(config.harness,AUTH_FAILURES.includes(reason)?reason:null);}catch{/* Reporting must not change the dispatch result. */}
       return {status:result.status,...(reason?{reason}:{}),...(result.route?{route:result.route}:{}),receipt:'native dispatch only; target consumption requires a claim'};
     }).finally(()=>this.active.delete(recipient));
     const active={abort,task};this.active.set(recipient,active);return active;
 }
 async dispatch(recipient){const result=this.start(recipient);return result.task?await result.task:result;}
 async stop(){this.stopping=true;const active=[...this.active.values()];for(const {abort} of active)abort.abort();await Promise.allSettled(active.map(x=>x.task));}
}
