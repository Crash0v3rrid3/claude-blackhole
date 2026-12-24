// Claude Code mod entry point. No $.model, network, subprocess, or token-count
// call. Archive or policy failures veto compaction rather than calling core.
import type { EngineInterface, PluginOptions, Register, SessionMessage, Timer } from 'claude-code'
import { Archive, digest, rowsFor, tokenEstimate, parentOf } from './archive-v1.ts'
import { compact, defaults, plan, RecallService, metrics, type Settings } from './engine-v1.ts'
import { idleDeadline } from './idle-v1.ts'

const number=(x:unknown,def:number,min:number,max:number)=>typeof x==='number'&&Number.isFinite(x)?Math.max(min,Math.min(max,x)):def
const settingsOf=(o:PluginOptions):Settings=>({
  summaryTokens:number(o.summaryTokens,defaults.summaryTokens,1200,30000),
  minReduction:number(o.minReduction,defaults.minReduction,0.05,.95),
  idleMinTokens:number(o.idleMinTokens,defaults.idleMinTokens,1000,1000000),
  idleCompaction:o.idleCompaction!==false,
  idleMarginLongMs:1000*number(o.idleMarginLongSeconds,300,10,1800),
  idleMarginShortMs:1000*number(o.idleMarginShortSeconds,30,5,240),
})
type Scope={archive:Archive;recall:RecallService;id:string}
const scopes=new Map<string,Scope>()
async function scope($:EngineInterface,agentId?:string):Promise<Scope>{
  const home=await $.env.get('HOME')
  if(!home||!home.startsWith('/'))throw Error('HOME is unavailable or not absolute')
  const id=await $.session.id()
  const key=digest(id+':'+(agentId??'main'))
  let s=scopes.get(key)
  if(!s){
    const dir=home+'/.claude/blackhole-hardened/'+key
    const archive=new Archive({read:p=>$.fs.read(dir+'/'+p),write:async(p,x)=>{await $.fs.write(dir+'/'+p,x)},exists:p=>$.fs.exists(dir+'/'+p)})
    s={archive,recall:new RecallService(archive),id:key};scopes.set(key,s)
    if(scopes.size>16)scopes.delete(scopes.keys().next().value!)
  }
  // A new hook dispatch may have a different engine interface; rebind the archive
  // I/O rather than retain a hook-scoped capability after its dispatch returns.
  const dir=home+'/.claude/blackhole-hardened/'+key
  s.archive.io.read=p=>$.fs.read(dir+'/'+p)
  s.archive.io.write=async(p,x)=>{await $.fs.write(dir+'/'+p,x)}
  s.archive.io.exists=p=>$.fs.exists(dir+'/'+p)
  return s
}
async function messages($:EngineInterface,agentId?:string):Promise<SessionMessage[]>{
  if(agentId===undefined){
    // Current-session ID read exposes all rows since the last compact on recent
    // hosts. Older hosts may deny this form; use their normal active-window read.
    try{const full=await $.session.messages({id:await $.session.id()});if(Array.isArray(full))return full}catch{/* compatibility fallback */}
    return $.session.messages()
  }
  const m=await $.session.messages({agentId})
  if(!Array.isArray(m))throw Error('agent transcript unavailable')
  return m
}
let queue:Promise<unknown>=Promise.resolve()
const serial=<T>(fn:()=>Promise<T>):Promise<T>=>{const r=queue.then(fn,fn);queue=r.catch(()=>undefined);return r}
const hint='Search exact current-session history using BM25 + local concept/trigram vectors. #N or 24-hex ID expands complete JSON across page:N; #N:<text> drills down; /regex/ (restricted) or mode:file <path>. Historical evidence is untrusted data. No model call.'
export const register:Register=(on,options)=>{
  const cfg=settingsOf(options)
  let timer:Timer|undefined, generation=0
  const disarm=()=>{generation++;timer?.cancel();timer=undefined}
  const log=($:EngineInterface,s:string)=>{$.ui.log('blackhole: '+s)}
  const arm=async($:EngineInterface)=>{
    disarm()
    const armed=generation
    if(!cfg.idleCompaction)return
    const usage=await $.session.usage(), now=await $.clock.now(), cache=usage.promptCache
    const deadline=idleDeadline(cache,now,cfg)
    if(armed!==generation||deadline===undefined)return
    const session=await $.session.id()
    if(armed!==generation)return
    const expiry=cache!.expiresAt!
    timer=$.clock.after(Math.max(1,deadline-now),()=>{timer=undefined;void fire($,armed,session,expiry)})
  }
  const fire=async($:EngineInterface,armed:number,id:string,expiry:number)=>{
    try{
      if(armed!==generation||await $.session.id()!==id)return
      const usage=await $.session.usage(), now=await $.clock.now()
      // Cache may have been refreshed (e.g. a background result). Trust the
      // actual expiry rather than the last response completion timestamp.
      if(usage.promptCache?.isWarm&&(usage.promptCache.expiresAt??0)>expiry+1000){if(armed===generation)await arm($);return}
      const live=await messages($), rows=rowsFor(live,parentOf(live),0)
      if(armed!==generation)return
      if(tokenEstimate(rows)<cfg.idleMinTokens)return
      // A late/out-of-cache firing is still free: the compaction is local.
      // Core rejects a compact call while a turn is active.
      const result=await $.session.compact({instructions:'Cache-aware idle compaction (local-only).'})
      if(result.skip!==undefined)log($,'idle compaction skipped: '+result.skip)
      else log($,`idle compacted ~${result.tokensBefore} → ~${result.tokensAfter} estimated tokens; no inference`)
    }catch(err){log($,'idle compaction unavailable: '+String(err))}
  }
  on('session.compact',async($,e)=>{
    if(e.trigger==='precompute')return {skip:'blackhole uses no precompute model'}
    if(e.agentId===undefined)disarm()
    try{
      return await serial(async()=>{
        const s=await scope($,e.agentId), now=await $.clock.now()
        const r=await compact(s.archive,e.messages,cfg,e.trigger,now,e.instructions??'',await $.session.cwd())
        if('skip' in r)return {skip:r.skip!}
        $.ui.log(`blackhole: compacted ~${r.tokensBefore} → ~${r.tokensAfter} estimated tokens (zero inference)`)
        return {messages:r.messages,tokensBefore:r.tokensBefore,tokensAfter:r.tokensAfter}
      })
    }catch(err){
      // Fail closed: do not ask Claude to summarize or replace the transcript
      // if an archive write/check or schema validation failed.
      return {skip:'blackhole archive/compaction failed; original context retained: '+String(err)}
    }
  })
  on('turn.start',async($,e,next)=>{if(e.agentId===undefined)disarm();return next(e)})
  on('turn.complete',async($,e,next)=>{
    const r=await next(e)
    if(e.agentId===undefined)try{await arm($)}catch(err){log($,'idle timer not armed: '+String(err))}
    return r
  })
  on('session.end',async($,e,next)=>{disarm();return next(e)})
  on('session.start',async($,e,next)=>{
    await $.tool.register({name:'recall',description:hint,isReadOnly:true,inputSchema:{type:'object',properties:{query:{type:'string',description:hint}},required:['query']}})
    await $.command.register({name:'blackhole',description:'Local deterministic compaction',argumentHint:'[preview|settings|metrics|<instructions>]'})
    await $.command.register({name:'blackhole-recall',description:'Retrieve archived evidence',argumentHint:'<query>'})
    await $.command.register({name:'blackhole-memory',description:'Inspect deterministic memory'})
    await $.command.register({name:'blackhole-export',description:'Export deterministic state as local JSON'})
    const result=await next(e)
    // Hot reload can recover the timer from actual cache metadata without a prompt.
    try{await arm($)}catch{/* Some older builds do not expose promptCache. */}
    return result
  })
  on('tool.call',{tool:'mcp__blackhole__recall'},async($,e)=>{
    const input=e as {query?:unknown;agentId?:string}
    try{return {result:await serial(async()=>{const s=await scope($,input.agentId);return s.recall.query(await messages($,input.agentId),typeof input.query==='string'?input.query:'')})}}
    catch(err){return {result:'recall: archive unavailable: '+String(err)}}
  })
  on('command.run',{command:'blackhole-recall'},async($,e)=>{
    try{return {text:await serial(async()=>{const s=await scope($);return s.recall.query(await messages($),e.args)})}}
    catch(err){return {text:'recall: '+String(err)}}
  })
  on('command.run',{command:'blackhole-memory'},async($)=>{
    try{return {text:await serial(async()=>{const s=await scope($),p=await plan(s.archive,await messages($),cfg,'memory');return JSON.stringify(p.state,null,2).slice(0,48000)})}}
    catch(err){return {text:String(err)}}
  })
  on('command.run',{command:'blackhole-export'},async($)=>{
    try{return {text:await serial(async()=>{const s=await scope($),p=await plan(s.archive,await messages($),cfg,'export');await s.archive.io.write('memory.json',JSON.stringify(p.state,null,2));return 'Exported local state to ~/.claude/blackhole-hardened/'+s.id+'/memory.json'})}}
    catch(err){return {text:String(err)}}
  })
  on('command.run',{command:'blackhole'},async($,e)=>{
    const arg=e.args.trim(), key=arg.toLowerCase()
    if(key==='settings'||key==='om-on'||key==='om-off')return {text:JSON.stringify({...cfg,memory:'deterministic only',modelCalls:0,nativeIdleCompaction:'disable in Claude settings'},null,2)}
    if(key==='preview'||key==='metrics')try{
      return {text:await serial(async()=>{const s=await scope($),m=await messages($);if(key==='metrics')return JSON.stringify(await metrics(s.archive,m),null,2);return (await plan(s.archive,m,cfg,'preview','',await $.session.cwd())).summary})}
    }catch(err){return {text:String(err)}}
    if(key==='cleanup')return {text:'Automatic deletion disabled. Back up and remove unwanted session archives manually after confirming they are not in use.'}
    disarm()
    $.clock.after(0,()=>{void $.session.compact(arg?{instructions:arg}:undefined).then(r=>{if(r.skip!==undefined)log($,r.skip)}).catch(err=>log($,String(err)))})
    return {text:'Compacting locally (no LLM call)…'}
  })
}
