# `@adonis-agora/diagnostics`

[![npm version](https://img.shields.io/npm/v/@adonis-agora/diagnostics)](https://www.npmjs.com/package/@adonis-agora/diagnostics) [![npm downloads](https://img.shields.io/npm/dm/@adonis-agora/diagnostics)](https://www.npmjs.com/package/@adonis-agora/diagnostics) [![CI](https://github.com/DavideCarvalho/adonis-agora-diagnostics/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/DavideCarvalho/adonis-agora-diagnostics/actions/workflows/ci.yml) [![license](https://img.shields.io/npm/l/@adonis-agora/diagnostics)](https://www.npmjs.com/package/@adonis-agora/diagnostics)

Emit observability events over `node:diagnostics_channel` on `agora:<lib>:<event>`,
recorded by a generic Telescope watcher. Zero coupling between emitter and observer.

```sh
npm i @adonis-agora/diagnostics
node ace configure @adonis-agora/diagnostics
```

```ts
import { emit, trace, onDiagnostic } from '@adonis-agora/diagnostics'

emit('billing', 'invoice-paid', { invoiceId: 'inv_123', amount: 4200 })
const out = await trace('durable', 'step', () => runStep(), { name })
onDiagnostic('resilience', (event) => log(event))
```

`traceId` auto-fills from `@adonis-agora/context` when installed.

Pass `{ app: 'entre-textos' }` to name the tenant app an event is about
(`[A-Za-z0-9_.-]{1,64}`; an invalid value is dropped, never thrown). The process that
coordinates an action emits its event: when a control plane coordinates it, the control
plane emits with `app` set to the tenant, and the tenant does not emit a duplicate. See the
[repository README](https://github.com/DavideCarvalho/adonis-diagnostics).

## Live config reload (no redeploy)

`config/diagnostics.ts` can stay a plain `defineConfig({...})` object, or export a
`configProvider` from `@adonisjs/core` so the values come from a config server or
`@adonis-agora/config` and are resolved again on every reload:

```ts title="config/diagnostics.ts"
import { configProvider } from '@adonisjs/core'
import config from '@adonis-agora/config/services/main'
import { defineConfig, transports } from '@adonis-agora/diagnostics'

export default configProvider.create(async () =>
  defineConfig({
    otel: config.diagnostics.otel,
    default: 'redis',
    role: config.diagnostics.role ?? 'all',
    forward: config.diagnostics.forward ?? { libs: ['billing', 'durable'] },
    recent: config.diagnostics.recent ?? false,
    transports: {
      redis: transports.redis({ connection: config.diagnostics.redisConnection ?? 'main' }),
    },
  })
)
```

Wire the reload callback where the app starts (for example a preloaded `start/diagnostics.ts`):

```ts title="start/diagnostics.ts"
import config from '@adonis-agora/config/services/main'
import diagnostics from '@adonis-agora/diagnostics/services/main'

config.onChange('diagnostics.*', () => {
  void diagnostics.reload().catch((error) => {
    logger.warn({ err: error }, 'invalid diagnostics config; keeping the previous one')
  })
})
```

`diagnostics.reload()` (also `DiagnosticsProvider.reload()`, or
`diagnostics.reload(nextConfig)` with a config passed directly) re-resolves the stored source,
runs `defineConfig` and the role/transport checks, and rebuilds only the config-dependent runtime
pieces before swapping atomically. The singleton stays the same, so `diagnostics.config` and dev
tools `diagnostics_list_listeners` read the new config. If resolution, validation or the new
transport start throws, the promise rejects and the previous config, transport, recent-events
buffer and OTel bridge keep working. Overlapping reloads are serialized.

| Config field | Reload behavior |
|---|---|
| `otel` | Starts or stops the OTel bridge. |
| `default`, `transports` (the selected provider), `role`, `forward`, `nodeId` | Restarts the transport and listener dispatch; unaffected transports are reused. Changing `role` also binds/unbinds the process listener invoker. |
| `recent` | Starts, stops, or recreates the recent-events buffer (same enabled/size keeps the existing buffer and its contents). |
| `listenersPath` | Boot-only, refused with a clear error: listener discovery runs once at boot. |
| `devTools` | Boot-only, refused with a clear error: developer tools are registered once at boot. |

Custom transport providers are compared by reference; built-in `transports.*()` providers are
compared by their descriptor, so re-creating the same built-in transport in a config provider does
not restart it. `recent` defaults (enabled outside production with the dev tools hub) are
recomputed against the boot-time hub availability. In-flight events/listener calls finish on the
transport/config they started with; a changed transport starts before the old one is closed, so a
failed start leaves the previous one running.

## License

MIT © Davi Carvalho
