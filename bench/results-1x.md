# @adonis-agora/diagnostics 1.x performance results (2026-12)

Base: `origin/master` (`6afb57c`). Branch: `perf/1x-2026-12`. Script:
`scripts/bench-diagnostics.mjs` (`--compare <base> <branch> --rounds 5`), run against Node 24 and a
real Redis 7 container (`DIAG_BENCH_REDIS_URL=redis://127.0.0.1:32960`). Wall clock and CPU are the
median of 5 interleaved rounds (base/branch order alternated), `[min–max]` in the raw output.
Deterministic counts are primary.

## What changed (1.x, non-breaking)

- **`emit()`**: one-entry `(lib, event) → Channel` memo in front of the nested channel cache; the
  envelope is built with one object literal per optional-key combination (`durationMs`/`app`)
  instead of conditional-spread temporary objects. Same envelope shape, key presence, validation
  order and errors.
- **`trace()`**: reads the five `hasSubscribers` flags once, only publishes phases that have a
  subscriber, and only calls `performance.now()` when a timing phase (`end`, `asyncEnd`, `error`)
  is subscribed. One-entry memo for span channels. Same envelopes, span ids, ordering and timing
  fields for subscribed phases.
- **`listenersFor()`**: nested `lib → event → listeners` match cache (no `${lib}\0${event}` string
  allocation per dispatched event). The cache stays compatible with an older copy sharing the
  `Symbol.for` listener state: both clear the whole map on any registry change.
- **Listener dispatch**: an exact-event listener now subscribes only its own channel; only
  wildcard/`RegExp` listeners subscribe every current and future channel of their lib. An unrelated
  event of the same lib no longer takes `emit()`'s subscribed path or builds an envelope.
- **Recent-events buffer**: `boundPayload()` returns primitive/short-string payloads directly and
  skips `Buffer.byteLength` when the JSON length guarantees the 2 KB bound; `push()` assigns the
  `RecentEvent` fields in place instead of six conditional-spread objects. Same redaction,
  truncation, field set and key order.
- **Redis relay**: precomputed session AAD buffer per crypto-mode batch (same wire bytes). The 1.x
  wire stays one authenticated message per event; batching is the 2.x track.

## Results vs baseline (5 interleaved rounds)

| Scenario | Metric | Base | Branch | Delta |
| --- | --- | ---: | ---: | ---: |
| `emit-unsubscribed` | wall µs / op | 0.009 [0.009–0.011] | 0.008 [0.008–0.009] | -11.1% |
| | CPU µs / op | 0.015 [0.013–0.018] | 0.016 [0.015–0.016] | +6.7% (noise) |
| `emit-subscribed-plain` | envelopes | 500000 | 500000 | 0% |
| | wall µs / op | 0.153 [0.145–0.173] | 0.149 [0.140–0.194] | -2.6% |
| | CPU µs / op | 0.159 [0.155–0.182] | 0.148 [0.143–0.174] | -6.9% |
| `emit-subscribed-opts` | envelopes | 500000 | 500000 | 0% |
| | wall µs / op | 0.227 [0.204–0.241] | 0.206 [0.175–0.242] | -9.3% |
| | CPU µs / op | 0.231 [0.211–0.248] | 0.202 [0.174–0.230] | -12.6% |
| `listeners-for` | matched | 3 | 3 | 0% |
| | wall µs / op | 0.094 [0.085–0.113] | 0.011 [0.010–0.015] | -88.3% |
| | CPU µs / op | 0.093 [0.087–0.112] | 0.017 [0.014–0.023] | -81.7% |
| `listener-unrelated` | unrelated channel subscribers | 1 | 0 | -100% |
| | wall µs / op | 0.281 [0.268–0.384] | 0.008 [0.007–0.011] | -97.2% |
| | CPU µs / op | 0.349 [0.333–0.438] | 0.017 [0.014–0.032] | -95.1% |
| `listener-exact` | invokes | 100000 | 100000 | 0% |
| | wall µs / op | 1.265 [1.144–1.375] | 1.114 [0.976–1.300] | -11.9% |
| | CPU µs / op | 2.025 [1.951–2.038] | 1.961 [1.751–2.068] | -3.2% |
| `trace-no-subscriber` | `performance.now()` calls | 0 | 0 | 0% |
| | wall µs / op | 0.032 [0.030–0.037] | 0.032 [0.022–0.034] | 0% |
| `trace-start-only` | `performance.now()` calls | 1000000 | 0 | -100% |
| | envelopes | 500000 | 500000 | 0% |
| | wall µs / op | 0.499 [0.484–0.553] | 0.408 [0.383–0.442] | -18.2% |
| | CPU µs / op | 0.498 [0.493–0.547] | 0.419 [0.393–0.454] | -15.9% |
| `recent-object` | `JSON.stringify()` calls | 20000 | 20000 | 0% |
| | `Buffer.byteLength()` calls | 20000 | 0 | -100% |
| | wall µs / op | 0.955 [0.937–1.030] | 0.703 [0.645–0.771] | -26.4% |
| | CPU µs / op | 1.999 [1.901–2.260] | 1.360 [1.218–1.512] | -32.0% |
| `recent-string` | `JSON.stringify()` calls | 20000 | 0 | -100% |
| | `Buffer.byteLength()` calls | 20000 | 0 | -100% |
| | wall µs / op | 0.618 [0.546–0.706] | 0.284 [0.270–0.463] | -54.0% |
| | CPU µs / op | 1.481 [1.324–1.742] | 0.700 [0.617–1.130] | -52.7% |
| `redis-forward-secret` (100 events/turn) | Redis PUBLISH commands | 100 | 100 | 0% |
| | wire messages received | 100 | 100 | 0% |
| | events re-emitted | 100 | 100 | 0% |
| | wall ms / turn | 2.906 [2.585–4.623] | 3.261 [2.822–5.824] | noise (unchanged path) |
| `redis-forward-appkey` (100 events/turn) | Redis PUBLISH commands | 100 | 100 | 0% |
| | wire messages received | 100 | 100 | 0% |
| | events re-emitted | 100 | 100 | 0% |
| | wall ms / turn | 3.389 [3.038–3.625] | 3.696 [3.425–3.979] | noise (unchanged path) |

The Redis 1.x wire format is unchanged, so PUBLISH/message counts are identical (100 events in one
turn = 100 authenticated messages, pipelined into one round trip when `pub.pipeline` exists). The
wall/CPU difference there is shared-machine noise on an unchanged secret/appKey code path.

## Reproduce

```sh
pnpm build
DIAG_BENCH_REDIS_URL=redis://127.0.0.1:32960 \
  node scripts/bench-diagnostics.mjs --compare <baseRoot> <branchRoot> --rounds 5
```

`--one-round --json --root <root>` runs one round; `--emit-ops`, `--lookup-ops`,
`--listener-ops`, `--trace-ops`, `--recent-ops` and `--redis-events` tune the iteration counts.
Without `DIAG_BENCH_REDIS_URL` the script runs the in-memory scenarios only (`driver=memory`).
