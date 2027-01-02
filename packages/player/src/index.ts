/**
 * @openmoq/player — Convenience facade for MOQT playback.
 *
 * Wires together the sans-I/O core packages (@openmoq/transport,
 * @openmoq/webtransport, @openmoq/msf, @openmoq/loc, @openmoq/playback)
 * into a simple load()/play()/pause()/destroy() API.
 *
 * @see draft-ietf-moq-transport-16 §3 (Session)
 * @see draft-ietf-moq-msf-00 §5 (Catalog)
 * @see draft-ietf-moq-loc-01 §2 (LOC container)
 * @module
 */

// ─── Player ──────────────────────────────────────────────────────────

export { MoqtPlayer } from './player.js';
export type { SubscribeIntent, QualitySwitchIntent, SubscriptionStatus, VideoTrackInfo, VideoViewInfo, AudioTrackInfo, ProgramInfo } from './player.js';

// ─── Capability Detection ─────────────────────────────────────────────

export { checkSupport } from './support.js';
export { invalidGoawayUriReason, webTransportUri } from './player-connect.js';
export type { SupportReport } from './support.js';

// ─── Events ──────────────────────────────────────────────────────────

export type {
  PlayerEventMap,
  PlayerEvent,
  SessionConnectingEvent,
  SessionEstablishedEvent,
  SessionGoawayEvent,
  RequestGoawayEvent,
  SessionClosedEvent,
  SessionReconnectingEvent,
  SessionAnalyticsEvent,
  SessionErrorEvent,
  PlayerErrorEvent,
  CatalogRawEvent,
  CatalogReceivedEvent,
  CatalogUpdatedEvent,
  TrackSubscribedEvent,
  TrackUnsubscribedEvent,
  MediaObjectEvent,
  GapDetectedEvent,
  SkipForwardEvent,
  TimelineJumpEvent,
  SyncDriftEvent,
  SyncSkewEvent,
  KeyframeWaitingEvent,
  TrackEndedEvent,
  RecoveryActionEvent,
  PlayerRecoveryAction,
  FirstFrameEvent,
  StallEvent,
  GapJumpEvent,
  QualitySwitchedEvent,
  ViewChangedEvent,
  AudioTrackChangedEvent,
  AudioTrackSwitchFailedEvent,
  ProgramChangedEvent,
  CatchUpChangedEvent,
  StateChangedEvent,
  NamespaceState,
  NamespaceStateEvent,
} from './events.js';
export type { BootstrapPhase } from './catalog-bootstrap.js';

// ─── Errors ──────────────────────────────────────────────────────────

export { PlayerErrorCode, createPlayerError } from './errors.js';
export type {
  ErrorSeverity,
  ErrorSource,
  PlayerError,
  PlayerErrorCodeValue,
} from './errors.js';

// ─── Logger ──────────────────────────────────────────────────────────

export { ConsoleLogger, NULL_LOGGER, LOG_LEVELS, createLogger } from './logger.js';
export type { LogLevel, LoggerLike } from './logger.js';

// ─── Emitter ─────────────────────────────────────────────────────────

/** @experimental Advanced API — may change between minor versions. */
export { TypedEmitter } from './emitter.js';

// ─── Hooks ───────────────────────────────────────────────────────────

/** @experimental Advanced API — may change between minor versions. */
export { HookChain } from './hooks.js';
/** @experimental Advanced API — may change between minor versions. */
export type { HookFn } from './hooks.js';

// ─── State ───────────────────────────────────────────────────────────

export { PlayerState, PlayerStateMachine } from './state.js';
export type { PlayerStateValue } from './state.js';

// ─── Config ──────────────────────────────────────────────────────────

export type { MoqtPlayerConfig } from './config.js';
export type { PlayerAuthorization } from './config.js';
/** @experimental Prototype of draft-marzot-moq-analytics — may change between minor versions. */
export type { AnalyticsReporterConfig, TransportConnectHint } from './config.js';
export { catToken, AuthorizationError } from '@openmoq/webtransport';
export type { AuthorizationToken, AuthorizationContext, AuthorizationProvider, AuthorizationOperation } from '@openmoq/webtransport';
export {
  DEFAULT_GAP_TIMEOUT_MS,
  DEFAULT_DRIFT_THRESHOLD_MS,
  DEFAULT_MAX_BUFFER_DEPTH,
  DEFAULT_DELIVERY_TIMEOUT_MS,
  DEFAULT_PLAYER_CONFIG,
  validateConfig,
} from './config.js';
export type {
  KnownTrackConfig,
  ConnectionConfig,
  PlayerCompat,
  PlaybackTuningConfig,
  LatencyConfig,
  QualityConfig,
  RecoveryConfig,
  AudioSpecificConfig,
  ClockConfig,
  FactoryConfig,
  TransformConfig,
  DebugConfig,
} from './config.js';

// ─── Interfaces ──────────────────────────────────────────────────────

export type {
  VideoDecoderLike,
  AudioDecoderLike,
  VideoRendererLike,
  VideoPresentation,
  AudioOutputLike,
  MediaSourceLike,
} from './interfaces.js';

// ─── Command Dispatcher ──────────────────────────────────────────────

/** @experimental Advanced API — may change between minor versions. */
export { CommandDispatcher } from './command-dispatcher.js';
/** @experimental Advanced API — may change between minor versions. */
export type { CommandDispatcherOptions } from './command-dispatcher.js';

// ─── Stats ────────────────────────────────────────────────────────────

/** @experimental Advanced API — may change between minor versions. */
export { StatsAccumulator } from './stats.js';
export type { PlayerStats, TTFFBreakdown } from './stats.js';

// ─── Latency policy ──────────────────────────────────────────────────

export { LatencyPolicy, SMOOTH_CEILING_MS, SMOOTH_FLOOR_MS, SMOOTH_STARTUP_GRACE_US } from './latency-policy.js';
export type { LatencyMode, LatencyPolicyOptions, LatencyStats } from './latency-policy.js';

// ─── Internal managers (exported for advanced use / testing) ─────────

/** @experimental Advanced API — may change between minor versions. */
export { CatalogManager } from './catalog-manager.js';
/** @experimental Advanced API — may change between minor versions. */
export { QualityController } from './quality-controller.js';
/** @experimental Advanced API — may change between minor versions. */
export type { QualityControllerConfig, SelectionConstraints, SelectedTracks, VideoView, CatalogProgram } from './quality-controller.js';
/** @experimental Advanced API — may change between minor versions. */
export { SubscriptionManager } from './subscription-manager.js';
export { pickCaptureTime, parseTimestampTrack, TIMESTAMP_PROPERTY } from './capture-time.js';
export type { CaptureTimes, CaptureTimeSource, TimestampTrack, TimestampMapping } from './capture-time.js';
export type { TrackPackaging } from './subscription-manager.js';
export { isMsePackaging, usesMsePath } from './packaging.js';
export type { LocmafDecoding } from './packaging.js';

// ─── Watchdog (diagnostics) ─────────────────────────────────────────

/** @experimental Advanced API — may change between minor versions. */
export { WatchdogController } from './watchdog.js';
/** @experimental Advanced API — may change between minor versions. */
export type { WatchdogOptions, WatchdogTimeout, WatchdogWarning } from './watchdog.js';

// ─── Trace recorder (docs/playout-trace.md) ─────────────────────────
export {
  TraceRecorder,
  DEFAULT_TRACE_LIMITS,
  PLAYA_EVENT_SCHEMA,
  LOGLEVEL_EVENT_SCHEMA,
  formatLogMessage,
} from './trace-recorder.js';
export type { TraceLimits, TraceLane, TraceRecorderOptions } from './trace-recorder.js';

// ─── Client analytics (draft-marzot-moq-analytics) ──────────────────

/** @experimental Prototype of draft-marzot-moq-analytics — may change between minor versions. */
export {
  ANALYTICS_PACKAGING, ANALYTICS_ROLE, ANALYTICS_JSON_MIME_TYPE, ANALYTICS_REPORT_VERSION,
  REPORTER_ID_PLACEHOLDER, DEFAULT_REPORT_INTERVAL_MS, MIN_REPORT_INTERVAL_MS, ANALYTICS_PUBLISHER_PRIORITY,
  AnalyticsSession, AnalyticsTrackPublisher, InboundTrackCounters, RequestTally,
  findAnalyticsRequest, analyticsNamespace, metricSet, endedSets, encodeReportJson, newReporterId, bitrateSince,
  sessionSet, transportSet, LostPackets, sameHostCollector, tokenBytes, collectorTokens,
  reporterInfo, reporterLocationProblem, detectClient, DEVICE_TYPES, EnvironmentMonitor,
  SessionAnalytics, parseReportRequest, isSessionAnalyticsTrack, SESSION_TRACK_NAMESPACE, SESSION_ANALYTICS_TRACK, DEFAULT_SESSION_REPORT_INTERVAL_MS,
} from './analytics/index.js';
/** @experimental Prototype of draft-marzot-moq-analytics — may change between minor versions. */
export type {
  MetricSet, MetricReport, ReportedLocation, AnalyticsRequest, AnalyticsPublishConnection,
  AnalyticsLog, AnalyticsTrackOptions, AnalyticsTrackState, AnalyticsSessionOptions, InboundTrackSnapshot, FlatTransportStats, SessionSetInput, TransportCountsLike,
  ReporterInfo, ReporterClient, ReporterLocation, DeviceType, NavigatorLike,
  ReportRequest, ServerSessionReport, SessionAnalyticsOptions, SessionTrackConnection, SessionTrackGroup, SessionTrackGroups,
  RequestKind, RequestDirection,
} from './analytics/index.js';
