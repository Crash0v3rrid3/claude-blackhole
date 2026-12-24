export const u=text=>({role:'user',text,toolUses:[]})
export const a=(text,toolUses=[])=>({role:'assistant',text,toolUses})
// Match SessionMessage: assistant ToolUseSummary.isError is true only on error;
// separate user ToolResultSummary always carries explicit boolean metadata.
export const t=(tool_use_id,tool,input,text,isError=false)=>({tool_use_id,tool,input,text,...(isError?{isError:true}:{})})
export const resultRow=assistant=>({role:'user',text:'',toolUses:[],toolResults:assistant.toolUses.map(t=>({tool_use_id:t.tool_use_id,text:t.text??'',isError:t.isError===true}))})
const log=(i,j)=>Array.from({length:125},(_,k)=>`[module-${i}-${j}:${k}] checking dependency graph status healthy checksum ${(i*7919+j*65537+k*104729).toString(16)}`).join('\n')
export function tools(){
 const m=[u('Implement the authentication service. Always use pnpm for testing.')]
 for(let i=0;i<25;i++){m.push(u(`Investigate component ${i} and implement the next check.`));m.push(a(`Completed component ${i}; validated the change.`,[t('read'+i,'Read',{file_path:'/work/app/src/component'+i+'.ts'},log(i,0)),t('test'+i,'Bash',{command:'pnpm test component'+i},log(i,1)),t('edit'+i,'Edit',{file_path:'/work/app/src/component'+i+'.ts',old_string:'return false',new_string:'return true'},'The file was updated.')]));m.push(resultRow(m.at(-1)))}
 return m
}
export function discussion(){
 const m=[]
 for(let i=0;i<90;i++){m.push(u(`Discuss design decision ${i}. `+Array.from({length:28},(_,k)=>`Detail ${k}: architecture, restrictions and tradeoffs for pipeline ${i}.`).join(' ')));m.push(a(`Decision ${i}. `+Array.from({length:22},(_,k)=>`Option ${k}: evaluate consistency, review behavior and additional context for component ${i}.`).join(' ')))}
 return m
}
export function mixed(){
 const m=[u('Fix the payments service. The database must remain read-only. Never commit generated files.'),a('Decision: use a 60-second cache TTL because consistency matters.')]
 for(let i=0;i<18;i++){
  m.push(u(`Review payment route ${i}, including retry semantics and error reporting.`))
  m.push(a(`Route ${i}: inspect files, validate error behavior, and isolate changes. `+Array.from({length:7},(_,k)=>`Finding ${k}: API behavior in endpoint /payments/${i}.`).join(' '),[
    t('r'+i,'Read',{file_path:`/work/app/src/payments/route${i}.ts`},log(i,3).slice(0,5000)),
    t('e'+i,'Edit',{file_path:`/work/app/src/payments/route${i}.ts`,old_string:'retry(1)',new_string:'retry(2)'},'updated'),
    t('b'+i,'Bash',{command:`pnpm test payments/route${i}`},i===17?'FAIL payments/route17.test.ts':log(i,4).slice(0,5000),i===17)
  ]))
  m.push(resultRow(m.at(-1)))
 }
 m.push(u('Do not deploy on Fridays.'));m.push(a('Understood. The route17 issue remains unresolved.'))
 return m
}
export function recallFixture(){
 const m=[
  u('The database must remain read-only.'),
  a('Cache entries have a 60-second TTL.'),
  a('Use credential rotation for authentication.'),
  a('The deployment uses blue-green rollout.'),
  a('Apply exponential backoff on retry.'),
  a('Found a concurrency race condition in the worker queue.'),
  a('The latency budget is 200ms.'),
  a('The API route is /v1/payments/refund and error identifier E_REFUND_49.'),
  a('Run pnpm test src/login.test.ts to verify the assertion.'),
  a('Delete the temporary debug artifact only after approval.'),
  a('Rollback the migration with restore_snapshot.'),
  a('Configuration is defined in settings.toml.'),
 ]
 m.push(a('Diagnostics',[t('bulk','Bash',{command:'collect-diagnostics'},'diagnostic heartbeat healthy module checksum\n'.repeat(2000))]))
 return m
}
export const queries=[
 ['database read-only',0,'exact'],['cache TTL',1,'exact'],['E_REFUND_49',7,'exact'],['src/login.test.ts',8,'exact'],['restore_snapshot',10,'exact'],['settings.toml',11,'exact'],
 ['persistence immutable',0,'paraphrase'],['time to live',1,'paraphrase'],['sign-in credentials',2,'paraphrase'],['release rollout',3,'paraphrase'],['re-attempt backoff',4,'paraphrase'],['response time',6,'paraphrase'],['erase temporary artifact',9,'paraphrase'],['revert migration',10,'paraphrase']
]
