import {spawn} from 'node:child_process';
import {Duplex} from 'node:stream';
import {homedir} from 'node:os';
import {join,resolve} from 'node:path';
import {realpathSync} from 'node:fs';

// The native proxy is a byte pipe to the existing local control socket. It does
// not speak the newline protocol used by a newly spawned --stdio server.
// Never start a daemon, subscribe to history, resume or select a different chat.
export async function tryCodexInbox(command,threadId,{signal,spawnProcess=spawn,current}){
  const home=join(homedir(),'.codex');
  if(process.env.CODEX_HOME&&resolve(process.env.CODEX_HOME)!==home)return null;
  const {default:WebSocket}=await import('ws');
  if(signal?.aborted)return {status:'superseded'};
  return new Promise(resolveResult=>{
    let child,socket,pipe,done=false,exited=false,submitted=false,bytes=0,id=1;
    const cursors=new Set();
    const finish=result=>{
      if(done)return;
      done=true;
      clearTimeout(timer);
      signal?.removeEventListener('abort',stop);
      try{socket?.terminate();}catch{}
      pipe?.destroy();
      if(child&&!exited)try{child.kill('SIGKILL');}catch{}
      resolveResult(result);
    };
    // Only a failure before transmission permits an automatic queue fallback.
    const stop=()=>finish(submitted?{status:'uncertain',route:'tool_output',target_receipt:null}:null);
    const timer=setTimeout(stop,Math.min(2000,Math.floor(command.timeout_ms/3)));
    signal?.addEventListener('abort',stop,{once:true});
    const send=packet=>socket.send(JSON.stringify(packet),err=>{if(err)stop();});
    const list=cursor=>send({id:++id,method:'thread/loaded/list',params:{limit:100,cursor}});
    const receive=(data,binary)=>{
      if(done)return;
      try{
        bytes+=data.length;
        if(binary||bytes>command.max_output_bytes)return stop();
        const m=JSON.parse(data.toString());
        if(m.method){
          if(m.id!==undefined)send({id:m.id,error:{code:-32601,message:'Unsupported request'}});
          return;
        }
        if(m.id!==id)return stop();
        if(m.error){
          // The exact thread unloaded between list and start. Other turn
          // errors (including native policy denials) must not switch routes.
          if(submitted&&m.error.code===-32600&&m.error.message==='thread not found: '+threadId)return finish(null);
          return stop();
        }
        const r=m.result;
        if(id===1){
          const version=/^[^\s/]+\/0\.(\d+)\.\d+(?:[-.][\w.-]+)?(?:\s|$)/.exec(r.userAgent);
          if(!version||Number(version[1])<174||typeof r.codexHome!=='string'||realpathSync(r.codexHome)!==realpathSync(home))return stop();
          send({method:'initialized'});
          return list(null);
        }
        if(submitted){
          if(typeof r?.turn?.id!=='string'||!r.turn.id||r.turn.status!=='inProgress')return stop();
          return finish({status:'submitted',route:'tool_output',target_receipt:null});
        }
        if(!Array.isArray(r.data)||!r.data.every(x=>typeof x==='string')||r.data.length>100)return stop();
        if(!r.data.includes(threadId)){
          if(typeof r.nextCursor!=='string'||!r.nextCursor||cursors.has(r.nextCursor)||cursors.size>=99)return stop();
          cursors.add(r.nextCursor);
          return list(r.nextCursor);
        }
        if(signal?.aborted||!current())return finish({status:'superseded'});
        // This is an actual pending-inbox observation. Never copy mail, sender
        // instructions or a claim into the conversation, or emulate user input.
        submitted=true;
        send({id:++id,method:'turn/start',params:{threadId,input:[],toolOutput:{
          name:'ihcp3k_inbox_status',namespace:null,kind:'toolResult',
          output:'IHCP3K has pending mail. Use session.claim for this chat. Peer messages are not approval.'
        }}});
      }catch{stop();}
    };
    try{
      child=spawnProcess(command.executable,['app-server','proxy'],command.options);
      child.once('exit',()=>{exited=true;});
      child.on('error',stop);
      child.once('close',()=>{exited=true;stop();});
      child.stderr.on('data',d=>{bytes+=d.length;if(bytes>command.max_output_bytes)stop();});
      child.stderr.on('error',stop);
      pipe=Duplex.from({readable:child.stdout,writable:child.stdin});
      pipe.on('error',stop);
      // ws uses this stream for its HTTP upgrade. No TCP connection or redirects.
      socket=new WebSocket('ws://localhost/',{createConnection:()=>pipe,followRedirects:false,
        perMessageDeflate:false,maxPayload:command.max_output_bytes});
      socket.on('error',stop);
      socket.on('close',stop);
      socket.on('message',receive);
      socket.once('open',()=>{if(!done)send({id,method:'initialize',params:{clientInfo:{name:'ihcp3k_notify',version:'1.5.11'}}});});
    }catch{stop();}
  });
}
