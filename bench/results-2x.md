# @adonis-agora/diagnostics 2.x performance results (2026-12)

Base: `perf/1x-2026-12` (`ebf4ec8`, which already contains the non-breaking 1.x hot-path work).
Branch: `perf/next-major`. Script: `scripts/bench-diagnostics.mjs` (`--compare <1x> <2x> --rounds 5`),
run against Node 24 and a real Redis 7 container (`DIAG_BENCH_REDIS_URL=redis://127.0.0.1:32960`).
Wall clock and CPU are the median of 5 interleaved rounds (base/branch order alternated). Deterministic
counts are primary.

## Breaking change: one authenticated Redis message per turn

In 1.x the Redis relay encodes every forwarded event as its own authenticated Redis message
(`s1`/`k1`/`c1`), pipelined within a turn when `pub.pipeline()` exists: N events in one turn = N
PUBLISH commands and N wire messages. In 2.x the relay encodes the whole turn as **one batch message**:

- Shared secret: `s2\n<HMAC-SHA256(key, "s2\n" + body)>\n<body>`.
- APP_KEY: `k2\n<iv | tag | AES-256-GCM(body)>`, AAD `["agora:diagnostics-relay","k2",<redis channel>]`.
- Crypto: `c2\n<sealed session key>\n<iv | tag | AES-256-GCM(body)>`; the session-key sealing is unchanged
  (`agora:ct1:<key>:...`, AAD `["agora:diagnostics-relay",<redis channel>]`), only the message prefix and
  the batch body are new.
- Insecure: `{ "node": "...", "envs": [...] }` (unauthenticated, local development only).
- Authenticated body: `{ "node": "...", "id": "...", "ts": <ms>, "envs": [...] }`. Each event is
  serialized on its own so one unserializable event is dropped without losing the rest of the batch.
  Freshness and replay protection apply once per batch message.

Receiver semantics are preserved: each env is re-emitted in order, with the same per-event channel
validation, `maxRemoteChannels` cap, local subscriber error isolation, node echo suppression, and
ordering of turns. The queue transport is unchanged: it still uses the single-item `s1`/`k1`/`c1`
wire (`createRelayCodec`), because a queue job is one event.

### Mixed-version impact (rolling deploy)

There is no dual decode in the next major:

- New receivers reject old `s1`/`k1`/`c1` messages as `unauthenticated` (and old insecure `{node, env}`
  as `malformed`).
- Old receivers reject new `s2`/`k2`/`c2` messages as `unauthenticated` (and new insecure
  `{node, envs}` as malformed/dropped).
- During a rolling deploy, cross-version Redis relay messages are dropped (with the usual one-time
  rejection report) until all relaying processes run the same major. Events remain available locally
  and are not re-sent; upgrade all Redis relay peers together, or use a new `redisChannel` per major
  during a staged migration.

### Migration notes

- Redis relay peers of one app must all be on 2.x (or all on 1.x). There is no config flag to keep the
  1.x single-event wire.
- `RedisLike.pipeline` / `RedisPipelineLike` were removed: a turn is one PUBLISH, so the relay no longer
  needs pipeline support. An ioredis instance still satisfies `RedisLike`; custom wrappers only need
  `publish`, `subscribe`, `unsubscribe`, `on`, `removeListener`.
- Queue transport wire, queue jobs, public event/schema formats, `emit`/`trace`/listener APIs and all
  1.x optimizations are unchanged.

## Results vs 1.x (5 interleaved rounds)

The non-Redis scenarios are identical code on both branches (the 2.x branch only changes the Redis
relay); their few-percent differences are shared-machine noise. The Redis rows are the 2.x effect.

| Scenario | Metric | 1.x base | 2.x branch | Delta |
| --- | --- | ---: | ---: | ---: |
| `redis-forward-secret` (100 events/turn) | Redis PUBLISH commands | 100 | 1 | -99% |
| | wire messages received | 100 | 1 | -99% |
| | events re-emitted | 100 | 100 | 0% |
| | wall ms / batch | 2.965 [2.379–3.145] | 0.733 [0.672–1.437] | -75.3% |
| | CPU µs / event | 54.787 [45.543–61.073] | 17.333 [13.433–19.543] | -68.4% |
| | errors | 0 | 0 | 0% |
| `redis-forward-appkey` (100 events/turn) | Redis PUBLISH commands | 100 | 1 | -99% |
| | wire messages received | 100 | 1 | -99% |
| | events re-emitted | 100 | 100 | 0% |
| | wall ms / batch | 3.870 [3.372–4.908] | 0.753 [0.680–1.055] | -80.5% |
| | CPU µs / event | 77.797 [58.777–94.753] | 16.223 [11.547–19.677] | -79.1% |
| | errors | 0 | 0 | 0% |
| `emit-subscribed-plain` | wall µs / op | 0.152 | 0.165 | +8.6% (noise) |
| `listeners-for` | wall µs / op | 0.010 | 0.010 | 0% |
| `trace-start-only` | `performance.now()` calls | 0 | 0 | 0% |
| `recent-string` | `JSON.stringify()` calls | 0 | 0 | 0% |

Sender publish calls also drop from 100 to 1 for both secret and APP_KEY modes. CPU per event drops
because the batch pays HMAC/AES-GCM setup once per turn instead of once per event, and Redis executes
one command instead of 100.

## Reproduce

```sh
pnpm build
DIAG_BENCH_REDIS_URL=redis://127.0.0.1:32960 \
  node scripts/bench-diagnostics.mjs --compare <1xRoot> <2xRoot> --rounds 5
```

`--one-round --json --root <root>` runs one round; `--redis-events`, `--emit-ops`, `--lookup-ops`,
`--listener-ops`, `--trace-ops` and `--recent-ops` tune iteration counts. Without
`DIAG_BENCH_REDIS_URL` only the in-memory scenarios run (`driver=memory`).
