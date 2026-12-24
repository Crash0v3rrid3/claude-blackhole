# Claude Blackhole Hardened

**Local-only deterministic compaction and cache-expiry reminders for Claude Code.**

Forked from [manji-0/claude-blackhole](https://github.com/manji-0/claude-blackhole)
v0.2.0, upstream commit `d0c46c8cd3ce58231e2cb38385af9b063cb4834d`.
The original is a port of pi-blackhole. MIT attribution remains in LICENSE.

## Status

This fork is proposed for review. It has been validated with the Claude Code
2.1.358 plugin validator and native **mocked-capability** test runner, as well
as the Node 24 regression tests and strict TypeScript checks against the
published mod declarations. An authenticated live coding session and actual
billing/cache usage are not yet validated.

**Important host limitation:** a plugin's own `$.session.compact()` dispatch
can bypass its own compaction hook. We reproduced this in the installed
Claude Code test runner. Blackhole therefore never initiates that call from
its timer or slash command; doing so could invoke native model summarization.
Instead, use the host's `/compact` command, active auto-compaction, or a host
idle-compaction event that reaches Blackhole's `session.compact` hook. The
plugin's cache-expiry timer is **advisory only**; it logs a reminder when
compaction would be useful. No `/loop` or prompt submission is needed.
Idle cache metadata and lifecycle hooks require Claude Code 2.1.333+; the
validated version is 2.1.358. Archive publication requires a host that supports
file versions and conditional writes (verified against the 2.1.358 mod API).
An unsupported host refuses compaction rather than using unsafe unconditional
writes. On builds without cache metadata the reminder does not schedule.

## Quick start (macOS / Linux)

1. Check out this repository (or unzip the distribution). Do **not** load the original Blackhole or an external
   idle-compact plugin simultaneously: both the old and new plugin use the
   name `blackhole` and command namespace. Start a fresh disposable session
   for verification. The upstream archive and the earlier unsealed v0.3.0
   development snapshot are not migrated automatically. Back up existing data.
2. Create a private archive directory:

   ```sh
   mkdir -p ~/.claude/blackhole-hardened
   chmod 700 ~/.claude/blackhole-hardened
   ```

3. From this directory:

   ```sh
   claude plugin validate .
   claude --plugin-dir "$PWD" --autocompact 100k
   ```

4. Keep host active automatic compaction enabled if desired. If you want
   native idle compaction, leave Claude Code's own `idleCompaction` setting
   enabled and verify in a disposable session that the host event reaches
   Blackhole's deterministic hook. Do not treat the plugin's separate
   cache-expiry reminder as an automatic compactor.

5. In Claude Code, run `/blackhole settings`. It should show "deterministic only"
   and modelCalls: 0. Build a sufficiently long disposable conversation,
   run /blackhole preview and the host /compact, inspect /blackhole metrics, and
   verify /blackhole-recall #0. Verify the advisory idle timer with a lower
   `idleMinTokens` setting (minimum 1000) and the actual cache TTL.
   Check the CLI transcript for any plugin errors or native compaction.

6. Once verified, load the local plugin automatically with a shell alias:

   ```sh
   alias claude-bh='claude --plugin-dir "$HOME/src/claude-blackhole-hardened" --autocompact 100k'
   ```

   Alternatively configure `CLAUDE_CODE_PLUGIN_DIRS` in the "env" section of
   ~/.claude/settings.json, preserving any other plugin directories. Use the
   actual checkout or extracted path. No npm install is needed by the plugin.

## Defaults

| Setting | Default | Purpose |
|---|---:|---|
| summaryTokens | 8,000 | Approximate hard ceiling on the new summary, not all system/tool context |
| minReduction | 0.20 | Skip compaction unless estimated conversation reduction is at least 20% |
| idleCompaction | true | Enable the plugin-local cache-expiry reminder (not a compaction call) |
| idleMinTokens | 40,000 | Minimum estimated newly accumulated conversation tokens for the reminder |
| idleMarginLongSeconds | 300 | Five minutes before 1h cache expiry |
| idleMarginShortSeconds | 30 | Thirty seconds before 5m cache expiry |

Configure these in /config under Blackhole. The native CLI
`--autocompact 100k` is separate from idle compaction and is a suggested
starting value, not a hard requirement.

No OM setting or model selection exists: the observer/consolidator was removed.
OM-on and OM-off are accepted as informational compatibility commands and do not
enable inference. All normal main-agent inference and subsequent recall-tool
turns are still billed/limited as usual. No claim is made that an ordinary
Claude session can run without model calls.

## Commands

| Command | Description |
|---|---|
| /compact | Host command: compact through Blackhole if it meets minimum reduction |
| /blackhole | Explain how to trigger safe local compaction |
| /blackhole preview | Preview deterministic handoff, without writing an archive |
| /blackhole metrics | Estimated cumulative reductions, archived-row counts, last epoch, state counts |
| /blackhole settings | Current local-only settings |
| /blackhole-memory | Inspect deterministic state (display capped; full state is on disk) |
| /blackhole-export | Export the full deterministic state to local memory.json |
| /blackhole-recall query | BM25 + local concept and trigram search |
| /blackhole-recall #N | Read raw archived row JSON in pages; page:N for additional pages |
| /blackhole-recall #N:needle | Find a literal within an archived row, with paginated excerpts |
| /blackhole-recall mode:file path | Find raw tool input containing path |
| /blackhole-recall /literal/i | Restricted regex: no groups, quantifiers or backreferences |
| /blackhole cleanup | Informational; automatic file deletion intentionally disabled |

The recall MCP tool has the same name as upstream. Use `#N` for evidence
references; IDs are 24 hexadecimal characters and differ from upstream IDs.
A direct retrieval per page has a bounded response size. Use exact entry pages
to reconstruct a large row rather than assuming its first returned page is all
of the data. Additional compaction instructions are included as reference text;
the deterministic algorithm does not interpret arbitrary natural-language
instructions as an LLM would.

## Architecture and changes

- **Evidence-backed state:** exact semantic arguments and source-observed
  execution context are required to resolve a retry. An explicit absolute cwd,
  simple guarded absolute Bash cd, or known absolute file target can ground
  identity; a session's current cwd is not treated as a historical command's cwd.
  Unknown context keeps failures pending rather than guessing. Assistant
  successes omit isError; authoritative separate result rows have boolean status
  and can correct earlier inline projections across epochs in call chronology.
  Current state identifies call and result rows separately; generated handoffs
  are clipped on Unicode code-point boundaries. Previously sealed v1 archives
  remain readable, but legacy outcome state without call/result provenance
  remains conservative and is not automatically replayed; examine the preserved
  raw evidence or start a fresh session if it contains stale classifications.
  Substantive goals, recent proposals and current context survive short
  acknowledgements and repeated compaction. User reports are not automatically
  cleared by unrelated successes.
- **Constraints and decisions:** broad deterministic imperative/negation
  patterns including upstream multilingual preferences, explicit source references,
  chronological reaffirmations, case-sensitive identifiers, and conflicting statements.
  Task notifications and quoted instructions are not treated as user requests. Assistant decision candidates are marked as such;
  exact wording is available in the archive. Heuristics cannot infer arbitrary
  implied intent or correctness of decisions.
- **Archive:** separate local storage at
  `~/.claude/blackhole-hardened/<session-scope-hash>/epochs/<epoch-hash>/`.
  Each epoch is linked to the exact installed summary by a SHA-256 digest,
  so a modified or copied marker cannot silently remove a legitimate live row. Raw JSON rows (including
  structured tool inputs/results supplied by the host) are stored without the
  upstream 32K-character truncation. Packs are chunked below the mod FS read
  limit at Unicode-safe boundaries and checked with SHA-256. A manifest is written after all blobs are verified, then a checksum seal is
  published and checked. Every epoch write uses the host's conditional file-version
  API, including the last seal write. Identical competing publishers verify and
  reuse the winning manifest, without replacing its timestamps or reason; partial
  writes can only be recovered at the observed file version. This coordinates
  Blackhole writers in sessions sharing the host configuration directory, not
  arbitrary external file editors or unconditional writers. Missing versions or
  conditional-write support cause a fail-closed veto. Identical retries recover
  interrupted unsealed publication without rewriting valid sealed archives. Partial/uninstalled epochs are not in the
  authoritative chain. Before new compaction, all reachable prior blobs are verified;
  this is deliberately more expensive for long-lived sessions. Row IDs use parent
  epoch, ordinal and content; new epoch IDs include the serialized index together
  with rows, state and handoff. Existing sealed epochs remain readable. IDs use 96-bit truncated
  SHA-256; archive blob checksums use complete SHA-256. This preserves repeated
  identical turns across epochs. Files are plaintext, and hashes are integrity
  checks rather than cryptographic authentication. Data exposed by Claude Code
  may already omit raw binary/tool bulk; the fork cannot reconstruct it.
  The scope ID hashes the tuple of session and agent IDs. Pre-review snapshots
  used a different scope and lacked the seal. No automatic migration is
  performed. A branch copied from an existing compacted session or a modified
  marker without an exact local archive fails closed; do not delete the
  original archive. Start a fresh session or manually recover from the backup.
- **Recall:** persisted per-epoch term counts, local signed hashed
  character-trigram vectors, and an explicit small engineering synonym/concept
  dictionary. Hybrid top-k ranking uses BM25, concept overlap and vector
  similarity. This is *not* a pretrained semantic embedding model and
  out-of-domain paraphrases may fail. The merged ranker may be cached in process,
  but its durable indexes are re-read
  and checksum-verified on every ranked query; each returned evidence pack is
  freshly verified for that query. Direct #N access avoids unrelated index
  loading. If a fallback main-session or subagent read reaches the host's
  4,096-row cap, recall and transcript-based commands fail closed rather than
  assigning wrong row IDs; the complete main-session by-ID read can exceed that
  cap.
  Restricted regex and file matching can still scan full archive data.
- **Idle reminder:** advertised cache expiry determines the deadline (5m or
  1h); cache measurement changes can rearm it earlier or later. Busy/waiting
  states, new turns, Stop, session switches and session endings cancel pending
  attempts; stale async callbacks are ignored. The timer checks cache warmth and
  expiry again after its asynchronous archive inspection and never advises
  after expiry or when metadata is missing. Small conversations are skipped;
  at most one advisory attempt per idle stretch. It does not call
  `$.session.compact`, submit a prompt, or invoke a model. Native host
  compaction callbacks are intercepted when delivered to Blackhole, but
  unattended native idle behavior needs a live disposable-session check.
- **Fail closed:** archive errors, unknown parent, empty conversation, and
  insufficient savings veto compaction instead of falling back to native
  LLM summarization. If a context is already too large and compaction is
  vetoed, your request may fail rather than silently invoking the native model.
  Back up the archive before recovery; remove the mod explicitly if you prefer
  native behavior. Engine/plugin-policy errors outside the hook are not
  controllable by this fork.
- **Separate subagent scope:** compaction callbacks carrying agentId use
  distinct archives and the recall tool uses the corresponding agent scope
  where the host supplies it. Tested with distinct archive paths and main versus
  agent recall in the mock, not a live agent session.
- **No automatic deletion:** preserve recovery data until the operator
  explicitly removes it after closing relevant sessions. This can increase
  storage use. Back up the archive together with Claude Code session transcripts.
- **No additional LLM calls:** there are no model, HTTP, or subprocess API
  calls in the live hooks. The only model invocation that might follow a
  recall is Claude Code's normal main-agent continuation, not a worker.
  Token counts are local estimates, not provider billing measurements.

## Benchmark and tests

Run with Node.js 24 or later:

```sh
npm test
npm run bench
```

With Claude Code 2.1.358 and TypeScript 5.4+ available on PATH:

```sh
npm run test:host  # validates manifest and executes the native mod tests
npm run typecheck  # after Claude Code generates .claude-plugin/types/ on load
```

The native test runner mocks model and filesystem capabilities; it does not
make authenticated model requests. The CI-like type check can also use the
[official mod API declaration](https://github.com/anthropics/claude-code/blob/main/mods/types/claude-code.d.ts)
and the tsconfig documented in that file, when the generated folder is absent.

No dependencies to install. Benchmark source, frozen upstream pure modules,
fixtures and results are under benchmarks/. Coding fixtures include the real
assistant success field shape (omitted isError) and paired user tool-result
rows with boolean status; exposed duplicates are archived, but the token
estimator counts paired text only once. The upstream copy differs only by
explicit .ts import extensions so Node 24 can execute it. Benchmarking uses
OM-off for upstream and no-model mode for this fork. Three iterations per
workload; reports medians including actual local filesystem writes,
verification, summary generation and index construction. Benchmark results
are synthetic and not a measure of actual task accuracy or Anthropic billing.
The tailored small recall fixture demonstrates the specific retrieval
mechanisms, not a generalized semantic retrieval score.

See BENCHMARK.md for the measured comparison.
