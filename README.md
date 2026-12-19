# `@adonis-agora/diagnostics`

[![npm version](https://img.shields.io/npm/v/@adonis-agora/diagnostics)](https://www.npmjs.com/package/@adonis-agora/diagnostics) [![npm downloads](https://img.shields.io/npm/dm/@adonis-agora/diagnostics)](https://www.npmjs.com/package/@adonis-agora/diagnostics) [![CI](https://github.com/DavideCarvalho/adonis-agora-diagnostics/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/DavideCarvalho/adonis-agora-diagnostics/actions/workflows/ci.yml) [![license](https://img.shields.io/npm/l/@adonis-agora/diagnostics)](https://www.npmjs.com/package/@adonis-agora/diagnostics)

> A standard convention for **Agora** AdonisJS libs to emit observability events
> over [`node:diagnostics_channel`](https://nodejs.org/api/diagnostics_channel.html)
> — recorded by a single generic Telescope watcher, with zero coupling between
> emitter and observer.

Every Agora lib publishes on `agora:<lib>:<event>`. Anything that wants to observe
(Telescope, a metrics exporter, your own handler) subscribes — there is no import
between them, only the channel-name wire contract.

## Install

```sh
npm i @adonis-agora/diagnostics
node ace configure @adonis-agora/diagnostics
```

`configure` registers the provider and publishes two files: `config/diagnostics.ts`
(the `otel` flag and the cross-process transports) and `start/diagnostics.ts`
(preloaded), where you register handlers.

## Emit

```ts
import { emit, trace } from '@adonis-agora/diagnostics'

// POINT event — free when nothing is subscribed:
emit('billing', 'invoice-paid', { invoiceId: 'inv_123', amount: 4200 })

// SPAN — start/end/error with timing (sync or async):
const decision = trace('authz', 'decision', () => evaluate(req), { subject })
```

`traceId` auto-fills from `@adonis-agora/context` when installed (the context provider
soft-registers its accessor). Declare typed payloads via the `ChannelRegistry`
augmentation for compile-time checks.

## Observe

```ts
import { onDiagnostic } from '@adonis-agora/diagnostics'

onDiagnostic('resilience', (event) => log(event))        // every resilience event
onDiagnostic('authz', 'decision', (event) => audit(event)) // one exact channel
```

## Live config reload

`config/diagnostics.ts` accepts a plain `defineConfig({...})` object or a `configProvider` from
`@adonisjs/core`. Import the runtime from `@adonis-agora/diagnostics/services/main` and reload it
when the config server reports a `diagnostics.*` change:

```ts
import config from '@adonis-agora/config/services/main'
import diagnostics from '@adonis-agora/diagnostics/services/main'

config.onChange('diagnostics.*', () => {
  void diagnostics.reload().catch((error) => {
    logger.warn({ err: error }, 'invalid diagnostics config; keeping the previous one')
  })
})
```

`diagnostics.reload()` (or `reload(nextConfig)` with a config passed directly) re-resolves the
source, validates with `defineConfig`/role/transport checks, and atomically swaps the OTel bridge,
the selected transport/listener dispatch (`default`, `transports`, `role`, `forward`, `nodeId`) and
the `recent` buffer. A failing reload keeps the previous config working. `listenersPath` and
`devTools` are boot-only and refused on reload. See the
[package README](./packages/core/README.md#live-config-reload-no-redeploy) for details.

## Packages

| Package | What |
|---|---|
| [`@adonis-agora/diagnostics`](./packages/core) [![npm](https://img.shields.io/npm/v/@adonis-agora/diagnostics)](https://www.npmjs.com/package/@adonis-agora/diagnostics) | emit / trace / onDiagnostic over `node:diagnostics_channel`, plus the OpenTelemetry bridge and the cross-process Redis / `@adonisjs/queue` transports (selected in `config/diagnostics.ts`) |

## The Agora ecosystem

AdonisJS port of the [aviary](https://github.com/DavideCarvalho) NestJS ecosystem.
Built on [`@adonis-agora/context`](https://github.com/DavideCarvalho/adonis-context) for
trace correlation; recorded by `@adonis-agora/telescope`.

## Sponsors

Every Agora library is MIT and stays free. The work is funded by partners and
sponsors — [become one](https://davidecarvalho.github.io/agora/partners).

## License

MIT © Davi Carvalho
