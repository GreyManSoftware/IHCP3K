import {randomUUID} from 'node:crypto';
import {realpathSync,statSync} from 'node:fs';
import {observeNativeProfile} from './native-profile.mjs';
import {resolveExecutable} from './trusted-executable.mjs';
import {describeUsage,usageExpired} from './usage.mjs';

const REFRESH_MS=3600000;
const RETRY_MS=60000;
const LEASE_MS=45000;
const keyFor=id=>'native_catalogue:'+id;

export function identifyNativeExecutable(config){
 const executable=resolveExecutable(config);
 const canonical=realpathSync(executable);
 const stat=statSync(canonical,{bigint:true});
 if(!stat.isFile())throw Error('EXECUTABLE_NOT_FILE');
 return {executable,fingerprint:[canonical,stat.size,stat.mtimeNs,stat.ino].join('\0')};
}

// This cache is advisory and separate from operator-authorized registration.
// SQLite coordinates probes across MCP processes without a schema migration.
export class NativeCatalogue {
 constructor(store,{observe=observeNativeProfile,identify=identifyNativeExecutable}={}){
  this.store=store;
  this.observe=observe;
  this.identify=identify;
 }
 read(row){
  const saved=this.store.db.prepare('SELECT value FROM metadata WHERE key=?').get(keyFor(row.id));
  const state=saved&&JSON.parse(saved.value);
  return state?.revision===row.revision?state:{};
 }
 save(id,state){
  this.store.db.prepare('INSERT OR REPLACE INTO metadata VALUES(?,?)').run(keyFor(id),JSON.stringify(state));
 }
 remove(id){
  this.store.db.prepare('DELETE FROM metadata WHERE key=?').run(keyFor(id));
 }
 profile(row){
  const base=JSON.parse(row.profile_json),{observed}=this.read(row);
  const {usage_observed_at:_sampled,...fields}=observed??{};
  const now=this.store.now(),profile=observed?{...base,...fields}:base;
  return {...profile,usage:(profile.usage??[]).map(u=>describeUsage(u,now,REFRESH_MS))};
 }
 usageStatus(row){
  const {observed,usage_error}=this.read(row),now=this.store.now();
  const native=observed?.usage!==undefined,operator=JSON.parse(row.profile_json).usage;
  // The usage sample's own time, never the model refresh time: a failed usage read keeps an older sample.
  const sampled=usage=>(usage??[]).map(u=>u.observed_at).filter(t=>typeof t==='string'&&Number.isFinite(Date.parse(t))).sort().at(-1)??null;
  const observed_at=native?observed.usage_observed_at??observed.observed_at:sampled(operator);
  return {source:native?'Native account/rateLimits/read':'Operator snapshot',observed_at,error:usage_error??null,
   stale:!!usage_error||!native||now-Date.parse(observed_at)>=REFRESH_MS,expired:usageExpired(native?observed.usage:operator,now)};
 }
 status(row){
  const {observed,error,retry_at}=this.read(row);
  const observed_at=observed?.observed_at??null;
  return {observed_at,error:error??null,stale:!!error||!observed_at||this.store.now()-Date.parse(observed_at)>=REFRESH_MS,retry_at:retry_at?new Date(retry_at).toISOString():null};
 }
 async refresh(row,config,{force=false,signal}={}){
  if(config.type!=='codex'||signal?.aborted)return;
  const {db}=this.store;
  const current=()=>db.prepare('SELECT active,revision FROM harnesses WHERE id=?').get(row.id);
  const matches=()=>{const latest=current();return latest?.active&&latest.revision===row.revision;};
  let executable,fingerprint,identityError;
  try{({executable,fingerprint}=this.identify(config));}
  catch(e){identityError=e.code??'NATIVE_EXECUTABLE_UNAVAILABLE';}
  const token=randomUUID();
  const claimed=this.store.transaction(()=>{
   if(!matches())return false;
   const saved=this.read(row),now=this.store.now();
   if(saved.lease_until>now)return false;
   const same=saved.fingerprint===fingerprint;
   if(saved.error&&same&&saved.retry_at>now)return false;
   const age=saved.observed?now-Date.parse(saved.observed.observed_at):Infinity;
   // Usage missing (older installs) or past its reset is refreshed early, at most once a minute, unless the last read failed.
   const usageDue=!saved.usage_error&&age>=RETRY_MS&&(saved.observed?.usage===undefined||usageExpired(saved.observed.usage,now));
   if(same&&!force&&!saved.error&&saved.observed&&age<REFRESH_MS&&!usageDue)return false;
   this.save(row.id,{...saved,revision:row.revision,fingerprint,token,lease_until:now+LEASE_MS});
   return true;
  });
  if(!claimed)return;
  let observed,error,usage_error;
  try{
   if(identityError)throw Object.assign(Error(identityError),{code:identityError});
   const {usage_error:failedUsage,...profile}=await this.observe(config,JSON.parse(row.profile_json),{executable,signal,now:()=>new Date(this.store.now()).toISOString()});
   this.store.directory.validateProfile(profile);
   if(this.identify(config).fingerprint!==fingerprint)throw Object.assign(Error('NATIVE_EXECUTABLE_CHANGED'),{code:'NATIVE_EXECUTABLE_CHANGED'});
   usage_error=failedUsage;
   observed=Object.fromEntries(['observed_at','native_version','models','source',...(usage_error?[]:['usage'])].map(field=>[field,profile[field]]));
   if(!usage_error)observed.usage_observed_at=profile.observed_at;
  }catch(e){error=e.code??'NATIVE_PROFILE_FAILED';}
  this.store.transaction(()=>{
   if(!matches())return;
   const saved=this.read(row),now=this.store.now();
   if(saved.token!==token||saved.lease_until<=now)return;
   // A failed usage read keeps the last native usage reading; expiry still applies to it.
   const kept=observed&&usage_error&&saved.observed?.usage!==undefined?{...observed,usage:saved.observed.usage,usage_observed_at:saved.observed.usage_observed_at??saved.observed.observed_at}:observed;
   this.save(row.id,{revision:row.revision,fingerprint,observed:kept??saved.observed,error,retry_at:error?now+RETRY_MS:null,usage_error:observed?usage_error??null:saved.usage_error??null});
  });
 }
}
