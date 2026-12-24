import { mkdtemp, mkdir, writeFile, readFile, readdir, stat, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { performance } from 'node:perf_hooks'
import { writeFileSync } from 'node:fs'
import { Archive, rowsFor, tokenEstimate, parentOf } from '../hooks/archive-v1.ts'
import { compact, RecallService, defaults } from '../hooks/engine-v1.ts'
import { buildIndex, HybridIndex } from '../hooks/hybrid.ts'
import { updateState, emptyState, makeSummary } from '../hooks/state-v1.ts'
import { estimateTokens } from '../hooks/text.ts'
import { toEntries, buildSections, mergeSections, formatSummary, isSummaryText } from './upstream/vcc.ts'
import { archiveEntries, corpus, loadSections, saveSections } from './upstream/store.ts'
import { recall } from './upstream/recall.ts'
import { emptyLedger } from './upstream/memory.ts'
import { hashId } from './upstream/text.ts'
import { u,a,t,resultRow,tools,discussion,mixed,recallFixture,queries } from './fixtures.mjs'
const cfg=defaults, repeats=3, cwd='/work/app'
const median=a=>a.sort((a,b)=>a-b)[Math.floor(a.length/2)]
const round=n=>Math.round(n*100)/100
const tmp=await mkdtemp(join(tmpdir(),'blackhole-bench-'))
const dirs=async p=>{await mkdir(p,{recursive:true});return p}
const exists=async p=>{try{await stat(p);return true}catch{return false}}
const sumSize=async p=>{let n=0;for(const ent of await readdir(p,{withFileTypes:true})){const f=join(p,ent.name);n+=ent.isDirectory()?await sumSize(f):(await stat(f)).size}return n}
// The synthetic benchmark owns a fresh temporary directory and uses one
// writer per archive. This version adapter simulates the host CAS contract
// for timing only; it is not a cross-process implementation.
const forkIo=dir=>{
 const versions=new Map();let tick=0
 const path=p=>join(dir,p)
 const write=async(p,x)=>{await mkdir(dirname(path(p)),{recursive:true});await writeFile(path(p),x);versions.set(p,++tick)}
 const version=async p=>await exists(path(p))?(versions.get(p)??1):0
 return {read:p=>readFile(path(p),'utf8'),write,exists:p=>exists(path(p)),version,
  writeIfVersion:async(p,x,v)=>{if(await version(p)!==v)return false;await write(p,x);return true}}
}
const origIo=(dir,m)=>({dir,read:p=>readFile(p,'utf8'),write:async(p,x)=>{await mkdir(dirname(p),{recursive:true});await writeFile(p,x)},exists,now:async()=>1,messages:async()=>m})
async function original(m,dir){
 const io=origIo(dir,m)
 await archiveEntries(io,toEntries(m),1)
 const all=await corpus(io,m), keys=new Set(toEntries(m).map(e=>e.key))
 const previous=m.find(row=>isSummaryText(row.text)), stored=await loadSections(io)
 const prior=previous&&stored?.hash===hashId(previous.text)?stored.sections:undefined
 const sections=mergeSections(prior,buildSections(all.filter(e=>keys.has(e.key)),cwd))
 const summary=formatSummary({sections});await saveSections(io,{hash:hashId(summary),sections})
 return {summary,io}
}
async function measure(name,m){
 const size=tokenEstimate(rowsFor(m,null,0)), oldTimes=[],newTimes=[],oldBytes=[],newBytes=[]
 let oldAfter,newAfter,oldRecallMs=[],newColdMs=[],newWarmMs=[]
 for(let i=0;i<repeats;i++){
  const od=await dirs(join(tmp,name+'-old-'+i)),nd=await dirs(join(tmp,name+'-new-'+i))
  let start=performance.now();const o=await original(m,od);oldTimes.push(performance.now()-start);oldAfter=estimateTokens(o.summary);oldBytes.push(await sumSize(od))
  const ar=new Archive(forkIo(nd));start=performance.now();const h=await compact(ar,m,cfg,'manual',1,'',cwd);newTimes.push(performance.now()-start);newAfter=h.tokensAfter??size;if(!h.messages)throw Error(h.skip);newBytes.push(await sumSize(nd))
  const query=name==='tool-heavy'?'component 12':name==='long-discussion'?'pipeline 12':'payments route17'
  start=performance.now();recall(query,{corpus:await corpus(o.io,[]),ledger:emptyLedger(),cwd});oldRecallMs.push(performance.now()-start)
  const rec=new RecallService(ar);start=performance.now();await rec.query(h.messages,query);newColdMs.push(performance.now()-start)
  start=performance.now();await rec.query(h.messages,query);newWarmMs.push(performance.now()-start)
 }
 return {name,input_tokens_est:size,original_summary_tokens_est:oldAfter,hardened_summary_tokens_est:newAfter,original_reduction_pct:round(100*(1-oldAfter/size)),hardened_reduction_pct:round(100*(1-newAfter/size)),original_median_ms:round(median(oldTimes)),hardened_median_ms:round(median(newTimes)),original_archive_bytes:median(oldBytes),hardened_archive_bytes:median(newBytes),original_recall_ms:round(median(oldRecallMs)),hardened_cold_recall_ms:round(median(newColdMs)),hardened_warm_recall_ms:round(median(newWarmMs))}
}
// Repeated compaction of one progressively archived session. Use the same
// new rows on both sides and retain each implementation's own prior summary.
// This exposes the cost of verifying all reachable history before replacement.
async function measureEpochs(){
 const rows=tools(), groups=[rows.slice(0,19),rows.slice(19,37),rows.slice(37,55),rows.slice(55)]
 const stats=groups.map((group,i)=>({epoch:i+1,new_tokens_est:tokenEstimate(rowsFor(group,null,0)),old:[],next:[],oldSummary:[],newSummary:[],oldDisk:[],newDisk:[]}))
 for(let i=0;i<repeats;i++){
  const od=await dirs(join(tmp,'epochs-old-'+i)),nd=await dirs(join(tmp,'epochs-new-'+i)), ar=new Archive(forkIo(nd))
  let oldMessages=[], newMessages=[]
  for(let j=0;j<groups.length;j++){
   const group=groups[j], s=stats[j]
   let start=performance.now()
   const o=await original([...oldMessages,...group],od)
   s.old.push(performance.now()-start);s.oldSummary.push(estimateTokens(o.summary));s.oldDisk.push(await sumSize(od))
   oldMessages=[u(o.summary)]
   start=performance.now()
   const h=await compact(ar,[...newMessages,...group],cfg,'manual',j+1,'',cwd)
   if(!h.messages)throw Error(h.skip)
   s.next.push(performance.now()-start);s.newSummary.push(h.tokensAfter);s.newDisk.push(await sumSize(nd));newMessages=h.messages
  }
 }
 return stats.map(s=>({epoch:s.epoch,new_tokens_est:s.new_tokens_est,original_median_ms:round(median(s.old)),hardened_median_ms:round(median(s.next)),original_summary_tokens_est:median(s.oldSummary),hardened_summary_tokens_est:median(s.newSummary),original_archive_bytes:median(s.oldDisk),hardened_archive_bytes:median(s.newDisk)}))
}

try{
 const workloads=[]
 for(const [name,m] of [['tool-heavy',tools()],['long-discussion',discussion()],['mixed-coding',mixed()]]){const row=await measure(name,m);workloads.push(row);console.log(JSON.stringify(row))}
 const multiEpoch=await measureEpochs();console.log(JSON.stringify({multi_epoch:multiEpoch}))
 const m=recallFixture(),originalRows=toEntries(m).map((r,index)=>({...r,index})),newRows=rowsFor(m,null,0),index=new HybridIndex(buildIndex(newRows))
 const retrieval=queries.map(([query,expected,kind])=>{
  const old=recall(query,{corpus:originalRows,ledger:emptyLedger(),cwd}),oldMatches=[...old.matchAll(/#(\d+) \[/g)].map(x=>+x[1])
  const hits=index.search(query,8).map(h=>h.doc.index)
  return {query,kind,expected,original_top1:oldMatches[0]??null,hardened_top1:hits[0]??null,original_top3:oldMatches.slice(0,3).includes(expected),hardened_top3:hits.slice(0,3).includes(expected)}
 })
 const accuracy={}
 for(const k of ['exact','paraphrase','all']){
  const s=retrieval.filter(r=>k==='all'||r.kind===k)
  accuracy[k]={count:s.length,original_top1:s.filter(r=>r.original_top1===r.expected).length,hardened_top1:s.filter(r=>r.hardened_top1===r.expected).length,original_top3:s.filter(r=>r.original_top3).length,hardened_top3:s.filter(r=>r.hardened_top3).length}
 }
 const neg=[u('Implement login.'),u('Do not deploy on Fridays.'),u('The database must remain read-only.'),u('Never commit generated files.')]
 const oldNeg=buildSections(toEntries(neg)).userPreferences,newNeg=updateState(emptyState(),rowsFor(neg,null,0)).constraints
 const fail=[u('Fix tests'),a('',[t('1','Bash',{command:'cd /work/app && pnpm test auth'},'FAIL auth.test.ts',true),t('2','Bash',{command:'pnpm test billing'},'PASS billing.test.ts')])]
 const err=[a('',[t('1','Bash',{command:'cd /work/app && pnpm test auth'},'FAIL auth.test.ts',true)])],pass=[a('',[t('2','Bash',{command:'cd /work/app && pnpm test auth'},'PASS auth.test.ts')])]
 const oldStale=mergeSections(buildSections(toEntries(err)),buildSections(toEntries(pass))).outstandingContext
 const newStale=updateState(updateState(emptyState(),rowsFor(err,null,0)),rowsFor(pass,'a'.repeat(24),1)).pending
 const huge=[u('Read tool output'),a('',[t('x','Read',{file_path:'x.txt'},'x'.repeat(33000)+'MAGIC_TAIL')])]
 const od=await dirs(join(tmp,'duplicate-old')),nd=await dirs(join(tmp,'duplicate-new'))
 const cycle1=[u('Continue'),a('First cycle',[t('a','Read',{file_path:'one'},'one '.repeat(10000))])],cycle2=[u('Continue'),a('Second cycle',[t('b','Read',{file_path:'two'},'two '.repeat(10000))])]
 const oi=origIo(od,[]);await archiveEntries(oi,toEntries(cycle1),1);await archiveEntries(oi,toEntries(cycle2),2)
 const ar=new Archive(forkIo(nd)),h1=await compact(ar,cycle1,cfg,'manual',1),h2=await compact(ar,[...h1.messages,...cycle2],cfg,'manual',2)
 const hugeDir=await dirs(join(tmp,'huge')),ha=new Archive(forkIo(hugeDir)),hr=await compact(ha,huge,cfg,'manual',1)
 const readLog=a('',[t('read-log','Read',{file_path:'/work/app/error.log'},'ERROR: historical application error')])
 const pairedLog=[u('Inspect the log'),readLog,resultRow(readLog)]
 const separateSuccess=[u('Run the authentication tests'),a('',[{tool_use_id:'verify',tool:'Bash',input:{command:'cd /work/app && pnpm test auth'}}]),{role:'user',text:'',toolUses:[],toolResults:[{tool_use_id:'verify',text:'PASS all 102 tests',isError:false}]}]
 const resultRows=rowsFor(separateSuccess,null,0)
 const fidelity={
  constraints:{original:oldNeg.length,hardened:newNeg.length,total:3},
  unrelated_test_failure_preserved:{original:buildSections(toEntries(fail)).outstandingContext.length===1,hardened:updateState(emptyState(),rowsFor(fail,null,0)).pending.length===1},
  resolved_error_cleared:{original:oldStale.length===0,hardened:newStale.length===0},
  repeated_rows_preserved:{original:(await corpus(oi,[])).length,hardened:(await ar.chain(parentOf(h2.messages))).reduce((n,e)=>n+e.count,0),total:4},
  long_output_tail_preserved:{original:toEntries(huge)[1].tools[0].text.includes('MAGIC_TAIL'),hardened:(await ha.row(hr.epoch,1)).message.toolUses[0].text.endsWith('MAGIC_TAIL')},
  historical_error_log_not_failed_read:{original:buildSections(toEntries(pairedLog)).outstandingContext.length===0,hardened:updateState(emptyState(),rowsFor(pairedLog,null,0),cwd).pending.length===0},
  separate_success_visible_in_summary:{original:formatSummary({sections:buildSections(toEntries(separateSuccess),cwd)}).includes('PASS all 102 tests'),hardened:makeSummary(updateState(emptyState(),resultRows,cwd),resultRows,cfg.summaryTokens).includes('PASS all 102 tests')}
 }
 const out={upstream_commit:'d0c46c8cd3ce58231e2cb38385af9b063cb4834d',node:process.version,configuration:{repeats,original_OM:'off',hardened:cfg,tool_result_fixtures:'assistant success omits isError; paired user results contain boolean isError'},workloads,multi_epoch:multiEpoch,accuracy,retrieval,fidelity,additional_model_calls:{original:0,hardened:0},limitations:['synthetic fixtures; estimated token counts; no Claude API calls or real coding-task outcome evaluation','wall time includes local filesystem I/O, archive verification, index build, summary; single-writer timing adapter simulates host CAS, excludes host/plugin overhead','original recall reloads raw archive; both hardened cold and warm recall verify relevant durable data, warm reuses the in-process ranker only','retrieval top-k curated small benchmark, not general semantic recall measurement','four-epoch workload uses each implementation’s own preceding summary and identical new rows; hardened verifies all reachable archives each epoch']}
 writeFileSync(new URL('./results.json',import.meta.url),JSON.stringify(out,null,2)+'\n')
 console.log(JSON.stringify({accuracy,fidelity},null,2))
}finally{await rm(tmp,{recursive:true,force:true})}
