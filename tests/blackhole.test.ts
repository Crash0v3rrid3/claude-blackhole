// Run through Claude Code's own mod test runner (claude plugin test .).
// This is independent of the Node unit-test harness: the CLI supplies the
// event dispatch and capability types. The model and filesystem are mocked.
import type { On, SessionMessage } from 'claude-code'
import { describe, expect, mock, test } from 'claude-code/testing'
import { digest, MARKER } from '../hooks/archive-v1.ts'

const CWD = '/work/app'
const DIR = '/home/u/.claude/blackhole-hardened/' + digest(JSON.stringify(['sess1', null]))
const use = (id: string, tool: string, input: Record<string, unknown>, text: string, isError = false) => ({
  tool_use_id: id, tool, input, text, ...(isError ? { isError: true as const } : {}),
})
const workload = (suffix = ''): SessionMessage[] => [
  { role: 'user', text: 'ログイン画面のバリデーションを修正して。Never deploy on Friday.', toolUses: [] },
  { role: 'assistant', text: 'Read the form.', toolUses: [use('read' + suffix, 'Read', { file_path: CWD + '/src/login.ts' }, 'large tool output '.repeat(5000) + 'MAGIC_TAIL' + suffix)] },
  { role: 'assistant', text: 'Updated form.', toolUses: [
    use('edit' + suffix, 'Edit', { file_path: CWD + '/src/login.ts', old_string: 'a', new_string: 'b' }, 'File updated'),
    use('commit' + suffix, 'Bash', { command: 'git commit -m "fix: login"' }, '[main 1a2b3c4] fix: login'),
  ] },
]

function world(on: On, initial: SessionMessage[], failWrite = false) {
  const clock = mock.clock(on, { now: 1_000_000 })
  const w = { files: new Map<string, string>(), messages: initial, modelCalls: 0, coreCalls: 0, clock, logs: [] as string[] }
  const versions = new Map<string, number>()
  let versionId = 0
  mock.env(on, { HOME: '/home/u' })
  on('fs.read', (_$, e) => {
    const text = w.files.get(e.path)
    return text === undefined ? { deny: 'ENOENT ' + e.path } : { value: text }
  })
  on('fs.write', (_$, e) => {
    if (failWrite) return { deny: 'disk full' }
    const old = versions.get(e.path) ?? 0
    if(e.ifVersion!==undefined && e.ifVersion!==old)
      return { value: {isSet:false,version:old} }
    w.files.set(e.path, e.text)
    const version = ++versionId
    versions.set(e.path, version)
    return { value: e.ifVersion===undefined?undefined:{isSet:true,version} }
  })
  on('fs.exists', (_$, e) => ({ value: w.files.has(e.path) }))
  on('fs.stat', (_$, e) => {
    const text = w.files.get(e.path)
    return text===undefined?{deny:'ENOENT '+e.path}:{value:{kind:'file' as const,size:text.length,mtimeMs:1,isLink:false,version:versions.get(e.path)}}
  })
  on('session.id', () => ({ value: 'sess1' }))
  on('session.cwd', () => ({ value: CWD }))
  on('session.messages', () => ({ value: w.messages }))
  on('ui.log', (_$, e) => { w.logs.push(e.text); return { value: undefined } })
  on('ui.toast', () => ({ value: undefined }))
  on('model.complete', () => {
    w.modelCalls++
    const usage = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }
    return { value: { isAnswered: true as const, text: '{}', usage } }
  })
  on('session.compact', () => {
    w.coreCalls++
    return { messages: [{ role: 'user', text: 'unexpected core compaction', toolUses: [] }] }
  })
  return w
}
const options = { idleCompaction: false, summaryTokens: 1200, minReduction: 0.05 }

describe('Blackhole host integration', () => {
  test('manual compaction returns a local summary and archives full rows', { options }, async ($, on) => {
    const rows = workload(), w = world(on, rows)
    const r = await $.session.compact({ trigger: 'manual', messages: rows })
    const summary = r.messages?.[0]?.text ?? ''
    expect(MARKER.test(summary)).toBe(true)
    expect(summary).toContain('ログイン画面')
    expect(summary).toContain('src/login.ts')
    expect(summary).toContain('1a2b3c4')
    expect([...w.files.keys()].some(p => p.startsWith(DIR) && p.endsWith('/manifest.json'))).toBe(true)
    expect(w.modelCalls).toBe(0)
    expect(w.coreCalls).toBe(0)
  })

  test('automatic compaction and precompute never reach the core summarizer', { options }, async ($, on) => {
    const rows = workload(), w = world(on, rows)
    const p = await $.session.compact({ trigger: 'precompute', messages: rows })
    expect(typeof p.skip).toBe('string')
    const r = await $.session.compact({ trigger: 'auto', messages: rows })
    expect(MARKER.test(r.messages?.[0]?.text ?? '')).toBe(true)
    expect(w.modelCalls).toBe(0)
    expect(w.coreCalls).toBe(0)
  })

  test('archive fault vetoes host compaction instead of invoking core', { options }, async ($, on) => {
    const rows = workload(), w = world(on, rows, true)
    const r = await $.session.compact({ trigger: 'auto', messages: rows })
    expect(typeof r.skip).toBe('string')
    expect(r.messages).toBe(undefined)
    expect(w.coreCalls).toBe(0)
    expect(w.modelCalls).toBe(0)
  })

  test('host recall retrieves archived rows after installing the summary', { options }, async ($, on) => {
    const rows = workload(), w = world(on, rows)
    const r = await $.session.compact({ trigger: 'manual', messages: rows })
    expect(MARKER.test(r.messages?.[0]?.text ?? '')).toBe(true)
    w.messages = [...(r.messages ?? [])]
    const hit = await $.tool.call({ tool: 'mcp__blackhole__recall', query: 'mode:file login.ts' } as never)
    expect(String(hit.result)).toContain('#1')
    const raw = await $.tool.call({ tool: 'mcp__blackhole__recall', query: '#1:MAGIC_TAIL' } as never)
    expect(String(raw.result)).toContain('MAGIC_TAIL')
    expect(w.modelCalls).toBe(0)
  })

  test('second host compaction keeps first-epoch evidence reachable', { options }, async ($, on) => {
    const rows = workload(), w = world(on, rows)
    const first = await $.session.compact({ trigger: 'manual', messages: rows })
    const secondRows = [...(first.messages ?? []), ...workload('-second')]
    w.messages = secondRows
    const second = await $.session.compact({ trigger: 'manual', messages: secondRows })
    expect(MARKER.test(second.messages?.[0]?.text ?? '')).toBe(true)
    w.messages = [...(second.messages ?? [])]
    const raw = await $.tool.call({ tool: 'mcp__blackhole__recall', query: '#1:MAGIC_TAIL' } as never)
    expect(String(raw.result)).toContain('MAGIC_TAIL')
    expect(w.coreCalls).toBe(0)
  })

  test('host timer advises once without self-origin compaction near five-minute cache expiry', { options: { ...options, idleCompaction: true, idleMinTokens: 1000 } }, async ($, on) => {
    const rows = workload(), w = world(on, rows)
    on('session.usage', () => ({ value: {
      startedAt: 1_000_000, context: { window: 200_000, tokens: 40_000 },
      rateLimits: [], promptCache: { isWarm: true, expiresAt: 1_300_000, ttl: '5m' as const },
    } }))
    on('turn.complete', () => ({ text: '' }))
    await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't', reason: 'answer' })
    await w.clock.advance(269_999)
    expect(w.files.size).toBe(0)
    await w.clock.advance(1)
    expect(w.logs.filter(line => line.includes('idle cache advisory:')).length).toBe(1)
    expect(w.logs.join(' ')).toContain('No automatic compaction was invoked.')
    expect(w.files.size).toBe(0)
    expect(w.modelCalls).toBe(0)
    expect(w.coreCalls).toBe(0)
    await w.clock.advance(300_000)
    expect(w.logs.filter(line => line.includes('idle cache advisory:')).length).toBe(1)
    expect(w.files.size).toBe(0)
    expect(w.coreCalls).toBe(0)
  })

  test('user /blackhole never delegates to host core and explains the safe command', { options }, async ($, on) => {
    const w = world(on, workload())
    const result = await $.command.run({ command: 'blackhole', args: 'keep auth constraints' } as never)
    expect(result.text).toContain('/compact keep auth constraints')
    await w.clock.settle()
    expect(w.coreCalls).toBe(0)
    expect(w.modelCalls).toBe(0)
    expect(w.files.size).toBe(0)
  })

  test('host-shaped paired reads and separate successful results retain authoritative evidence', { options: { ...options, summaryTokens: 2400 } }, async ($, on) => {
    const log = 'ERROR: historical application error\n' + 'log detail '.repeat(5000)
    const rows: SessionMessage[] = [
      { role: 'user', text: 'Read the application log and run the authentication tests.', toolUses: [] },
      { role: 'assistant', text: '', toolUses: [use('log-read', 'Read', { file_path: CWD + '/error.log' }, log)] },
      { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: 'log-read', text: log, isError: false }] },
      { role: 'assistant', text: '', toolUses: [{ tool_use_id: 'verify', tool: 'Bash', input: { command: 'cd /work/app && pnpm test auth' } }] },
      { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: 'verify', text: 'PASS all 102 tests', isError: false }] },
    ]
    const w = world(on, rows)
    const r = await $.session.compact({ trigger: 'manual', messages: rows })
    const summary = r.messages?.[0]?.text ?? ''
    expect(MARKER.test(summary)).toBe(true)
    expect(summary.includes('[Unresolved errors and reports]')).toBe(false)
    expect(summary).toContain('PASS all 102 tests')
    expect(w.coreCalls).toBe(0)
    expect(w.modelCalls).toBe(0)
  })

  test('emoji-heavy installed handoff remains valid after UTF-8 and subsequent compaction', { options }, async ($, on) => {
    const rows: SessionMessage[] = [
      { role: 'user', text: 'Never modify x' + '😀'.repeat(2000), toolUses: [] },
      { role: 'assistant', text: 'Long output ' + 'padding '.repeat(5000), toolUses: [] },
    ]
    const w = world(on, rows)
    const first = await $.session.compact({ trigger: 'manual', messages: rows })
    const summary = first.messages?.[0]?.text ?? ''
    expect(MARKER.test(summary)).toBe(true)
    const utf8 = new TextDecoder().decode(new TextEncoder().encode(summary))
    expect(utf8).toBe(summary)
    const secondRows: SessionMessage[] = [{ role: 'user', text: utf8, toolUses: [] }, ...workload('-later')]
    w.messages = secondRows
    const second = await $.session.compact({ trigger: 'manual', messages: secondRows })
    expect(MARKER.test(second.messages?.[0]?.text ?? '')).toBe(true)
    expect(w.coreCalls).toBe(0)
    expect(w.modelCalls).toBe(0)
  })
})
