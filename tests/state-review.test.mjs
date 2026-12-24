import test from 'node:test'
import assert from 'node:assert/strict'
import { rowsFor } from '../hooks/archive-v1.ts'
import { emptyState, updateState, makeSummary } from '../hooks/state-v1.ts'
import { estimateTokens } from '../hooks/text.ts'

const u=text=>({role:'user',text,toolUses:[]})
const a=(text,toolUses=[])=>({role:'assistant',text,toolUses})
const call=(id,command,text,isError)=>({tool_use_id:id,tool:'Bash',input:{command},...(text===undefined?{}:{text}),...(isError===undefined?{}:{isError})})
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
 const old=epoch(emptyState(),[a('',[call('original','pnpm test auth','FAIL auth',true)])])
 const retried=epoch(old,[a('',[call('retry','pnpm test auth','PASS auth',false)])],1)
 const duplicate=epoch(retried,[result('original','FAIL auth',true),a('',[call('original','pnpm test auth','FAIL auth',true)])],2)
 assert.equal(duplicate.pending.length,0)
 assert.equal(duplicate.resolved.length,1)
 assert.equal(duplicate.inflight.length,0)
})

test('explicit success, benign zero-failure text, and actual errors have conservative retry semantics',()=>{
 const first=epoch(emptyState(),[a('',[call('x','pnpm test auth','test failed',true)])])
 const benign=epoch(first,[a('',[call('y','pnpm test auth','ERROR: 0 failures, 12 passed',false)])],1)
 assert.equal(benign.pending.length,0)
 const failure=epoch(benign,[a('',[call('z','pnpm test auth','ERROR: assertion failed')])],2)
 assert.equal(failure.pending.length,1)
 const ambiguous=epoch(failure,[a('',[call('w','pnpm test auth','running tests…')])],3)
 assert.equal(ambiguous.pending.length,1)
 const retry=epoch(ambiguous,[a('',[call('v','pnpm test auth','Exit code 0\n12 passed')])],4)
 assert.equal(retry.pending.length,0)
 const authoritative=epoch(retry,[a('',[call('u','pnpm test auth','ERROR: 0 failures, 12 passed',true)])],5)
 assert.equal(authoritative.pending.length,1)
})

test('unmatched failures deduplicate but retain provenance, and refusal is not a successful retry',()=>{
 const first=epoch(emptyState(),[result('orphan','Error: command failed',true),a('',[call('x','pnpm test auth','FAIL',true)])])
 const next=epoch(first,[result('orphan','Error: command failed',true),a('',[call('y','pnpm test auth','User declined',false)])],2)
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
 const read=(id,text,isError)=>({tool_use_id:id,tool:'Read',input:{file_path:'logs/error.log'},text,isError})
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
 const old=epoch(emptyState(),[a('',[call('x','pnpm test auth','FAIL auth',true)])])
 const failed=epoch(old,[a('',[call('y','pnpm test auth','12 passed, 1 failed',false)])],1)
 assert.equal(failed.pending.length,1)
 const progress=epoch(failed,[a('',[call('z','pnpm test auth','Command running in background',false)])],2)
 assert.equal(progress.pending.length,1)
 assert.equal(progress.resolved.length,0)
})
