/** Keep in sync with this package's `version` in package.json. */
export const VERSION = '1.1.1';

// Re-export the configure hook from the package root so `node ace configure` finds it
export { configure } from '../configure.js';
export {
  type CapabilityOf,
  type CapabilityRegistry,
  capability,
} from './capability.js';
export {
  CHANNEL_PREFIX,
  channelName,
  EMIT_SLOT,
  emit,
  getChannel,
  SCHEMA_VERSION,
} from './channel.js';
export { claimDiagnostics, isDiagnosticClaimed } from './claims.js';
export { assertCapabilityNaming } from './conformance.js';
export {
  CONTEXT_ACCESSOR,
  type ContextAccessor,
  type ContextStore,
  getContextAccessor,
  resolveTraceId,
  setContextAccessor,
  type UserRef,
} from './context_accessor.js';
export {
  type DiagnosticsConfig,
  type DiagnosticsRole,
  type DurableTransportConfig,
  defineConfig,
  type QueueTransportConfig,
  type RedisTransportConfig,
  type TransportContext,
  type TransportHandle,
  type TransportProvider,
  transports,
} from './define_config.js';
export type {
  DeliveredEvent,
  DeliveryTransportContext,
  ListenerDelivery,
  ListenerDeliveryTransport,
  ListenerInvoker,
} from './delivery.js';
export { UnknownListenerError } from './listener_dispatch.js';
export {
  type DiagnosticEventOf,
  type LazyListener,
  type ListenerClass,
  type ListenerEventMatcher,
  type ListenerMethodDecorator,
  type ListenerOptions,
  type ListenerRef,
  OnDiagnostic,
  type RegisteredListener,
  registeredListeners,
} from './listeners.js';
export {
  DEFAULT_RECENT_SIZE,
  type RecentEvent,
  type RecentEventsFilter,
  recentEvents,
} from './recent.js';
export {
  onChannelRegistered,
  registerChannel,
  registeredChannels,
  resetRegistry,
} from './registry.js';
export {
  type ChannelRef,
  type ChannelSelection,
  type ChannelSelector,
  createChannelSelector,
  parseChannelName,
} from './relay.js';
export {
  DiagnosticsService,
  type DiagnosticsServiceHooks,
  findDiagnosticsService,
  getDiagnosticsService,
  resetDiagnosticsService,
} from './service.js';
export {
  type DiagnosticHandler,
  type OnDiagnosticOptions,
  onDiagnostic,
  unsubscribeAll,
} from './subscriber.js';
export {
  SPAN_SCHEMA_VERSION,
  TRACE_SLOT,
  type TraceChannelNames,
  type TracingChannel,
  trace,
  traceChannelNames,
  tracingChannel,
} from './trace.js';
export {
  type RedisRelayAuthMode,
  type TransportInfo,
  type TransportKind,
  transportInfo,
} from './transports/factory.js';
export {
  bindRelayReEmitter,
  createDiagnosticsQueueRelay,
  type DiagnosticsEventEnvelope,
  type DiagnosticsEventJobLike,
  type DiagnosticsEventJobPayload,
  type DiagnosticsQueueRelayOptions,
  getActiveReEmitter,
  QUEUE_JOB_REJECTED,
  type RelayReEmitter,
} from './transports/queue.js';
export {
  createQueueJobAuth,
  DEFAULT_MAX_JOB_AGE_MS,
  type DiagnosticsJobKind,
  type QueueJobAuth,
  type QueueJobAuthOptions,
  type SealedJobPayload,
} from './transports/queue_auth.js';
export {
  createDiagnosticsRedisRelay,
  type DiagnosticsRedisRelayOptions,
  RELAY_CRYPTO_KEY,
  RELAY_REJECTED,
  type RedisLike,
  type RelayAuthOptions,
  type RelayCipher,
  type RelayCipherSource,
  type RelayCryptoOptions,
  type RelaySecret,
} from './transports/redis.js';
export type {
  ChannelRegistry,
  DiagnosticEvent,
  EmitOptions,
  EventOf,
  LibOf,
  PayloadOf,
  SpanEvent,
  SpanPhase,
  TraceOptions,
} from './types.js';
