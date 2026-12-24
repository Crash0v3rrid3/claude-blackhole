# Benchmark report — Claude Blackhole Hardened 0.3.0

Upstream: `d0c46c8cd3ce58231e2cb38385af9b063cb4834d` (v0.2.0, OM disabled). Fork: local-only mode with 8K summary budget, 20% minimum estimated reduction. Node v24.24.0. Three repetitions, medians. Synthetic fixtures; no Claude calls.

## Estimated context tokens

| Workload | Input | Original summary | Hardened summary | Original reduction | Hardened reduction |
|---|---:|---:|---:|---:|---:|
| tool-heavy | 117,002 | 1,443 | 779 | 98.77% | 99.33% |
| long-discussion | 88,420 | 29,004 | 3,390 | 67.20% | 96.17% |
| mixed-coding | 46,891 | 3,069 | 1,217 | 93.46% | 97.40% |

The smaller summary is intentionally lossy; complete exposed-row archive and recall preserve access, not guaranteed recall by Claude. Token counts use the same approximate character-based estimator. System prompt/tool definitions and actual API usage are excluded.

## Latency and storage (real filesystem)

| Workload | Original compact (ms) | Hardened compact (ms) | Original recall (ms) | Hardened cold recall (ms) | Hardened warm recall (ms) | Original disk (bytes) | Hardened disk (bytes) |
|---|---:|---:|---:|---:|---:|---:|---:|
| tool-heavy | 33.66 | 83.78 | 27.72 | 20.62 | 1.73 | 489,131 | 772,783 |
| long-discussion | 12.58 | 223.01 | 19.04 | 11.10 | 0.91 | 545,885 | 1,049,246 |
| mixed-coding | 14.34 | 31.70 | 11.00 | 7.27 | 0.80 | 208,966 | 365,400 |

Hardened takes more time to hash/verify chunks and build the persistent index, and consumes more disk. Warm recall reuses index and pack caches. Original reloads the corpus on each query. Inference and host orchestration overhead are not included.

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

- 36/36 automated tests passed using the fork pure modules and a fake mod runtime (no skipped tests).
- Zero additional worker or summarization LLM calls in this comparison. Actual agent continuation after recall can use normal Claude inference.
- No installed/authenticated Claude Code CLI here; plugin validation and real-world resume, runtime integration and actual task completion/usage must be confirmed on the user’s machine.
- Original and hardened compactions ran on the same fixtures. Original archive and summary path mirror upstream implementation, not the official native Claude compactor.
- Source-level tests and small fixtures do not establish production reliability or general semantic memory accuracy.

Reproduce with `npm test && npm run bench` (Node 24+). Machine-readable results: `benchmarks/results.json`.
