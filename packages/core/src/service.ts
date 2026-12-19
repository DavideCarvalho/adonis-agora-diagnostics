import { capability } from './capability.js';
import type { DiagnosticsConfig } from './define_config.js';

/** Provider-supplied hooks used by {@link DiagnosticsService.reload}. */
export interface DiagnosticsServiceHooks {
  reload(nextConfig?: DiagnosticsConfig): Promise<DiagnosticsConfig>;
}

/**
 * The diagnostics runtime singleton: the resolved config this process serves and the live reload
 * entry point (`reload(nextConfig?)`). Built once by DiagnosticsProvider at boot and kept across
 * reloads, so code holding it sees the new config.
 */
export class DiagnosticsService {
  #config: DiagnosticsConfig;
  #hooks: DiagnosticsServiceHooks;

  constructor(config: DiagnosticsConfig, hooks: DiagnosticsServiceHooks) {
    this.#config = config;
    this.#hooks = hooks;
  }

  /** The config currently applied (updated in place after a successful reload). */
  get config(): DiagnosticsConfig {
    return this.#config;
  }

  /**
   * Reload the diagnostics config live. Without an argument, the stored source
   * (`config/diagnostics.ts` as a plain object or a `configProvider`) is resolved again; pass a
   * config to validate and apply it directly. Invalid configs throw and the previous one keeps
   * working.
   */
  reload(nextConfig?: DiagnosticsConfig): Promise<DiagnosticsConfig> {
    return this.#hooks.reload(nextConfig);
  }

  /** @internal Called by the provider after a successful reload. */
  applyConfig(config: DiagnosticsConfig): void {
    this.#config = config;
  }
}

const SERVICE_SLOT = capability('diagnostics', 'service');

type Holder = { [SERVICE_SLOT]?: DiagnosticsService | undefined };

/** Set the booted runtime singleton (the provider calls this at boot). */
export function setDiagnosticsService(service: DiagnosticsService): void {
  (globalThis as Holder)[SERVICE_SLOT] = service;
}

/** The booted runtime singleton; throws before the provider has booted. */
export function getDiagnosticsService(): DiagnosticsService {
  const service = (globalThis as Holder)[SERVICE_SLOT];
  if (!service) {
    throw new Error(
      '[@adonis-agora/diagnostics] diagnostics is not ready yet. Register "@adonis-agora/diagnostics/diagnostics_provider" in adonisrc.ts and let the app boot.',
    );
  }
  return service;
}

/** The runtime singleton if the provider booted in this process, otherwise undefined. */
export function findDiagnosticsService(): DiagnosticsService | undefined {
  return (globalThis as Holder)[SERVICE_SLOT];
}

/** Forget the runtime singleton (tests). */
export function resetDiagnosticsService(): void {
  delete (globalThis as Holder)[SERVICE_SLOT];
}
