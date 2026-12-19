import { configProvider } from '@adonisjs/core';
import type { ApplicationService } from '@adonisjs/core/types';
import type { DiagnosticsConfig } from './define_config.js';

/**
 * Resolve one `config/diagnostics.ts` entry: a plain config object, or a `configProvider` created
 * with `configProvider.create(async (app) => ...)` from `@adonisjs/core` (so a config server or
 * `@adonis-agora/config` can feed it). The raw value is returned unchanged when it is a plain
 * object; validation is the caller's job.
 */
export async function resolveConfigSource(
  app: ApplicationService,
  raw: unknown,
): Promise<DiagnosticsConfig> {
  const resolved = await configProvider.resolve<DiagnosticsConfig>(app, raw);
  return (resolved ?? raw ?? {}) as DiagnosticsConfig;
}
