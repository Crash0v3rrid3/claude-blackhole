import test from 'node:test'
import assert from 'node:assert/strict'
import { extractGoals, extractPreferences, extractFiles, extractCommits, buildCurrentState, toolOneLiner, toEntries } from '../hooks/vcc.ts'
import { rowsFor } from '../hooks/archive-v1.ts'
import { buildIndex, HybridIndex } from '../hooks/hybrid.ts'
const cwd='/work/app'
const u=text=>({role:'user',text,toolUses:[]})
const a=(text,toolUses=[])=>({role:'assistant',text,toolUses})
const t=(tool_use_id,tool,input,text,isError=false)=>({tool_use_id,tool,input,text,...(isError?{isError:true}:{})})
test('upstream Japanese substantive request and constraint still parse',()=>{
  const entries=toEntries([u('ログイン画面のバリデーションを修正して'),u('今後は必ず pnpm を使ってください')])
  assert.match(extractGoals(entries)[0],/ログイン画面/)
  assert.deepEqual(extractPreferences(entries),['今後は必ず pnpm を使ってください'])
})
test('upstream URL-prefixed changes in scope still parse',()=>{
  const entries=toEntries([u('Claude Modって何ができるの?'),u('https://pi.dev/packages/pi-blackhole の仕組みを実装したい')])
  assert.ok(extractGoals(entries).some(x=>x.startsWith('[Scope change] https://pi.dev/')))
})
test('upstream file extraction remains relative and excludes task output files',()=>{
  const e=toEntries([a('',[
    t('1','Edit',{file_path:cwd+'/src/login.ts'},'File updated'),
    t('2','Bash',{command:'sed -i s/old/new/ src/main.rs'},'ok'),
    t('3','Read',{file_path:'/private/tmp/claude-501/x/tasks/b1uoocbtd.output'},'done'),
  ])])
  const files=extractFiles(e,cwd).join('\n')
  assert.match(files,/src\/login\.ts/)
  assert.match(files,/src\/main\.rs/)
  assert.doesNotMatch(files,/b1uoocbtd/)
})
test('upstream commit parser retains a commit hash and heredoc subject',()=>{
  const e=toEntries([a('',[
    t('1','Bash',{command:'git commit -m "fix: login"'},'[main 1a2b3c4] fix: login'),
    t('2','Bash',{command:"git add -A && git commit -q -F - <<'EOF'\nfeat: add the recall tool\n\nBody.\nEOF\ngit push -q"},'Incremental: 2 files updated'),
  ])])
  assert.deepEqual(extractCommits(e),['1a2b3c4 fix: login','feat: add the recall tool'])
})
test('upstream short acknowledgement preserves proposal and substantive request',()=>{
  const e=toEntries([u('ログイン画面のバリデーションを直して、メールアドレスの形式チェックも追加してほしい'),a('案A: 正規表現で検証する。案B: ライブラリを使う。どちらにしますか？'),u('go')])
  const state=buildCurrentState(e,cwd)
  assert.ok(state.some(x=>x.includes('案A: 正規表現')))
  assert.ok(state.some(x=>x.includes('メールアドレス')))
})
test('upstream task notifications are events rather than requests',()=>{
  const state=buildCurrentState(toEntries([u('CI を待ってから結果を教えて。失敗していたら原因も調べてください。'),a('CI を待ちます。'),u('<task-notification>\n<summary>CI watcher finished</summary>\n</task-notification>')]),cwd)
  assert.equal(state[0],'Last event: task notification: CI watcher finished')
  assert.ok(state.some(x=>x.startsWith('Last substantive request')&&x.includes('CI を待ってから')))
})
test('upstream tool descriptions and command summaries still parse',()=>{
  const e=toEntries([a('',[t('d1','Bash',{command:'cd /very/long/path; T=types.d.ts; sed -n 1,60p $T',description:'型定義の先頭を読む'},'ok')])])
  assert.equal(toolOneLiner(e[0].tools[0]),'Bash: 型定義の先頭を読む — `sed -n 1,60p $T`')
})
test('hybrid retrieval keeps upstream Japanese bigram behavior',()=>{
  const idx=new HybridIndex(buildIndex(rowsFor([u('メールアドレスの検証'),u('データベースの移行')],null,0)))
  assert.equal(idx.search('メール検証')[0].doc.index,0)
})
