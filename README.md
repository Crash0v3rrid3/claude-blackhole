# Claude Blackhole Hardened

**Local-only deterministic compaction and cache-aware idle compaction for Claude Code.**

Forked from [manji-0/claude-blackhole](https://github.com/manji-0/claude-blackhole)
v0.2.0, upstream commit `d0c46c8cd3ce58231e2cb38385af9b063cb4834d`.
The original is a port of pi-blackhole. MIT attribution remains in LICENSE.

## Status

This fork is proposed for review and has passed local regression tests; it is
**not yet validated against a live Claude Code CLI**. The pure modules and actual
registered hooks have been exercised with Node 24 and a mock of Claude Code's
mod API. Claude Code itself was unavailable in the build environment. Run
`claude plugin validate .` and smoke-test with your installed CLI before
replacing your daily-driver installation. Intended for versions exposing the
`session.compact`, `$.clock`, and `$.session.usage().promptCache` mod APIs.
On builds without cache metadata, idle scheduling is disabled instead of guessing.

## Quick start (macOS / Linux)

1. Check out this repository (or unzip the distribution). Do **not** load the original Blackhole or an external
   idle-compact plugin simultaneously: both the old and new plugin use the
   name `blackhole` and command namespace. Start a fresh disposable session
   for verification. The original archive format is not migrated automatically.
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

4. Disable Claude Code's **native idle compaction** in /config or merge
   `"idleCompaction": false` into your existing ~/.claude/settings.json.
   Do not overwrite other settings. The fork provides its own idle scheduler.
   Keep active automatic compaction enabled if desired.

5. In Claude Code, run `/blackhole settings`. It should show "deterministic only"
   and modelCalls: 0. Build a sufficiently long disposable conversation,
   run /blackhole preview and /blackhole, inspect /blackhole metrics, and
   verify /blackhole-recall #0. Verify idle behavior with a lower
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
| idleCompaction | true | Arm a local one-shot timer after main turns |
| idleMinTokens | 40,000 | Minimum estimated newly accumulated conversation tokens for idle compaction |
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
| /blackhole | Compact now if it meets minimum reduction |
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

- **Evidence-backed state:** exact command and argument matching for retry
  resolution; prior failures are retained until the same operation succeeds.
  Separately exposed tool-result rows are reconciled by tool-use ID. User
  reports are not automatically cleared by unrelated successes.
- **Constraints and decisions:** broad deterministic imperative/negation
  patterns, explicit source references, chronology, and preservation of
  conflicting statements. Assistant decision candidates are marked as such;
  exact wording is available in the archive. Heuristics cannot infer arbitrary
  implied intent or correctness of decisions.
- **Archive:** separate local storage at
  `~/.claude/blackhole-hardened/<session-scope-hash>/epochs/<epoch-hash>/`.
  Each epoch is linked to the installed summary. Raw JSON rows (including
  structured tool inputs/results supplied by the host) are stored without the
  upstream 32K-character truncation. Packs are chunked below the mod FS read
  limit at Unicode-safe boundaries and checked with SHA-256. A manifest is
  written last, and partial/uninstalled epochs are not in the authoritative
  chain. IDs use parent epoch, ordinal and content, with 96-bit truncated
  SHA-256; archive blob checksums use complete SHA-256. This preserves repeated
  identical turns across epochs. Files are plaintext, and hashes are integrity
  checks rather than cryptographic authentication. Data exposed by Claude Code
  may already omit raw binary/tool bulk; the fork cannot reconstruct it.
- **Recall:** persisted per-epoch term counts, local signed hashed
  character-trigram vectors, and an explicit small engineering synonym/concept
  dictionary. Hybrid top-k ranking uses BM25, concept overlap and vector
  similarity. This is *not* a pretrained semantic embedding model and
  out-of-domain paraphrases may fail. Indexes and recently fetched packs
  are cached in process; direct #N access avoids index loading.
  Restricted regex and file matching can still scan full archive data.
- **Idle:** actual advertised cache expiry determines the deadline (both
  5m and 1h). New turns cancel pending timers; expiry refreshes rearm them;
  small conversations are skipped; one timer per idle stretch.
  A late timer can still compact locally even if the cache has cooled,
  because no summarization inference is needed. No /loop, cron, keep-alive
  prompt, or token-count API request. If the host doesn't expose cache metadata,
  no idle trigger is scheduled. Active compaction remains supported.
- **Fail closed:** archive errors, unknown parent, empty conversation, and
  insufficient savings veto compaction instead of falling back to native
  LLM summarization. If a context is already too large and compaction is
  vetoed, your request may fail rather than silently invoking the native model.
  Back up the archive before recovery; remove the mod explicitly if you prefer
  native behavior. Engine/plugin-policy errors outside the hook are not
  controllable by this fork.
- **Separate subagent scope:** compaction callbacks carrying agentId use
  distinct archives and the recall tool uses the corresponding agent scope
  where the host supplies it. Exercised in the mock, not a live agent session.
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

No dependencies to install. Benchmark source, frozen upstream pure modules,
fixtures and results are under benchmarks/. The upstream copy differs only by
explicit .ts import extensions so Node 24 can execute it. Benchmarking uses
OM-off for upstream and no-model mode for this fork. Three iterations per
workload; reports medians including actual local filesystem writes,
verification, summary generation and index construction. Benchmark results
are synthetic and not a measure of actual task accuracy or Anthropic billing.
The tailored small recall fixture demonstrates the specific retrieval
mechanisms, not a generalized semantic retrieval score.

See BENCHMARK.md for the measured comparison.
