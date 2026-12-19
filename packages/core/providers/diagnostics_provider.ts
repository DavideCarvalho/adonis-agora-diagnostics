import { randomUUID } from 'node:crypto';
import type { ApplicationService } from '@adonisjs/core/types';
import { resolveConfigSource } from '../src/config_source.js';
import { type DiagnosticsConfig, defineConfig } from '../src/define_config.js';
import { DEV_TOOLS_BINDING } from '../src/dev_tools/contract.js';
import { registerDiagnosticsDevTools } from '../src/dev_tools/tools.js';
import { registerDoctorChecks } from '../src/doctor/agora_doctor.js';
import { diagnosticsDoctorChecks } from '../src/doctor/checks.js';
import { discoverListeners } from '../src/listener_discovery.js';
import {
  bindListenerInvoker,
  createListenerInvoker,
  startListenerDispatch,
} from '../src/listener_dispatch.js';
import { DEFAULT_LISTENERS_PATH } from '../src/listener_paths.js';
import { loadListeners, registeredListeners } from '../src/listeners.js';
import {
  DEFAULT_RECENT_SIZE,
  recentEventsBuffer,
  startRecentEvents,
  stopRecentEvents,
} from '../src/recent.js';
import { assertRoleHasTransport, type DiagnosticsRole, resolveRole } from '../src/role.js';
import {
  DiagnosticsService,
  resetDiagnosticsService,
  setDiagnosticsService,
} from '../src/service.js';
import { unsubscribeAll } from '../src/subscriber.js';
import type { TransportHandle } from '../src/transports/factory.js';
import { transportInfo } from '../src/transports/factory.js';

export { DEFAULT_LISTENERS_PATH } from '../src/listener_paths.js';

/** Stable JSON-ish rendering for comparing plain config values (forward selection). */
function stableKey(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (Array.isArray(value)) return `[${value.map(stableKey).join(',')}]`;
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableKey(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

/** Whether two configured transports produce the same relay (built-ins by descriptor, custom by ref). */
function sameTransportProvider(previous: unknown, next: unknown): boolean {
  if (previous === next) return true;
  const a = transportInfo(previous);
  const b = transportInfo(next);
  if (a === undefined || b === undefined) return false;
  return a.kind === b.kind && stableKey(a.options) === stableKey(b.options);
}

/** Stop a transport handle without letting teardown failures escape. */
async function stopTransport(handle: TransportHandle | null | undefined): Promise<void> {
  try {
    await handle?.stop?.();
  } catch {
    // best-effort teardown
  }
}

interface DiagnosticsLogger {
  error(message: unknown, context?: unknown): void;
  warn(message: unknown, context?: unknown): void;
}

interface RecentPlan {
  enabled: boolean;
  size: number;
}

/**
 * Wires `@adonis-agora/diagnostics` into the AdonisJS application.
 *
 * 1. **OpenTelemetry auto-bridge** (boot) — when `@opentelemetry/api` is resolvable, load the OTel
 *    bridge and start it. Opt out with `otel: false` in `config/diagnostics.ts`.
 * 2. **Listeners** (ready, after preload files ran) — discover `@OnDiagnostic` classes in the
 *    listeners directory, resolve the lazy `[() => import(...), 'method']` references registered in
 *    preloads, and subscribe them to the bus.
 * 3. **Transport** (ready) — start the transport named by `config.default`. A delivering transport
 *    (`queue`, `durable`) takes over listener execution; otherwise listeners run in-process.
 *    `config.role: 'api'` forwards and delivers but never consumes: no relay subscription, no
 *    re-emitter, no process invoker, and listeners never run here.
 * 4. **Dev tools** (boot) — register the diagnostics tools on `@adonis-agora/agent`'s dev MCP
 *    endpoint when it is installed, and start the recent-events buffer (see `recent`).
 *    It also registers the diagnostics `agora:doctor` checks.
 * 5. **Lifecycle** (shutdown) — stop the transport and every subscription.
 *
 * `config/diagnostics.ts` may export a plain `defineConfig({...})` object or a `configProvider`
 * from `@adonisjs/core`. `reload()` (also exposed by `@adonis-agora/diagnostics/services/main`)
 * re-resolves that source and rebuilds only the config-dependent runtime pieces in place.
 *
 * The trace-id auto-fill is wired from the other side: `@adonis-agora/context`'s provider
 * soft-detects this package at boot and registers its accessor via `setContextAccessor`.
 */
export default class DiagnosticsProvider {
  #stopOtel: (() => void) | null = null;
  #transport: TransportHandle | null = null;
  #stopDispatch: (() => void) | null = null;
  #unbindInvoker: (() => void) | null = null;
  #invoke: ReturnType<typeof createListenerInvoker> | undefined;
  #logger: DiagnosticsLogger | undefined;
  /** Whether the dev-tools hub was available at boot (drives the default recent-buffer state). */
  #hub = false;
  /** The resolved config currently applied. */
  #config: DiagnosticsConfig | undefined;
  /** The raw `config/diagnostics.ts` entry (plain config or configProvider). */
  #rawConfig: unknown;
  #rawConfigCaptured = false;
  /** Node id generated once per process when `config.nodeId` is omitted. */
  #generatedNodeId: string | undefined;
  #service: DiagnosticsService | undefined;
  #booted = false;
  #ready = false;
  /** Serializes overlapping reloads so an older one cannot replace a newer one. */
  #reloadQueue: Promise<unknown> = Promise.resolve();

  constructor(protected app: ApplicationService) {}

  async boot() {
    const config = await this.#resolveConfig();
    this.#config = config;
    await registerDoctorChecks(this.app.container as never, diagnosticsDoctorChecks());
    const container = this.app.container as { hasBinding?: (binding: string) => boolean };
    this.#hub =
      config.devTools !== false &&
      typeof container.hasBinding === 'function' &&
      container.hasBinding(DEV_TOOLS_BINDING);
    const service = new DiagnosticsService(config, { reload: (next) => this.reload(next) });
    this.#service = service;
    setDiagnosticsService(service);
    await this.#bootDevTools(config);
    if (config.otel !== false) await this.#startOtel();
    this.#booted = true;
  }

  /**
   * The raw `config/diagnostics.ts` export as currently loaded (plain object or `configProvider`).
   * Stored at first access and re-read from AdonisJS config on later reloads when available.
   */
  #rawConfigSource(): unknown {
    if (!this.#rawConfigCaptured) {
      this.#rawConfig = this.app.config.get<unknown>('diagnostics', {}) ?? {};
      this.#rawConfigCaptured = true;
    }
    const current = this.app.config.get<unknown>('diagnostics', this.#rawConfig);
    return current === undefined ? this.#rawConfig : current;
  }

  /** Resolve the source (plain object or configProvider), run defineConfig and library checks. */
  async #resolveConfig(input?: DiagnosticsConfig): Promise<DiagnosticsConfig> {
    const source = input !== undefined ? input : this.#rawConfigSource();
    const resolved = await resolveConfigSource(this.app, source);
    const config = defineConfig(resolved);
    const role = resolveRole(config);
    assertRoleHasTransport(role, config.default);
    if (config.default && !config.transports?.[config.default]) {
      throw new Error(
        `@adonis-agora/diagnostics: config.default is "${config.default}", but config.transports.${config.default} is not defined`,
      );
    }
    return config;
  }

  async #startOtel(): Promise<void> {
    // Dynamic so the @opentelemetry/api-importing bridge never loads without an
    // OTel SDK present — keeping emit/trace OTel-free by default. Only the IMPORT
    // is allowed to fail (module-not-found = OTel absent); a real bug inside
    // start() must surface, not be silently swallowed as "OTel not installed".
    let otel: typeof import('../src/otel/index.js');
    try {
      otel = await import('../src/otel/index.js');
    } catch {
      return;
    }
    otel.start();
    this.#stopOtel = otel.stop;
  }

  /** Start/stop the OTel bridge when `otel` changed. */
  async #syncOtel(previous: DiagnosticsConfig, next: DiagnosticsConfig): Promise<void> {
    const wasEnabled = previous.otel !== false;
    const enabled = next.otel !== false;
    if (wasEnabled === enabled) return;
    if (!enabled) {
      const stop = this.#stopOtel;
      this.#stopOtel = null;
      stop?.();
      return;
    }
    await this.#startOtel();
  }

  /** Desired recent-events buffer state for `config`. */
  #recentPlan(config: DiagnosticsConfig): RecentPlan {
    const recent = config.recent;
    if (recent === false) return { enabled: false, size: DEFAULT_RECENT_SIZE };
    if (recent === true) return { enabled: true, size: DEFAULT_RECENT_SIZE };
    if (typeof recent === 'object' && recent !== null) {
      return { enabled: true, size: recent.size ?? DEFAULT_RECENT_SIZE };
    }
    return {
      enabled: config.devTools !== false && this.#hub && !this.app.inProduction,
      size: DEFAULT_RECENT_SIZE,
    };
  }

  /** Apply a recent-buffer plan, keeping the running buffer when enabled/size did not change. */
  #applyRecent(plan: RecentPlan): void {
    if (!plan.enabled) {
      if (recentEventsBuffer() !== null) stopRecentEvents();
      return;
    }
    const current = recentEventsBuffer();
    if (current?.started && current.size === plan.size) return;
    startRecentEvents(plan.size);
  }

  /**
   * Start the recent-events buffer (on outside production with the dev tools hub, or as `recent`
   * says) and register the dev tools.
   */
  async #bootDevTools(config: DiagnosticsConfig) {
    this.#applyRecent(this.#recentPlan(config));
    if (!this.#hub) return;
    const outcome = await registerDiagnosticsDevTools(this.app.container as never, {
      config: () => this.#config ?? {},
    });
    if (outcome === 'unsupported' || outcome === 'failed') {
      const logger = (await this.app.container.make('logger').catch(() => undefined)) as
        | { debug(msg: string): void }
        | undefined;
      logger?.debug(
        outcome === 'unsupported'
          ? '[@adonis-agora/diagnostics] dev tools not registered: the installed @adonis-agora/agent cannot gate libs without a console (needs devTools.authorize support)'
          : '[@adonis-agora/diagnostics] dev tools could not be registered',
      );
    }
  }

  /** Node id for a transport start: explicit config wins; otherwise one generated per process. */
  #nodeIdFor(config: DiagnosticsConfig): string {
    if (config.nodeId !== undefined) return config.nodeId;
    this.#generatedNodeId ??= randomUUID();
    return this.#generatedNodeId;
  }

  /** Start the configured default transport for `config`, or return null when local-only. */
  async #startTransport(
    config: DiagnosticsConfig,
    role: DiagnosticsRole,
    invoke: ReturnType<typeof createListenerInvoker>,
  ): Promise<TransportHandle | null> {
    const name = config.default;
    if (!name) return null;
    const provider = config.transports?.[name];
    if (!provider) {
      throw new Error(
        `@adonis-agora/diagnostics: config.default is "${name}", but config.transports.${name} is not defined`,
      );
    }
    const listeners = registeredListeners();
    const started = await provider({
      app: this.app,
      forward: config.forward ?? {},
      role,
      nodeId: this.#nodeIdFor(config),
      listeners: { libs: [...new Set(listeners.map((listener) => listener.lib))] },
      listenerIds: listeners.map((listener) => listener.id),
      invoke,
    });
    return typeof started === 'function' ? { stop: started } : started;
  }

  /** Subscribe listeners for `config`, or skip dispatch for a non-delivering `api` process. */
  #startDispatch(
    role: DiagnosticsRole,
    transport: TransportHandle | null,
    invoke: ReturnType<typeof createListenerInvoker>,
  ): (() => void) | null {
    const deliver = transport?.deliver?.bind(transport);
    // Without a delivering transport, listeners run in the process that sees the event. An 'api'
    // process never runs them: a 'worker' (or 'all') process receives the event and runs them.
    if (role === 'api' && !deliver) return null;
    const logger = this.#logger;
    return startListenerDispatch({
      invoke,
      deliver,
      onListenerError: (error, listenerId, envelope) =>
        logger?.error(
          { err: error, listenerId, lib: envelope.lib, event: envelope.event, id: envelope.id },
          'diagnostics listener failed',
        ),
      onDeliveryError: (error, deliveries) =>
        logger?.error(
          { err: error, deliveries: deliveries.length },
          'failed to hand diagnostics events to the transport',
        ),
    });
  }

  /** Whether the transport-dispatch runtime must be rebuilt for `next`. */
  #transportChanged(previous: DiagnosticsConfig, next: DiagnosticsConfig): boolean {
    if (!previous.default && !next.default) return false;
    if (previous.default !== next.default) return true;
    if (resolveRole(previous) !== resolveRole(next)) return true;
    if ((previous.nodeId ?? null) !== (next.nodeId ?? null)) return true;
    if (stableKey(previous.forward ?? {}) !== stableKey(next.forward ?? {})) return true;
    const previousProvider = previous.default ? previous.transports?.[previous.default] : undefined;
    const nextProvider = next.default ? next.transports?.[next.default] : undefined;
    return !sameTransportProvider(previousProvider, nextProvider);
  }

  /** Structural changes that cannot be applied without a process restart. */
  #assertReloadable(previous: DiagnosticsConfig, next: DiagnosticsConfig): void {
    const previousListenersPath = previous.listenersPath ?? DEFAULT_LISTENERS_PATH;
    const nextListenersPath = next.listenersPath ?? DEFAULT_LISTENERS_PATH;
    if (previousListenersPath !== nextListenersPath) {
      throw new Error(
        `[@adonis-agora/diagnostics] reload() cannot change listenersPath from ${JSON.stringify(previousListenersPath)} to ${JSON.stringify(nextListenersPath)} without a restart: listener discovery runs at boot. Keeping the previous config.`,
      );
    }
    if ((previous.devTools !== false) !== (next.devTools !== false)) {
      throw new Error(
        '[@adonis-agora/diagnostics] reload() cannot toggle devTools without a restart: developer tools are registered at boot. Keeping the previous config.',
      );
    }
  }

  /**
   * Live config reload without a redeploy. With no argument, re-resolves the stored
   * `config/diagnostics.ts` source (a plain config object or a `configProvider` from
   * `@adonisjs/core`); pass a config to validate and apply it directly.
   *
   * Validation and any rebuilt transport run before anything is swapped; on failure the promise
   * rejects and the previous config, transport, recent-events buffer and OTel bridge keep working.
   * The service singleton (`@adonis-agora/diagnostics/services/main`) stays the same instance.
   *
   * Reloadable: `otel`, `default`/`transports` (selected transport), `role`, `forward`, `nodeId`
   * and `recent`. Boot-only, refused with a clear error: `listenersPath` and `devTools`.
   */
  reload(nextConfig?: DiagnosticsConfig): Promise<DiagnosticsConfig> {
    const run = this.#reloadQueue.then(
      () => this.#performReload(nextConfig),
      () => this.#performReload(nextConfig),
    );
    this.#reloadQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #performReload(nextInput?: DiagnosticsConfig): Promise<DiagnosticsConfig> {
    if (!this.#booted || !this.#config) {
      throw new Error(
        '[@adonis-agora/diagnostics] reload() is only available after DiagnosticsProvider.boot()',
      );
    }
    const previous = this.#config;
    const next = await this.#resolveConfig(nextInput);
    this.#assertReloadable(previous, next);

    const otelChanged = (previous.otel !== false) !== (next.otel !== false);
    const previousRecent = this.#recentPlan(previous);
    const nextRecent = this.#recentPlan(next);
    const recentChanged =
      previousRecent.enabled !== nextRecent.enabled ||
      (nextRecent.enabled && previousRecent.size !== nextRecent.size);
    const transportChanged = this.#ready && this.#transportChanged(previous, next);

    // Build the replacement transport first: if the provider throws, the old one was never stopped.
    let preparedTransport: TransportHandle | null | undefined;
    if (transportChanged && this.#invoke) {
      preparedTransport = await this.#startTransport(next, resolveRole(next), this.#invoke);
    }

    try {
      if (otelChanged) await this.#syncOtel(previous, next);
      if (recentChanged) this.#applyRecent(nextRecent);
    } catch (error) {
      if (transportChanged) await stopTransport(preparedTransport);
      throw error;
    }

    if (transportChanged && this.#invoke) {
      const role = resolveRole(next);
      if (role === 'api') {
        this.#unbindInvoker?.();
        this.#unbindInvoker = null;
      } else if (!this.#unbindInvoker) {
        this.#unbindInvoker = bindListenerInvoker(this.#invoke);
      }

      const oldTransport = this.#transport;
      const oldStopDispatch = this.#stopDispatch;
      this.#stopDispatch = null;
      oldStopDispatch?.();
      this.#transport = preparedTransport ?? null;
      this.#stopDispatch = this.#startDispatch(role, this.#transport, this.#invoke);
      await stopTransport(oldTransport);
    }

    this.#config = next;
    this.#service?.applyConfig(next);
    return next;
  }

  async ready() {
    if (!this.#config) {
      this.#config = await this.#resolveConfig();
    }
    const config = this.#config;
    const role = resolveRole(config);
    assertRoleHasTransport(role, config.default);
    const logger = await this.app.container.make('logger');
    this.#logger = logger as DiagnosticsLogger;

    const listenersPath = config.listenersPath ?? DEFAULT_LISTENERS_PATH;
    if (listenersPath !== false) {
      await discoverListeners(this.app.makePath(), this.app.makePath(listenersPath), (message) =>
        logger.warn(`@adonis-agora/diagnostics: ${message}`),
      );
    }
    await loadListeners((error) =>
      logger.error({ err: error }, 'failed to load a diagnostics listener'),
    );

    const invoke = createListenerInvoker((target) =>
      this.app.container.make(target as unknown as new () => object),
    );
    this.#invoke = invoke;
    // The process invoker is what a queue worker runs listener jobs with. An 'api' process never
    // runs one, so it publishes none (a delivering transport still gets `invoke` in its context).
    if (role !== 'api') this.#unbindInvoker = bindListenerInvoker(invoke);

    this.#transport = await this.#startTransport(config, role, invoke);
    this.#stopDispatch = this.#startDispatch(role, this.#transport, invoke);
    this.#ready = true;
  }

  async shutdown() {
    this.#ready = false;
    this.#stopDispatch?.();
    this.#stopDispatch = null;
    const transport = this.#transport;
    this.#transport = null;
    await stopTransport(transport);
    this.#unbindInvoker?.();
    this.#unbindInvoker = null;
    this.#stopOtel?.();
    this.#stopOtel = null;
    stopRecentEvents();
    unsubscribeAll();
    this.#invoke = undefined;
    this.#logger = undefined;
    this.#booted = false;
    if (this.#service) {
      this.#service = undefined;
      resetDiagnosticsService();
    }
  }
}
