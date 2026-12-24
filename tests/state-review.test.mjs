import test from 'node:test'
import assert from 'node:assert/strict'
import { rowsFor } from '../hooks/archive-v1.ts'
import { emptyState, updateState, makeSummary } from '../hooks/state-v1.ts'
import { estimateTokens } from '../hooks/text.ts'

const u=text=>({role:'user',text,toolUses:[]})
const a=(text,toolUses=[])=>({role:'assistant',text,toolUses})
const call=(id,command,text,isError)=>({tool_use_id:id,tool:'Bash',input:{command},...(text===undefined?{}:{text}),...(isError?{isError:true}:{})})
const result=(id,text,isError)=>({...u(''),toolResults:[{tool_use_id:id,text,isError}]})
const notification=text=>u('<task-notification><summary>'+text+'</summary></task-notification>')
const epoch=(previous,messages,start=0)=>updateState(previous,rowsFor(messages,start?'a'.repeat(24):null,start))
const summary=state=>makeSummary(state,[],8000)

test('greetings and confirmations do not replace substantive goals, proposal survives compactions',()=>{
 const first=epoch(emptyState(),[u('Hello!'),a('Hi!'),u('Refactor the auth module to support multi-factor authentication.'),a('Choose option B: implement the TOTP verifier before changing login.'),u('yes')])
 assert.equal(first.goal.index,2)
 assert.equal(first.latest.index,2)
 const second=epoch(first,[u('go'),a('',[call('r','pnpm test auth','PASS',false)])],5)
 const text=summary(second)
 assert.match(text,/Last substantive request.*#2.*multi-factor authentication/i)
 assert.match(text,/assistant's message.*#3.*TOTP verifier/i)
 assert.match(text,/Last user request.*#5.*go/i)
 assert.match(text,/Then:.*pnpm test auth/)
 const third=epoch(second,[a('',[call('r2','pnpm test auth --coverage','PASS',false)])],7)
 assert.match(summary(third),/TOTP verifier/)
 assert.match(summary(third),/multi-factor authentication/)
 assert.match(summary(third),/pnpm test auth --coverage/)
})

test('scope changes across epochs carry original goal and latest request without stale reply',()=>{
 const first=epoch(emptyState(),[u('Implement indexing for the search API.'),a('The search-index-only plan is ready.')])
 const second=epoch(first,[u('Actually, switch to fixing the billing webhook instead.')],2)
 const text=summary(second)
 assert.match(text,/Implement indexing for the search API/)
 assert.match(text,/Scope change.*#2.*billing webhook/)
 assert.doesNotMatch(text,/Last assistant reply.*search-index-only plan/)
 assert.equal(second.latest.index,2)
 const third=epoch(second,[notification('Finished search job. Do not use Stripe.')],3)
 assert.equal(third.latest.index,2)
 assert.match(summary(third),/billing webhook/)
 assert.doesNotMatch(third.constraints.map(f=>f.text).join('\n'),/Stripe/)
})

test('all user preference forms and corrections are collected, but quoted, question, code and notification text are not',()=>{
 const state=epoch(emptyState(),[
  u('Stop using npm.\nFormat: JSON\n下次用 pnpm。\nUse only the approved registry.\nPlease format responses as JSON.'),
  u('> Never run tests.\n- "Always use fake keys."\n“Never rotate credentials?”\nWhy must we deploy\nMust we use Redis?\n```bash\nDo not use the registry.\n```\nAlways keep credentials private.'),
  notification('Never use a lock file.'),
 ])
 assert.deepEqual(state.constraints.map(f=>f.text),[
  'Stop using npm.','Format: JSON','下次用 pnpm。','Use only the approved registry.','Please format responses as JSON.','Always keep credentials private.',
 ])
})

test('reaffirming a prior conflicting instruction retains new evidence and case-sensitive file constraints',()=>{
 const s=epoch(emptyState(),[
  u('Never use Redis.'),u('Always use Redis.'),u('Never use Redis.'),
  u('Modify only src/Auth.ts.'),u('Modify only src/auth.ts.'),
  a('',[{tool_use_id:'f1',tool:'Read',input:{file_path:'src/Auth.ts'},text:'contents'}]),
  a('',[{tool_use_id:'f2',tool:'Read',input:{file_path:'src/auth.ts'},text:'contents'}])
 ])
 assert.deepEqual(s.constraints.map(f=>f.index),[0,1,2,3,4])
 assert.deepEqual(s.files.map(f=>f.text),['Read: src/Auth.ts','Read: src/auth.ts'])
 assert.ok(summary(s).indexOf('[user #2] Never use Redis.')<summary(s).indexOf('[user #1] Always use Redis.'))
})

test('duplicate outcomes from prior epochs cannot reopen a resolved error or create unmatched noise',()=>{
 const old=epoch(emptyState(),[a('',[call('original','cd /work/app && pnpm test auth','FAIL auth',true)])])
 const retried=epoch(old,[a('',[call('retry','cd /work/app && pnpm test auth','PASS auth',false)])],1)
 const duplicate=epoch(retried,[result('original','FAIL auth',true),a('',[call('original','cd /work/app && pnpm test auth','FAIL auth',true)])],2)
 assert.equal(duplicate.pending.length,0)
 assert.equal(duplicate.resolved.length,1)
 assert.equal(duplicate.inflight.length,0)
})

test('explicit success, benign zero-failure text, and actual errors have conservative retry semantics',()=>{
 const first=epoch(emptyState(),[a('',[call('x','cd /work/app && pnpm test auth','test failed',true)])])
 const benign=epoch(first,[a('',[call('y','cd /work/app && pnpm test auth','ERROR: 0 failures, 12 passed',false)])],1)
 assert.equal(benign.pending.length,0)
 const failure=epoch(benign,[a('',[call('z','cd /work/app && pnpm test auth','ERROR: assertion failed')])],2)
 assert.equal(failure.pending.length,1)
 const ambiguous=epoch(failure,[a('',[call('w','cd /work/app && pnpm test auth','running tests…')])],3)
 assert.equal(ambiguous.pending.length,1)
 const retry=epoch(ambiguous,[a('',[call('v','cd /work/app && pnpm test auth','Exit code 0\n12 passed')])],4)
 assert.equal(retry.pending.length,0)
 const authoritative=epoch(retry,[a('',[call('u','cd /work/app && pnpm test auth','ERROR: 0 failures, 12 passed',true)])],5)
 assert.equal(authoritative.pending.length,1)
})

test('unmatched failures deduplicate but retain provenance, and refusal is not a successful retry',()=>{
 const first=epoch(emptyState(),[result('orphan','Error: command failed',true),a('',[call('x','cd /work/app && pnpm test auth','FAIL',true)])])
 const next=epoch(first,[result('orphan','Error: command failed',true),a('',[call('y','cd /work/app && pnpm test auth','User declined',false)])],2)
 assert.deepEqual(next.pending.map(p=>p.index),[0,1])
 assert.equal(next.resolved.length,0)
})

test('summary remains within requested normal budget after many epochs',()=>{
 let s=emptyState()
 for(let i=0;i<10;i++)s=epoch(s,[u('Never modify '+i+' 東京'.repeat(1000)),a('Proposal '+i+' 東京'.repeat(1000))],i*2)
 assert.ok(estimateTokens(makeSummary(s,[],1200))<=1200)
})

test('short substantive tasks replace stale request/reply context and remain attached to an option selection',()=>{
 const first=epoch(emptyState(),[u('Implement a login page for the app.'),a('Login plan has five steps.')])
 const second=epoch(first,[u('Fix tests'),a('Option A: mock HTTP. Option B: use local server.')],2)
 const third=epoch(second,[u('Option B')],4)
 const text=summary(third)
 assert.match(text,/Last substantive request.*#2.*Fix tests/)
 assert.match(text,/assistant's message.*#3.*local server/)
 assert.doesNotMatch(text,/assistant's message.*Login plan/)
})

test('successful read output is data and explicit host success is not inferred from textual log keywords',()=>{
 const read=(id,text,isError)=>({tool_use_id:id,tool:'Read',input:{file_path:'/work/app/logs/error.log'},text,...(isError?{isError:true}:{})})
 const state=epoch(emptyState(),[a('',[read('x','ERROR: prior historical application error',false)])])
 assert.equal(state.pending.length,0)
 const fail=epoch(state,[a('',[read('y','File missing',true)])],1)
 const retry=epoch(fail,[a('',[read('z','ERROR: prior historical application error',false)])],2)
 assert.equal(retry.pending.length,0)
})

test('non-directive quoted statements do not become constraints',()=>{
 const state=epoch(emptyState(),[u('The log says "Never use npm."\nThey wrote: “Do not test.”\nWhat must we change?\nUse only `pnpm`.')])
 assert.deepEqual(state.constraints.map(x=>x.text),['Use only `pnpm`.'])
})

test('test-runner summaries with nonzero failure counts prevent false retry clears',()=>{
 const old=epoch(emptyState(),[a('',[call('x','cd /work/app && pnpm test auth','FAIL auth',true)])])
 const failed=epoch(old,[a('',[call('y','cd /work/app && pnpm test auth','12 passed, 1 failed',false)])],1)
 assert.equal(failed.pending.length,1)
 const progress=epoch(failed,[a('',[call('z','cd /work/app && pnpm test auth','Command running in background',false)])],2)
 assert.equal(progress.pending.length,1)
 assert.equal(progress.resolved.length,0)
})

test('host inline completion omits isError on success; authoritative separate Read result corrects provisional errors',()=>{
 const read=(id,text,isError)=>({tool_use_id:id,tool:'Read',input:{file_path:'/work/app/logs/error.log'},...(text===undefined?{}:{text}),...(isError?{isError:true}:{})})
 const first=epoch(emptyState(),[a('',[read('x','Missing file',true)])])
 const success=epoch(first,[a('',[read('y','ERROR: historical data')])],1)
 assert.equal(success.pending.length,0)
 const corrected=epoch(success,[result('y','Permission denied',true)],2)
 assert.equal(corrected.pending.length,1)
 assert.equal(corrected.pending[0].index,2)
 assert.equal(corrected.resolved.length,0)
 const final=epoch(corrected,[a('',[read('z','Error: stale inline projection',true)]),result('z','ERROR: current log data',false)],3)
 assert.equal(final.pending.length,0)
 assert.equal(final.resolved.length,1)
 assert.equal(final.resolved[0].success,4)
 assert.match(summary(final),/result #4/)
})

test('combined and separate result precedence in one epoch and across epochs uses call chronology',()=>{
 const cmd='cd /work/app && pnpm test auth'
 const use=(id,text,isError)=>({tool_use_id:id,tool:'Bash',input:{command:cmd},...(text===undefined?{}:{text}),...(isError?{isError:true}:{})})
 const first=epoch(emptyState(),[a('',[use('x','FAIL auth',true)])])
 const retry=epoch(first,[a('',[use('y','PASS auth')]),result('y','FAIL auth',true)],1)
 assert.equal(retry.pending.length,1)
 assert.equal(retry.pending[0].index,2)
 assert.equal(retry.resolved.length,0)
 const success=epoch(retry,[a('',[use('z','PASS auth')])],3)
 assert.equal(success.pending.length,0)
 const late=epoch(success,[result('x','FAIL auth',true)],4)
 assert.equal(late.pending.length,0)
 assert.equal(late.resolved.length,1)
 const corrected=epoch(late,[result('z','FAIL auth',true)],5)
 assert.equal(corrected.pending.length,1)
 assert.equal(corrected.pending[0].index,5)
 assert.equal(corrected.resolved.length,0)
})

test('same relative command cannot clear unless execution context is grounded in source, semantic tool arguments stay distinct',()=>{
 const state=(previous,messages,start,cwd)=>updateState(previous,rowsFor(messages,start?'a'.repeat(24):null,start),cwd)
 const bare='pnpm test auth'
 const old=state(emptyState(),[a('',[call('a',bare,'FAIL',true)])],0,'/work/a')
 for(const cwd of ['/work/a','/work/b',undefined]){
   const next=state(old,[a('',[{tool_use_id:'b',tool:'Bash',input:{command:bare},text:'PASS'}])],1,cwd)
   assert.equal(next.pending.length,1)
   assert.equal(next.resolved.length,0)
 }
 const bash=(id,command,description,isError)=>({tool_use_id:id,tool:'Bash',input:{command,description},text:isError?'FAIL':'PASS',...(isError?{isError:true}:{})})
 const anchored=state(emptyState(),[a('',[bash('x','cd /work/a && pnpm test auth','Run auth tests',true)])],0,'/ignored')
 const different=state(anchored,[a('',[bash('y','cd /work/b && pnpm test auth','Run auth tests',false)])],1,'/ignored')
 assert.equal(different.pending.length,1)
 const same=state(anchored,[a('',[bash('z','cd /work/a && pnpm test auth','Retest auth',false)])],1,'/ignored')
 assert.equal(same.pending.length,0)
 const compound='cd /work/a && pnpm test auth; pnpm test other'
 const compoundFail=state(emptyState(),[a('',[bash('c',compound,'Run tests',true)])],0,'/work/a')
 assert.equal(state(compoundFail,[a('',[bash('d',compound,'Retry',false)])],1,'/work/a').pending.length,1)
 const plugin=(id,description,isError)=>({tool_use_id:id,tool:'mcp__svc__run',input:{cwd:'/work/a',description},text:isError?'failure':'done',...(isError?{isError:true}:{})})
 const pluginFail=state(emptyState(),[a('',[plugin('p','delete database',true)])],0)
 assert.equal(state(pluginFail,[a('',[plugin('q','inspect database',false)])],1).pending.length,1)
})

test('separate tool results survive into handoff with the call and result evidence rows, without a duplicate call',()=>{
 const first=epoch(emptyState(),[u('Inspect repo state'),a('',[{tool_use_id:'call',tool:'Bash',input:{command:'cd /work/app && pnpm test auth'}}])])
 const second=epoch(first,[result('call','12 passed',false)],2)
 const text=summary(second)
 assert.match(text,/Then:.*pnpm test auth.*12 passed.*call #1.*result #2/)
 assert.equal((text.match(/Then:.*pnpm test auth/g)||[]).length,1)
 const next=epoch(second,[a('',[])],3)
 assert.match(summary(next),/12 passed.*call #1.*result #2/)
})

test('all rendered summaries and string clipping are UTF-8 round-trip safe', async()=>{
 const {clip,clipTokens}=await import('../hooks/text.ts')
 assert.equal(clip('a😀z',3), 'a…')
 assert.equal(clipTokens('😀'.repeat(20),1), '😀…')
 for(let i=0;i<50;i++){
  const long='Never use '+'a'.repeat(i)+'😀'.repeat(8500)
  const rows=rowsFor([u(long),a('Proposal '+'😀'.repeat(5500))],null,0)
  const state=updateState(emptyState(),rows)
  const text=makeSummary(state,rows,1200)
  assert.equal(Buffer.from(text,'utf8').toString('utf8'),text)
  assert.ok(estimateTokens(text)<=1200)
 }
})

test('decline-looking content in a successful host data read is not a refusal',()=>{
 const read=(id,text,isError)=>({tool_use_id:id,tool:'Read',input:{file_path:'/work/app/logs/notes.txt'},text,...(isError?{isError:true}:{})})
 const failed=epoch(emptyState(),[a('',[read('old','Missing file',true)])])
 const inline=epoch(failed,[a('',[read('retry','User declined the meeting at noon')])],1)
 assert.equal(inline.pending.length,0)
 const separate=epoch(failed,[a('',[{tool_use_id:'retry2',tool:'Read',input:{file_path:'/work/app/logs/notes.txt'}}]),result('retry2','User declined the meeting at noon',false)],1)
 assert.equal(separate.pending.length,0)
})

test('unquoted dynamic shell cd targets are not known execution context',()=>{
 for(const target of ['/work/*','/work/{a,b}','/work/a\\ b','/work/[ab]','/work/?','/work/~name','/work/a>log']){
  const command='cd '+target+' && pnpm test auth'
  const old=epoch(emptyState(),[a('',[call('x',command,'FAIL',true)])])
  const retry=epoch(old,[a('',[call('y',command,'PASS')])],1)
  assert.equal(retry.pending.length,1,target)
 }
})
