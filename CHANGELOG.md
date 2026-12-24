# Changelog

## 0.2.0 — 2026-10-05

### Memory

- Memory is one layer of typed items (constraint, lesson, decision, state, fact) in
  place of observations plus reflections. Reflections were near-copies of a single
  observation that the dropper could not prune, so they crowded the pool and the dropper
  ran every cycle.
- The kind decides an item's life: constraints, lessons and decisions are kept, state
  keeps only the newest, facts go first. An item can supersede an older one.
- A consolidator call merges a lasting kind only when it outgrows its share of the pool;
  a normal cycle is one observer call.
- A 0.1 ledger is migrated on load; one worker call sorts its items into kinds. 0.1
  cannot read the migrated ledger.
- Items are asked for under 200 characters (cut at 400); a merged item keeps the time of
  what it merged.
- Worker calls record their wall-clock time, shown by `/blackhole-memory`.

### Summary

- Commits are read from the command (`-m`, `-qm`, heredoc), with the hash only when git
  printed one; no more "(unknown)" lines with hook output as the message.
- Outstanding Context keeps recent tool errors no later call settled and that read as
  errors, plus problems the user reported; the assistant's prose is no longer scanned.
- Files And Changes includes files written through Bash; task output and `~/.claude`
  files are left out.
- Current State shows the proposal a short reply such as "go" answers, the last
  substantive request, and a task notification as an event.
- The brief transcript folds tool calls into counts and `#N` ranges, covering about
  twice the turns in the same tokens.

### Archive and data

- Entries are archived whole (fields up to 32k characters, from 2000 for inputs and 8000
  for results); only rendering clips.
- After a compaction, data of sessions idle past Claude Code's `cleanupPeriodDays` is
  removed; `/blackhole cleanup` runs it now.

## 0.1.0 — 2026-10-03

- First release: deterministic compaction, observational memory with reflections, recall.

## 0.3.0 — Hardened local fork

- Replaced the Haiku observer with local evidence-backed deterministic state.
- Added full exposed-row JSON archives, Unicode-safe chunks, manifest-last
  writes, SHA-256 verification, stable epoch-scoped identifiers.
- Reconciled exact retries and separate tool results across compaction epochs.
- Added persisted hybrid BM25/concept/character-vector indexing and bounded
  raw-history retrieval pages.
- Added cache-expiry-aware one-shot idle scheduling, context thresholds,
  reduction checks, metrics, and fail-closed compaction.
- Separated agent scopes; disabled destructive automatic cleanup.
- Added dependency-free regression tests and reproducible original-vs-fork
  benchmarks. Live Claude Code validation remains outstanding.

### PR review remediation

- Bind the installed handoff to a sealed manifest; verify every reachable
  historical blob before replacing context. Recover interrupted publication
  safely, and refuse unknown or edited summary markers.
- Preserve real goals, prior proposals, chronological reaffirmations,
  case-sensitive constraints, and deduplicated cross-epoch tool outcomes.
- Harden timer lifecycle and separate main/subagent scope identities.
- Native CLI tests exposed a host-origin dispatch hazard: this plugin's own
  compaction call can bypass its hook. The cache-expiry timer is advisory
  only; use host-origin /compact or automatic compaction callbacks.
- Restore native mod tests, strict API type checking, multilingual parser
  regression coverage, and multi-epoch benchmark evidence.
- Unsealed development archives are not migrated automatically.

### Second PR review remediation

- Publish epoch parts, manifests and seals using conditional file-version
  writes. Competing instances verify the winning manifest; never replace
  its metadata after publication.
- Verify durable indexes and evidence packs on every recall, even with a warm
  ranking cache. Refuse potentially truncated 4,096-row fallback reads.
- Recheck cache warmth and expiry before publishing idle advisories, including
  after asynchronous archive validation.
- Correct actual host tool-result metadata handling, conservative exact-operation
  matching and separate-result evidence retention; clip summaries at safe
  Unicode boundaries.
- Extend native and pure regression coverage; benchmark with host-shaped
  assistant calls and separate user result rows.
