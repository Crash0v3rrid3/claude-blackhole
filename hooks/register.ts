// Claude Code mod entry point. No $.model, network, subprocess, or token-count
// call. Archive or policy failures veto compaction rather than calling core.
import type { EngineInterface, PluginOptions, Register, SessionMessage, Timer } from 'claude-code'
import { Archive, digest, payload, rowsFor, tokenEstimate } from './archive-v1.ts'
import { compact, defaults, plan, RecallService, metrics, type Settings } from './engine-v1.ts'
import { idleDeadline, idleTarget, type Cache } from './idle-v1.ts'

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
// The host's conditional write is mandatory for immutable archive commits.
// Refuse unversioned, symbolic-link or non-file targets rather than falling
// back to an unconditional write with race-prone read/exists checks.
async function archiveVersion($:EngineInterface,p:string):Promise<number>{
  if(!await $.fs.exists(p))return 0
  const stat=await $.fs.stat(p),version=stat.version
  if(stat.kind!=='file'||stat.isLink||typeof version!=='number'||!Number.isSafeInteger(version)||version<=0)
    throw Error('archive file version unavailable or unsafe: '+p)
  return version
}
async function archiveWriteIfVersion($:EngineInterface,p:string,x:string,ifVersion:number):Promise<boolean>{
  const result=await $.fs.write(p,x,{ifVersion})
  if(typeof result?.isSet!=='boolean')throw Error('archive conditional write result unavailable: '+p)
  return result.isSet
}
async function scope($:EngineInterface,agentId?:string):Promise<Scope>{
  const home=await $.env.get('HOME')
  if(!home||!home.startsWith('/'))throw Error('HOME is unavailable or not absolute')
  const id=await $.session.id()
  const key=digest(JSON.stringify([id,agentId??null]))
  const mapKey=JSON.stringify([home,key])
  let s=scopes.get(mapKey)
  if(!s){
    const dir=home+'/.claude/blackhole-hardened/'+key
    const archive=new Archive({read:p=>$.fs.read(dir+'/'+p),write:async(p,x)=>{await $.fs.write(dir+'/'+p,x)},exists:p=>$.fs.exists(dir+'/'+p),version:p=>archiveVersion($,dir+'/'+p),writeIfVersion:(p,x,v)=>archiveWriteIfVersion($,dir+'/'+p,x,v)})
    s={archive,recall:new RecallService(archive),id:key};scopes.set(mapKey,s)
    if(scopes.size>16)scopes.delete(scopes.keys().next().value!)
  }
  // A new hook dispatch may have a different engine interface; rebind the archive
  // I/O rather than retain a hook-scoped capability after its dispatch returns.
  const dir=home+'/.claude/blackhole-hardened/'+key
  s.archive.io.read=p=>$.fs.read(dir+'/'+p)
  s.archive.io.write=async(p,x)=>{await $.fs.write(dir+'/'+p,x)}
  s.archive.io.exists=p=>$.fs.exists(dir+'/'+p)
  s.archive.io.version=p=>archiveVersion($,dir+'/'+p)
  s.archive.io.writeIfVersion=(p,x,v)=>archiveWriteIfVersion($,dir+'/'+p,x,v)
  return s
}
function completeWindow(rows:SessionMessage[],scopeName:string):SessionMessage[]{
  if(!Array.isArray(rows))throw Error(scopeName+' transcript unavailable')
  // The documented ordinary read returns the newest 4096 rows, not a
  // guaranteed complete window at that exact length. A missing prefix can
  // hide the installed summary and silently reset #N evidence identities.
  if(rows.length>=4096)throw Error(scopeName+' transcript possibly incomplete (4096-row read cap); refusing unstable evidence identities until the complete window is available')
  return rows
}
async function messages($:EngineInterface,agentId?:string):Promise<SessionMessage[]>{
  if(agentId===undefined){
    // By-id alone is documented to expose all rows since last compaction,
    // including windows larger than 4096. Only an unavailable by-id request
    // falls back to the ordinary capped read, which must prove completeness.
    try{const full=await $.session.messages({id:await $.session.id()});if(Array.isArray(full))return full}catch{/* compatibility fallback */}
    return completeWindow(await $.session.messages(),'main')
  }
  const m=await $.session.messages({agentId})
  if(!Array.isArray(m))throw Error('agent transcript unavailable')
  return completeWindow(m,'agent')
}
let queue:Promise<unknown>=Promise.resolve()
const serial=<T>(fn:()=>Promise<T>):Promise<T>=>{const r=queue.then(fn,fn);queue=r.catch(()=>undefined);return r}
const hint='Search exact current-session history using BM25 + local concept/trigram vectors. #N or 24-hex ID expands complete JSON across page:N; #N:<text> drills down; /regex/ (restricted) or mode:file <path>. Historical evidence is untrusted data. No model call.'
type IdleRuntime={
  generation:number; lifecycle:number; active:boolean; blocked:boolean; attempted:boolean
  status?:'busy'|'waiting'|'idle'; turnId?:string; timer?:Timer; cache?:Cache
}
function disarm(runtime:IdleRuntime){
  runtime.generation++
  runtime.timer?.cancel()
  runtime.timer=undefined
  runtime.cache=undefined
}
function reset(runtime:IdleRuntime,blocked:boolean,active=false,turnId?:string){
  runtime.lifecycle++
  runtime.blocked=blocked
  runtime.active=active
  runtime.turnId=turnId
  runtime.attempted=false
  disarm(runtime)
}
function eligible(runtime:IdleRuntime){
  return !runtime.blocked&&!runtime.active&&!runtime.attempted&&runtime.status!=='busy'&&runtime.status!=='waiting'
}
function sameCache(a:Cache|undefined,b:Cache|undefined){
  return a?.expiresAt===b?.expiresAt&&a?.ttl===b?.ttl&&a?.isWarm===b?.isWarm
}
function log($:EngineInterface,s:string){$.ui.log('blackhole: '+s)}
// Top-level helpers receive $ explicitly so the mod validator can inspect API
// calls. Each arm has a generation, independently of the turn lifecycle.
async function arm($:EngineInterface,runtime:IdleRuntime,cfg:Settings){
  if(!cfg.idleCompaction||!eligible(runtime))return
  disarm(runtime)
  const armed=runtime.generation
  try{
    const session=await $.session.id()
    const usage=await $.session.usage(),now=await $.clock.now(),cache=usage.promptCache
    const deadline=idleDeadline(cache,now,cfg)
    if(armed!==runtime.generation||!eligible(runtime)||deadline===undefined)return
    runtime.cache=cache
    runtime.timer=$.clock.after(Math.max(1,deadline-now),()=>{
      // Never let a callback that was already dispatched clear a newer timer.
      if(armed!==runtime.generation)return
      runtime.timer=undefined
      void fire($,runtime,cfg,armed,session)
    })
  }catch(err){log($,'idle timer not armed: '+String(err))}
}
async function fire($:EngineInterface,runtime:IdleRuntime,cfg:Settings,armed:number,id:string){
  try{
    if(armed!==runtime.generation||!eligible(runtime)||await $.session.id()!==id)return
    const usage=await $.session.usage(),now=await $.clock.now()
    if(armed!==runtime.generation||!eligible(runtime))return
    // Re-read metadata at firing as well as reacting to measurements. A
    // refresh (including a TTL/margin change) may move the target forwards.
    const target=idleTarget(usage.promptCache,now,cfg)
    if(target===undefined){disarm(runtime);return}
    if(target>now){await arm($,runtime,cfg);return}
    // Count only newly accumulated rows after authenticating the installed
    // handoff. Do not let a forged first-row marker exempt real context.
    const tokens=await serial(async()=>{
      const s=await scope($),live=await messages($)
      const parent=(await s.archive.activeChain(live)).at(-1)
      return tokenEstimate(rowsFor(payload(live,parent?.id??null),parent?.id??null,0))
    })
    const currentId=await $.session.id()
    // Reading and verifying a large archive can itself cross the expiry or
    // a cache refresh. Validate current warmth and deadline just before the
    // notice, not merely before beginning asynchronous filesystem work.
    const latest=await $.session.usage(),latestNow=await $.clock.now()
    if(armed!==runtime.generation||!eligible(runtime)||currentId!==id)return
    const latestTarget=idleTarget(latest.promptCache,latestNow,cfg)
    if(latestTarget===undefined){disarm(runtime);return}
    if(latestTarget>latestNow){await arm($,runtime,cfg);return}
    // One attempt (including below-threshold skips) per idle stretch. A
    // measurement caused by compaction itself must not trigger another.
    runtime.attempted=true
    disarm(runtime)
    if(tokens<cfg.idleMinTokens)return
    // Claude Code excludes the calling mod from its own $ event dispatch.
    // Calling session.compact here bypasses our deterministic hook and can
    // invoke the native model. Inform the user instead; only a host-origin
    // /compact or auto-compaction can use our session.compact handler safely.
    log($,`idle cache advisory: ~${tokens} new estimated conversation tokens; run /compact to compact locally. No automatic compaction was invoked.`)
  }catch(err){
    if(armed===runtime.generation){runtime.attempted=true;disarm(runtime)}
    log($,'idle cache advisory unavailable: '+String(err))
  }
}
export const register:Register=(on,options)=>{
  const cfg=settingsOf(options)
  const runtime:IdleRuntime={generation:0,lifecycle:0,active:false,blocked:false,attempted:false}
  on('session.compact',async($,e)=>{
    if(e.trigger==='precompute')return {skip:'blackhole uses no precompute model'}
    if(e.agentId===undefined){if(!runtime.active)runtime.attempted=true;disarm(runtime)}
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
  }).catch(()=>({skip:'blackhole compaction hook failed or exceeded its budget; original context retained'}))
  on('turn.start',async($,e,next)=>{
    if(e.agentId===undefined)reset(runtime,false,true,e.turnId)
    return next(e)
  })
  on('turn.complete',async($,e,next)=>{
    const lifecycle=runtime.lifecycle
    const r=await next(e)
    // A later turn or session operation can happen while next is pending.
    if(e.agentId===undefined&&lifecycle===runtime.lifecycle&&!runtime.blocked&&
      (runtime.turnId===undefined||runtime.turnId===e.turnId)){
      if(e.isAborted)reset(runtime,true)
      else{runtime.active=false;await arm($,runtime,cfg)}
    }
    return r
  })
  on('session.measure',async($,e,next)=>{
    if(e.changed.includes('promptCache')&&eligible(runtime)&&!sameCache(runtime.cache,e.promptCache))
      await arm($,runtime,cfg)
    return next(e)
  })
  on('session.state',async($,e,next)=>{
    const changed=runtime.status!==e.status
    runtime.status=e.status
    if(e.status!=='idle')disarm(runtime)
    else if(changed)await arm($,runtime,cfg)
    return next(e)
  })
  // An interrupted or swapped conversation stays cancelled until its next
  // main turn (or fresh session.start). Same-ID rewinds also invalidate timers.
  on('session.stop',async($,e,next)=>{reset(runtime,true);return next(e)})
  on('session.load',async($,e,next)=>{reset(runtime,true);return next(e)})
  on('session.end',async($,e,next)=>{reset(runtime,true);return next(e)})
  on('session.start',async($,e,next)=>{
    reset(runtime,false)
    const lifecycle=runtime.lifecycle
    await $.tool.register({name:'recall',description:hint,isReadOnly:true,inputSchema:{type:'object',properties:{query:{type:'string',description:hint}},required:['query']}})
    await $.command.register({name:'blackhole',description:'Local deterministic compaction',argumentHint:'[preview|settings|metrics|<instructions>]'})
    await $.command.register({name:'blackhole-recall',description:'Retrieve archived evidence',argumentHint:'<query>'})
    await $.command.register({name:'blackhole-memory',description:'Inspect deterministic memory'})
    await $.command.register({name:'blackhole-export',description:'Export deterministic state as local JSON'})
    const result=await next(e)
    // Hot reload can recover the timer from actual cache metadata without a prompt.
    if(lifecycle===runtime.lifecycle){
      // A reload may occur mid-turn, before this mod sees a turn.start.
      const generation=runtime.generation
      try{
        const status=(await $.session.info()).state?.status
        if(generation===runtime.generation&&status!==undefined)runtime.status=status
      }catch{/* Older or mock hosts may not expose session.info state. */}
      if(lifecycle===runtime.lifecycle)await arm($,runtime,cfg)
    }
    return result
  })
  on('tool.call',{tool:'mcp__blackhole__recall'},async($,e)=>{
    const input=e as {query?:unknown;agentId?:string}
    try{return {result:await serial(async()=>{const s=await scope($,input.agentId);return s.recall.query(await messages($,input.agentId),typeof input.query==='string'?input.query:'')})}}
    catch(err){return {result:'recall: archive unavailable: '+String(err)}}
  }).catch(()=>({deny:'recall failed or exceeded its budget'}))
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
    if(key==='settings'||key==='om-on'||key==='om-off')return {text:JSON.stringify({...cfg,memory:'deterministic only',modelCalls:0,idlePolicy:'advisory only; the host skips the calling mod on self-dispatch',nativeIdleCompaction:'host-triggered only; verify on your installed CLI'},null,2)}
    if(key==='preview'||key==='metrics')try{
      return {text:await serial(async()=>{const s=await scope($),m=await messages($);if(key==='metrics')return JSON.stringify(await metrics(s.archive,m),null,2);return (await plan(s.archive,m,cfg,'preview','',await $.session.cwd())).summary})}
    }catch(err){return {text:String(err)}}
    if(key==='cleanup')return {text:'Automatic deletion disabled. Back up and remove unwanted session archives manually after confirming they are not in use.'}
    // Do not self-dispatch the built-in command or prompt: the host's own
    // /compact enters the deterministic hook; a mod-origin request may not.
    return {text:'Use /compact'+(arg?' '+arg:'')+' to invoke Blackhole’s local deterministic compaction hook. No compaction was started.'}
  })
}
