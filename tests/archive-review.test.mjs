import test from 'node:test'
import assert from 'node:assert/strict'
import { Archive, rowsFor } from '../hooks/archive-v1.ts'
import { compact, defaults, metrics, RecallService } from '../hooks/engine-v1.ts'

const u=text=>({role:'user',text,toolUses:[]})
const workload=label=>[u(label),{role:'assistant',text:'test output '.repeat(4000),toolUses:[]}]
const cfg={...defaults,minReduction:.05,summaryTokens:2400}
const storage=()=>{
 const files=new Map(),writes=[],reads=[]
 return {files,writes,reads,io:{
  read:async p=>{reads.push(p);if(!files.has(p))throw Error('ENOENT '+p);return files.get(p)},
  write:async(p,x)=>{writes.push(p);files.set(p,x)},exists:async p=>files.has(p)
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
 const ar=new Archive({...io,write:async(p,x)=>{
  if(p.endsWith('manifest.json')&&!failed){failed=true;await io.write(p,x.slice(0,60));throw Error('interrupted manifest write')}
  await io.write(p,x)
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
 const ar=new Archive({...io,write:async(p,x)=>{
  if(p.endsWith('manifest.sha256')){await io.write(p,x.slice(0,12));throw Error('interrupted seal write')}
  await io.write(p,x)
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
