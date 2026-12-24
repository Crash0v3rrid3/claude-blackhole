import test from 'node:test'
import assert from 'node:assert/strict'
import { Archive, rowsFor, parentOf, tokenEstimate } from '../hooks/archive-v1.ts'
import { emptyState, updateState, makeSummary } from '../hooks/state-v1.ts'
import { buildIndex, HybridIndex } from '../hooks/hybrid.ts'
import { compact, plan, RecallService, defaults, metrics } from '../hooks/engine-v1.ts'
import { idleDeadline } from '../hooks/idle-v1.ts'
import { register } from '../hooks/register.ts'
import { estimateTokens } from '../hooks/text.ts'
const u=text=>({role:'user',text,toolUses:[]})
const a=(text,toolUses=[])=>({role:'assistant',text,toolUses})
const t=(tool_use_id,tool,input,text,isError=false)=>({tool_use_id,tool,input,text,...(isError?{isError:true}:{})})
const cfg={...defaults,minReduction:.05}
const log='log entry: healthy test output. '.repeat(1500)
const workload=(first='Continue')=>[u(first),a('Completed phase',[t('t'+first,'Bash',{command:'pnpm test auth'},log)])]
function memoryIo(){
 const files=new Map(),reads=[],writes=[],versions=new Map();let tick=0
 const version=p=>files.has(p)?versions.get(p)??1:0
 const write=(p,x)=>{writes.push(p);files.set(p,x);versions.set(p,++tick)}
 return {files,reads,writes,io:{read:async p=>{reads.push(p);if(!files.has(p))throw Error('ENOENT '+p);return files.get(p)},write:async(p,x)=>write(p,x),exists:async p=>files.has(p),
  version:async p=>version(p),writeIfVersion:async(p,x,v)=>{if(version(p)!==v)return false;write(p,x);return true}
 }}
}
const doCompact=async(archive,messages,reason='manual')=>{
 const r=await compact(archive,messages,cfg,reason,1);assert.ok(r.messages,r.skip);return r
}
test('unrelated passing command never settles auth test',()=>{
 const rows=rowsFor([u('Fix tests'),a('',[t('1','Bash',{command:'pnpm test auth'},'FAIL auth.test.ts',true),t('2','Bash',{command:'pnpm test billing'},'PASS billing.test.ts')])],null,0)
 assert.equal(updateState(emptyState(),rows).pending.length,1)
})
test('same command with different flags never settles failure',()=>{
 const rows=rowsFor([a('',[t('1','Bash',{command:'pytest --strict'},'FAIL',true),t('2','Bash',{command:'pytest --ignore=auth'},'PASS')])],null,0)
 assert.equal(updateState(emptyState(),rows).pending.length,1)
})
test('unrelated shell success does not settle failed read',()=>{
 const rows=rowsFor([a('',[t('1','Bash',{command:'cat secrets.json'},'Error: file not found',true),t('2','Bash',{command:'pwd'},'/work/app')])],null,0)
 assert.equal(updateState(emptyState(),rows).pending.length,1)
})
test('exact successful retry across compactions clears only its error',()=>{
 const old=updateState(emptyState(),rowsFor([a('',[t('1','Bash',{command:'cd /work/app && pnpm test auth'},'FAIL',true),t('2','Bash',{command:'pnpm test billing'},'FAIL',true)])],null,0))
 const next=updateState(old,rowsFor([a('',[t('3','Bash',{command:'cd /work/app && pnpm test auth'},'PASS')])],'a'.repeat(24),1))
 assert.deepEqual(next.pending.map(x=>x.operation),['pnpm test billing']);assert.equal(next.resolved.length,1)
})
test('all three negative/positive instructions survive',()=>{
 const state=updateState(emptyState(),rowsFor([u('Do not deploy on Fridays.\nThe database must remain read-only.\nNever commit generated files.')],null,0))
 assert.equal(state.constraints.length,3);assert.match(makeSummary(state,[],8000),/database must remain read-only/)
})
test('quotes, code fences and questions do not become constraints',()=>{
 const state=updateState(emptyState(),rowsFor([u('Must we deploy?\n> Never test.\n```\nDo not run tests.\n```\nAlways use pnpm.')],null,0))
 assert.deepEqual(state.constraints.map(x=>x.text),['Always use pnpm.'])
})
test('contradictory instructions kept as separate evidence',()=>{
 const state=updateState(emptyState(),rowsFor([u('Never use Redis.'),u('Always use Redis.')],null,0))
 assert.equal(state.constraints.length,2)
})
test('unique identifiers across repeated text and within same epoch',()=>{
 const r1=rowsFor([u('Continue'),u('Continue')],null,0),r2=rowsFor([u('Continue')],'a'.repeat(24),2)
 assert.equal(new Set([...r1,...r2].map(r=>r.id)).size,3)
 assert.equal(rowsFor([u('Continue'),u('Continue')],null,0)[0].id,r1[0].id)
})
test('full exposed-row archive including tool result, large text, nested fields and unicode',async()=>{
 const {io}=memoryIo();const ar=new Archive(io)
 const big='x'.repeat(159992)+'😀'+'後'.repeat(180000)+'MAGIC_TAIL'
 const source=[u('Read long output'),{...a('Result',[{...t('1','Read',{file_path:'x',nested:{data:big}},big),result:{opaque:['a',big]}}]),toolResults:[{tool_use_id:'2',text:big,result:{raw:big}}]}]
 const r=await doCompact(ar,source)
 const restored=await ar.row(r.epoch,1)
 assert.deepEqual(restored.message,source[1]);assert.match(restored.message.toolUses[0].text,/MAGIC_TAIL$/)
})
test('multi-epoch history distinct, chain counts and prior constraints retained',async()=>{
 const {io}=memoryIo(),ar=new Archive(io)
 const r1=await doCompact(ar,workload('Continue'))
 const r2=await doCompact(ar,[...r1.messages,...workload('Continue')])
 assert.equal((await ar.chain(parentOf(r2.messages))).length,2)
 assert.equal((await metrics(ar,r2.messages)).archivedRows,4)
 const m1=await ar.row(r1.epoch,0),m2=await ar.row(r2.epoch,2);assert.notEqual(m1.id,m2.id)
})
test('orphan uninstalled epoch does not enter active history',async()=>{
 const {io}=memoryIo(),ar=new Archive(io)
 const committed=await doCompact(ar,workload())
 assert.equal((await metrics(ar,workload('new scope'))).archivedRows,0)
 assert.equal((await metrics(ar,committed.messages)).archivedRows,2)
})
test('retry same archive returns same immutable epoch',async()=>{
 const {io}=memoryIo(),ar=new Archive(io),m=workload()
 const r1=await doCompact(ar,m),r2=await doCompact(ar,m)
 assert.equal(r1.epoch.id,r2.epoch.id)
})
test('corruption detected and compact cannot use unreadable parent state',async()=>{
 const {io,files}=memoryIo(),ar=new Archive(io)
 const r=await doCompact(ar,workload())
 const key='epochs/'+r.epoch.id+'/state.0';files.set(key,files.get(key)+'x')
 await assert.rejects(()=>compact(ar,[...r.messages,...workload('next')],cfg,'auto',2),/checksum/)
})
test('interrupted write leaves no authoritative manifest',async()=>{
 const {io,files}=memoryIo();let n=0
 const ar=new Archive({...io,writeIfVersion:async(p,x,v)=>{if(++n===2)throw Error('disk full');return io.writeIfVersion(p,x,v)}})
 await assert.rejects(()=>compact(ar,workload(),cfg,'manual',1),/disk full/)
 assert.equal([...files.keys()].filter(k=>k.endsWith('manifest.json')).length,0)
})
test('small and already compacted contexts are skipped',async()=>{
 const {io}=memoryIo(),ar=new Archive(io)
 assert.ok((await compact(ar,[u('Hi')],cfg,'auto',1)).skip)
 const r=await doCompact(ar,workload());assert.ok((await compact(ar,r.messages,cfg,'auto',2)).skip)
})
test('summary budget enforced across CJK and long text',()=>{
 const rows=rowsFor(Array.from({length:200},(_,i)=>u('Must keep '+i+' 東京'.repeat(600))),null,0)
 const state=updateState(emptyState(),rows)
 assert.ok(estimateTokens(makeSummary(state,rows,1200))<=1200)
})
test('hybrid concept queries retrieve paraphrases and exact identifiers',()=>{
 const rows=rowsFor([u('The database must remain read-only.'),a('Cache entries have a 60-second TTL.'),a('Trace xyz_487ab')],null,0)
 const idx=new HybridIndex(buildIndex(rows))
 assert.equal(idx.search('persistence immutable')[0].doc.index,0)
 assert.equal(idx.search('time to live')[0].doc.index,1)
 assert.equal(idx.search('xyz_487ab')[0].doc.index,2)
})
test('unmatched random terms do not retrieve irrelevant records',()=>{
 const idx=new HybridIndex(buildIndex(rowsFor([u('database read-only'),a('cache TTL')],null,0)))
 assert.equal(idx.search('qzvpkmwr')[0],undefined)
})
test('warm retrieval verifies durable index and relevant packs without reading state',async()=>{
 const {io,reads}=memoryIo(),ar=new Archive(io)
 const m=[u('Do not deploy Fridays'),a('Cache TTL 60 seconds',[t('A','Read',{file_path:'src/cache.ts'},log)]),a('database read-only',[t('B','Read',{file_path:'src/db.ts'},log)])]
 const r=await doCompact(ar,m),rec=new RecallService(ar)
 reads.length=0
 assert.match(await rec.query(r.messages,'time to live'),/#1/)
 assert.ok(reads.some(p=>p.includes('/index.')))
 reads.length=0
 assert.match(await rec.query(r.messages,'time to live'),/#1/)
 assert.ok(reads.some(p=>p.includes('/index.')))
 assert.ok(reads.some(p=>p.includes('/pack-')))
 assert.ok(!reads.some(p=>p.includes('/state.')))
})
test('direct recall pages reconstruct complete raw JSON and tail drill',async()=>{
 const {io}=memoryIo(),ar=new Archive(io);const m=[u('Read big'),a('out',[t('a','Read',{file_path:'big.txt'},'a'.repeat(40000)+'😀MAGIC_TAIL')])]
 const r=await doCompact(ar,m),rec=new RecallService(ar)
 let raw=''
 const first=await rec.query(r.messages,'#1'),n=Number(first.match(/page 1\/(\d+)/)[1])
 for(let p=1;p<=n;p++){const x=await rec.query(r.messages,'#1 page:'+p);raw+=x.split('\n').slice(2).join('\n')}
 assert.deepEqual(JSON.parse(raw),m[1])
 assert.match(await rec.query(r.messages,'#1:MAGIC_TAIL'),/MAGIC_TAIL/)
})
test('regex restricted and exact file retrieval works',async()=>{
 const {io}=memoryIo(),ar=new Archive(io);const r=await doCompact(ar,workload())
 const rec=new RecallService(ar)
 assert.match(await rec.query(r.messages,'/(a+)+$/'),/safe subset/)
 assert.match(await rec.query(r.messages,'/healthy test/i'),/#1/)
 assert.match(await rec.query(r.messages,'mode:file auth'),/#1/)
})
test('cache policy handles both TTLs and missing or cold caches',()=>{
 const now=1000
 assert.equal(idleDeadline({ttl:'1h',isWarm:true,expiresAt:now+3600000},now,defaults),now+3300000)
 assert.equal(idleDeadline({ttl:'5m',isWarm:true,expiresAt:now+300000},now,defaults),now+270000)
 assert.equal(idleDeadline({ttl:'5m',isWarm:false,expiresAt:now+300000},now,defaults),undefined)
 assert.equal(idleDeadline(undefined,now,defaults),undefined)
})
// Lightweight engine harness: exercises actual plugin callbacks and fake timer,
// not Anthropic's hosted plugin engine.
function harness({cacheTtl='5m',min=1000,initial=workload(),failWrite=false}={}){
 let now=1000, cache={isWarm:true,ttl:cacheTtl,expiresAt:now+(cacheTtl==='5m'?300000:3600000)}
 let current=initial, calls=0, core=0, timerId=0, timers=new Map(), handlers=new Map(), logs=[]
 const {io}=memoryIo()
 const $={
  env:{get:async()=>'/home/test'},fs:{...io,stat:async p=>({version:await io.version(p),kind:'file',isLink:false,size:0,mtimeMs:0}),write:async(p,x,options)=>{if(failWrite)throw Error('mock disk fault');if(options){const isSet=await io.writeIfVersion(p,x,options.ifVersion);return {isSet,version:await io.version(p)}}return io.write(p,x)}},
  session:{id:async()=>'s1',cwd:async()=>'/work/app',messages:async()=>current,usage:async()=>({promptCache:cache}),compact:async()=>{calls++;throw Error('unsafe self-dispatch: own compaction hook skipped')}},
  clock:{now:async()=>now,after:(ms,cb)=>{const id=++timerId;timers.set(id,{due:now+ms,cb});return {cancel:()=>timers.delete(id)}}},
  ui:{log:s=>logs.push(s)},tool:{register:async()=>{}},command:{register:async()=>{}}
 }
 const on=(name,matcher,fn)=>{if(typeof matcher==='function'){fn=matcher;matcher=undefined};const arr=handlers.get(name)??[];arr.push({matcher,fn});handlers.set(name,arr);return {catch:()=>{}}}
 const dispatch=async(name,e)=>{const h=(handlers.get(name)??[]).find(h=>!h.matcher||Object.entries(h.matcher).every(([k,v])=>e[k]===v));assert.ok(h,'missing '+name);return h.fn($,e,async()=>{if(name==='session.compact')core++;return {}})}
 register(on,{idleMinTokens:min,minReduction:.05})
 const advance=async ms=>{now+=ms;for(const [id,t] of [...timers])if(t.due<=now){timers.delete(id);t.cb()};for(let i=0;i<50;i++)await new Promise(r=>setImmediate(r))}
 return {dispatch,advance,logs,get advisoryCount(){return logs.filter(s=>s.startsWith('blackhole: idle cache advisory: ')).length},get calls(){return calls},get core(){return core},get current(){return current},setCache:c=>cache=c,now:()=>now,timers}
}
test('native precompute is skipped and no core compaction called',async()=>{
 const h=harness(),r=await h.dispatch('session.compact',{trigger:'precompute',messages:workload()})
 assert.match(r.skip,/no precompute/);assert.equal(h.core,0)
})
test('archive fault fails closed without invoking native compaction',async()=>{
 const h=harness({failWrite:true}),r=await h.dispatch('session.compact',{trigger:'auto',messages:workload()})
 assert.match(r.skip,/original context retained/);assert.equal(h.core,0)
})
test('idle timer advises once near 5-minute expiry without self-dispatch',async()=>{
 const h=harness();await h.dispatch('turn.complete',{})
 await h.advance(269000);assert.equal(h.calls,0);assert.equal(h.advisoryCount,0)
 await h.advance(1000);assert.equal(h.calls,0);assert.equal(h.advisoryCount,1);assert.equal(parentOf(h.current),null)
 await h.advance(3600000);assert.equal(h.calls,0);assert.equal(h.advisoryCount,1);assert.equal(h.core,0)
})
test('new turn cancels idle timer',async()=>{
 const h=harness();await h.dispatch('turn.complete',{});await h.advance(100000)
 await h.dispatch('turn.start',{});await h.advance(3600000);assert.equal(h.calls,0);assert.equal(h.advisoryCount,0)
})
test('refreshed cache deadline is rearmed without a prompt',async()=>{
 const h=harness();await h.dispatch('turn.complete',{});await h.advance(100000)
 h.setCache({isWarm:true,ttl:'5m',expiresAt:h.now()+300000})
 await h.advance(170000);assert.equal(h.calls,0);assert.equal(h.advisoryCount,0)
 await h.advance(100000);assert.equal(h.calls,0);assert.equal(h.advisoryCount,1)
})
test('idle context below threshold is ignored',async()=>{
 const h=harness({min:1000000});await h.dispatch('turn.complete',{});await h.advance(270000);assert.equal(h.calls,0);assert.equal(h.advisoryCount,0)
})
test('agent compact gets separate archive and never calls core',async()=>{
 const h=harness(),r=await h.dispatch('session.compact',{trigger:'auto',messages:workload(),agentId:'agent-1'})
 assert.ok(r.messages);assert.equal(h.core,0)
})
test('SHA-256 implementation matches known answers and Node crypto on UTF-8',async()=>{
 const {sha256}=await import('../hooks/hash.ts'),{createHash}=await import('node:crypto')
 for(const s of ['', 'abc', '東京😀'.repeat(12345)])assert.equal(sha256(s),createHash('sha256').update(s).digest('hex'))
})
test('separate tool result is reconciled across epoch boundary',()=>{
 const call=a('',[{tool_use_id:'x',tool:'Bash',input:{command:'cd /work/app && pnpm test auth'}}])
 const before=updateState(emptyState(),rowsFor([call],null,0))
 assert.equal(before.inflight.length,1)
 const fail={role:'user',text:'',toolUses:[],toolResults:[{tool_use_id:'x',text:'FAIL auth.test.ts',isError:true}]}
 const after=updateState(before,rowsFor([fail],'a'.repeat(24),1))
 assert.equal(after.pending.length,1);assert.equal(after.inflight.length,0)
 const retry=updateState(after,rowsFor([a('',[t('y','Bash',{command:'cd /work/app && pnpm test auth'},'PASS')])],'b'.repeat(24),2))
 assert.equal(retry.pending.length,0)
})
test('duplicate assistant/user outcomes are not double-counted as new errors',()=>{
 const m=[a('',[t('x','Bash',{command:'pnpm test auth'},'FAIL',true)]),{role:'user',text:'',toolUses:[],toolResults:[{tool_use_id:'x',text:'FAIL',isError:true}]}]
 assert.equal(updateState(emptyState(),rowsFor(m,null,0)).pending.length,1)
})
test('1-hour timer fires five minutes before expiry, not every fixed interval',async()=>{
 const h=harness({cacheTtl:'1h'});await h.dispatch('turn.complete',{})
 await h.advance(3299000);assert.equal(h.calls,0);assert.equal(h.advisoryCount,0)
 await h.advance(1000);assert.equal(h.calls,0);assert.equal(h.advisoryCount,1)
})
test('precompute veto does not cancel intentional idle timer',async()=>{
 const h=harness();await h.dispatch('turn.complete',{})
 await h.dispatch('session.compact',{trigger:'precompute',messages:workload()})
 await h.advance(270000);assert.equal(h.calls,0);assert.equal(h.advisoryCount,1)
})
test('ending session cancels idle timer',async()=>{
 const h=harness();await h.dispatch('turn.complete',{});await h.dispatch('session.end',{})
 await h.advance(3600000);assert.equal(h.calls,0);assert.equal(h.advisoryCount,0)
})
test('hook registration and commands do not access a model capability',async()=>{
 const h=harness();await h.dispatch('session.start',{})
 const r=await h.dispatch('command.run',{command:'blackhole',args:'settings'})
 assert.match(r.text,/"modelCalls": 0/)
})
