# Benchmark report — Claude Blackhole Hardened 0.3.0

Upstream: `d0c46c8cd3ce58231e2cb38385af9b063cb4834d` (v0.2.0, OM disabled). Fork: local-only mode with 8K summary budget, 20% minimum estimated reduction. Node v24.24.0. Three repetitions, medians. Synthetic fixtures; no Claude calls. Coding workloads use host-shaped successful assistant calls (omitted isError) and paired user result rows with boolean isError. Both implementations see the same fixtures. A single-writer timing adapter simulates the host CAS contract over real temporary files; latency excludes host dispatch overhead.

## Estimated context tokens

| Workload | Input | Original summary | Hardened summary | Original reduction | Hardened reduction |
|---|---:|---:|---:|---:|---:|
| tool-heavy | 117,002 | 1,443 | 1,484 | 98.77% | 98.73% |
| long-discussion | 88,420 | 29,004 | 2,672 | 67.20% | 96.98% |
| mixed-coding | 46,891 | 3,069 | 1,260 | 93.46% | 97.31% |

The smaller summary is intentionally lossy; complete exposed-row archive and recall preserve access, not guaranteed recall by Claude. The tool-heavy hardened summary is slightly larger than upstream because it retains additional outcome evidence. Counts use the same approximate estimator, excluding the system prompt/tool definitions and actual API usage. Paired tool-result text is counted once but both raw rows are preserved.


## Latency and storage (real filesystem)

| Workload | Original compact (ms) | Hardened compact (ms) | Original recall (ms) | Hardened cold recall (ms) | Hardened warm recall (ms) | Original disk (bytes) | Hardened disk (bytes) |
|---|---:|---:|---:|---:|---:|---:|---:|
| tool-heavy | 85.62 | 415.73 | 48.58 | 61.61 | 61.59 | 489,131 | 1,640,658 |
| long-discussion | 36.13 | 173.98 | 34.24 | 41.96 | 15.73 | 545,885 | 1,052,167 |
| mixed-coding | 19.89 | 147.42 | 13.67 | 17.77 | 16.54 | 208,966 | 772,972 |

Hardened takes more time to hash/verify chunks, conditionally publish each part and construct the persistent index. It consumes more disk because the exposed raw rows, including paired results, and richer state are retained. Warm recall only reuses the merged ranker; indexes and requested packs are freshly read and checked. Warm recall is not uniformly faster than upstream. Inference and host orchestration overhead are excluded.


## Repeated compaction (four epochs)

| Epoch | New estimated tokens | Original summary | Hardened summary | Original ms | Hardened ms | Original cumulative bytes | Hardened cumulative bytes |
|---|---:|---:|---:|---:|---:|---:|---:|
| 1 | 27,862 | 578 | 766 | 12.52 | 53.74 | 117,160 | 398,347 |
| 2 | 27,975 | 858 | 1,024 | 24.61 | 90.57 | 233,936 | 828,346 |
| 3 | 28,230 | 1,138 | 1,282 | 20.14 | 104.63 | 351,756 | 1,293,153 |
| 4 | 32,935 | 1,444 | 1,484 | 21.03 | 134.59 | 489,136 | 1,856,291 |

Each implementation receives its own preceding summary and identical new rows, split on complete coding turns. Hardened verifies all reachable archive packs and indexes on subsequent compactions, so historical I/O grows with archive size. Four synthetic epochs do not establish long-session performance.


## Curated retrieval accuracy

| Query group | Original top-1 | Hardened top-1 | Original top-3 | Hardened top-3 |
|---|---:|---:|---:|---:|
| exact | 6/6 | 6/6 | 6/6 | 6/6 |
| paraphrase | 4/8 | 8/8 | 4/8 | 8/8 |
| all | 10/14 | 14/14 | 10/14 | 14/14 |

The 14 queries intentionally exercise exact identifiers and engineering synonyms covered by the new concept dictionary. Not blinded or held-out; do not generalize the result to arbitrary semantic recall. Exact top-k scoring is by expected row index.

| Query | Expected row | Original top-1 | Hardened top-1 |
|---|---:|---:|---:|
| database read-only | 0 | 0 | 0 |
| cache TTL | 1 | 1 | 1 |
| E_REFUND_49 | 7 | 7 | 7 |
| src/login.test.ts | 8 | 8 | 8 |
| restore_snapshot | 10 | 10 | 10 |
| settings.toml | 11 | 11 | 11 |
| persistence immutable | 0 | — | 0 |
| time to live | 1 | 8 | 1 |
| sign-in credentials | 2 | 11 | 2 |
| release rollout | 3 | 3 | 3 |
| re-attempt backoff | 4 | 4 | 4 |
| response time | 6 | — | 6 |
| erase temporary artifact | 9 | 9 | 9 |
| revert migration | 10 | 10 | 10 |

## Previously reproduced fidelity defects

| Regression | Original | Hardened |
|---|---:|---:|
| Explicit constraints captured | 1/3 | 3/3 |
| Unrelated passing test does not clear failure | Fail | Pass |
| Exact successful retry with source-observed execution context clears stale error across compactions | Fail | Pass |
| Repeated user turns preserved | 3/4 rows | 4/4 rows |
| Tool-output tail >32K chars retained | Fail | Pass |
| A successful Read of historical error text remains successful | Pass | Pass |
| Success recorded only in a separate tool-result row appears in summary | Fail | Pass |

## Verification

- 103/103 Node regression tests passed, including restored upstream parser coverage, interleaved conditional publication, warm recall corruption, host-shaped tool results, Unicode round trips, exact retry context, capped reads, and stale idle callbacks.
- Claude Code 2.1.358: plugin validator passed (non-blocking warnings), 9/9 native mod tests passed, and strict TypeScript checking against published mod declarations passed. These native tests exercise mocked host capabilities without authenticated inference.
- Zero additional worker or summarization LLM calls in this comparison. Actual agent continuation after recall can use normal Claude inference.
- No authenticated live coding session or actual task completion/billed usage benchmark was run. The native runner reproduced a self-origin compaction bypass, so the timer is now advisory-only. Host-origin compaction is covered by native tests; verify real idle/active host scheduling in a disposable live session.
- Original and hardened compactions ran on the same fixtures. Original archive and summary path mirror upstream implementation, not the official native Claude compactor.
- Source-level tests and small fixtures do not establish production reliability or general semantic memory accuracy.

Reproduce with `npm test && npm run bench` (Node 24+). Machine-readable results: `benchmarks/results.json`.
