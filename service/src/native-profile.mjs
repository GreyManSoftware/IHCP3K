import {spawn,spawnSync} from 'node:child_process';
import {resolveExecutable} from './trusted-executable.mjs';
import {ServiceError} from './store.mjs';
import {StringDecoder} from 'node:string_decoder';

export async function observeNativeProfile(config,previous,{
 spawnProcess=spawn,runVersion=spawnSync,now=()=>new Date().toISOString(),signal,executable=resolveExecutable(config)
}={}){
 if(signal?.aborted)throw new ServiceError('NATIVE_PROFILE_CANCELLED');
 const v=runVersion(executable,['--version'],{windowsHide:true,shell:false,encoding:'utf8',timeout:5000,maxBuffer:65536,cwd:config.cwd});
 if(v.error||v.status!==0||!v.stdout?.trim())throw new ServiceError('NATIVE_VERSION_UNAVAILABLE');
 const native_version=v.stdout.trim().slice(0,200),observed_at=now();
 if(config.type!=='codex')return {...previous,native_version,observed_at,models:previous.models.map(m=>({...m,access:'unknown',source:'No verified native model-list adapter; previous catalogue is advisory'})),source:'Native --version; model access unknown (no supported catalogue adapter)'};
 const {models,usage,usage_error}=await new Promise((resolve,reject)=>{
  let child,buffer='',bytes=0,seq=1,cursor=null,complete=false,settled=false,exited=false,timer,listed=false,usage,usage_error;
  const models=[],ids=new Set(),cursors=new Set(),decoder=new StringDecoder('utf8');
  const cleanup=()=>{clearTimeout(timer);signal?.removeEventListener('abort',abort);};
  const fail=code=>{
   if(settled)return;
   settled=true;cleanup();
   if(!exited)try{child?.kill('SIGKILL');}catch{/* Preserve the failure even if the child is gone. */}
   for(const stream of [child?.stdin,child?.stdout,child?.stderr])stream?.destroy?.();
   reject(new ServiceError(code));
  };
  // Models are complete before usage is asked for, so a usage failure never discards the model list.
  const finish=()=>{
   if(settled)return;
   settled=true;cleanup();
   if(!exited)try{child?.kill('SIGKILL');}catch{/* The result is already complete. */}
   resolve({models,usage,usage_error});
  };
  const abort=()=>fail('NATIVE_PROFILE_CANCELLED');
  const send=m=>child.stdin.write(JSON.stringify(m)+'\n');
  const env={...process.env};delete env.NODE_OPTIONS;delete env.NODE_PATH;
  try{child=spawnProcess(executable,config.transport==='proxy'?['app-server','proxy']:['app-server','--stdio'],{cwd:config.cwd,env,windowsHide:true,shell:false,stdio:['pipe','pipe','pipe']});}
  catch{fail('NATIVE_PROFILE_START_FAILED');return;}
  timer=setTimeout(()=>{if(listed&&!complete){usage_error='NATIVE_USAGE_TIMEOUT';finish();}else fail('NATIVE_PROFILE_TIMEOUT');},config.timeout_ms??15000);
  child.on('spawn',()=>{if(settled&&!exited)try{child.kill('SIGKILL');}catch{/* Best effort. */}});
  child.on('exit',()=>{exited=true;});
  child.on('error',()=>fail('NATIVE_PROFILE_START_FAILED'));
  child.stdin.on('error',()=>{if(listed&&!complete&&!signal?.aborted){usage_error='NATIVE_USAGE_WRITE_FAILED';finish();}else fail('NATIVE_PROFILE_WRITE_FAILED');});
  child.stderr.on('data',d=>{bytes+=d.length;if(bytes>4194304)fail('NATIVE_PROFILE_OUTPUT_LIMIT');});
  child.stdout.on('data',d=>{
   if(settled)return;
   bytes+=d.length;if(bytes>4194304){fail('NATIVE_PROFILE_OUTPUT_LIMIT');return;}
   buffer+=decoder.write(d);
   for(let n;!settled&&(n=buffer.indexOf('\n'))>=0;){
    const line=buffer.slice(0,n);buffer=buffer.slice(n+1);if(!line.trim())continue;
    try{
     const m=JSON.parse(line);
     if(m.method&&m.id!==undefined){if(!complete)send({id:m.id,error:{code:-32601,message:'Read-only profile observer'}});continue;}
     if(m.id===undefined)continue;
     if(listed&&!complete&&m.id===seq){
      if(m.error)usage_error='NATIVE_USAGE_RPC_FAILED';
      else try{usage=parseUsage(m.result,observed_at);}catch{usage_error='NATIVE_USAGE_INVALID';}
      complete=true;child.stdin.end();continue;
     }
     if(complete||m.id!==seq||m.error)throw new ServiceError('NATIVE_PROFILE_RPC_FAILED');
     if(seq===1)send({method:'initialized'});
     else{
      if(!Array.isArray(m.result?.data))throw new ServiceError('NATIVE_PROFILE_INVALID_MODELS');
      for(const row of m.result.data){
       if(typeof row?.id!=='string'||!row.id||row.id.length>200||ids.has(row.id))throw new ServiceError('NATIVE_PROFILE_INVALID_MODELS');
       const display=row.displayName;
       const named=typeof display==='string'&&display.trim()&&display.length<=200&&!/[\x00-\x1f\x7f]/.test(display);
       ids.add(row.id);models.push({id:row.id,...(named?{display_name:display}:{}),access:'available',source:'Native model/list at '+observed_at});
      }
      if(models.length>200)throw new ServiceError('NATIVE_PROFILE_MODEL_LIMIT');
      cursor=m.result.nextCursor;
      if(cursor===null){listed=true;send({id:++seq,method:'account/rateLimits/read'});continue;}
      if(typeof cursor!=='string'||!cursor||cursors.has(cursor)||cursors.size>=100)throw new ServiceError('NATIVE_PROFILE_INVALID_CURSOR');
      cursors.add(cursor);
     }
     send({id:++seq,method:'model/list',params:{limit:100,cursor}});
    }catch(e){fail(e.code??'NATIVE_PROFILE_INVALID_OUTPUT');}
   }
  });
  child.on('close',code=>{
   exited=true;
   if(settled)return;
   if(listed&&!complete){usage_error='NATIVE_USAGE_INCOMPLETE';finish();return;}
   if(!complete||code!==0){fail('NATIVE_PROFILE_INCOMPLETE');return;}
   finish();
  });
  signal?.addEventListener('abort',abort,{once:true});
  if(signal?.aborted){abort();return;}
  try{send({id:1,method:'initialize',params:{clientInfo:{name:'ihcp3k_profile',version:'1.5.11'}}});}
  catch{fail('NATIVE_PROFILE_WRITE_FAILED');}
 });
 return {...previous,native_version,observed_at,models,usage:usage??previous.usage,source:'Native --version, paginated read-only model/list and account/rateLimits/read',...(usage_error?{usage_error}:{})};
}

const USAGE_SOURCE='Native account/rateLimits/read';
// Keeps only window percentages and reset times; account IDs, credits and plan details are not recorded.
export function parseUsage(result,observed_at){
 const invalid=()=>new ServiceError('NATIVE_USAGE_INVALID');
 const single=result?.rateLimits;
 const byId=result?.rateLimitsByLimitId??(single?{[single.limitId??'codex']:single}:null);
 if(!byId||typeof byId!=='object'||Array.isArray(byId))throw invalid();
 const usage=[];
 for(const key of Object.keys(byId).sort()){
  const limit=byId[key];
  if(!limit||typeof limit!=='object'||Array.isArray(limit))throw invalid();
  const pool=typeof limit.limitId==='string'&&limit.limitId?limit.limitId:key;
  if(!pool||pool.length>100)throw invalid();
  for(const [slot,w] of [['primary',limit.primary],['secondary',limit.secondary]]){
   if(w===null||w===undefined)continue;
   const {usedPercent,windowDurationMins,resetsAt}=w;
   if(!Number.isFinite(usedPercent)||usedPercent<0)throw invalid();
   // The App Server schema allows a null duration; label such a window by its slot.
   const unknown=windowDurationMins===null||windowDurationMins===undefined;
   if(!unknown&&(!Number.isInteger(windowDurationMins)||windowDurationMins<=0))throw invalid();
   if(!(resetsAt===null||resetsAt===undefined||Number.isFinite(resetsAt)&&resetsAt>0&&resetsAt<1e11))throw invalid();
   usage.push({pool,window:unknown?slot+' window':windowDurationMins+' minutes',source:USAGE_SOURCE,observed_at,percent_used:Math.min(100,usedPercent),resets_at:resetsAt===null||resetsAt===undefined?null:new Date(resetsAt*1000).toISOString()});
  }
 }
 if(usage.length>50)throw invalid();
 return usage;
}
