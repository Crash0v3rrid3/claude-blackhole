import test from 'node:test'
import assert from 'node:assert/strict'
import { register } from '../hooks/register.ts'

const workload=marker=>[
  {role:'user',text:marker,toolUses:[]},
  {role:'assistant',text:'Finished work',toolUses:[{
    tool_use_id:'tool-1',tool:'Bash',input:{command:'pnpm test'},
    text:'Repeated lengthy test output. '.repeat(1500)
  }]}
]
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r});return {promise,resolve}}
function harness({ttl='5m',denyFullRead=false,missingVersion=false,missingCasResult=false}={}){
  let now=1000,sessionId='session-A',cache={isWarm:true,ttl,expiresAt:now+(ttl==='5m'?300000:3600000)}
  const sessions=new Map([['session-A',new Map([[undefined,workload('MAIN_MARKER')]])]])
  const files=new Map(),versions=new Map(),timers=new Map(),handlers=new Map(),logs=[]
  let timerId=0,calls=0,versionId=0,onMessages
  const current=(agentId)=>sessions.get(sessionId)?.get(agentId)
  const setCurrent=(messages,agentId)=>sessions.get(sessionId).set(agentId,messages)
  const swap=id=>{sessionId=id;if(!sessions.has(id))sessions.set(id,new Map([[undefined,workload('NEW_SESSION_MARKER')]]))}
  const $={
    env:{get:async()=>'/home/test'},
    fs:{
      read:async p=>{if(!files.has(p))throw Error('ENOENT '+p);return files.get(p)},
      write:async(p,x,options)=>{
        const old=versions.get(p)??0
        if(options&&old!==options.ifVersion)return {isSet:false,version:old}
        files.set(p,x);const version=++versionId;versions.set(p,version)
        if(options&&!missingCasResult)return {isSet:true,version}
      },
      exists:async p=>files.has(p),
      stat:async p=>{
        if(!files.has(p))throw Error('ENOENT '+p)
        return {kind:'file',size:files.get(p).length,mtimeMs:1,isLink:false,version:missingVersion?undefined:versions.get(p)}
      }
    },
    session:{id:async()=>sessionId,cwd:async()=>'/work/app',usage:async()=>({promptCache:cache}),
      messages:async(args)=>{
        if(onMessages)await onMessages()
        if(args?.id&&denyFullRead)return {deny:'By-id read unavailable'}
        const rows=current(args?.agentId)
        if(!rows)return {deny:'Agent transcript unavailable'}
        // The documented ordinary SessionMessage read returns at most 4096
        // newest rows; only the by-id form exposes the complete main window.
        return args?.id?rows:rows.slice(-4096)
      },
      // A plugin-origin call does not reenter its own session.compact hook.
      compact:async()=>{calls++;throw Error('unsafe self-dispatch')}
    },
    clock:{now:async()=>now,after:(ms,cb)=>{const id=++timerId;timers.set(id,{due:now+ms,cb});return {cancel:()=>timers.delete(id)}}},
    ui:{log:s=>logs.push(s)},tool:{register:async()=>{}},command:{register:async()=>{}}
  }
  const on=(name,matcher,fn)=>{
    if(typeof matcher==='function'){fn=matcher;matcher=undefined}
    const arr=handlers.get(name)??[],registration={matcher,fn};arr.push(registration);handlers.set(name,arr)
    return {catch:fn=>{registration.catch=fn}}
  }
  const dispatch=async(name,e={},next=async()=>({}))=>{
    const h=(handlers.get(name)??[]).find(h=>!h.matcher||Object.entries(h.matcher).every(([k,v])=>Array.isArray(e[k])?e[k].includes(v):e[k]===v))
    return h?h.fn($,e,next):next(e)
  }
  const compact=async(agentId,trigger='manual',instructions)=>{
    const result=await dispatch('session.compact',{trigger,messages:current(agentId),agentId,instructions},async()=>{throw Error('unexpected native compaction')})
    if(result.messages)setCurrent(result.messages,agentId)
    return result
  }
  const advisories=()=>logs.filter(s=>s.startsWith('blackhole: idle cache advisory: '))
  const recall=async(agentId,query='#0')=>(await dispatch('tool.call',{tool:'mcp__blackhole__recall',agentId,query})).result
  register(on,{idleMinTokens:1000,minReduction:.05})
  const drain=async()=>{for(let i=0;i<35;i++)await new Promise(r=>setImmediate(r))}
  const advance=async ms=>{now+=ms;for(const [id,t] of [...timers])if(t.due<=now){timers.delete(id);t.cb()}await drain()}
  const measure=async c=>{cache=c;await dispatch('session.measure',{changed:['promptCache'],promptCache:c})}
  return {dispatch,compact,recall,advance,drain,measure,advisories,handlers,files,timers,logs,setCurrent,swap,setCache:c=>{cache=c},setArchiveFaults:(faults)=>{missingVersion=faults.missingVersion??false;missingCasResult=faults.missingCasResult??false},onMessages:fn=>{onMessages=fn},now:()=>now,get calls(){return calls}}
}
test('shorter cache TTL immediately replaces the previous one-hour timer',async()=>{
  const h=harness({ttl:'1h'})
  await h.dispatch('turn.complete',{turnId:'turn-1'})
  await h.advance(100000)
  await h.measure({isWarm:true,ttl:'5m',expiresAt:h.now()+300000})
  assert.deepEqual([...h.timers.values()].map(t=>t.due),[h.now()+270000])
  await h.advance(269999);assert.equal(h.calls,0);assert.equal(h.advisories().length,0)
  await h.advance(1);assert.equal(h.calls,0);assert.equal(h.advisories().length,1)
})
test('cache refresh postpones a scheduled timer and one-shot remains consumed',async()=>{
  const h=harness()
  await h.dispatch('turn.complete',{turnId:'turn-1'})
  await h.advance(100000)
  const refreshed={isWarm:true,ttl:'5m',expiresAt:h.now()+300000}
  await h.measure(refreshed)
  assert.deepEqual([...h.timers.values()].map(t=>t.due),[h.now()+270000])
  await h.advance(170000);assert.equal(h.calls,0);assert.equal(h.advisories().length,0)
  await h.advance(100000);assert.equal(h.calls,0);assert.equal(h.advisories().length,1)
  await h.measure({isWarm:true,ttl:'1h',expiresAt:h.now()+3600000})
  await h.dispatch('session.state',{status:'idle'})
  await h.advance(3600000);assert.equal(h.calls,0);assert.equal(h.advisories().length,1);assert.equal(h.timers.size,0)
})
test('main and background activity suppress measure events until idle',async()=>{
  const h=harness()
  await h.dispatch('turn.start',{turnId:'turn-1'})
  await h.dispatch('session.state',{status:'busy'})
  await h.measure({isWarm:true,ttl:'5m',expiresAt:h.now()+300000})
  assert.equal(h.timers.size,0)
  await h.dispatch('turn.complete',{turnId:'turn-1'})
  assert.equal(h.timers.size,0)
  await h.dispatch('session.state',{status:'waiting'})
  assert.equal(h.timers.size,0)
  await h.dispatch('session.state',{status:'idle'})
  assert.equal(h.timers.size,1)
  await h.advance(270000);assert.equal(h.calls,0);assert.equal(h.advisories().length,1)
})
test('delayed turn completion cannot rearm after next turn starts',async()=>{
  const h=harness(),hold=deferred()
  await h.dispatch('turn.start',{turnId:'turn-1'})
  const stale=h.dispatch('turn.complete',{turnId:'turn-1'},()=>hold.promise)
  await h.dispatch('turn.start',{turnId:'turn-2'})
  hold.resolve({});await stale
  assert.equal(h.timers.size,0)
  await h.advance(270000);assert.equal(h.calls,0);assert.equal(h.advisories().length,0)
})
test('old queued timer callback cannot clobber the refreshed timer',async()=>{
  const h=harness()
  await h.dispatch('turn.complete',{turnId:'turn-1'})
  const stale=[...h.timers.values()][0].cb
  await h.measure({isWarm:true,ttl:'1h',expiresAt:h.now()+3600000})
  stale();await h.drain()
  await h.dispatch('turn.start',{turnId:'turn-2'})
  assert.equal(h.timers.size,0)
})
test('session stop and aborted completion cancel and suppress rearming',async()=>{
  const h=harness()
  await h.dispatch('turn.complete',{turnId:'turn-1'})
  await h.dispatch('session.stop',{isTurnRunning:false})
  await h.measure({isWarm:true,ttl:'5m',expiresAt:h.now()+300000})
  await h.dispatch('turn.complete',{turnId:'turn-1',isAborted:true})
  await h.advance(270000)
  assert.equal(h.calls,0);assert.equal(h.advisories().length,0);assert.equal(h.timers.size,0)
})
test('session load cancels an old idle timer, including same-ID rewind',async()=>{
  const h=harness()
  await h.dispatch('turn.complete',{turnId:'turn-1'})
  await h.dispatch('session.load',{id:'session-A',messages:[]},async()=>({id:'session-A'}))
  await h.advance(270000);assert.equal(h.calls,0);assert.equal(h.advisories().length,0)
  await h.dispatch('turn.start',{turnId:'turn-2'})
  await h.measure({isWarm:true,ttl:'5m',expiresAt:h.now()+300000})
  await h.dispatch('turn.complete',{turnId:'turn-2'})
  await h.dispatch('session.load',{id:'session-B'},async()=>{h.swap('session-B');return {id:'session-B'}})
  await h.advance(270000);assert.equal(h.calls,0);assert.equal(h.advisories().length,0)
})
test('actual archive directories and archived recall are isolated across main, agents, and sessions',async()=>{
  const h=harness()
  // Literal agent ID "main" must not resolve to the main transcript's path.
  h.setCurrent(workload('AGENT_MARKER'),'main')
  h.setCurrent(workload('OTHER_AGENT_MARKER'),'agent-2')
  for(const id of [undefined,'main','agent-2'])assert.ok((await h.compact(id)).messages)
  const dirs=()=>new Set([...h.files.keys()].map(p=>p.split('/')[5]))
  assert.equal(dirs().size,3)
  assert.match(await h.recall(undefined),/MAIN_MARKER/)
  assert.doesNotMatch(await h.recall(undefined),/AGENT_MARKER/)
  assert.match(await h.recall('main'),/AGENT_MARKER/)
  assert.doesNotMatch(await h.recall('main'),/MAIN_MARKER/)
  assert.match(await h.recall('agent-2'),/OTHER_AGENT_MARKER/)
  assert.match(await h.recall('unknown'),/agent transcript unavailable/i)
  await h.dispatch('session.load',{id:'session-B'},async()=>{h.swap('session-B');return {id:'session-B'}})
  assert.ok((await h.compact()).messages)
  assert.equal(dirs().size,4)
  assert.match(await h.recall(undefined),/NEW_SESSION_MARKER/)
  assert.doesNotMatch(await h.recall(undefined),/AGENT_MARKER/)
  await h.dispatch('session.load',{id:'session-A'},async()=>{h.swap('session-A');return {id:'session-A'}})
  const original=await h.recall(undefined)
  assert.match(original,/MAIN_MARKER/);assert.doesNotMatch(original,/NEW_SESSION_MARKER/)
})

test('host-level compaction hook budget fallback vetoes native inference',async()=>{
  const h=harness(),fallback=h.handlers.get('session.compact')[0].catch
  assert.equal(typeof fallback,'function')
  assert.match((await fallback()).skip,/original context retained/)
})

test('bare /blackhole never starts plugin-origin native compaction',async()=>{
  const h=harness()
  const result=await h.dispatch('command.run',{command:'blackhole',args:''})
  assert.match(result.text,/\/compact/)
  await h.advance(1)
  assert.equal(h.calls,0)
  assert.equal(h.files.size,0)
})

const crowded=(marker,count)=>Array.from({length:count},(_,i)=>({role:'user',text:i?('message '+i):marker,toolUses:[]}))
test('main by-id full read permits more than 4096 rows and preserves #0',async()=>{
  const h=harness()
  h.setCurrent(crowded('FIRST_MAIN_ROW',4097))
  assert.match(await h.recall(undefined),/FIRST_MAIN_ROW/)
})
test('main fallback refuses exactly capped rows instead of resetting recall identities',async()=>{
  const h=harness({denyFullRead:true})
  h.setCurrent(crowded('MISSING_FIRST_MAIN_ROW',4097))
  const result=await h.recall(undefined)
  assert.match(result,/incomplete.*4096/i)
  assert.doesNotMatch(result,/message 1/)
  assert.equal(h.files.size,0)
})
test('agent capped read refuses exactly 4096 rows rather than presenting a false #0',async()=>{
  const h=harness()
  h.setCurrent(crowded('MISSING_FIRST_AGENT_ROW',4097),'agent-1')
  const result=await h.recall('agent-1')
  assert.match(result,/incomplete.*4096/i)
  assert.doesNotMatch(result,/message 1/)
  assert.equal(h.files.size,0)
})
test('genuine short main fallback and agent windows still support recall',async()=>{
  const h=harness({denyFullRead:true})
  h.setCurrent(workload('FIRST_AGENT_ROW'),'agent-1')
  assert.match(await h.recall(undefined),/MAIN_MARKER/)
  assert.match(await h.recall('agent-1'),/FIRST_AGENT_ROW/)
})
test('an armed timer does not advise after missing, expired, or cold cache metadata',async()=>{
  for(const state of [undefined,{isWarm:true,ttl:'5m',expiresAt:2000},{isWarm:false,ttl:'5m',expiresAt:500000}]){
    const h=harness()
    await h.dispatch('turn.complete',{turnId:'t'})
    assert.equal(h.timers.size,1)
    h.setCache(state)
    await h.advance(270000)
    assert.equal(h.advisories().length,0)
    assert.equal(h.calls,0)
    assert.equal(h.files.size,0)
    assert.equal(h.timers.size,0)
    // A later genuine refresh should rearm: the earlier notice never fired.
    await h.measure({isWarm:true,ttl:'5m',expiresAt:h.now()+300000})
    await h.advance(270000)
    assert.equal(h.advisories().length,1)
  }
})
test('a late timer that misses the actual deadline emits no advisory',async()=>{
  const h=harness()
  await h.dispatch('turn.complete',{turnId:'t'})
  await h.advance(300000)
  assert.equal(h.advisories().length,0)
})
test('timer rechecks a refreshed expiry even before a measure event arrives',async()=>{
  const h=harness()
  await h.dispatch('turn.complete',{turnId:'t'})
  await h.advance(100000)
  h.setCache({isWarm:true,ttl:'5m',expiresAt:h.now()+300000})
  await h.advance(170000)
  assert.equal(h.advisories().length,0)
  await h.advance(100000)
  assert.equal(h.advisories().length,1)
})
test('missing cache metadata during asynchronous archive inspection suppresses advisory',async()=>{
  const h=harness()
  await h.dispatch('turn.complete',{turnId:'t'})
  h.onMessages(async()=>h.setCache(undefined))
  await h.advance(270000)
  assert.equal(h.advisories().length,0)
})

test('host adapter rejects missing conditional-write result instead of installing summary',async()=>{
  const h=harness({missingCasResult:true})
  const result=await h.compact()
  assert.match(result.skip,/conditional write result unavailable|original context retained/i)
  assert.equal(result.messages,undefined)
  assert.equal([...h.files.keys()].filter(p=>p.endsWith('/manifest.sha256')).length,0)
})
test('host adapter refuses to replace interrupted partial bytes without a stat version',async()=>{
  const h=harness({missingCasResult:true})
  assert.ok((await h.compact()).skip)
  assert.ok(h.files.size>0)
  for(const path of h.files.keys())h.files.set(path,'interrupted partial bytes')
  const before=new Map(h.files)
  h.setArchiveFaults({missingVersion:true})
  const result=await h.compact()
  assert.match(result.skip,/file version unavailable|original context retained/i)
  assert.equal(result.messages,undefined)
  for(const [path,bytes] of before)assert.equal(h.files.get(path),bytes)
})
