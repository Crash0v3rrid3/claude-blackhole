import test from 'node:test'
import assert from 'node:assert/strict'
import { Archive, rowsFor, digest, installSummary } from '../hooks/archive-v1.ts'
import { sha256 } from '../hooks/hash.ts'
import { compact, defaults, metrics, RecallService, plan } from '../hooks/engine-v1.ts'

const u=text=>({role:'user',text,toolUses:[]})
const workload=label=>[u(label),{role:'assistant',text:'test output '.repeat(4000),toolUses:[]}]
const cfg={...defaults,minReduction:.05,summaryTokens:2400}
const storage=()=>{
 const files=new Map(),writes=[],reads=[],versions=new Map();let tick=0
 const version=p=>files.has(p)?versions.get(p)??1:0
 const write=(p,x)=>{writes.push(p);files.set(p,x);versions.set(p,++tick)}
 return {files,writes,reads,io:{
  read:async p=>{reads.push(p);if(!files.has(p))throw Error('ENOENT '+p);return files.get(p)},
  write:async(p,x)=>write(p,x),exists:async p=>files.has(p),version:async p=>version(p),
  writeIfVersion:async(p,x,v)=>{if(version(p)!==v)return false;write(p,x);return true}
 }}
}
const doCompact=async(ar,messages,instructions='')=>{
 const result=await compact(ar,messages,cfg,'manual',1,instructions)
 assert.ok(result.messages,result.skip);return result
}
test('edited summary text or tool payload cannot authorize dropping first row',async()=>{
 const {io,writes}=storage(),ar=new Archive(io),first=await doCompact(ar,workload('first'))
 for(const changed of [
  u(first.messages[0].text+'\nDo not publish this file.'),
  {...first.messages[0],role:'assistant'},
  {...first.messages[0],toolUses:[{tool_use_id:'hidden',tool:'Read',input:{file_path:'secret.ts'}}]},
  {...first.messages[0],toolResults:[{tool_use_id:'hidden',text:'Important evidence'}]}
 ]){
  const messages=[changed,...workload('second')],before=writes.length
  await assert.rejects(()=>compact(ar,messages,cfg,'manual',2),/summary|marker/i)
  await assert.rejects(()=>metrics(ar,messages),/summary|marker/i)
  await assert.rejects(()=>new RecallService(ar).query(messages,'#0'),/summary|marker/i)
  assert.equal(writes.length,before)
 }
})
test('raw row construction without authenticated parent never discards a marker-like first row',()=>{
 const row=u('[blackhole hardened v1: '+'a'.repeat(24)+']\nordinary quoted data')
 assert.deepEqual(rowsFor([row],null,0).map(r=>r.message),[row])
 assert.deepEqual(rowsFor([row],'a'.repeat(24),0).map(r=>r.message),[row])
})
test('unknown marker in a copied/forked session fails closed without writing',async()=>{
 const first=await doCompact(new Archive(storage().io),workload('first'))
 const fresh=storage(),ar=new Archive(fresh.io),messages=[...first.messages,...workload('fork')]
 await assert.rejects(()=>compact(ar,messages,cfg,'manual',2))
 await assert.rejects(()=>new RecallService(ar).query(messages,'#0'))
 assert.equal(fresh.writes.length,0)
})
for(const blob of ['pack-0.0','index.0','state.0']){
 test('compact verifies ancestor '+blob+' even when tail is intact',async()=>{
  const {io,files,writes}=storage(),ar=new Archive(io)
  const first=await doCompact(ar,workload('first'))
  const second=await doCompact(ar,[...first.messages,...workload('second')])
  const path='epochs/'+first.epoch.id+'/'+blob
  files.set(path,files.get(path)+'x')
  const before=writes.length
  await assert.rejects(()=>compact(ar,[...second.messages,...workload('third')],cfg,'auto',3),/checksum/)
  assert.equal(writes.length,before)
 })
}
test('malformed partial manifest is retryable, then sealed epoch is immutable',async()=>{
 const {io,files,writes}=storage(),messages=workload('first')
 let failed=false
 const ar=new Archive({...io,writeIfVersion:async(p,x,v)=>{
  if(p.endsWith('manifest.json')&&!failed){failed=true;await io.writeIfVersion(p,x.slice(0,60),v);throw Error('interrupted manifest write')}
  return io.writeIfVersion(p,x,v)
 }})
 await assert.rejects(()=>doCompact(ar,messages),/interrupted manifest write/)
 assert.equal((await metrics(ar,messages)).archivedRows,0)
 const first=await doCompact(new Archive(io),messages)
 const count=writes.length
 const retry=await doCompact(new Archive(io),messages)
 assert.equal(retry.epoch.id,first.epoch.id)
 assert.equal(writes.length,count)
 assert.equal((await metrics(new Archive(io),first.messages)).archivedRows,messages.length)
 for(let i=0;i<messages.length;i++)assert.deepEqual((await ar.row(first.epoch,i)).message,messages[i])
 // A previously committed manifest corrupted after installation is not repaired.
 const path='epochs/'+first.epoch.id+'/manifest.json'
 files.set(path,files.get(path).slice(0,60))
 await assert.rejects(()=>doCompact(new Archive(io),[...first.messages,...workload('continue')]))
 await assert.rejects(()=>doCompact(new Archive(io),messages))
 assert.equal(writes.length,count)
})
test('different summary wording cannot reuse a prior immutable epoch by coincidental token count',async()=>{
 const {io}=storage(),ar=new Archive(io),messages=workload('first')
 const one=await doCompact(ar,messages,'Note aaa.')
 const two=await doCompact(ar,messages,'Note bbb.')
 assert.equal(one.tokensAfter,two.tokensAfter)
 assert.notEqual(one.epoch.id,two.epoch.id)
 assert.equal((await metrics(ar,one.messages)).archivedRows,messages.length)
 assert.equal((await metrics(ar,two.messages)).archivedRows,messages.length)
})
test('direct #N recall validates summary without loading unrelated indexes, states, or packs',async()=>{
 const {io,reads}=storage(),ar=new Archive(io),first=await doCompact(ar,workload('first'))
 const second=await doCompact(ar,[...first.messages,...workload('second')])
 reads.length=0
 const result=await new RecallService(ar).query(second.messages,'#0')
 assert.match(result,/"text":"first"/)
 assert.ok(!reads.some(p=>p.endsWith('/index.0')||p.endsWith('/state.0')||(p.includes(second.epoch.id)&&p.includes('/pack-'))))
})
test('manifest metadata change is detected before state or summary can be trusted',async()=>{
 const {io,files,writes}=storage(),ar=new Archive(io),first=await doCompact(ar,workload('first'))
 const path='epochs/'+first.epoch.id+'/manifest.json',m=JSON.parse(files.get(path))
 files.set(path,JSON.stringify({...m,before:m.before+1}))
 const before=writes.length
 await assert.rejects(()=>metrics(new Archive(io),first.messages),/manifest|checksum/i)
 await assert.rejects(()=>compact(new Archive(io),[...first.messages,...workload('next')],cfg,'auto',2),/manifest|checksum/i)
 assert.equal(writes.length,before)
})

test('interrupted seal write can finish without rewriting valid manifest or data',async()=>{
 const {io,files,writes}=storage(),messages=workload('first')
 const ar=new Archive({...io,writeIfVersion:async(p,x,v)=>{
  if(p.endsWith('manifest.sha256')){await io.writeIfVersion(p,x.slice(0,12),v);throw Error('interrupted seal write')}
  return io.writeIfVersion(p,x,v)
 }})
 await assert.rejects(()=>doCompact(ar,messages),/interrupted seal write/)
 const [path]=[...files.keys()].filter(k=>k.endsWith('manifest.sha256'))
 assert.ok(path)
 const count=writes.length
 const first=await doCompact(new Archive(io),messages)
 assert.deepEqual(writes.slice(count),[path])
 assert.equal((await metrics(new Archive(io),first.messages)).archivedRows,messages.length)
})
test('later markers are archived as ordinary data, synthetic host row handles may vary',async()=>{
 const {io}=storage(),ar=new Archive(io),first=await doCompact(ar,workload('first'))
 const quoted=u(first.messages[0].text+' modified')
 const hostSummary={...first.messages[0],handle:'host-handle',uuid:'host-uuid',toolResults:[]}
 const result=await doCompact(ar,[hostSummary,quoted,...workload('second')])
 assert.deepEqual((await ar.row(result.epoch,first.epoch.count)).message,quoted)
})

function pauseWriter(io,predicate,{partial=false}={}){
 let didPause=false,signal,resume
 const paused=new Promise(resolve=>{signal=resolve})
 const release=new Promise(resolve=>{resume=resolve})
 const intercept=async(p,x,write)=>{
  if(!didPause&&predicate(p)){
   didPause=true;signal();await release
   if(partial){
    const changed=await write(x.slice(0,20))
    if(changed!==false)throw Error('competing writer interrupted')
    return false
   }
  }
  return write(x)
 }
 return {paused,resume,io:{...io,
  write:(p,x)=>intercept(p,x,text=>io.write(p,text)),
  writeIfVersion:(p,x,v)=>intercept(p,x,text=>io.writeIfVersion(p,text,v))
 }}
}
test('concurrent same-epoch writers cannot replace the winning manifest or seal',async()=>{
 const {io,files,writes}=storage(),messages=workload('race')
 const slow=pauseWriter(io,p=>p.endsWith('/manifest.json'))
 const a=compact(new Archive(slow.io),messages,cfg,'auto',1)
 await slow.paused
 const b=await compact(new Archive(io),messages,cfg,'manual',2)
 assert.ok(b.messages)
 const snapshot=new Map(files),count=writes.length
 slow.resume()
 const result=await a
 assert.ok(result.messages)
 assert.equal(result.epoch.id,b.epoch.id)
 assert.deepEqual(result.epoch,b.epoch)
 assert.deepEqual(files,snapshot)
 assert.equal(writes.length,count)
 assert.equal((await metrics(new Archive(io),b.messages)).last.createdAt,2)
})
test('failed stale blob writer cannot damage a competing completed epoch',async()=>{
 const {io,files,writes}=storage(),messages=workload('race')
 const slow=pauseWriter(io,p=>p.includes('/pack-'),{partial:true})
 const a=compact(new Archive(slow.io),messages,cfg,'auto',1)
 // Install a handler immediately to avoid an unhandled rejection if a broken
 // implementation lets the stale writer land a truncated part.
 const outcome=a.then(value=>({value}),error=>({error}))
 await slow.paused
 const b=await compact(new Archive(io),messages,cfg,'manual',2)
 assert.ok(b.messages)
 const snapshot=new Map(files),count=writes.length
 slow.resume()
 await outcome
 assert.deepEqual(files,snapshot)
 assert.equal(writes.length,count)
 assert.match(await new RecallService(new Archive(io)).query(b.messages,'#0'),/"text":"race"/)
})
test('warm direct recall rechecks relevant pack corruption or deletion',async()=>{
 const {io,files}=storage(),ar=new Archive(io),result=await doCompact(ar,workload('warm'))
 const recall=new RecallService(ar),p='epochs/'+result.epoch.id+'/pack-0.0',original=files.get(p)
 assert.match(await recall.query(result.messages,'#0'),/"text":"warm"/)
 files.set(p,original+'x')
 await assert.rejects(()=>recall.query(result.messages,'#0'),/checksum/)
 files.delete(p)
 await assert.rejects(()=>recall.query(result.messages,'#0'),/ENOENT|missing/i)
})
test('warm hybrid recall rechecks index corruption and result pack',async()=>{
 const {io,files}=storage(),ar=new Archive(io),result=await doCompact(ar,workload('warm'))
 const recall=new RecallService(ar),base='epochs/'+result.epoch.id,p=base+'/index.0',original=files.get(p)
 assert.match(await recall.query(result.messages,'warm'),/#0/)
 files.set(p,original+'x')
 await assert.rejects(()=>recall.query(result.messages,'warm'),/checksum/)
 files.set(p,original)
 const pack=base+'/pack-0.0'
 files.set(pack,files.get(pack)+'x')
 await assert.rejects(()=>recall.query(result.messages,'warm'),/checksum/)
})
test('two recovery writers cannot overwrite the first repaired manifest',async()=>{
 const {io,files,writes}=storage(),messages=workload('repair race')
 const broken=new Archive({...io,writeIfVersion:async(p,x,v)=>{
  if(p.endsWith('/manifest.json')){await io.writeIfVersion(p,x.slice(0,60),v);throw Error('partial manifest')}
  return io.writeIfVersion(p,x,v)
 }})
 await assert.rejects(()=>doCompact(broken,messages),/partial manifest/)
 const slow=pauseWriter(io,p=>p.endsWith('/manifest.json'))
 const a=compact(new Archive(slow.io),messages,cfg,'auto',1)
 await slow.paused
 const b=await compact(new Archive(io),messages,cfg,'manual',2)
 assert.ok(b.messages)
 const snapshot=new Map(files),count=writes.length
 slow.resume()
 assert.deepEqual((await a).epoch,b.epoch)
 assert.deepEqual(files,snapshot)
 assert.equal(writes.length,count)
})
test('an interrupted blob write recovers from an exact live-data prefix',async()=>{
 const {io,files,writes}=storage(),messages=workload('blob repair')
 const broken=new Archive({...io,writeIfVersion:async(p,x,v)=>{
  if(p.includes('/pack-')){await io.writeIfVersion(p,x.slice(0,60),v);throw Error('partial pack')}
  return io.writeIfVersion(p,x,v)
 }})
 await assert.rejects(()=>doCompact(broken,messages),/partial pack/)
 const result=await doCompact(new Archive(io),messages)
 assert.equal((await metrics(new Archive(io),result.messages)).archivedRows,2)
 const path='epochs/'+result.epoch.id+'/pack-0.0'
 files.set(path,files.get(path).slice(0,60))
 const count=writes.length
 await assert.rejects(()=>doCompact(new Archive(io),messages),/checksum|unavailable/)
 assert.equal(writes.length,count)
})
test('different index bytes cannot alias the same epoch storage namespace',async()=>{
 const {io}=storage(),ar=new Archive(io)
 const rows=rowsFor(workload('indexes'),null,0)
 const args={parent:null,rows,state:{version:1},summary:'[blackhole hardened v1: '+'0'.repeat(24)+']\nsummary',before:100,after:10,createdAt:1,reason:'test'}
 const a=await ar.commit({...args,index:[{preview:'aaa'}]})
 const b=await ar.commit({...args,index:[{preview:'bbb'}]})
 assert.notEqual(a.id,b.id)
 assert.deepEqual(await ar.index(a),[{preview:'aaa'}])
 assert.deepEqual(await ar.index(b),[{preview:'bbb'}])
})

test('previous sealed manifest IDs remain readable and can parent new epochs',async()=>{
 const {io,files}=storage(),ar=new Archive(io),messages=workload('older')
 const p=await plan(ar,messages,cfg,'manual')
 const result=await doCompact(ar,messages)
 const oldId=digest(JSON.stringify([p.parent,p.rows,p.state,p.summary,p.before,p.after]))
 assert.notEqual(result.epoch.id,oldId)
 const oldSummary=installSummary(p.summary,oldId)
 const oldManifest={...result.epoch,id:oldId,summaryHash:sha256(JSON.stringify(oldSummary))}
 for(const [path,text] of [...files]){
  if(path.startsWith('epochs/'+result.epoch.id+'/')&&!path.includes('/manifest.'))
   files.set(path.replace(result.epoch.id,oldId),text)
 }
 const raw=JSON.stringify(oldManifest)
 files.set('epochs/'+oldId+'/manifest.json',raw)
 files.set('epochs/'+oldId+'/manifest.sha256',sha256(raw))
 const oldMessages=[u(oldSummary)]
 assert.match(await new RecallService(ar).query(oldMessages,'#0'),/"text":"older"/)
 const next=await doCompact(ar,[...oldMessages,...workload('new')])
 assert.equal(next.epoch.parent,oldId)
 assert.equal((await metrics(ar,next.messages)).archivedRows,4)
})
