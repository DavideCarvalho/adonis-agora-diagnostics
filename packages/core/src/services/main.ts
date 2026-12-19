import type { DiagnosticsConfig } from '../define_config.js';
import { findDiagnosticsService, getDiagnosticsService } from '../service.js';

/**
 * The diagnostics runtime singleton, ready to use:
 *
 * ```ts
 * import diagnostics from '@adonis-agora/diagnostics/services/main'
 *
 * diagnostics.config // the config currently applied
 * await diagnostics.reload() // re-resolve config/diagnostics.ts live
 * ```
 *
 * Importing this module is safe before boot; calls answer from the singleton bound by
 * `DiagnosticsProvider`.
 */
const diagnostics = {
  /** Whether the provider has booted in this process. */
  get ready(): boolean {
    return findDiagnosticsService() !== undefined;
  },

  /** The config currently applied (updated in place after a successful reload). */
  get config(): DiagnosticsConfig {
    return getDiagnosticsService().config;
  },

  /**
   * Reload the diagnostics config live: without an argument re-resolves `config/diagnostics.ts`
   * (a plain object or a `configProvider`); pass a config to validate and apply it directly. On
   * failure the previous config keeps working.
   */
  reload(nextConfig?: DiagnosticsConfig): Promise<DiagnosticsConfig> {
    return getDiagnosticsService().reload(nextConfig);
  },
};

export default diagnostics;
