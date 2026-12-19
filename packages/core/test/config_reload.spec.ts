import diagnostics_channel from 'node:diagnostics_channel';
import { configProvider } from '@adonisjs/core';
import type { ApplicationService } from '@adonisjs/core/types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import DiagnosticsProvider from '../providers/diagnostics_provider.js';
import { emit } from '../src/channel.js';
import { type DiagnosticsConfig, defineConfig } from '../src/define_config.js';
import type { DevTool, DevToolCall, DevToolsHub, DevToolsLib } from '../src/dev_tools/contract.js';
import { bindListenerInvoker, getListenerInvoker } from '../src/listener_dispatch.js';
import { resetListeners } from '../src/listeners.js';
import { recentEventsBuffer } from '../src/recent.js';
import { resetRegistry } from '../src/registry.js';
import {
  findDiagnosticsService,
  getDiagnosticsService,
  resetDiagnosticsService,
} from '../src/service.js';
import diagnostics from '../src/services/main.js';
import { unsubscribeAll } from '../src/subscriber.js';
import type { TransportContext, TransportHandle } from '../src/transports/factory.js';

interface CustomTransport {
  provider: (ctx: TransportContext) => Promise<TransportHandle>;
  contexts: TransportContext[];
  stop: ReturnType<typeof vi.fn>;
  failOnStart?: boolean;
}

function customTransport(options: { delivering?: boolean } = {}): CustomTransport {
  const contexts: TransportContext[] = [];
  const stop = vi.fn();
  const transport: CustomTransport = {
    contexts,
    stop,
    provider: async (ctx) => {
      if (transport.failOnStart) throw new Error('transport failed to start');
      contexts.push(ctx);
      return options.delivering ? { deliver: vi.fn(), stop } : { stop };
    },
  };
  return transport;
}

function fakeApp(
  getConfig: () => unknown,
  opts: { hub?: DevToolsLib[]; inProduction?: boolean } = {},
) {
  const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
  const registered: DevToolsLib[] = opts.hub ?? [];
  const hub: DevToolsHub = {
    version: 1,
    register: (lib) => registered.push(lib),
    supports: () => true,
  };
  const app = {
    inProduction: opts.inProduction ?? false,
    config: {
      get: (key: string, fallback?: unknown) =>
        key === 'diagnostics' ? (getConfig() ?? fallback) : fallback,
    },
    container: {
      hasBinding: (binding: string) => binding === 'agora.devTools' && opts.hub !== undefined,
      make: async (binding: unknown) =>
        binding === 'logger' ? logger : binding === 'agora.devTools' ? hub : undefined,
    },
    makePath: (...parts: string[]) => ['/nonexistent-app-root', ...parts].join('/'),
  } as unknown as ApplicationService;
  return { app, logger, registered };
}

async function boot(
  getConfig: () => unknown,
  opts?: { hub?: DevToolsLib[]; inProduction?: boolean },
) {
  const fake = fakeApp(getConfig, opts);
  const provider = new DiagnosticsProvider(fake.app);
  await provider.boot();
  await provider.ready();
  return { ...fake, provider };
}

const baseConfig = (overrides: Partial<DiagnosticsConfig> = {}): DiagnosticsConfig =>
  defineConfig({
    otel: false,
    recent: false,
    listenersPath: false,
    ...overrides,
  });

let provider: DiagnosticsProvider | undefined;

afterEach(async () => {
  await provider?.shutdown();
  provider = undefined;
  resetDiagnosticsService();
  resetListeners();
  resetRegistry();
  unsubscribeAll();
  bindListenerInvoker(null);
});

describe('diagnostics live config reload', () => {
  it('boots from a configProvider and applies new values in place on reload()', async () => {
    const first = customTransport();
    const second = customTransport();
    let current = baseConfig({
      default: 'first',
      forward: { libs: ['billing'] },
      transports: { first: first.provider },
      recent: { size: 20 },
    });
    let resolutions = 0;
    const source = configProvider.create(async () => {
      resolutions += 1;
      return current;
    });

    const booted = await boot(() => source);
    provider = booted.provider;
    expect(resolutions).toBe(1);
    expect(diagnostics.ready).toBe(true);
    expect(diagnostics.config).toBe(current);
    const service = getDiagnosticsService();
    expect(first.contexts).toHaveLength(1);
    expect(first.contexts[0]).toMatchObject({
      forward: { libs: ['billing'] },
      role: 'all',
    });
    expect(recentEventsBuffer()?.size).toBe(20);

    current = baseConfig({
      default: 'second',
      forward: { libs: ['agent'] },
      nodeId: 'node-2',
      transports: { first: first.provider, second: second.provider },
      recent: { size: 50 },
    });
    const before = resolutions;
    const applied = await diagnostics.reload();

    expect(resolutions).toBe(before + 1);
    expect(applied).toBe(current);
    expect(diagnostics.config).toBe(current);
    expect(getDiagnosticsService()).toBe(service);
    expect(findDiagnosticsService()).toBe(service);
    expect(first.stop).toHaveBeenCalledTimes(1);
    expect(second.contexts).toHaveLength(1);
    expect(second.contexts[0]).toMatchObject({
      forward: { libs: ['agent'] },
      nodeId: 'node-2',
    });
    expect(recentEventsBuffer()?.size).toBe(50);
  });

  it('reload(nextConfig) validates/applies a direct config without changing the source, and invalid config keeps the previous one', async () => {
    const current = baseConfig();
    let resolutions = 0;
    const source = configProvider.create(async () => {
      resolutions += 1;
      return current;
    });
    const booted = await boot(() => source);
    provider = booted.provider;
    const service = getDiagnosticsService();

    const direct = baseConfig({ recent: { size: 17 } });
    const applied = await provider.reload(direct);
    expect(applied).toBe(direct);
    expect(diagnostics.config).toBe(direct);
    expect(recentEventsBuffer()?.size).toBe(17);
    expect(resolutions).toBe(1);

    await expect(provider.reload({ ...baseConfig(), role: 'nope' as never })).rejects.toThrow(
      "config.role must be 'all', 'api' or 'worker'",
    );
    await expect(provider.reload({ ...baseConfig(), recent: { size: 0 } })).rejects.toThrow(
      /recent\.size must be a positive integer/,
    );
    await expect(provider.reload(baseConfig({ role: 'api' }))).rejects.toThrow(
      /no `default` transport/,
    );
    expect(diagnostics.config).toBe(direct);
    expect(getDiagnosticsService()).toBe(service);
    expect(recentEventsBuffer()?.size).toBe(17);
  });

  it('keeps the previous transport and config when the new transport fails to start or the source rejects', async () => {
    const stable = customTransport();
    const failing = customTransport();
    failing.failOnStart = true;
    let current = baseConfig({
      default: 'stable',
      transports: { stable: stable.provider, failing: failing.provider },
    });
    let failSource = false;
    const source = configProvider.create(async () => {
      if (failSource) throw new Error('source unavailable');
      return current;
    });
    const booted = await boot(() => source);
    provider = booted.provider;
    const previous = current;

    current = baseConfig({
      default: 'failing',
      transports: { stable: stable.provider, failing: failing.provider },
    });
    await expect(provider.reload()).rejects.toThrow('transport failed to start');
    expect(diagnostics.config).toBe(previous);
    expect(stable.stop).not.toHaveBeenCalled();

    failSource = true;
    await expect(provider.reload()).rejects.toThrow('source unavailable');
    expect(diagnostics.config).toBe(previous);
    expect(stable.stop).not.toHaveBeenCalled();
  });

  it('refuses boot-only changes (listenersPath, devTools) and keeps the previous config', async () => {
    const transport = customTransport();
    let current = baseConfig({
      default: 'custom',
      transports: { custom: transport.provider },
      listenersPath: false,
      devTools: true,
    });
    const source = configProvider.create(async () => current);
    const booted = await boot(() => source);
    provider = booted.provider;
    const previous = current;

    current = baseConfig({
      default: 'custom',
      transports: { custom: transport.provider },
      listenersPath: 'app/listeners/diagnostics',
      devTools: true,
    });
    await expect(provider.reload()).rejects.toThrow(/cannot change listenersPath/);
    expect(diagnostics.config).toBe(previous);
    expect(transport.stop).not.toHaveBeenCalled();

    current = baseConfig({
      default: 'custom',
      transports: { custom: transport.provider },
      listenersPath: false,
      devTools: false,
    });
    await expect(provider.reload()).rejects.toThrow(/cannot toggle devTools/);
    expect(diagnostics.config).toBe(previous);
    expect(transport.stop).not.toHaveBeenCalled();
  });

  it('plain defineConfig works unchanged and reload() re-resolves the stored source', async () => {
    let current = defineConfig({ otel: false, recent: false, listenersPath: false });
    const booted = await boot(() => current);
    provider = booted.provider;
    expect(diagnostics.config).toBe(current);
    expect(recentEventsBuffer()).toBeNull();

    current = defineConfig({ otel: false, recent: { size: 33 }, listenersPath: false });
    await provider.reload();
    expect(diagnostics.config).toBe(current);
    expect(recentEventsBuffer()?.size).toBe(33);
  });

  it('only rebuilds the transport when its config changed; unrelated reloads keep it running', async () => {
    const transport = customTransport();
    let current = baseConfig({
      default: 'custom',
      transports: { custom: transport.provider },
      forward: { libs: ['billing'] },
    });
    const source = configProvider.create(async () => current);
    const booted = await boot(() => source);
    provider = booted.provider;
    expect(transport.contexts).toHaveLength(1);

    // Recent-only change: transport stays untouched.
    current = baseConfig({
      default: 'custom',
      transports: { custom: transport.provider },
      forward: { libs: ['billing'] },
      recent: { size: 12 },
    });
    await provider.reload();
    expect(transport.stop).not.toHaveBeenCalled();
    expect(transport.contexts).toHaveLength(1);

    // Changing an unselected transport does not restart the selected one.
    const other = customTransport();
    current = baseConfig({
      default: 'custom',
      transports: { custom: transport.provider, other: other.provider },
      forward: { libs: ['billing'] },
      recent: { size: 12 },
    });
    await provider.reload();
    expect(transport.stop).not.toHaveBeenCalled();
    expect(transport.contexts).toHaveLength(1);

    // Changing role rebuilds the transport and aligns the invoker binding.
    current = baseConfig({
      default: 'custom',
      transports: { custom: transport.provider },
      forward: { libs: ['billing'] },
      recent: { size: 12 },
      role: 'api',
    });
    await provider.reload();
    expect(transport.stop).toHaveBeenCalledTimes(1);
    expect(transport.contexts).toHaveLength(2);
    expect(transport.contexts[1]).toMatchObject({ role: 'api' });
    expect(getListenerInvoker()).toBeNull();
  });

  it('starts/stops the OTel bridge and recent buffer live', async () => {
    let current = baseConfig({ otel: false, recent: false });
    const source = configProvider.create(async () => current);
    const booted = await boot(() => source);
    provider = booted.provider;
    emit('reloadprobe', 'ping', { n: 1 });
    const channel = diagnostics_channel.channel('agora:reloadprobe:ping');
    expect(channel.hasSubscribers).toBe(false);

    current = baseConfig({ otel: true, recent: false });
    await provider.reload();
    expect(channel.hasSubscribers).toBe(true);

    current = baseConfig({ otel: false, recent: false });
    await provider.reload();
    expect(channel.hasSubscribers).toBe(false);

    current = baseConfig({ otel: false, recent: { size: 8 } });
    await provider.reload();
    expect(recentEventsBuffer()?.size).toBe(8);

    const buffer = recentEventsBuffer();
    current = baseConfig({ otel: false, recent: { size: 8 } });
    await provider.reload();
    expect(recentEventsBuffer()).toBe(buffer);

    current = baseConfig({ otel: false, recent: false });
    await provider.reload();
    expect(recentEventsBuffer()).toBeNull();
  });

  it('configProvider works for dev tools (the registered tools read the current config)', async () => {
    const a = customTransport();
    const b = customTransport();
    let current = baseConfig({
      default: 'a',
      transports: { a: a.provider },
      recent: false,
    });
    const source = configProvider.create(async () => current);
    const registered: DevToolsLib[] = [];
    const booted = await boot(() => source, { hub: registered });
    provider = booted.provider;
    expect(registered.map((lib) => lib.lib)).toEqual(['diagnostics']);

    current = baseConfig({
      default: 'b',
      transports: { b: b.provider },
      role: 'worker',
      recent: false,
    });
    await provider.reload();
    const tools = registered[0]?.tools ?? [];
    const listListeners = tools.find(
      (tool) => tool.name === 'diagnostics_list_listeners',
    ) as DevTool;
    const call: DevToolCall = {
      ctx: {},
      caller: { id: 'test', via: 'open' },
      limits: { maxRows: 100, maxBytes: 48_000 },
    };
    const out = (await listListeners.run({}, call)) as { transport: unknown };
    expect(out.transport).toEqual({ name: 'b', kind: 'custom', role: 'worker' });
  });
});
