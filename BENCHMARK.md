# Benchmark report — Claude Blackhole Hardened 0.3.0

Upstream: `d0c46c8cd3ce58231e2cb38385af9b063cb4834d` (v0.2.0, OM disabled). Fork: local-only mode with 8K summary budget, 20% minimum estimated reduction. Node v24.24.0. Three repetitions, medians. Synthetic fixtures; no Claude calls.

## Estimated context tokens

| Workload | Input | Original summary | Hardened summary | Original reduction | Hardened reduction |
|---|---:|---:|---:|---:|---:|
| tool-heavy | 117,002 | 1,443 | 1,329 | 98.77% | 98.86% |
| long-discussion | 88,420 | 29,004 | 2,672 | 67.20% | 96.98% |
| mixed-coding | 46,891 | 3,069 | 1,078 | 93.46% | 97.70% |

The smaller summary is intentionally lossy; complete exposed-row archive and recall preserve access, not guaranteed recall by Claude. Token counts use the same approximate character-based estimator. System prompt/tool definitions and actual API usage are excluded.


## Latency and storage (real filesystem)

| Workload | Original compact (ms) | Hardened compact (ms) | Original recall (ms) | Hardened cold recall (ms) | Hardened warm recall (ms) | Original disk (bytes) | Hardened disk (bytes) |
|---|---:|---:|---:|---:|---:|---:|---:|
| tool-heavy | 47.92 | 162.96 | 41.30 | 33.59 | 2.60 | 489,131 | 783,642 |
| long-discussion | 16.44 | 127.75 | 23.07 | 18.45 | 2.43 | 545,885 | 1,052,167 |
| mixed-coding | 18.39 | 54.45 | 13.22 | 12.54 | 1.71 | 208,966 | 368,810 |

Hardened takes more time to hash/verify chunks and build the persistent index, and consumes more disk. Warm recall reuses index and pack caches. Original reloads the corpus on each query. Inference and host orchestration overhead are not included.

## Repeated compaction (four epochs)

| Epoch | New estimated tokens | Original summary | Hardened summary | Original ms | Hardened ms | Original cumulative bytes | Hardened cumulative bytes |
|---|---:|---:|---:|---:|---:|---:|---:|
| 1 | 27,862 | 578 | 669 | 11.32 | 27.19 | 117,160 | 192,595 |
| 2 | 27,975 | 858 | 879 | 15.01 | 32.35 | 233,936 | 386,120 |
| 3 | 28,230 | 1,138 | 1,088 | 15.18 | 40.41 | 351,756 | 582,527 |
| 4 | 32,935 | 1,444 | 1,329 | 19.09 | 50.87 | 489,136 | 812,252 |

Each implementation receives its own preceding summary and identical new rows. Hardened verifies all reachable archive packs and indexes on subsequent compactions; this adds historical I/O and is not constant-time in archive size. Four synthetic epochs do not establish long-session performance.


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
| Exact successful retry clears stale error across compactions | Fail | Pass |
| Repeated user turns preserved | 3/4 rows | 4/4 rows |
| Tool-output tail >32K chars retained | Fail | Pass |

## Verification

- 78/78 Node regression tests passed, including restored upstream parser coverage, archive integrity/recovery, state retention, and fake runtime behavior.
- Claude Code 2.1.358: plugin validator passed (non-blocking warnings), 7/7 native mod tests passed, and strict TypeScript checking against published mod declarations passed. These native tests exercise mocked host capabilities without authenticated inference.
- Zero additional worker or summarization LLM calls in this comparison. Actual agent continuation after recall can use normal Claude inference.
- No authenticated live coding session or actual task completion/billed usage benchmark was run. The native runner reproduced a self-origin compaction bypass, so the timer is now advisory-only. Host-origin compaction is covered by native tests; verify real idle/active host scheduling in a disposable live session.
- Original and hardened compactions ran on the same fixtures. Original archive and summary path mirror upstream implementation, not the official native Claude compactor.
- Source-level tests and small fixtures do not establish production reliability or general semantic memory accuracy.

Reproduce with `npm test && npm run bench` (Node 24+). Machine-readable results: `benchmarks/results.json`.
