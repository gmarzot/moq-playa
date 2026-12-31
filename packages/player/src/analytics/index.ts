/**
 * Client analytics per draft-marzot-moq-analytics: Metric Reports published on an analytics
 * track that a catalog requests.
 * @module
 */
export {
  ANALYTICS_PACKAGING, ANALYTICS_ROLE, ANALYTICS_JSON_MIME_TYPE, ANALYTICS_REPORT_VERSION,
  metricSet, endedSets, setLabel, encodeReportJson, newReporterId, reporterInfo, reporterLocationProblem, DEVICE_TYPES,
} from './report.js';
export type {
  MetricSet, MetricReport, ReportedLocation, ReporterInfo, ReporterClient, ReporterLocation, DeviceType,
} from './report.js';
export { detectClient } from './client-info.js';
export type { NavigatorLike } from './client-info.js';
export {
  findAnalyticsRequest, analyticsNamespace, REPORTER_ID_PLACEHOLDER,
  DEFAULT_REPORT_INTERVAL_MS, MIN_REPORT_INTERVAL_MS,
} from './catalog.js';
export type { AnalyticsRequest } from './catalog.js';
export { AnalyticsTrackPublisher, ANALYTICS_PUBLISHER_PRIORITY } from './track-publisher.js';
export type { AnalyticsPublishConnection, AnalyticsLog, AnalyticsTrackOptions, AnalyticsTrackState } from './track-publisher.js';
export { AnalyticsSession } from './reporter.js';
export type { AnalyticsSessionOptions } from './reporter.js';
export {
  SessionAnalytics, parseReportRequest, isSessionAnalyticsTrack, SESSION_TRACK_NAMESPACE, SESSION_ANALYTICS_TRACK, DEFAULT_SESSION_REPORT_INTERVAL_MS,
} from './session-track.js';
export type { ReportRequest, ServerSessionReport, SessionAnalyticsOptions, SessionTrackConnection, SessionTrackGroup, SessionTrackGroups } from './session-track.js';
export { CountsSince, InboundTrackCounters, bitrateSince, framesPerSecondSince } from './inbound-counters.js';
export { inboundMediaSet, ArrivalJitter } from './media-sets.js';
export type { InboundMediaInput } from './media-sets.js';
export type { InboundTrackSnapshot } from './inbound-counters.js';
export { transportSet, sessionSet, LostPackets } from './transport-sets.js';
export { EnvironmentMonitor } from './environment.js';
export type { EnvironmentScope } from './environment.js';
export { Histogram, RenderIntervals } from './histogram.js';
export { RequestTally } from './requests.js';
export type { RequestKind, RequestDirection } from './requests.js';
export { SubscriptionRecords } from './subscriptions.js';
export type { SubscriptionEnd, SubscriptionState } from './subscriptions.js';
export type { HistogramSnapshot } from './histogram.js';
export { sameHostCollector, tokenBytes, collectorTokens } from './collector.js';
export type { FlatTransportStats, SessionSetInput, TransportCountsLike } from './transport-sets.js';
