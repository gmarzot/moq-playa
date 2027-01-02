/**
 * MoqtPlayer — convenience facade for MOQT playback.
 *
 * Thin orchestrator that wires together:
 * - MoqtConnection (connection + control stream)
 * - CatalogManager (catalog subscription lifecycle)
 * - QualityController (ABR track selection)
 * - SubscriptionManager (media object routing)
 * - PlaybackPipeline × N (sans-I/O decode pipeline)
 *
 * Exposes a simple load()/play()/pause()/destroy() API with
 * typed events and hook-based interception.
 *
 * @see draft-ietf-moq-transport-16 §3 (Session lifecycle)
 * @see draft-ietf-moq-transport-16 §5.1 (Subscription lifecycle)
 * @see draft-ietf-moq-transport-16 §9.11 (REQUEST_UPDATE for pause/resume)
 * @see draft-ietf-moq-transport-16 §9.15 (PUBLISH_DONE)
 * @see draft-ietf-moq-msf-00 §5 (Catalog)
 * @see draft-ietf-moq-msf-00 §9.1 (Publisher MUST publish catalog before media)
 * @module
 */

import type { ControlMessage, Parameters, DraftVersion } from '@openmoq/transport';
import { varint, PublishDoneCode, PublishDoneCode18, RequestError, RequestError18, SessionState, StreamResetCode18 } from '@openmoq/transport';
import { CatalogBootstrap } from './catalog-bootstrap.js';
import type { CatalogObjectEvent, PublishDoneReason } from './catalog-bootstrap.js';
import type { BootstrapPhase } from './catalog-bootstrap.js';
import { NamespaceFollower, type ReturnAction } from './namespace-follow.js';
import { cmafChunkStartsWithSync } from './cmaf-sync.js';
import { CmafCaptureMap } from './cmaf-capture-map.js';
import { pickCaptureTime, type CaptureTimes } from './capture-time.js';
import { MoqtConnectionError } from '@openmoq/webtransport';
import type { DataStreamTerminal, GoawayNotice, MoqtConnection, WebTransportLike, MoqtConnectionErrorSource } from '@openmoq/webtransport';
import type { MoqtObject, ObjectDatagram, SubgroupHeader } from '@openmoq/transport';
import type { MoqtObjectData } from '@openmoq/transport';
import { getSubgroupIdMode, SubgroupIdMode } from '@openmoq/transport';
import { PlaybackPipeline, SyncController, BandwidthEstimator, DeliveryLagDetector, isKeyframePayload } from '@openmoq/playback';
import { BufferBasedController } from '@openmoq/playback';
import type { ClockSource, DecoderCommand, PlaybackEvent, RecoveryAction, RecoveryController, DecoderFeedback } from '@openmoq/playback';
import type { AltGroup, CatalogState, CatalogTrack } from '@openmoq/msf';
import type { LocHeaders } from '@openmoq/loc';
import { LocmafFormatError, LocmafTrackDecoder, isSupportedLocmafVersion, deserializeLocmafObject, readVi64, sliceFrames, ticksToMicros, codecDescriptionFromInit, isCmafHeader, isSyncSampleFlags, readCmafChunkSamples, parseEmsgBoxes } from '@openmoq/locmaf';
import type { EmsgEvent, LocmafEffectiveSamples, GenBox } from '@openmoq/locmaf';
import { groupByAlt, parseSapTimeline, parseEventTimeline, CMSF_SAP_EVENT_TYPE, isTrackPackagingSupported, locmafVersionOf } from '@openmoq/msf';

import { TypedEmitter } from './emitter.js';
import { HookChain } from './hooks.js';
import { WatchdogController } from './watchdog.js';
import { MediaLivenessMonitor, type LivenessTrack } from './media-liveness.js';
import { SessionBridge, type BridgedTrack } from './session-bridge.js';
import { PlayerStateMachine, PlayerState, type PlayerStateValue } from './state.js';
import type { NamespaceState, PlayerEventMap, PlayerRecoveryAction, SessionAnalyticsEvent } from './events.js';
import {
  DEFAULT_PLAYER_CONFIG,
  validateConfig,
  type MoqtPlayerConfig,
  type TransportConnectHint,
} from './config.js';
import { createPlayerError, PlayerErrorCode, type PlayerError, type ErrorSeverity, type PlayerErrorCodeValue } from './errors.js';
import { createLogger, LOG_LEVELS, type LoggerLike } from './logger.js';
import { checkSupport as detectSupport } from './support.js';
import type { SupportReport } from './support.js';
import { CatalogManager } from './catalog-manager.js';
import { QualityController, type SelectedTracks } from './quality-controller.js';
import { SubscriptionManager, type TrackPackaging } from './subscription-manager.js';
import { isMsePackaging, mediaTrackPackaging, usesMsePath } from './packaging.js';

/** What a reconstructed LOCMAF chunk exposes beyond its CMAF bytes (frame path, event-only tracks). */
interface LocmafChunkDetails {
  readonly effective: LocmafEffectiveSamples;
  readonly mdat: Uint8Array;
  readonly genBoxes: readonly GenBox[];
  readonly timescale: number;
  readonly baseMediaDecodeTime: bigint;
}
import type { MediaSourceLike, VideoPresentation } from './interfaces.js';
import { SMOOTH_CEILING_MS, SMOOTH_FLOOR_MS, type LatencyPolicy } from './latency-policy.js';
import { AudioRepair, type AudioRepairStats } from './audio-repair.js';
import { CommandDispatcher } from './command-dispatcher.js';
import { StatsAccumulator } from './stats.js';
import type { PlayerStats } from './stats.js';
import type { CmafAssemblerLike } from './interfaces.js';
import { buildConnectUrl, buildSetupOptions, buildSubscribeOptions, invalidGoawayUriReason, webTransportUri } from './player-connect.js';
import { computePlaybackDelayUs,
  createPipelines,
  configurePipelines,
  handlePipelineCommand as doPipelineCommand,
  handlePipelineEvent as doPipelineEvent,
  handleRecoveryAction as doRecoveryAction,
  type PipelineCallbacks,
  type PipelineSet,
  type TrackInfo,
} from './player-pipeline.js';
import {
  extractLargestLocation,
  handleControlMessage as doControlMessage,
  removeSubscription,
  validateKnownTracks as doValidateKnownTracks,
} from './player-message.js';
import { wireConnectionCallbacks } from './player-wiring.js';
import {
  createTimelineState,
  processTimelineObject,
  findSeekTarget,
  getTimelineDuration,
  type TimelineState,
} from './timeline-manager.js';
import { isDraft22, isRequestStreamDraft } from '@openmoq/transport';
import {
  AnalyticsSession, InboundTrackCounters, findAnalyticsRequest, metricSet, setLabel, newReporterId, bitrateSince, CountsSince,
  framesPerSecondSince, sessionSet, transportSet, collectorTokens, sameHostCollector, detectClient, inboundMediaSet,
  ArrivalJitter, LostPackets, RenderIntervals, EnvironmentMonitor, SessionAnalytics, isSessionAnalyticsTrack,
  SESSION_ANALYTICS_TRACK, DEFAULT_SESSION_REPORT_INTERVAL_MS, RequestTally, SubscriptionRecords, endedSets,
} from './analytics/index.js';
import type { AnalyticsRequest, MetricSet, ReportRequest, ReporterInfo, RequestKind, ServerSessionReport, SessionTrackGroups, SubscriptionEnd } from './analytics/index.js';

/** One analytics track's marks for the rates between its reports. */
interface ReportMarks {
  /** Bytes received per track at the previous report, for the received bitrate. */
  readonly inboundRateMarks: Map<string, { bytes: number; atMs: number }>;
  /** Frames decoded at each track's previous report, for `framesPerSecond`. */
  readonly decodedFrameMarks: Map<string, { frames: number; atMs: number }>;
}

function newReportMarks(): ReportMarks {
  return { inboundRateMarks: new Map(), decodedFrameMarks: new Map() };
}

/** Counters and histograms shared by all of the player's analytics tracks, so that one set label has one value. */
interface ReportMeasures {
  /** The current session's. */
  renderIntervals: RenderIntervals;
  /** The current session's. */
  jitter: ArrivalJitter;
  readonly lost: WeakMap<MoqtConnection, LostPackets>;
  /** Once the `environment` set is asked for. */
  environment: EnvironmentMonitor | null;
}

// ─── Constants ──────────────────────────────────────────────────────

/** Max objects to stage during make-before-break switch before force-completing. */
const SWITCH_STAGING_MAX_OBJECTS = 100;

/** draft-22 FILL_PARAMETERS for joining the current group: a LOCATION_FILTER
 *  of [1] (the current group: Largest.Group + 1 - 1), the
 *  counterpart of a relative Joining FETCH at offset 0. */
const CURRENT_GROUP_FILL = { filter: { type: 'RelativeStart' as const, groups: 1n } };
const CATALOG_FILL = CURRENT_GROUP_FILL;

/** Max time (ms) to wait for a keyframe during make-before-break switch. */
const SWITCH_STAGING_TIMEOUT_MS = 3_000;

/** A LOC track whose first frame is due within this of now continues the timeline playing. */
const SWITCH_SAME_TIMELINE_US = 5_000_000;
/** A LOC switch waits for the rest of the old group while more decoded picture than this is left to show. */
const SWITCH_TAIL_MIN_AHEAD_MS = 150;
/** Capture time between two frames past which some are missing. */
const SWITCH_TAIL_HOLE_US = 100_000n;

/**
 * How long a track switch waits for the new track's FIRST object before it is
 * abandoned (old track kept). The staging timeout only runs once objects
 * flow; this one covers a track the relay accepted but never delivers (its
 * encoder down), which would otherwise block every later switch.
 */
const SWITCH_NO_DATA_TIMEOUT_MS = 10_000;

/** Pipeline drain cadence (~60fps), for both the timer and the arrival pump. */
const TICK_INTERVAL_MS = 16;
const TICK_INTERVAL_US = TICK_INTERVAL_MS * 1_000;

/** PUBLISH_DONE resubscribe backoff: the first retry is immediate, then doubles to the cap. */
const PUBLISH_DONE_RETRY_BASE_MS = 1_000;
const PUBLISH_DONE_RETRY_MAX_MS = 30_000;
/** Cap after "too far behind": the track is fine and only the link is slow, so waiting only blanks the picture. */
const TOO_FAR_BEHIND_RETRY_MAX_MS = 2_000;
/** A subscription that lived this long before ending starts the backoff over. */
const PUBLISH_DONE_RETRY_RESET_MS = 60_000;
/** Poll cadence for a retry parked while the document is hidden. */
const HIDDEN_RETRY_POLL_MS = 1_000;
/** Retry spacing for a listed track refused as not existing: doubles from the base to the cap. */
const REFUSED_RETRY_BASE_MS = 2_000;
const REFUSED_RETRY_MAX_MS = 60_000;

// ─── Helpers ─────────────────────────────────────────────────────────

/** Catalog track name per MSF §5.1.10. */
function catalogTrackName(): string {
  return 'catalog';
}

/**
 * Encode a namespace string as a Track Namespace tuple.
 *
 * Split by '/' to produce multiple tuple elements per the namespace convention.
 * §2.4.1: "A Track Namespace is an ordered set of between 1 and 32
 * Track Namespace Fields".
 */
/**
 * Encode a config-level namespace into Track Namespace Fields (spec §2.4.1).
 *
 * Per spec, a Track Namespace is an ordered set of 1-32 fields, each an
 * arbitrary byte sequence. The slash is purely a display convention and
 * has no protocol meaning. Implementations choose freely how a
 * user-facing string maps to fields.
 *
 * Convention here:
 * - `string`   → split on `/` for ergonomic multi-field tuples
 *                (e.g. `"live/broadcast"` → `["live", "broadcast"]`).
 * - `string[]` → each entry is one field, used verbatim
 *                (e.g. `["cmsf/clear"]` → one 10-byte field with the
 *                slash inside).
 */
function encodeNamespace(
  ns: string | readonly string[],
  enc: TextEncoder,
): Uint8Array[] {
  const fields = typeof ns === 'string' ? ns.split('/') : Array.from(ns);
  return fields.map(segment => enc.encode(segment));
}

/** Display form of a config namespace, joining tuple fields with `/`. */
function namespaceDisplay(ns: string | readonly string[]): string {
  return typeof ns === 'string' ? ns : ns.join('/');
}

/** Wire bytes as hex, for reporting what a request actually sent. */
function hexBytes(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

/** A video track of the current view, as listed by `MoqtPlayer.availableVideoTracks`. */
export interface VideoTrackInfo {
  readonly name: string;
  readonly width?: number;
  readonly height?: number;
  readonly bitrate?: number;
  readonly codec?: string;
  readonly label?: string;
  readonly lang?: string;
  readonly altGroup?: number;
  readonly renderGroup?: number;
}

/** A video view (altGroup) of the current program, as listed by `MoqtPlayer.availableViews`. */
export interface VideoViewInfo {
  readonly altGroup: number;
  /** Program of the view; absent when the view is shared by every program. */
  readonly renderGroup?: number;
  /** Catalog label of the view's first labelled track. */
  readonly label?: string;
  /** Dimensions of the view's highest-bitrate track. */
  readonly width?: number;
  readonly height?: number;
  /** Track names of the view, highest bitrate first. */
  readonly tracks: readonly string[];
}

/** An audio track of the current program, as listed by `MoqtPlayer.availableAudioTracks`. */
export interface AudioTrackInfo {
  readonly name: string;
  readonly codec?: string;
  readonly bitrate?: number;
  readonly samplerate?: number;
  readonly channelConfig?: string;
  /** Catalog language tag (e.g. "en", "es"). */
  readonly lang?: string;
  /** Catalog label, only where the publisher set one. */
  readonly label?: string;
  readonly altGroup?: number;
  readonly renderGroup?: number;
}

/** A program (renderGroup), as listed by `MoqtPlayer.availablePrograms`. */
export interface ProgramInfo {
  readonly renderGroup: number;
  /** Names of the program's tracks, shared ones included, in catalog order. */
  readonly tracks: readonly string[];
}

/** An in-flight program switch (see `selectProgram`). */
interface PendingProgramSwitch {
  readonly target: number;
  readonly from: number | undefined;
  /** Audio track playing before the switch, to go back to if the video fails. */
  readonly prevAudio: string | undefined;
  /** The tracks that change, and how each one ended. */
  readonly legs: Map<'video' | 'audio', 'pending' | 'ok' | 'failed'>;
}

/** An in-flight audio track switch (see `selectAudioTrack`). */
interface PendingAudioSwitch {
  readonly oldRequestId: bigint | null;
  readonly oldTrackName: string;
  readonly newTrackName: string;
  newRequestId: bigint | null;
  readonly reason: string;
  /** CMAF (MSE) path: the SourceBuffer is re-typed with `initData`. */
  readonly mse: boolean;
  readonly initData?: Uint8Array;
  /** MSE path: the commit has started (changeType in flight). */
  committing: boolean;
  /** MSE path: new-track objects held until the commit finishes. */
  readonly staged: Array<{ trackName: string; groupId: bigint; payload: Uint8Array }>;
  /** This switch is the audio leg of the pending program switch. */
  programLeg?: boolean;
  /** No-data guard (see SWITCH_NO_DATA_TIMEOUT_MS). */
  noDataTimer?: ReturnType<typeof setTimeout>;
}

/** PUBLISH_DONE reasons after which the track is subscribed again. */
type ResubscribeTrigger = Extract<PlayerRecoveryAction, { type: 'track_resubscribe' }>['trigger'];
interface EndedSubscription { readonly trigger: ResubscribeTrigger; readonly reason?: string }
/** A media track a request GOAWAY moved; `heldRequestId` is its old request, still open. */
interface MovedTrack { readonly name: string; readonly type: 'video' | 'audio'; readonly heldRequestId?: bigint }
/** Why a media track is re-subscribed. */
type ResubscribeCause = 'too_far_behind' | 'publish_done' | 'liveness' | 'migration' | 'refused' | 'namespace_return';

/** Two relay URLs name the same place once parsed (default port, case of the host). */
function sameUrl(a: string, b: string): boolean {
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return a === b;
  }
}

function defaultMediaSubscriptionFilter(isLive: boolean) {
  if (isLive) {
    return { subscriptionFilter: { type: 'NextGroupStart' as const } };
  }
  return {
    subscriptionFilter: {
      type: 'AbsoluteStart' as const,
      startGroup: varint(0n),
      startObject: varint(0n),
    },
  };
}

/**
 * Strip keys with `undefined` values from an object literal.
 *
 * Required by `exactOptionalPropertyTypes` — TypeScript rejects
 * `{ key: undefined }` when the target type uses `key?: T`.
 * At runtime, removes keys whose value is `undefined`, so the
 * resulting object satisfies optional-property targets.
 *
 * The `as any` return is unavoidable: TypeScript cannot express
 * "same shape but undefined-valued keys removed" in its type system.
 * This is a well-known limitation of `exactOptionalPropertyTypes`.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function defined(obj: Record<string, unknown>): any {
  const result: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) result[k] = v;
  }
  return result;
}

/** One SUBSCRIBE the player holds, for status displays. */
export interface SubscriptionStatus {
  readonly trackName: string;
  readonly kind: 'catalog' | 'video' | 'audio' | 'mediatimeline' | 'eventtimeline';
  readonly requestId: bigint;
  /** Null until SUBSCRIBE_OK assigns it. */
  readonly alias: bigint | null;
  /** SUBSCRIBE_OK has arrived. */
  readonly established: boolean;
  /** The Forward State the player last asked for (pause sends 0). */
  readonly forward: boolean;
}

// ─── Hook intent types ───────────────────────────────────────────────

/** Intent to subscribe to a track — passed through beforeSubscribe hook. */
export interface SubscribeIntent {
  readonly trackName: string;
  readonly mediaType: 'video' | 'audio';
}

/** Result of a TRACK_STATUS query (§9.19).
 * Parameters use the wire-format KVP type per §1.4.2. */
export interface TrackStatusResult {
  readonly requestId: bigint;
  readonly parameters: Parameters;
}

/** Intent to switch quality — passed through beforeQualitySwitch hook. */
export interface QualitySwitchIntent {
  readonly fromTrackName: string;
  readonly toTrackName: string;
  readonly reason: string;
}

/**
 * Estimate the bytes a value retains when captured in a staged closure — the
 * actual sum of its `Uint8Array` byte-lengths and string lengths, recursing
 * through arrays/maps/objects (bounded depth). Used to charge staged control /
 * namespace events (which retain parameter byte arrays, track names, and reason
 * strings) against the migration byte budget, not a flat guess.
 */
function estimateRetainedBytes(value: unknown, depth = 0): number {
  if (value == null || depth > 6) return 0;
  if (value instanceof Uint8Array) return value.byteLength;
  if (typeof value === 'string') return value.length * 2; // UTF-16 code units
  if (typeof value === 'bigint' || typeof value === 'number' || typeof value === 'boolean') return 8;
  if (Array.isArray(value)) {
    let sum = 0;
    for (const el of value) sum += estimateRetainedBytes(el, depth + 1);
    return sum;
  }
  if (value instanceof Map) {
    let sum = 0;
    for (const [k, v] of value) sum += estimateRetainedBytes(k, depth + 1) + estimateRetainedBytes(v, depth + 1);
    return sum;
  }
  if (typeof value === 'object') {
    let sum = 0;
    for (const v of Object.values(value as Record<string, unknown>)) sum += estimateRetainedBytes(v, depth + 1);
    return sum;
  }
  return 0;
}

/**
 * Bytes an Error retains — its (mostly non-enumerable) message, stack, and cause
 * chain, plus a structured context — which the generic {@link estimateRetainedBytes}
 * would miss. Used to charge a staged degraded-error diagnostic honestly.
 */
function errorRetainedBytes(err: unknown, context: unknown, depth = 0): number {
  let bytes = estimateRetainedBytes(context);
  if (err instanceof Error && depth <= 4) {
    bytes += (err.message?.length ?? 0) * 2;
    bytes += (err.stack?.length ?? 0) * 2;
    if (err.cause) bytes += errorRetainedBytes(err.cause, undefined, depth + 1);
  }
  return bytes;
}

/**
 * One in-flight migration transaction (see {@link MoqtPlayer.currentMigration}).
 * Owns the candidate connection and its staged events so cleanup, abort, and
 * commit can prove ownership rather than clobbering a global slot.
 */
interface MigrationTxn {
  readonly conn: MoqtConnection;
  /** Staged events, each tagged with the live-delivery error source used to
   *  classify a replay failure the same way live delivery would. */
  readonly events: Array<{ readonly run: () => void; readonly source: MoqtConnectionErrorSource }>;
  retainedBytes: number;
  /** Candidate reached a terminal state (closed/errored) or overflowed staging. */
  aborted: boolean;
  /** Candidate has been promoted — staging is closed; further events run live. */
  committed: boolean;
  /** The committed session closed/fatally-errored DURING drain — stop replaying
   *  its events and do not report a successful migration. */
  terminated: boolean;
  /** The candidate catalog subscription's terminal drain completed BEFORE
   *  commit: replayed after the staged events flush (never lost). */
  catalogDrainPending?: boolean;
  /** Why the session being replaced closed meanwhile: a failed handoff then reconnects. */
  sourceClosed?: string;
}

// ─── MoqtPlayer ──────────────────────────────────────────────────────

/** Config keys {@link MoqtPlayer.updatePlayback} applies to a running session. */
const PLAYBACK_KEYS = [
  'targetLatencyMs', 'latencyMode', 'smoothFloorMs', 'smoothCeilingMs',
  'renderCushionFloorMs', 'renderCushionMaxMs', 'maxCatchUpRate', 'logLevel', 'deliveryTimeoutMs', 'analytics',
] as const;

/** Playback settings for {@link MoqtPlayer.updatePlayback}; `undefined` restores a key's default. */
export type PlaybackSettings = {
  readonly [K in typeof PLAYBACK_KEYS[number]]?: MoqtPlayerConfig[K] | undefined;
};

/** The config's logger, and whether an info-level message can reach a sink. */
function loggerFor(config: MoqtPlayerConfig): { log: LoggerLike; infoLoggingEnabled: boolean } {
  return {
    log: createLogger({
      ...(config.logLevel !== undefined ? { logLevel: config.logLevel } : {}),
      ...(config.logger !== undefined ? { logger: config.logger } : {}),
    }),
    // A custom logger does its own filtering, so it always can; otherwise
    // `createLogger` returns NULL_LOGGER below 'info' and the message would be
    // built and discarded. Diagnostics that serialize their payload check this first.
    infoLoggingEnabled: config.logger !== undefined
      || LOG_LEVELS[config.logLevel ?? 'none'] >= LOG_LEVELS.info,
  };
}

/** SUBSCRIBER_PRIORITY in effect when a subscription request carries none (draft-18 §10.2.7). */
const DEFAULT_SUBSCRIBER_PRIORITY = 128;

/** The publisher's group order from a SUBSCRIBE_OK: DEFAULT_PUBLISHER_GROUP_ORDER (draft-18 §12.5), when it has one. */
function publisherGroupOrder(msg: ControlMessage): 'ascending' | 'descending' | undefined {
  const props = (msg as { trackProperties?: Map<bigint, unknown[]> }).trackProperties;
  const value = props?.get(0x22n)?.[0];
  return value === 1n ? 'ascending' : value === 2n ? 'descending' : undefined;
}

/**
 * MOQT player — load()/play()/pause()/destroy().
 *
 * @see draft-ietf-moq-transport-16 §3 (Session)
 * @see draft-ietf-moq-msf-00 §5 (Catalog)
 */
export class MoqtPlayer {
  /** Player version (set at build time). */
  static readonly version = '0.6.1';

  private config: MoqtPlayerConfig;
  private readonly emitter = new TypedEmitter<PlayerEventMap>();
  private readonly stateMachine = new PlayerStateMachine();
  private readonly _stats = new StatsAccumulator();
  private log: LoggerLike;
  private readonly watchdog: WatchdogController;

  /** Hook chains for interception. */
  readonly hooks = {
    /** Intercept/modify/cancel subscription intents. @see §5.1 */
    beforeSubscribe: new HookChain<SubscribeIntent>(),
    /** Intercept ABR quality switch decisions. @see §5.1.19 */
    beforeQualitySwitch: new HookChain<QualitySwitchIntent>(),
    /** Intercept/override recovery actions. @see §7, §13.4 */
    onRecovery: new HookChain<RecoveryAction>(),
  };

  private connection: MoqtConnection | null = null;
  private _adapterOwned = true;
  private catalogManager: CatalogManager | null = null;
  private qualityController: QualityController | null = null;
  private bandwidthEstimator: BandwidthEstimator | null = null;
  private bufferAbrController: BufferBasedController | null = null;
  private bwEstimatorGroupId: bigint = -1n;
  private bwEstimatorGroupBytes = 0;
  /** Estimated GOP duration in µs, computed from first two group arrivals. */
  private estimatedGopDurationUs = 2_000_000; // default 2s
  private subscriptionManager: SubscriptionManager | null = null;

  /**
   * Sans-I/O playback pipelines — one per media track.
   * @see draft-ietf-moq-loc-01 §4.2 (decode order)
   */
  private videoPipeline: PlaybackPipeline | null = null;
  private audioPipeline: PlaybackPipeline | null = null;

  /** Shared A/V sync controller — audio-master model. @see draft-ietf-moq-loc-01 §2.3.1.1 */
  private syncController: SyncController | null = null;

  /** Recovery controller shared by both pipelines. */
  private recoveryController: RecoveryController | null = null;

  /**
   * Routes DecoderCommands to browser adapter instances.
   * Created when config provides adapter factories (createVideoDecoder, etc.).
   * @see draft-ietf-moq-loc-01 §2.1 (video bitstream → adapter)
   * @see draft-ietf-moq-loc-01 §4.1 (audio → adapter)
   */
  private commandDispatcher: CommandDispatcher | null = null;

  /**
   * MediaSource adapter for CMAF-packaged tracks.
   * Created when catalog contains tracks with packaging='cmaf' and
   * createMediaSource factory is provided.
   * CMAF objects bypass PlaybackPipeline entirely — MSE handles
   * buffering, decoding, and rendering via <video>.
   * @see draft-ietf-moq-cmsf-00 §3 (CMAF Packaging)
   */
  private mediaSource: MediaSourceLike | null = null;
  /**
   * Per-track LOCMAF reconstruction state, keyed by track name: each decoder is
   * seeded from that track's CMAF Header and turns LOCMAF Objects back into
   * canonical CMAF chunks for the assembler.
   * @see draft-einarsson-moq-locmaf-01 §6, §15
   */
  private locmafDecoders = new Map<string, LocmafTrackDecoder>();
  /**
   * Malformed-track bookkeeping per LOCMAF track: for each recent group, whether it
   * decoded a chunk and whether it was already counted as failed. Keyed by group
   * because groups interleave (each rides its own stream).
   */
  private locmafHealth = new Map<string, { groups: Map<bigint, { decoded: boolean; counted: boolean }>; failedGroups: number }>();
  /** The CMAF Header each LOCMAF decoder was built from (a repeated in-band header is not a re-seed). */
  private locmafDecoderInit = new Map<string, Uint8Array>();
  /** LOCMAF tracks whose CMAF Header cannot seed reconstruction (not re-parsed for every object). */
  private locmafBadInit = new Set<string>();
  /** Once-per-track warning keys for LOCMAF rejections and missing CMAF Headers. */
  private locmafWarned = new Set<string>();
  /**
   * Frame path (§16) bookkeeping per LOCMAF track: the next synthetic object id
   * for each recent group, so every coded sample becomes one pipeline object in
   * decode order, and the codec description read from the CMAF Header the
   * track's decoder was seeded from.
   */
  private locmafFrameIds = new Map<string, Map<bigint, bigint>>();
  private locmafDescriptions = new Map<string, { init: Uint8Array; description: Uint8Array | null }>();
  /**
   * Playback intent as declared through play()/pause()/destroy(), or `null`
   * when the embedder has never declared one. A media source created later
   * inherits this rather than its own default, so a player paused before the
   * catalog arrived cannot get an adapter that starts anyway.
   */
  private playbackIntent: boolean | null = null;
  /** Catalog targetLatency of the selected video track (ms); config wins. */
  private catalogTargetLatencyMs: number | null = null;
  /** Pending `state_changed` announcements; see announceState(). */
  private readonly stateAnnouncements: { from: PlayerStateValue; to: PlayerStateValue }[] = [];
  private announcingState = false;
  /** Smoothed LOC render cushion getter (slice A); null for CMAF sessions. */
  private getRenderCushionUs: (() => number) | null = null;
  private latencyPolicy: LatencyPolicy | null = null;
  /** Applies latency settings to the LOC playout; null before pipelines exist. */
  private applyLocPlayout: NonNullable<PipelineSet['apply']> | null = null;
  /**
   * LOC: a delay raise from updatePlayback. Frames already scheduled play out, then playback holds for
   * the step, so the hold ends by `untilUs` (now + the new delay); that hold is not a stall.
   */
  private raiseHold: { untilUs: number; heldUs: number } | null = null;
  /** A stall inside the raise hold, handled as a stall if it outlasts the hold by RAISE_HOLD_GRACE_MS. */
  private raiseHoldTimer: ReturnType<typeof setTimeout> | null = null;
  private raiseHoldStall: { detectedUs: number; durationMs: number; onStall: (durationMs: number) => void } | null = null;
  /** When the LOC renderer last drew a frame. */
  private lastLocFrameUs = Number.NEGATIVE_INFINITY;

  /** Whether mediaSource.initialize() has been called. */
  private cmafInitialized = false;

  /**
   * CMAF init-source state machine: one entry per selected CMAF track,
   * `bytes` filled by whichever valid source arrives first — inline catalog
   * initData, an initTrack delivery, or an in-band ftyp+moov object.
   * initialize() fires exactly ONCE, when EVERY entry has bytes (the
   * adapter latches on first call, so a partial call would orphan the
   * other track's SourceBuffer).
   */
  private cmafPendingInit: {
    video?: { codec: string; bytes: Uint8Array | null };
    audio?: { codec: string; bytes: Uint8Array | null };
  } | null = null;

  /** Tracks already warned about pre-init media drops (once per track). */
  private readonly cmafPreInitDropWarned = new Set<string>();

  /** Whether the cmaf_init bootstrap deadline has been armed. */
  private cmafInitDeadlineArmed = false;

  /** Whether we've seen a keyframe (group start) since init — video only. */
  private cmafVideoSynced = false;

  /** The MediaSource was rebuilt after a pipeline failure (once per pipeline set). */
  private mseRebuilt = false;
  /** A rebuilt MediaSource has not rendered a frame yet. */
  private mseRebuildAwaitingFrame = false;
  /** Why MSE audio was dropped, or null while it plays. */
  private mseAudioDropped: string | null = null;

  /**
   * Wall-clock time `cmaf_init` fulfilled, i.e. when the `cmaf_first_frame`
   * watchdog expectation was first armed. Used to bound how long video
   * segment arrivals may keep renewing that deadline — see
   * `cmafFirstFrameMaxWaitMs`.
   */
  private cmafFirstFrameDeadlineStartedAt: number | undefined;

  /** Start of the current hidden interval while the first-frame deadline is pending. */
  private cmafFirstFrameHiddenAt: number | undefined;

  /**
   * CMAF media is being held because the MediaSource is not attached yet
   * (`mediaSource.attached === false`, e.g. hidden tab). See the attach gate
   * in the CMAF object path and {@link handleCmafMediaSourceAttached}.
   */
  private cmafHoldingForAttach = false;

  /** First-frame timeout to re-arm when a hidden document becomes visible. */
  private cmafFirstFrameDeferredTimeoutMs: number | undefined;

  /** `visibilitychange` listener installed while the first-frame deadline is pending. */
  private visibilityListener: (() => void) | null = null;
  /** One-shot `visibilitychange` listener holding a media resume (autoResume off). */
  private mediaResumeListener: (() => void) | null = null;

  /** Assembles moof+mdat pairs, patches tfdt, emits complete segments. */
  private cmafAssembler: CmafAssemblerLike | null = null;
  private readonly cmafCaptures = new CmafCaptureMap();

  /**
   * Init segment bytes received from each subscribed init track, keyed
   * by init track name. Populated as `onInitObject` fires; consulted on
   * every CMAF track switch, so the target's init is in hand without
   * re-subscribing.
   */
  private readonly initSegmentByTrack = new Map<string, Uint8Array>();

  /**
   * Pending lazy init-track subscriptions, keyed by init track name.
   * Resolved when the first init object for that track arrives.
   * Used by `selectVideoTrack` to await init bytes before initiating a
   * CMAF switch.
   */
  private readonly pendingInitTrackSubs = new Map<
    string,
    { promise: Promise<Uint8Array>; resolve: (data: Uint8Array) => void; reject: (err: Error) => void }
  >();
  /** Init track subscription requestIds — for unsubscribe after first object. */
  private readonly initTrackRequestIds = new Map<string, bigint>();

  /**
   * Codec string the video SourceBuffer was last initialized for (or
   * retyped to). A switch to a different codec cannot commit without
   * the target's init.
   */
  private currentVideoCodec: string | null = null;

  /**
   * Buffer for objects that arrive before SUBSCRIBE_OK resolves the alias.
   * MoQ allows data to flow before the control response — the relay starts
   * sending immediately after receiving SUBSCRIBE. Objects are keyed by
   * track alias and replayed when SUBSCRIBE_OK maps the alias to a track.
   *
   * Bounded on two axes so an unresolving peer cannot grow it without limit:
   * at most {@link MAX_PENDING_PER_ALIAS} objects per alias AND at most
   * {@link MAX_PENDING_ALIASES} distinct aliases (a new alias beyond the cap is
   * dropped, not buffered). Entries are reclaimed when their delivering session
   * closes ({@link purgePendingForConnection}) — which also releases the strong
   * reference each entry holds to its source connection, so a superseded adapter
   * is collectable after migration.
   * @see draft-ietf-moq-transport-16 §9.10 (Track Alias in SUBSCRIBE_OK)
   */
  /**
   * Per-connection subgroup lifecycle witness state.
   *
   * Keyed by connection, so a migration's reused stream ids and aliases cannot
   * collide with the previous connection's entries. A WeakMap also means a
   * discarded candidate's state is collectable without explicit teardown.
   */
  /** True when an info-level message can reach a sink. @see constructor */
  private infoLoggingEnabled: boolean;

  private readonly subgroupWitness = new WeakMap<MoqtConnection, Map<bigint, {
    groupId: bigint;
    endOfGroup: boolean;
    subgroupId: bigint | undefined;
  }>>();

  private readonly pendingObjectsByAlias = new Map<bigint, { streamId: bigint; obj: MoqtObject; sourceDraft: DraftVersion | undefined; sourceConnection: MoqtConnection; locmafResetOrdinal?: number; locmafResetBeforeOrdinal?: number; owners?: bigint[] }[]>();
  /** Reset order shared by the bounded parked records; no separate reset queue. */
  private pendingResetOrdinal = 0;
  private static readonly MAX_PENDING_PER_ALIAS = 256;
  private static readonly MAX_PENDING_ALIASES = 1024;

  /**
   * The single in-flight migration transaction, or null. Migration is
   * single-flight: a second attempt while one is running is rejected. The record
   * owns the candidate connection and its STAGED application events (control,
   * object, data-stream, datagram, …) captured while the candidate is
   * established-but-not-promoted — a fast peer can return the catalog
   * SUBSCRIBE_OK (or objects) before `subscribe()` even resolves, and processing
   * those against the not-yet-current candidate would drop them (control guard)
   * or route them through old-session state. They are drained in arrival order
   * right after the handoff commits. `aborted` records candidate-terminal or
   * overflow; `committed` stops staging once the candidate is authoritative.
   */
  private currentMigration: MigrationTxn | null = null;
  /** A GOAWAY received from a session WHILE a handoff was in flight — acted on
   *  once the handoff finishes, but ONLY if its source is still the current
   *  session (see {@link processPendingGoaway}). The source matters: during
   *  candidate establishment the OLD session is still current and its GOAWAY would
   *  otherwise migrate away from the caller's chosen replacement after commit. */
  private pendingGoaway: { readonly uri: string; readonly sourceConnection: MoqtConnection } | null = null;
  /** Max staged candidate events before the transaction aborts (bounds closures). */
  private static readonly MAX_STAGED_EVENTS = 512;
  /** Max total retained bytes across staged events before aborting. */
  private static readonly MAX_STAGED_BYTES = 8 * 1024 * 1024;
  /** Per-event base cost — charges control/namespace/stream events (which retain
   *  parameter byte arrays and reason strings) so the byte budget covers them. */
  private static readonly STAGED_EVENT_BASE_BYTES = 1024;


  /** Tick interval handle for pipeline processing. */
  private tickInterval: ReturnType<typeof setInterval> | null = null;

  /** Clock reading of the last tick, shared by the timer and the arrival pump. */
  private lastTickUs = 0;

  /** Socket-to-engine spans per object, newest first, capped at DELIVERY_SPAN_SAMPLES. */
  private readonly deliverySpans: Array<
    { transferMs: number; assemblyMs: number; decodeMs: number; bytes: number }> = [];
  private static readonly DELIVERY_SPAN_SAMPLES = 512;

  /** tick() stages objects, which re-enters the arrival path. */
  private tickInProgress = false;

  /**
   * Guard against double sync reset within a single tick cycle.
   * When both audio and video pipelines skip_forward in the same tick,
   * only the first reset takes effect. Without this, audio's reset +
   * setAudioReference is immediately wiped by video's reset.
   */
  private syncResetThisTick = false;

  /** Injectable clock for playback timing (microseconds). */
  private readonly clock: ClockSource;

  /** QUIC handshake RTT — used for startup buffer network classification. */
  private _handshakeRttMs: number | undefined;

  /** The transport binding of the current session, when the player created it. */
  private transportBinding: 'webtransport' | 'quic' | undefined;
  /** Metric Reports the catalog requested. */
  private analytics: AnalyticsSession | null = null;
  /** Alias of the last analytics track; each start takes the next. The player publishes no other track. */
  private analyticsAlias = 0n;
  /** The media session analytics was started for; set once per session, refused or not. */
  private analyticsConn: MoqtConnection | null = null;
  /** The session to the catalog's collector, when it names one. */
  private analyticsCollector: MoqtConnection | null = null;
  /** The reporter id of every Metric Report, for as long as the player runs. */
  private readonly reporterId = newReporterId();
  /** `sequence` of the catalog-requested reports; it continues across sessions and collectors. */
  private readonly reportSequence = { next: 0 };
  private reportMeasures: ReportMeasures | null = null;
  /** Sessions numbered from 1 in the order they began, for set labels. */
  private readonly sessionNumbers = new WeakMap<MoqtConnection, number>();
  private sessionCount = 0;
  /** Per-track receive counters for the analytics `inbound-track` sets. */
  private readonly inboundTracks = new InboundTrackCounters();
  /** The player's own request for the server's `.session/analytics` reports; null when none. */
  private ownServerReportRequest: Pick<ReportRequest, 'metricSets' | 'intervalMs' | 'deltaReports'> | null = null;
  /** Each session's requests, for its `requests` sets. */
  private readonly sessionRequests = new WeakMap<MoqtConnection, RequestTally>();
  /** The subscriptions the player requested, for the `subscription` sets. */
  private readonly subscriptionRecords = new SubscriptionRecords();
  /** Per session: setup time, when setup completed, and GOAWAYs received. */
  private readonly sessionFacts = new WeakMap<MoqtConnection, { setupTimeMs?: number; startedAt?: number; goaways: number }>();
  /** Sessions whose final sets were taken. */
  private readonly endedSessions = new WeakSet<MoqtConnection>();
  /** Final sets of ended sessions and subscriptions, each sent once on the catalog's analytics track and once on `.session/analytics`. */
  private endedForCatalog: MetricSet[] = [];
  private endedForSessionTrack: MetricSet[] = [];
  /** Decode counts since the current session began, for its inbound-media sets. */
  private readonly decodeCounts = new CountsSince<'framesDecoded' | 'framesDropped' | 'keyFramesDecoded' | 'mseFrames' | 'mseDropped'>();
  /** Each session's `.session/analytics`, with its own report marks. */
  private readonly sessionTracks = new Map<MoqtConnection, { readonly track: SessionAnalytics; readonly marks: ReportMarks }>();
  /** Reporter fields for Metric Reports, resolved once. */
  private reporterInfoPromise: Promise<ReporterInfo> | null = null;

  /**
   * Request ID returned by the catalog SUBSCRIBE.
   * Used to match SUBSCRIBE_OK and identify catalog subscription.
   * @see draft-ietf-moq-msf-00 §5.1.10 (catalog track)
   */
  private catalogRequestId: bigint | null = null;

  /**
   * Catalog bootstrap (MSF-01 §5 SUBSCRIBE + Joining FETCH) — one coordinator
   * per bootstrap generation; null in legacy 'subscribe' mode or with an
   * injected catalog. All async continuations capture {generation, conn} and
   * are inert on mismatch.
   */
  private catalogBootstrapCoord: CatalogBootstrap | null = null;
  private bootstrapGeneration = 0;
  /** The coordinator's CURRENT fetch: connection-scoped ownership. */
  private bootstrapFetch: { conn: MoqtConnection; reqId: bigint; attempt: number; gen: number } | null = null;
  /** draft-22 catalog SUBSCRIBEs whose fill stands in for the Joining FETCH:
   *  retiring one cancels the fill, never the subscription it rides on. */
  private readonly catalogFillRequests = new Set<bigint>();
  /** Fetch data streams belonging to the bootstrap — CONNECTION-SCOPED: an
   *  old session's stream 0 must never be read as the new session's stream 0
   *  during migration. */
  private readonly bootstrapFetchStreams = new Map<bigint, { attempt: number; conn: MoqtConnection }>();
  /** Live data streams observed carrying catalog objects (clean-FIN tracking),
   *  connection-scoped and tagged with the OWNING coordinator (main vs a
   *  staged-recovery candidate) so lifecycle events reach the right one. */
  private readonly catalogLiveStreams = new Map<bigint, { conn: MoqtConnection; coord: CatalogBootstrap }>();
  /**
   * SUBSCRIBE requests issued on the CURRENT session that have not yet been
   * answered (SUBSCRIBE_OK / REQUEST_ERROR). Unknown-alias data may only be
   * PARKED while at least one of these exists — pre-OK data can belong only
   * to an unanswered request, so with none outstanding it is unownable and
   * dropped (request/generation ownership, not wall-clock). Cleared at
   * migration commit (old ids) and destroy.
   */
  private readonly pendingAliasBinds = new Set<bigint>();

  /** The catalog alias a quarantined (GOAWAY'd / migrated-away) session was
   *  using: its late objects are dropped BEFORE media routing, so a cross-role
   *  reuse of that alias on the replacement session cannot pull old catalog
   *  bytes into the media pipeline. */
  private readonly quarantinedCatalogAliases = new WeakMap<MoqtConnection, bigint>();

  /** Fetch data streams announced by a SUPERSEDED session after migration —
   *  their objects (wire alias 0) are discarded, never alias-routed. Entries
   *  are removed when the tagging session closes the stream. */
  private readonly staleFetchStreams = new Map<bigint, MoqtConnection>();

  /**
   * Staged recovery after a post-ready retriable PUBLISH_DONE: a CANDIDATE
   * coordinator + manager re-acquire the catalog on a fresh subscription while
   * the ACTIVE catalog stays ready and untouched. Adopted atomically at
   * candidate readiness; discarded wholesale on failure; one attempt per
   * bootstrap generation (no recursion). Ownership is transaction-local: the
   * active `catalogRequestId`/`catalogTrackAlias` are not touched pre-adoption.
   */
  private catalogRecovery: {
    coord: CatalogBootstrap;
    manager: CatalogManager;
    conn: MoqtConnection;
    gen: number;
    reqId: bigint | null;
    alias: bigint | null;
    fetch: { reqId: bigint; attempt: number } | null;
    fetchStreams: Map<bigint, number>;
    /** The OLD catalog alias, retired at drain. A publisher may reuse it for
     *  the candidate; its traffic parks here (fail-closed) until the
     *  candidate SUBSCRIBE_OK binds or refutes the reuse. */
    retiredAlias: bigint | null;
    parked: Array<{ streamId: bigint; obj: MoqtObject }>;
    parkedBytes: number;
    parkedEvents: Map<bigint, DataStreamTerminal>;
    /** Candidate readiness held until the alias is BOUND: the joining fetch
     *  can legally complete on a Pending subscription, and adopting before
     *  SUBSCRIBE_OK would discard the transaction-local parked traffic. */
    readyState: CatalogState | null;
    /** True while parked traffic replays at SUBSCRIBE_OK: adoption is held
     *  until the WHOLE replay is examined — a malformed parked delta after a
     *  valid head must abort the transaction, not degrade adopted state. */
    replaying: boolean;
  } | null = null;
  /** Fail-closed recovery-parking bounds (objects / bytes / lifecycle). */
  /** Cooldown after a failed recovery REQUEST_UPDATE: request IDs are bounded
   *  by the peer's MAX_REQUEST_ID, and retrying per object exhausts them. */
  private static readonly RECOVERY_UPDATE_COOLDOWN_US = 5_000_000;
  /** Catalog objects dropped for an empty payload, and parse failures. */
  private emptyCatalogObjects = 0;
  private catalogParseFailures = 0;
  /** Empty Normal media objects skipped under compat `empty-objects`. */
  private _emptyMediaObjects = 0;
  private _staleVideoDrops: { count: number; group: bigint | null; floor: bigint | null } = { count: 0, group: null, floor: null };
  private readonly _datagramObjects = { audio: 0, video: 0 };
  private audioRepair: AudioRepair | null = null;
  private audioRepairAlias: bigint | null = null;
  /** Recovery REQUEST_UPDATE suppressed until this clock reading. */
  private recoveryUpdateBlockedUntilUs = 0;
  /** Clock time of the last recovery REQUEST_UPDATE, per media type. */
  private readonly lastRecoveryUpdateUs = { video: Number.NEGATIVE_INFINITY, audio: Number.NEGATIVE_INFINITY };
  /** Minimum spacing of recovery REQUEST_UPDATEs on one media type. */
  private static readonly RECOVERY_UPDATE_MIN_INTERVAL_US = 2_000_000;
  private recoveryUpdateFailures = 0;
  /** Reconnect after the current session closed during playback; null when none is pending. */
  private reconnect: {
    attempt: number;
    /** Attempts carried from a reconnect whose session closed soon after: they set the delay, not the limit. */
    carried: number;
    /** Until then the relay is restarting: tried every RESTART_RETRY_MS, outside the limit. */
    readonly restartUntilUs: number;
    /** The restarting relay and its last session's draft, offered alone until restartUntilUs. */
    readonly restartHint: { readonly url: string; readonly draftVersion: DraftVersion } | null;
    restartAnnounced: boolean;
    /** Tries made: they alternate between the relay moved to and the configured one. */
    tries: number;
    timer: ReturnType<typeof setTimeout> | null;
    readonly closeReason: string;
  } | null = null;
  /** The last reconnect that succeeded: a session that closes soon after goes on with its backoff. */
  private reconnected: { attempt: number; atUs: number } | null = null;
  /** SUBSCRIBE_NAMESPACE following config.namespace on the current session. */
  private readonly follower = new NamespaceFollower({
    connection: () => this.connection,
    namespace: () => encodeNamespace(this.config.namespace, this.enc),
    now: () => this.clock.now(),
    onState: (state, detail) => this.emitter.emit('namespace_state', { type: 'namespace_state', state, detail }),
    canReestablish: (returnedAtUs) => this.mayReestablishOnNamespaceReturn(returnedAtUs),
    reestablish: () => this.reestablishOnNamespaceReturn(),
    resumeInSession: (catalogLost) => this.resumeOnNamespaceReturn(catalogLost),
    resumeHeld: () => this.holdWhileHidden(),
  });
  /** The catalog subscription that received PUBLISH_DONE, on its session. */
  private catalogEnded: { conn: MoqtConnection; requestId: bigint } | null = null;
  /** Last media object: media resuming after the namespace returns needs no re-establish. */
  private lastMediaArrivalUs = -Infinity;
  /** Delay before each reconnect attempt: the first is immediate; later attempts reuse the last. */
  private static readonly RECONNECT_DELAYS_MS = [0, 1_000, 2_000, 4_000, 8_000, 15_000];
  /** Attempts before giving up: about two minutes with the delays above. */
  private static readonly RECONNECT_MAX_ATTEMPTS = 12;
  /** A reconnected session that lasts this long starts the next reconnect's backoff over. */
  private static readonly RECONNECT_STABLE_US = 30_000_000;
  /** After a session whose GOAWAY named its own relay closes: the relay is tried this often... */
  private static readonly RESTART_RETRY_MS = 500;
  /** ...for this long. */
  private static readonly RESTART_RETRY_WINDOW_US = 10_000_000;
  /** The session whose GOAWAY named no other relay: that relay is restarting. */
  private restartingConn: MoqtConnection | null = null;
  /** Until then a migration off the restarting relay offers it only its session's draft. */
  private restartGoawayUntilUs = 0;
  /** Sessions whose transport negotiated a version by WebTransport protocol offer. */
  private readonly offerNegotiated = new WeakMap<MoqtConnection, boolean>();
  /** The relay URL each migrated session was opened on; the first session's is the configured one. */
  private readonly connUrls = new WeakMap<MoqtConnection, string>();

  private static readonly MAX_RECOVERY_PARKED_OBJECTS = 256;
  private static readonly MAX_RECOVERY_PARKED_BYTES = 4 * 1024 * 1024;
  private static readonly MAX_RECOVERY_PARKED_EVENTS = 64;
  private static readonly MAX_RECOVERY_PARKED_ALIASES = 64;
  private recoveryAttempted = false;
  /** The session that sent GOAWAY: it plays on until its replacement takes over, and takes no new requests. */
  private drainingConn: MoqtConnection | null = null;
  /** What request GOAWAYs naming another relay moved there; re-issued on this session if that move fails. */
  private leaving: {
    readonly conn: MoqtConnection; readonly uri: string;
    readonly media: Map<string, MovedTrack>; readonly catalog: boolean;
  } | null = null;
  /** The next try at leaving the draining session, after a failed one. */
  private goawayRetry: ReturnType<typeof setTimeout> | null = null;
  /** The draining session's media, until the replacement delivers the same tracks. */
  private bridge: { readonly conn: MoqtConnection; readonly media: SessionBridge } | null = null;
  /** How long the old session's last group may trail the new session's first. */
  private static readonly BRIDGE_TAIL_MS = 1_000;
  /** Final sets held for a report at most; older ones are dropped. */
  private static readonly ENDED_SETS_MAX = 256;
  /** Longest wait for a session's final reports before this end closes it, ms. */
  private static readonly FINAL_REPORT_MS = 1_000;
  /** Routing aliases of bridged tracks, clear of any a relay hands out in practice. */
  private nextBridgeAlias = 1n << 61n;
  /** Where a GOAWAY last moved the session; a reconnect alternates between it and the configured URL. */
  private movedToUrl: string | null = null;

  /** Tracks the session played when a migration committed; consumed by resumeMigratedMedia. */
  private migratedMedia: { video: string | undefined; audio: string | undefined } | null = null;

  /**
   * FAIL-CLOSED pre-alias stream lifecycle record: close events for streams
   * whose objects sit in `pendingObjectsByAlias`, replayed to the coordinator
   * at alias resolution so a pre-alias FIN/reset is not lost (the retained
   * chain needs POSITIVE clean-FIN evidence; a missing record therefore fails
   * closed — the chain is treated as not-clean, never as clean). Bounded FIFO:
   * eviction only removes positive evidence, which is also fail-closed.
   */
  private readonly pendingStreamEvents =
    new Map<MoqtConnection, Map<bigint, { error: number | undefined; terminal: DataStreamTerminal }>>();
  private static readonly MAX_PENDING_STREAM_EVENTS = 64;

  private pendingStreamEventCount(): number {
    let n = 0;
    for (const perConn of this.pendingStreamEvents.values()) n += perConn.size;
    return n;
  }
  /** GOAWAY quarantine: old (connection, catalog) delivery dropped regardless
   *  of generation — the old generation stays authoritative until migration
   *  commits, so inertness must not rely on the generation guard. */
  private readonly catalogQuarantinedConns = new WeakSet<MoqtConnection>();

  /**
   * Server-assigned Track Alias for the catalog subscription.
   * Set when SUBSCRIBE_OK arrives for the catalog request ID.
   * Data objects carry trackAlias (not requestId), so this is
   * what we match against in onObject routing.
   * @see draft-ietf-moq-transport-16 §9.10 (SUBSCRIBE_OK assigns Track Alias)
   */
  private catalogTrackAlias: bigint | null = null;

  /** Whether the first catalog object has been received. */
  private catalogReceived = false;

  /** Pending catalog-subscribe retry timer; null when none is pending. */
  private catalogSubscribeRetryTimer: ReturnType<typeof setTimeout> | null = null;
  /** Subscribe-only catalog: the wait for a re-sent catalog before fetching the Largest group. */
  private subscribeCatalogFetchTimer: ReturnType<typeof setTimeout> | null = null;

  /** Shortest delay before re-issuing a refused catalog SUBSCRIBE. */
  private static readonly CATALOG_SUBSCRIBE_RETRY_MS = 1_000;

  /** Stream resets by which a publisher gives up on a group for this subscriber. */
  private static readonly SKIP_RESET_CODES: ReadonlySet<bigint> = new Set([
    StreamResetCode18.CANCELLED, StreamResetCode18.DELIVERY_TIMEOUT,
    StreamResetCode18.TOO_FAR_BEHIND, StreamResetCode18.EXCESSIVE_LOAD,
  ].map(BigInt));

  /** A first resubscribe waits up to this long, so viewers ended together don't return together. */
  private static readonly RESUBSCRIBE_SPREAD_MS = 1_000;

  /** How long a session keeps retrying a SUBSCRIBE refused with a Retry Interval. */
  private static readonly REFUSAL_LIMIT_MS = 300_000;

  /** Media tracks being refused with a Retry Interval, with nothing else playing their media type. */
  private readonly mediaRefusals = new Map<string, {
    readonly conn: MoqtConnection;
    readonly sinceMs: number;
    timer: ReturnType<typeof setTimeout> | null;
  }>();

  /** A group a publisher gave up on with a stream reset, per track alias: a newer one after it is a skip. */
  private readonly abandonedMediaGroup = new Map<bigint, bigint>();

  /** The current run of catalog refusals carrying a Retry Interval; null when none. */
  private catalogRefusal: {
    readonly conn: MoqtConnection;
    readonly sinceMs: number;
    readonly code: bigint;
    readonly reason: string;
    readonly retryAtMs: number;
  } | null = null;

  /** Stored catalog state for track switching. */
  private _catalogState: CatalogState | null = null;

  /**
   * Track Namespaces the peer has announced via control-stream
   * PUBLISH_NAMESPACE. Keyed by the publisher's request ID. Used to
   * suppress duplicate `namespace_announced` events on retransmits.
   *
   * @see draft-ietf-moq-transport-16 §6.2, §9.20
   */
  private readonly announcedNamespaces = new Map<bigint, Uint8Array[]>();

  /**
   * Pending track switch — defers old subscription teardown until the
   * new track's keyframe is ready (make-before-break switching).
   * @see draft-ietf-moq-msf-00 §4.2 (clean switch at group boundaries)
   */
  private pendingVideoSwitch: {
    oldRequestId: bigint;
    oldTrackName: string;
    newTrackName: string;
    newRequestId: bigint;
    newTrackPackaging: TrackPackaging;
    /** Carried from `selectVideoTrack` so commit/abort events report it. */
    reason: string;
    /** ABR direction — set by ABR/recovery paths for deferred commit. */
    abrAction?: 'downshift' | 'upshift';
    /** Set when the new track is in another view (altGroup) or program (renderGroup). */
    viewChange?: { readonly from: number | undefined; readonly to: number | undefined };
    /** This switch is the video leg of the pending program switch. */
    programLeg?: boolean;
  } | null = null;

  /**
   * True while `selectVideoTrack` awaits (init prefetch, SUBSCRIBE) before its
   * pending switch is recorded — a second switch must not start meanwhile.
   */
  private videoSwitchStarting = false;
  /** Target of the switch `videoSwitchStarting` guards (a repeat request for it is a no-op). */
  private videoSwitchStartingTarget: string | null = null;
  private videoSwitchStartingReason: string | null = null;
  /** Settles when the video switch now starting has started or failed. */
  private videoSwitchStart: Promise<void> | null = null;
  /** Video tracks found not to decode here; never switched to again this session. */
  private readonly undecodableVideoTracks = new Set<string>();
  /** The video track played before the current one, for leaving an undecodable track. */
  private previousVideoTrack: string | undefined;

  /** In-flight audio track switch (`selectAudioTrack`), until its new track commits. */
  private pendingAudioSwitch: PendingAudioSwitch | null = null;

  /** In-flight program switch (`selectProgram`), until every track settles. */
  private pendingProgramSwitch: PendingProgramSwitch | null = null;

  /**
   * Staging buffer for new-track objects during make-before-break switch.
   * Objects accumulate here until a keyframe (objectId === 0n) arrives,
   * then all are fed to the pipeline in order on switch completion.
   * LOC pipeline path.
   */
  private switchStagingBuffer: Array<{ obj: MoqtObject; headers: LocHeaders | undefined; keyframe: boolean }> = [];

  /**
   * Staging buffer for new-track CMAF objects during make-before-break.
   * Without this, both old- and new-track segments hit MSE during the
   * overlap window — the resulting splice churn evicts decoder reference
   * frames and only keyframes from the new track decode.
   */
  private cmafSwitchStagingBuffer: Array<{
    trackName: string;
    mediaType: 'video' | 'audio';
    groupId: bigint;
    subgroupId: bigint | undefined;
    payload: Uint8Array;
  }> = [];

  /** Timeout for keyframe arrival during make-before-break switch. */
  private switchStagingTimeout: ReturnType<typeof setTimeout> | null = null;
  /** No-data guard of the pending video switch (see SWITCH_NO_DATA_TIMEOUT_MS). */
  private switchNoDataTimeout: ReturnType<typeof setTimeout> | null = null;

  /**
   * True from the moment `completePendingVideoSwitch` starts until its
   * async tail (changeType + staged-flush) finishes. While set:
   *   - re-entry into `completePendingVideoSwitch` is a no-op (guards
   *     against the keyframe-detect path firing multiple times during
   *     the async window).
   *   - `pendingVideoSwitch` stays set, so further new-track objects
   *     keep getting staged. They get flushed (in arrival order, after
   *     the keyframe) when the .then fires.
   *
   * Without this, new-track P-frames that arrive between the sync part
   * of `completePendingVideoSwitch` and its async tail bypass staging
   * and end up in the MseMediaSource's back-pressure queue, ahead of the
   * staged keyframe — the decoder then sees P-frames first and chokes
   * with PIPELINE_ERROR_DECODE.
   */
  private switchInProgress = false;


  /**
   * Whether pipelines/CommandDispatcher have been created.
   * Guards against double-creation when knownTracks pre-creates them
   * before catalog arrives.
   * @see DESIGN-production-readiness.md §2 (TTFF optimization)
   */
  private pipelinesCreated = false;
  private _destroyed = false;

  /**
   * Active media subscriptions: requestId → track info.
   * Used by play()/pause() to send REQUEST_UPDATE.
   * @see draft-ietf-moq-transport-16 §9.11 (REQUEST_UPDATE)
   */
  private readonly activeSubscriptions = new Map<
    bigint,
    {
      trackName: string;
      mediaType: 'video' | 'audio' | 'mediatimeline' | 'eventtimeline';
      trackAlias: bigint | null;
      /** DYNAMIC_GROUPS = 1 on the track (draft-22 §10.6). */
      dynamicGroups?: true;
      /** Largest Group ID received; kept only for dynamic-group video. */
      largestGroup?: bigint;
    }
  >();

  /**
   * Media-liveness: per-track starvation detection + restart ladder.
   * The gap detector handles gaps BETWEEN arrivals; this handles NO
   * arrivals (transport stream death, relay restart). null when disabled
   * (livenessTimeoutMs: 0).
   */
  private livenessMonitor: MediaLivenessMonitor | null = null;

  /**
   * streamId to track alias and group for SUBGROUP data streams only. Lets a stream
   * reset shorten the owning track's liveness fuse (§10.4.3 resets are
   * otherwise normal) and invalidate its LOCMAF reference (§3).
   * Fetch streams and datagrams never enter this map.
   */
  private readonly subgroupStreams = new Map<bigint, { trackAlias: bigint; groupId: bigint }>();

  /**
   * Restart-ladder state per track, keyed `${mediaType}:${trackName}`
   * (survives requestId/alias changes across full resubscribes).
   */
  private readonly livenessRestarts = new Map<string, {
    attempts: number;
    active: boolean;
    cancelled: boolean;
  }>();

  /** PUBLISH_DONE resubscribe backoff per track name; at most one pending retry each. */
  private readonly publishDoneRetries = new Map<string, {
    attempts: number;
    lastDoneAtMs: number;
    timer: ReturnType<typeof setTimeout> | null;
    /** The session the pending retry was scheduled on. */
    conn: MoqtConnection | null;
  }>();

  /** Listed tracks refused as not existing since their last SUBSCRIBE_OK; reported once per session. */
  private readonly refusedTracks = new Map<string, { conn: MoqtConnection | null; refusals: number; sinceMs: number }>();

  /**
   * Media subscriptions pending SUBSCRIBE_OK: requestId → track info.
   * Registration in SubscriptionManager is deferred until SUBSCRIBE_OK
   * provides the server-assigned Track Alias.
   * @see draft-ietf-moq-transport-16 §9.10 (Track Alias in SUBSCRIBE_OK)
   */
  private readonly pendingMediaSubs = new Map<
    bigint,
    { trackName: string; mediaType: 'video' | 'audio' | 'mediatimeline' | 'eventtimeline'; packaging?: TrackPackaging;
      initConfig?: Uint8Array }
  >();
  private _mediaSubsExpected = 0;
  private _mediaSubsOk = 0;
  private _mediaSubsFailed = 0;

  /**
   * What each media SUBSCRIBE put on the wire, by requestId, so a refusal
   * can report the exact namespace and track bytes sent. Bounded FIFO.
   */
  private readonly mediaSubWire = new Map<bigint, string>();
  private static readonly MEDIA_SUB_WIRE_MAX = 32;

  /** Remember one SUBSCRIBE's wire detail, evicting the oldest past the cap. */
  private recordMediaSubWire(requestId: bigint, detail: string): void {
    this.mediaSubWire.set(requestId, detail);
    while (this.mediaSubWire.size > MoqtPlayer.MEDIA_SUB_WIRE_MAX) {
      const oldest = this.mediaSubWire.keys().next();
      if (oldest.done) break;
      this.mediaSubWire.delete(oldest.value);
    }
  }

  /**
   * Active fetches: requestId → track info for routing fetch objects.
   * @see draft-ietf-moq-transport-16 §9.16 (FETCH)
   */
  private readonly activeFetches = new Map<
    bigint,
    { trackName: string; mediaType: 'video' | 'audio'; subscriptionRequestId: bigint | null; trackAlias: bigint | null; warmStart?: boolean }
  >();

  /**
   * Pending TRACK_STATUS queries: requestId → { resolve, reject }.
   * @see draft-ietf-moq-transport-16 §9.19
   */
  private readonly pendingTrackStatuses = new Map<
    bigint,
    { resolve: (result: TrackStatusResult) => void; reject: (error: Error) => void }
  >();

  /**
   * Pending {@link fetchCatalog} promises keyed by FETCH request ID.
   *
   * Self-contained one-shot lifecycle — does not share state with the
   * running catalog (`catalogManager` / `_catalogState`). Each entry
   * also owns a timeout handle so the promise is guaranteed to settle.
   *
   * @see draft-ietf-moq-transport-16 §9.16 (FETCH)
   */
  private readonly pendingCatalogFetches = new Map<
    bigint,
    {
      resolve: (state: CatalogState) => void;
      reject: (error: Error) => void;
      timeout: ReturnType<typeof setTimeout>;
      /** An open-ended range: cancel what is left once the first object settles it. */
      cancelOnSettle?: boolean;
      /** Receives each fetched object's payload, in order. */
      onPayload?: (payload: Uint8Array) => void;
      /** Takes every object until the stream ends, through one per-call manager. */
      whole?: { manager: CatalogManager; state: CatalogState | null };
    }
  >();

  /**
   * Map from FETCH data stream ID → request ID for in-flight catalog
   * fetches. Populated when `onDataStream` fires for a FETCH header
   * whose requestId is in `pendingCatalogFetches`. Used by `onObject`
   * to route the object to the right pending resolver.
   *
   * Kept separate from {@link fetchStreamAliases} (which serves media
   * fetches) so the catalog path doesn't need a synthetic media alias.
   */
  private readonly catalogFetchStreams = new Map<bigint, bigint>();

  /**
   * Confirmed FETCH stream -> alias routing. Streams waiting for their
   * subscription's SUBSCRIBE_OK stay in pendingFetchStreams instead.
   * @see draft-ietf-moq-transport-16 §10.4.4 (FETCH_HEADER)
   */
  private readonly fetchStreamAliases = new Map<bigint, bigint>();

  /**
   * Fetch stream → FETCH request ID, so a stream FIN/reset can clean up the
   * matching {@link activeFetches} entry (a fetch is complete when its single
   * data stream ends, §9.16.3).
   */
  private readonly fetchStreamRequestIds = new Map<bigint, bigint>();

  /**
   * FETCH data streams whose request or subscription alias is not yet known.
   * §9.16.3 allows fetch data at any time relative to
   * FETCH_OK — which can beat the joiningFetch()/fetch() promise continuation
   * that registers the fetch. Objects buffer here (bounded) and replay
   * through the normal alias remap once the fetch is registered; they are
   * NEVER routed under their wire trackAlias 0.
   */
  private readonly pendingFetchStreams = new Map<
    bigint,
    { requestId: bigint; objects: MoqtObject[]; bytes: number; terminal?: DataStreamTerminal }
  >();

  /**
   * FETCH request IDs refused by REQUEST_ERROR BEFORE the fetch()/
   * joiningFetch() continuation registered them (§9.16.3 races). Registration
   * consults this so a refused request is never resurrected. Bounded FIFO.
   */
  private readonly refusedFetchRequests = new Map<bigint, { reason: string; code: bigint }>();
  private static readonly MAX_REFUSED_FETCHES = 16;
  /**
   * FETCH request IDs whose ownership was ROLLED BACK after an ambiguous send
   * failure (bytes may have reached the peer): late data streams for these
   * are tombstoned (droppedFetchStreams) rather than parked as unowned
   * pending streams. Bounded FIFO; reclaimed at migration/destroy — the
   * defined lifecycle boundary. */
  private readonly quarantinedFetchRequests = new Set<bigint>();
  private static readonly MAX_QUARANTINED_FETCHES = 16;

  private quarantineFetchRequest(reqId: bigint): void {
    this.activeFetches.delete(reqId);
    for (const [streamId, requestId] of this.fetchStreamRequestIds) {
      if (requestId !== reqId) continue;
      this.fetchStreamRequestIds.delete(streamId);
      this.fetchStreamAliases.delete(streamId);
      this.droppedFetchStreams.add(streamId);
    }
    if (this.quarantinedFetchRequests.size >= MoqtPlayer.MAX_QUARANTINED_FETCHES) {
      const oldest = this.quarantinedFetchRequests.values().next().value;
      if (oldest !== undefined) this.quarantinedFetchRequests.delete(oldest);
    }
    this.quarantinedFetchRequests.add(reqId);
    // Streams already parked for it become tombstoned; their buffered objects die.
    for (const [streamId, pending] of this.pendingFetchStreams) {
      if (pending.requestId === reqId) {
        this.pendingFetchStreams.delete(streamId);
        if (pending.terminal === undefined) this.droppedFetchStreams.add(streamId);
      }
    }
  }
  /** Entry-count bound for pendingFetchStreams (FIFO eviction of the oldest). */
  private static readonly MAX_PENDING_FETCH_STREAMS = 8;
  private static readonly MAX_PENDING_FETCH_BYTES = 4 * 1024 * 1024;

  /** Release a request's routing only on the session that created it. */
  private retireMediaSubscription(requestId: bigint, conn: MoqtConnection) {
    if (conn !== this.connection) return undefined;
    this.deliveryTimeoutDue.delete(requestId);
    this.settleParkedOwnership(requestId, null, conn);
    const sub = removeSubscription(requestId, {
      activeSubscriptions: this.activeSubscriptions,
      pendingMediaSubs: this.pendingMediaSubs,
      subscriptionManager: this.subscriptionManager,
    });
    this.endSubscription(conn, requestId, { state: 'done' });
    if (sub?.trackAlias != null) this.abandonedMediaGroup.delete(BigInt(sub.trackAlias));
    if (sub?.trackAlias != null && this.subscriptionManager?.getMediaType(sub.trackAlias) === undefined) {
      this.pendingObjectsByAlias.delete(sub.trackAlias);
    }
    for (const [fetchId, info] of this.activeFetches) {
      if (info.subscriptionRequestId === requestId) this.quarantineFetchRequest(fetchId);
    }
    return sub;
  }

  /**
   * Tombstones for discarded fetch streams: their later objects
   * must be swallowed (a fetch stream's wire trackAlias is 0, which can
   * collide with a real alias-0 subscription). Entries clear on FIN/reset,
   * so the set is bounded by the peer's concurrently-open streams.
   */
  private readonly droppedFetchStreams = new Set<bigint>();

  /**
   * Media timeline state — populated when catalog contains a mediatimeline track.
   * Enables seek() via PTS→location lookup.
   * @see draft-ietf-moq-msf-00 §7 (Media Timeline track)
   */
  private timelineState: TimelineState | null = null;

  /**
   * Request ID of the timeline subscription (to exclude from seek REQUEST_UPDATE).
   */
  private timelineRequestId: bigint | null = null;

  /** TextEncoder for namespace/name byte encoding. */
  private readonly enc = new TextEncoder();

  constructor(config: MoqtPlayerConfig) {
    // Validate + merge defaults — bad config fails fast, not 30 seconds into a stream.
    validateConfig(config);
    this.config = { ...DEFAULT_PLAYER_CONFIG, ...config };
    // Default clock: performance.now() in microseconds.
    // Must match the CanvasRenderer's rAF-driven renderTick(performance.now() * 1000)
    // to ensure render time domains are consistent.
    this.clock = this.config.clock ?? { now: () => performance.now() * 1000 };
    const logging = loggerFor(this.config);
    this.log = logging.log;
    this.infoLoggingEnabled = logging.infoLoggingEnabled;

    // Watchdog: detect "nothing happened" scenarios.
    // Fires timeout/warning events when expected lifecycle events don't arrive.
    this.watchdog = new WatchdogController({
      onTimeout: (e) => {
        if (e.event === 'catalog_received') {
          // An empty track and the peer's retry delay are intentional waits,
          // not failed delivery. A deadline alone cannot reject a valid
          // progressing fetch or replace the MSF-01 bootstrap procedure.
          if (this._destroyed || this.isTerminalState() || this.catalogReceived
              || this.catalogSubscribeRetryTimer !== null
              || this.catalogBootstrapCoord?.phase === 'empty-wait') return;
          this.emitError(createPlayerError(
            'transient', 'catalog', PlayerErrorCode.CATALOG_WAIT_TIMEOUT,
            `Still waiting for a complete catalog after ${e.elapsedMs}ms`,
            { context: { bootstrapPhase: this.catalogBootstrapCoord?.phase ?? 'subscribe', elapsedMs: e.elapsedMs } },
          ));
          return;
        }
        // CMAF bootstrap deadlines ESCALATE (fatal); all other
        // expectations keep the historical diagnostic-only behavior.
        if (e.event === 'cmaf_init' || e.event === 'cmaf_first_frame') {
          // Browsers (Chrome in particular) defer a media element's resource
          // load — for MSE, the MediaSource attachment that fires
          // `sourceopen` — while the document is hidden (background tab), and
          // resume it when the tab becomes visible. Until then no SourceBuffer
          // exists and nothing can render, no matter how healthy delivery is.
          // That is not a codec/init mismatch: suspend the deadline instead of
          // escalating, and re-arm it fresh once the document is visible.
          if (e.event === 'cmaf_first_frame' && this.documentHidden()) {
            this.deferCmafFirstFrameDeadline(e.timeoutMs);
            return;
          }
          if (e.event === 'cmaf_first_frame') {
            this.cmafFirstFrameDeadlineStartedAt = undefined;
            this.cmafFirstFrameHiddenAt = undefined;
          }
          this.removeVisibilityListenerIfIdle();
          const detail = e.event === 'cmaf_init'
            ? 'CMAF media arriving but no init segment materialized (initData / initTrack / in-band ftyp+moov)'
            : 'CMAF MediaSource initialized but no frame rendered (init/codec mismatch?)';
          this.emitError(createPlayerError(
            'fatal', 'catalog', PlayerErrorCode.CMAF_INIT_TIMEOUT,
            `${detail} within ${e.timeoutMs}ms`,
          ));
          if (!this.isTerminalState()) this.transitionState(PlayerState.ERROR);
          this.stopTicking();
          return;
        }
        this.log.warn('Watchdog timeout: %s after %dms', e.event, e.elapsedMs);
        // Through the queue like every other publication: emitting directly
        // would let a re-entrant listener here reorder state events.
        this.announceState(this.state, this.state); // state doesn't change — diagnostic only
      },
      onWarning: (e) => {
        this.log.info('Watchdog waiting: %s (%dms/%dms)', e.event, e.elapsedMs, e.timeoutMs);
      },
    });

    // Media-liveness monitor: detects per-track delivery starvation while
    // PLAYING and drives the restart ladder. Complements (does not replace)
    // the gap detector, which only handles gaps BETWEEN arrivals.
    if (this.config.livenessTimeoutMs! > 0) {
      this.livenessMonitor = new MediaLivenessMonitor({
        livenessTimeoutMs: this.config.livenessTimeoutMs!,
        resetProbeMs: this.config.livenessResetProbeMs!,
        onStarved: (track, starvedForMs, healthyForMs) => {
          void this.handleTrackStarvation(track, starvedForMs, healthyForMs);
        },
      });
    }
  }

  // ─── Capability Detection ──────────────────────────────────

  /**
   * Quick check: can this environment run MoQ playback?
   * Call before creating a player instance.
   *
   * @see DESIGN-browser-adapter-gaps.md §6
   */
  static isSupported(): boolean {
    return detectSupport().supported;
  }

  /**
   * Detailed capability report for the current environment.
   * Use to decide fallback strategy or show appropriate UI.
   *
   * @see DESIGN-browser-adapter-gaps.md §6
   */
  static checkSupport(): SupportReport {
    return detectSupport();
  }

  /** Current player state. */
  get state(): PlayerStateValue {
    return this.stateMachine.state;
  }

  /**
   * Historical video draw evidence, not an advancing content playhead.
   * Null after destruction or without renderer support (including MSE).
   */
  get videoPresentation(): VideoPresentation | null {
    if (this._destroyed) return null;
    const observation = this.commandDispatcher?.videoPresentation ?? null;
    return this._destroyed ? null : observation;
  }

  /**
   * Pipeline readiness level — indicates how far along the player is
   * in establishing playback. Useful for diagnosing "stuck" states.
   *
   * - 0 = HAVE_NOTHING — no catalog, no media
   * - 1 = HAVE_CATALOG — catalog received, tracks known
   * - 2 = HAVE_MEDIA — media objects arriving
   *
   * Unlike the player `state` which is about intent (playing/paused),
   * readyState is about data availability. A player can be in state
   * "playing" but readyState 0 (subscribed but no data arriving).
   */
  get readyState(): number {
    if (this._stats.snapshot().objectsReceived > 0) return 2; // HAVE_MEDIA
    if (this.catalogReceived) return 1; // HAVE_CATALOG
    return 0; // HAVE_NOTHING
  }

  /** Human-readable label for the current readyState. */
  get readyStateLabel(): string {
    switch (this.readyState) {
      case 0: return 'HAVE_NOTHING';
      case 1: return 'HAVE_CATALOG';
      case 2: return 'HAVE_MEDIA';
      default: return 'UNKNOWN';
    }
  }

  /**
   * Aggregate stats snapshot — polled QoE metrics.
   *
   * Returns a frozen plain object. Each call reflects current state.
   * @see draft-jennings-moq-metrics-02 (informational)
   */
  get stats(): Readonly<PlayerStats> {
    // LOC timing gauges sampled at snapshot time (null on the CMAF path):
    // the live adaptive gap fuse and the render cushion actually applied
    // (same formula as recomputeVideoRenderTime — observability only).
    const gapUs = this.videoPipeline?.effectiveGapTimeoutUs;
    const locGauges = gapUs !== undefined ? {
      videoEffectiveGapTimeoutMs: gapUs / 1000, // raw adaptive fuse
      renderCushionMs: (this.getRenderCushionUs?.() ?? computePlaybackDelayUs(gapUs, this._handshakeRttMs)) / 1000,
      audioLateDrops: this.audioPipeline?.lateAudioDrops ?? null,
    } : undefined;
    // The policy of the path that renders video: LOC when there is a LOC video pipeline, else MSE.
    const locLatency = this.latencyPolicy?.stats ?? null;
    const mseLatency = this.mediaSource?.latencyStats?.() ?? null;
    const latency = this.videoPipeline ? locLatency ?? mseLatency : mseLatency ?? locLatency;
    return Object.freeze(this._stats.snapshot(locGauges, latency));
  }

  /**
   * Known duration of the content in milliseconds.
   *
   * Returns `trackDuration` from the catalog for VOD content (§5.1.37),
   * or the extent of the media timeline entries for live DVR.
   * Returns `undefined` if no duration is known.
   *
   * @see draft-ietf-moq-msf-00 §5.1.37 (trackDuration)
   * @see draft-ietf-moq-msf-00 §7 (Media Timeline for live DVR extent)
   */
  get duration(): number | undefined {
    return this.timelineState ? getTimelineDuration(this.timelineState) : undefined;
  }

  /**
   * Whether seek() is available — true when timeline entries have been loaded.
   * @see draft-ietf-moq-msf-00 §7 (Media Timeline track)
   */
  get seekable(): boolean {
    return this.timelineState !== null && this.timelineState.entries.length > 0;
  }

  /** The catalog retrieval step (SUBSCRIBE + Joining FETCH ladder); null in subscribe-only mode. */
  get catalogBootstrapPhase(): BootstrapPhase | null {
    return this.catalogBootstrapCoord?.phase ?? null;
  }

  /** The refused catalog SUBSCRIBE being retried, or null. `retryAtMs` is on the `Date.now()` clock. */
  get catalogRetry(): { readonly code: bigint; readonly reason: string; readonly retryAtMs: number } | null {
    const refusal = this.catalogRefusal;
    return refusal && refusal.conn === this.connection && !this.isTerminalState() ? refusal : null;
  }

  /** The followed namespace's state, or null when not following (config `followNamespace`). */
  get namespaceState(): NamespaceState | null {
    return this.follower.state;
  }

  /** The SUBSCRIBEs this player holds: the catalog's and each media track's. */
  get subscriptions(): readonly SubscriptionStatus[] {
    const forward = this.stateMachine.state !== PlayerState.PAUSED;
    const out: SubscriptionStatus[] = [];
    if (this.catalogRequestId !== null) {
      out.push({
        trackName: catalogTrackName(),
        kind: 'catalog',
        requestId: this.catalogRequestId,
        alias: this.catalogTrackAlias,
        established: this.catalogTrackAlias !== null,
        // Pause updates media subscriptions only.
        forward: true,
      });
    }
    for (const [requestId, sub] of this.activeSubscriptions) {
      const established = !this.pendingMediaSubs.has(requestId);
      out.push({
        trackName: sub.trackName,
        kind: sub.mediaType,
        requestId,
        alias: established ? sub.trackAlias : null,
        established,
        forward,
      });
    }
    return out;
  }

  // ─── Track switching (§5.1.19 altGroup, §4.2 group boundaries) ───

  /** Catalog video views for selecting videoAltGroup on a new player. */
  get availableVideoGroups(): AltGroup[] {
    const tracks = this._catalogState?.tracks.filter(t => t.role === 'video' && isTrackPackagingSupported(t)) ?? [];
    return groupByAlt(tracks).groups.map(group => ({
      altGroup: group.altGroup, tracks: group.tracks.map(track => ({ ...track })),
    }));
  }

  /**
   * Available video tracks: the quality alternatives of the current view
   * (altGroup), or every video track when the catalog has no altGroups.
   * Sorted by bitrate descending (highest first).
   * Empty before catalog is received.
   * @see draft-ietf-moq-msf-00 §5.1.19 (altGroup)
   */
  get availableVideoTracks(): VideoTrackInfo[] {
    if (!this.qualityController || this.config.disableVideo) return [];
    const alts = this.qualityController.allAlternatives;
    return [...alts].map(t => defined({
      name: t.name,
      width: t.width,
      height: t.height,
      bitrate: t.bitrate,
      codec: t.codec,
      label: t.label,
      lang: t.lang,
      altGroup: t.altGroup,
      renderGroup: t.renderGroup,
    }));
  }

  /** Whether automatic quality switching (ABR) is on — off after a manual `selectVideoTrack()`. */
  get autoQuality(): boolean {
    return this.qualityController?.isAutoQuality ?? this.config.autoQuality !== false;
  }

  /**
   * Enable or disable automatic quality switching (ABR).
   * When disabled, the player stays at the current quality until
   * selectVideoTrack() is called manually.
   */
  setAutoQuality(enabled: boolean): void {
    if (!this.qualityController) return;
    if (enabled) {
      this.qualityController.unlockAuto();
    } else {
      this.qualityController.lockManual();
    }
  }

  /**
   * Apply playback settings to the running session in place: the LOC render
   * cushion and smooth policy, catch-up, the MSE target and latency policy,
   * the delivery timeout (REQUEST_UPDATE), the log level, and whether analytics
   * reports go out. The merged config is validated as at construction; an invalid
   * one throws and changes nothing. Before pipelines exist the config alone
   * changes, and they are built from it.
   */
  updatePlayback(settings: PlaybackSettings): void {
    const merged: Record<string, unknown> = { ...this.config };
    for (const key of PLAYBACK_KEYS) {
      if (!(key in settings)) continue;
      const value = settings[key];
      if (value === undefined) delete merged[key];
      else merged[key] = value;
    }
    const next = { ...DEFAULT_PLAYER_CONFIG, ...merged } as MoqtPlayerConfig;
    validateConfig(next);
    const prev = this.config;
    this.config = next;
    const changed = (...keys: Array<typeof PLAYBACK_KEYS[number]>): boolean => keys.some((k) => prev[k] !== next[k]);

    if (changed('logLevel')) {
      const logging = loggerFor(next);
      this.log = logging.log;
      this.infoLoggingEnabled = logging.infoLoggingEnabled;
    }
    if (changed('targetLatencyMs', 'maxCatchUpRate')) {
      this.syncController?.setCatchUp(next.targetLatencyMs, next.maxCatchUpRate);
    }
    if (changed('deliveryTimeoutMs')) {
      for (const requestId of [...this.activeSubscriptions.keys()]) this.applyDeliveryTimeout(requestId);
    }
    const targetMs = next.targetLatencyMs ?? this.catalogTargetLatencyMs ?? undefined;
    if (changed('targetLatencyMs', 'latencyMode', 'smoothFloorMs', 'smoothCeilingMs',
      'renderCushionFloorMs', 'renderCushionMaxMs') && this.applyLocPlayout) {
      const beforeUs = this.getRenderCushionUs?.() ?? 0;
      this.latencyPolicy = this.applyLocPlayout(next, this.catalogTargetLatencyMs ?? undefined) ?? null;
      const heldUs = this.getRenderCushionUs?.() ?? 0;
      if (heldUs > beforeUs) this.raiseHold = { untilUs: this.clock.now() + heldUs, heldUs };
    }
    if (changed('targetLatencyMs', 'latencyMode', 'smoothFloorMs', 'smoothCeilingMs')) {
      this.mediaSource?.setLatency?.({
        mode: next.latencyMode ?? 'live',
        floorSec: (next.smoothFloorMs ?? SMOOTH_FLOOR_MS) / 1000,
        ceilingSec: (next.smoothCeilingMs ?? SMOOTH_CEILING_MS) / 1000,
      });
      if (targetMs !== undefined) this.mediaSource?.setTargetAheadSec?.(targetMs / 1000);
    }
    // Audio repair runs in smooth only, with a deadline from the floor; a new one starts on the next datagram.
    if ((changed('latencyMode') && next.latencyMode !== 'smooth') || changed('smoothFloorMs')) {
      this.audioRepair?.reset();
      this.audioRepair = null;
      this.audioRepairAlias = null;
      this.audioPipeline?.setMinGapTimeoutUs(0);
    }
    if ((prev.analytics === true) !== (next.analytics === true)) {
      if (next.analytics !== true) this.stopAnalytics();
      else if (this._catalogState) this.maybeStartAnalytics(this._catalogState);
    }
    if ((prev.analytics === false) !== (next.analytics === false)) {
      if (next.analytics === false) {
        for (const conn of [...this.sessionTracks.keys()]) this.endSessionTrack(conn);
      } else if (this.connection) {
        this.startSessionAnalytics(this.connection);
      }
    }
  }

  /**
   * Video views of the current program — one per altGroup, in catalog order.
   * Distinct altGroups carry different content (e.g. camera angles, or
   * landscape and portrait canvases); each view's tracks are its quality
   * alternatives. Empty when the catalog has no altGroups (a single implicit
   * view). `label` is the catalog label of the view's first track.
   * @see draft-ietf-moq-msf-00 §5.1.19 (altGroup)
   */
  get availableViews(): VideoViewInfo[] {
    if (!this.qualityController || this.config.disableVideo) return [];
    return this.qualityController.views.map(v => defined({
      altGroup: v.altGroup,
      renderGroup: v.renderGroup,
      label: v.tracks.find(t => t.label !== undefined)?.label,
      width: v.tracks[0]?.width,
      height: v.tracks[0]?.height,
      tracks: v.tracks.map(t => t.name),
    }));
  }

  /** altGroup of the view being played, or undefined without altGroups or video. */
  get currentView(): number | undefined {
    return this.config.disableVideo ? undefined : this.qualityController?.currentView;
  }

  /**
   * Switch to another video view (altGroup). Audio is untouched. ABR keeps
   * running inside the new view, starting at the level closest to the current
   * one. The switch is make-before-break: the old view keeps playing until
   * the new view's next group starts, then `view_changed` fires.
   *
   * @throws If the view is unknown or has no playable track
   * @see draft-ietf-moq-msf-00 §5.1.19 (altGroup)
   */
  async selectView(altGroup: number): Promise<void> {
    if (!this.qualityController) throw new Error('Cannot switch view: player not loaded');
    if (this.config.disableVideo || this.activeTrackName('video') === undefined) {
      throw new Error('Cannot switch view: video is not playing');
    }
    const pending = this.pendingVideoSwitch;
    if (pending || this.switchInProgress || this.videoSwitchStarting) {
      const target = pending?.newTrackName ?? this.videoSwitchStartingTarget;
      if (target !== null && target !== undefined && this.qualityController.viewOf(target) === altGroup) return;
      throw new Error('Cannot switch view: a video track switch is already in progress');
    }
    if (altGroup === this.qualityController.currentView) return;
    const track = this.qualityController.peekViewTrack(altGroup);
    if (!track) throw new Error(`Unknown or unplayable video view: altGroup ${altGroup}`);
    await this.selectVideoTrack(track.name, 'view');
  }

  // ─── Audio tracks and programs (lang, §5.1.18 renderGroup) ───

  /**
   * Audio tracks of the current program, in catalog order. Several entries
   * sharing an altGroup are usually languages, told apart by `lang`; `label`
   * is present only where the publisher set one (a UI can fall back to
   * `Intl.DisplayNames` on `lang`, then to the name).
   */
  get availableAudioTracks(): AudioTrackInfo[] {
    if (!this.qualityController || this.config.disableAudio) return [];
    return this.qualityController.audioTracks.map(t => defined({
      name: t.name,
      codec: t.codec,
      bitrate: t.bitrate,
      samplerate: t.samplerate,
      channelConfig: t.channelConfig,
      lang: t.lang,
      label: t.label,
      altGroup: t.altGroup,
      renderGroup: t.renderGroup,
    }));
  }

  /** Name of the video track being played (committed), or undefined before selection / without video. */
  get currentVideoTrack(): string | undefined {
    return this.config.disableVideo ? undefined : this.qualityController?.currentVideoTrack?.name;
  }

  /** Name of the audio track being played, or undefined before selection / without audio. */
  get currentAudioTrack(): string | undefined {
    return this.config.disableAudio ? undefined : this.qualityController?.currentAudioTrack?.name;
  }

  /**
   * Programs of the catalog — one per renderGroup, in catalog order: sets of
   * tracks meant to be rendered together (tracks without a renderGroup are
   * part of every program). Empty when the catalog has no renderGroups.
   * The catalog carries no program name, so naming them is up to the UI.
   * @see draft-ietf-moq-msf-00 §5.1.18 (renderGroup)
   */
  get availablePrograms(): ProgramInfo[] {
    if (!this.qualityController) return [];
    return this.qualityController.programs.map(p => ({
      renderGroup: p.renderGroup,
      tracks: p.tracks.map(t => t.name),
    }));
  }

  /** renderGroup of the program being played, or undefined without renderGroups. */
  get currentProgram(): number | undefined {
    return this.qualityController?.currentProgram;
  }

  /**
   * Switch to another program (renderGroup): video and audio together. The
   * video goes to the program's first view at the current ABR level; audio
   * keeps the current language when the program has it. `program_changed`
   * fires once every track that changes has committed — at once when the
   * program shares all playing tracks with the current one.
   *
   * @throws If the program is unknown or a video switch is already in progress
   * @see draft-ietf-moq-msf-00 §5.1.18 (renderGroup)
   */
  async selectProgram(renderGroup: number): Promise<void> {
    const qc = this.qualityController;
    if (!qc) throw new Error('Cannot switch program: player not loaded');
    const next = qc.peekProgramTracks(renderGroup);
    if (!next) throw new Error(`Unknown program: renderGroup ${renderGroup}`);
    const pendingProgram = this.pendingProgramSwitch;
    if (pendingProgram) {
      if (pendingProgram.target === renderGroup) return;
      throw new Error('Cannot switch program: a program switch is already in progress');
    }
    if (renderGroup === qc.currentProgram) return;
    if (this.pendingVideoSwitch || this.switchInProgress || this.videoSwitchStarting) {
      throw new Error('Cannot switch program: a video track switch is already in progress');
    }
    if (this.pendingAudioSwitch) {
      throw new Error('Cannot switch program: an audio track switch is already in progress');
    }
    // A leg replaces a playing track; without one there is nothing to switch.
    const video = next.video && !this.config.disableVideo && this.activeTrackName('video') !== undefined
      && next.video.name !== this.activeTrackName('video') ? next.video : undefined;
    const audio = next.audio && !this.config.disableAudio && this.hasAudioOutput()
      && next.audio.name !== (this.activeTrackName('audio') ?? qc.currentAudioTrack?.name) ? next.audio : undefined;
    // Refuse up front what the audio leg would refuse, so a program is never
    // left half-switched (new video, old audio) by a predictable error.
    if (audio?.packaging === 'locmaf') {
      throw new Error(`Cannot switch program: audio track switching is not supported for LOCMAF yet`);
    }
    const ps: PendingProgramSwitch = {
      target: renderGroup,
      from: qc.currentProgram,
      prevAudio: this.activeTrackName('audio'),
      legs: new Map(),
    };
    if (video) ps.legs.set('video', 'pending');
    if (audio) ps.legs.set('audio', 'pending');
    this.pendingProgramSwitch = ps;
    if (ps.legs.size === 0) {
      // The program shares every playing track with the current one.
      this.settleProgramLeg(null, true);
      return;
    }
    // Video first: if it cannot start (e.g. no init for the new codec), the
    // audio stays put rather than leaving a half-switched program.
    if (video) {
      try {
        await this.selectVideoTrack(video.name, 'program');
      } catch (err) {
        if (this.pendingProgramSwitch === ps) this.pendingProgramSwitch = null;
        throw err;
      }
      this.adoptProgramLeg(ps, 'video', video.name);
    }
    if (audio) {
      // The video leg may already have failed (e.g. refused); then the audio stays.
      if (this.pendingProgramSwitch !== ps || ps.legs.get('video') === 'failed') {
        this.settleProgramLeg('audio', false);
        return;
      }
      try {
        await this.selectAudioTrack(audio.name, 'program');
      } catch (err) {
        if (this.pendingProgramSwitch === ps) this.settleProgramLeg('audio', false);
        throw err;
      }
      this.adoptProgramLeg(ps, 'audio', audio.name);
    }
  }

  /**
   * After a program leg's select call: tie the pending switch to the program
   * (it may be a switch to the same track that was already in flight), or —
   * when no switch is pending because the track already plays — settle it.
   */
  private adoptProgramLeg(ps: PendingProgramSwitch, leg: 'video' | 'audio', trackName: string): void {
    if (this.pendingProgramSwitch !== ps || ps.legs.get(leg) !== 'pending') return;
    const pending = leg === 'video' ? this.pendingVideoSwitch : this.pendingAudioSwitch;
    if (pending?.newTrackName === trackName) {
      pending.programLeg = true;
      return;
    }
    this.settleProgramLeg(leg, this.activeTrackName(leg) === trackName);
  }

  /**
   * One track of a program switch settled — committed (`ok`) or failed; `null`:
   * no track had to change. Once all have settled: if the video moved (or had
   * no need to), the controller moves to the target program and
   * `program_changed` reports the switch (a failed audio leg was reported by
   * its own event and leaves the old language playing). If the video failed,
   * the program stays, and an audio track already moved goes back.
   */
  private settleProgramLeg(leg: 'video' | 'audio' | null, ok: boolean): void {
    const ps = this.pendingProgramSwitch;
    const qc = this.qualityController;
    if (!ps || !qc) return;
    if (leg) ps.legs.set(leg, ok ? 'ok' : 'failed');
    if ([...ps.legs.values()].includes('pending')) return;
    this.pendingProgramSwitch = null;
    if (ps.legs.get('video') === 'failed') {
      if (ps.legs.get('audio') === 'ok' && ps.prevAudio) {
        this.selectAudioTrack(ps.prevAudio, 'program-rollback').catch((err: unknown) => {
          this.log.warn('Program switch rollback to audio "%s" failed: %s', ps.prevAudio, err);
        });
      }
      return;
    }
    // Every track that had to change failed: the program did not move.
    const outcomes = [...ps.legs.values()];
    if (outcomes.length > 0 && !outcomes.includes('ok')) return;
    const fromProgram = qc.currentProgram;
    qc.commitProgram(ps.target);
    if (ps.from !== ps.target || fromProgram !== ps.target) {
      this.emitter.emit('program_changed', { type: 'program_changed', fromProgram: ps.from, toProgram: ps.target });
    }
  }

  /**
   * A switch's new subscription was refused, ended or found malformed before
   * the switch committed: abort it so the player does not wait forever, keep
   * the old track, and report the failure.
   */
  private failSwitchForSubscription(requestId: bigint, trackName: string, cause: Error): void {
    const video = this.pendingVideoSwitch;
    if (video && !this.switchInProgress
        && (video.newRequestId === requestId || video.newTrackName === trackName)) {
      this.abortPendingVideoSwitch(video, cause);
    }
    const audio = this.pendingAudioSwitch;
    if (audio && !audio.committing
        && (audio.newRequestId === requestId || audio.newTrackName === trackName)) {
      this.abortPendingAudioSwitch(audio, cause);
    }
  }

  /** Name of the live media subscription of `mediaType` (the first one found). */
  private activeTrackName(mediaType: 'video' | 'audio'): string | undefined {
    for (const sub of this.activeSubscriptions.values()) {
      if (sub.mediaType === mediaType) return sub.trackName;
    }
    return undefined;
  }

  /**
   * Switch to another audio track — typically another language. Video is
   * untouched. A live switch joins the new track at its next group (audio
   * groups are about 1 s); the old track keeps playing until then.
   *
   * LOC: commits on the first object of the new track — the old track is
   * dropped, the decoder reconfigured and scheduled audio flushed, so the
   * language cuts over cleanly. CMAF: the new track's init re-types the audio
   * SourceBuffer (keeping the timeline) and the old track is dropped only
   * once that succeeds; on failure it keeps playing.
   *
   * @throws If the track is unknown, unsupported, or another audio switch is in progress
   */
  async selectAudioTrack(trackName: string, reason: string = 'manual'): Promise<void> {
    if (!this._catalogState || !this.connection || !this.subscriptionManager) {
      throw new Error('Cannot switch audio track: player not loaded');
    }
    const target = this._catalogState.tracks.find((t: CatalogTrack) => t.name === trackName && t.role === 'audio');
    if (!target) throw new Error(`Unknown audio track: "${trackName}"`);
    if (!isTrackPackagingSupported(target)) {
      throw new Error(`Cannot switch to "${trackName}": unsupported LOCMAF version "${locmafVersionOf(target) ?? ''}" (LOCMAF §5)`);
    }
    if (target.packaging === 'locmaf') {
      throw new Error(`Cannot switch to "${trackName}": audio track switching is not supported for LOCMAF yet`);
    }
    const pending = this.pendingAudioSwitch;
    if (pending) {
      if (pending.newTrackName === trackName) return;
      throw new Error('Cannot switch audio track: an audio track switch is already in progress');
    }
    // A switch replaces the playing track: without one there is no decoder
    // or SourceBuffer to feed.
    let oldRequestId: bigint | null = null;
    let oldTrackName = '';
    for (const [requestId, sub] of this.activeSubscriptions) {
      if (sub.mediaType === 'audio') { oldRequestId = requestId; oldTrackName = sub.trackName; break; }
    }
    // Without a live audio subscription (e.g. the language's publisher went
    // away) a switch can still replace it, as long as audio output exists.
    if (this.config.disableAudio || (oldRequestId === null && !this.hasAudioOutput())) {
      throw new Error('Cannot switch audio track: audio is not playing');
    }
    if (oldTrackName === trackName) return;

    // MSE re-types the audio SourceBuffer with the new track's init, so it
    // must be in hand before the switch starts.
    const mse = this.usesMse(target.packaging);
    let initData: Uint8Array | undefined;
    if (mse) {
      initData = this.decodeResolvedInlineInitData(target)
        ?? (target.initTrack ? await this.ensureInitTrack(target.initTrack) : undefined);
      if (!initData) {
        throw new Error(`Cannot switch to "${trackName}": catalog provides no inline init (initData/initRef) or initTrack`);
      }
      if (this.pendingAudioSwitch) throw new Error('Cannot switch audio track: an audio track switch is already in progress');
    }

    if (!oldTrackName) oldTrackName = this.qualityController?.currentAudioTrack?.name ?? '';
    const sw: PendingAudioSwitch = {
      oldRequestId, oldTrackName, newTrackName: trackName, newRequestId: null,
      reason, mse, ...(initData ? { initData } : {}), committing: false, staged: [],
      ...(reason === 'program' ? { programLeg: true } : {}),
    };
    this.pendingAudioSwitch = sw;
    sw.noDataTimer = setTimeout(() => {
      if (this.pendingAudioSwitch !== sw || sw.committing) return;
      this.log.warn('[AUDIO-SWITCH] "%s" delivered nothing in %dms — abandoning the switch', trackName, SWITCH_NO_DATA_TIMEOUT_MS);
      this.abortPendingAudioSwitch(sw, new Error(`no media from "${trackName}" within ${SWITCH_NO_DATA_TIMEOUT_MS} ms`));
    }, SWITCH_NO_DATA_TIMEOUT_MS);
    const subscribeOptions = this.mediaSubscribeOptions(target.isLive === true);
    this.log.info('[AUDIO-SWITCH] start: "%s" → "%s" (%s)', oldTrackName, trackName, reason);
    try {
      sw.newRequestId = await this.subscribeReplacementTrack(
        trackName, 'audio', mediaTrackPackaging(target.packaging), subscribeOptions,
        (id) => { sw.newRequestId = id; });
    } catch (err) {
      if (this.pendingAudioSwitch === sw) this.pendingAudioSwitch = null;
      throw err;
    }
  }

  /**
   * LOC audio switch commit, on the first object of the new track: drop the
   * old subscription, reset the audio pipeline to the new track's groups and
   * reconfigure the decoder for its codec and config.
   */
  private commitLocAudioSwitch(sw: PendingAudioSwitch, firstGroupId: bigint): void {
    this.pendingAudioSwitch = null;
    clearTimeout(sw.noDataTimer);
    this.retireOldAudioTrack(sw);
    const track = this._catalogState?.tracks.find((t: CatalogTrack) => t.name === sw.newTrackName && t.role === 'audio');
    if (track && this.audioPipeline) {
      const channels = track.channelConfig ? Number(track.channelConfig) : undefined;
      this.audioPipeline.resetForTrackSwitch(firstGroupId);
      this.commandDispatcher?.updateAudioCodec(track.codec ?? '', track.samplerate, channels);
      configurePipelines(
        {
          videoPipeline: null,
          audioPipeline: this.audioPipeline,
          syncController: this.syncController!,
          recoveryController: this.recoveryController!,
          commandDispatcher: this.commandDispatcher!,
          mediaSource: null,
        },
        {
          video: undefined,
          audio: defined({
            codec: track.codec ?? '',
            initData: this.pipelineInitData(track),
            samplerate: track.samplerate,
            channels,
          }),
        },
      );
    }
    this.finishAudioSwitch(sw);
  }

  /**
   * CMAF audio switch commit, on the first object of the new track: pin the
   * assembler to it (late old-track objects are dropped from here on), re-type
   * the SourceBuffer with its init keeping the timeline, then replay what was
   * staged meanwhile. The old subscription goes only after that succeeds.
   */
  private commitMseAudioSwitch(sw: PendingAudioSwitch): void {
    sw.committing = true;
    clearTimeout(sw.noDataTimer);
    const track = this._catalogState?.tracks.find((t: CatalogTrack) => t.name === sw.newTrackName && t.role === 'audio');
    this.cmafAssembler?.selectTrack?.('audio', sw.newTrackName);
    const finish = (): void => {
      if (this.pendingAudioSwitch !== sw) return; // destroyed meanwhile
      this.pendingAudioSwitch = null;
      if (sw.initData) this.cmafAssembler?.setInitSegment?.('audio', sw.initData);
      // A MediaSource rebuild re-initializes from the playing track.
      const recovery = this.cmafPendingInit;
      if (sw.initData && recovery?.audio) {
        recovery.audio = { codec: track?.codec ?? recovery.audio.codec, bytes: sw.initData };
      }
      this.retireOldAudioTrack(sw);
      for (const { trackName, groupId, payload } of sw.staged) {
        this.cmafAssembler?.push('audio', trackName, groupId, payload);
      }
      this.finishAudioSwitch(sw);
    };
    if (!this.mediaSource?.changeType || !sw.initData) {
      finish();
      return;
    }
    this.mediaSource.changeType('audio', track?.codec ?? '', sw.initData)
      .then(finish)
      .catch((err: unknown) => {
        if (this.pendingAudioSwitch !== sw) return;
        const error = err instanceof Error ? err : new Error(String(err));
        this.log.warn('[AUDIO-SWITCH] changeType failed: %s — old track stays active', error.message);
        this.cmafAssembler?.selectTrack?.('audio', sw.oldTrackName);
        this.abortPendingAudioSwitch(sw, error);
      });
  }

  /**
   * Roll an audio switch back before it committed: drop the new subscription,
   * keep the old track, report the failure.
   */
  private abortPendingAudioSwitch(sw: PendingAudioSwitch, error: Error): void {
    if (this.pendingAudioSwitch !== sw) return;
    this.pendingAudioSwitch = null;
    clearTimeout(sw.noDataTimer);
    if (sw.newRequestId !== null && this.connection) {
      this.retireMediaSubscription(sw.newRequestId, this.connection);
      void this.unsubscribeOn(this.connection, sw.newRequestId).catch(() => { /* gone */ });
    }
    // A liveness / TOO_FAR_BEHIND renewal of the old track was held back for
    // the switch; with the switch gone, bring the old track back if it lapsed.
    const oldAlive = [...this.activeSubscriptions.values()]
      .some(sub => sub.mediaType === 'audio' && sub.trackName === sw.oldTrackName);
    if (!oldAlive && sw.oldTrackName) this.replaceSubscription(sw.oldTrackName, 'liveness');
    this.emitter.emit('audio_track_switch_failed', {
      type: 'audio_track_switch_failed',
      fromTrackName: sw.oldTrackName,
      toTrackName: sw.newTrackName,
      reason: sw.reason,
      error,
    });
    this.emitError(createPlayerError(
      'degraded', 'subscription', PlayerErrorCode.AUDIO_DECODE_ERROR,
      `Audio track switch to "${sw.newTrackName}" failed: ${error.message}`,
      { cause: error, context: { newTrackName: sw.newTrackName, oldTrackName: sw.oldTrackName } },
    ));
    if (sw.programLeg) this.settleProgramLeg('audio', false);
  }

  /** Whether audio output exists (a LOC pipeline, or a CMAF audio SourceBuffer). */
  private hasAudioOutput(): boolean {
    return this.audioPipeline !== null
      || (this.cmafInitialized && this.qualityController?.currentAudioTrack !== undefined);
  }

  /**
   * Unsubscribe the old track of an audio switch — every subscription of it,
   * in case a liveness or TOO_FAR_BEHIND replacement renewed it meanwhile.
   */
  private retireOldAudioTrack(sw: PendingAudioSwitch): void {
    this.stopRecoveringTrack('audio', sw.oldTrackName);
    if (!this.connection || !this.subscriptionManager) return;
    for (const [requestId, sub] of [...this.activeSubscriptions.entries()]) {
      if (sub.mediaType !== 'audio' || sub.trackName !== sw.oldTrackName || sub.trackName === sw.newTrackName) continue;
      this.retireMediaSubscription(requestId, this.connection);
      void this.unsubscribeOn(this.connection, requestId).catch(() => { /* gone */ });
    }
  }

  /** Commit an audio switch to the controller and report it. */
  private finishAudioSwitch(sw: PendingAudioSwitch): void {
    this.qualityController?.commitAudioTrack(sw.newTrackName);
    const track = this._catalogState?.tracks.find((t: CatalogTrack) => t.name === sw.newTrackName && t.role === 'audio');
    // A language the viewer picked follows them across program switches.
    if (sw.reason === 'manual' && track?.lang) this.qualityController?.rememberLanguage(track.lang);
    this.log.info('[AUDIO-SWITCH] complete: "%s" → "%s"', sw.oldTrackName, sw.newTrackName);
    this.emitter.emit('audio_track_changed', {
      type: 'audio_track_changed',
      fromTrackName: sw.oldTrackName,
      toTrackName: sw.newTrackName,
      lang: track?.lang,
      reason: sw.reason,
    });
    if (sw.programLeg) this.settleProgramLeg('audio', true);
  }

  /** Emit `program_changed` when the controller's program moved away from `fromProgram`. */
  private emitProgramChange(fromProgram: number | undefined): void {
    const toProgram = this.qualityController?.currentProgram;
    if (toProgram === undefined || toProgram === fromProgram) return;
    this.emitter.emit('program_changed', { type: 'program_changed', fromProgram, toProgram });
  }

  /**
   * Subscribe a replacement media track during a switch. Pre-send ownership
   * (§9.10): the pending entry (alias remap) and the activeSubscriptions
   * record are installed inside onRequestId so a same-tick SUBSCRIBE_OK
   * cannot miss them. Only SUBSCRIBE_OK binds routing; objects arriving
   * before it remain parked by their wire alias.
   */
  private async subscribeReplacementTrack(
    trackName: string,
    mediaType: 'video' | 'audio',
    packaging: TrackPackaging,
    subscribeOptions: object,
    onRegistered?: (requestId: bigint) => void,
  ): Promise<bigint> {
    const conn = this.connection!;
    const nsBytes = encodeNamespace(this.config.namespace, this.enc);
    const nameBytes = this.enc.encode(trackName);
    let registeredId: bigint | null = null;
    const register = (id: bigint): void => {
      if (registeredId !== null) return;
      registeredId = id;
      if (!this.subscriptionManager || this.connection !== conn) return;
      this.pendingAliasBinds.add(id);
      this.activeSubscriptions.set(id, { trackName, mediaType, trackAlias: null });
      this.pendingMediaSubs.set(id, { trackName, mediaType, packaging, ...this.catalogInitConfig(trackName) });
      onRegistered?.(id);
    };
    try {
      const reqId = await conn.subscribe(nsBytes, nameBytes,
        this.counted(conn, 'subscribe', nameBytes, { ...subscribeOptions, onRequestId: (id: bigint) => register(BigInt(id)) } as never));
      register(BigInt(reqId));
      return BigInt(reqId);
    } catch (err) {
      if (registeredId !== null) this.retireMediaSubscription(registeredId, conn);
      throw err;
    }
  }

  /**
   * Resolve a selected track's effective INLINE CMAF init segment (Base64),
   * the single source of init-source resolution for every CMAF site.
   *
   * Priority:
   *   1. `track.initData` — the MSF-00 inline init wins, unchanged.
   *   2. `track.initRef` → a root `initDataList` entry with `type:"inline"` → its
   *      `data`. This materializes the MSF-01/CMSF-01 init-by-reference form.
   *   3. otherwise `undefined` — `track.initTrack` subscription or an in-band
   *      ftyp+moov object supplies the bytes under the bootstrap deadline.
   *
   * A non-inline `initRef` target is deliberately NOT treated as inline bytes;
   * a dangling `initRef` is already rejected by the catalog parser, so the root
   * lookup here resolves or the reference simply yields no inline data.
   */
  private resolveInlineInitData(track: CatalogTrack): string | undefined {
    if (track.initData !== undefined) return track.initData;
    if (track.initRef !== undefined) {
      const entry = this._catalogState?.initDataList?.find((e) => e.id === track.initRef);
      if (entry?.type === 'inline') return entry.data;
    }
    return undefined;
  }

  /**
   * A LOC track's decoder configuration from the catalog's initialization data
   * (MSF-00 initData, or MSF-01 initRef into initDataList): the codec's
   * description, as LOC's VIDEO_CONFIG / AUDIO_CONFIG carry it.
   */
  private catalogInitConfig(trackName: string): { initConfig?: Uint8Array } {
    const track = this._catalogState?.tracks.find((t) => t.name === trackName);
    if (!track || mediaTrackPackaging(track.packaging) !== 'loc') return {};
    const b64 = this.resolveInlineInitData(track);
    if (!b64) return {};
    try {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      return bytes.byteLength > 0 ? { initConfig: bytes } : {};
    } catch {
      return {};
    }
  }

  /** Consecutive groups with no reconstructable chunk before a LOCMAF track is malformed (§2.4.2). */
  private static readonly LOCMAF_MAX_FAILED_GROUPS = 3;
  /** Recent groups kept in a LOCMAF track's malformed-track bookkeeping. */
  private static readonly LOCMAF_TRACKED_GROUPS = 8;

  /**
   * A LOCMAF media object: reconstruct the canonical CMAF chunk it carries and
   * feed it through the same gates and assembler as a CMAF object.
   *
   * The track's decoder sees every object that passes the init and attach
   * gates, in order, so its in-group delta reference stays exact. Objects
   * dropped before it leave a gap, which it rejects until the next full header
   * (§3): the same "resume at the next group" behaviour the CMAF gates have.
   * Video is spliced only on a chunk whose first sample is a sync sample (§10.1
   * sample flags), never on object ids.
   * @see draft-einarsson-moq-locmaf-01 §3, §9, §15, §16
   */
  private onLocmafMediaObject(
    mediaType: 'video' | 'audio' | 'eventtimeline',
    trackName: string,
    obj: MoqtObject,
    headers: LocHeaders = {},
  ): void {
    if (mediaType === 'eventtimeline') {
      this.onLocmafEventObject(trackName, obj);
      return;
    }
    // Liveness: stamp before every early return (gates, staging, drops).
    this.stampMediaArrival(BigInt(obj.trackAlias));

    this._stats.recordFirstObjectReceived();
    if (obj.kind === 'data') {
      const bytes = obj.payload ? obj.payload.byteLength : 0;
      this._stats.recordMediaObject(bytes);
      this.recordInbound(trackName, obj, bytes);
      this.recordDeliverySpans(obj);
      if (mediaType === 'video' || mediaType === 'audio') {
        this.noteGroupSequence(mediaType, trackName, BigInt(obj.trackAlias), BigInt(obj.groupId));
        if (this.resumeAsks.size > 0) this.askPastCurrentGroup(obj);
      }
      if (mediaType === 'video' && bytes > 0) {
        this.bandwidthEstimator?.recordGroup(bytes, this.clock.now());
      }
    } else {
      this._stats.recordGapObject();
    }
    const captureFields = this.subscriptionManager?.captureTimeFields(obj, headers);
    this.noteCmafCapture(mediaType, obj, captureFields?.captureTimes);
    this.emitter.emit('media_object', {
      type: 'media_object',
      mediaType,
      trackName,
      groupId: BigInt(obj.groupId),
      objectId: BigInt(obj.objectId),
      kind: obj.kind,
      ...(obj.kind === 'data' && obj.payload ? { payload: obj.payload } : {}),
      ...(obj.kind === 'data' && obj.extensions ? { extensions: obj.extensions } : {}),
      ...(obj.kind === 'gap' ? { status: BigInt(obj.status ?? 0n) } : {}),
      ...(headers.captureTimestamp !== undefined ? { captureTimestamp: headers.captureTimestamp } : {}),
      ...(headers.timestampIsWallClock !== undefined ? { timestampIsWallClock: headers.timestampIsWallClock } : {}),
      ...captureFields,
    });

    if (this.stateMachine.state === PlayerState.PAUSED) return;
    if (obj.kind === 'gap') {
      // §16: END_OF_GROUP / END_OF_TRACK markers let the LOC pipeline advance
      // to the next group at once instead of waiting out the gap timeout.
      if (this.locmafFramePath) this.routeLocmafFrame(mediaType, trackName, obj, {});
      return;
    }
    if (!obj.payload) return;

    // §9: a rawBoxes Object carries complete ISO boxes, possibly a CMAF Header.
    const rawBoxes = this.locmafRawBoxes(mediaType, trackName, obj);
    if (rawBoxes === undefined) return;

    // §16 frame interface: no MSE gates apply; the LOC pipeline takes the samples.
    if (this.locmafFramePath) {
      this.onLocmafFrameObject(mediaType, trackName, obj, rawBoxes);
      return;
    }

    // Gate: nothing reaches MSE before initialization. An in-band CMAF Header
    // (as rawBoxes) is an init source, exactly like a CMAF in-band ftyp+moov.
    if (!this.cmafInitialized) {
      this.handlePreInitCmafObject(mediaType, trackName, rawBoxes ?? obj.payload);
      return;
    }

    // Gate: hold media while the MediaSource is not attached (see onCmafObject).
    if (this.mediaSource?.attached === false) {
      if (!this.cmafHoldingForAttach) {
        this.cmafHoldingForAttach = true;
        this.log.info('[LOCMAF] MediaSource not attached yet (sourceopen pending — hidden tab?); holding media until attached');
      }
      return;
    }

    // A later in-band CMAF Header re-seeds this track's reconstruction (§6, §9.3).
    if (rawBoxes && MoqtPlayer.looksLikeCmafInitSegment(rawBoxes)) {
      this.noteLocmafInBandHeader(trackName, rawBoxes);
      return;
    }

    const groupId = BigInt(obj.groupId);
    const decoded = this.decodeLocmafObject(mediaType, trackName, BigInt(obj.trackAlias), groupId,
      BigInt(obj.objectId), obj.payload);
    if (!decoded) return;

    // Gate: video starts on a sync sample (the chunk's own sample flags).
    if (mediaType === 'video' && !this.cmafVideoSynced) {
      if (!decoded.sync) return;
      this.cmafVideoSynced = true;
      this.log.debug('[LOCMAF] video synced at g=%s o=%s', String(obj.groupId), String(obj.objectId));
    }

    // Make-before-break: stage the new track's chunks until a sync chunk, as for CMAF.
    if (this.pendingVideoSwitch && mediaType === 'video'
        && trackName === this.pendingVideoSwitch.newTrackName) {
      this.cmafSwitchStagingBuffer.push({ trackName, mediaType, groupId,
        subgroupId: obj.subgroupId === undefined ? undefined : BigInt(obj.subgroupId), payload: decoded.bytes });
      if (this.switchStagingTimeout === null) {
        const stagingFor = this.pendingVideoSwitch;
        this.switchStagingTimeout = setTimeout(() => {
          if (this.pendingVideoSwitch !== stagingFor) return; // that switch already ended
          this.log.warn('[SWITCH] LOCMAF keyframe timeout — force-completing after %dms', SWITCH_STAGING_TIMEOUT_MS);
          this.completePendingVideoSwitch();
        }, SWITCH_STAGING_TIMEOUT_MS);
      }
      if (decoded.sync) {
        this.completePendingVideoSwitch();
      } else if (this.cmafSwitchStagingBuffer.length >= SWITCH_STAGING_MAX_OBJECTS) {
        this.log.warn('[SWITCH] LOCMAF staging overflow (%d objects) — force-completing', SWITCH_STAGING_MAX_OBJECTS);
        this.completePendingVideoSwitch();
      }
      return;
    }

    if (this.isStaleVideoGroup(mediaType, trackName, groupId)) return;

    this.cmafAssembler?.push(mediaType, trackName, groupId, decoded.bytes,
      obj.subgroupId === undefined ? undefined : BigInt(obj.subgroupId));
  }

  /** Count reconstruction and pre-init rawBoxes validation through the same group-health policy. */
  private recordLocmafObjectResult(
    mediaType: 'video' | 'audio' | 'eventtimeline',
    trackName: string,
    trackAlias: bigint,
    groupId: bigint,
    objectId: bigint,
    error: LocmafFormatError | null,
  ): void {
    let health = this.locmafHealth.get(trackName);
    if (!health) {
      health = { groups: new Map(), failedGroups: 0 };
      this.locmafHealth.set(trackName, health);
    }
    let group = health.groups.get(groupId);
    if (!group) {
      group = { decoded: false, counted: false };
      health.groups.set(groupId, group);
      if (health.groups.size > MoqtPlayer.LOCMAF_TRACKED_GROUPS) {
        const oldest = health.groups.keys().next().value;
        if (oldest !== undefined) health.groups.delete(oldest);
      }
    }

    if (error !== null) {
      this._stats.recordLocmafObjectRejected();
      if (!this.locmafWarned.has(`rejected:${trackName}`)) {
        this.locmafWarned.add(`rejected:${trackName}`);
        this.log.warn('[LOCMAF] "%s" (%s): object g=%s o=%s rejected: %s',
          trackName, mediaType, String(groupId), String(objectId), error.message);
      }
      if (!group.decoded && !group.counted) {
        group.counted = true;
        health.failedGroups++;
        if (health.failedGroups >= MoqtPlayer.LOCMAF_MAX_FAILED_GROUPS) {
          this.locmafDecoders.delete(trackName);
          this.locmafDecoderInit.delete(trackName);
          this.locmafHealth.delete(trackName);
          this.handleMalformedTrack(trackAlias, trackName, error);
        }
      }
      return;
    }

    group.decoded = true;
    health.failedGroups = 0;
  }

  /**
   * Reconstruct one LOCMAF Object. Returns the CMAF bytes and whether they start
   * on a sync sample, or null when the object is rejected (counted, warned once
   * per track). A track whose last {@link LOCMAF_MAX_FAILED_GROUPS} groups each
   * produced nothing is malformed: a gap legitimately rejects the rest of its
   * group, but whole groups failing in a row means the stream cannot be decoded.
   */
  private decodeLocmafObject(
    mediaType: 'video' | 'audio' | 'eventtimeline',
    trackName: string,
    trackAlias: bigint,
    groupId: bigint,
    objectId: bigint,
    payload: Uint8Array,
  ): { bytes: Uint8Array; sync: boolean; chunk?: LocmafChunkDetails; rawError?: string } | null {
    const decoder = this.locmafDecoderFor(mediaType, trackName, trackAlias);
    if (!decoder) return null;
    const result = decoder.push(groupId, objectId, payload);
    this.recordLocmafObjectResult(mediaType, trackName, trackAlias, groupId, objectId,
      result.kind === 'rejected' ? result.error : null);
    if (result.kind === 'rejected') return null;
    if (result.kind === 'raw') {
      // rawBoxes media (§9): the chunk is carried verbatim, often because its
      // moof falls outside the LOCMAF field model. Read its samples leniently
      // (any decodable moof+mdat, not only what the encoder could have carried
      // as a header). A chunk whose samples cannot be placed has no header to
      // read sync from: fall back to the CMAF object-id rule and report why.
      try {
        const read = readCmafChunkSamples(result.bytes, decoder.context);
        const first = read.effective.flags[0];
        return {
          bytes: result.bytes,
          sync: first !== undefined && isSyncSampleFlags(first),
          chunk: {
            effective: read.effective,
            mdat: read.mdat,
            genBoxes: read.genBoxes,
            timescale: decoder.context.timescale,
            baseMediaDecodeTime: read.effective.baseMediaDecodeTime,
          },
        };
      } catch (err) {
        if (!(err instanceof LocmafFormatError)) throw err;
        return { bytes: result.bytes, sync: objectId <= 1n, rawError: err.message };
      }
    }
    return {
      bytes: result.bytes,
      sync: result.startsWithSync,
      chunk: {
        effective: result.effective,
        mdat: result.mdat,
        genBoxes: result.genBoxes,
        timescale: result.timescale,
        baseMediaDecodeTime: result.baseMediaDecodeTime,
      },
    };
  }

  /** Whether a track of this packaging plays through MSE in this player (LOCMAF may take the frame path). */
  /**
   * Adopt an updated catalog (delta, re-sent catalog or recovery adoption):
   * cache it, let the controller follow its programs, views and tracks
   * (keeping the current ones by name), report it, and leave a rung it removed.
   */
  private applyCatalogUpdate(state: CatalogState): void {
    this._catalogState = state;
    if (this.qualityController?.updateCatalog(state)) this.syncBufferAbrController();
    this.emitter.emit('catalog_updated', { type: 'catalog_updated', catalog: state });
    // A later catalog, or the first one on a migrated session, can ask for analytics.
    this.maybeStartAnalytics(state);
    const sw = this.pendingVideoSwitch;
    if (sw && !this.switchInProgress && !state.tracks.some(t => t.role === 'video' && t.name === sw.newTrackName)) {
      this.abortPendingVideoSwitch(sw, new Error(`the catalog removed "${sw.newTrackName}"`));
    }
    this.moveOffRemovedVideoTrack();
  }

  /**
   * The catalog removed the playing rung: switch to the nearest one left,
   * keeping a manual lock. Called every tick, so a blocked or failed move retries.
   */
  private moveOffRemovedVideoTrack(): void {
    const qc = this.qualityController;
    const next = qc?.removedTrackReplacement;
    if (!qc || !next || this.pendingVideoSwitch || this.switchInProgress || this.videoSwitchStarting) return;
    const now = this.clock.now();
    if (now < this.nextRemovedTrackMoveUs) return;
    this.nextRemovedTrackMoveUs = now + MoqtPlayer.REMOVED_TRACK_RETRY_US;
    const from = qc.currentVideoTrack?.name ?? '';
    this.log.info('Catalog removed playing track "%s": moving to "%s"', from, next.name);
    if (this.activeTrackName('video') !== undefined) {
      this.selectVideoTrack(next.name, 'catalog').catch((err) => {
        this.log.warn('Move off removed track "%s" failed: %s', from, err);
      });
      return;
    }
    // Its subscription has already ended: there is nothing to overlap with.
    qc.commitVideoTrack(next.name);
    this.syncBufferAbrController();
    this.replaceSubscription(next.name, 'publish_done', () => this.scheduleResubscribe(next.name, 'publish_done'));
    this.emitter.emit('quality_switched', {
      type: 'quality_switched', fromTrackName: from, toTrackName: next.name, reason: 'catalog',
    });
  }

  /**
   * When the controller is (re)built after media is already flowing — the
   * knownTracks path, or a catalog re-received after a session migration —
   * its own selection may differ from what plays: commit it to the playing
   * tracks (else the configured known tracks) so its program, view, ABR
   * ladder and getters tell the truth and the user's choices survive.
   */
  private alignControllerWithPlayingTracks(previous?: QualityController | null): void {
    const qc = this.qualityController;
    if (!qc) return;
    if (previous) qc.adoptViewerChoices(previous);
    const video = this.activeTrackName('video') ?? this.config.knownTracks?.video?.name;
    const audio = this.activeTrackName('audio') ?? this.config.knownTracks?.audio?.name;
    if (video) qc.commitVideoTrack(video);
    if (audio) qc.commitAudioTrack(audio);
    // Re-ladder buffer ABR where it runs; the knownTracks path never had it.
    if (this.bufferAbrController) this.syncBufferAbrController();
  }

  /** Release the current session's media subscriptions; returns the tracks they played. */
  private retireSessionMedia(): { video: string | undefined; audio: string | undefined } {
    const playing = { video: this.activeTrackName('video'), audio: this.activeTrackName('audio') };
    const conn = this.connection;
    if (conn) {
      for (const [requestId, sub] of [...this.activeSubscriptions]) {
        if (sub.mediaType === 'video' || sub.mediaType === 'audio') this.retireMediaSubscription(requestId, conn);
      }
    }
    return playing;
  }

  /**
   * After a migration, subscribe the new session to the tracks the old one
   * played, or to the current selection where none played or they are gone.
   */
  private resumeMigratedMedia(selected: SelectedTracks): void {
    if (this.holdWhileHidden()) {
      this.log.info('Media resume held until the page is visible (autoResume off)');
      this.resumeWhenVisible(() => this.resumeMigratedMedia(selected));
      return;
    }
    const playing = this.migratedMedia;
    this.migratedMedia = null;
    const tracks = this._catalogState?.tracks;
    if (!playing || !tracks) return;
    for (const mediaType of ['video', 'audio'] as const) {
      if (this.activeTrackName(mediaType) !== undefined) continue;
      const kept = playing[mediaType];
      const name = kept !== undefined && tracks.some((t: CatalogTrack) => t.name === kept)
        ? kept : selected[mediaType]?.name;
      if (name === undefined) continue;
      if (mediaType === 'video') this.qualityController?.commitVideoTrack(name);
      else this.qualityController?.commitAudioTrack(name);
      if (name !== kept) this.pointCmafAt(mediaType, name);
      this.replaceSubscription(name, 'migration', () => this.scheduleResubscribe(name, 'migration'));
    }
    this.syncBufferAbrController();
  }

  /**
   * Have the CMAF path take `trackName` up without a switch: the assembler drops
   * other tracks' objects, and the SourceBuffer needs this one's init.
   */
  private pointCmafAt(mediaType: 'video' | 'audio', trackName: string): void {
    const track = this._catalogState?.tracks.find((t: CatalogTrack) => t.name === trackName);
    if (!this.cmafInitialized || !track || !isMsePackaging(mediaTrackPackaging(track.packaging))) return;
    this.cmafAssembler?.selectTrack?.(mediaType, trackName);
    let init: Uint8Array | undefined;
    try {
      init = this.decodeResolvedInlineInitData(track)
        ?? (track.initTrack ? this.initSegmentByTrack.get(track.initTrack) : undefined);
    } catch (err) {
      this.log.warn('[CMAF] "%s": %s', trackName, err instanceof Error ? err.message : String(err));
    }
    if (!init) return;
    const codec = track.codec ?? '';
    this.cmafAssembler?.setInitSegment?.(mediaType, init);
    if (this.cmafPendingInit?.[mediaType]) this.cmafPendingInit[mediaType] = { codec, bytes: init };
    if (mediaType === 'video') this.currentVideoCodec = codec;
    this.mediaSource?.changeType?.(mediaType, codec, init).catch((err: unknown) => {
      this.log.warn('[CMAF] init of "%s" refused: %s', trackName, err instanceof Error ? err.message : String(err));
    });
  }

  /**
   * Warm start (§5.1.3) for a re-subscription, as far as the SUBSCRIBE alone
   * carries it: a new group for live MSE video, the current group as a
   * draft-22 fill for live LOC. LOC on older drafts needs a Joining FETCH for
   * that, so it starts at the next group.
   */
  private warmResubscribeOptions(
    track: CatalogTrack, packaging: string, mediaType: 'video' | 'audio', conn: MoqtConnection,
  ): { options: object; fill: boolean } | null {
    if (this.config.warmStartCurrentGroup !== true || track.isLive !== true) return null;
    if (isMsePackaging(packaging)) {
      return mediaType === 'video' && conn.draftVersion !== 14
        ? { options: { ...defaultMediaSubscriptionFilter(true), newGroupRequest: 0n }, fill: false }
        : null;
    }
    return isDraft22(conn.draftVersion)
      ? { options: { subscriptionFilter: { type: 'LargestObject' as const }, fill: CURRENT_GROUP_FILL }, fill: true }
      : null;
  }

  /**
   * Whether a staged LOC object of a switch's new track can start decoding.
   * Trusts the LOC frame marking, else the bitstream itself; object 0 is the
   * last resort — a relay joining the subscription mid-group can number a
   * delta frame 0.
   * @see draft-ietf-moq-loc-04 §2.3.2.2 (Video Frame Marking)
   */
  private isLocSwitchKeyframe(trackName: string, obj: MoqtObject, headers: LocHeaders | undefined): boolean {
    const marked = headers?.videoFrameMarking?.independent;
    if (marked !== undefined) return marked;
    const codec = this._catalogState?.tracks.find((t: CatalogTrack) => t.name === trackName && t.role === 'video')?.codec;
    if (codec && obj.kind === 'data' && obj.payload) {
      const keyframe = isKeyframePayload(codec, obj.payload);
      if (keyframe === true) return true;
      // AV1 key frames need not repeat the sequence header the detector looks
      // for, so a "no" is only trusted for H.264 / H.265 (IDR / IRAP NALs).
      if (keyframe === false && !codec.startsWith('av01')) return false;
    }
    return BigInt(obj.objectId) === 0n;
  }

  private usesMse(packaging: string | undefined): boolean {
    return usesMsePath(packaging, this.config.locmafDecoding);
  }

  /** LOCMAF tracks are consumed through the §16 frame interface (LOC WebCodecs pipeline). */
  private get locmafFramePath(): boolean {
    return this.config.locmafDecoding === 'frame';
  }

  /**
   * The base64 init the pipelines are configured with: the catalog's inline init
   * as-is, except that a LOCMAF track on the frame path gets the codec
   * description read from its CMAF Header (§16) -- what a frame decoder takes as
   * `description`, not the whole ftyp+moov. Undefined when the Header has no
   * known codec configuration; the per-frame VideoConfig then configures video on
   * its first keyframe.
   */
  private pipelineInitData(track: CatalogTrack): string | undefined {
    if (track.packaging !== 'locmaf' || !this.locmafFramePath) return this.resolveInlineInitData(track);
    try {
      const init = this.decodeResolvedInlineInitData(track);
      const description = init ? codecDescriptionFromInit(init) : null;
      return description ? btoa(String.fromCharCode(...description)) : undefined;
    } catch {
      return undefined; // an invalid inline init was already surfaced at selection time
    }
  }

  /** The codec description of a LOCMAF track's current CMAF Header, cached per Header. */
  private locmafDescription(trackName: string): Uint8Array | null {
    const init = this.locmafDecoderInit.get(trackName);
    if (!init) return null;
    const cached = this.locmafDescriptions.get(trackName);
    if (cached && cached.init === init) return cached.description;
    let description: Uint8Array | null = null;
    try {
      description = codecDescriptionFromInit(init);
    } catch {
      description = null;
    }
    this.locmafDescriptions.set(trackName, { init, description });
    return description;
  }

  /** Next synthetic pipeline object id for `count` frames of a LOCMAF track's group. */
  private nextLocmafFrameId(trackName: string, groupId: bigint, count: number): bigint {
    let groups = this.locmafFrameIds.get(trackName);
    if (!groups) {
      groups = new Map();
      this.locmafFrameIds.set(trackName, groups);
    }
    const next = groups.get(groupId) ?? 0n;
    groups.set(groupId, next + BigInt(count));
    if (groups.size > MoqtPlayer.LOCMAF_TRACKED_GROUPS) {
      const oldest = groups.keys().next().value;
      if (oldest !== undefined) groups.delete(oldest);
    }
    return next;
  }

  /**
   * An in-band CMAF Header on a LOCMAF track (rawBoxes, §9): remember it and
   * re-seed the decoder if it changed. A different header re-seeds
   * reconstruction; repeating the same one must not discard the in-flight
   * groups' references.
   */
  private noteLocmafInBandHeader(trackName: string, header: Uint8Array): void {
    this.initSegmentByTrack.set(trackName, header);
    const current = this.locmafDecoderInit.get(trackName);
    if (!current || !MoqtPlayer.sameBytes(current, header)) {
      this.locmafDecoders.delete(trackName);
      this.locmafDecoderInit.delete(trackName);
      this.locmafBadInit.delete(trackName);
      this.locmafFrameIds.delete(trackName);
    }
  }

  /**
   * A LOCMAF media object on the frame path (§16): reconstruct it, slice the
   * mdat payload into coded samples and push each one into the LOC pipeline as
   * its own object, in decode order, with LOC-shaped headers -- the presentation
   * time as CaptureTimestamp, the sync flag as the independent frame marking and
   * the CMAF Header's codec configuration as VideoConfig on keyframes. Protected
   * tracks are dropped: a frame decoder has no way to decrypt them.
   */
  private onLocmafFrameObject(
    mediaType: 'video' | 'audio',
    trackName: string,
    obj: MoqtObject & { kind: 'data' },
    rawBoxes: Uint8Array | null,
  ): void {
    if (rawBoxes && isCmafHeader(rawBoxes)) {
      this.noteLocmafInBandHeader(trackName, rawBoxes);
      return;
    }
    const groupId = BigInt(obj.groupId);
    const decoded = this.decodeLocmafObject(mediaType, trackName, BigInt(obj.trackAlias), groupId,
      BigInt(obj.objectId), obj.payload);
    if (!decoded) return;
    if (!decoded.chunk) {
      this._stats.recordLocmafObjectRejected();
      if (!this.locmafWarned.has(`raw:${trackName}`)) {
        this.locmafWarned.add(`raw:${trackName}`);
        this.log.warn('[LOCMAF] "%s" (%s): rawBoxes object g=%s o=%s carries no decodable chunk; dropped on the frame path: %s',
          trackName, mediaType, String(groupId), String(obj.objectId), decoded.rawError ?? 'unknown');
      }
      return;
    }
    const decoder = this.locmafDecoders.get(trackName);
    if (decoder?.context.isProtected) {
      if (!this.locmafWarned.has(`protected:${trackName}`)) {
        this.locmafWarned.add(`protected:${trackName}`);
        this.log.warn('[LOCMAF] "%s" (%s): protected track (%s) cannot be decrypted on the frame path — dropping objects; use locmafDecoding "mse"',
          trackName, mediaType, decoder.context.schemeType ?? 'cenc');
      }
      return;
    }
    let frames;
    try {
      frames = sliceFrames(decoded.chunk.effective, decoded.chunk.mdat);
    } catch (err) {
      this._stats.recordLocmafObjectRejected();
      if (!this.locmafWarned.has(`frames:${trackName}`)) {
        this.locmafWarned.add(`frames:${trackName}`);
        this.log.warn('[LOCMAF] "%s" (%s): object g=%s o=%s cannot be sliced into frames: %s',
          trackName, mediaType, String(groupId), String(obj.objectId), err instanceof Error ? err.message : String(err));
      }
      return;
    }
    if (frames.length === 0) return;
    const description = mediaType === 'video' ? this.locmafDescription(trackName) : null;
    const timescale = decoded.chunk.timescale;
    const firstId = this.nextLocmafFrameId(trackName, groupId, frames.length);
    const arrivalUs = this.clock.now();
    for (const frame of frames) {
      const synthetic: MoqtObject = {
        kind: 'data',
        trackAlias: obj.trackAlias,
        groupId: obj.groupId,
        subgroupId: obj.subgroupId,
        objectId: varint(firstId + BigInt(frame.index)),
        publisherPriority: obj.publisherPriority,
        payload: frame.data,
      };
      const headers: LocHeaders = {
        // CMAF presentation time is media time, never wall clock, so
        // wall-clock latency features must stay off for this path.
        captureTimestamp: ticksToMicros(frame.presentationTime, timescale),
        timestamp: frame.presentationTime,
        timescale: BigInt(timescale),
        duration: Number(ticksToMicros(BigInt(frame.duration), timescale)),
        timestampIsWallClock: false,
        ...(mediaType === 'video'
          ? {
              videoFrameMarking: {
                startOfFrame: true,
                endOfFrame: true,
                independent: frame.isSync,
                // sample_is_depended_on == 2: no other sample depends on this one.
                discardable: !frame.isSync && ((frame.flags >>> 22) & 0x3) === 2,
                baseLayerSync: false,
                temporalId: 0,
              },
              ...(frame.isSync && description ? { videoConfig: description } : {}),
            }
          : {}),
      };
      this.reportMeasures?.jitter.frame(trackName, arrivalUs, Number(headers.captureTimestamp));
      this.routeLocmafFrame(mediaType, trackName, synthetic, headers);
    }
  }

  /** Route one frame-path object like a LOC object: switch staging, old-track drop, pipeline push. */
  private routeLocmafFrame(mediaType: 'video' | 'audio', trackName: string, frame: MoqtObject, headers: LocHeaders): void {
    if (this.pendingVideoSwitch && mediaType === 'video'
        && trackName === this.pendingVideoSwitch.newTrackName) {
      this.switchStagingBuffer.push({ obj: frame, headers, keyframe: headers.videoFrameMarking?.independent === true });
      if (this.switchStagingBuffer.length === 1) {
        const stagingFor = this.pendingVideoSwitch;
        this.switchStagingTimeout = setTimeout(() => {
          if (this.pendingVideoSwitch !== stagingFor) return; // that switch already ended
          this.log.warn('[SWITCH] LOCMAF keyframe timeout — force-completing after %dms', SWITCH_STAGING_TIMEOUT_MS);
          this.completePendingVideoSwitch();
        }, SWITCH_STAGING_TIMEOUT_MS);
      }
      if (headers.videoFrameMarking?.independent) {
        this.completePendingVideoSwitch();
      } else if (this.switchStagingBuffer.length >= SWITCH_STAGING_MAX_OBJECTS) {
        this.log.warn('[SWITCH] LOCMAF staging overflow (%d objects) — force-completing', SWITCH_STAGING_MAX_OBJECTS);
        this.completePendingVideoSwitch();
      }
      return;
    }
    if (this.switchInProgress && this.pendingVideoSwitch
        && mediaType === 'video'
        && trackName === this.pendingVideoSwitch.oldTrackName) {
      return;
    }
    const pipeline = mediaType === 'video' ? this.videoPipeline : this.audioPipeline;
    pipeline?.pushObject(frame, headers);
  }

  /**
   * A chunk of a LOCMAF event-only track (§14): reconstruct it for its genBoxes
   * and emit the parsed emsg boxes. The chunk carries no samples, so nothing
   * reaches a media sink; a version-0 emsg's presentation time is relative to
   * the chunk's base media decode time, which the event carries.
   */
  private onLocmafEventObject(trackName: string, obj: MoqtObject): void {
    if (obj.kind !== 'data' || !obj.payload) return;
    const rawBoxes = this.locmafRawBoxes('eventtimeline', trackName, obj);
    if (rawBoxes === undefined) return;
    if (rawBoxes && isCmafHeader(rawBoxes)) {
      this.noteLocmafInBandHeader(trackName, rawBoxes);
      return;
    }
    const groupId = BigInt(obj.groupId);
    const objectId = BigInt(obj.objectId);
    const decoded = this.decodeLocmafObject('eventtimeline', trackName, BigInt(obj.trackAlias), groupId, objectId, obj.payload);
    if (!decoded?.chunk) return;
    let events: EmsgEvent[];
    try {
      events = parseEmsgBoxes(decoded.chunk.genBoxes);
    } catch (err) {
      this.log.warn('[LOCMAF] "%s": emsg in g=%s o=%s does not parse: %s',
        trackName, String(groupId), String(objectId), err instanceof Error ? err.message : String(err));
      return;
    }
    this.emitter.emit('locmaf_event', {
      type: 'locmaf_event',
      trackName,
      groupId,
      objectId,
      timescale: decoded.chunk.timescale,
      baseMediaDecodeTime: decoded.chunk.baseMediaDecodeTime,
      events,
    });
  }

  /** The track's LOCMAF decoder, created from its CMAF Header and catalog version on first use. */
  private locmafDecoderFor(mediaType: 'video' | 'audio' | 'eventtimeline', trackName: string, trackAlias: bigint): LocmafTrackDecoder | null {
    const existing = this.locmafDecoders.get(trackName);
    if (existing) return existing;
    if (this.locmafBadInit.has(trackName)) return null;
    const init = this.locmafInitBytes(trackName);
    if (!init) {
      if (!this.locmafWarned.has(`noinit:${trackName}`)) {
        this.locmafWarned.add(`noinit:${trackName}`);
        this.log.warn('[LOCMAF] "%s" (%s): no CMAF Header to reconstruct against — dropping objects', trackName, mediaType);
      }
      return null;
    }
    const version = locmafVersionOf(this._catalogState?.tracks.find((t: CatalogTrack) => t.name === trackName) ?? { packaging: 'locmaf' });
    if (!isSupportedLocmafVersion(version)) {
      if (!this.locmafWarned.has(`version:${trackName}`)) {
        this.locmafWarned.add(`version:${trackName}`);
        this.log.warn('[LOCMAF] "%s" (%s): unsupported LOCMAF version "%s" — dropping objects', trackName, mediaType, version ?? '');
      }
      return null;
    }
    try {
      const decoder = new LocmafTrackDecoder(init, version);
      this.locmafDecoders.set(trackName, decoder);
      this.locmafDecoderInit.set(trackName, init);
      return decoder;
    } catch (err) {
      if (err instanceof LocmafFormatError) {
        this.locmafBadInit.add(trackName);
        this.handleMalformedTrack(trackAlias, trackName, err);
        return null;
      }
      throw err;
    }
  }

  /**
   * CMAF Header bytes for a LOCMAF track: an in-band header seen on the track,
   * then the catalog's inline init (initData / initRef), then its init track.
   * Never another rendition's header: its timescale and trex defaults would
   * silently skew this track's durations and decode times.
   */
  private locmafInitBytes(trackName: string): Uint8Array | undefined {
    const inBand = this.initSegmentByTrack.get(trackName);
    if (inBand) return inBand;
    const track = this._catalogState?.tracks.find((t: CatalogTrack) => t.name === trackName);
    if (track) {
      try {
        const inline = this.decodeResolvedInlineInitData(track);
        if (inline) return inline;
      } catch {
        // Invalid inline init was already surfaced at selection time.
      }
      if (track.initTrack) {
        const fromInitTrack = this.initSegmentByTrack.get(track.initTrack);
        if (fromInitTrack) return fromInitTrack;
      }
    }
    return undefined;
  }

  private static sameBytes(a: Uint8Array, b: Uint8Array): boolean {
    if (a.byteLength !== b.byteLength) return false;
    for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  /** Validated rawBoxes (§9.1), null for another element, undefined for a rejected Object. */
  private locmafRawBoxes(
    mediaType: 'video' | 'audio' | 'eventtimeline',
    trackName: string,
    obj: MoqtObject & { kind: 'data' },
  ): Uint8Array | null | undefined {
    const payload = obj.payload;
    let elementType: bigint;
    try {
      elementType = readVi64(payload, 0).value;
    } catch {
      return null;
    }
    if (elementType !== 4n) return null;
    const groupId = BigInt(obj.groupId);
    // Even a repeated in-band Header ends this group's delta chain (§9.3).
    this.subscriptionManager?.invalidateLocmafGroup(BigInt(obj.trackAlias), groupId, this.connection);
    this.locmafDecoders.get(trackName)?.resetGroup(groupId);
    try {
      const object = deserializeLocmafObject(payload);
      return object.kind === 'rawBoxes' ? object.boxes : null;
    } catch (err) {
      if (!(err instanceof LocmafFormatError)) throw err;
      this.recordLocmafObjectResult(mediaType, trackName, BigInt(obj.trackAlias), groupId, BigInt(obj.objectId), err);
      return undefined;
    }
  }

  private decodeResolvedInlineInitData(track: CatalogTrack): Uint8Array | undefined {
    const initB64 = this.resolveInlineInitData(track);
    if (initB64 === undefined) return undefined;
    let bytes: Uint8Array;
    try {
      bytes = Uint8Array.from(atob(initB64), (c) => c.charCodeAt(0));
    } catch {
      throw new Error('inline init data is not valid base64');
    }
    if (bytes.byteLength === 0) {
      throw new Error('inline init data decodes to zero bytes');
    }
    return bytes;
  }

  /**
   * Ensure init bytes for `initTrackName` are cached, lazy-subscribing
   * to the init track if necessary.
   *
   * Returns the init segment payload. Used by `selectVideoTrack` to
   * pre-fetch the target's init bytes before starting a switch — the
   * make-before-break flow needs init in hand at switch-completion time
   * so it can call `mediaSource.changeType()` before unsubscribing the
   * old track and flushing staged new-track segments.
   */
  private async ensureInitTrack(initTrackName: string): Promise<Uint8Array> {
    const cached = this.initSegmentByTrack.get(initTrackName);
    if (cached) return cached;

    // Coalesce concurrent waiters for the same init track.
    const existing = this.pendingInitTrackSubs.get(initTrackName);
    if (existing) return existing.promise;

    let resolveInit!: (data: Uint8Array) => void;
    let rejectInit!: (err: Error) => void;
    const promise = new Promise<Uint8Array>((res, rej) => { resolveInit = res; rejectInit = rej; });
    // ONE shared operation: every caller (including the first) receives THIS
    // promise, and any failure settles it exactly once — so a single caller
    // cannot leave an internal rejection unobserved, and an unsettled entry
    // cannot strand later waiters. Failure also removes the entry (retry ok);
    // destroy() rejects whatever is still pending.
    this.pendingInitTrackSubs.set(initTrackName, { promise, resolve: resolveInit, reject: rejectInit });
    const failInitTrack = (err: Error): void => {
      if (this.pendingInitTrackSubs.get(initTrackName)?.promise === promise) {
        this.pendingInitTrackSubs.delete(initTrackName);
      }
      rejectInit(err);
    };
    // An init track that is accepted but never delivers must not hold the switch waiting on it.
    const deadline = setTimeout(() => {
      if (this.pendingInitTrackSubs.get(initTrackName)?.promise !== promise) return;
      const initReqId = this.initTrackRequestIds.get(initTrackName);
      if (initReqId !== undefined) {
        this.initTrackRequestIds.delete(initTrackName);
        if (this.connection) this.retireMediaSubscription(initReqId, this.connection);
        if (this.connection) this.unsubscribeOn(this.connection, initReqId).catch(() => {});
      }
      failInitTrack(new Error(`init track "${initTrackName}" delivered nothing within ${SWITCH_NO_DATA_TIMEOUT_MS} ms`));
    }, SWITCH_NO_DATA_TIMEOUT_MS);
    void promise.then(() => clearTimeout(deadline), () => clearTimeout(deadline));

    void (async () => {
      try {
        if (!this.connection || !this.subscriptionManager) {
          throw new Error('ensureInitTrack: player not loaded');
        }
        const nsBytes = encodeNamespace(this.config.namespace, this.enc);
        const nameBytes = this.enc.encode(initTrackName);
        const subscribeOptions = {
          subscriptionFilter: {
            type: 'AbsoluteStart' as const,
            startGroup: varint(0n),
            startObject: varint(0n),
          },
        };
        // Pre-send ownership (§9.10) — mediaType 'video' is a placeholder,
        // routing is driven by the 'init' packaging.
        await this.subscribeAuxTrackOwned(nsBytes, nameBytes, subscribeOptions, {
          trackName: initTrackName, mediaType: 'video', packaging: 'init',
        }, (id) => { this.initTrackRequestIds.set(initTrackName, id); },
        (id) => { if (this.initTrackRequestIds.get(initTrackName) === id) this.initTrackRequestIds.delete(initTrackName); });
      } catch (err) {
        failInitTrack(err instanceof Error ? err : new Error(String(err)));
      }
    })();

    return promise;
  }

  /**
   * The playing video track does not decode here: mark it, report it once, and
   * switch to the track played before it, else another track of its view, else
   * another view of its program, else any other video track.
   */
  private leaveUndecodableVideo(error: Error): void {
    const current = this.activeTrackName('video');
    if (current === undefined || this.undecodableVideoTracks.has(current)) return;
    this.undecodableVideoTracks.add(current);
    const fallback = this.decodableFallbackVideoTrack(current);
    this.emitError(createPlayerError(
      'degraded', 'decoder', PlayerErrorCode.VIDEO_DECODE_ERROR,
      `${error.message} ${fallback ? `Switching to "${fallback}".` : 'No other video track to switch to.'}`,
      { cause: error, context: { mediaType: 'video' } },
    ));
    if (!fallback) return;
    this.selectVideoTrack(fallback, 'recovery').catch((err) => {
      this.log.warn('Leaving undecodable "%s" for "%s" failed: %s', current, fallback, err);
    });
  }

  private decodableFallbackVideoTrack(current: string): string | undefined {
    const tracks = this._catalogState?.tracks.filter((t: CatalogTrack) => t.role === 'video') ?? [];
    const cur = tracks.find((t) => t.name === current);
    const playable = (t: CatalogTrack): boolean => t.name !== current
      && !this.undecodableVideoTracks.has(t.name) && isTrackPackagingSupported(t);
    const sameProgram = (t: CatalogTrack): boolean => t.renderGroup === undefined
      || cur?.renderGroup === undefined || t.renderGroup === cur.renderGroup;
    const previous = tracks.find((t) => t.name === this.previousVideoTrack);
    return (previous && playable(previous) ? previous
      : tracks.find((t) => playable(t) && sameProgram(t) && t.altGroup === cur?.altGroup)
        ?? tracks.find((t) => playable(t) && sameProgram(t))
        ?? tracks.find(playable))?.name;
  }

  /**
   * Switch to a different video track from the altGroup.
   *
   * Subscribes to the new track, waits for SUBSCRIBE_OK, then
   * unsubscribes from the old track. The decoder will reconfigure
   * on the next keyframe from the new track.
   *
   * @param trackName Name of the video track to switch to
   * @throws If the track name is not found in the catalog
   * @see draft-ietf-moq-msf-00 §4.2 (clean switch at group boundaries)
   * @see draft-ietf-moq-transport-16 §9.9 (SUBSCRIBE)
   */
  async selectVideoTrack(
    trackName: string,
    reason: string = 'manual',
    abrAction?: 'downshift' | 'upshift',
  ): Promise<void> {
    // A recovery switch fails an upshift on trial; a stall step-down does over the longer stall window.
    if (reason === 'recovery') this.noteAbrDownshift(this.clock.now(), abrAction === 'downshift');
    // One video switch at a time: a second one (ABR, recovery, view, program,
    // manual) racing the first through its awaits would overwrite the pending
    // switch and orphan a subscription.
    if (this.pendingVideoSwitch || this.switchInProgress || this.videoSwitchStarting) {
      if (this.pendingVideoSwitch?.newTrackName === trackName || this.videoSwitchStartingTarget === trackName) {
        if (reason === 'manual') this.qualityController?.lockManual();
        return;
      }
      // A manual pick wins over a quality switch in flight, not over a view or program change.
      const inFlight = this.pendingVideoSwitch?.reason ?? this.videoSwitchStartingReason;
      if (reason !== 'manual' || inFlight === 'view' || inFlight === 'program') {
        throw new Error('Cannot switch video track: a video track switch is already in progress');
      }
      // No await between the wait's end and the reservation below: one waiting pick goes at a time.
      while ((this.videoSwitchStarting || this.switchInProgress) && !this._destroyed) {
        await this.videoSwitchChange();
      }
      if (this._destroyed) return;
      const sw = this.pendingVideoSwitch;
      if (sw?.newTrackName === trackName) {
        this.qualityController?.lockManual();
        return;
      }
      if (sw) this.abortPendingVideoSwitch(sw, new Error(`superseded by a manual pick of "${trackName}"`), { quiet: true });
    }
    this.videoSwitchStarting = true;
    this.videoSwitchStartingTarget = trackName;
    this.videoSwitchStartingReason = reason;
    const start = this.startVideoSwitch(trackName, reason, abrAction);
    this.videoSwitchStart = start.then(() => undefined, () => undefined);
    try {
      await start;
    } finally {
      this.videoSwitchStarting = false;
      this.videoSwitchStartingTarget = null;
      this.videoSwitchStartingReason = null;
      this.videoSwitchStart = null;
    }
  }

  /**
   * Settles when the video switch in flight may have moved on: it started,
   * committed or failed, or VIDEO_SWITCH_RECHECK_MS passed, which covers paths
   * that clear a switch without an outcome (a migration).
   */
  private videoSwitchChange(): Promise<void> {
    return new Promise((resolve) => {
      const offs: Array<() => void> = [];
      const done = (): void => { clearTimeout(timer); for (const off of offs) off(); resolve(); };
      const timer = setTimeout(done, MoqtPlayer.VIDEO_SWITCH_RECHECK_MS);
      offs.push(this.emitter.on('quality_switched', done), this.emitter.on('quality_switch_failed', done));
      void this.videoSwitchStart?.then(done);
    });
  }
  private static readonly VIDEO_SWITCH_RECHECK_MS = 250;

  /** Body of `selectVideoTrack`, serialized by it. */
  private async startVideoSwitch(
    trackName: string,
    reason: string,
    abrAction?: 'downshift' | 'upshift',
  ): Promise<void> {
    if (!this._catalogState || !this.connection || !this.subscriptionManager) {
      throw new Error('Cannot switch track: player not loaded');
    }

    // Find the target track in the catalog
    const targetTrack = this._catalogState.tracks.find(
      (t: CatalogTrack) => t.name === trackName && t.role === 'video',
    );
    if (!targetTrack) {
      throw new Error(`Unknown video track: "${trackName}"`);
    }
    // LOCMAF §5: a receiver MUST NOT subscribe to a LOCMAF version it does not support.
    if (!isTrackPackagingSupported(targetTrack)) {
      throw new Error(
        `Cannot switch to "${trackName}": unsupported LOCMAF version "${locmafVersionOf(targetTrack) ?? ''}" (LOCMAF §5)`,
      );
    }
    if (!this.undecodableVideoTracks.has(trackName) && this.config.canDecodeVideo
        && !(await this.config.canDecodeVideo(targetTrack))) {
      this.undecodableVideoTracks.add(trackName);
    }
    if (this.undecodableVideoTracks.has(trackName)) {
      throw new Error(`Cannot switch to "${trackName}": ${targetTrack.codec ?? 'its codec'} does not decode here`);
    }

    // Find the current video subscription
    let currentVideoRequestId: bigint | null = null;
    let currentVideoTrackName: string | null = null;
    for (const [requestId, sub] of this.activeSubscriptions) {
      if (sub.mediaType === 'video') {
        currentVideoRequestId = requestId;
        currentVideoTrackName = sub.trackName;
        break;
      }
    }

    const removed = this.qualityController?.currentVideoTrack;
    const currentTrack = this._catalogState.tracks.find(t => t.role === 'video' && t.name === currentVideoTrackName)
      ?? (removed?.name === currentVideoTrackName ? removed : undefined);
    if (!currentTrack) throw new Error('Cannot switch track: video selection not ready');

    // A rejected selection must not change the active group's ABR policy.
    if (reason === 'manual') this.qualityController?.lockManual();

    // No-op if already on the target track
    if (currentVideoTrackName === trackName) return;

    // A track of another view (altGroup) is different content, not a quality
    // alternative: §4.2 group alignment does not hold across views, and its
    // init segment (resolution, aspect, SPS/PPS) always differs.
    // A track of another program (renderGroup) is different content too.
    const viewChange = (currentTrack.altGroup !== targetTrack.altGroup || currentTrack.renderGroup !== targetTrack.renderGroup)
      ? { from: currentTrack.altGroup, to: targetTrack.altGroup }
      : undefined;

    // For CMAF: every switch appends the target's own init segment, since an
    // equal codec string does not imply the same track_ID, parameter sets or
    // trex. Resolve the init source up-front so the actual switch — fired in
    // completePendingVideoSwitch when the new keyframe arrives — has
    // bytes in hand and stays atomic.
    //
    // Source priority:
    //   1. inline `targetTrack.initData` (catalog ships it)
    //   2. inline `targetTrack.initRef` → root initDataList
    //   3. cached `initSegmentByTrack[targetTrack.initTrack]` (already subscribed)
    //   4. lazy-subscribe to `targetTrack.initTrack` and await first delivery
    //
    // Validate UP-FRONT (before mutating any state): if the catalog
    // provides neither initData nor initTrack for a codec change, the
    // switch can't proceed. Reject now so the existing subscription
    // stays intact — better than racing the rejection mid-async, where
    // the abort path would have to undo a partial commit.
    const cmafTarget = this.usesMse(targetTrack.packaging) && targetTrack.codec !== undefined;
    const needsCodecChange = cmafTarget
        && (this.currentVideoCodec === null
            || targetTrack.codec !== this.currentVideoCodec
            || viewChange !== undefined);
    const declaresInit = targetTrack.initData !== undefined || targetTrack.initRef !== undefined
        || targetTrack.initTrack !== undefined;
    if (needsCodecChange || (cmafTarget && declaresInit)) {
      // Resolve the inline init once (track.initData or an initRef → root inline
      // initDataList entry); fall back to an initTrack subscription otherwise.
      let inlineInit: Uint8Array | undefined;
      try {
        inlineInit = this.decodeResolvedInlineInitData(targetTrack);
      } catch (err) {
        throw new Error(
          `Cannot switch to "${trackName}": ${err instanceof Error ? err.message : String(err)} for codec "${targetTrack.codec}"`,
        );
      }
      if (needsCodecChange && !inlineInit && !targetTrack.initTrack) {
        throw new Error(
          `Cannot switch to "${trackName}": catalog provides no inline init (initData/initRef) or initTrack for codec "${targetTrack.codec}"`,
        );
      }
      this.log.info('[SWITCH] prepare "%s" → "%s" (codec "%s" → "%s"): prefetching init',
        currentVideoTrackName, trackName,
        this.currentVideoCodec ?? '(unknown)', targetTrack.codec);
      if (!inlineInit && targetTrack.initTrack) {
        try {
          await this.ensureInitTrack(targetTrack.initTrack);
        } catch (err) {
          this.log.warn('[SWITCH] init prefetch failed: %s',
            err instanceof Error ? err.message : String(err));
          throw err;
        }
      }
      // Inline init bytes — nothing to await.
    } else if (targetTrack.packaging === 'locmaf' && targetTrack.initTrack) {
      // LOCMAF reconstructs against the target's OWN CMAF Header (track_ID,
      // timescale, trex defaults feed durations and decode times), so even a
      // same-codec switch needs that header in hand before its objects arrive.
      // @see draft-einarsson-moq-locmaf-01 §6, §15.1
      let inlineInit: Uint8Array | undefined;
      try {
        inlineInit = this.decodeResolvedInlineInitData(targetTrack);
      } catch (err) {
        throw new Error(`Cannot switch to "${trackName}": ${err instanceof Error ? err.message : String(err)}`);
      }
      if (!inlineInit) {
        this.log.info('[SWITCH] locmaf "%s" → "%s": prefetching CMAF Header from init track "%s"',
          currentVideoTrackName, trackName, targetTrack.initTrack);
        await this.ensureInitTrack(targetTrack.initTrack);
      }
    }

    // Subscribe to new track starting from the NEXT group boundary.
    // §4.2: altGroup tracks are time-aligned at group boundaries.
    // Using AbsoluteStart at currentGroup+1 avoids replaying the current
    // group (which was already rendered in the old resolution), preventing
    // visual backtrack and A/V desync from past-timestamp bursts.
    // Across views the group IDs are numbered independently, so a live view
    // switch joins at the new track's next group boundary instead.
    const currentGroup = this.videoPipeline?.currentGroupId ?? -1n;
    const isLive = targetTrack?.isLive === true;
    const nextGroup = currentGroup >= 0n && !(viewChange && isLive) ? currentGroup + 1n : undefined;
    const subscribeOptions = nextGroup !== undefined
      ? {
          ...this.mediaSubscribeOptions(isLive),
          subscriptionFilter: {
            type: 'AbsoluteStart' as const,
            startGroup: varint(nextGroup),
            startObject: varint(0n),
          },
        }
      : this.mediaSubscribeOptions(isLive);
    this.log.info('[SWITCH] subscribing at group=%s (current=%s)', nextGroup ?? 'latest', currentGroup);
    // Determine packaging from catalog
    const packaging: TrackPackaging = mediaTrackPackaging(targetTrack.packaging);
    const switchConn = this.connection;
    const reqIdBigInt = await this.subscribeReplacementTrack(trackName, 'video', packaging, subscribeOptions);

    if (!this.subscriptionManager) return; // destroyed during await
    // Refused (REQUEST_ERROR) or superseded by a session migration while the
    // SUBSCRIBE was being sent: there is nothing to switch to.
    if (this.connection !== switchConn || !this.activeSubscriptions.has(reqIdBigInt)) {
      throw new Error(`Cannot switch to "${trackName}": its subscription ended before the switch started`);
    }

    this.log.info('[SWITCH] start: "%s" → "%s" (newReqId=%s, oldReqId=%s)',
      currentVideoTrackName, trackName, reqIdBigInt, currentVideoRequestId);

    // Defer old subscription teardown until the new track delivers its
    // first object — both tracks run concurrently during the overlap.
    // §4.2: "an MSF receiver SHOULD be able to cleanly switch between
    // time-aligned media tracks at group boundaries."
    if (currentVideoRequestId !== null) {
      this.pendingVideoSwitch = {
        oldRequestId: currentVideoRequestId,
        oldTrackName: currentVideoTrackName ?? '',
        newTrackName: trackName,
        newRequestId: reqIdBigInt,
        newTrackPackaging: packaging,
        reason,
        ...(abrAction ? { abrAction } : {}),
        ...(viewChange ? { viewChange } : {}),
        ...(reason === 'program' ? { programLeg: true } : {}),
      };
      const sw = this.pendingVideoSwitch;
      if (this.switchNoDataTimeout !== null) clearTimeout(this.switchNoDataTimeout);
      this.switchNoDataTimeout = setTimeout(() => {
        this.switchNoDataTimeout = null;
        if (this.pendingVideoSwitch !== sw || this.switchInProgress
            || this.switchStagingBuffer.length > 0 || this.cmafSwitchStagingBuffer.length > 0) return;
        this.log.warn('[SWITCH] "%s" delivered nothing in %dms — abandoning the switch', trackName, SWITCH_NO_DATA_TIMEOUT_MS);
        this.abortPendingVideoSwitch(sw, new Error(`no media from "${trackName}" within ${SWITCH_NO_DATA_TIMEOUT_MS} ms`));
      }, SWITCH_NO_DATA_TIMEOUT_MS);
    }

    // Emit "intent" event up-front so the UI can render a transitional
    // state. The "committed" event (`quality_switched`) and the stats
    // record fire only once `completePendingVideoSwitch` succeeds; on
    // rollback `quality_switch_failed` fires instead.
    this.emitter.emit('quality_switching', {
      type: 'quality_switching',
      fromTrackName: currentVideoTrackName ?? '',
      toTrackName: trackName,
      reason,
    });
  }

  /**
   * Complete a pending make-before-break video track switch.
   *
   * Called when a keyframe (objectId === 0n) arrives from the new track,
   * or by the safety timeout/overflow. Flushes old decoder (pending frames
   * drain to renderer), reconfigures for the new codec, then feeds all
   * staged objects to the pipeline.
   *
   * The renderer's FIFO queue ensures old frames play out before new frames.
   */
  private completePendingVideoSwitch(): void {
    // Re-entry guard: the keyframe-detect path in onCmafObject fires
    // for every object with objectId===0n, but only the first one
    // should drive the switch. Subsequent staged objects pile up in
    // the buffer and get flushed by the in-flight .then().
    if (this.switchInProgress) return;
    const sw = this.pendingVideoSwitch;
    if (!sw) return;
    this.switchInProgress = true;
    if (sw.oldTrackName) this.previousVideoTrack = sw.oldTrackName;

    // Clear the safety timeouts
    this.clearVideoSwitchTimers();

    if (!this.connection || !this.subscriptionManager) {
      this.pendingVideoSwitch = null;
      this.switchInProgress = false;
      this.switchStagingBuffer = [];
      this.cmafSwitchStagingBuffer = [];
      return;
    }

    const newTrack = this._catalogState?.tracks.find(
      (t: CatalogTrack) => t.name === sw.newTrackName && t.role === 'video',
    );

    // CMAF path: append the new track's init segment (the adapter retypes
    // the SourceBuffer only when the MIME type changes) BEFORE the old
    // track is unsubscribed. If that fails, or a codec change has no init
    // bytes, the switch is aborted cleanly — old track keeps playing, new
    // track is unsubscribed, staged bytes are dropped — and the user sees
    // an error event. Without this, a failed pivot tears down the only
    // known-good subscription and strands playback in an unrecoverable state.
    const cmafTarget = newTrack !== undefined && this.usesMse(newTrack.packaging)
      && newTrack.codec !== undefined;
    const codecChange = cmafTarget
      && (this.currentVideoCodec === null
          || newTrack.codec !== this.currentVideoCodec
          || sw.viewChange !== undefined);

    let initData: Uint8Array | undefined;
    if (cmafTarget && newTrack && this.mediaSource?.changeType) {
      // Inline init (`initData` or an `initRef` → root inline entry) is Base64
      // (CatalogTrack §5.1.20 / MSF-01 §5.1.7); decode it. initTrack-delivered
      // cache holds raw Uint8Array.
      try {
        initData = this.decodeResolvedInlineInitData(newTrack)
          ?? (newTrack.initTrack ? this.initSegmentByTrack.get(newTrack.initTrack) : undefined);
      } catch (err) {
        this.abortPendingVideoSwitch(sw, err instanceof Error ? err : new Error(String(err)));
        return;
      }
      if (!initData && codecChange) {
        // selectVideoTrack should have pre-fetched this. Hitting here
        // means the catalog has neither inline initData nor an
        // initTrack for the target codec — abort, don't touch old.
        this.log.warn(
          '[SWITCH] init bytes missing for codec change → "%s" — aborting switch, old track stays active',
          newTrack.codec,
        );
        this.abortPendingVideoSwitch(sw, new Error(
          `Cannot switch to "${sw.newTrackName}": init bytes missing for codec "${newTrack.codec ?? ''}"`,
        ));
        return;
      }
    }

    if (initData && newTrack && this.mediaSource?.changeType) {
      this.log.info('[SWITCH] appending target init via MSE changeType: "%s" → "%s" (codec "%s" → "%s")',
        sw.oldTrackName, sw.newTrackName, this.currentVideoCodec ?? '(unknown)', newTrack.codec);
      // Pin the assembler to the new track first: old-track fragments that
      // arrive while the target init is appended must not follow it (an old
      // keyframe would decode with the new parameter sets). New-track
      // objects keep staging until the flush below.
      const pinnedInit = initData;
      this.cmafAssembler?.selectTrack?.('video', sw.newTrackName);
      this.mediaSource.changeType('video', newTrack.codec ?? '', pinnedInit)
        .then(() => {
          if (this.pendingVideoSwitch !== sw) return; // aborted or destroyed meanwhile
          // The new track's timescale and trex defaults drive the rebase.
          this.cmafAssembler?.setInitSegment?.('video', pinnedInit);
          // A MediaSource rebuild re-initializes from the playing rendition.
          if (this.cmafPendingInit?.video) {
            this.cmafPendingInit.video = { codec: newTrack.codec ?? '', bytes: pinnedInit };
          }
          // Pivot succeeded. NOW it's safe to tear down the old track
          // and flush the staged new-track segments into the reinitialized
          // SourceBuffer.
          this.unsubscribeOldVideoTrack(sw);
          this.currentVideoCodec = newTrack.codec ?? null;
          this.flushCmafStagedBuffer(sw);
        }, (err: unknown) => {
          // Only the re-type itself fails the switch — never a throw from the
          // commit above (e.g. an app's event listener), which already happened.
          if (this.pendingVideoSwitch !== sw) return;
          // Pivot failed. The old SourceBuffer is still good for the
          // old codec — keep that subscription running, drop new.
          this.log.warn('[SWITCH] changeType failed: %s — aborting switch, old track stays active',
            err instanceof Error ? err.message : String(err));
          this.cmafAssembler?.selectTrack?.('video', sw.oldTrackName);
          this.abortPendingVideoSwitch(sw,
            err instanceof Error ? err : new Error(String(err)));
        });
      return;
    }

    // ── LOC, and CMAF without a target init: tear down old, then commit new ──
    this.unsubscribeOldVideoTrack(sw);

    // Find the keyframe group ID for resetForTrackSwitch — use the
    // group that holds the staged keyframe, not the first staged object
    // (which might be a partial group from a mid-stream subscription).
    const keyframeEntry = this.switchStagingBuffer.find(s => s.keyframe);
    const firstGroupId = keyframeEntry
      ? BigInt(keyframeEntry.obj.groupId)
      : (this.switchStagingBuffer.length > 0
        ? BigInt(this.switchStagingBuffer[0]!.obj.groupId)
        : 0n);

    // On the old track's timeline the A/V reference holds and what is decoded plays out.
    const firstCaptureUs = (keyframeEntry ?? this.switchStagingBuffer[0])?.headers?.captureTimestamp;
    const firstOffsetUs = firstCaptureUs !== undefined
      ? this.syncController?.computeAudioRenderTime(firstCaptureUs)?.offsetUs : undefined;
    const continues = firstOffsetUs !== undefined && Math.abs(firstOffsetUs) <= SWITCH_SAME_TIMELINE_US;

    // Reset pipeline jitter buffer for new track
    this.videoPipeline?.resetForTrackSwitch(firstGroupId, continues);

    // Reconfigure pipeline + decoder with new track's codec/initData.
    // The flush-before-reconfigure in WebCodecsVideoDecoder.configure()
    // pushes old decoder's pending frames to the renderer queue first.
    if (newTrack && this.videoPipeline) {
      this.commandDispatcher?.updateVideoCodec(
        newTrack.codec ?? '', newTrack.width, newTrack.height,
      );
      const trackInfo: TrackInfo = {
        video: defined({
          codec: newTrack.codec ?? '',
          initData: this.pipelineInitData(newTrack),
          width: newTrack.width,
          height: newTrack.height,
        }),
        audio: undefined,
      };
      configurePipelines(
        {
          videoPipeline: this.videoPipeline,
          audioPipeline: null,
          syncController: this.syncController!,
          recoveryController: this.recoveryController!,
          commandDispatcher: this.commandDispatcher!,
          mediaSource: null,
        },
        trackInfo,
      );
    }

    // Feed staged objects to pipeline, starting from the keyframe.
    // Drop any pre-keyframe objects: a mid-stream subscription can
    // deliver the tail of group G before the keyframe of group G+1.
    // Those tail P-frames have no reference in the new decoder and
    // would cause decode errors.
    const staged = this.switchStagingBuffer;
    this.switchStagingBuffer = [];
    const keyframeIdx = staged.findIndex(s => s.keyframe);
    const toFlush = keyframeIdx >= 0 ? staged.slice(keyframeIdx) : staged;
    for (const { obj: stagedObj, headers: stagedHeaders } of toFlush) {
      this.videoPipeline?.pushObject(stagedObj, stagedHeaders);
    }

    this.flushCmafStagedBuffer(sw);

    // Another timeline: re-anchor A/V sync from the new track's first frame.
    if (!continues) this.syncController?.reset();

    this.log.info('[SWITCH] complete (sync): "%s" → "%s" (LOC staged=%d, firstGroup=%s)',
      sw.oldTrackName, sw.newTrackName, staged.length, firstGroupId);
  }

  /**
   * Tear down the OLD track from a pending switch. Used by the
   * success paths (sync LOC/CMAF-same-codec, async CMAF-change after
   * `mediaSource.changeType` resolves).
   */
  private unsubscribeOldVideoTrack(sw: NonNullable<MoqtPlayer['pendingVideoSwitch']>): void {
    this.stopRecoveringTrack('video', sw.oldTrackName);
    if (!this.connection || !this.subscriptionManager) return;
    this.retireMediaSubscription(sw.oldRequestId, this.connection);
    void this.unsubscribeOn(this.connection, sw.oldRequestId).catch(() => { /* already gone */ });
  }

  /**
   * Flush the CMAF staging buffer through the assembler in arrival
   * order — keyframe first, then any P-frames that piled up while
   * `changeType` was in flight. Releases the switch gate at the end.
   */
  private flushCmafStagedBuffer(
    sw: NonNullable<MoqtPlayer['pendingVideoSwitch']>,
  ): void {
    // The replacement is now authoritative. Pin it before replaying staged
    // bytes so a late object from the retired stream cannot switch the
    // assembler back after this commit.
    this.cmafAssembler?.selectTrack?.('video', sw.newTrackName);
    this.locmafDecoders.delete(sw.oldTrackName);
    this.locmafDecoderInit.delete(sw.oldTrackName);
    this.locmafHealth.delete(sw.oldTrackName);
    const cmafStaged = this.cmafSwitchStagingBuffer;
    this.cmafSwitchStagingBuffer = [];
    for (const { trackName: stagedTrack, mediaType: stagedMt, groupId, subgroupId, payload } of cmafStaged) {
      this.cmafAssembler?.push(stagedMt, stagedTrack, groupId, payload, subgroupId);
    }
    if (cmafStaged.length > 0) {
      this.log.info('[SWITCH] CMAF flush: "%s" → "%s" (staged=%d)',
        sw.oldTrackName, sw.newTrackName, cmafStaged.length);
    }
    this.pendingVideoSwitch = null;
    this.switchInProgress = false;

    // Switch is now committed — commit controllers, record stat, fire event.
    // All mutation is deferred to this point. ABR/recovery initiation paths
    // use non-mutating peeks so abort leaves state unchanged.
    const newTrack = this._catalogState?.tracks.find(
      (t: CatalogTrack) => t.name === sw.newTrackName && t.role === 'video',
    );
    if (newTrack) {
      this._stats.recordQualitySwitch(defined({
        codec: newTrack.codec,
        bitrate: newTrack.bitrate,
        width: newTrack.width,
        height: newTrack.height,
      }));
    }
    // Commit QualityController to the new track index (and view / program).
    const fromProgram = this.qualityController?.currentProgram;
    this.qualityController?.commitVideoTrack(sw.newTrackName);
    // An ABR upshift goes on trial when it commits; a refused one never does.
    if (sw.abrAction === 'upshift') this.lastAbrUpshiftUs = this.clock.now();
    this.syncBufferAbrController();
    this.emitter.emit('quality_switched', {
      type: 'quality_switched',
      fromTrackName: sw.oldTrackName,
      toTrackName: sw.newTrackName,
      reason: sw.reason,
    });
    if (sw.viewChange && (sw.viewChange.from !== undefined || sw.viewChange.to !== undefined)) {
      this.log.info('[SWITCH] view %s → %s ("%s")',
        sw.viewChange.from ?? '(none)', sw.viewChange.to ?? '(none)', sw.newTrackName);
      this.emitter.emit('view_changed', {
        type: 'view_changed',
        fromView: sw.viewChange.from,
        toView: sw.viewChange.to,
        trackName: sw.newTrackName,
      });
    }
    if (sw.programLeg) this.settleProgramLeg('video', true);
    else this.emitProgramChange(fromProgram);
  }

  /**
   * Roll back a pending switch when the codec pivot can't proceed
   * (changeType rejected, or init bytes missing). The old track stays
   * subscribed and continues feeding the (still-correctly-typed)
   * SourceBuffer; the new track is unsubscribed; staged bytes are
   * discarded; an error event surfaces to the application.
   */
  /** `quiet`: superseded, not failed — reported as quality_switch_failed only, not as an error. */
  private abortPendingVideoSwitch(
    sw: NonNullable<MoqtPlayer['pendingVideoSwitch']>,
    cause: Error,
    { quiet = false }: { quiet?: boolean } = {},
  ): void {
    if (this.pendingVideoSwitch === sw) this.clearVideoSwitchTimers();
    if (this.connection && this.subscriptionManager) {
      this.retireMediaSubscription(sw.newRequestId, this.connection);
      // Async: a sync try/catch would let the rejection escape (the relay may
      // already have dropped a refused or ended subscription).
      void this.unsubscribeOn(this.connection, sw.newRequestId).catch(() => { /* gone */ });
    }
    this.cmafSwitchStagingBuffer = [];
    this.switchStagingBuffer = [];
    this.locmafDecoders.delete(sw.newTrackName);
    this.locmafDecoderInit.delete(sw.newTrackName);
    this.locmafHealth.delete(sw.newTrackName);
    this.pendingVideoSwitch = null;
    this.switchInProgress = false;
    this.emitter.emit('quality_switch_failed', {
      type: 'quality_switch_failed',
      fromTrackName: sw.oldTrackName,
      toTrackName: sw.newTrackName,
      reason: sw.reason,
      error: cause,
    });
    if (!quiet) {
      this.emitError(createPlayerError(
        'degraded',
        'decoder',
        PlayerErrorCode.VIDEO_DECODE_ERROR,
        `Track switch to "${sw.newTrackName}" failed: ${cause.message}`,
        { cause, context: { newTrackName: sw.newTrackName, oldTrackName: sw.oldTrackName } },
      ));
    }
    if (sw.programLeg) this.settleProgramLeg('video', false);
    // The old subscription may have ended meanwhile: subscribe to its track again.
    if (!this._destroyed && this.activeTrackName('video') === undefined) {
      this.scheduleResubscribe(sw.oldTrackName, 'too_far_behind');
    }
  }

  /** Clear the staging and no-data timeouts of the pending video switch. */
  private clearVideoSwitchTimers(): void {
    if (this.switchStagingTimeout !== null) clearTimeout(this.switchStagingTimeout);
    this.switchStagingTimeout = null;
    if (this.switchNoDataTimeout !== null) clearTimeout(this.switchNoDataTimeout);
    this.switchNoDataTimeout = null;
    this.switchAwaitsTail = false;
  }

  /** The new LOC track's keyframe is in; the switch waits for the rest of the old group. */
  private switchAwaitsTail = false;

  /** Whether frames of the old LOC track before the new one's keyframe are missing, with picture left to show meanwhile. */
  private oldTrackOwesTail(): boolean {
    const sw = this.pendingVideoSwitch;
    if (!sw || this.switchInProgress) return false;
    const startUs = this.switchStagingBuffer.find(s => s.keyframe)?.headers?.captureTimestamp;
    const lastUs = this.videoPipeline?.lastFrameUs ?? null;
    if (startUs === undefined || lastUs === null) return false;
    const missingUs = startUs - lastUs;
    return missingUs > SWITCH_TAIL_HOLE_US && missingUs < BigInt(SWITCH_SAME_TIMELINE_US)
      && (this.commandDispatcher?.videoQueuedAheadMs ?? 0) > SWITCH_TAIL_MIN_AHEAD_MS;
  }

  // ─── Event API ──────────────────────────────────────────

  /**
   * Register an event listener.
   * @returns Unsubscribe function.
   */
  on<K extends keyof PlayerEventMap>(
    event: K,
    fn: (data: PlayerEventMap[K]) => void,
  ): () => void {
    return this.emitter.on(event, fn);
  }

  /** Remove a specific event listener. */
  off<K extends keyof PlayerEventMap>(
    event: K,
    fn: (data: PlayerEventMap[K]) => void,
  ): void {
    this.emitter.off(event, fn);
  }

  // ─── Lifecycle ──────────────────────────────────────────

  /**
   * Connect to the relay and subscribe to the catalog.
   *
   * Sequence:
   * 1. Create adapter
   * 2. Connect (CLIENT_SETUP → SERVER_SETUP)
   * 3. Wire adapter callbacks
   * 4. Subscribe to catalog track
   *
   * @see draft-ietf-moq-transport-16 §3.3 (CLIENT_SETUP)
   * @see draft-ietf-moq-msf-00 §9.1 (catalog before media)
   * @see draft-ietf-moq-msf-00 §5.1.10 (catalog track name = "catalog")
   */
  async load(): Promise<void> {
    this.transitionState(PlayerState.LOADING);
    this._stats.recordLoadStart();
    this.log.info('Connecting to %s', this.config.url);

    this.emitter.emit('session_connecting', {
      type: 'session_connecting',
      url: this.config.url,
    });

    // Create or use externally owned connection
    let conn: MoqtConnection;
    if (this.config.connection) {
      conn = this.config.connection;
      this._adapterOwned = false;
    } else {
      conn = this.config.createConnection
        ? this.config.createConnection()
        : this.createDefaultConnection();
      this._adapterOwned = true;
    }
    this.connection = conn;
    this.beginAnalyticsSession(conn);

    // Wire connection callbacks before connect
    this.wireConnection(conn);

    // Initialize managers
    this.catalogManager = new CatalogManager(namespaceDisplay(this.config.namespace));
    this.qualityController = new QualityController({
      autoQuality: this.config.autoQuality!,
      startLevel: this.config.startLevel!,
      ...(this.config.capLevelToResolution ? { capLevelToResolution: this.config.capLevelToResolution } : {}),
      ...(this.config.initialProgram !== undefined ? { initialProgram: this.config.initialProgram } : {}),
      ...(this.config.preferredLanguage !== undefined ? { preferredLanguage: this.config.preferredLanguage } : {}),
      qualitySwitchCooldownMs: this.config.qualitySwitchCooldownMs!,
      clock: this.clock,
    });
    this.subscriptionManager = new SubscriptionManager();
    this.bandwidthEstimator = new BandwidthEstimator();
    this.resetVideoLag();

    // Set draft version for version-aware KVP encoding
    // Draft-14 §1.4.2: absolute type IDs
    // Draft-16 §1.4.2: delta-encoded type IDs
    if (this.config.draftVersion) {
      this.subscriptionManager.draftVersion = this.config.draftVersion;
    }

    // Apply object transform from config
    if (this.config.objectTransform) {
      this.subscriptionManager.objectTransform = this.config.objectTransform;
    }

    // Apply custom extension parser from config (e.g., non-LOC relay interop)
    if (this.config.extensionParser) {
      this.subscriptionManager.extensionParser = this.config.extensionParser;
    }

    // Wire object delivery → media_object events + pipeline routing
    this.subscriptionManager.onObject = (mediaType, trackName, obj, headers) => {
      // Liveness: ANY object on this track (data, gap, or staged-for-switch)
      // proves the delivery path is alive — stamp before every early return.
      this.stampMediaArrival(BigInt(obj.trackAlias));
      if (this.skipEmptyMediaObject(mediaType, obj)) return;

      // Audio switch: every audio frame is a sync point, so the first object
      // of the new track commits it; routing then continues as normal.
      const audioSwitch = this.pendingAudioSwitch;
      if (audioSwitch && !audioSwitch.mse && mediaType === 'audio' && trackName === audioSwitch.newTrackName) {
        this.commitLocAudioSwitch(audioSwitch, BigInt(obj.groupId));
      }

      // Make-before-break track switch: stage new-track objects until a
      // keyframe arrives, keeping the old track playing the entire time.
      // @see draft-ietf-moq-msf-00 §4.2 (seamless switch at group boundaries)
      if (this.pendingVideoSwitch && mediaType === 'video'
          && trackName === this.pendingVideoSwitch.newTrackName) {
        const keyframe = this.isLocSwitchKeyframe(trackName, obj, headers);
        this.switchStagingBuffer.push({ obj, headers, keyframe });

        // Start safety timeout on first staged object
        if (this.switchStagingBuffer.length === 1) {
          const stagingFor = this.pendingVideoSwitch;
          this.switchStagingTimeout = setTimeout(() => {
            if (this.pendingVideoSwitch !== stagingFor) return; // that switch already ended
            this.log.warn('[SWITCH] keyframe timeout — force-completing after %dms', SWITCH_STAGING_TIMEOUT_MS);
            this.completePendingVideoSwitch();
          }, SWITCH_STAGING_TIMEOUT_MS);
        }

        // Complete when a keyframe arrives and the old track has reached it
        if (keyframe) {
          this.switchAwaitsTail = this.oldTrackOwesTail();
          if (!this.switchAwaitsTail) this.completePendingVideoSwitch();
        } else if (this.switchStagingBuffer.length >= SWITCH_STAGING_MAX_OBJECTS) {
          this.log.warn('[SWITCH] staging overflow (%d objects) — force-completing', SWITCH_STAGING_MAX_OBJECTS);
          this.completePendingVideoSwitch();
        }

        return; // don't route to old pipeline — staged for later
      }

      if (mediaType === 'video') {
        this.log.debug('[OBJ] %s "%s" group=%s obj=%s alias=%s %dB',
          mediaType, trackName, obj.groupId, obj.objectId, obj.trackAlias,
          obj.kind === 'data' && obj.payload ? obj.payload.byteLength : 0);
      } else {
        this.log.debug('Object %s group=%s obj=%s (%s, %dB)',
          mediaType, obj.groupId, obj.objectId, obj.kind,
          obj.kind === 'data' && obj.payload ? obj.payload.byteLength : 0);
      }

      // Stats: first object + network counters
      this._stats.recordFirstObjectReceived();
      if (obj.kind === 'data') {
        const bytes = obj.payload ? obj.payload.byteLength : 0;
        this._stats.recordMediaObject(bytes);
        this.recordInbound(trackName, obj, bytes);
        this.recordDeliverySpans(obj);
        this.noteGroupSequence(mediaType, trackName, BigInt(obj.trackAlias), BigInt(obj.groupId));
        if (this.resumeAsks.size > 0) this.askPastCurrentGroup(obj);
        if (mediaType === 'video' && bytes > 0) {
          const gid = BigInt(obj.groupId);
          if (gid !== this.bwEstimatorGroupId) {
            if (this.bwEstimatorGroupBytes > 0) {
              this.bandwidthEstimator?.recordGroup(
                this.bwEstimatorGroupBytes, this.clock.now(),
              );
            }
            this.bwEstimatorGroupId = gid;
            this.bwEstimatorGroupBytes = bytes;
          } else {
            this.bwEstimatorGroupBytes += bytes;
          }
        }
      } else {
        this._stats.recordGapObject();
      }

      this.lastMediaArrivalUs = this.clock.now();
      if (obj.kind === 'data' && headers.captureTimestamp !== undefined) {
        this.reportMeasures?.jitter.frame(trackName, this.lastMediaArrivalUs, Number(headers.captureTimestamp));
      }
      if (mediaType === 'video' && obj.kind === 'data' && headers.captureTimestamp !== undefined
          && trackName === this.qualityController?.currentVideoTrack?.name) {
        this.recordVideoLag(trackName, Number(headers.captureTimestamp), this.lastMediaArrivalUs);
      }
      // Emit raw event (recording, analytics, custom processing)
      this.emitter.emit('media_object', {
        type: 'media_object',
        mediaType,
        trackName,
        groupId: BigInt(obj.groupId),
        objectId: BigInt(obj.objectId),
        kind: obj.kind,
        ...(obj.kind === 'data' && obj.payload ? { payload: obj.payload } : {}),
        ...(obj.kind === 'data' && obj.extensions ? { extensions: obj.extensions } : {}),
        ...(obj.kind === 'gap' ? { status: BigInt(obj.status ?? 0n) } : {}),
        ...(headers.captureTimestamp !== undefined ? { captureTimestamp: headers.captureTimestamp } : {}),
        ...(headers.timestampIsWallClock !== undefined ? { timestampIsWallClock: headers.timestampIsWallClock } : {}),
        ...(headers.videoFrameMarking?.independent !== undefined ? { isKeyframe: headers.videoFrameMarking.independent } : {}),
        ...this.subscriptionManager?.captureTimeFields(obj, headers),
      });

      // After switch commit starts (switchInProgress), drop old-track
      // objects. During the overlap window BEFORE commit, old-track
      // objects must keep flowing to sustain playback until the new
      // track's keyframe arrives.
      if (this.switchInProgress && this.pendingVideoSwitch
          && mediaType === 'video'
          && trackName === this.pendingVideoSwitch.oldTrackName) {
        return;
      }

      // Route through pipeline for decode processing (LOC §4.2)
      // Drop objects while paused — the pipeline isn't ticking (not draining),
      // so buffering them just fills the jitter buffer and triggers
      // buffer_overflow recovery spam. On resume, pipeline.reset() clears
      // stale state and fresh objects arrive via REQUEST_UPDATE forward:1.
      if (this.stateMachine.state === PlayerState.PAUSED) return;
      const pipeline = mediaType === 'video' ? this.videoPipeline : this.audioPipeline;
      pipeline?.pushObject(obj, headers);
      this.pumpDrain();
    };

    // Wire LOCMAF object delivery → reconstruction into CMAF chunks → assembler.
    // @see draft-einarsson-moq-locmaf-01 §15, §16
    this.subscriptionManager.onLocmafObject = (mediaType, trackName, obj, headers) => {
      this.onLocmafMediaObject(mediaType, trackName, obj, headers);
    };

    // Wire CMAF object delivery → MediaSource adapter (pipeline bypass)
    // §3.3: CMAF objects are moof or mdat — concatenate then feed to MSE
    this.subscriptionManager.onCmafObject = (mediaType, trackName, obj, headers) => {
      // Liveness: stamp before every early return (gates, staging, drops).
      this.stampMediaArrival(BigInt(obj.trackAlias));
      if (this.skipEmptyMediaObject(mediaType, obj)) return;

      // CMAF switch completion handled at raw onObject level (above)

      // Stats
      this._stats.recordFirstObjectReceived();
      if (obj.kind === 'data') {
        const bytes = obj.payload ? obj.payload.byteLength : 0;
        this._stats.recordMediaObject(bytes);
        this.recordInbound(trackName, obj, bytes);
        this.recordDeliverySpans(obj);
        if (mediaType === 'video' || mediaType === 'audio') {
          this.noteGroupSequence(mediaType, trackName, BigInt(obj.trackAlias), BigInt(obj.groupId));
          if (this.resumeAsks.size > 0) this.askPastCurrentGroup(obj);
        }
        // CMAF: one moof+mdat per group — each object IS a group
        if (mediaType === 'video' && bytes > 0) {
          this.bandwidthEstimator?.recordGroup(bytes, this.clock.now());
        }
      } else {
        this._stats.recordGapObject();
      }

      this.lastMediaArrivalUs = this.clock.now();
      // Emit media_object for CMAF too — arrival timing and capture
      // timestamps are packaging-independent, so latency and jitter are
      // measured the same way on both paths.
      const captureFields = this.subscriptionManager?.captureTimeFields(obj, headers);
      this.noteCmafCapture(mediaType, obj, captureFields?.captureTimes);
      this.emitter.emit('media_object', {
        type: 'media_object',
        mediaType,
        trackName,
        groupId: BigInt(obj.groupId),
        objectId: BigInt(obj.objectId),
        kind: obj.kind,
        ...(obj.kind === 'data' && obj.payload ? { payload: obj.payload } : {}),
        ...(obj.kind === 'gap' ? { status: BigInt(obj.status ?? 0n) } : {}),
        ...(headers.captureTimestamp !== undefined ? { captureTimestamp: headers.captureTimestamp } : {}),
        ...(headers.timestampIsWallClock !== undefined ? { timestampIsWallClock: headers.timestampIsWallClock } : {}),
        ...(headers.videoFrameMarking?.independent !== undefined ? { isKeyframe: headers.videoFrameMarking.independent } : {}),
        ...captureFields,
      });

      if (obj.kind !== 'data' || !obj.payload) return;
      if (this.stateMachine.state === PlayerState.PAUSED) return;

      // Gate: media cannot reach MSE before initialization. While init is
      // pending, an in-band ftyp+moov object is accepted as the init
      // source; moof/mdat is dropped loudly and arms the bootstrap
      // deadline (no more silent pre-init drops).
      if (!this.cmafInitialized) {
        this.handlePreInitCmafObject(mediaType, trackName, obj.payload);
        return;
      }

      // Gate: the MediaSource must be attached (MSE `sourceopen`) before
      // anything can reach a SourceBuffer. Browsers defer that attachment
      // while the document is hidden (background tab). Hold media here rather
      // than feeding the assembler, so (a) the shared epoch anchors on the
      // first segment actually appended and (b) on attach we re-sync to the
      // next group start — playback resumes at the live edge on a keyframe
      // instead of on a stale timeline built from dropped segments.
      if (this.mediaSource?.attached === false) {
        if (!this.cmafHoldingForAttach) {
          this.cmafHoldingForAttach = true;
          this.log.info('[CMAF] MediaSource not attached yet (sourceopen pending — hidden tab?); holding media until attached');
        }
        return;
      }

      // Audio switch: the new track's first object commits it; its objects
      // are staged until the SourceBuffer carries the new init.
      const audioSwitch = this.pendingAudioSwitch;
      if (audioSwitch?.mse && mediaType === 'audio' && trackName === audioSwitch.newTrackName) {
        audioSwitch.staged.push({ trackName, groupId: BigInt(obj.groupId), payload: obj.payload });
        if (!audioSwitch.committing) this.commitMseAudioSwitch(audioSwitch);
        return;
      }

      // Gate: video must start from a keyframe (group start, object 0/1).
      // After init, we may be mid-GOP — delta frames without a preceding
      // keyframe cause MSE decode errors. Skip until a new group starts.
      if (mediaType === 'video' && !this.cmafVideoSynced) {
        if (BigInt(obj.objectId) <= 1n) {
          this.cmafVideoSynced = true;
          this.log.debug('[CMAF] video synced at g=%s o=%s', String(obj.groupId), String(obj.objectId));
        } else {
          return;
        }
      }

      // Make-before-break (CMAF): hold new-track segments until a
      // keyframe arrives, keeping the old track playing until then. On
      // keyframe, completePendingVideoSwitch unsubscribes the old track
      // and flushes the staged new-track segments to the assembler in
      // one shot. Without this both tracks would dump overlapping
      // ranges into MSE simultaneously, splicing repeatedly and
      // evicting decoder reference frames.
      if (this.pendingVideoSwitch && mediaType === 'video'
          && trackName === this.pendingVideoSwitch.newTrackName) {
        this.cmafSwitchStagingBuffer.push({
          trackName,
          mediaType,
          groupId: BigInt(obj.groupId),
          subgroupId: obj.subgroupId === undefined ? undefined : BigInt(obj.subgroupId),
          payload: obj.payload,
        });

        if (this.switchStagingTimeout === null) {
          const stagingFor = this.pendingVideoSwitch;
          this.switchStagingTimeout = setTimeout(() => {
            if (this.pendingVideoSwitch !== stagingFor) return; // that switch already ended
            this.log.warn('[SWITCH] CMAF keyframe timeout — force-completing after %dms', SWITCH_STAGING_TIMEOUT_MS);
            this.completePendingVideoSwitch();
          }, SWITCH_STAGING_TIMEOUT_MS);
        }

        // CMAF: splice in at a sync sample. Object 0 of a group is the
        // moof of a fresh GOP, but a relay joining this subscription
        // mid-group can number a delta frame 0 — so trust the chunk's own
        // sample flags when it carries them, and drop the delta frames
        // staged before it (MSE cannot start a new init on them).
        const sync = cmafChunkStartsWithSync(obj.payload) ?? BigInt(obj.objectId) === 0n;
        if (sync) {
          // Before the commit only — once it runs (changeType in flight) the
          // staged keyframe group is already the splice and must be kept.
          if (!this.switchInProgress) this.cmafSwitchStagingBuffer = this.cmafSwitchStagingBuffer.slice(-1);
          this.completePendingVideoSwitch();
        } else if (this.cmafSwitchStagingBuffer.length >= SWITCH_STAGING_MAX_OBJECTS) {
          this.log.warn('[SWITCH] CMAF staging overflow (%d objects) — force-completing',
            SWITCH_STAGING_MAX_OBJECTS);
          this.completePendingVideoSwitch();
        }
        return;
      }

      const groupId = BigInt(obj.groupId);
      if (this.isStaleVideoGroup(mediaType, trackName, groupId)) return;

      // Feed through assembler: pairs moof+mdat per group, patches tfdt, emits segments.
      this.cmafAssembler?.push(mediaType, trackName, groupId, obj.payload,
        obj.subgroupId === undefined ? undefined : BigInt(obj.subgroupId));
    };

    // §2.4.2: Malformed Track — MUST UNSUBSCRIBE, SHOULD deliver error
    this.subscriptionManager.onMalformedTrack = (trackAlias, _mediaType, trackName, error, sourceConnection) => {
      this.handleMalformedTrack(trackAlias, trackName, error, sourceConnection as MoqtConnection | undefined);
    };

    // §7: Media timeline object delivery → update timeline state
    this.subscriptionManager.onTimelineObject = (trackName, obj) => {
      if (obj.kind !== 'data' || !obj.payload) return;
      if (!this.timelineState) return;

      const prevEntryCount = this.timelineState.entries.length;
      this.timelineState = processTimelineObject(this.timelineState, obj.payload);

      const duration = getTimelineDuration(this.timelineState);
      if (prevEntryCount === 0) {
        // First timeline payload — emit timeline_loaded
        this.emitter.emit('timeline_loaded', {
          type: 'timeline_loaded',
          trackName,
          entryCount: this.timelineState.entries.length,
          ...(duration !== undefined ? { duration } : {}),
        });
        if (duration !== undefined) {
          this.emitter.emit('duration_changed', {
            type: 'duration_changed',
            durationMs: duration,
          });
        }
      } else {
        // Incremental update — emit timeline_updated
        this.emitter.emit('timeline_updated', {
          type: 'timeline_updated',
          trackName,
          entryCount: this.timelineState.entries.length,
          ...(duration !== undefined ? { duration } : {}),
        });
      }
    };

    // §8: Event timeline object delivery — parse SAP or generic event records
    // @see draft-ietf-moq-msf-00 §8 (Event Timeline track)
    // @see draft-ietf-moq-cmsf-00 §3.6 (SAP Type Timeline)
    this.subscriptionManager.onEventTimelineObject = (trackName, obj) => {
      if (obj.kind !== 'data' || !obj.payload) return;

      // Look up the catalog track to determine the eventType
      const catalog = this.catalogManager?.currentState;
      const catalogTrack = catalog?.tracks.find((t: CatalogTrack) => t.name === trackName);
      const eventType = catalogTrack?.eventType ?? '';

      try {
        if (eventType === CMSF_SAP_EVENT_TYPE) {
          // CMSF SAP timeline: parse as SAP entries and emit sap_event
          // @see draft-ietf-moq-cmsf-00 §3.6.1
          const entries = parseSapTimeline(obj.payload);
          this.emitter.emit('sap_event', {
            type: 'sap_event',
            trackName,
            entries,
          });
        } else {
          // Generic event timeline: parse records and emit event_timeline
          // @see draft-ietf-moq-msf-00 §8.1
          const records = parseEventTimeline(obj.payload);
          this.emitter.emit('event_timeline', {
            type: 'event_timeline',
            trackName,
            eventType,
            records,
          });
        }
      } catch (err) {
        this.log.warn('Failed to parse eventtimeline object for track "%s": %s',
          trackName, err instanceof Error ? err.message : String(err));
      }
    };

    // §3.1: Init track object delivery → initialize MediaSource with ftyp+moov
    this.subscriptionManager.onInitObject = (trackName, obj) => {
      this.log.debug('[INIT] onInitObject: track=%s kind=%s payloadLen=%d mediaSource=%s',
        trackName, obj.kind, obj.kind === 'data' && obj.payload ? obj.payload.byteLength : 0,
        this.mediaSource ? 'exists' : 'null');
      if (obj.kind !== 'data' || !obj.payload) return;

      // Find which catalog tracks reference this initTrack
      const catalog = this.catalogManager?.currentState;
      if (!catalog) return;

      const videoTrack = catalog.tracks.find(
        (t: CatalogTrack) => t.role === 'video' && t.initTrack === trackName,
      );
      const audioTrack = catalog.tracks.find(
        (t: CatalogTrack) => t.role === 'audio' && t.initTrack === trackName,
      );

      // Cache the init bytes for future track switches instead of
      // re-fetching. Resolves any pending lazy-subscribe waiter.
      this.initSegmentByTrack.set(trackName, obj.payload);
      const pending = this.pendingInitTrackSubs.get(trackName);
      if (pending) {
        this.pendingInitTrackSubs.delete(trackName);
        pending.resolve(obj.payload);
      }

      // Unsubscribe and clean all bookkeeping — init track only needs one object.
      // Without cleanup, seek/recovery paths can send REQUEST_UPDATE to
      // a subscription that was already unsubscribed.
      const initReqId = this.initTrackRequestIds.get(trackName);
      if (initReqId !== undefined) {
        this.initTrackRequestIds.delete(trackName);
        if (this.connection) this.retireMediaSubscription(initReqId, this.connection);
        if (this.connection) this.unsubscribeOn(this.connection, initReqId).catch(() => {});
      }

      // Already initialized → this delivery is cache-warming for a future
      // codec switch only (the cache write above did the work). Without a
      // MediaSource (LOCMAF frame path) the cache is all the delivery feeds.
      if (this.cmafInitialized || !this.mediaSource) return;

      // Supply the bytes to the init state machine for every selected CMAF
      // track referencing this init track. initialize() fires once ALL
      // selected tracks have bytes (collect-then-initialize: split video/
      // audio init tracks initialize TOGETHER — a partial first call would
      // latch the adapter and orphan the other SourceBuffer).
      this.log.info('Init track "%s" received (%d bytes)', trackName, obj.payload.byteLength);
      if (videoTrack?.codec) this.supplyCmafInitBytes('video', obj.payload);
      if (audioTrack?.codec) this.supplyCmafInitBytes('audio', obj.payload);
    };

    if (this._adapterOwned) {
      // Connect (CLIENT_SETUP → SERVER_SETUP) §3.3
      // §9.3.1.3: MAX_REQUEST_ID defaults to 0 (no requests allowed).
      // Must pass a nonzero value for subscriptions to work.
      const setupOptions = buildSetupOptions(this.config);
      const connectStartMs = performance.now();
      const transport = await this.config.createTransport!(buildConnectUrl(this.config));
      this.offerNegotiated.set(conn, Boolean(transport.protocol));
      if (this._destroyed || this.connection !== conn || this.isTerminalState()) {
        transport.close();
        throw new Error('Player destroyed or connection superseded during transport creation');
      }
      this._handshakeRttMs = transport.handshakeRttMs;
      this.transportBinding = transport.kind ?? 'webtransport';
      if (this._handshakeRttMs !== undefined) {
        const classification = this._handshakeRttMs < 1 ? 'LAN (2 frames)'
          : this._handshakeRttMs < 5 ? 'near-LAN (3 frames)'
          : this._handshakeRttMs < 50 ? 'WAN (8 frames)'
          : 'long-haul (12 frames)';
        this.log.info('Handshake RTT: %.1fms → startup buffer: %s',
          this._handshakeRttMs, classification);
      }
      const connectPromise = conn.connect(transport, setupOptions);

      // Wrap connect with connectionTimeoutMs
      if (this.config.connectionTimeoutMs) {
        const timeout = this.config.connectionTimeoutMs;
        await Promise.race([
          connectPromise,
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error(`Connection timeout after ${timeout}ms`)), timeout),
          ),
        ]);
      } else {
        await connectPromise;
      }
      this.noteSessionSetup(conn, connectStartMs);

      const peerMaxReqId = conn.session?.peerMaxRequestId ?? 'unknown';
      this.log.info('Session established (peer MAX_REQUEST_ID=%s)', peerMaxReqId);
      this.noteUncappedRequestCredit(conn);
    } else {
      // External adapter: already connected, skip handshake
      this.log.info('Using externally owned adapter (already connected)');
    }

    if (this._destroyed || this.connection !== conn || this.isTerminalState()) {
      throw new Error('Player destroyed or connection superseded during establishment');
    }

    // The NEGOTIATED draft is authoritative for the LOC property wire profile —
    // config.draftVersion is only a pre-connect hint. WT protocol negotiation (or
    // an externally-owned adapter) may land on a different draft (e.g. auto-18),
    // and decoding LOC with the wrong profile mis-reads every value >= 64.
    // (Guarded: destroy() may have nulled the manager during the connect await.)
    if (this.subscriptionManager) this.subscriptionManager.draftVersion = conn.draftVersion;

    this._stats.recordTransportConnected();
    this._stats.recordSetupComplete();
    this.emitter.emit('session_established', {
      type: 'session_established',
      selectedVersion: 0n,
    });
    void this.followNamespace(conn);
    this.startSessionAnalytics(conn);

    // Watchdog: expect catalog within 10s (unless externally injected)
    if (!this.config.catalog && !this.config.knownTracks) {
      this.watchdog.expect('catalog_received', 10_000);
    }

    const nsBytes = encodeNamespace(this.config.namespace, this.enc);

    // DEBUG: log namespace tuple and track names for interop debugging
    {
      const dec = new TextDecoder();
      const nsTuple = nsBytes.map(b => `"${dec.decode(b)}"(${b.length}b)`).join(', ');
      this.log.info('Subscribe: namespace fields=[%s], catalog track="%s"',
        nsTuple, catalogTrackName());
    }

    if (this.config.catalog) {
      // ── External catalog injection: skip catalog subscription ──────
      // Track metadata provided externally — subscribe directly to media.
      // Same code path as receiving a catalog from the wire, but without
      // the catalog subscription + parse step.
      const injectedCatalog = this.config.catalog;
      const catalogState: CatalogState = {
        version: injectedCatalog.version ?? 1,
        tracks: [...injectedCatalog.tracks] as CatalogTrack[],
        ...(injectedCatalog.generatedAt !== undefined ? { generatedAt: injectedCatalog.generatedAt } : {}),
        ...(injectedCatalog.isComplete !== undefined ? { isComplete: injectedCatalog.isComplete } : {}),
        ...(injectedCatalog.initDataList !== undefined ? { initDataList: injectedCatalog.initDataList } : {}),
        ...(injectedCatalog.contentProtections !== undefined ? { contentProtections: injectedCatalog.contentProtections } : {}),
        ...(injectedCatalog.publishTracks !== undefined ? { publishTracks: injectedCatalog.publishTracks } : {}),
      };

      // Emit catalog_received so the app knows tracks are available
      this.catalogReceived = true;
      this._catalogState = catalogState;
      this._stats.recordCatalogReceived();
      this.emitter.emit('catalog_received', {
        type: 'catalog_received',
        catalog: catalogState,
      });

      // Subscribe to media tracks from injected catalog
      await this.subscribeToMediaTracks(catalogState);
    } else if (this.config.knownTracks) {
      // ── TTFF fast path: pre-create pipelines + parallel subscribe ──
      // When track metadata is pre-known, create decoders/pipelines now
      // and subscribe to catalog + media tracks in parallel — saves 1 RTT.
      // @see draft-ietf-moq-transport-16 §9.5 (MAX_REQUEST_ID)
      // @see DESIGN-production-readiness.md §2 (TTFF optimization)

      const kt = this.config.knownTracks;
      const wantVideo = kt.video && !this.config.disableVideo;
      const wantAudio = kt.audio && !this.config.disableAudio;

      // Record initial track info for stats
      this._stats.setTrackInfo(
        wantVideo ? defined({ codec: kt.video!.codec, width: kt.video!.width, height: kt.video!.height }) : undefined,
        wantAudio ? defined({ codec: kt.audio!.codec }) : undefined,
      );

      this.createPipelinesFromTrackInfo({
        video: wantVideo ? defined({
          codec: kt.video!.codec,
          width: kt.video!.width,
          height: kt.video!.height,
          initData: kt.video!.initData,
        }) : undefined,
        audio: wantAudio ? defined({
          codec: kt.audio!.codec,
          samplerate: kt.audio!.samplerate,
          channels: kt.audio!.channels,
          initData: kt.audio!.initData,
        }) : undefined,
        isLive: true,
      });

      // Subscribe to catalog + pre-known media tracks in parallel
      const promises: Promise<void>[] = [];

      promises.push(this.subscribeCatalog(conn));

      // Pre-known media tracks (respecting disable flags)
      this._mediaSubsExpected = 0;
      this._mediaSubsOk = 0;
      this._mediaSubsFailed = 0;
      for (const [mediaType, track] of [
        ['video' as const, wantVideo ? kt.video : undefined],
        ['audio' as const, wantAudio ? kt.audio : undefined],
      ] as const) {
        if (!track) continue;
        promises.push((async () => {
          const intent = this.hooks.beforeSubscribe.run({ trackName: track.name, mediaType });
          if (!intent) return;
          this._mediaSubsExpected++;
          const knownTrackOptions = this.mediaSubscribeOptions(true);
          // Pre-send ownership (§9.10): register inside onRequestId so a
          // zero-latency SUBSCRIBE_OK can never beat the registration; adapters
          // that don't invoke the callback fall back to post-await.
          let registered = false;
          const registerKnownSub = (reqIdBigInt: bigint): void => {
            if (registered) return;
            registered = true;
            if (this._destroyed || this.isTerminalState() || !this.subscriptionManager || this.connection !== conn) {
              throw new Error('Media subscription retired before emission');
            }
            this.pendingAliasBinds.add(reqIdBigInt);
            this.activeSubscriptions.set(reqIdBigInt, {
              trackName: track.name, mediaType, trackAlias: null,
            });
            this.pendingMediaSubs.set(reqIdBigInt, { trackName: track.name, mediaType, ...this.catalogInitConfig(track.name) });
            // Authorization may delay this registration until after the catalog
            // arrives. Adopt the registered view before ABR can use its ladder.
            if (mediaType === 'video' && this.catalogReceived && this._catalogState) {
              this.selectCatalogTracks(this._catalogState);
            }
            this.log.info('Subscribe %s "%s" requestId=%s (pre-known)', mediaType, track.name, reqIdBigInt);
          };
          let knownRegisteredId: bigint | null = null;
          try {
            const reqId = await conn.subscribe(
              nsBytes, this.enc.encode(track.name),
              this.counted(conn, 'subscribe', this.enc.encode(track.name), { ...knownTrackOptions, onRequestId: (id: bigint) => { knownRegisteredId = id; registerKnownSub(id); } } as never),
            );
            if (this._destroyed || this.isTerminalState() || this.connection !== conn) {
              if (knownRegisteredId === null) void this.unsubscribeOn(conn, BigInt(reqId)).catch(() => { /* best effort */ });
              return;
            }
            registerKnownSub(BigInt(reqId));
            // The EVENT is emitted only once emission succeeded — ownership
            // registers pre-send, but a failed send must not have announced a
            // subscription that never (usably) existed.
            this.emitter.emit('track_subscribed', {
              type: 'track_subscribed',
              trackName: track.name,
              mediaType,
              requestId: BigInt(reqId),
            });
          } catch (err) {
            if (knownRegisteredId !== null) {
              this.retireMediaSubscription(knownRegisteredId, conn);
            }
            throw err;
          }
        })());
      }

      await Promise.all(promises);
    } else {
      // ── Standard path: catalog-first ───────────────────────────────
      await this.subscribeCatalog(conn);
    }
  }

  /**
   * Issue the catalog SUBSCRIBE (MSF §9.1, §5.1.10). Bootstrap mode pairs a
   * LargestObject filter with a Joining FETCH (MSF-01 §5); legacy mode keeps
   * AbsoluteStart{0,0}. Shared by the initial subscribe and by
   * {@link scheduleCatalogSubscribeRetry}.
   */
  private async subscribeCatalog(conn: MoqtConnection): Promise<void> {
    const gen = this.bootstrapGeneration;
    const live = (): boolean => !this._destroyed && !this.isTerminalState() && this.connection === conn
      && gen === this.bootstrapGeneration && !this.catalogQuarantinedConns.has(conn);
    if (!live()) return;
    // Fetch-only retrieval reports its own outcome; load() does not wait on it.
    if (this.config.catalogBootstrap === 'fetch') {
      void this.fetchOnlyCatalog(conn);
      return;
    }
    const nsBytes = encodeNamespace(this.config.namespace, this.enc);
    const nameBytes = this.enc.encode(catalogTrackName());
    const coord = this.resolvedCatalogMode(conn) === 'joining-fetch'
      ? this.createCatalogBootstrap(conn) : null;
    const options = this.catalogSubscribeOptions(conn);
    const register = options.onRequestId as (id: bigint) => void;
    let allocatedId: bigint | null = null;
    let reqId: Awaited<ReturnType<MoqtConnection['subscribe']>>;
    try {
      reqId = await conn.subscribe(nsBytes, nameBytes, this.counted(conn, 'subscribe', nameBytes, {
        ...options,
        onRequestId: (id: bigint) => {
          if (!live()) throw new Error('Catalog subscription retired before emission');
          allocatedId = id;
          register(id);
        },
      } as never));
    } catch (err) {
      if (live()) {
        // The pre-send callback may have registered the bind — settle it.
        if (allocatedId !== null) this.settleParkedOwnership(allocatedId, null, conn);
        this.failCatalogPlayback(createPlayerError(
          'fatal', 'catalog', PlayerErrorCode.LOAD_FAILED,
          `Catalog subscription failed to send: ${err instanceof Error ? err.message : String(err)}`,
        ));
      }
      throw err;
    }
    if (!live()) {
      if (allocatedId === null) void this.unsubscribeOn(conn, BigInt(reqId)).catch(() => { /* best effort */ });
      return;
    }
    // A response can precede send completion. Only callback-less adapters
    // still need registration here; never restore an already-retired request.
    if (allocatedId === null) {
      this.catalogRequestId = BigInt(reqId);
      if (this.catalogTrackAlias === null) this.pendingAliasBinds.add(BigInt(reqId));
    }
    coord?.start();
  }

  /** Subscribe-only catalog: how long to wait for a re-sent catalog before fetching it. */
  private static readonly SUBSCRIBE_CATALOG_FETCH_MS = 1_500;

  /**
   * A subscription never delivers the catalog published before it, so a
   * subscribe-only player waits on the publisher re-sending it, which a
   * publisher serving late joiners by FETCH never does. When nothing has
   * arrived shortly after a SUBSCRIBE_OK that names a Largest Location, fetch
   * that group up to the Largest Location once; a refused or failed FETCH
   * leaves the wait as it was.
   */
  private scheduleSubscribeCatalogFetch(conn: MoqtConnection, largest: { group: bigint; object: bigint }): void {
    if (this.catalogReceived || this.subscribeCatalogFetchTimer !== null) return;
    const gen = this.bootstrapGeneration;
    const live = (): boolean => !this._destroyed && !this.isTerminalState() && this.connection === conn
      && gen === this.bootstrapGeneration && !this.catalogReceived && !this.catalogQuarantinedConns.has(conn);
    this.subscribeCatalogFetchTimer = setTimeout(() => {
      this.subscribeCatalogFetchTimer = null;
      if (!live()) return;
      const { group, object } = largest;
      this.log.info('[catalog] nothing on the subscription %d ms after SUBSCRIBE_OK: fetching %s/0..%s',
        MoqtPlayer.SUBSCRIBE_CATALOG_FETCH_MS, String(group), String(object));
      const payloads: Uint8Array[] = [];
      this.issueCatalogFetch({ group, endObject: object }, { onPayload: (p) => payloads.push(p), whole: true }).then(() => {
        if (!live() || payloads.length === 0) return;
        // Applied in order through the player's own catalog state, so later objects on the subscription build on it.
        let state: CatalogState | null = null;
        for (const p of payloads) state = this.catalogManager!.processCatalogObject(p);
        this.onCatalogBootstrapReady(state!);
      }, (err: unknown) => {
        if (!live()) return;
        this.log.info('[catalog] fetch of group %s failed (%s): waiting for the catalog on the subscription',
          String(group), err instanceof Error ? err.message : String(err));
      });
    }, MoqtPlayer.SUBSCRIBE_CATALOG_FETCH_MS);
  }

  /** Bounds TRACK_STATUS before fetch-only retrieval falls back to the open-ended FETCH. */
  private static readonly FETCH_ONLY_STATUS_TIMEOUT_MS = 2_000;
  /** End group of the open-ended catalog FETCH: the largest QUIC varint. */
  private static readonly LAST_GROUP = (1n << 62n) - 1n;

  /**
   * `catalogBootstrap: 'fetch'`: the catalog without a subscription. TRACK_STATUS
   * names the latest group for a standalone FETCH; without an answer, one FETCH of
   * every group, newest first, takes the first object.
   */
  private async fetchOnlyCatalog(conn: MoqtConnection): Promise<void> {
    const gen = this.bootstrapGeneration;
    const live = (): boolean => !this._destroyed && this.connection === conn && gen === this.bootstrapGeneration;
    let group: bigint | undefined;
    try {
      const status = await this.queryTrackStatus(catalogTrackName(), MoqtPlayer.FETCH_ONLY_STATUS_TIMEOUT_MS);
      group = extractLargestLocation(status.parameters)?.group;
    } catch (err) {
      this.log.info('[catalog-fetch] no catalog location from TRACK_STATUS (%s)',
        err instanceof Error ? err.message : String(err));
    }
    if (!live()) return;
    try {
      const state = group !== undefined
        ? await this.fetchCatalog({ group })
        : await this.fetchCatalog({ group: 0n, endGroup: MoqtPlayer.LAST_GROUP, descending: true });
      if (!live()) return;
      this.log.info('[catalog-fetch] catalog fetched %s',
        group !== undefined ? `from group ${group}` : 'newest first');
      this.onCatalogBootstrapReady(state);
    } catch (err) {
      if (!live()) return;
      const reason = err instanceof Error ? err.message : String(err);
      if (this.follower.awaitPublisher(conn)) {
        this.emitError(createPlayerError('degraded', 'catalog', PlayerErrorCode.CATALOG_PARSE_ERROR,
          `catalog fetch: ${reason}; waiting for the publisher`));
        return;
      }
      this.emitError(createPlayerError('fatal', 'catalog', PlayerErrorCode.CATALOG_PARSE_ERROR,
        `catalog fetch failed: ${reason}`));
    }
  }

  /** The wait a Retry Interval asks for (its minimum delay plus one), floored at the shortest retry delay. */
  private static catalogRetryDelayMs(retryInterval: bigint): bigint {
    const minimum = retryInterval - 1n;
    const floor = BigInt(MoqtPlayer.CATALOG_SUBSCRIBE_RETRY_MS);
    return minimum < floor ? floor : minimum;
  }

  /** Retry a media SUBSCRIBE refused with a Retry Interval; false once refusals outlast the limit. */
  private retryRefusedMedia(
    conn: MoqtConnection, trackName: string, retryInterval: bigint, refused: string,
  ): boolean {
    const nowMs = Date.now();
    const prior = this.mediaRefusals.get(trackName);
    const current = prior?.conn === conn ? prior : null;
    const sinceMs = current?.sinceMs ?? nowMs;
    if (nowMs - sinceMs >= MoqtPlayer.REFUSAL_LIMIT_MS) {
      this.clearMediaRefusal(trackName);
      return false;
    }
    if (prior && !current) this.clearMediaRefusal(trackName);
    const delayMs = Number(MoqtPlayer.catalogRetryDelayMs(retryInterval));
    if (!current) {
      this.emitError(createPlayerError('degraded', 'subscription', PlayerErrorCode.SUBSCRIPTION_REFUSED,
        `${refused}; retrying in ${Math.ceil(delayMs / 1000)} s`));
    }
    const state = current ?? { conn, sinceMs, timer: null };
    this.mediaRefusals.set(trackName, state);
    const fire = (): void => {
      state.timer = null;
      if (this._destroyed || this.isTerminalState() || this.connection !== conn) return;
      if (this.reconnect !== null || this.holdWhileHidden()) {
        state.timer = setTimeout(fire, HIDDEN_RETRY_POLL_MS);
        return;
      }
      this.replaceSubscription(trackName, 'refused', () => this.retryRefusedMedia(conn, trackName, retryInterval, refused));
    };
    if (state.timer !== null) clearTimeout(state.timer);
    state.timer = setTimeout(fire, delayMs);
    return true;
  }

  private clearMediaRefusal(trackName: string): void {
    const state = this.mediaRefusals.get(trackName);
    if (state?.timer != null) clearTimeout(state.timer);
    this.mediaRefusals.delete(trackName);
  }

  /** Largest Group ID received on a dynamic-group video subscription (draft-22 §9.20.19). */
  private noteVideoGroup(alias: bigint, groupId: bigint): void {
    for (const sub of this.activeSubscriptions.values()) {
      if (sub.trackAlias !== alias) continue;
      if (sub.dynamicGroups && (sub.largestGroup === undefined || groupId > sub.largestGroup)) {
        sub.largestGroup = groupId;
      }
      return;
    }
  }

  /** Resumes that asked for a new group, by track alias, until one starts or {@link askPastCurrentGroup} asks again. */
  private readonly resumeAsks = new Map<bigint, { requestId: bigint; value: bigint }>();

  /**
   * A relay drops a resume's NEW_GROUP_REQUEST when its group moved on during the
   * pause (draft-22 §9.20.19). Where delivery resumes inside such a group, ask for
   * the one after it.
   */
  private askPastCurrentGroup(obj: MoqtObject): void {
    const alias = BigInt(obj.trackAlias);
    const ask = this.resumeAsks.get(alias);
    const group = BigInt(obj.groupId);
    if (!ask || group < ask.value) return;
    this.resumeAsks.delete(alias);
    if (BigInt(obj.objectId) === 0n || !this.connection) return;
    this.connection.requestUpdate(varint(ask.requestId), { newGroupRequest: group + 1n }).catch((err: unknown) => {
      this.log.warn('REQUEST_UPDATE for a new group failed for reqId=%s: %s', ask.requestId,
        err instanceof Error ? err.message : String(err));
    });
  }

  /**
   * Back in view, video decoding waits for a keyframe: ask dynamic-group video for a new group, so it need not wait
   * out the current one (draft-22 §9.20.19, §10.6).
   */
  private askVideoNewGroup(): void {
    this.log.info('[VIDEO] page visible again: decoding resumes at the next keyframe');
    if (!this.connection) return;
    for (const [requestId, sub] of this.activeSubscriptions) {
      if (sub.mediaType !== 'video' || !sub.dynamicGroups || sub.trackAlias === null) continue;
      if (!this.isSubscriptionEstablished(requestId)) continue;
      const value = (sub.largestGroup ?? -1n) + 1n;
      this.resumeAsks.set(sub.trackAlias, { requestId, value });
      this.connection.requestUpdate(varint(requestId), { newGroupRequest: value }).catch((err: unknown) => {
        this.log.warn('REQUEST_UPDATE for a new group failed for reqId=%s: %s', requestId,
          err instanceof Error ? err.message : String(err));
      });
    }
  }

  /** A relay skips a subscriber ahead by resetting a group's stream and resuming at a newer group. */
  private noteGroupSequence(mediaType: 'video' | 'audio', trackName: string, alias: bigint, groupId: bigint): void {
    const abandoned = this.abandonedMediaGroup.get(alias);
    if (abandoned === undefined || groupId <= abandoned) return;
    this.abandonedMediaGroup.delete(alias);
    this._stats.recordGroupSkip();
    this.emitter.emit('group_skip', {
      type: 'group_skip', mediaType, trackName, fromGroupId: abandoned, toGroupId: groupId,
    });
  }

  /** Retry a catalog SUBSCRIBE refused with a Retry Interval until refusals outlast the limit. */
  private retryRefusedCatalog(
    conn: MoqtConnection, code: bigint, reason: string, retryInterval: bigint, refused: string,
  ): void {
    const nowMs = Date.now();
    const prior = this.catalogRefusal?.conn === conn ? this.catalogRefusal : null;
    const sinceMs = prior?.sinceMs ?? nowMs;
    if (nowMs - sinceMs >= MoqtPlayer.REFUSAL_LIMIT_MS) {
      const waitedSec = Math.round((nowMs - sinceMs) / 1000);
      this.endRefusedPlayback(conn, `${refused}; gave up after ${waitedSec} s, reload to try again`);
      return;
    }
    const delayMs = Number(MoqtPlayer.catalogRetryDelayMs(retryInterval));
    this.catalogRefusal = { conn, sinceMs, code, reason, retryAtMs: nowMs + delayMs };
    if (!prior) {
      this.emitError(createPlayerError('degraded', 'catalog', PlayerErrorCode.SUBSCRIPTION_REFUSED,
        `${refused}; retrying in ${Math.ceil(delayMs / 1000)} s`));
    }
    this.scheduleCatalogSubscribeRetry(conn, retryInterval, true);
  }

  /** End playback on a catalog refusal; an owned session closes so it holds nothing at the relay. */
  private endRefusedPlayback(conn: MoqtConnection, message: string): void {
    this.catalogRefusal = null;
    try {
      this.failCatalogPlayback(createPlayerError(
        'fatal', 'catalog', PlayerErrorCode.SUBSCRIPTION_REFUSED, message,
      ));
    } finally {
      if (this._adapterOwned) {
        this.detachConnectionCallbacks(conn);
        void conn.close().catch(() => { /* transport already failed/closed */ });
      }
    }
  }

  /**
   * Honor the peer's retry guidance. Draft-16 9.8 and draft-18 10.6.2 encode
   * the minimum delay plus one; zero means no retry. With `holdable`, a due
   * retry waits for a visible page when autoResume is off.
   */
  private scheduleCatalogSubscribeRetry(conn: MoqtConnection, retryInterval: bigint, holdable = false): void {
    if (retryInterval <= 0n) return;
    const gen = this.bootstrapGeneration;
    const live = (): boolean => !this._destroyed && !this.isTerminalState() && this.connection === conn
      && gen === this.bootstrapGeneration && !this.catalogReceived
      && !this.catalogQuarantinedConns.has(conn);
    if (!live()) return;
    if (this.catalogSubscribeRetryTimer !== null) return;
    let remaining = MoqtPlayer.catalogRetryDelayMs(retryInterval);
    const resend = (): void => {
      if (!live()) return;
      this.log.info('Retrying catalog subscription for namespace "%s"', this.config.namespace);
      this.subscribeCatalog(conn).catch((err) => {
        this.log.warn('Catalog subscribe retry failed to send: %s',
          err instanceof Error ? err.message : String(err));
      });
    };
    const arm = (): void => {
      // Wire intervals can be uint64; platform timers are signed 32-bit.
      const delay = Number(remaining > 0x7fffffffn ? 0x7fffffffn : remaining);
      const timer = setTimeout(() => {
        if (this.catalogSubscribeRetryTimer !== timer) return;
        this.catalogSubscribeRetryTimer = null;
        if (!live()) return;
        remaining -= BigInt(delay);
        if (remaining > 0n) { arm(); return; }
        if (holdable && this.holdWhileHidden()) {
          this.log.info('Catalog retry held until the page is visible (autoResume off)');
          const heldAtMs = Date.now();
          const refusal = this.catalogRefusal;
          this.resumeWhenVisible(() => {
            // Time held does not count toward the refusal limit.
            if (live() && refusal && this.catalogRefusal === refusal) {
              this.catalogRefusal = { ...refusal, sinceMs: refusal.sinceMs + Date.now() - heldAtMs };
            }
            resend();
          });
          return;
        }
        resend();
      }, delay);
      this.catalogSubscribeRetryTimer = timer;
    };
    arm();
  }

  /** Retire bootstrap work and invalidate its outstanding async callbacks. */
  private cancelCatalogBootstrap(): void {
    this.bootstrapGeneration += 1;
    if (this.catalogSubscribeRetryTimer !== null) {
      clearTimeout(this.catalogSubscribeRetryTimer);
      this.catalogSubscribeRetryTimer = null;
    }
    if (this.subscribeCatalogFetchTimer !== null) {
      clearTimeout(this.subscribeCatalogFetchTimer);
      this.subscribeCatalogFetchTimer = null;
    }
    this.catalogBootstrapCoord?.abort();
    this.catalogBootstrapCoord = null;
  }

  /**
   * Start playback — begin ticking pipelines.
   *
   * If resuming from paused, sends REQUEST_UPDATE forward:1 to resume
   * object delivery at the source; on video with DYNAMIC_GROUPS = 1 it also
   * carries NEW_GROUP_REQUEST so the publisher starts a new group.
   * @see draft-ietf-moq-transport-16 §9.11 (REQUEST_UPDATE)
   * @see draft-ietf-moq-transport-16 §9.2.2.8 (FORWARD parameter)
   * @see draft-ietf-moq-transport-22 §9.20.19 (NEW_GROUP_REQUEST)
   */
  play(): void {
    this.log.info('play()');
    // Already playing, e.g. autoplay on a reconnect's catalog.
    if (this.stateMachine.state === PlayerState.PLAYING) return;
    // ONE transaction. The transition is validated first (an invalid one throws
    // having changed nothing), then state, playback intent, adapter intent and
    // ticking are all committed, and only then is the completed transition
    // announced. Announcing earlier would let a listener observe — or re-enter
    // against — a half-applied play, and a throwing listener would strand it.
    const fromState = this.applyState(PlayerState.PLAYING);

    // Playback intent is the player's to declare. The media source may buffer
    // whenever data arrives, but must not start playing on its own. Recorded so
    // an adapter created LATER inherits it (see createPipelines wiring).
    this.playbackIntent = true;
    this.mediaSource?.setPlaybackIntent?.(true);
    this._stats.recordPlayStart();
    this._stats.recordResume();

    // Resuming from pause on a live stream: the media position has moved on.
    // Reset pipeline state so the first arriving group is accepted cleanly
    // without cascading gap-recovery escalation from the stale pre-pause position.
    if (fromState === PlayerState.PAUSED) {
      this.videoPipeline?.reset();
      this.audioPipeline?.reset();
      this.syncController?.reset();
      this.recoveryController?.reset?.();
      this.cmafAssembler?.resumeAfterPause?.();
    }

    // Liveness: drop stale arrival stamps — a pause (no delivery, no ticks)
    // must not read as starvation on resume. Tracks re-arm on their next
    // arrival; reconcile re-registers them on the first tick.
    this.livenessMonitor?.clear();

    // Start pipeline tick interval (~60fps for smooth playback)
    this.startTicking();

    // §9.11: REQUEST_UPDATE with forward:1 resumes delivery at source
    // §9.2.2.8: FORWARD=1 means "forward" — resume object delivery
    if (fromState === PlayerState.PAUSED && this.connection) {
      this.sendForwardUpdate(1);
    }

    // LAST: a listener may now pause/destroy, and its transaction — being
    // complete in itself — legitimately supersedes this one.
    this.announceState(fromState, PlayerState.PLAYING);
  }

  /**
   * Pause playback — stop ticking pipelines.
   *
   * Sends REQUEST_UPDATE forward:0 to stop object delivery at source.
   * @see draft-ietf-moq-transport-16 §9.11 (REQUEST_UPDATE with forward:0)
   * @see draft-ietf-moq-transport-16 §9.2.2.8 (FORWARD parameter)
   */
  pause(): void {
    this.log.info('pause()');
    // Same transaction shape as play(): validate, commit everything, announce
    // last. See play() for why the announcement cannot come earlier.
    const fromState = this.applyState(PlayerState.PAUSED);
    this.playbackIntent = false;
    this.mediaSource?.setPlaybackIntent?.(false);
    this._stats.recordPlayStop();
    this._stats.recordPause();
    this.reportMeasures?.renderIntervals.interrupt();
    this.stopTicking();
    this.clearStallPark();
    this.clearRaiseHold();
    this.endBridge();

    // Flush pre-scheduled audio and queued video frames immediately
    this.commandDispatcher?.flush();

    // §9.11: REQUEST_UPDATE with forward:0 pauses delivery at source
    // §9.2.2.8: FORWARD=0 means "don't forward" — pause at source
    if (this.connection) {
      this.sendForwardUpdate(0);
    }

    this.announceState(fromState, PlayerState.PAUSED);
  }

  /**
   * Whether SUBSCRIBE_OK arrived. A REQUEST_UPDATE before it races the
   * request's first response (§9.7 makes SUBSCRIBE_OK the first one).
   */
  private isSubscriptionEstablished(requestId: bigint): boolean {
    return !this.pendingMediaSubs.has(requestId);
  }

  /**
   * SUBSCRIBE options for a media track: the configured ones over the default start.
   * A draft-22 fill would lose the objects already older than the delivery timeout,
   * so that is left out and set once the fill is in ({@link applyDeliveryTimeout}).
   */
  private mediaSubscribeOptions(isLive: boolean, fill = false) {
    const options = { ...defaultMediaSubscriptionFilter(isLive), ...buildSubscribeOptions(this.config), holdOnGoaway: true };
    if (!fill) return options;
    const { deliveryTimeout: _later, ...rest } = options;
    return { ...rest, fill: CURRENT_GROUP_FILL };
  }

  /** Media subscriptions whose delivery timeout still has to be brought to the configured one. */
  private readonly deliveryTimeoutDue = new Set<bigint>();
  /** The session that refused a delivery timeout in REQUEST_UPDATE: later ones go in SUBSCRIBE only. */
  private deliveryTimeoutRefusedBy: MoqtConnection | null = null;
  /** A fill that never ends does not hold the delivery timeout back longer than this. */
  private static readonly FILL_WAIT_MS = 5_000;

  /** REQUEST_UPDATE a subscription to the configured delivery timeout (0: none), once it is accepted and its fill is in. */
  private applyDeliveryTimeout(requestId: bigint, fillDone = false): void {
    const conn = this.connection;
    const sub = this.activeSubscriptions.get(requestId);
    if (!conn || !sub || (sub.mediaType !== 'video' && sub.mediaType !== 'audio')) return;
    if ([...this.initTrackRequestIds.values()].includes(requestId)) return;
    this.deliveryTimeoutDue.add(requestId);
    if (!this.isSubscriptionEstablished(requestId)) return;
    // A fill runs under its subscription's request ID.
    if (!fillDone && this.activeFetches.has(requestId)) {
      setTimeout(() => {
        if (this.connection === conn && this.deliveryTimeoutDue.has(requestId)) this.applyDeliveryTimeout(requestId, true);
      }, MoqtPlayer.FILL_WAIT_MS);
      return;
    }
    this.deliveryTimeoutDue.delete(requestId);
    if (this.deliveryTimeoutRefusedBy === conn) return;
    const ms = this.config.deliveryTimeoutMs ?? 0;
    conn.requestUpdate(varint(requestId), { objectDeliveryTimeout: varint(BigInt(ms)) }).then(() => {
      this.log.info('Delivery timeout %d ms on "%s" reqId=%s', ms, sub.trackName, requestId);
    }).catch((err: unknown) => {
      if (this.connection !== conn || !this.activeSubscriptions.has(requestId)) return;
      this.deliveryTimeoutRefusedBy = conn;
      this.log.warn('REQUEST_UPDATE delivery timeout %d ms refused for "%s": %s', ms, sub.trackName,
        err instanceof Error ? err.message : String(err));
    });
  }

  /**
   * Send REQUEST_UPDATE with FORWARD parameter to all established subscriptions.
   *
   * Each call is independent — a failure on one subscription must not
   * prevent the update from being sent to others. Errors are surfaced
   * via the error event (degraded severity — playback may continue on
   * subscriptions that succeeded).
   *
   * @see draft-ietf-moq-transport-16 §9.11 (REQUEST_UPDATE)
   * @see draft-ietf-moq-transport-16 §9.2.2.8 (FORWARD parameter)
   * @see draft-ietf-moq-transport-16 §5.1 (Forward State)
   */
  private sendForwardUpdate(forward: 0 | 1): void {
    if (!this.connection) return;
    this.resumeAsks.clear();
    const session = this.sessionNumber(this.connection);
    for (const [requestId, sub] of this.activeSubscriptions) {
      if (!this.isSubscriptionEstablished(requestId)) continue;
      this.subscriptionRecords.setPaused(session, requestId, forward === 0);
      // Resume asks dynamic-group video for a new group, so the next keyframe
      // need not wait out the current group (draft-22 §9.20.19, §10.6).
      const newGroupRequest = forward === 1 && sub.mediaType === 'video' && sub.dynamicGroups
        ? (sub.largestGroup ?? -1n) + 1n : undefined;
      if (newGroupRequest !== undefined && sub.trackAlias !== null) {
        this.resumeAsks.set(sub.trackAlias, { requestId, value: newGroupRequest });
      }
      this.requestForward(requestId, forward, newGroupRequest);
    }
  }

  /** REQUEST_UPDATE with FORWARD for one subscription; a failure is reported, not thrown. */
  private requestForward(requestId: bigint, forward: 0 | 1, newGroupRequest?: bigint): void {
    if (!this.connection) return;
    const options = newGroupRequest === undefined ? { forward } : { forward, newGroupRequest };
    this.connection.requestUpdate(varint(requestId), options).catch((err: unknown) => {
      const cause = err instanceof Error ? err : new Error(String(err));
      this.log.warn('REQUEST_UPDATE forward:%d failed for reqId=%s: %s', forward, requestId, cause.message);
      this.emitError(createPlayerError(
        'degraded', 'connection', PlayerErrorCode.REQUEST_UPDATE_FAILED,
        `REQUEST_UPDATE forward:${forward} failed: ${cause.message}`,
        { cause, context: { requestId, forward } },
      ));
    });
  }

  /**
   * Seek to a specific media time position.
   *
   * Looks up the target PTS in the media timeline to find the corresponding
   * MOQT group/object, resets playback pipelines, and sends REQUEST_UPDATE
   * with an AbsoluteStart subscription filter to jump the active media
   * subscriptions to the new position.
   *
   * @param timeMs Target media presentation timestamp in milliseconds.
   * @throws If no timeline is loaded or player is not in a seekable state.
   *
   * @see draft-ietf-moq-msf-00 §7 (Media Timeline for PTS→location lookup)
   * @see draft-ietf-moq-transport-16 §9.2.2.5 (SUBSCRIPTION_FILTER in REQUEST_UPDATE)
   * @see draft-ietf-moq-transport-16 §9.11 (REQUEST_UPDATE)
   */
  async seek(timeMs: number): Promise<void> {
    // Guard: player must be in a seekable state
    const s = this.stateMachine.state;
    if (s !== PlayerState.PLAYING && s !== PlayerState.PAUSED) {
      throw new Error(`Cannot seek in state ${s}; expected playing or paused`);
    }

    // Guard: timeline must be loaded with entries
    if (!this.timelineState || this.timelineState.entries.length === 0) {
      throw new Error('Cannot seek: no media timeline loaded');
    }

    // §7: Look up the MOQT location for the target PTS
    const target = findSeekTarget(this.timelineState, timeMs);
    if (!target) {
      this.emitError(createPlayerError(
        'degraded', 'player', PlayerErrorCode.SEEK_FAILED,
        `Seek target ${timeMs}ms is before the start of the timeline`,
        { context: { timeMs } },
      ));
      return;
    }

    // Emit seeking event before pipeline reset
    this.emitter.emit('seeking', {
      type: 'seeking',
      targetTimeMs: timeMs,
    });

    // The seek is committed here: every guard passed and `seeking` has been
    // published. Only now does it supersede playback, so a rejected seek — bad
    // state, no timeline, target before the start — leaves a live stall alone
    // rather than censoring an outage that is still running. The LOC path is
    // cancelled inside CommandDispatcher.flush() below; CMAF needs its own
    // call, and it must land before the resets.
    this.mediaSource?.cancelStallEpisode?.();
    this._stats.cancelStall();

    // Reset playback pipelines — flush jitter buffer, decoder state, sync reference.
    // §9.11.1: "it might still receive Objects outside the new range if the
    // publisher sent them before the update was processed."
    // Pass target groupId so pipelines reject stale in-flight objects.
    const targetGroupBigInt = BigInt(target.groupId);
    this.videoPipeline?.reset(targetGroupBigInt);
    this.audioPipeline?.reset(targetGroupBigInt);
    this.syncController?.reset();
    this.commandDispatcher?.flush();

    // §9.2.2.5: Send REQUEST_UPDATE with AbsoluteStart filter for each
    // active MEDIA subscription (not timeline subscription).
    if (this.connection) {
      for (const [requestId] of this.activeSubscriptions) {
        // Skip the timeline subscription — it should continue receiving updates
        if (requestId === this.timelineRequestId) continue;
        if (!this.isSubscriptionEstablished(requestId)) continue;

        this.connection.requestUpdate(varint(requestId), {
          subscriptionFilter: {
            type: 'AbsoluteStart',
            startGroup: varint(BigInt(target.groupId)),
            startObject: varint(BigInt(target.objectId)),
          },
        }).catch((err: unknown) => {
          const cause = err instanceof Error ? err : new Error(String(err));
          this.log.warn('REQUEST_UPDATE seek failed for reqId=%s: %s', requestId, cause.message);
          this.emitError(createPlayerError(
            'degraded', 'connection', PlayerErrorCode.SEEK_FAILED,
            `Seek REQUEST_UPDATE failed: ${cause.message}`,
            { cause, context: { requestId, timeMs, groupId: target.groupId } },
          ));
        });
      }
    }

    // Emit seeked event — optimistic (REQUEST_UPDATE sent, awaiting objects)
    this.emitter.emit('seeked', {
      type: 'seeked',
      actualTimeMs: timeMs,
      groupId: target.groupId,
      objectId: target.objectId,
    });
  }

  /**
   * Migrate to a new relay after GOAWAY.
   *
   * Establishes a new session on the provided adapter, subscribes to
   * the catalog, and closes the old session. Media subscriptions
   * are re-established once the new catalog arrives.
   *
   * Can be called manually with a pre-created adapter.
   * For automatic GOAWAY migration, configure `createConnection` + `createTransport`.
   *
   * @param newConnection A new adapter connected to the target relay.
   *
   * @see draft-ietf-moq-transport-16 §3.5 (Migration)
   * @see draft-ietf-moq-transport-16 §8.4.1 (Graceful Subscriber Relay Switchover)
   */
  async migrate(newConnection: MoqtConnection): Promise<void> {
    await this.migrateConfigured(newConnection);
  }

  private async migrateConfigured(newConnection: MoqtConnection, hint?: TransportConnectHint): Promise<void> {
    if (!this.config.createTransport) {
      throw new Error('Cannot migrate: createTransport not configured (external adapter mode)');
    }
    const createTransport = this.config.createTransport;
    const setupOptions = buildSetupOptions(this.config);
    this.connUrls.set(newConnection, this.config.url);
    await this.runMigrationTransaction(newConnection, () => createTransport(buildConnectUrl(this.config), hint), setupOptions);

    this._stats.recordReconnect();
    this.log.info('Session migrated');
    this.emitter.emit('session_migrated', { type: 'session_migrated' });
  }

  /**
   * Run one migration as a single-flight transaction. The single-flight slot is
   * reserved BEFORE the transport is created (so a concurrent migration can't
   * spin up an orphaned WebTransport). Establishment (transport + connect +
   * catalog subscribe) runs WITHOUT disturbing the current session and rolls back
   * completely on failure — including closing an orphaned transport. Only after
   * the candidate is validated does the handoff commit; POST-commit staged-event
   * draining is deliberately OUTSIDE the establishment rollback, so a throwing
   * application listener can never detach/close the already-authoritative session.
   */
  private async runMigrationTransaction(
    newConnection: MoqtConnection,
    makeTransport: () => Promise<WebTransportLike>,
    setupOptions: ReturnType<typeof buildSetupOptions>,
  ): Promise<void> {
    if (this._destroyed) throw new Error('Cannot migrate: player is destroyed');
    if (this.isTerminalState()) throw new Error('Cannot migrate: playback has terminated');
    if (this.currentMigration) throw new Error('Cannot migrate: a migration is already in progress');

    const oldConnection = this.connection;
    const txn: MigrationTxn = { conn: newConnection, events: [], retainedBytes: 0, aborted: false, committed: false, terminated: false };
    this.currentMigration = txn; // reserve single-flight BEFORE creating the transport
    this.wireConnection(newConnection);

    let catalogReqId: bigint;
    let transport: WebTransportLike | undefined;
    try {
      const connectStartMs = performance.now();
      transport = await makeTransport();
      this.offerNegotiated.set(newConnection, Boolean(transport.protocol));
      this.assertMigrationLive(txn); // destroyed/aborted during transport creation?
      await newConnection.connect(transport, setupOptions);
      this.noteSessionSetup(newConnection, connectStartMs);
      this.assertMigrationLive(txn);
      this.noteUncappedRequestCredit(newConnection);
      const nsBytes = encodeNamespace(this.config.namespace, this.enc);
      const nameBytes = this.enc.encode(catalogTrackName());
      // Candidate ownership is TRANSACTION-LOCAL: the active session's
      // catalogRequestId must not be touched until commit. Bootstrap mode
      // needs the LargestObject filter chosen here, atomically with the
      // joining fetch that commitMigration's coordinator will issue —
      // pairing it with AbsoluteStart would be session-fatal on d16 (§9.16.2).
      const candidateMode = this.resolvedCatalogMode(newConnection);
      let candidateReqId: bigint | null = null;
      // Unified terminal lifecycle for the candidate catalog subscription on
      // BOTH modes: a drain completing BEFORE commit is buffered on the
      // transaction and replayed after the staged events flush (never lost);
      // after commit it dispatches normally, including feedEnded retirement.
      const candidateDrained = (id: bigint): void => {
        if (this.connection !== newConnection) {
          if (!txn.aborted) txn.catalogDrainPending = true;
          return;
        }
        if (id !== this.catalogRequestId) return;
        this.deliverCatalogDrained();
      };
      const candidateOptions = candidateMode === 'joining-fetch'
        ? {
            subscriptionFilter: { type: 'LargestObject' as const },
            ...(this.usesCatalogFill(newConnection) ? { fill: CATALOG_FILL } : {}),
            onRequestId: (id: bigint) => { candidateReqId = id; },
            terminalDelivery: 'drain' as const,
            onDrained: candidateDrained,
          }
        : {
            subscriptionFilter: { type: 'AbsoluteStart' as const, startGroup: varint(0n), startObject: varint(0n) },
            onRequestId: (id: bigint) => { candidateReqId = id; },
            terminalDelivery: 'drain' as const,
            onDrained: candidateDrained,
          };
      const reqId = await newConnection.subscribe(nsBytes, nameBytes, this.counted(newConnection, 'subscribe', nameBytes, candidateOptions as never));
      this.assertMigrationLive(txn); // validate immediately before the atomic commit
      catalogReqId = candidateReqId ?? BigInt(reqId);
    } catch (err) {
      // ESTABLISHMENT rollback — nothing committed, old session untouched. Discard
      // the candidate and close any orphaned transport (idempotent with the
      // candidate close, which closes an attached transport).
      if (this.currentMigration === txn) this.currentMigration = null;
      this.abandonCandidate(txn);
      if (transport) { try { transport.close(); } catch { /* already closing/closed */ } }
      // The old session was never disturbed and is still current — a GOAWAY it
      // sent while this (failed) handoff held the slot can now be acted on.
      this.processPendingGoaway();
      if (txn.sourceClosed !== undefined) this.scheduleReconnect(txn.sourceClosed);
      throw err;
    }

    // ── Point of no return: the candidate is validated. Commit atomically. ──
    this.commitMigration(txn, newConnection, catalogReqId);
    // POST-commit: drain staged events, THEN retire the old session — with the
    // transaction kept REGISTERED (currentMigration === txn) through BOTH, so a
    // new-session close/fatal-error while the old close() is pending can still
    // mark txn.terminated. Cleanup runs in `finally` even if something throws — a
    // stranded transaction would leave a permanent "migration in progress" lock.
    // (drainStagedCandidate never throws; retireMigratedSession never throws.)
    try {
      this.drainStagedCandidate(txn);
      // A catalog drain that completed pre-commit replays now — AFTER the
      // staged PUBLISH_DONE reached the (new) coordinator, so the stored
      // reason is in place when drained finalizes it.
      if (txn.catalogDrainPending) {
        txn.catalogDrainPending = false;
        this.deliverCatalogDrained();
      }
      if (this.bridge?.conn !== oldConnection) await this.retireMigratedSession(oldConnection);
    } finally {
      if (this.currentMigration === txn) this.currentMigration = null;
    }
    // The single-flight slot is now released — a GOAWAY queued during drain or
    // retirement can be acted on (a fresh migration to its target). Done before
    // the termination check so a GOAWAY that raced a dying session still drives
    // recovery to the new relay.
    this.processPendingGoaway();
    // The replacement may have died during drain OR during old-session
    // retirement, or the player was destroyed. In any of these the handoff did
    // not yield a usable session (session_closed/error was already surfaced), so
    // do NOT report a successful migration.
    if (txn.terminated || this._destroyed || this.isTerminalState()) throw new Error('Migration session closed during handoff');
  }

  /**
   * Throw if the in-flight transaction may no longer commit: the player was
   * destroyed, the candidate reached a terminal/overflow state, or it was
   * superseded by another transaction. Called right after each establishment
   * await, so a deferred candidate cannot resurrect a destroyed player or commit
   * a dead session.
   */
  private assertMigrationLive(txn: MigrationTxn): void {
    if (this._destroyed) throw new Error('Migration aborted: player destroyed during establishment');
    if (this.isTerminalState()) throw new Error('Migration aborted: playback terminated during establishment');
    if (this.currentMigration !== txn || txn.aborted) throw new Error('Migration aborted: candidate no longer valid');
  }

  /**
   * Append a bounded event to a transaction's staged queue. Overflow (event or
   * byte cap) aborts and closes the candidate rather than silently dropping a
   * possibly-essential event. Shared by the callback staging wrapper and the
   * deferred degraded-error diagnostic.
   */
  private stageMigrationEvent(txn: MigrationTxn, run: () => void, bytes: number, source: MoqtConnectionErrorSource): void {
    if (txn.events.length >= MoqtPlayer.MAX_STAGED_EVENTS || txn.retainedBytes + bytes > MoqtPlayer.MAX_STAGED_BYTES) {
      this.abortMigration(txn);
      return;
    }
    txn.retainedBytes += bytes;
    txn.events.push({ run, source });
  }

  /**
   * Abort an in-flight transaction from an out-of-band signal (candidate close /
   * error, or staging overflow): mark it terminal, drop its staged events,
   * DETACH the candidate's callbacks so no racing event runs live, and close it.
   * The pending connect/subscribe then rejects (or {@link assertMigrationLive}
   * throws), routing the transaction through its rollback.
   */
  private abortMigration(txn: MigrationTxn): void {
    if (txn.aborted) return;
    txn.aborted = true;
    txn.committed = true; // stop staging
    txn.events.length = 0;
    txn.retainedBytes = 0;
    this.detachConnectionCallbacks(txn.conn);
    void txn.conn.close().catch(() => { /* candidate closing/closed */ });
  }

  /**
   * Roll back a failed transaction: detach the candidate's callbacks FIRST (so no
   * data racing its close runs live against old-session state), drop its staged
   * events, purge anything it buffered, and close it. Idempotent with a prior
   * {@link abortMigration}.
   */
  private abandonCandidate(txn: MigrationTxn): void {
    // Mark the transaction terminal so any callback reference captured before
    // detachment is permanently inert (see the owning-txn check in stageable).
    txn.aborted = true;
    txn.committed = true;
    txn.events.length = 0;
    txn.retainedBytes = 0;
    this.detachConnectionCallbacks(txn.conn);
    this.purgePendingForConnection(txn.conn);
    void txn.conn.close().catch(() => { /* candidate already dead */ });
  }

  /**
   * Replay the transaction's staged events IN ARRIVAL ORDER, now that the
   * candidate is authoritative. Runs synchronously right after
   * {@link commitMigration}, so the drained catalog SUBSCRIBE_OK resolves against
   * the committed `catalogRequestId`. `txn.committed` is already true, so any new
   * events run live rather than re-staging.
   */
  private drainStagedCandidate(txn: MigrationTxn): void {
    for (const { run, source } of txn.events) {
      // If the committed session closed/fatally-errored during a prior replayed
      // event, STOP — the session is dead, and continuing would re-buffer objects
      // for a closed connection that no future close event will ever purge.
      if (txn.terminated) break;
      // Per-event isolation: a staged listener throwing must not stop the drain
      // or escape to the caller and trip the establishment rollback of an
      // already-committed session — but it must NOT be silently swallowed either.
      try {
        run();
      } catch (err) {
        // Route it through the error channel using the SAME classification live
        // delivery would (by event source). Reporting must not escape (a filter/
        // listener may throw), so it is itself isolated — otherwise the exception
        // would strand the transaction (finally-clear + retire never run).
        try {
          const e = err instanceof Error ? err : new Error(String(err));
          const classified = e instanceof MoqtConnectionError
            ? this.classifyMoqtConnectionError(e)
            : {
                severity: (source === 'control' || source === 'transport' ? 'fatal' : 'degraded') as ErrorSeverity,
                code: this.connectionErrorSourceToCode(source),
                context: undefined as Record<string, unknown> | undefined,
              };
          this.emitError(createPlayerError(
            classified.severity, 'connection', classified.code,
            `A migrated session event failed during replay: ${e.message}`,
            defined({ cause: e, context: classified.context }),
          ));
        } catch (reportErr) {
          // Last resort — even the logger is configurable and may throw, which
          // must NOT escape and turn a committed migration into a rejection.
          try {
            this.log.warn('Error reporting a replay failure threw (ignored): %s',
              reportErr instanceof Error ? reportErr.message : String(reportErr));
          } catch { /* logger itself threw — nothing more we can safely do */ }
        }
      }
    }
    txn.events.length = 0;
    txn.retainedBytes = 0;
  }

  /**
   * Commit the handoff atomically — SYNCHRONOUS, no `await`, so no incoming
   * message can interleave and observe a half-migrated state. After this returns
   * `newConnection` is authoritative and its catalog SUBSCRIBE_OK (a later
   * network event) resolves against a consistent state.
   */
  private commitMigration(txn: MigrationTxn, newConnection: MoqtConnection, catalogReqId: bigint): void {
    txn.committed = true; // staging closed — further candidate events run live on the now-current session
    // The superseded session's catalog delivery is quarantined for BOTH
    // migration flavors (GOAWAY installs it earlier; manual migration only
    // here): if old and new sessions reuse an alias, late old-session catalog
    // data must never reach the new coordinator through the global alias route.
    if (this.connection) {
      this.catalogQuarantinedConns.add(this.connection);
      // F6: remember the OLD session's catalog alias so a cross-role reuse of
      // that alias on the NEW session can never route late old catalog bytes
      // into the media pipeline.
      if (this.catalogTrackAlias !== null) {
        this.quarantinedCatalogAliases.set(this.connection, this.catalogTrackAlias);
      }
    }
    // Old-session request ids are dead; the candidate's catalog subscribe may
    // still be awaiting SUBSCRIBE_OK (its staged response replays after this).
    this.pendingAliasBinds.clear();
    this.pendingAliasBinds.add(catalogReqId);
    // Switches in flight belong to the old session too.
    this.clearVideoSwitchTimers();
    this.pendingVideoSwitch = null;
    this.switchInProgress = false;
    this.switchStagingBuffer = [];
    this.cmafSwitchStagingBuffer = [];
    this.pendingAudioSwitch = null;
    this.pendingProgramSwitch = null;
    // Media subscriptions die with the old session; resumeMigratedMedia re-makes
    // them once the new session's catalog arrives.
    this.endBridge();
    this.startBridge();
    // A relay that ends the tracks before it closes leaves none active: take the last ones played.
    const playing = this.retireSessionMedia();
    this.migratedMedia = {
      video: playing.video ?? this.qualityController?.currentVideoTrack?.name,
      audio: playing.audio ?? this.qualityController?.currentAudioTrack?.name,
    };
    this.connection = newConnection;
    this.beginAnalyticsSession(newConnection);
    if (this.subscriptionManager) this.subscriptionManager.draftVersion = newConnection.draftVersion;
    void this.followNamespace(newConnection);
    this.startSessionAnalytics(newConnection);

    // Reset catalog state for the new session
    this.catalogReceived = false;
    this.catalogTrackAlias = null;
    this.catalogRequestId = catalogReqId;
    this.legacyCatalogTerminal = null;
    this.abandonedMediaGroup.clear();
    // Catalog bootstrap: the old coordinator is superseded wholesale; a fresh
    // one (new generation) binds to the committed session. Its joining fetch
    // fires immediately (Pending/Established association both legal on 16/18).
    this.cancelCatalogBootstrap();
    this.catalogRecovery?.coord.abort();
    this.catalogRecovery = null;
    this.recoveryAttempted = false; // new session, fresh recovery budget
    this.bootstrapFetch = null;
    this.bootstrapFetchStreams.clear();
    this.catalogManager?.reset();

    // Clear fetch state (fetches are per-session) and reject any in-flight
    // fetchCatalog promises — their request IDs/stream IDs belong to the old
    // adapter and won't match new-session traffic.
    this.audioRepair?.reset();
    this.audioRepairAlias = null;
    this.activeFetches.clear();
    this.fetchStreamAliases.clear();
    this.fetchStreamRequestIds.clear();
    this.pendingFetchStreams.clear();
    this.catalogFillRequests.clear();
    this.refusedFetchRequests.clear();
    this.quarantinedFetchRequests.clear();
    this.droppedFetchStreams.clear();
    this.rejectPendingCatalogFetches('Session migrated — fetchCatalog cancelled');

    // Re-bootstrap on the committed session. (The candidate's catalog
    // subscribe already used this mode's options — see runMigrationTransaction.)
    if (this.resolvedCatalogMode(newConnection) === 'joining-fetch') {
      this.createCatalogBootstrap(newConnection).start();
    }
  }

  /** Keep the draining session's playing tracks going beside its replacement. */
  private startBridge(): void {
    const conn = this.connection;
    const manager = this.subscriptionManager;
    const leaving = conn !== null && conn === this.leaving?.conn;
    this.leaving = null;
    if (!conn || !manager || (conn !== this.drainingConn && !leaving) || this.stateMachine.state !== PlayerState.PLAYING) return;
    const tracks = new Map<bigint, BridgedTrack>();
    for (const mediaType of ['video', 'audio'] as const) {
      const trackName = this.activeTrackName(mediaType);
      for (const [requestId, sub] of this.activeSubscriptions) {
        if (sub.mediaType !== mediaType || sub.trackName !== trackName || sub.trackAlias === null) continue;
        const routeAlias = this.nextBridgeAlias++;
        manager.registerAlias(sub.trackAlias, routeAlias);
        const last = this.inboundTracks.snapshot(trackName)?.largestLocation.group;
        tracks.set(sub.trackAlias, {
          trackName, mediaType, routeAlias, requestId, lastGroup: last === undefined ? null : BigInt(last),
        });
      }
    }
    if (tracks.size === 0) return;
    this.bridge = { conn, media: new SessionBridge(tracks) };
    this.log.info('Draining session plays on until the new one delivers %s',
      [...tracks.values()].map((t) => `"${t.trackName}"`).join(', '));
  }

  /** The draining session is no longer needed: unsubscribe and close it. */
  private endBridge(): void {
    const b = this.bridge;
    if (!b) return;
    this.bridge = null;
    for (const t of b.media.tracks) {
      this.subscriptionManager?.unregisterTrack(t.routeAlias);
      void this.unsubscribeOn(b.conn, t.requestId).catch(() => { /* already gone */ });
    }
    this.log.info('Draining session retired');
    void this.retireMigratedSession(b.conn);
  }

  /** Route an object of the draining session; true when `conn` is that session. */
  private routeBridged(streamId: bigint, obj: MoqtObject, conn: MoqtConnection): boolean {
    const b = this.bridge;
    if (b?.conn !== conn) return false;
    const alias = b.media.fromOld(BigInt(obj.trackAlias), BigInt(obj.groupId));
    if (alias !== null) {
      void this.subscriptionManager?.routeObject(streamId, { ...obj, trackAlias: varint(alias) }, conn.draftVersion, conn);
    } else if (b.media.done) {
      this.endBridge();
    }
    return true;
  }

  /** Whether an object of the current session is to be played, or the draining one still covers its group. */
  private admitBeside(obj: MoqtObject): boolean {
    const b = this.bridge;
    const trackName = b ? this.subscriptionManager?.getTrackName(BigInt(obj.trackAlias)) : undefined;
    if (!b || trackName === undefined) return true;
    const first = !b.media.started(trackName);
    const verdict = b.media.fromNew(trackName, BigInt(obj.groupId));
    if (first && b.media.carries(trackName)) {
      this.log.info('"%s" taken over at group %s%s', trackName, obj.groupId,
        verdict === 'restart' ? ' (numbered differently: starting over)' : '');
      if (verdict === 'restart') this.resetForResubscribe(trackName);
      setTimeout(() => {
        b.media.finish(trackName);
        if (this.bridge === b && b.media.done) this.endBridge();
      }, MoqtPlayer.BRIDGE_TAIL_MS);
    }
    return verdict !== 'drop';
  }

  /**
   * Close the superseded session (§3.5) and reclaim its buffered objects. A LOCAL
   * close does not emit onClose, so the onClose reclamation never runs for a
   * migration — purge here so the old entries (and the strong adapter reference)
   * are released instead of consuming the alias cap until player destruction.
   */
  private async retireMigratedSession(oldConnection: MoqtConnection | null): Promise<void> {
    if (!oldConnection) return;
    await this.finishAnalyticsSession(oldConnection, false);
    try {
      await oldConnection.close();
    } catch (err) {
      // The handoff already committed — the replacement is authoritative and
      // usable, so a failure closing the OLD session is non-fatal. Log and finish
      // the migration rather than reporting it as failed. The logger is
      // configurable and may itself throw — that must not escape either.
      try {
        this.log.warn('Old session close failed after migration (non-fatal): %s',
          err instanceof Error ? err.message : String(err));
      } catch { /* logger threw — swallow, retirement is best-effort */ }
    } finally {
      this.purgePendingForConnection(oldConnection);
    }
  }

  /**
   * Migrate to a URL (used by GOAWAY auto-migration).
   *
   * Creates transport via `createTransport(url)` and connects the new adapter.
   *
   * @see draft-ietf-moq-transport-16 §3.5 (Migration)
   * @see draft-ietf-moq-transport-16 §8.4.1 (Graceful Subscriber Relay Switchover)
   */
  /**
   * Start an automatic (GOAWAY-driven) migration to `uri`. Creates the
   * replacement adapter only here — never before the migration is actually
   * attempted — so a queued/aborted GOAWAY leaks nothing. Failures are surfaced
   * through the error channel rather than left as an unhandled rejection.
   */
  private startGoawayMigration(uri: string, attempt = 1): void {
    if (this._destroyed || this.isTerminalState() || !this.config.createConnection) return;
    // The URI is peer-controlled text — validate BEFORE creating any candidate
    // connection or transport. A non-empty invalid URI must not silently fall
    // back to the current URL (that would reconnect to a relay that just
    // declared itself unusable while hiding the peer's defect); the GOAWAY
    // quarantine installed at receipt stays in place.
    const invalidReason = invalidGoawayUriReason(uri);
    if (invalidReason !== null) {
      this.emitError(createPlayerError(
        'degraded', 'connection', PlayerErrorCode.CONNECTION_LOST,
        `Automatic GOAWAY migration rejected: ${invalidReason}`,
      ));
      return;
    }
    // A GOAWAY back to the session's own relay leaves the remembered one in place.
    const own = this.connection ? this.connUrls.get(this.connection) : undefined;
    if (own === undefined || !sameUrl(uri, own)) this.movedToUrl = uri === this.config.url ? null : uri;
    const source = this.connection;
    // A GOAWAY naming this relay: offer it only this session's draft, for the restart window.
    const hint = source !== null && source === this.restartingConn && this.clock.now() < this.restartGoawayUntilUs
      ? this.sessionDraftHint(source) : undefined;
    const newConnection = this.config.createConnection();
    this.migrateToUrl(newConnection, uri, hint).catch((err) => {
      if (source !== null && source === this.leaving?.conn) this.reissueLeft();
      this.retryGoawayMigration(uri, attempt + 1, source);
      const cause = err instanceof Error ? err.message : String(err);
      if (attempt === 1) {
        this.emitError(createPlayerError(
          'degraded', 'connection', PlayerErrorCode.CONNECTION_LOST,
          `Automatic GOAWAY migration failed: ${cause}`,
          defined({ cause: err instanceof Error ? err : undefined }),
        ));
      } else {
        this.log.warn('GOAWAY migration attempt %d failed: %s', attempt, cause);
      }
    });
  }

  /**
   * Try again to leave a draining session that is still open: it takes no new
   * requests, and a relay that cancels its drain never closes it. Once it
   * closes, the reconnect takes over.
   */
  private retryGoawayMigration(uri: string, attempt: number, source: MoqtConnection | null): void {
    if (source === null || source !== this.connection || source !== this.drainingConn
        || this._destroyed || this.isTerminalState() || this.reconnect !== null) return;
    const delays = MoqtPlayer.RECONNECT_DELAYS_MS;
    this.clearGoawayRetry();
    this.goawayRetry = setTimeout(() => {
      this.goawayRetry = null;
      if (source !== this.connection || this.reconnect !== null) return;
      // The application's own migration is under way: wait for how it ends.
      if (this.currentMigration) this.retryGoawayMigration(uri, attempt, source);
      else this.startGoawayMigration(uri, attempt);
    }, delays[Math.min(attempt, delays.length) - 1]!);
  }

  /** With no draft configured: the draft `conn` negotiated by protocol offer, to offer alone when redialling its relay. */
  private sessionDraftHint(conn: MoqtConnection): { draftVersion: DraftVersion } | undefined {
    if (this.config.draftVersion !== undefined || this.offerNegotiated.get(conn) !== true) return undefined;
    const draftVersion = (conn.session as MoqtConnection['session'] | undefined) ? conn.draftVersion : undefined;
    return draftVersion !== undefined ? { draftVersion } : undefined;
  }

  private clearGoawayRetry(): void {
    if (this.goawayRetry !== null) clearTimeout(this.goawayRetry);
    this.goawayRetry = null;
  }

  /**
   * Act on a GOAWAY that arrived while a handoff held the single-flight slot —
   * but ONLY if its source session is still current. After establishment failure
   * the old session remains current (its GOAWAY is valid); after a successful
   * commit only the replacement's own GOAWAY is valid, while a GOAWAY the OLD
   * session sent during establishment is now moot (we already migrated away from
   * it) and must be discarded rather than migrating off the caller's replacement.
   */
  private processPendingGoaway(): void {
    const pending = this.pendingGoaway;
    this.pendingGoaway = null;
    if (pending !== null && !this._destroyed && !this.currentMigration && pending.sourceConnection === this.connection) {
      this.startGoawayMigration(pending.uri);
    }
  }

  private async migrateToUrl(newConnection: MoqtConnection, url: string, hint?: TransportConnectHint): Promise<void> {
    const createTransport = this.config.createTransport!;
    const setupOptions = buildSetupOptions(this.config, url);
    this.connUrls.set(newConnection, url);
    await this.runMigrationTransaction(newConnection, () => createTransport(buildConnectUrl(this.config, url), hint), setupOptions);

    this._stats.recordReconnect();
    this.log.info('Session migrated to %s', url);
    this.emitter.emit('session_migrated', { type: 'session_migrated' });
  }

  /**
   * Request a range of previously published objects via FETCH.
   *
   * Wraps adapter.fetch() and sets up routing so fetch data stream
   * objects are delivered through the subscription manager.
   *
   * @param trackName Track name to fetch from (must match a catalog track).
   * @param options Start/end group and object range.
   * @returns The fetch request ID (for use with fetchCancel).
   *
   * @see draft-ietf-moq-transport-16 §9.16 (FETCH)
   * @see draft-ietf-moq-transport-16 §10.4.4 (FETCH_HEADER data stream)
   */
  async fetch(
    trackName: string,
    options: { startGroup: number | bigint; startObject: number | bigint; endGroup: number | bigint; endObject: number | bigint },
  ): Promise<bigint> {
    if (!this.connection) throw new Error('Player not loaded');
    const connAtCall = this.connection;

    const nsBytes = encodeNamespace(this.config.namespace, this.enc);
    const nameBytes = this.enc.encode(trackName);

    const fetchOptions = {
      startGroup: varint(BigInt(options.startGroup)),
      startObject: varint(BigInt(options.startObject)),
      endGroup: varint(BigInt(options.endGroup)),
      endObject: varint(BigInt(options.endObject)),
    };

    // Capture the owning subscription before sending. Its confirmed alias
    // may arrive later, but a replacement subscription must not inherit this FETCH.
    let mediaType: 'video' | 'audio' = 'video';
    let subscriptionRequestId: bigint | null = null;
    for (const [requestId, sub] of this.activeSubscriptions) {
      if (sub.trackName === trackName &&
          sub.mediaType !== 'mediatimeline' &&
          sub.mediaType !== 'eventtimeline') {
        mediaType = sub.mediaType;
        subscriptionRequestId = requestId;
        break;
      }
    }
    let fetchRegisteredId: bigint | null = null;
    const registerPublicFetch = (id: bigint): void => {
      if (fetchRegisteredId !== null) return;
      fetchRegisteredId = id;
      if (!this.subscriptionManager || this.connection !== connAtCall) return;
      this.registerMediaFetch(id, { trackName, mediaType, subscriptionRequestId, trackAlias: null });
    };
    let reqId: Awaited<ReturnType<MoqtConnection['fetch']>>;
    try {
      reqId = await connAtCall.fetch(nsBytes, nameBytes,
        this.counted(connAtCall, 'fetch', undefined, { ...fetchOptions, onRequestId: (id: bigint) => registerPublicFetch(BigInt(id)) } as never));
    } catch (err) {
      if (fetchRegisteredId !== null && this.connection === connAtCall) {
        this.quarantineFetchRequest(fetchRegisteredId);
      }
      throw err;
    }
    const reqIdBigInt = BigInt(reqId);

    // Completion crossed destroy()/migration: the request ID belongs to a
    // dead session — a caller could neither receive objects nor cancel it
    // (fetchCancel would target the NEW connection). Best-effort cancel on
    // the captured old connection and reject loudly.
    if (!this.subscriptionManager || this.connection !== connAtCall) {
      try { await this.fetchCancelOn(connAtCall, reqId); } catch { /* old session gone */ }
      throw new Error('fetch() aborted: player destroyed or session migrated while the FETCH was in flight');
    }
    registerPublicFetch(reqIdBigInt);

    return reqId;
  }

  /**
   * Register an active media FETCH and resolve any data streams that arrived
   * before registration (§9.16.3: fetch data may precede FETCH_OK — and the
   * fetch()/joiningFetch() promise continuation). Buffered objects replay
   * through the same alias remap as normally-ordered fetch objects.
   */
  private registerMediaFetch(
    fetchReqId: bigint,
    info: { trackName: string; mediaType: 'video' | 'audio'; subscriptionRequestId: bigint | null; trackAlias: bigint | null; warmStart?: boolean },
  ): void {
    if (info.subscriptionRequestId !== null && !info.warmStart && this.connection) {
      this.subscriptionRecords.repair(this.sessionNumber(this.connection), info.subscriptionRequestId);
    }
    // A REQUEST_ERROR that raced the fetch()/joiningFetch() continuation
    // already refused this request — honor it instead of resurrecting a
    // dead fetch (its buffered streams are dropped with it).
    const refused = this.refusedFetchRequests.get(fetchReqId);
    if (refused) {
      this.refusedFetchRequests.delete(fetchReqId);
      this.quarantineFetchRequest(fetchReqId);
      this.log.warn('[%s] media FETCH %s for "%s" was refused before registration: %s (code=0x%s) — continuing live-only',
        info.warmStart ? 'warm-start' : 'fetch',
        fetchReqId, info.trackName, refused.reason, refused.code.toString(16));
      return;
    }

    if (this.quarantinedFetchRequests.has(fetchReqId)) return;

    // Resolve only against the subscription that owned this FETCH when sent.
    // A replacement request for the same track must not inherit its data.
    const subscription = info.subscriptionRequestId === null
      ? undefined : this.activeSubscriptions.get(info.subscriptionRequestId);
    if (!subscription) {
      this.quarantineFetchRequest(fetchReqId);
      return;
    }
    info = { ...info, trackAlias: subscription.trackAlias };

    this.activeFetches.set(fetchReqId, info);
    if (info.trackAlias === null) return;
    this.drainMediaFetch(fetchReqId);
  }

  private drainMediaFetch(fetchReqId: bigint): void {
    const info = this.activeFetches.get(fetchReqId);
    if (!info || info.trackAlias === null) return;
    const conn = this.connection;
    for (const [streamId, pending] of this.pendingFetchStreams) {
      if (pending.requestId !== fetchReqId) continue;
      this.pendingFetchStreams.delete(streamId);
      if (pending.terminal === undefined) {
        this.fetchStreamAliases.set(streamId, info.trackAlias);
        this.fetchStreamRequestIds.set(streamId, fetchReqId);
      }
      for (const obj of pending.objects) {
        if (this.connection !== conn || this.activeFetches.get(fetchReqId) !== info) break;
        this.routeFetchObject(streamId, info.trackAlias, obj, conn?.draftVersion, conn ?? undefined);
      }
      if (this.connection !== conn) return;
      if (pending.terminal !== undefined && this.activeFetches.get(fetchReqId) === info) {
        // The stream already ended — however it ended, no live routing maps
        // are needed and the fetch bookkeeping ends with it. Only the
        // BOOTSTRAP path below needs the terminal to be a peer FIN.
        this.activeFetches.delete(fetchReqId);
        if (this.deliveryTimeoutDue.has(fetchReqId)) this.applyDeliveryTimeout(fetchReqId);
      }
    }
  }

  /**
   * Route one FETCH data-stream object: remap the wire trackAlias (0 on a
   * fetch stream, §10.4.4) to the live track's alias and hand it to the
   * same SubscriptionManager path live objects use.
   */
  private routeFetchObject(streamId: bigint, alias: bigint, obj: MoqtObject, sourceDraft?: DraftVersion, sourceConnection?: MoqtConnection): void {
    const manager = this.subscriptionManager;
    const mediaType = manager?.getMediaType(alias);
    if (!manager || mediaType === undefined) return;
    if (mediaType === 'audio' && obj.kind === 'data') this.audioRepair?.noteFetched(BigInt(obj.groupId), BigInt(obj.objectId));
    const remapped: MoqtObject = { ...obj, trackAlias: varint(alias) };
    manager.routeObject(streamId, remapped, sourceDraft, sourceConnection);
  }

  /**
   * Cancel an active fetch.
   *
   * @param requestId The fetch request ID returned by fetch().
   *
   * @see draft-ietf-moq-transport-16 §9.18 (FETCH_CANCEL)
   */
  async fetchCancel(requestId: bigint): Promise<void> {
    if (!this.connection) throw new Error('Player not loaded');
    this.quarantineFetchRequest(BigInt(requestId));
    await this.fetchCancelOn(this.connection, requestId);
  }

  /**
   * Pull a single, **independent** catalog object via MoQ FETCH and
   * return its parsed `CatalogState`. One-shot, side-effect-free with
   * respect to the running catalog — does not subscribe to media tracks,
   * does not mutate `_catalogState`, does not advance the player's
   * `CatalogManager`. Caller decides what to do with the result.
   *
   * Each call parses through a fresh per-call `CatalogManager` with no
   * prior state, so the fetched object MUST be a self-contained catalog
   * (MSF / CF01 independent) — delta updates, which require a base
   * catalog to apply against, will reject. In practice that means the
   * caller is responsible for choosing a `(group, object)` known to be
   * an independent catalog; do not blindly fetch the latest object.
   *
   * Useful for VOD with a pinned catalog at `(0, 0)`, custom catalog
   * inspection / debugging UIs, and relays where SUBSCRIBE on the
   * catalog track is unreliable but FETCH works.
   *
   * @param opts.group Group ID to fetch. Default `0n`.
   * @param opts.object Object ID to fetch. Default `0n`.
   * @param opts.timeoutMs Reject after this many ms with no response.
   *                       Cancels the fetch. Default `5000`.
   * @returns The parsed `CatalogState` from the fetched object.
   * @throws If the player is not loaded.
   * @throws If the fetch times out, returns a gap, or the server
   *         responds with `REQUEST_ERROR`.
   * @throws If the fetched object is a delta update (no base catalog
   *         exists in the per-call parser).
   *
   * @see draft-ietf-moq-transport-16 §9.16 (FETCH)
   * @see draft-ietf-moq-transport-16 §9.18 (FETCH_CANCEL)
   * @see draft-ietf-moq-msf-00 §9.1 (catalog track)
   */
  async fetchCatalog(opts?: {
    group?: bigint;
    object?: bigint;
    /** End group of a wider range; the first object returned settles the call. */
    endGroup?: bigint;
    /** Newest group first (GROUP_ORDER Descending). */
    descending?: boolean;
    timeoutMs?: number;
  }): Promise<CatalogState> {
    return this.issueCatalogFetch(opts);
  }

  private async issueCatalogFetch(
    opts?: { group?: bigint; object?: bigint; endGroup?: bigint; endObject?: bigint; descending?: boolean; timeoutMs?: number },
    sink?: { onPayload: (payload: Uint8Array) => void; whole?: boolean },
  ): Promise<CatalogState> {
    if (!this.connection) throw new Error('Player not loaded');
    const group = opts?.group ?? 0n;
    const object = opts?.object ?? 0n;
    const endGroup = opts?.endGroup ?? group;
    const timeoutMs = opts?.timeoutMs ?? 5_000;

    const nsBytes = encodeNamespace(this.config.namespace, this.enc);
    const nameBytes = this.enc.encode(catalogTrackName());
    const fetchOptions = {
      startGroup: varint(group),
      startObject: varint(object),
      endGroup: varint(endGroup),
      endObject: varint(opts?.endObject ?? object),
      ...(opts?.descending ? { groupOrder: varint(0x2n) } : {}),
    };

    // Pre-send ownership: register the pending fetch inside `onRequestId`
    // (invoked by the adapter between request-ID allocation and wire
    // emission), so a zero-latency REQUEST_ERROR or data stream can never
    // beat the registration. Adapters that don't invoke the callback fall
    // back to post-await registration — the historical behavior.
    return new Promise<CatalogState>((resolve, reject) => {
      let registeredId: bigint | null = null;
      const register = (id: bigint): void => {
        if (registeredId !== null) return; // pre-send callback already ran
        registeredId = id;
        const timeout = setTimeout(() => {
          const pending = this.pendingCatalogFetches.get(id);
          if (!pending) return; // already resolved between expiration and fire
          this.cleanupCatalogFetch(id);
          // Best-effort cancel — server may have already finished.
          if (this.connection) this.fetchCancelOn(this.connection, id).catch(() => { /* ignore */ });
          pending.reject(new Error(`fetchCatalog timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        this.pendingCatalogFetches.set(id, {
          resolve, reject, timeout,
          ...(endGroup > group ? { cancelOnSettle: true } : {}),
          ...(sink ? { onPayload: sink.onPayload } : {}),
          ...(sink?.whole ? { whole: { manager: new CatalogManager(namespaceDisplay(this.config.namespace)), state: null } } : {}),
        });
      };
      void (async () => {
        try {
          const reqId = await this.connection!.fetch(nsBytes, nameBytes, this.counted(this.connection!, 'fetch', undefined, {
            ...fetchOptions,
            onRequestId: register,
          } as never));
          register(BigInt(reqId)); // fallback: adapter didn't invoke the callback
        } catch (err) {
          // Send failure: undo any pre-send registration so the timer can't
          // fire against a request that never went out.
          if (registeredId !== null) this.cleanupCatalogFetch(registeredId);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      })();
    });
  }

  /**
   * Process a single CMAF / catalog object delivered on a FETCH stream
   * for `fetchCatalog`. Parses through a *fresh* `CatalogManager`
   * scoped to this call so the player's long-lived catalog state stays
   * untouched. Resolves the pending promise on success, rejects on
   * gap / empty payload / parse error.
   */
  private handleCatalogFetchObject(reqId: bigint, obj: MoqtObject): void {
    const pending = this.pendingCatalogFetches.get(reqId);
    if (!pending) return;
    if (pending.whole) {
      // Settled when the fetch stream ends.
      if (obj.kind === 'gap' || !obj.payload || obj.payload.byteLength === 0) return;
      try {
        pending.whole.state = pending.whole.manager.processCatalogObject(obj.payload);
        pending.onPayload?.(obj.payload);
      } catch (err) {
        this.settleCatalogFetch(reqId, { ok: false, error: err instanceof Error ? err : new Error(String(err)) });
      }
      return;
    }
    if (obj.kind === 'gap') {
      this.settleCatalogFetch(reqId, {
        ok: false,
        error: new Error('fetchCatalog: server returned gap (object not found in requested range)'),
      });
      return;
    }
    if (!obj.payload || obj.payload.byteLength === 0) {
      this.settleCatalogFetch(reqId, {
        ok: false,
        error: new Error('fetchCatalog: empty payload'),
      });
      return;
    }
    try {
      // Fresh per-call manager — doesn't read or mutate this.catalogManager.
      const oneShot = new CatalogManager(namespaceDisplay(this.config.namespace));
      const state = oneShot.processCatalogObject(obj.payload);
      pending.onPayload?.(obj.payload);
      this.settleCatalogFetch(reqId, { ok: true, state });
    } catch (err) {
      this.settleCatalogFetch(reqId, {
        ok: false,
        error: err instanceof Error ? err : new Error(String(err)),
      });
    }
  }

  /**
   * Reject every in-flight {@link fetchCatalog} with the given reason and
   * clear all bookkeeping. Called on session boundaries (close, migrate,
   * destroy) — pending fetches are scoped to the adapter that issued the
   * FETCH request, so once that session is gone the request IDs and
   * stream IDs are no longer valid against the new adapter.
   */
  private rejectPendingCatalogFetches(reason: string): void {
    for (const [, pending] of this.pendingCatalogFetches) {
      clearTimeout(pending.timeout);
      pending.reject(new Error(reason));
    }
    this.pendingCatalogFetches.clear();
    this.catalogFetchStreams.clear();
  }

  /** Drop a pending catalog-fetch entry and any stream mappings to it. */
  // ─── Catalog bootstrap (MSF-01 §5 SUBSCRIBE + Joining FETCH) ─────────

  /**
   * Resolve the catalog retrieval mode from config `catalogBootstrap`
   * (default 'auto') alone — no draft dependence and no per-connection memo.
   * Profile is unknowable before the first catalog parse, so this depends
   * only on configuration.
   */
  private usesCatalogFill(conn: MoqtConnection): boolean {
    // draft 22 has no Joining FETCH: the SUBSCRIBE carries FILL_PARAMETERS
    // and the fill fetch stream (FETCH_HEADER with the SUBSCRIBE's Request ID)
    // is the MSF-01 §5 prefix. There is no FETCH_OK; a FIN completes it.
    return isDraft22(conn.draftVersion);
  }

  private resolvedCatalogMode(_conn: MoqtConnection): 'joining-fetch' | 'subscribe' {
    const mode = this.config.catalogBootstrap ?? 'auto';
    if (mode === 'subscribe') return 'subscribe';
    if (mode === 'joining-fetch' || mode === 'strict') return 'joining-fetch';
    // 'auto': the MSF-01 §5 MUST applies on EVERY draft — draft 14 issues
    // the joining fetch too (after SUBSCRIBE_OK, per its §9.16.2
    // active-subscription rule; the coordinator sequences that). Relay
    // incompatibility is handled per-load by the fallback ladder — there is
    // deliberately NO refusal memo: memoizing 'subscribe' would silently
    // start later retrievals on a path MSF-01 forbids, without the
    // coordinator's fallback classification guarding it.
    return 'joining-fetch';
  }

  /** Draft-aware FETCH INVALID_RANGE code: d14 uses 0x5 (§9.18); 16/18 use
   *  the common table's 0x11. */
  private invalidRangeCode(): bigint {
    return (this.connection?.draftVersion ?? this.config.draftVersion ?? 16) === 14 ? 0x5n : 0x11n;
  }

  /** STRICT standards mode: fallbacks off the joining path are fatal. */
  private strictCatalogMode(): boolean {
    return (this.config.catalogBootstrap ?? 'auto') === 'strict';
  }

  /**
   * Subscribe options for the catalog track under the resolved mode. The
   * bootstrap options are chosen ATOMICALLY with the joining fetch (one code
   * path decides both) — §9.16.2 makes a joining fetch against any filter but
   * LargestObject a session-fatal PROTOCOL_VIOLATION, so the pairing can never
   * be assembled from two places. Ownership (`onRequestId`) is pre-send: a
   * zero-latency SUBSCRIBE_OK can never beat registration. `terminalDelivery`
   * + `onDrained` opt the subscription into the adapter's terminal drain so a
   * one-shot catalog's late delta survives PUBLISH_DONE.
   */
  private catalogSubscribeOptions(conn: MoqtConnection): Record<string, unknown> {
    if (this.resolvedCatalogMode(conn) === 'subscribe') {
      // Legacy escape hatch — today's exact WIRE options, byte-identical
      // (onRequestId is an adapter-local concern, stripped before Session):
      // ownership still registers pre-send so a zero-latency SUBSCRIBE_OK
      // finds catalogRequestId already set.
      const legacyGen = this.bootstrapGeneration;
      return {
        subscriptionFilter: {
          type: 'AbsoluteStart' as const,
          startGroup: varint(0n),
          startObject: varint(0n),
        },
        onRequestId: (id: bigint) => {
          if (legacyGen !== this.bootstrapGeneration) return;
          this.catalogRequestId = id;
          this.pendingAliasBinds.add(id);
        },
        // Terminal-drain semantics apply on EVERY draft, including 14 and the
        // legacy retrieval mode: the adapter retains routing for the drain
        // window (late objects still deliver), then the player retires the
        // catalog route. Adapter-local options — wire bytes are unchanged.
        terminalDelivery: 'drain' as const,
        onDrained: (id: bigint) => {
          if (legacyGen !== this.bootstrapGeneration) return;
          if (id !== this.catalogRequestId) return;
          this.deliverCatalogDrained();
        },
      };
    }
    const gen = this.bootstrapGeneration;
    return {
      subscriptionFilter: { type: 'LargestObject' as const },
      ...(this.usesCatalogFill(conn) ? { fill: CATALOG_FILL } : {}),
      onRequestId: (id: bigint) => {
        if (gen !== this.bootstrapGeneration) return;
        this.catalogRequestId = id;
        this.pendingAliasBinds.add(id);
      },
      terminalDelivery: 'drain' as const,
      onDrained: (id: bigint) => {
        if (gen !== this.bootstrapGeneration) return;
        if (id !== this.catalogRequestId) return;
        const coord = this.catalogBootstrapCoord;
        coord?.onSubscriptionDrained();
        // A drained 'ended' feed is OVER: retire the route so late objects
        // stop applying (retriable retirement happens in staged recovery).
        if (coord?.feedEnded) this.retireCatalogAliasRoute();
      },
    };
  }

  /**
   * Create + install the bootstrap coordinator for `conn` (one per
   * generation) WITHOUT starting it. Installation must precede the catalog
   * subscribe: a zero-latency SUBSCRIBE_OK (Largest Location) or a first
   * catalog object must land in the coordinator, never the legacy path. The
   * caller invokes `.start()` once the subscribe has been issued (the
   * coordinator buffers everything that arrives in between).
   */
  private createCatalogBootstrap(conn: MoqtConnection): CatalogBootstrap {
    const gen = this.bootstrapGeneration;
    // Liveness is OPERATION-LOCAL, not just session-local. `abort()` stops the
    // coordinator's future work but cannot revoke an async call already in
    // flight, and retiring one request deliberately no longer bumps the shared
    // bootstrap generation (that token is also observed by unrelated media), so
    // neither the generation nor the connection can tell a retired coordinator's
    // late continuation from a live one. The installed-coordinator identity can:
    // retirement clears the slot, so every continuation below becomes inert.
    const live = (): boolean => gen === this.bootstrapGeneration && this.connection === conn
      && this.catalogBootstrapCoord === coord;
    const nsBytes = encodeNamespace(this.config.namespace, this.enc);
    const nameBytes = this.enc.encode(catalogTrackName());
    let pendingAttempt: number | null = null;

    const coord: CatalogBootstrap = new CatalogBootstrap({
      applyAt: (loc, payload, opts) => this.catalogManager!.processCatalogObjectAt(loc, payload, opts),
      resetManager: () => this.catalogManager?.reset(),
      currentState: () => this.catalogManager?.currentState ?? null,
      issueJoiningFetch: (attempt) => {
        pendingAttempt = attempt;
        if (this.usesCatalogFill(conn)) {
          void Promise.resolve().then(() => {
            if (!live()) return;
            const subReqId = this.catalogRequestId;
            if (subReqId === null) { coord.onFetchError(attempt, 'refused'); return; }
            this.catalogFillRequests.add(subReqId);
            coord.onFetchOk(attempt, { group: 0n, object: 0n }, false);
            this.registerBootstrapFetch(conn, subReqId, attempt, gen);
          });
          return;
        }
        void (async () => {
          let myFetchReqId: bigint | null = null;
          try {
            if (!live() || this.catalogRequestId === null) throw new Error('no catalog subscription');
            await conn.joiningFetch(this.counted(conn, 'fetch', undefined, {
              joiningFetchType: 'relative',
              joiningRequestId: this.catalogRequestId,
              joiningStart: 0n,
              groupOrder: varint(0x1n), // ascending — explicit on every bootstrap fetch
              onRequestId: (id: bigint) => {
                if (!live() || pendingAttempt !== attempt) throw new Error('catalog fetch attempt retired');
                myFetchReqId = id;
                this.registerBootstrapFetch(conn, id, attempt, gen);
              },
            } as never));
          } catch (err) {
            if (!live()) return;
            this.log.debug('[catalog-bootstrap] joining fetch failed locally: %s',
              err instanceof Error ? err.message : String(err));
            // RETIRE only THIS call's allocation — a rejection settling late
            // must never cancel a newer ladder attempt's request/streams.
            if (myFetchReqId !== null) {
              this.retireBootstrapFetch(conn, myFetchReqId, { attempt });
              if (this.bootstrapFetch?.reqId === myFetchReqId && this.bootstrapFetch.conn === conn) {
                this.bootstrapFetch = null;
              }
            }
            coord.onFetchError(attempt, 'refused');
          }
        })();
      },
      issueStandaloneFetch: (range, attempt) => {
        pendingAttempt = attempt;
        void (async () => {
          let myFetchReqId: bigint | null = null;
          try {
            if (!live()) return;
            await conn.fetch(nsBytes, nameBytes, this.counted(conn, 'fetch', undefined, {
              // RAW bigints: draft-18 locations are vi64 (legal above the QUIC
              // varint ceiling); each draft's codec enforces its own width.
              startGroup: range.startGroup,
              startObject: range.startObject,
              // Whole-group End.Object = 0 encoding — deterministic, no
              // successor arithmetic, valid at Largest.Object = 2^64-1.
              endGroup: range.endGroupWholeOf,
              endObject: 0n,
              groupOrder: varint(0x1n),
              onRequestId: (id: bigint) => {
                if (!live() || pendingAttempt !== attempt) throw new Error('catalog fetch attempt retired');
                myFetchReqId = id;
                this.registerBootstrapFetch(conn, id, attempt, gen);
              },
            } as never));
          } catch (err) {
            if (!live()) return;
            this.log.debug('[catalog-bootstrap] standalone fetch failed locally: %s',
              err instanceof Error ? err.message : String(err));
            // RETIRE only THIS call's allocation — never a newer attempt's.
            if (myFetchReqId !== null) {
              this.retireBootstrapFetch(conn, myFetchReqId, { attempt });
              if (this.bootstrapFetch?.reqId === myFetchReqId && this.bootstrapFetch.conn === conn) {
                this.bootstrapFetch = null;
              }
            }
            coord.onFetchError(attempt, 'refused');
          }
        })();
      },
      cancelFetch: () => {
        pendingAttempt = null;
        const fetch = this.bootstrapFetch;
        this.bootstrapFetch = null;
        if (fetch) this.retireBootstrapFetch(fetch.conn, fetch.reqId, { attempt: fetch.attempt });
      },
      onReady: (state) => {
        if (!live()) return;
        this.onCatalogBootstrapReady(state);
      },
      onUpdated: (state) => {
        if (!live()) return;
        this.applyCatalogUpdate(state);
      },
      requestLegacyResubscribe: () => {
        void (async () => {
          if (!live()) return;
          const oldReqId = this.catalogRequestId;
          this.catalogRequestId = null;
          this.catalogTrackAlias = null;
          if (oldReqId !== null) {
            // Cancellation settles like a response: the dead request stops
            // owning parked data and stops enabling parking.
            this.settleParkedOwnership(oldReqId, null, conn);
            await this.unsubscribeOn(conn, oldReqId).catch(() => { /* best effort */ });
          }
          if (!live()) return;
          // Distinguishes a genuinely callback-less adapter from one whose
          // callback DID fire and whose request was retired afterwards. A null
          // current catalog ID cannot tell those apart, and treating the second
          // as the first resurrects the dead request.
          let callbackFired = false;
          try {
            // Pre-send ownership + terminal drain, exactly as the primary
            // catalog subscribe: a fast response must not beat registration,
            // and late objects after a PUBLISH_DONE must still drain.
            const reqId = await conn.subscribe(nsBytes, nameBytes, this.counted(conn, 'subscribe', nameBytes, {
              subscriptionFilter: {
                type: 'AbsoluteStart', startGroup: varint(0n), startObject: varint(0n),
              },
              onRequestId: (id: bigint) => {
                // REFUSE emission rather than returning quietly: a silent
                // return lets an unowned request reach the peer on behalf of a
                // retired operation. Throwing here rolls the request back
                // before any bytes go out (the hook's documented contract).
                if (!live()) throw new Error('catalog bootstrap fallback retired before emission');
                callbackFired = true;
                this.catalogRequestId = id;
                this.pendingAliasBinds.add(id);
              },
              terminalDelivery: 'drain',
              onDrained: (id: bigint) => {
                if (!live()) return;
                if (id !== this.catalogRequestId) return;
                const drainCoord = this.catalogBootstrapCoord;
                drainCoord?.onSubscriptionDrained();
                if (drainCoord?.feedEnded) this.retireCatalogAliasRoute();
              },
            } as never));
            if (!live()) return;
            if (!callbackFired) {
              this.catalogRequestId = BigInt(reqId); // callback-less adapter fallback
              this.pendingAliasBinds.add(BigInt(reqId));
            }
          } catch (err) {
            // Ownership is checked BEFORE any mutation: a retired operation must
            // not settle parked ownership or raise a fatal error for a request
            // that is no longer ours.
            if (!live()) return;
            if (this.catalogRequestId !== null) this.settleParkedOwnership(this.catalogRequestId, null, conn);
            this.failCatalogPlayback(createPlayerError(
              'fatal', 'catalog', PlayerErrorCode.CATALOG_PARSE_ERROR,
              `catalog bootstrap fallback resubscribe failed: ${err instanceof Error ? err.message : String(err)}`,
            ));
          }
        })();
      },
      onFatal: (reason, subscriptionEnded) => {
        if (!live()) return;
        if (subscriptionEnded && this.follower.awaitPublisher(conn)) {
          this.emitError(createPlayerError(
            'degraded', 'catalog', PlayerErrorCode.CATALOG_PARSE_ERROR,
            `catalog bootstrap: ${reason}; waiting for the publisher`,
          ));
          return;
        }
        this.failCatalogPlayback(createPlayerError(
          'fatal', 'catalog', PlayerErrorCode.CATALOG_PARSE_ERROR,
          `catalog bootstrap failed: ${reason}`,
        ));
      },
      onDegraded: (reason) => {
        if (!live()) return;
        // Post-readiness catalog faults match the legacy severity model:
        // degraded, never silent.
        this.emitError(createPlayerError(
          'degraded', 'catalog', PlayerErrorCode.CATALOG_DELTA_ERROR,
          `catalog update rejected: ${reason}`,
        ));
      },
      requestStagedRecovery: () => {
        if (!live()) return;
        this.beginCatalogRecovery(conn);
      },
      log: (msg, ...args) => this.log.debug(msg, ...args),
    }, {
      draft: (conn.draftVersion ?? this.config.draftVersion ?? 16) as 14 | 16 | 18 | 22,
      strict: this.strictCatalogMode(),
    });

    this.catalogBootstrapCoord = coord;
    return coord;
  }

  /** Pre-send bootstrap fetch ownership; claims any parked streams. */
  private registerBootstrapFetch(conn: MoqtConnection, reqId: bigint, attempt: number, gen: number): void {
    if (gen !== this.bootstrapGeneration) return;
    this.bootstrapFetch = { conn, reqId, attempt, gen };
    // Claim any stream parked by the defensive fallback at the onDataStream
    // site — a FETCH header whose request had no owner yet. Registration is
    // pre-send and synchronous, so this should find nothing.
    for (const [streamId, parked] of [...this.pendingFetchStreams]) {
      if (parked.requestId === reqId) {
        this.pendingFetchStreams.delete(streamId);
        this.bootstrapFetchStreams.set(streamId, { attempt, conn });
        for (const obj of parked.objects) {
          if (!this.emitCatalogRaw(obj)) return;
          this.catalogBootstrapCoord?.onFetchObject(attempt, this.toCatalogEvent(obj));
        }
        if (parked.terminal !== undefined) {
          // The stream ended before registration. Only a peer FIN completes the
          // attempt — a reset, our own discard, and a read failure are all
          // recorded here too, and none of them finished the fetch.
          this.catalogBootstrapCoord?.onFetchStreamClosed(attempt, parked.terminal === 'fin');
        }
      }
    }
  }

  /** A recovery candidate's draft-22 fill stream can arrive before the
   *  coordinator asks for it (the fill rides on the SUBSCRIBE): claim it. */
  private claimParkedRecoveryFill(
    recovery: NonNullable<MoqtPlayer['catalogRecovery']>, reqId: bigint, attempt: number,
  ): void {
    for (const [streamId, parked] of [...this.pendingFetchStreams]) {
      if (parked.requestId !== reqId) continue;
      this.pendingFetchStreams.delete(streamId);
      recovery.fetchStreams.set(streamId, attempt);
      for (const obj of parked.objects) recovery.coord.onFetchObject(attempt, this.toCatalogEvent(obj));
      if (parked.terminal !== undefined) recovery.coord.onFetchStreamClosed(attempt, parked.terminal === 'fin');
    }
  }

  /** Return whether the catalog owner survived the diagnostic callback. */
  private emitCatalogRaw(obj: MoqtObject): boolean {
    if (this._destroyed || this.isTerminalState()) return false;
    if (obj.kind !== 'data') return true;
    const conn = this.connection;
    const gen = this.bootstrapGeneration;
    const coord = this.catalogBootstrapCoord;
    const recovery = this.catalogRecovery;
    let text: string | undefined;
    try { text = new TextDecoder().decode(obj.payload); } catch { /* binary */ }
    this.emitter.emit('catalog_raw', { type: 'catalog_raw', payload: obj.payload, text: text ?? '' });
    return !this._destroyed && !this.isTerminalState() && this.connection === conn
      && this.bootstrapGeneration === gen && this.catalogBootstrapCoord === coord && this.catalogRecovery === recovery;
  }

  /** MoqtObject → coordinator event (status-aware gap classification). */
  private toCatalogEvent(obj: MoqtObject): CatalogObjectEvent {
    const location = { group: BigInt(obj.groupId), object: BigInt(obj.objectId) };
    if (obj.kind === 'gap') {
      // Object-Does-Not-Exist (0x1) is a MISSING object; END_OF_GROUP /
      // END_OF_TRACK / range terminators are accounting markers. Only a
      // missing head can mean "missing base" — a terminator never does.
      const missing = BigInt((obj as { status?: bigint }).status ?? 0n) === 0x1n;
      return { location, kind: 'gap', gapKind: missing ? 'missing' : 'terminator' };
    }
    return { location, kind: 'payload', payload: obj.payload };
  }

  /**
   * Publish Metric Reports on the current session when the catalog asks for them and
   * `config.analytics` enables reporting.
   * @see draft-marzot-moq-analytics, Catalog-Directed Delivery
   */
  private maybeStartAnalytics(catalog: CatalogState): void {
    const conn = this.connection;
    if (this.config.analytics !== true || !conn) return;
    if (this.analyticsConn === conn) return;
    const namespace = typeof this.config.namespace === 'string' ? this.config.namespace : this.config.namespace.join('/');
    const request = findAnalyticsRequest(catalog.publishTracks, namespace);
    if (!request) return;
    this.stopAnalytics();
    this.analyticsConn = conn;
    if (request.connectionURI !== undefined) {
      void this.startCollectorAnalytics(request, conn);
      return;
    }
    this.startAnalyticsOn(conn, request, conn);
  }

  /** Report the media session's metric sets on `publishConn`. */
  private startAnalyticsOn(publishConn: MoqtConnection, request: AnalyticsRequest, mediaConn: MoqtConnection): void {
    const marks = newReportMarks();
    const environmentMs = request.metricSets?.includes('environment') ? request.intervalMs : null;
    this.reportMeasuresFor(environmentMs);
    const session = new AnalyticsSession(publishConn, request, {
      trackAlias: ++this.analyticsAlias,
      reporterId: this.reporterId,
      sequence: this.reportSequence,
      reporter: this.analyticsReporterInfo(),
      log: this.log,
      collect: (now) => this.collectMetricSets(now, mediaConn, marks, environmentMs, 'catalog'),
    });
    this.analytics = session;
    if (publishConn === mediaConn) this.requestsFor(publishConn).sent('publish');
    // A relay that holds the track at Forward State 0 resumes it with a REQUEST_UPDATE, whose answer carries this.
    publishConn.setLargestLocationProvider?.((requestId) => this.analytics?.largestLocation(requestId) ?? null);
    this.log.info('Analytics: reporting %s every %d ms as %s%s',
      (request.metricSets ?? ['all sets']).join(', '), request.intervalMs, session.reporterId,
      request.connectionURI !== undefined ? ` to ${request.connectionURI}` : '');
    void session.start().then(() => {
      const id = session.requestId;
      if (id !== null && publishConn === mediaConn) this.requestsFor(publishConn).named('publish', id);
    });
  }

  /**
   * Dial the catalog's collector, when local policy allows it, and report there.
   * @see draft-ietf-moq-msf-02 §5.2.37, §13.6
   */
  private async startCollectorAnalytics(request: AnalyticsRequest, mediaConn: MoqtConnection): Promise<void> {
    const uri = request.connectionURI!;
    const allowed = this.config.analyticsCollectorAllowed ?? ((u: string) => sameHostCollector(u, this.config.url));
    if (!allowed(uri)) {
      this.log.warn('Analytics: not reporting to collector %s: not allowed by analyticsCollectorAllowed', uri);
      return;
    }
    const createTransport = this.config.createTransport;
    if (!createTransport) {
      this.log.warn('Analytics: cannot reach collector %s without createTransport', uri);
      return;
    }
    const stale = (): boolean => this._destroyed || this.analyticsConn !== mediaConn;
    const tokens = collectorTokens(request.authInfo);
    let collector: MoqtConnection;
    try {
      collector = this.config.createConnection ? this.config.createConnection() : this.createDefaultConnection();
      const transport = await createTransport(uri);
      if (stale()) {
        transport.close();
        return;
      }
      await collector.connect(transport, {
        maxRequestId: varint(16),
        ...(tokens.length > 0 ? { authorization: { relayUrl: uri, getTokens: () => tokens } } : {}),
      });
    } catch (err) {
      this.log.warn('Analytics: collector %s unreachable: %s', uri, err instanceof Error ? err.message : String(err));
      return;
    }
    if (stale()) {
      void collector.close();
      return;
    }
    collector.onMessage = (msg) => { this.analytics?.onControlMessage(msg); };
    collector.onError = (err) => { this.log.warn('Analytics: collector %s: %s', uri, err.message); };
    collector.onClose = () => {
      if (this.analyticsCollector !== collector) return;
      this.log.info('Analytics: collector session to %s closed', uri);
      const session = this.analytics;
      this.analytics = null;
      this.analyticsCollector = null;
      void session?.stop();
    };
    this.analyticsCollector = collector;
    this.startAnalyticsOn(collector, request, mediaConn);
  }

  private stopAnalytics(): void {
    const session = this.analytics;
    const collector = this.analyticsCollector;
    this.analytics = null;
    this.analyticsConn = null;
    this.analyticsCollector = null;
    void session?.stop().finally(() => { void collector?.close(); });
  }

  /** The number of `conn` in set labels. */
  private sessionNumber(conn: MoqtConnection): number {
    let n = this.sessionNumbers.get(conn);
    if (n === undefined) {
      n = ++this.sessionCount;
      this.sessionNumbers.set(conn, n);
    }
    return n;
  }

  private requestsFor(conn: MoqtConnection): RequestTally {
    let tally = this.sessionRequests.get(conn);
    if (!tally) this.sessionRequests.set(conn, tally = new RequestTally());
    return tally;
  }

  /** UNSUBSCRIBE on `conn`; a SUBSCRIBE not yet answered counts as cancelled. */
  private unsubscribeOn(conn: MoqtConnection, requestId: bigint): Promise<void> {
    this.requestsFor(conn).cancelled('outgoing', BigInt(requestId));
    return conn.unsubscribe(varint(requestId));
  }

  /** FETCH_CANCEL on `conn`; a FETCH not yet answered counts as cancelled. */
  private fetchCancelOn(conn: MoqtConnection, requestId: bigint): Promise<void> {
    this.requestsFor(conn).cancelled('outgoing', BigInt(requestId));
    return conn.fetchCancel(varint(requestId));
  }

  private factsFor(conn: MoqtConnection): { setupTimeMs?: number; startedAt?: number; goaways: number } {
    let facts = this.sessionFacts.get(conn);
    if (!facts) this.sessionFacts.set(conn, facts = { goaways: 0 });
    return facts;
  }

  /** MoQT setup completed on `conn`, whose connection started at `connectStartMs` (performance clock). */
  private noteSessionSetup(conn: MoqtConnection, connectStartMs: number): void {
    const facts = this.factsFor(conn);
    facts.setupTimeMs = performance.now() - connectStartMs;
    facts.startedAt = Date.now();
  }

  /** The configured namespace, one string per field. */
  private get namespaceFields(): string[] {
    return typeof this.config.namespace === 'string' ? this.config.namespace.split('/') : [...this.config.namespace];
  }

  /**
   * `options` whose `onRequestId` also counts the request in `conn`'s `requests` sets, and for a SUBSCRIBE of
   * track `name` records its subscription. A callback that throws aborts the request, which is then not counted.
   */
  private counted<O>(conn: MoqtConnection, kind: RequestKind, name: Uint8Array | undefined, options: O): O {
    const opts = options as unknown as { onRequestId?: (id: bigint) => void; subscriberPriority?: unknown; groupOrder?: unknown };
    const own = opts.onRequestId;
    return {
      ...opts,
      onRequestId: (id: bigint) => {
        own?.(id);
        const requestId = BigInt(id);
        this.requestsFor(conn).sent(kind, requestId);
        if (kind !== 'subscribe' || !name) return;
        // The values in effect: MoQT's default priority when none is sent; the group order the subscriber sent, else the
        // publisher's (filled in at SUBSCRIBE_OK).
        this.subscriptionRecords.sent(this.sessionNumber(conn), requestId, new TextDecoder().decode(name), this.namespaceFields, {
          priority: opts.subscriberPriority !== undefined ? this.config.subscriberPriority : DEFAULT_SUBSCRIBER_PRIORITY,
          groupOrder: opts.groupOrder !== undefined ? this.config.groupOrder : undefined,
        });
      },
    } as unknown as O;
  }

  /**
   * A response to one of the player's requests, or the end of one of its subscriptions. True when it answered a
   * request counted by its ID.
   */
  private noteResponse(msg: ControlMessage, conn: MoqtConnection): boolean {
    if (!('requestId' in msg)) return false;
    const requestId = BigInt((msg as { requestId: bigint | number }).requestId);
    switch (msg.type) {
      case 'SUBSCRIBE_OK':
        this.subscriptionRecords.established(this.sessionNumber(conn), requestId,
          'trackAlias' in msg ? BigInt((msg as { trackAlias: bigint | number }).trackAlias) : undefined,
          publisherGroupOrder(msg));
        return this.requestsFor(conn).responseTo(requestId);
      case 'FETCH_OK':
      case 'REQUEST_OK':
      case 'PUBLISH_OK':
      case 'PUBLISH_NAMESPACE_OK':
        return this.requestsFor(conn).responseTo(requestId);
      case 'REQUEST_ERROR':
      case 'PUBLISH_ERROR':
      case 'PUBLISH_NAMESPACE_ERROR': {
        const m = msg as { errorCode?: bigint | number; errorReason?: string };
        const code = BigInt(m.errorCode ?? 0);
        const counted = this.requestsFor(conn).responseTo(requestId, code);
        this.endSubscription(conn, requestId, { state: 'error', errorCode: code, reason: m.errorReason });
        return counted;
      }
      case 'PUBLISH_DONE': {
        const m = msg as { statusCode: bigint | number; errorReason?: string };
        const code = BigInt(m.statusCode);
        const reason = conn === this.connection ? this.normalizePublishDoneStatus(code) : 'retriable';
        this.endSubscription(conn, requestId, {
          state: reason === 'ended' || reason === 'going-away' ? 'done' : 'error', errorCode: code, reason: m.errorReason,
        });
        return false;
      }
      default:
        return false;
    }
  }

  /** A response that a claimant took before the generic path: closes the oldest request of `kind` sent without its ID. */
  private noteClaimedResponse(kind: RequestKind, msg: ControlMessage, conn: MoqtConnection): void {
    if (!('requestId' in msg)) return;
    const requestId = BigInt((msg as { requestId: bigint | number }).requestId);
    const tally = this.requestsFor(conn);
    if (msg.type === 'REQUEST_ERROR') tally.responseTo(requestId, BigInt(msg.errorCode)) || tally.responded(kind, requestId, BigInt(msg.errorCode));
    else if (msg.type === 'SUBSCRIBE_OK' || msg.type === 'REQUEST_OK' || msg.type === 'PUBLISH_OK') {
      tally.responseTo(requestId) || tally.responded(kind, requestId);
    }
  }

  /** The `inbound-track` set ID of `name` in the current session `n`, when that set exists. */
  private inboundTrackId(n: number, name: string): string | undefined {
    return this.inboundTracks.sessionSnapshot(name) ? setLabel('inbound-track', n, name) : undefined;
  }

  /** A subscription ended: its final set goes out once with the next reports. */
  private endSubscription(conn: MoqtConnection, requestId: bigint, end: SubscriptionEnd): void {
    const n = this.sessionNumbers.get(conn);
    if (n === undefined) return;
    const set = this.subscriptionRecords.end(n, requestId, end, Date.now(),
      conn === this.connection ? (name) => this.inboundTrackId(n, name) : undefined);
    if (set) this.queueEnded([set]);
  }

  /**
   * Final sets for the reports to come: the catalog's analytics track and, unless `catalogOnly`, the current
   * `.session/analytics`.
   */
  private queueEnded(sets: readonly MetricSet[], catalogOnly = false): void {
    const cap = (queue: MetricSet[]) => { queue.push(...sets); if (queue.length > MoqtPlayer.ENDED_SETS_MAX) queue.splice(0, queue.length - MoqtPlayer.ENDED_SETS_MAX); };
    if (this.config.analytics === true) cap(this.endedForCatalog);
    if (this.sessionAnalyticsOn() && !catalogOnly) cap(this.endedForSessionTrack);
  }

  /** `conn` ended: its session set, requests and subscriptions once more with `ended`; empty once given. */
  private endedSessionSets(conn: MoqtConnection, end: { errorCode?: number | undefined; reason?: string | undefined }): MetricSet[] {
    const n = this.sessionNumbers.get(conn);
    if (n === undefined || this.endedSessions.has(conn)) return [];
    this.endedSessions.add(conn);
    const now = Date.now();
    const state = end.errorCode ? 'error' : 'done';
    return [
      this.sessionSetFor(conn, n, now, undefined, end),
      ...this.requestsFor(conn).sets(n, now).map((set) => ({ ...set, ended: true })),
      ...this.subscriptionRecords.endSession(n, { state, errorCode: end.errorCode, reason: end.reason }, now),
    ];
  }

  /** The peer ended `conn`: its final sets go with the next reports. */
  private endAnalyticsSession(conn: MoqtConnection, end: { errorCode?: number | undefined; reason?: string | undefined }): void {
    const sets = this.endedSessionSets(conn, end);
    if (sets.length > 0) this.queueEnded(sets);
  }

  /**
   * This end is about to close `conn`: a final report on its `.session/analytics`, every set ended, and with `last`
   * the run's final report on the catalog's analytics track; otherwise that track carries the session's final sets
   * in its next report. Settles once sent, or after FINAL_REPORT_MS; never rejects.
   */
  private finishAnalyticsSession(conn: MoqtConnection, last: boolean): Promise<void> {
    const ended = this.endedSessionSets(conn, {});
    const finals: Promise<void>[] = [];
    const entry = this.sessionTracks.get(conn);
    if (entry) {
      this.sessionTracks.delete(conn);
      finals.push(entry.track.finish((sets) => endedSets(sets, ended)));
    }
    const analytics = this.analytics;
    let collector: MoqtConnection | null = null;
    if (last && analytics && this.analyticsConn === conn) {
      collector = this.analyticsCollector;
      this.analytics = null;
      this.analyticsConn = null;
      this.analyticsCollector = null;
      finals.push(analytics.finish((sets) => endedSets(sets, ended)));
    } else if (!last && ended.length > 0) {
      this.queueEnded(ended, true);
    }
    if (finals.length === 0) return Promise.resolve();
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      Promise.all(finals).then(() => {}, () => {}),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, MoqtPlayer.FINAL_REPORT_MS); }),
    ]).finally(() => {
      clearTimeout(timer);
      void collector?.close().catch(() => {});
    });
  }

  /** The `session` set of `conn`, number `n`; with `end`, its final set. */
  private sessionSetFor(
    conn: MoqtConnection, n: number, now: number, transportId: string | undefined,
    end?: { errorCode?: number | undefined; reason?: string | undefined },
  ): MetricSet {
    const facts = this.sessionFacts.get(conn);
    const set = sessionSet(setLabel('session', n), now, {
      role: 'client',
      ...(transportId ? { transportId } : {}),
      draftVersion: conn.draftVersion,
      ...(this.transportBinding !== undefined ? { binding: this.transportBinding } : {}),
      state: end ? 'closed' : conn === this.drainingConn ? 'draining' : 'established',
      // A session the player did not connect itself has only the load's measure.
      setupTimeMs: facts?.setupTimeMs ?? (n === 1 ? this.stats.ttffBreakdown?.setupCompleteMs ?? null : null),
      startedAt: facts?.startedAt,
      goawayCount: facts?.goaways ?? 0,
      ...(end ? { errorCode: end.errorCode, reason: end.reason || undefined } : {}),
      sessionUid: conn.sessionUid,
    });
    return end ? { ...set, ended: true } : set;
  }

  /** `conn` became the current session: it takes its number, and its track counts, render intervals and jitter start anew. */
  private beginAnalyticsSession(conn: MoqtConnection): void {
    this.sessionNumber(conn);
    this.inboundTracks.newSession();
    const stats = this.stats;
    const quality = this.mediaSource?.getPlaybackQuality?.() ?? null;
    this.decodeCounts.mark({
      framesDecoded: stats.framesDecoded, framesDropped: stats.framesDropped, keyFramesDecoded: stats.keyFramesDecoded,
      mseFrames: quality?.totalFrames, mseDropped: quality?.droppedFrames,
    });
    const measures = this.reportMeasures;
    if (measures) {
      measures.renderIntervals.stop();
      measures.renderIntervals = new RenderIntervals();
      measures.jitter = new ArrivalJitter();
    }
  }

  /** Count a received object; one the draining session delivers stays out of the current session's counts. */
  private recordInbound(trackName: string, obj: MoqtObject, bytes: number): void {
    this.inboundTracks.record(trackName, obj.groupId, obj.objectId, bytes,
      this.bridge?.media.isRoute(BigInt(obj.trackAlias)) !== true);
  }

  /** The shared measures, made on first use; `environmentIntervalMs` also starts the environment monitor. */
  private reportMeasuresFor(environmentIntervalMs: number | null): ReportMeasures {
    const measures = this.reportMeasures ??= {
      renderIntervals: new RenderIntervals(), jitter: new ArrivalJitter(), lost: new WeakMap(), environment: null,
    };
    if (environmentIntervalMs !== null) measures.environment ??= new EnvironmentMonitor(environmentIntervalMs);
    return measures;
  }

  private stopReportMeasures(): void {
    this.reportMeasures?.renderIntervals.stop();
    this.reportMeasures?.environment?.stop();
    this.reportMeasures = null;
  }

  /** Detected client fields, with the application's userId, client and location over them. */
  private analyticsReporterInfo(): Promise<ReporterInfo> {
    if (!this.reporterInfoPromise) {
      const cfg = this.config.analyticsReporter;
      const detected = cfg?.detectClient === false ? Promise.resolve({}) : detectClient().catch(() => ({}));
      this.reporterInfoPromise = detected.then((client) => ({
        ...(cfg?.userId !== undefined ? { userId: cfg.userId } : {}),
        client: { ...client, ...cfg?.client },
        ...(cfg?.location !== undefined ? { location: cfg.location } : {}),
      }));
    }
    return this.reporterInfoPromise;
  }

  /**
   * The player's metric sets for `conn`: session and transport, and for the current session also inbound tracks
   * and media, playback, and environment when asked for (`environmentIntervalMs` not null).
   */
  private async collectMetricSets(
    now: number, conn: MoqtConnection, marks: ReportMarks, environmentIntervalMs: number | null,
    consumer: 'catalog' | 'session',
  ): Promise<MetricSet[]> {
    const measures = this.reportMeasuresFor(environmentIntervalMs);
    const n = this.sessionNumber(conn);
    const sessionId = setLabel('session', n);
    const transportId = setLabel('transport', n);
    const stats = this.stats;
    // Awaited last, so the other figures are read at `now`, before a teardown can clear them.
    const pendingTransport = conn.getTransportStats();
    const sets: MetricSet[] = [];
    const withTransport = async (): Promise<MetricSet[]> => {
      const transport = await pendingTransport;
      // Without getStats() (Chrome), the streams and datagrams the connection counted itself.
      const counts = conn.transportCounts;
      const head = [this.sessionSetFor(conn, n, now, transport || counts ? transportId : undefined)];
      if (transport || counts) {
        let lost = measures.lost.get(conn);
        if (!lost) measures.lost.set(conn, lost = new LostPackets());
        head.push(transportSet(transportId, sessionId, now, transport, lost, counts));
      }
      return [...head, ...sets];
    };
    if (conn !== this.connection) return withTransport();
    sets.push(...this.requestsFor(conn).sets(n, now));
    sets.push(...this.subscriptionRecords.sets(n, now, (name) => this.inboundTrackId(n, name)));
    sets.push(...(consumer === 'catalog' ? this.endedForCatalog : this.endedForSessionTrack).splice(0));

    const playing: Array<{ name: string; kind: 'video' | 'audio' }> = [];
    if (this.currentVideoTrack !== undefined) playing.push({ name: this.currentVideoTrack, kind: 'video' });
    if (this.currentAudioTrack !== undefined) playing.push({ name: this.currentAudioTrack, kind: 'audio' });
    const catalogTrack = (name: string): CatalogTrack | undefined => this._catalogState?.tracks.find((t) => t.name === name);
    // Every media track is subscribed in the configured namespace.
    const namespace = typeof this.config.namespace === 'string' ? this.config.namespace.split('/') : [...this.config.namespace];
    for (const name of this.inboundTracks.sessionTrackNames()) {
      const snap = this.inboundTracks.sessionSnapshot(name)!;
      sets.push(metricSet('inbound-track', setLabel('inbound-track', n, name), now, {
        namespace,
        trackName: name,
        sessionId,
        ...snap,
      }));
      const bitrate = bitrateSince(marks.inboundRateMarks.get(name), snap.bytesReceived, now);
      marks.inboundRateMarks.set(name, { bytes: snap.bytesReceived, atMs: now });
      const kind = playing.find((p) => p.name === name)?.kind;
      if (kind === undefined) continue;
      const video = kind === 'video';
      const mse = this.usesMse(catalogTrack(name)?.packaging);
      // MSE decodes inside the media element, so its frame counts come from there.
      const quality = video && mse ? this.mediaSource?.getPlaybackQuality?.() ?? null : undefined;
      const counts = this.decodeCounts;
      const framesDecoded = !video ? undefined : quality !== undefined
        ? counts.since('mseFrames', quality?.totalFrames) : counts.since('framesDecoded', stats.framesDecoded);
      const framesPerSecond = framesPerSecondSince(marks.decodedFrameMarks.get(name), framesDecoded, now);
      if (framesDecoded != null) marks.decodedFrameMarks.set(name, { frames: framesDecoded, atMs: now });
      sets.push(inboundMediaSet({
        session: n,
        name,
        kind,
        mse,
        codec: catalogTrack(name)?.codec ?? (video ? stats.currentVideoCodec : stats.currentAudioCodec),
        bitrate,
        objectsReceived: snap.objectsReceived,
        framesDecoded,
        framesDropped: quality !== undefined
          ? counts.since('mseDropped', quality?.droppedFrames) : counts.since('framesDropped', stats.framesDropped),
        keyFramesDecoded: counts.since('keyFramesDecoded', stats.keyFramesDecoded),
        framesPerSecond,
        jitter: measures.jitter.seconds(name),
        width: stats.currentResolution?.width,
        height: stats.currentResolution?.height,
        decodeQueue: this.commandDispatcher?.decodeQueue(kind),
        renderInterval: video ? measures.renderIntervals.snapshot(name) : undefined,
      }, now));
    }

    const ms = this.mediaSource;
    const mseVideoAheadMs = ms && 'getBufferAheadMsByKind' in ms
      ? (ms as { getBufferAheadMsByKind: () => { video: number | null } }).getBufferAheadMsByKind().video : null;
    // LOC video waits in the renderer's queue instead.
    const videoAheadMs = mseVideoAheadMs ?? this.commandDispatcher?.videoQueuedAheadMs ?? null;
    const videoTrack = this.currentVideoTrack !== undefined ? catalogTrack(this.currentVideoTrack) : undefined;
    sets.push(metricSet('playback', setLabel('playback', 1), now, {
      trackIds: playing.filter((p) => this.inboundTracks.sessionSnapshot(p.name)).map((p) => setLabel('inbound-track', n, p.name)),
      renderGroup: videoTrack?.renderGroup,
      state: this.state === 'loading' ? 'startup'
        : this.state === 'playing' ? (stats.ongoingStallMs > 0 ? 'stalled' : 'playing')
        : this.state === 'paused' || this.state === 'ended' ? this.state : undefined,
      startupTime: stats.timeToFirstFrameMs !== null ? stats.timeToFirstFrameMs / 1000 : undefined,
      bufferLevel: videoAheadMs !== null ? videoAheadMs / 1000 : undefined,
      targetLatency: stats.targetLatencyMs > 0 ? stats.targetLatencyMs / 1000 : undefined,
      liveLatency: this.reportedLiveLatency(),
      stallCount: stats.stallCount,
      totalStallTime: stats.stallTimeMs / 1000,
      pauseCount: stats.timeToFirstFrameMs !== null ? stats.pauseCount : undefined,
      totalPauseTime: stats.timeToFirstFrameMs !== null ? stats.totalPauseDurationMs / 1000 : undefined,
      switchCount: stats.qualitySwitchCount,
    }));
    if (environmentIntervalMs !== null && measures.environment) {
      sets.push(measures.environment.sample(setLabel('environment', 1), now));
    }
    return withTransport();
  }

  /** The host's live latency in seconds; undefined when unmeasured or when the hook throws. */
  private reportedLiveLatency(): number | undefined {
    const read = this.config.analyticsLiveLatencyMs;
    if (!read) return undefined;
    try {
      const latencyMs = read();
      return latencyMs != null && Number.isFinite(latencyMs) ? latencyMs / 1000 : undefined;
    } catch (err) {
      this.log.debug('Analytics: analyticsLiveLatencyMs threw: %s', err instanceof Error ? err.message : String(err));
      return undefined;
    }
  }

  /** Readiness: today's first-catalog block, run once with the converged state. */
  /** Announce the catalog. A throwing listener is logged: it must not skip the media subscribe that follows. */
  private emitCatalogReceived(catalog: CatalogState): void {
    try {
      this.emitter.emitIsolated('catalog_received', { type: 'catalog_received', catalog });
    } catch (err) {
      this.log.warn('catalog_received listener threw: %s', err instanceof Error ? err.message : String(err));
    }
  }

  private onCatalogBootstrapReady(catalogState: CatalogState): void {
    if (this._destroyed || this.isTerminalState() || this.catalogReceived) return;
    const conn = this.connection;
    const gen = this.bootstrapGeneration;
    this.catalogReceived = true;
    this._catalogState = catalogState;
    this._stats.recordCatalogReceived();
    this.watchdog.fulfill('catalog_received');
    this.watchdog.expect('first_media_object', 20_000);
    this.emitCatalogReceived(catalogState);
    if (this._destroyed || this.isTerminalState() || this.connection !== conn || this.bootstrapGeneration !== gen) return;
    this.log.info('Catalog received (bootstrap): %d tracks', catalogState.tracks.length);
    this.maybeStartAnalytics(catalogState);
    if (this.pipelinesCreated) {
      // Pipelines already exist: media was subscribed from knownTracks, or
      // is re-subscribed here after a migration.
      const previousController = this.qualityController;
      this.qualityController = new QualityController({
        autoQuality: this.config.autoQuality!,
        startLevel: this.config.startLevel!,
        ...(this.config.capLevelToResolution ? { capLevelToResolution: this.config.capLevelToResolution } : {}),
        ...(this.config.initialProgram !== undefined ? { initialProgram: this.config.initialProgram } : {}),
        ...(this.config.preferredLanguage !== undefined ? { preferredLanguage: this.config.preferredLanguage } : {}),
        qualitySwitchCooldownMs: this.config.qualitySwitchCooldownMs!,
        clock: this.clock,
      });
      const selected = this.selectCatalogTracks(catalogState);
      this.validateKnownTracks(catalogState);
      this.alignControllerWithPlayingTracks(previousController);
      this.resumeMigratedMedia(selected);
    } else {
      this.subscribeToMediaTracks(catalogState).catch((err: unknown) => {
        if (this.connection !== conn || this.bootstrapGeneration !== gen) return;
        const msg = err instanceof Error ? err.message : String(err);
        this.log.error('subscribeToMediaTracks failed: %s', msg);
        this.failCatalogPlayback(createPlayerError(
          'fatal', 'player', PlayerErrorCode.LOAD_FAILED,
          `Media subscription failed: ${msg}`,
          err instanceof Error ? { cause: err } : {},
        ));
      });
    }
  }

  /**
   * Begin the staged catalog recovery. The candidate runs the FULL bootstrap
   * (its own joining fetch) on a fresh subscription; the active catalog and
   * media subscriptions are untouched throughout. Candidate readiness adopts
   * atomically — the swap behaves like an ordinary `catalog_updated`, with NO
   * second `catalog_received` and NO media churn (a removed-active-track
   * limitation documented in the plan). Any candidate terminal outcome —
   * including its own fallback ladder bottoming out — is FINAL: discard,
   * degraded diagnostic, never a second candidate.
   */
  /** Deferred terminal record for the LEGACY (coordinator-less) catalog
   *  subscription — the DECISION (recovery / fatal-no-base / quiet end) is
   *  made only at drain completion, honoring the terminal-drain barrier: a
   *  base may still arrive during the drain. Generation-stamped so a stale
   *  record can never affect a later legacy subscription (cleared at
   *  migration commit and destroy). */
  private legacyCatalogTerminal: { gen: number; reqId: bigint | null; reason: PublishDoneReason } | null = null;

  /** Dispatch a completed catalog terminal drain against the CURRENT catalog
   *  machinery: coordinator mode finalizes the deferred DONE (and retires the
   *  route for an ended feed); legacy mode retires the route and THEN applies
   *  the deferred status policy (retriable → staged recovery). */
  private deliverCatalogDrained(): void {
    const coord = this.catalogBootstrapCoord;
    if (coord) {
      coord.onSubscriptionDrained();
      if (coord.feedEnded) this.retireCatalogAliasRoute();
      return;
    }
    const t = this.legacyCatalogTerminal;
    this.legacyCatalogTerminal = null;
    this.retireCatalogAliasRoute();
    if (!t || t.gen !== this.bootstrapGeneration) return;
    if (!this.catalogReceived) {
      // Ended OR retriable and still no base after the whole drain window:
      // nothing further can arrive.
      this.failCatalogPlayback(createPlayerError(
        'fatal', 'player', PlayerErrorCode.LOAD_FAILED,
        'catalog track ended before a catalog was received',
      ));
      return;
    }
    if (t.reason === 'retriable' && this.connection) {
      this.beginCatalogRecovery(this.connection);
    }
  }

  /**
   * Cancel + retire a bootstrap/candidate FETCH: FETCH_CANCEL on the wire,
   * quarantine the request id (late headers/streams tombstone, never park
   * unowned), and tombstone its already-known streams. The ONE path for
   * supersession, rung transitions, and candidate teardown.
   */
  private retireBootstrapFetch(conn: MoqtConnection, reqId: bigint, opts?: { attempt?: number; extraStreams?: Iterable<bigint> }): void {
    if (this.catalogFillRequests.delete(reqId)) {
      void conn.cancelFill(reqId).catch(() => { /* gone */ });
    } else {
      void this.fetchCancelOn(conn, reqId).catch(() => { /* gone */ });
    }
    this.quarantineFetchRequest(reqId);
    for (const [sid, entry] of this.bootstrapFetchStreams) {
      // Attempt-scoped: retiring attempt A must never sweep streams that a
      // NEWER attempt B (started while A's rejection was still settling)
      // already owns on the same connection.
      if (entry.conn === conn && (opts?.attempt === undefined || entry.attempt === opts.attempt)) {
        this.bootstrapFetchStreams.delete(sid);
        this.droppedFetchStreams.add(sid);
      }
    }
    if (opts?.extraStreams) {
      for (const sid of opts.extraStreams) this.droppedFetchStreams.add(sid);
    }
  }

  /** Retire the live catalog alias route: a drained terminal subscription
   *  must not keep applying late objects through the global alias match.
   *  Post-drain traffic on the alias parks in the ordinary pre-SUBSCRIBE_OK
   *  buffer and belongs to whichever request next binds it. */
  private retireCatalogAliasRoute(): void {
    this.catalogTrackAlias = null;
  }

  private beginCatalogRecovery(conn: MoqtConnection): void {
    if (this._destroyed || this.isTerminalState() || this.connection !== conn) return;
    if (this.recoveryAttempted || this.catalogRecovery !== null) {
      // Recovery declined: the feed is over for good — retire the route so a
      // late post-drain object cannot keep mutating the frozen catalog.
      this.retireCatalogAliasRoute();
      this.emitError(createPlayerError(
        'degraded', 'catalog', PlayerErrorCode.CATALOG_DELTA_ERROR,
        'catalog feed ended (retriable) and recovery was already attempted — updates stopped',
      ));
      return;
    }
    this.recoveryAttempted = true;
    const gen = this.bootstrapGeneration;
    // Role-aware ownership: pre-adoption this coordinator lives in the
    // catalogRecovery slot; ADOPTION moves it into the main slot, after which
    // its callbacks keep working (deltas, DONE, further recovery requests) —
    // ownership follows the coordinator, not the transaction slot.
    const ownedAsCandidate = (): boolean =>
      gen === this.bootstrapGeneration && this.connection === conn && this.catalogRecovery?.coord === coord;
    const ownedAsMain = (): boolean =>
      gen === this.bootstrapGeneration && this.connection === conn && this.catalogBootstrapCoord === coord;
    const live = (): boolean => ownedAsCandidate() || ownedAsMain();
    const nsBytes = encodeNamespace(this.config.namespace, this.enc);
    const nameBytes = this.enc.encode(catalogTrackName());
    const manager = new CatalogManager(namespaceDisplay(this.config.namespace));
    let pendingAttempt: number | null = null;

    const failCandidate = (reason: string): void => {
      if (!ownedAsCandidate()) return; // post-adoption failures follow main-role paths
      this.failCatalogRecovery(reason);
    };

    const coord = new CatalogBootstrap({
      applyAt: (loc, payload, opts) => manager.processCatalogObjectAt(loc, payload, opts),
      resetManager: () => manager.reset(),
      currentState: () => manager.currentState,
      issueJoiningFetch: (attempt) => {
        pendingAttempt = attempt;
        if (this.usesCatalogFill(conn)) {
          void Promise.resolve().then(() => {
            if (!live()) return;
            const subReqId = ownedAsCandidate() ? this.catalogRecovery!.reqId : this.catalogRequestId;
            if (subReqId == null) { coord.onFetchError(attempt, 'refused'); return; }
            this.catalogFillRequests.add(subReqId);
            coord.onFetchOk(attempt, { group: 0n, object: 0n }, false);
            if (ownedAsCandidate()) {
              this.catalogRecovery!.fetch = { reqId: subReqId, attempt };
              this.claimParkedRecoveryFill(this.catalogRecovery!, subReqId, attempt);
            } else if (ownedAsMain()) {
              this.registerBootstrapFetch(conn, subReqId, attempt, this.bootstrapGeneration);
            }
          });
          return;
        }
        void (async () => {
          let myFetchReqId: bigint | null = null;
          try {
            const subReqId = ownedAsCandidate() ? this.catalogRecovery!.reqId : this.catalogRequestId;
            if (!live() || subReqId == null) throw new Error('no candidate subscription');
            await conn.joiningFetch(this.counted(conn, 'fetch', undefined, {
              joiningFetchType: 'relative',
              joiningRequestId: subReqId,
              joiningStart: 0n,
              groupOrder: varint(0x1n),
              onRequestId: (id: bigint) => {
                if (!live() || pendingAttempt !== attempt) throw new Error('catalog fetch attempt retired');
                myFetchReqId = id;
                if (ownedAsCandidate()) {
                  this.catalogRecovery!.fetch = { reqId: id, attempt };
                } else if (ownedAsMain()) {
                  this.registerBootstrapFetch(conn, id, attempt, this.bootstrapGeneration);
                }
              },
            } as never));
          } catch {
            if (!live()) return;
            // RETIRE only THIS call's allocation (request id + this attempt's
            // streams) — a rejection settling late must never cancel a newer
            // ladder attempt's request or sweep its streams.
            if (myFetchReqId !== null) {
              if (ownedAsCandidate()) {
                const r = this.catalogRecovery!;
                const mine: bigint[] = [];
                for (const [sid, a] of r.fetchStreams) {
                  if (a === attempt) { mine.push(sid); r.fetchStreams.delete(sid); }
                }
                this.retireBootstrapFetch(conn, myFetchReqId, { attempt, extraStreams: mine });
                if (r.fetch?.reqId === myFetchReqId) r.fetch = null;
              } else {
                this.retireBootstrapFetch(conn, myFetchReqId, { attempt });
                if (this.bootstrapFetch?.reqId === myFetchReqId && this.bootstrapFetch.conn === conn) {
                  this.bootstrapFetch = null;
                }
              }
            }
            coord.onFetchError(attempt, 'refused');
          }
        })();
      },
      issueStandaloneFetch: (range, attempt) => {
        pendingAttempt = attempt;
        void (async () => {
          let myFetchReqId: bigint | null = null;
          try {
            if (!live()) return;
            await conn.fetch(nsBytes, nameBytes, this.counted(conn, 'fetch', undefined, {
              // RAW bigints — see the main coordinator's issueStandaloneFetch.
              startGroup: range.startGroup, startObject: range.startObject,
              endGroup: range.endGroupWholeOf, endObject: 0n,
              groupOrder: varint(0x1n),
              onRequestId: (id: bigint) => {
                if (!live() || pendingAttempt !== attempt) throw new Error('catalog fetch attempt retired');
                myFetchReqId = id;
                if (ownedAsCandidate()) {
                  this.catalogRecovery!.fetch = { reqId: id, attempt };
                } else if (ownedAsMain()) {
                  this.registerBootstrapFetch(conn, id, attempt, this.bootstrapGeneration);
                }
              },
            } as never));
          } catch {
            if (!live()) return;
            // RETIRE only THIS call's allocation (request id + this attempt's
            // streams) — a rejection settling late must never cancel a newer
            // ladder attempt's request or sweep its streams.
            if (myFetchReqId !== null) {
              if (ownedAsCandidate()) {
                const r = this.catalogRecovery!;
                const mine: bigint[] = [];
                for (const [sid, a] of r.fetchStreams) {
                  if (a === attempt) { mine.push(sid); r.fetchStreams.delete(sid); }
                }
                this.retireBootstrapFetch(conn, myFetchReqId, { attempt, extraStreams: mine });
                if (r.fetch?.reqId === myFetchReqId) r.fetch = null;
              } else {
                this.retireBootstrapFetch(conn, myFetchReqId, { attempt });
                if (this.bootstrapFetch?.reqId === myFetchReqId && this.bootstrapFetch.conn === conn) {
                  this.bootstrapFetch = null;
                }
              }
            }
            coord.onFetchError(attempt, 'refused');
          }
        })();
      },
      cancelFetch: () => {
        pendingAttempt = null;
        if (ownedAsCandidate()) {
          const r = this.catalogRecovery!;
          if (r.fetch) {
            const cancelled = r.fetch;
            r.fetch = null;
            const mine: bigint[] = [];
            for (const [sid, a] of r.fetchStreams) {
              if (a === cancelled.attempt) { mine.push(sid); r.fetchStreams.delete(sid); }
            }
            this.retireBootstrapFetch(conn, cancelled.reqId, { attempt: cancelled.attempt, extraStreams: mine });
          }
          return;
        }
        const fetch = this.bootstrapFetch;
        if (fetch?.conn === conn) {
          this.bootstrapFetch = null;
          this.retireBootstrapFetch(conn, fetch.reqId, { attempt: fetch.attempt });
        }
      },
      onReady: (state) => {
        if (!ownedAsCandidate()) return;
        // Adoption barrier: ready AND alias bound AND readiness SETTLED
        // (onReadySettled) — the retained suffix is examined before adoption
        // so a malformed entry aborts the transaction, never the adopted
        // state. The joining fetch can complete while the subscription is
        // still Pending, so the alias half of the barrier matters too.
        this.catalogRecovery!.readyState = state;
      },
      onReadySettled: () => {
        if (ownedAsCandidate()) this.maybeAdoptCatalogRecovery();
      },
      onUpdated: (state) => {
        if (ownedAsCandidate()) {
          // Pre-adoption candidate updates (replayed parked objects after the
          // held readiness) refresh the pending snapshot — the ACTIVE catalog
          // is never mutated by a candidate.
          const r = this.catalogRecovery!;
          if (r.readyState !== null) r.readyState = state;
          return;
        }
        if (!ownedAsMain()) return;
        this.applyCatalogUpdate(state);
      },
      requestLegacyResubscribe: () => {
        if (ownedAsCandidate()) failCandidate('fallback ladder exhausted');
        // Post-adoption this is unreachable by construction (the adopted
        // coordinator is in steady state); nothing to do as main.
      },
      onFatal: (reason) => {
        if (ownedAsCandidate()) { failCandidate(reason); return; }
        if (!ownedAsMain()) return;
        this.failCatalogPlayback(createPlayerError(
          'fatal', 'catalog', PlayerErrorCode.CATALOG_PARSE_ERROR,
          `catalog failed after recovery adoption: ${reason}`,
        ));
      },
      onDegraded: (reason) => {
        // PRE-ADOPTION, a degraded candidate is a FAILED transaction — the
        // active snapshot must stay untouched and the candidate dies, rather
        // than surfacing a degradation against state the player never adopted.
        if (ownedAsCandidate()) { failCandidate(`candidate update rejected: ${reason}`); return; }
        if (!ownedAsMain()) return;
        this.emitError(createPlayerError(
          'degraded', 'catalog', PlayerErrorCode.CATALOG_DELTA_ERROR,
          `catalog update rejected: ${reason}`,
        ));
      },
      requestStagedRecovery: () => {
        if (ownedAsCandidate()) { failCandidate('candidate feed ended again'); return; }
        if (!ownedAsMain()) return;
        // The ADOPTED catalog's feed ended retriably again — one recovery per
        // generation: this reports degraded (documented limit, no recursion).
        this.beginCatalogRecovery(conn);
      },
      log: (msg, ...args) => this.log.debug(msg, ...args),
    }, {
      draft: (conn.draftVersion ?? this.config.draftVersion ?? 16) as 14 | 16 | 18 | 22,
      // Legacy catalog mode (the explicit 'subscribe' compatibility option):
      // the candidate is a fresh AbsoluteStart subscribe — subscription-only
      // retrieval, ready on the first acceptable base; NEVER a Joining FETCH.
      startMode: this.resolvedCatalogMode(conn) === 'subscribe' ? 'legacy' : 'joining',
      strict: this.strictCatalogMode(),
    });

    this.catalogRecovery = {
      coord, manager, conn, gen, reqId: null, alias: null, fetch: null,
      fetchStreams: new Map(),
      retiredAlias: this.catalogTrackAlias,
      parked: [], parkedBytes: 0, parkedEvents: new Map(),
      readyState: null, replaying: false,
    };
    // RETIRE the old catalog alias route: its subscription is dead (retriable
    // DONE + completed drain), so nothing may mutate the preserved active
    // catalog through it. In-window reuse parks via `retiredAlias` above; any
    // later traffic on the alias parks in the ordinary pre-SUBSCRIBE_OK
    // buffer and is attributed to whichever request next binds it — the
    // adapter freed the alias at drain completion, so post-drain data belongs
    // to the next generation (request/generation ownership, no wall-clock
    // exclusion).
    this.retireCatalogAliasRoute();

    void (async () => {
      let allocatedId: bigint | null = null;
      try {
        const candidateFilter = this.resolvedCatalogMode(conn) === 'subscribe'
          ? { type: 'AbsoluteStart' as const, startGroup: varint(0n), startObject: varint(0n) }
          : { type: 'LargestObject' as const };
        const reqId = await conn.subscribe(nsBytes, nameBytes, this.counted(conn, 'subscribe', nameBytes, {
          subscriptionFilter: candidateFilter,
          ...(candidateFilter.type === 'LargestObject' && this.usesCatalogFill(conn) ? { fill: CATALOG_FILL } : {}),
          onRequestId: (id: bigint) => {
            const r = this.catalogRecovery;
            if (!ownedAsCandidate() || !r || this._destroyed || this.isTerminalState()) {
              throw new Error('Catalog recovery retired before emission');
            }
            allocatedId = id;
            r.reqId = id;
            this.pendingAliasBinds.add(id);
          },
          terminalDelivery: 'drain',
          onDrained: (id: bigint) => {
            const matches = ownedAsCandidate()
              ? this.catalogRecovery!.reqId === id
              : (ownedAsMain() && this.catalogRequestId === id);
            if (!matches) return;
            coord.onSubscriptionDrained();
            if (ownedAsMain() && coord.feedEnded) this.retireCatalogAliasRoute();
          },
        } as never));
        const r = this.catalogRecovery;
        if (!ownedAsCandidate() || !r) {
          if (allocatedId === null && !ownedAsMain()) {
            void this.unsubscribeOn(conn, BigInt(reqId)).catch(() => { /* best effort */ });
          }
          return;
        }
        if (r.reqId === null) {
          r.reqId = BigInt(reqId); // callback-less adapter fallback
          this.pendingAliasBinds.add(BigInt(reqId));
        }
        coord.start();
      } catch (err) {
        failCandidate(err instanceof Error ? err.message : String(err));
      }
    })();
  }

  /** Abort the staged-recovery candidate; the active catalog stays untouched. */
  private failCatalogRecovery(reason: string): void {
    if (!this.retireCatalogRecovery()) return;
    this.emitError(createPlayerError(
      'degraded', 'catalog', PlayerErrorCode.CATALOG_DELTA_ERROR,
      `catalog recovery failed (${reason}) — active catalog retained, updates stopped`,
    ));
  }

  /** Retire candidate-owned requests without publishing a second diagnostic. */
  private retireCatalogRecovery(): boolean {
    const recovery = this.catalogRecovery;
    if (!recovery) return false;
    this.catalogRecovery = null;
    recovery.coord.abort();
    // The candidate's SUBSCRIBE ownership settles like any other failed
    // request: entries it owned exclusively drop; an entry ALSO owned by a
    // concurrent media request survives for that owner.
    if (recovery.reqId !== null) {
      this.settleParkedOwnership(recovery.reqId, null, recovery.conn);
    }
    // The candidate's FETCH ownership is retired EXPLICITLY — the
    // coordinator's cancelFetch callback is inert once the slot is cleared.
    if (recovery.fetch) {
      this.retireBootstrapFetch(recovery.conn, recovery.fetch.reqId,
        { attempt: recovery.fetch.attempt, extraStreams: recovery.fetchStreams.keys() });
    } else {
      for (const sid of recovery.fetchStreams.keys()) this.droppedFetchStreams.add(sid);
    }
    if (recovery.reqId !== null) {
      void this.unsubscribeOn(recovery.conn, recovery.reqId).catch(() => { /* best effort */ });
    }
    return true;
  }

  /**
   * The full four-axis budget (objects / bytes / aliases / lifecycle) for the
   * ACTIVE catalog transaction on `conn` — the MAIN bootstrap pre-OK or the
   * staged-recovery candidate — computed over BOTH stores (retired-alias
   * parking and transaction-owned generic parking). Entries owned only by
   * unrelated media requests never charge it. True when no transaction.
   */
  private catalogParkingWithinBounds(conn: MoqtConnection): boolean {
    const txnReqId = this.activeCatalogTransactionReqId(conn);
    if (txnReqId === null) return true;
    let objects = 0;
    let bytes = 0;
    const aliases = new Set<bigint>();
    const r = this.catalogRecovery;
    if (r && r.conn === conn) {
      objects += r.parked.length;
      bytes += r.parkedBytes;
      if (r.parked.length > 0 && r.retiredAlias !== null) aliases.add(r.retiredAlias);
    }
    for (const [alias, bucket] of this.pendingObjectsByAlias) {
      let inBucket = false;
      for (const e of bucket) {
        if (e.sourceConnection !== conn || !e.owners?.includes(txnReqId)) continue;
        inBucket = true;
        objects += 1;
        bytes += e.obj.kind === 'data' ? e.obj.payload.byteLength : 0;
      }
      if (inBucket) aliases.add(alias);
    }
    // Lifecycle: the unified count (parkedEvents + transaction-owned records).
    const events = this.catalogOwnedStreamEventCount(conn);
    return objects <= MoqtPlayer.MAX_RECOVERY_PARKED_OBJECTS
      && bytes <= MoqtPlayer.MAX_RECOVERY_PARKED_BYTES
      && aliases.size <= MoqtPlayer.MAX_RECOVERY_PARKED_ALIASES
      && events <= MoqtPlayer.MAX_RECOVERY_PARKED_EVENTS;
  }

  /**
   * The ONE settlement operation for a pending subscribe, used by responses
   * (SUBSCRIBE_OK → `boundAlias`; REQUEST_ERROR → null), send-failure
   * rollback, cancellation, and candidate failure:
   * - the request stops being a plausible owner (removed from the bind set
   *   and from every parked entry's owner set);
   * - the BOUND bucket keeps only entries the resolving request actually
   *   owns — a request must never inherit data parked for someone else;
   * - entries left ownerless are dropped (no future request inherits them);
   * - lifecycle records whose stream no longer has any parked object go too.
   */
  private settleParkedOwnership(reqId: bigint, boundAlias: bigint | null, conn: MoqtConnection): void {
    this.pendingAliasBinds.delete(reqId);
    for (const [alias, bucket] of this.pendingObjectsByAlias) {
      let changed = false;
      const bound = boundAlias !== null && alias === boundAlias;
      const kept = bucket.filter((e) => {
        if (e.sourceConnection !== conn || e.owners === undefined) return true;
        if (bound) {
          // Only entries this request OWNS ride the imminent replay.
          if (e.owners.includes(reqId)) return true;
          changed = true;
          return false;
        }
        const idx = e.owners.indexOf(reqId);
        if (idx === -1) return true;
        e.owners.splice(idx, 1);
        changed = true;
        return e.owners.length > 0;   // ownerless → dropped
      });
      if (!changed) continue;
      if (kept.length > 0) this.pendingObjectsByAlias.set(alias, kept);
      else this.pendingObjectsByAlias.delete(alias);
    }
    // Lifecycle evidence lives only as long as some parked object references
    // its stream.
    const perConn = this.pendingStreamEvents.get(conn);
    if (perConn) {
      for (const streamId of perConn.keys()) {
        let referenced = false;
        for (const bucket of this.pendingObjectsByAlias.values()) {
          if (bucket.some((e) => e.streamId === streamId && e.sourceConnection === conn)) { referenced = true; break; }
        }
        if (!referenced) perConn.delete(streamId);
      }
      if (perConn.size === 0) this.pendingStreamEvents.delete(conn);
    }
  }

  /** The request id of the ACTIVE catalog transaction on `conn`, if any:
   *  the staged-recovery candidate, or the MAIN bootstrap catalog subscribe
   *  while it is still awaiting SUBSCRIBE_OK (its pre-alias evidence is just
   *  as fail-closed as a candidate's). */
  private activeCatalogTransactionReqId(conn: MoqtConnection): bigint | null {
    const r = this.catalogRecovery;
    if (r && r.conn === conn && r.reqId !== null) return r.reqId;
    // EVERY unanswered catalog SUBSCRIBE is a live transaction — the
    // coordinator modes AND the coordinator-less legacy retrieval (explicit
    // 'subscribe' mode) and the rung-2 AbsoluteStart resubscribe alike.
    if (conn === this.connection
        && this.catalogRequestId !== null && this.catalogTrackAlias === null) {
      return this.catalogRequestId;
    }
    return null;
  }

  /** Whether an entry parked RIGHT NOW on `conn` would be owned by the
   *  active catalog transaction — i.e. that transaction's subscribe is still
   *  awaiting its SUBSCRIBE_OK (owner snapshots copy the bind set). */
  private wouldBeCatalogTransactionOwned(conn: MoqtConnection): boolean {
    if (conn !== this.connection) return false;
    const txnReqId = this.activeCatalogTransactionReqId(conn);
    return txnReqId !== null && this.pendingAliasBinds.has(txnReqId);
  }

  /** Whether `streamId` (on `conn`) carries a parked object owned by the
   *  active catalog transaction (main bootstrap pre-OK, or candidate). */
  private streamOwnedByCatalogTransaction(conn: MoqtConnection, streamId: bigint): boolean {
    const txnReqId = this.activeCatalogTransactionReqId(conn);
    if (txnReqId === null) return false;
    return this.streamOwnedByCandidateId(conn, streamId, txnReqId);
  }

  /** ONE transaction-wide lifecycle count: retired-alias parkedEvents AND
   *  transaction-owned generic records — split stores share the limit. */
  private catalogOwnedStreamEventCount(conn: MoqtConnection): number {
    let n = 0;
    const r = this.catalogRecovery;
    if (r && r.conn === conn) n += r.parkedEvents.size;
    const perConn = this.pendingStreamEvents.get(conn);
    if (perConn) {
      for (const streamId of perConn.keys()) {
        if (this.streamOwnedByCatalogTransaction(conn, streamId)) n += 1;
      }
    }
    return n;
  }

  /** Evict the oldest lifecycle record NOT owned by an active catalog
   *  transaction. Returns false when everything retained is transaction
   *  evidence. */
  private evictOldestUnownedStreamEvent(): boolean {
    for (const [conn, perConn] of this.pendingStreamEvents) {
      for (const streamId of perConn.keys()) {
        if (this.streamOwnedByCatalogTransaction(conn, streamId)) continue;
        perConn.delete(streamId);
        if (perConn.size === 0) this.pendingStreamEvents.delete(conn);
        return true;
      }
    }
    return false;
  }

  private streamOwnedByCandidateId(conn: MoqtConnection, streamId: bigint, candidateReqId: bigint): boolean {
    for (const bucket of this.pendingObjectsByAlias.values()) {
      if (bucket.some((e) => e.streamId === streamId && e.sourceConnection === conn
          && e.owners?.includes(candidateReqId) === true)) {
        return true;
      }
    }
    return false;
  }

  /** Adoption barrier: candidate readiness AND a bound alias (SUBSCRIBE_OK). */
  private maybeAdoptCatalogRecovery(): void {
    const recovery = this.catalogRecovery;
    if (!recovery || recovery.readyState === null || recovery.alias === null) return;
    if (this._destroyed || this.isTerminalState() || recovery.gen !== this.bootstrapGeneration
        || recovery.conn !== this.connection) return;
    if (recovery.replaying) return; // hold until the parked replay is fully examined
    this.adoptCatalogRecovery(recovery.readyState);
  }

  /**
   * Pre-alias parking overflow while catalog machinery is live on `conn`:
   * fail closed. A candidate is aborted (active catalog preserved); the main
   * coordinator fails its attempt into the fallback ladder. Never a silent
   * drop that could bless an incomplete delta chain.
   */
  private onCatalogParkingOverflow(conn: MoqtConnection): void {
    const r = this.catalogRecovery;
    if (r && r.conn === conn) {
      this.failCatalogRecovery('pre-alias parking overflow');
      return;
    }
    const coord = this.catalogBootstrapCoord;
    if (coord && this.connection === conn) {
      if (coord.phase === 'fallback-legacy') {
        // FINAL rung, pre-ready: no further fallback exists — a truncated
        // catalog is never accepted. CLEANUP BEFORE PUBLICATION: the
        // terminating identity is captured and retired first, so a throwing
        // application error listener/filter (invoked synchronously by the
        // coordinator's fatal below, preserving the listener exception
        // contract) can never leave the terminal request or its parking
        // ownership live.
        this.terminateCatalogRetrieval(conn, this.catalogRequestId, null);
        coord.onParkingOverflow();   // → fatal → onFatal surfaces the error
        return;
      }
      coord.onParkingOverflow();
      return;
    }
    // LEGACY retrieval (no coordinator — explicit 'subscribe' mode):
    // a pre-ready overflow is terminal. A dropped pre-alias object could be a
    // load-bearing delta — accepting a truncated catalog is worse than
    // failing loudly.
    if (this.connection === conn && this.catalogRequestId !== null && !this.catalogReceived) {
      this.terminateCatalogRetrieval(conn, this.catalogRequestId,
        'catalog pre-alias parking overflow during legacy retrieval — a truncated catalog cannot be accepted');
    }
  }

  /**
   * TERMINAL end of the catalog retrieval identified by `terminatingReqId`:
   * settle that request's ownership (dropping transaction-owned parked
   * objects and lifecycle evidence), retire the route, forget the deferred
   * legacy terminal, and unsubscribe exactly once. All CLEANUP runs before
   * any publication, and the slot is nulled ONLY while it still holds the
   * terminating request — re-entrant application code that installed a newer
   * request is never disturbed. `fatalReason` surfaces LOAD_FAILED last,
   * when the caller has not already surfaced one.
   */
  private terminateCatalogRetrieval(conn: MoqtConnection, terminatingReqId: bigint | null, fatalReason: string | null): void {
    if (terminatingReqId !== null && this.catalogRequestId === terminatingReqId) {
      this.catalogRequestId = null;
      this.retireCatalogAliasRoute();
      this.legacyCatalogTerminal = null;
    }
    if (terminatingReqId !== null) {
      this.settleParkedOwnership(terminatingReqId, null, conn);
      void this.unsubscribeOn(conn, terminatingReqId).catch(() => { /* best effort */ });
    }
    if (fatalReason !== null) {
      this.failCatalogPlayback(createPlayerError(
        'fatal', 'player', PlayerErrorCode.LOAD_FAILED, fatalReason,
      ));
    }
  }

  /** Commit a catalog failure before invoking filters or application listeners. */
  private failCatalogPlayback(error: PlayerError): void {
    if (this._destroyed || this.isTerminalState()) return;
    const from = this.applyState(PlayerState.ERROR);
    this.playbackIntent = false;
    this.stopTicking();
    this.watchdog.destroy();
    let failed = false;
    let cause: unknown;
    const attempt = (run: () => void): void => {
      try { run(); }
      catch (err) { if (!failed) { failed = true; cause = err; } }
    };
    this.pendingGoaway = null;
    if (this.currentMigration) {
      this.currentMigration.terminated = true;
      if (!this.currentMigration.committed) attempt(() => this.abortMigration(this.currentMigration!));
    }
    const conn = this.connection;
    const requestId = this.catalogRequestId;
    if (conn) {
      this.catalogQuarantinedConns.add(conn);
      if (this.catalogTrackAlias !== null) this.quarantinedCatalogAliases.set(conn, this.catalogTrackAlias);
    }
    attempt(() => this.retireCatalogRecovery());
    attempt(() => this.cancelCatalogBootstrap());
    if (conn) {
      attempt(() => this.terminateCatalogRetrieval(conn, requestId, null));
      for (const id of new Set([...this.activeSubscriptions.keys(), ...this.pendingMediaSubs.keys()])) {
        attempt(() => this.retireMediaSubscription(id, conn));
        attempt(() => { void this.unsubscribeOn(conn, id).catch(() => { /* best effort */ }); });
      }
    }
    attempt(() => this.mediaSource?.setPlaybackIntent?.(false));
    attempt(() => this.commandDispatcher?.flush());
    attempt(() => this._stats.cancelStall());

    // Both publications are attempted, even if a listener throws. State comes
    // first so a re-entrant destroy cannot publish ENDED before this ERROR.
    attempt(() => this.announceState(from, PlayerState.ERROR));
    attempt(() => this.emitError(error));
    if (failed) throw cause;
  }

  /** Atomic adoption: the candidate becomes the active catalog machinery. */
  private adoptCatalogRecovery(state: CatalogState): void {
    const recovery = this.catalogRecovery;
    if (!recovery || this._destroyed || this.isTerminalState() || recovery.gen !== this.bootstrapGeneration
        || recovery.conn !== this.connection) return;
    this.catalogRecovery = null;
    // Retire the OLD catalog machinery (its subscription already ended).
    this.catalogBootstrapCoord?.abort();
    this.catalogBootstrapCoord = recovery.coord;
    this.catalogManager = recovery.manager;
    this.catalogRequestId = recovery.reqId;
    // A candidate whose feed already ENDED (drained while awaiting the
    // SUBSCRIBE_OK barrier) is adopted for its CONTENT — the dead alias must
    // not become routable again.
    this.catalogTrackAlias = recovery.coord.feedEnded ? null : recovery.alias;
    // Migrate any live bootstrap fetch-stream tagging.
    for (const [sid, attempt] of recovery.fetchStreams) {
      this.bootstrapFetchStreams.set(sid, { attempt, conn: recovery.conn });
    }
    if (recovery.fetch) {
      this.bootstrapFetch = { conn: recovery.conn, reqId: recovery.fetch.reqId, attempt: recovery.fetch.attempt, gen: this.bootstrapGeneration };
    }
    // Adoption is an ordinary catalog update: no second catalog_received, and
    // media moves only off a rung the catalog removed.
    this.applyCatalogUpdate(state);
  }

  /**
   * Normalize a PUBLISH_DONE status code per draft (the 0x5/0x6 meanings are
   * swapped between 16 and 18, and draft-14's MALFORMED_TRACK is 0x7, not
   * 0x12). Total: unknown/future codes degrade to 'retriable' + diagnostic —
   * never silently fatal.
   */
  private normalizePublishDoneStatus(code: bigint): PublishDoneReason {
    // NEGOTIATED draft: the status tables differ per draft, and the session's
    // actual draft can diverge from configuration under auto-negotiation.
    const draft = this.connection?.draftVersion ?? this.config.draftVersion ?? 16;
    if (code === 0x2n) return 'ended';                            // TRACK_ENDED
    if (code === 0x3n && !isDraft22(draft)) return 'ended';            // SUBSCRIPTION_ENDED (gone in draft 22)
    if (code === 0x4n) return 'going-away';                       // GOING_AWAY
    if (code === 0x1n) return 'fatal-track';                      // UNAUTHORIZED
    if (draft === 14 && code === 0x7n) return 'fatal-track';      // d14 MALFORMED_TRACK
    if (draft !== 14 && code === 0x12n) return 'fatal-track';     // d16+ MALFORMED_TRACK
    // INTERNAL_ERROR(0x0), EXPIRED/TOO_FAR_BEHIND (0x5/0x6, either draft
    // orientation), UPDATE_FAILED(0x8), d18/22 EXCESSIVE_LOAD(0x9), unknown.
    if (code !== 0x0n && code !== 0x5n && code !== 0x6n && code !== 0x8n && code !== 0x9n) {
      this.log.warn('Unknown PUBLISH_DONE status 0x%s: treated as an internal error', code.toString(16));
    }
    return 'retriable';
  }

  private cleanupCatalogFetch(reqId: bigint): void {
    const pending = this.pendingCatalogFetches.get(reqId);
    if (pending) {
      clearTimeout(pending.timeout);
      this.pendingCatalogFetches.delete(reqId);
    }
    for (const [streamId, mapped] of this.catalogFetchStreams) {
      if (mapped === reqId) this.catalogFetchStreams.delete(streamId);
    }
  }

  /**
   * Resolve / reject a pending fetchCatalog by request ID with a
   * parsed CatalogState (or an error). Used by the onObject + REQUEST_ERROR
   * code paths to dispatch FETCH responses to the right caller.
   */
  private settleCatalogFetch(
    reqId: bigint,
    result: { ok: true; state: CatalogState } | { ok: false; error: Error },
  ): void {
    const pending = this.pendingCatalogFetches.get(reqId);
    if (!pending) return;
    this.cleanupCatalogFetch(reqId);
    if (pending.cancelOnSettle && this.connection) this.fetchCancelOn(this.connection, reqId).catch(() => { /* already done */ });
    if (result.ok) pending.resolve(result.state);
    else pending.reject(result.error);
  }

  /**
   * Subscribe to a namespace prefix for dynamic track discovery.
   *
   * Sends SUBSCRIBE_NAMESPACE on a new bidirectional stream. NAMESPACE
   * and NAMESPACE_DONE messages are emitted as player events.
   *
   * §6.1: "The subscriber sends SUBSCRIBE_NAMESPACE on a new
   * bidirectional stream [...] the publisher MUST send a single
   * REQUEST_OK or REQUEST_ERROR as the first message."
   *
   * @param namespacePrefix Namespace prefix string (e.g., "live/broadcast").
   * @returns The request ID for cancellation.
   *
   * @see draft-ietf-moq-transport-16 §6.1
   * @see draft-ietf-moq-transport-16 §9.25
   */
  async subscribeNamespace(namespacePrefix: string): Promise<bigint> {
    if (!this.connection) throw new Error('Player not loaded');

    const nsBytes = encodeNamespace(namespacePrefix, this.enc);
    const reqId = await this.connection.subscribeNamespace(nsBytes);
    return BigInt(reqId);
  }

  /**
   * Cancel an active namespace subscription.
   *
   * Closes the namespace discovery stream with FIN.
   *
   * @param requestId The request ID returned by subscribeNamespace().
   *
   * @see draft-ietf-moq-transport-16 §6.1
   */
  async cancelNamespace(requestId: bigint): Promise<void> {
    if (!this.connection) throw new Error('Player not loaded');
    await this.connection.cancelNamespace(varint(requestId));
  }

  /**
   * Query the status of a track without subscribing.
   *
   * Returns a promise that resolves when REQUEST_OK arrives (with
   * the track's parameters) or rejects when REQUEST_ERROR arrives.
   *
   * §9.19: "TRACK_STATUS [...] enables a potential subscriber to query
   * the current status of a track without creating a subscription or
   * receiving objects."
   *
   * @param trackName Track name to query.
   * @returns Track status parameters from the publisher.
   *
   * @see draft-ietf-moq-transport-16 §9.19 (TRACK_STATUS)
   */
  async queryTrackStatus(trackName: string, timeoutMs?: number): Promise<TrackStatusResult> {
    if (!this.connection) throw new Error('Player not loaded');

    const nsBytes = encodeNamespace(this.config.namespace, this.enc);
    const nameBytes = this.enc.encode(trackName);

    const conn = this.connection;

    // ONE settlement promise for the whole operation, created and returned
    // without awaiting the send. The send runs detached, so an early
    // REQUEST_OK / REQUEST_ERROR / GOAWAY settles a promise the caller already
    // holds — rather than rejecting an internal promise nobody is observing
    // yet, which escapes as an unhandled rejection.
    let settleResolve!: (result: TrackStatusResult) => void;
    let settleReject!: (error: Error) => void;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const promise = new Promise<TrackStatusResult>((resolve, reject) => {
      settleResolve = (result) => { if (timer) clearTimeout(timer); resolve(result); };
      settleReject = (err) => { if (timer) clearTimeout(timer); reject(err); };
    });
    const waiter = { resolve: settleResolve, reject: settleReject };
    // Remove only OUR entry. Request IDs are per-session, so a replacement
    // connection can legitimately register the same number; deleting by ID
    // alone would drop a successor's waiter and leave its query pending.
    const dropIfMine = (requestId: bigint): void => {
      if (this.pendingTrackStatuses.get(requestId) === waiter) {
        this.pendingTrackStatuses.delete(requestId);
      }
    };
    const abandoned = (): Error => new Error('TRACK_STATUS abandoned: its session was replaced');
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        for (const [id, w] of this.pendingTrackStatuses) {
          if (w === waiter) this.pendingTrackStatuses.delete(id);
        }
        settleReject(new Error(`TRACK_STATUS for "${trackName}" unanswered after ${timeoutMs}ms`));
      }, timeoutMs);
    }

    void (async () => {
      let registered: bigint | null = null;
      try {
        // Register ownership BEFORE the request reaches the peer: a response or
        // a GOAWAY on this very request stream can be handled before the send's
        // own continuation runs.
        await conn.trackStatus(nsBytes, nameBytes, this.counted(conn, 'track-status', undefined, {
          onRequestId: (requestId) => {
            // Teardown or a replacement between this call and the allocation
            // means this query has no owner; throwing here rolls the request
            // back before any bytes go out.
            if (this._destroyed || conn !== this.connection) throw abandoned();
            registered = requestId;
            this.pendingTrackStatuses.set(requestId, waiter);
          },
        }));
      } catch (err) {
        // The send failed, so no response can arrive — drop the waiter and
        // settle the caller's promise rather than leaving it pending.
        if (registered !== null) dropIfMine(registered);
        settleReject(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      if (registered !== null && conn !== this.connection) {
        dropIfMine(registered);
        settleReject(abandoned());
      }
    })();

    return promise;
  }

  /**
   * Tick playback pipelines — drain buffers, evaluate gaps, emit commands.
   *
   * Driven by the 16ms interval and, via pumpDrain(), by object arrivals.
   * A re-entrant call returns without work.
   * Exposed publicly for testing and manual control.
   *
   * @see draft-ietf-moq-loc-01 §4.2 (decode order)
   */
  tick(): void {
    if (this.tickInProgress) return;
    this.tickInProgress = true;
    this.lastTickUs = this.clock.now();
    try {
      this.runTick();
    } finally {
      this.tickInProgress = false;
    }
  }

  /** Per-object socket-to-engine spans, newest first. Empty on a transport
   *  that does not stamp. */
  get deliveryBreakdown(): ReadonlyArray<
    { transferMs: number; assemblyMs: number; decodeMs: number; bytes: number }> {
    return this.deliverySpans;
  }

  /** Empty Normal media objects skipped under compat `empty-objects`. */
  get emptyMediaObjectsSkipped(): number {
    return this._emptyMediaObjects;
  }

  /** Video objects dropped as stale before MSE, with the latest drop's group and floor. */
  get staleVideoDrops(): { readonly count: number; readonly group: bigint | null; readonly floor: bigint | null } {
    return this._staleVideoDrops;
  }

  /** Media objects that arrived as datagrams, per media type. */
  get datagramObjects(): { readonly audio: number; readonly video: number } {
    return { ...this._datagramObjects };
  }

  /** Lost audio datagrams recovered by FETCH; null unless Smooth has seen one. */
  get audioRepairStats(): AudioRepairStats | null {
    return this.audioRepair?.stats ?? null;
  }

  /** In Smooth, track audio datagrams so a lost one can be fetched before its playout. */
  private noteAudioDatagram(alias: bigint, group: bigint, object: bigint): void {
    if (this.config.latencyMode !== 'smooth') return;
    this.audioRepair ??= new AudioRepair({
      deadlineMs: Math.min(AudioRepair.DEFAULT_DEADLINE_MS, (this.config.smoothFloorMs ?? SMOOTH_FLOOR_MS) / 2),
      fetch: (range) => {
        const track = this.activeTrackName('audio');
        return track === undefined ? Promise.reject(new Error('no audio track')) : this.fetch(track, range);
      },
      cancel: (requestId) => { this.fetchCancel(requestId).catch(() => { /* session gone */ }); },
      onGiveUp: () => this.log.warn('Audio repair paused: FETCH is failing for recent audio'),
    });
    if (alias !== this.audioRepairAlias) {
      this.audioRepairAlias = alias;
      this.audioRepair.reset();
    }
    this.audioPipeline?.setMinGapTimeoutUs(this.audioRepair.stats.active ? this.audioRepair.holdMs * 1000 : 0);
    this.audioRepair.note(group, object);
  }

  /**
   * Early stale-group drop on the MSE paths (video only): groups older than the
   * one before what MSE has committed are replay. The immediately previous
   * group's tail legitimately races the next group's head across concurrent
   * subgroup streams; the assembler's reorder window places it. Audio is one
   * group per object; no group floor applies.
   */
  private isStaleVideoGroup(mediaType: string, trackName: string, groupId: bigint): boolean {
    if (mediaType !== 'video' || !this.mediaSource || !('getCommittedGroupFloor' in this.mediaSource)) return false;
    const floor = (this.mediaSource as { getCommittedGroupFloor: (mt: string, tn: string) => bigint | undefined })
      .getCommittedGroupFloor(mediaType, trackName);
    if (floor === undefined || groupId + 1n >= floor) return false;
    this._staleVideoDrops = { count: this._staleVideoDrops.count + 1, group: groupId, floor };
    return true;
  }

  /** compat `empty-objects`: an empty Normal object on a media track never
   *  reaches a decoder; the first is logged, all are counted. */
  private skipEmptyMediaObject(mediaType: 'video' | 'audio', obj: MoqtObject): boolean {
    if (obj.kind !== 'data' || obj.payload.byteLength > 0) return false;
    if (!this.config.compat?.includes('empty-objects')) return false;
    this._emptyMediaObjects++;
    if (this._emptyMediaObjects === 1) {
      this.log.warn('Empty Normal %s object (group=%s object=%s) skipped; further ones counted only '
        + '(compat empty-objects)', mediaType, String(obj.groupId), String(obj.objectId));
    }
    return true;
  }

  /** compat `request-credit`: say once per session that the relay granted no
   *  request credit and requests are going out uncapped. */
  private noteUncappedRequestCredit(conn: MoqtConnection): void {
    if (!conn.session?.uncappedRequestCredit?.active) return;
    this.log.warn('Relay granted no request credit (SERVER_SETUP without MAX_REQUEST_ID); '
      + 'requests go uncapped until it sends one (compat request-credit)');
  }

  private recordDeliverySpans(obj: MoqtObjectData): void {
    const { socketFirstMs, socketStartMs, socketLastMs, assemblyBusyMs } = obj;
    if (socketFirstMs === undefined || socketLastMs === undefined) return;
    if (socketStartMs !== undefined) {
      this.bandwidthEstimator?.recordBurst(
        obj.payload?.byteLength ?? 0, socketLastMs - socketStartMs, this.clock.now(), Number(obj.objectId) === 0,
      );
    }
    const assemblyMs = assemblyBusyMs ?? 0;
    this.deliverySpans.unshift({
      // Socket span less read-loop work.
      transferMs: Math.max(0, socketLastMs - socketFirstMs - assemblyMs),
      assemblyMs,
      decodeMs: Math.max(0, performance.now() - socketLastMs),
      bytes: obj.payload?.byteLength ?? 0,
    });
    if (this.deliverySpans.length > MoqtPlayer.DELIVERY_SPAN_SAMPLES) {
      this.deliverySpans.length = MoqtPlayer.DELIVERY_SPAN_SAMPLES;
    }
  }

  /** Run a tick from the arrival path when one is due. Chrome clamps timers to
   *  1 Hz in a hidden, inaudible tab; arrivals are not throttled. */
  private pumpDrain(): void {
    if (this.tickInProgress) return;
    if (this.clock.now() - this.lastTickUs < TICK_INTERVAL_US) return;
    this.tick();
  }

  private runTick(): void {
    // Clear the per-tick sync reset guard. If both pipelines skip_forward
    // in the same tick, only the first (audio) resets the sync controller.
    this.syncResetThisTick = false;

    // Audio ticks first: its first sample establishes the sync reference
    // (LOC §2.3.1.1 CaptureTimestamp). Video needs this reference to compute
    // render times — without it, all frames render at clock.now() in a burst.
    this.audioPipeline?.tick();
    this.videoPipeline?.tick();
    if (this.switchAwaitsTail && !this.oldTrackOwesTail()) this.completePendingVideoSwitch();

    this.moveOffRemovedVideoTrack();
    // Proactive quality adaptation: if estimated bandwidth is below
    // 1.5× the current track's bitrate, downshift before stalls occur.
    this.checkBandwidthAdaptation();

    // Media liveness: reconcile monitored tracks with the live subscription
    // map (a handful of entries — cheap at tick rate, and immune to drift
    // across subscribe/unsubscribe/switch paths), then evaluate starvation.
    this.syncAndCheckLiveness();
  }

  /** Throttle for sync_skew diagnostic events (~1/s). */
  private lastSkewEmitMs = 0;

  private static readonly ABR_LIVE_UPSHIFT_WAIT_US = 5_000_000;
  private static readonly REMOVED_TRACK_RETRY_US = 2_000_000;
  private nextRemovedTrackMoveUs = 0;
  private static readonly ABR_UPSHIFT_WAIT_MAX_US = 120_000_000;
  /** A downshift this soon after an ABR upshift fails the upshift. */
  private static readonly ABR_UPSHIFT_TRIAL_US = 30_000_000;
  /** A stall this soon after an ABR upshift fails it: a rung the device cannot keep up with can take that long to stall. */
  private static readonly ABR_UPSHIFT_STALL_TRIAL_US = 120_000_000;
  /** MSE: a rung whose dropped share of video frames tops this over a window is beyond the device's decoder. */
  private static readonly DECODE_DROP_SHARE = 0.05;
  private static readonly DECODE_WINDOW_US = 5_000_000;
  private static readonly DECODE_MIN_FRAMES = 60;
  /** How long Auto stays below a rung the device could not decode. */
  private static readonly DECODE_CAP_US = 300_000_000;
  /** No new frame presented for this long: the picture is frozen, and frames dropped meanwhile are not judged. */
  private static readonly DECODE_FREEZE_US = 500_000;
  /** Frame counts at the start of the current decode window; null until sampled. */
  private decodeWindow: { atUs: number; total: number; dropped: number; track: string } | null = null;
  /** Presented frames (total − dropped) when that count last changed. */
  private decodeShown: { frames: number; atUs: number } | null = null;
  /** Last MSE stall of any cause: a decode window holding one is not judged. */
  private lastMseStallAnyUs = Number.NEGATIVE_INFINITY;
  /** Auto stays below this bitrate (kbps) until `untilUs`. */
  private decodeCap: { kbps: number; untilUs: number } | null = null;
  /** Timestamp of last ABR downshift — gates upshift for stability. */
  private lastAbrDownshiftUs = 0;
  /** Timestamp of the last ABR upshift still on trial; 0 when none. */
  private lastAbrUpshiftUs = 0;
  /** Live upshift wait; doubles on each failed upshift, resets once an upshift holds 2 min. */
  private liveUpshiftWaitUs = MoqtPlayer.ABR_LIVE_UPSHIFT_WAIT_US;
  /** Live: a link rate under the rung's bitrate this long, with video lag ABR_LINK_SHORT_LAG_US above its floor, steps down. */
  private static readonly ABR_LINK_SHORT_US = 3_000_000;
  private static readonly ABR_LINK_SHORT_LAG_US = 100_000;
  /** Delivery lag of the playing video track: LOC capture times, CMAF media times. */
  private readonly videoDeliveryLag = new DeliveryLagDetector();
  /** Track the lag evidence belongs to. */
  private videoLagTrack: string | null = null;
  /** Since when the link rate has been under the playing rung's bitrate. */
  private linkShort: { track: string; sinceUs: number } | null = null;
  /** When the link was last found behind a rung: within ABR_LINK_LAG_MEMORY_US it corroborates a short link rate. */
  private lastLinkLagUs = Number.NEGATIVE_INFINITY;
  private static readonly ABR_LINK_LAG_MEMORY_US = 30_000_000;
  /** An emergency step-down picks a rung at most this share of the received rate. */
  private static readonly ABR_EMERGENCY_GOODPUT_SHARE = 0.7;
  /** MSE: a gap this short just ahead of the playhead is a switch's, not starvation. */
  private static readonly MSE_SHORT_HOLE_SEC = 2;

  /** Emergency step-down target: the highest lower rung the received rate carries, at least one rung down. */
  private emergencyDownTarget(): CatalogTrack | null {
    const qc = this.qualityController;
    if (!qc) return null;
    const goodputKbps = (this.bandwidthEstimator?.getEstimateKbps() ?? 0) * MoqtPlayer.ABR_EMERGENCY_GOODPUT_SHARE;
    return qc.peekVideoQualityAtMost(goodputKbps > 0 ? goodputKbps : Number.POSITIVE_INFINITY, this.undecodableVideoTracks);
  }

  /** MSE: the playhead sits in a short gap between buffered ranges. */
  private mediaBufferedPastShortHole(source: { readonly mediaElement: unknown }): boolean {
    const element = source.mediaElement as { readonly currentTime?: unknown; readonly buffered?: TimeRanges } | null;
    try {
      const ct = element?.currentTime;
      const buffered = element?.buffered;
      if (typeof ct !== 'number' || !Number.isFinite(ct) || !buffered) return false;
      let previousEnd: number | null = null;
      for (let i = 0; i < buffered.length; i++) {
        const start = buffered.start(i);
        if (start > ct) {
          return previousEnd !== null && start > previousEnd && start - previousEnd <= MoqtPlayer.MSE_SHORT_HOLE_SEC
            && buffered.end(i) > start;
        }
        previousEnd = buffered.end(i);
      }
    } catch { /* A detached element shows no coverage. */ }
    return false;
  }
  /** Timestamp (µs) of last MSE stall — gates live CMAF upshift. */
  private lastMseStallUs = 0;
  /** Timestamp (µs) of last video stall — gates LOC upshift. */
  private lastLocStallUs = 0;
  /** Timestamp (µs) of last video decode error — gates LOC upshift. */
  private lastLocDecodeErrorUs = 0;
  /** Timestamp (µs) of last partial_group_abandoned — gates LOC upshift. */
  private lastLocPartialAbandonUs = 0;
  /** Timestamp (µs) of last video queue pressure high — gates LOC upshift. */
  private lastLocQueuePressureUs = 0;
  /** Rendered video frames since last bad event — confirms sustained health. */
  private locHealthyRenderCount = 0;
  private static readonly LOC_MIN_HEALTHY_RENDERS = 5;
  /** Consecutive stalls without a rendered frame — triggers jump-to-live. */
  private consecutiveStallCount = 0;
  /**
   * True while recovering from a skip/jump — gates onFrameRendered from
   * resetting consecutiveStallCount until sustained healthy renders confirm
   * recovery succeeded (Shaka's didJump_ pattern).
   */
  private videoRecoveryActive = false;
  private videoRecoveryHealthyRenders = 0;
  private static readonly RECOVERY_HEALTHY_THRESHOLD = 3;
  /** Pending skip-forward for a detected stall; cleared when a frame renders. */
  private stallParkTimer: ReturnType<typeof setTimeout> | null = null;
  /** How long a detected stall waits for delivery to resume before skipping
   *  to the next keyframe. */
  private static readonly STALL_PARK_MS = 1_500;
  private static readonly RAISE_HOLD_GRACE_MS = 500;
  private static readonly ABR_UPSHIFT_STABILITY_US = 15_000_000; // 15s

  /** Healthy time required before an upshift: fixed on VOD, backed off on live. */
  private abrUpshiftWaitUs(live: boolean, now: number): number {
    if (!live) return MoqtPlayer.ABR_UPSHIFT_STABILITY_US;
    if (this.lastAbrUpshiftUs > 0 && now - this.lastAbrUpshiftUs >= MoqtPlayer.ABR_UPSHIFT_WAIT_MAX_US) {
      this.liveUpshiftWaitUs = MoqtPlayer.ABR_LIVE_UPSHIFT_WAIT_US;
    }
    return this.liveUpshiftWaitUs;
  }

  /**
   * MSE: whether the playing rung dropped more than its share of frames over the last window.
   * A hidden page, a frozen picture and a window holding a stall are not judged.
   */
  private decodeOverloaded(now: number, track: string | undefined): boolean {
    const q = this.mediaSource?.getPlaybackQuality?.();
    if (!q || !track || this.documentHidden()) {
      this.decodeWindow = null;
      this.decodeShown = null;
      return false;
    }
    const shown = q.totalFrames - q.droppedFrames;
    if (!this.decodeShown || shown !== this.decodeShown.frames) {
      this.decodeShown = { frames: shown, atUs: now };
    } else if (now - this.decodeShown.atUs >= MoqtPlayer.DECODE_FREEZE_US) {
      this.decodeWindow = null;
      return false;
    }
    const w = this.decodeWindow;
    if (!w || w.track !== track || q.totalFrames < w.total || this.lastMseStallAnyUs >= w.atUs) {
      this.decodeWindow = { atUs: now, total: q.totalFrames, dropped: q.droppedFrames, track };
      return false;
    }
    if (now - w.atUs < MoqtPlayer.DECODE_WINDOW_US) return false;
    const frames = q.totalFrames - w.total;
    const dropped = q.droppedFrames - w.dropped;
    this.decodeWindow = { atUs: now, total: q.totalFrames, dropped: q.droppedFrames, track };
    return frames >= MoqtPlayer.DECODE_MIN_FRAMES && dropped / frames > MoqtPlayer.DECODE_DROP_SHARE;
  }

  private noteAbrDownshift(now: number, stall = false): void {
    this.lastAbrDownshiftUs = now;
    const trialUs = stall ? MoqtPlayer.ABR_UPSHIFT_STALL_TRIAL_US : MoqtPlayer.ABR_UPSHIFT_TRIAL_US;
    if (this.lastAbrUpshiftUs > 0 && now - this.lastAbrUpshiftUs < trialUs) {
      this.liveUpshiftWaitUs = Math.min(this.liveUpshiftWaitUs * 2, MoqtPlayer.ABR_UPSHIFT_WAIT_MAX_US);
    }
    this.lastAbrUpshiftUs = 0;
  }

  private isMseDeliveryHealthy(now: number, windowUs: number): boolean {
    return now - Math.max(this.lastMseStallUs, this.lastAbrDownshiftUs) >= windowUs;
  }

  private isLocDeliveryHealthy(window: number): boolean {
    const now = this.clock.now();
    const lastBadEvent = Math.max(
      this.lastLocStallUs,
      this.lastLocDecodeErrorUs,
      this.lastLocPartialAbandonUs,
      this.lastLocQueuePressureUs,
      this.lastAbrDownshiftUs,
    );
    if (now - lastBadEvent < window) return false;
    if (this.videoRecoveryActive) return false;
    if (this.locHealthyRenderCount < MoqtPlayer.LOC_MIN_HEALTHY_RENDERS) return false;
    return true;
  }

  private recordVideoLag(track: string, captureUs: number, arrivalUs: number): void {
    if (track !== this.videoLagTrack) {
      this.videoDeliveryLag.reset();
      this.videoLagTrack = track;
    }
    this.videoDeliveryLag.record(captureUs, arrivalUs);
  }

  private resetVideoLag(): void {
    this.videoDeliveryLag.reset();
    this.videoLagTrack = null;
  }

  /**
   * Live: why the link falls behind the playing rung, or null. Video lag
   * standing above its floor and still rising, or a link rate under the
   * rung's bitrate while video starts to lag or lagged within the last 30 s.
   */
  private linkShortReason(now: number, linkKbps: number): string | null {
    const track = this.bufferAbrController?.currentTrack;
    if (!track) return null;
    if (linkKbps > 0 && linkKbps < track.bitrateKbps) {
      if (this.linkShort?.track !== track.name) this.linkShort = { track: track.name, sinceUs: now };
    } else {
      this.linkShort = null;
    }
    // Evidence of another track, such as the rung a switch just left, does not count.
    const lag = this.videoLagTrack === track.name ? this.videoDeliveryLag : null;
    const excessUs = lag?.excessLagUs(now) ?? 0;
    if (lag?.isCongested(now)) {
      this.lastLinkLagUs = now;
      return `video ${Math.round(excessUs / 1000)} ms late and rising`;
    }
    // A rung the link cannot drain leaves a flat backlog: a recent lag stands in for a rise.
    const lagging = excessUs > MoqtPlayer.ABR_LINK_SHORT_LAG_US
      || now - this.lastLinkLagUs < MoqtPlayer.ABR_LINK_LAG_MEMORY_US;
    if (this.linkShort && now - this.linkShort.sinceUs >= MoqtPlayer.ABR_LINK_SHORT_US && lagging) {
      this.lastLinkLagUs = now;
      return `link ${Math.round(linkKbps)} kbps under ${Math.round(track.bitrateKbps)} kbps`;
    }
    return null;
  }

  private checkBandwidthAdaptation(): void {
    if (!this.bufferAbrController || !this.qualityController) return;
    // Don't trigger ABR while a switch is in flight — give the current
    // switch time to deliver data before deciding to switch again.
    if (this.pendingVideoSwitch || this.switchInProgress || this.videoSwitchStarting) return;
    if (this.connection === this.drainingConn) return;

    const now = this.clock.now();
    const live = this.qualityController.currentVideoTrack?.isLive === true;
    const upshiftWaitUs = this.abrUpshiftWaitUs(live, now);
    const arrivalKbps = this.bandwidthEstimator?.getEstimateKbps() ?? 0;
    const linkKbps = live ? (this.bandwidthEstimator?.getBurstKbps(now) ?? 0) : 0;
    // On live the arrival rate is the publisher's pace; the link rate shows the headroom.
    const bandwidthKbps = Math.max(arrivalKbps, linkKbps);
    let effectiveBufferUs: number;
    let shortReason: string | null = null;

    if (this.decodeCap && now >= this.decodeCap.untilUs) this.decodeCap = null;
    const playing = this.qualityController.currentVideoTrack;
    if (!this.videoPipeline && this.decodeOverloaded(now, playing?.name)) {
      const lower = this.qualityController.peekLowerVideoQuality(false);
      if (lower && playing?.bitrate) {
        this.decodeCap = { kbps: playing.bitrate / 1000, untilUs: now + MoqtPlayer.DECODE_CAP_US };
        this.noteAbrDownshift(now, true);
        this.log.warn('Over %d%% of %s frames dropped → downshift to %s; Auto stays below %s for %d min',
          MoqtPlayer.DECODE_DROP_SHARE * 100, playing.name, lower.name, playing.name, MoqtPlayer.DECODE_CAP_US / 60_000_000);
        this.selectVideoTrack(lower.name, 'bandwidth', 'downshift').catch((err) => {
          this.log.warn('Decode downshift to "%s" failed: %s', lower.name, err);
        });
        return;
      }
    }

    if (this.videoPipeline) {
      // LOC path: health gates all upshift decisions. When unhealthy,
      // cap to hold zone regardless of buffer depth — prevents upshift
      // after stalls, decode errors, or partial group abandonment.
      const bufferedGroups = this.videoPipeline.bufferedGroupCount;
      const healthy = this.isLocDeliveryHealthy(upshiftWaitUs);
      shortReason = live ? this.linkShortReason(now, linkKbps) : null;
      if (shortReason) {
        effectiveBufferUs = 0;
      } else if (!healthy) {
        effectiveBufferUs = this.bufferAbrController.lowThresholdUs;
      } else if (bufferedGroups === 0) {
        effectiveBufferUs = this.bufferAbrController.highThresholdUs;
      } else {
        effectiveBufferUs = bufferedGroups * this.estimatedGopDurationUs;
      }
    } else if (this.mediaSource?.getBufferAheadUs) {
      // CMAF path: read buffer depth from MSE.
      // MSE buffers are naturally thin on fast networks — data arrives
      // and is consumed almost simultaneously, keeping buffered.end near
      // currentTime. A thin buffer with high bandwidth is healthy (data
      // arrives on demand), not starving. Only report low buffer when
      // bandwidth can't sustain the current track.
      const bufferUs = this.mediaSource.getBufferAheadUs();
      shortReason = live ? this.linkShortReason(now, linkKbps) : null;
      const currentBitrateKbps = this.bufferAbrController.currentTrack?.bitrateKbps ?? 0;
      if (shortReason) {
        effectiveBufferUs = 0;
      } else if (bufferUs === null) {
        return; // no trustworthy signal yet — hold
      } else if (bufferUs === 0 && this.mediaBufferedPastShortHole(this.mediaSource)) {
        // A switch's gap ahead of the playhead: thin, not empty; a lower rung would not fill it.
        effectiveBufferUs = this.bufferAbrController.lowThresholdUs;
      } else if (bufferUs === 0) {
        // Truly empty — always report emergency, don't let stale
        // bandwidth estimates suppress the downshift.
        effectiveBufferUs = 0;
      } else if (bufferUs < this.bufferAbrController.lowThresholdUs
        && !(bandwidthKbps > currentBitrateKbps * 1.5)) {
        // Live with no link rate yet: arrival alone is the publisher's pace, not a slow link.
        // An empty buffer or a stall still downshifts.
        if (live && linkKbps === 0) return;
        effectiveBufferUs = bufferUs;
      } else if (live && this.isMseDeliveryHealthy(now, upshiftWaitUs)) {
        // Live holds a sub-second cushion: health and link rate gate the upshift, not depth.
        effectiveBufferUs = this.bufferAbrController.highThresholdUs;
      } else {
        effectiveBufferUs = Math.max(bufferUs, this.bufferAbrController.lowThresholdUs);
      }
    } else {
      effectiveBufferUs = this.bufferAbrController.lowThresholdUs;
    }

    let decision = this.bufferAbrController.evaluate({
      bufferDepthUs: effectiveBufferUs,
      bandwidthEstimateKbps: bandwidthKbps,
    });
    // Live without link-rate samples: arrival is the publisher's pace, so the headroom is
    // unknown. Try one rung up on trial, once the previous upshift has had its trial.
    let probing = false;
    if (decision.action === 'hold' && live && linkKbps === 0 && !shortReason
      && now - this.lastAbrUpshiftUs >= MoqtPlayer.ABR_UPSHIFT_TRIAL_US) {
      const probe = this.bufferAbrController.evaluate({
        bufferDepthUs: effectiveBufferUs,
        bandwidthEstimateKbps: Number.POSITIVE_INFINITY,
      });
      if (probe.action === 'upshift') {
        decision = probe;
        probing = true;
      }
    }

    if (decision.action === 'hold') return;

    // Block upshift after any downshift — prevents oscillation
    // where a lower-bitrate stream inflates the throughput estimate.
    if (decision.action === 'upshift' && now - this.lastAbrDownshiftUs < upshiftWaitUs) return;

    const isDown = decision.action === 'downshift';
    const isEmergency = isDown && effectiveBufferUs < this.bufferAbrController.lowThresholdUs;
    // Non-mutating peek — state only changes on commit.
    const newTrack = isDown
      ? (isEmergency ? this.emergencyDownTarget() : this.qualityController.peekLowerVideoQuality(false))
      : this.qualityController.peekHigherVideoQuality();
    if (!isDown && newTrack && this.decodeCap && (newTrack.bitrate ?? 0) / 1000 >= this.decodeCap.kbps) return;

    if (newTrack) {
      if (isDown) this.noteAbrDownshift(now);
      const verb = isDown ? 'downshift' : 'upshift';
      this.log.warn('Buffer %.1fs, BW %.0fkbps (arrival %.0fkbps) → %s to %s%s',
        effectiveBufferUs / 1_000_000, bandwidthKbps, arrivalKbps, verb, newTrack.name,
        shortReason ? ` (${shortReason})` : probing ? ' (no link rate: probing)' : '');
      // No stats or controller mutation here — deferred to completePendingVideoSwitch.
      this.selectVideoTrack(newTrack.name, 'bandwidth', isDown ? 'downshift' : 'upshift')
        .catch((err) => {
          this.log.warn('ABR %s to "%s" failed: %s', verb, newTrack.name, err);
        });
    }
  }

  /**
   * Tear down everything — unsubscribe, close adapter, release resources.
   *
   * @see draft-ietf-moq-transport-16 §3.6 (Session Termination)
   */
  async destroy(): Promise<void> {
    if (this._destroyed) return;
    this._destroyed = true;
    this.log.info('destroy()');
    // Withdraw playback intent first: a late arrival must not start playback
    // on a player that is going away.
    this.playbackIntent = false;
    this.mediaSource?.setPlaybackIntent?.(false);
    // Cancel any in-flight migration: a deferred candidate connect()/subscribe()
    // must NOT resurrect this destroyed player by becoming this.connection. The
    // in-flight transaction sees _destroyed at its next validation and rolls back;
    // detaching + closing the candidate here stops its callbacks and unblocks it.
    this.pendingGoaway = null; // never act on a queued GOAWAY after destruction
    this.endBridge();
    // Started before the teardown below: the final reports read what it clears.
    const finals = this.connection ? this.finishAnalyticsSession(this.connection, true) : Promise.resolve();
    this.stopAnalytics();
    for (const conn of [...this.sessionTracks.keys()]) this.endSessionTrack(conn);
    this.stopReportMeasures();
    if (this.reconnect?.timer) clearTimeout(this.reconnect.timer);
    this.reconnect = null;
    this.clearGoawayRetry();
    this.follower.destroy();
    this.clearStallPark();
    this.clearRaiseHold();
    if (this.currentMigration) {
      const txn = this.currentMigration;
      this.currentMigration = null;
      txn.aborted = true;
      txn.committed = true;
      txn.events.length = 0;
      this.detachConnectionCallbacks(txn.conn);
      // A committed candidate is the current session: its final reports go first.
      if (txn.conn === this.connection) await finals;
      try { await txn.conn.close(); } catch { /* candidate transport already gone */ }
    }
    this._stats.recordPlayStop();
    this._stats.recordResume();
    this.stopTicking();
    // Liveness: quiet destroy — cancel any in-flight restart ladder (it must
    // never emit MEDIA_STARVED for an intentional teardown) and disarm.
    for (const restart of this.livenessRestarts.values()) restart.cancelled = true;
    for (const retry of this.publishDoneRetries.values()) {
      if (retry.timer !== null) clearTimeout(retry.timer);
    }
    this.publishDoneRetries.clear();
    this.refusedTracks.clear();
    this.livenessMonitor?.clear();
    this.subgroupStreams.clear();
    this.pendingMediaSubs.clear();
    this.activeFetches.clear();
    this.fetchStreamAliases.clear();
    this.fetchStreamRequestIds.clear();
    this.pendingFetchStreams.clear();
    this.catalogFillRequests.clear();
    this.refusedFetchRequests.clear();
    this.quarantinedFetchRequests.clear();
    this.droppedFetchStreams.clear();
    this.pendingAliasBinds.clear();
    this.pendingObjectsByAlias.clear();
    this.pendingResetOrdinal = 0;
    this.pendingStreamEvents.clear();
    // Clear make-before-break switch state
    this.clearVideoSwitchTimers();
    if (this.pendingAudioSwitch) clearTimeout(this.pendingAudioSwitch.noDataTimer);
    this.pendingVideoSwitch = null;
    this.pendingAudioSwitch = null;
    this.pendingProgramSwitch = null;
    this.videoSwitchStarting = false;
    this.switchInProgress = false;
    this.switchStagingBuffer = [];
    this.cmafSwitchStagingBuffer = [];
    if (this.switchStagingTimeout !== null) {
      clearTimeout(this.switchStagingTimeout);
      this.switchStagingTimeout = null;
    }
    // Reject any pending TRACK_STATUS queries
    for (const [, pending] of this.pendingTrackStatuses) {
      pending.reject(new Error('Player destroyed'));
    }
    this.pendingTrackStatuses.clear();
    this.cancelCatalogBootstrap();
    this.catalogRecovery?.coord.abort();
    this.catalogRecovery = null;
    this.bootstrapFetch = null;
    this.bootstrapFetchStreams.clear();
    this.rejectPendingCatalogFetches('Player destroyed');
    for (const [name, pending] of this.pendingInitTrackSubs) {
      pending.reject(new Error(`Player destroyed while awaiting init track "${name}"`));
    }
    this.pendingInitTrackSubs.clear();
    this.announcedNamespaces.clear();
    this.commandDispatcher?.destroy();
    this.commandDispatcher = null;
    this.cmafPendingInit = null;
    this.cmafPreInitDropWarned.clear();
    this.locmafDecoders.clear();
    this.locmafDecoderInit.clear();
    this.locmafHealth.clear();
    this.locmafFrameIds.clear();
    this.locmafDescriptions.clear();
    this.locmafWarned.clear();
    this.locmafBadInit.clear();
    this.cmafInitDeadlineArmed = false;
    this.mseRebuilt = false;
    this.mseRebuildAwaitingFrame = false;
    this.mseAudioDropped = null;
    this.cmafFirstFrameDeadlineStartedAt = undefined;
    this.cmafFirstFrameHiddenAt = undefined;
    this.cmafFirstFrameDeferredTimeoutMs = undefined;
    this.removeVisibilityListener();
    this.cancelResumeWhenVisible();
    for (const trackName of [...this.mediaRefusals.keys()]) this.clearMediaRefusal(trackName);
    this.watchdog.destroy();
    this.cmafAssembler?.destroy();
    this.cmafAssembler = null;
    this.mediaSource?.destroy();
    this.mediaSource = null;
    this.videoPipeline = null;
    this.audioPipeline = null;
    this.syncController = null;
    this.recoveryController = null;
    this.applyLocPlayout = null;
    this.pipelinesCreated = false;
    this.subscriptionManager?.clear();
    this.subscriptionManager = null;
    this.catalogManager = null;
    this.qualityController = null;
    this.bandwidthEstimator = null;
    if (this.connection) {
      if (this._adapterOwned) {
        // Owned adapter: detach our callbacks FIRST so the intentional close's
        // teardown (pending-subscription rejections, stream resets, onClose) is
        // not surfaced back into the player as fatal/degraded connection errors —
        // destroy() is a happy path. Then close (cleans up subscriptions implicitly).
        // close() itself may reject when the underlying transport has already
        // failed or closed — destroy() must still resolve quietly.
        this.detachConnectionCallbacks(this.connection);
        await finals;
        try { await this.connection.close(); } catch { /* transport already failed/closed */ }
      } else {
        // Externally owned: explicitly unsubscribe player's tracks, then detach.
        // Don't close — the caller owns the adapter's lifecycle.
        await finals;
        for (const [requestId] of this.activeSubscriptions) {
          try { await this.unsubscribeOn(this.connection, requestId); } catch { /* ignore */ }
        }
        // Catalog subscription tracked separately
        if (this.catalogRequestId !== null) {
          try { await this.unsubscribeOn(this.connection, this.catalogRequestId); } catch { /* ignore */ }
        }
        this.detachConnectionCallbacks(this.connection);
      }
      this.connection = null;
    }
    this.activeSubscriptions.clear();
    if (this.stateMachine.state !== PlayerState.ENDED) {
      this.transitionState(PlayerState.ENDED);
    }
    this.emitter.removeAllListeners();
  }

  /**
   * Detach all player-installed callbacks from a connection so no further
   * adapter activity is surfaced into this (destroyed/destroying) player.
   * Use delete because exactOptionalPropertyTypes forbids assigning undefined.
   */
  private detachConnectionCallbacks(conn: MoqtConnection): void {
    delete conn.onMessage;
    delete conn.onGoawayNotice;
    delete conn.onObject;
    delete conn.onClose;
    delete conn.onError;
    delete conn.onDataStream;
    delete conn.onStreamClosed;
    delete conn.onDatagram;
    delete conn.onNamespaceMessage;
    delete conn.onQlogEvent;
    delete conn.onSubgroupFin;
    delete conn.onSubscribe;
    delete conn.onSubscribeClosed;
    this.endSessionTrack(conn);
    // Deterministic purge — do not rely on the WeakMap being collected.
    this.subgroupWitness.delete(conn);
  }

  // ─── Subscription hook surface ──────────────────────────

  /**
   * Request a subscription, passing through the beforeSubscribe hook.
   *
   * Returns null if the hook cancels the subscription.
   * Used internally by the player and exposed for hook testing.
   *
   * @see draft-ietf-moq-transport-16 §5.1 (Subscription lifecycle)
   */
  requestSubscribe(
    trackName: string,
    mediaType: 'video' | 'audio',
  ): SubscribeIntent | null {
    const intent: SubscribeIntent = { trackName, mediaType };
    return this.hooks.beforeSubscribe.run(intent);
  }

  // ─── Internal ───────────────────────────────────────────

  /** Whether the player is in a terminal state (no further transitions). */
  private isTerminalState(): boolean {
    const state = this.stateMachine.state;
    return state === PlayerState.ERROR || state === PlayerState.ENDED;
  }

  private transitionState(to: PlayerStateValue): void {
    const from = this.applyState(to);
    this.announceState(from, to);
  }

  /**
   * Apply a state transition WITHOUT announcing it, returning the prior state.
   *
   * Split from the announcement so a caller with more of the transaction to
   * commit (play()/pause(): playback intent, adapter intent, ticking) can finish
   * it BEFORE application listeners run. Throws on an invalid transition, having
   * changed nothing.
   */
  private applyState(to: PlayerStateValue): PlayerStateValue {
    const from = this.stateMachine.state;
    this.stateMachine.transition(to);
    return from;
  }

  /**
   * Announce a completed transition. Listeners run SYNCHRONOUSLY and may
   * re-enter the player (pause/play/destroy) or throw, so this must be the LAST
   * step of any transaction — everything a re-entrant call could contradict, or
   * a throwing listener could strand half-done, is already committed.
   *
   * Announcements are published by a FIFO drain rather than emitted directly.
   * A listener that re-enters the player triggers a nested transition whose
   * event would otherwise be broadcast INSIDE the current one: the listeners
   * that had not yet been called for the outer event would see the nested state
   * first and the outer state second, ending on a state the player has already
   * left. Enqueuing instead means every listener observes the same
   * chronological order, and every listener's last event is the player's
   * current state.
   *
   * A throwing listener may not censor the sequence either: each event goes to
   * EVERY listener (emitIsolated), the drain runs to completion, and the first
   * exception is rethrown afterwards. Otherwise a listener that re-enters the
   * player and then throws would leave the event it just queued stranded until
   * some unrelated future transition, with the listeners after it never having
   * seen the current event at all.
   */
  private announceState(from: PlayerStateValue, to: PlayerStateValue): void {
    this.stateAnnouncements.push({ from, to });
    if (this.announcingState) return; // the in-progress drain will publish it
    this.announcingState = true;
    let error: unknown;
    let failed = false;
    try {
      let next = this.stateAnnouncements.shift();
      while (next !== undefined) {
        try {
          this.emitter.emitIsolated('state_changed',
            { type: 'state_changed', from: next.from, to: next.to });
        } catch (err) {
          // Keep draining: the queue may already hold an event that a
          // re-entrant listener enqueued before it threw.
          if (!failed) { failed = true; error = err; }
        }
        next = this.stateAnnouncements.shift();
      }
    } finally {
      this.announcingState = false;
    }
    if (failed) throw error;
  }

  /**
   * Emit a structured error through the error taxonomy pipeline.
   *
   * 1. Applies config.errorFilter (return null = suppress)
   * 2. Emits structured `error` event
   * 3. Emits legacy `session_error` for backward compatibility
   */
  private emitError(playerError: PlayerError): void {
    // An intentionally destroyed player emits NO error events: teardown noise
    // (close/unsubscribe stragglers landing async during/after destroy()) is not
    // an error. Unintentional failures before destroy() emit normally.
    if (this._destroyed) return;
    const filtered = this.config.errorFilter
      ? this.config.errorFilter(playerError)
      : playerError;
    if (!filtered) return;

    if (filtered.severity === 'fatal') {
      this.log.error('Error [%s/%s] 0x%s: %s', filtered.severity, filtered.source, filtered.code.toString(16), filtered.message);
    } else {
      this.log.warn('Error [%s/%s] 0x%s: %s', filtered.severity, filtered.source, filtered.code.toString(16), filtered.message);
    }

    this.emitter.emit('error', { type: 'error', error: filtered });

    // Backward compat: also fire session_error with an Error wrapping the message
    const legacyError = filtered.cause ?? new Error(filtered.message);
    this.emitter.emit('session_error', { type: 'session_error', error: legacyError });
  }

  /**
   * Classify adapter error severity and map to player error code.
   *
   * Uses `MoqtConnectionError.isFatal` for structured classification (§3.2, §10.4).
   * Falls back to fatal for untyped errors (conservative).
   */
  private classifyMoqtConnectionError(error: Error): { severity: ErrorSeverity; code: PlayerErrorCodeValue; context?: Record<string, unknown> } {
    if (error instanceof MoqtConnectionError) {
      const severity: ErrorSeverity = error.isFatal ? 'fatal' : 'degraded';
      const code = this.connectionErrorSourceToCode(error.errorSource);
      const context: Record<string, unknown> = {};
      if (error.protocolCode !== undefined) context.protocolCode = error.protocolCode;
      if (error.streamId !== undefined) context.streamId = error.streamId;
      return {
        severity,
        code,
        ...(Object.keys(context).length > 0 ? { context } : {}),
      };
    }
    // Untyped error — assume fatal (conservative fallback)
    return { severity: 'fatal', code: PlayerErrorCode.CONTROL_STREAM_LOST };
  }

  /**
   * Map MoqtConnectionError errorSource to PlayerErrorCode.
   *
   * @see draft-ietf-moq-transport-16 §3.2 (control stream)
   * @see draft-ietf-moq-transport-16 §10.3 (datagrams)
   * @see draft-ietf-moq-transport-16 §10.4 (data stream reset)
   */
  private connectionErrorSourceToCode(source: string): PlayerErrorCodeValue {
    switch (source) {
      case 'control': return PlayerErrorCode.CONTROL_STREAM_LOST;
      case 'data': return PlayerErrorCode.DATA_STREAM_RESET;
      case 'datagram': return PlayerErrorCode.DATAGRAM_DECODE_ERROR;
      case 'transport': return PlayerErrorCode.CONNECTION_LOST;
      default: return PlayerErrorCode.CONTROL_STREAM_LOST;
    }
  }

  // wireConnectionCallbacks → extracted to player-wiring.ts

  /**
   * Wire adapter callbacks by constructing handler closures
   * and delegating to wireConnectionCallbacks.
   *
   * @see draft-ietf-moq-transport-16 §3.2 (Control stream)
   * @see draft-ietf-moq-transport-16 §10.2 (Data streams)
   * @see draft-ietf-moq-transport-16 §10.3 (Datagrams)
   * @see draft-ietf-moq-transport-16 §10.4.4 (Fetch streams)
   * @see draft-ietf-moq-transport-16 §6.1 (Namespace discovery)
   */
  private wireConnection(conn: MoqtConnection): void {
    // Diagnostic witness for video group completion. A subgroup carrying
    // END_OF_GROUP completes its group only when the stream FINs, so the
    // terminal disposition is evidence the qlog cannot supply — it defines no
    // stream-terminal event. Kept connection-local so a migration's reused
    // stream IDs cannot collide with the previous connection's entries.
    const subgroupLifecycle = new Map<bigint, {
      groupId: bigint;
      endOfGroup: boolean;
      /**
       * Authoritative for ZERO and EXPLICIT modes from the header; undefined
       * for FIRST_OBJECT until an object supplies it (§10.4.2).
       */
      subgroupId: bigint | undefined;
    }>();
    this.subgroupWitness.set(conn, subgroupLifecycle);

    /**
     * One preformatted record per video subgroup terminal.
     *
     * Video only: LOC audio commonly uses one stream per group, so emitting
     * for every track would approach one line per audio packet and bury the
     * video boundary this exists to show. One record per video subgroup
     * terminal — MOQT does not require one subgroup per group, so this is not
     * a promise of one line per GOP. Emitted at info so an info-level capture
     * retains it, and self-contained so it needs no cross-artifact
     * correlation.
     */
    const emitSubgroupLifecycle = (
      entry: { groupId: bigint; endOfGroup: boolean },
      streamId: bigint,
      subgroupId: bigint | undefined,
      terminal: Record<string, unknown>,
    ): void => {
      // Serializing the record costs a JSON per video subgroup terminal, so
      // skip it entirely when nothing would receive the line.
      if (!this.infoLoggingEnabled) return;
      try {
        this.log.info(`[subgroup_lifecycle:v1] ${JSON.stringify({
          stream_id: streamId.toString(),
          group_id: entry.groupId.toString(),
          // Null rather than wrong: a FIRST_OBJECT subgroup id is unknown until
          // its first object is decoded, which may never happen on a reset.
          ...(subgroupId !== undefined
            ? { subgroup_id: subgroupId.toString() }
            : { subgroup_id: null }),
          contains_end_of_group: entry.endOfGroup,
          ...terminal,
        })}`);
      } catch {
        // A diagnostic must never turn a clean adapter FIN into a synthetic
        // read failure by throwing back through onSubgroupFin.
      }
    };

    // While `conn` is an unpromoted migration candidate, capture its application
    // events instead of dispatching them; they are drained in order after commit
    // ({@link drainStagedCandidate}). No-op for the current session and for the
    // old session during a migration (staging targets only THIS transaction's
    // candidate). The queue is bounded on count and retained bytes — overflow
    // aborts and closes the candidate rather than silently dropping a possibly
    // essential control event.
    // Bind this wiring to the transaction (if any) that owns `conn`. A candidate's
    // callbacks belong to their transaction for LIFE: once it is abandoned they
    // are permanently inert — even a reference captured before detachment must
    // not run live against the old session. `null` for the current session and
    // for the old session during a migration (both run live).
    const owningTxn = this.currentMigration?.conn === conn ? this.currentMigration : null;
    // `cost` receives the raw args array (typed `unknown[]` so it does not drive
    // A-inference — A is fixed by the wrapped callback's contextual signature).
    // `source` is the live-delivery error source used to classify a replay failure.
    const stageable = <A extends unknown[]>(fn: (...a: A) => void, source: MoqtConnectionErrorSource, cost?: (args: unknown[]) => number) => (...args: A): void => {
      if (owningTxn) {
        if (owningTxn.aborted) return; // abandoned candidate — permanently dead
        if (!owningTxn.committed) {
          // Every staged event carries a base cost (its closure) plus its actual
          // retained bytes, so the byte budget is enforced for ALL event kinds.
          const bytes = MoqtPlayer.STAGED_EVENT_BASE_BYTES + (cost ? cost(args) : 0);
          this.stageMigrationEvent(owningTxn, () => fn(...args), bytes, source);
          return;
        }
        // committed → the candidate is now the current session; run live.
      }
      fn(...args);
    };
    const objBytes = (a: unknown[]): number => {
      const obj = a[1] as MoqtObject;
      return obj.kind === 'data' ? (obj.payload?.byteLength ?? 0) + (obj.extensions?.byteLength ?? 0) : 0;
    };
    const dgBytes = (a: unknown[]): number => {
      const d = a[0] as ObjectDatagram;
      return (d.payload?.byteLength ?? 0) + (d.extensions?.byteLength ?? 0);
    };
    const msgBytes = (a: unknown[]): number => estimateRetainedBytes(a);
    wireConnectionCallbacks(conn, {
      onControlMessage: stageable((msg) => this.handleControlMessage(msg, conn), 'control', msgBytes),

      // Staged like any other candidate event: a GOAWAY the candidate
      // receives before promotion must not act on the still-current session,
      // and an abandoned candidate's notice stays permanently inert.
      //
      // The cost charges ONLY the notice. The callback also receives the
      // connection, and charging the whole argument list would walk the
      // adapter's own state — traversing its getters and billing unrelated
      // session state against this event budget. `conn` is already owned here,
      // so it is closed over rather than measured.
      onGoawayNotice: stageable(
        (notice: GoawayNotice) => this.handleGoawayNotice(notice, conn),
        'control', (args) => estimateRetainedBytes([args[0]]),
      ),

      onClose: (error, reason) => {
        this.log.info('[SESSION] closed: error=0x%s reason=%s',
          error?.toString(16) ?? 'none', reason ?? 'clean');
        this.endAnalyticsSession(conn, { errorCode: error, reason });
        this.endSessionTrack(conn);
        // A candidate that closes BEFORE promotion must ABORT its migration — it
        // must never be committed as authoritative.
        if (this.currentMigration?.conn === conn && !this.currentMigration.committed) {
          this.abortMigration(this.currentMigration);
        } else if (this.currentMigration?.conn === conn && this.currentMigration.committed) {
          // The COMMITTED candidate closed while its migration is still draining:
          // terminate the transaction so the drain stops and the migration is not
          // reported successful. Its close still follows the current-session path.
          this.currentMigration.terminated = true;
        }
        // Reclaim any objects still buffered for this (now-dead) session — their
        // alias can never resolve on it, and holding them pins the adapter. This
        // is source-owned cleanup and is safe for any connection.
        this.purgePendingForConnection(conn);
        // Everything below tears down CURRENT-session operations. A SUPERSEDED
        // session closing (e.g. the old relay dropping during/after migration)
        // must not reject the replacement's fetchCatalog promises or report the
        // active session as closed. Only the current connection may do so.
        if (conn !== this.connection) {
          this.log.info('[SESSION] superseded session closed — not affecting the current session');
          if (this.bridge?.conn === conn) this.endBridge();
          return;
        }
        this.cancelCatalogBootstrap();
        // Reject in-flight fetchCatalog promises — their stream IDs
        // belong to the closed session, so the FETCH response can't
        // arrive and the timeout would fire against a dead adapter.
        this.rejectPendingCatalogFetches(reason !== undefined
          ? `Session closed: ${reason}`
          : 'Session closed');
        this.emitter.emit('session_closed', defined({
          type: 'session_closed' as const,
          error,
          reason,
        }));
        const closeReason = reason ?? (error !== undefined ? `code 0x${error.toString(16)}` : 'clean close');
        this.clearGoawayRetry();
        if (this.currentMigration && this.currentMigration.conn !== conn) {
          this.currentMigration.sourceClosed = closeReason;
        }
        this.scheduleReconnect(closeReason);
      },

      onError: (error) => {
        const classified = this.classifyMoqtConnectionError(error);
        // The migration candidate (not yet committed): only a FATAL error
        // (control/transport) aborts establishment. A degraded (data/datagram)
        // error — e.g. a subgroup reset — is transient and must not kill the
        // migration, but it IS relevant to the session that is about to become
        // current: STAGE the diagnostic so it is emitted after commit (and
        // discarded if establishment fails). Once committed the candidate is the
        // current session, so its errors fall through to the normal path below.
        const migTxn = this.currentMigration;
        if (migTxn?.conn === conn && !migTxn.committed) {
          if (classified.severity === 'fatal') {
            this.abortMigration(migTxn);
          } else {
            const deferred = createPlayerError(
              classified.severity, 'connection', classified.code, error.message,
              defined({ cause: error, context: classified.context }),
            );
            // Charge the diagnostic's real retained bytes (message/stack/cause/
            // context are mostly non-enumerable, so the generic estimator misses
            // them). Its replay source is the error's own source.
            const bytes = MoqtPlayer.STAGED_EVENT_BASE_BYTES + errorRetainedBytes(error, classified.context);
            const errSource: MoqtConnectionErrorSource = error instanceof MoqtConnectionError ? error.errorSource : 'control';
            this.stageMigrationEvent(migTxn, () => this.emitError(deferred), bytes, errSource);
          }
          return;
        }
        // The COMMITTED candidate fatally errors while its migration still drains:
        // terminate the transaction (stop the drain, do not report success).
        if (migTxn?.conn === conn && migTxn.committed && classified.severity === 'fatal') {
          migTxn.terminated = true;
        }
        // An error on a SUPERSEDED session is not a current-connection failure —
        // reporting it would surface the old relay's teardown as an active fault.
        if (conn !== this.connection) {
          this.log.info('[SESSION] error on a superseded session — ignored: %s', error.message);
          return;
        }
        if (classified.severity === 'fatal') this.cancelCatalogBootstrap();
        // A session the player reconnects is degraded, not lost; scheduleReconnect
        // reports fatal if the reconnect gives up.
        const reconnecting = classified.severity === 'fatal' && this.canReconnect();
        this.emitError(createPlayerError(
          reconnecting ? 'degraded' : classified.severity, 'connection', classified.code, error.message,
          defined({ cause: error, context: classified.context }),
        ));
        if (reconnecting) this.scheduleReconnect(error.message);
      },

      onObject: stageable((streamId, obj) => {
        if (this._destroyed || this.isTerminalState()) return;
        // §10.4.2 FIRST_OBJECT: the subgroup id is the first object's id, known
        // only here. Record it so a later reset still reports a real value.
        const pendingSubgroup = subgroupLifecycle.get(streamId);
        if (pendingSubgroup !== undefined && pendingSubgroup.subgroupId === undefined) {
          pendingSubgroup.subgroupId = obj.subgroupId;
        }
        // Catalog-fetch dispatch: route by streamId → reqId. Catalog
        // FETCH objects don't carry a meaningful media alias, so we
        // resolve the pending fetchCatalog promise directly here
        // before the media-fetch routing below.
        // The legacy fetch registries (catalogFetchStreams, fetchStreamAliases,
        // droppedFetchStreams, pendingFetchStreams) are keyed by bare stream
        // ID and repopulated per session — they are AUTHORITATIVE only for the
        // current connection. A delayed old-session stream after migration
        // must not be read through a reused new-session ID; it falls through
        // to the connection-tagged pending buffer instead.
        const fetchMapsAuthoritative = conn === this.connection;

        // A stale session's fetch stream (tagged in onDataStream): its objects
        // carry wire alias 0 and must never enter a current route.
        if (this.staleFetchStreams.get(streamId) === conn) return;

        const catalogReqId = fetchMapsAuthoritative ? this.catalogFetchStreams.get(streamId) : undefined;
        if (catalogReqId !== undefined) {
          this.handleCatalogFetchObject(catalogReqId, obj);
          return;
        }

        // Staged-recovery candidate fetch stream.
        const recoveryForFetch = this.catalogRecovery;
        if (recoveryForFetch && recoveryForFetch.conn === conn) {
          const rAttempt = recoveryForFetch.fetchStreams.get(streamId);
          if (rAttempt !== undefined) {
            if (!this.emitCatalogRaw(obj)) return;
            recoveryForFetch.coord.onFetchObject(rAttempt, this.toCatalogEvent(obj));
            return;
          }
        }

        // Catalog-bootstrap fetch stream: attempt-tagged, coordinator-owned,
        // and CONNECTION-scoped (stream IDs collide across sessions).
        const bootstrapEntry = this.bootstrapFetchStreams.get(streamId);
        if (bootstrapEntry !== undefined && bootstrapEntry.conn === conn) {
          if (!this.emitCatalogRaw(obj)) return;
          this.catalogBootstrapCoord?.onFetchObject(bootstrapEntry.attempt, this.toCatalogEvent(obj));
          return;
        }

        // §10.4.4: Fetch stream objects carry trackAlias=0 — remap to correct alias
        const fetchAlias = fetchMapsAuthoritative ? this.fetchStreamAliases.get(streamId) : undefined;
        if (fetchAlias !== undefined) {
          this.routeFetchObject(streamId, fetchAlias, obj, conn.draftVersion, conn);
          return;
        }

        // An OVERFLOWED fetch stream: still classified as fetch — swallow its
        // objects rather than letting wire alias 0 fall through to a real
        // alias-0 subscription.
        if (fetchMapsAuthoritative && this.droppedFetchStreams.has(streamId)) return;

        // A fetch stream whose request isn't registered yet (§9.16.3: data
        // may beat the fetch()/joiningFetch() continuation): buffer per
        // stream and replay on registration. Never route as wire alias 0.
        const pendingFetch = fetchMapsAuthoritative ? this.pendingFetchStreams.get(streamId) : undefined;
        if (pendingFetch) {
          const bytes = obj.kind === 'data' ? obj.payload.byteLength + (obj.extensions?.byteLength ?? 0) : 0;
          if (pendingFetch.objects.length < MoqtPlayer.MAX_PENDING_PER_ALIAS
              && pendingFetch.bytes + bytes <= MoqtPlayer.MAX_PENDING_FETCH_BYTES) {
            pendingFetch.objects.push(obj);
            pendingFetch.bytes += bytes;
          } else {
            this.quarantineFetchRequest(pendingFetch.requestId);
            this.log.warn('Pending FETCH %s exceeded its buffer limit; continuing live-only', pendingFetch.requestId);
          }
          return;
        }

        const alias = BigInt(obj.trackAlias);
        if (this.subscriptionRecords.awaitingFirstObject && conn === this.connection) this.subscriptionRecords.objectArrived(alias);

        // A quarantined session's CATALOG alias is classified FIRST: even if
        // the replacement session reuses that alias for a MEDIA track, the old
        // session's late catalog bytes must never enter the media pipeline.
        if (this.quarantinedCatalogAliases.get(conn) === alias) return;

        if (this.routeBridged(streamId, obj, conn)) return;

        // Route media objects first — SubscriptionManager is authoritative.
        // For track switches: data may arrive before SUBSCRIBE_OK (§10.4.2).
        // Unknown aliases get buffered in pendingObjectsByAlias, then replayed
        // when SUBSCRIBE_OK resolves the alias via onAliasResolved → replayPendingObjects.
        // At replay time, the new track is registered and onObject fires normally.
        if (this.subscriptionManager?.getMediaType(alias) !== undefined) {
          this.watchdog.fulfill('first_media_object');
          if (!this.admitBeside(obj)) return;
          // Bind the LOC wire profile AND the malformed-recovery target to THIS
          // connection — a cross-draft migration must not decode a late
          // old-session object with the new profile, nor UNSUBSCRIBE on the new
          // session for an old-session object.
          this.subscriptionManager.routeObject(streamId, obj, conn.draftVersion, conn);
          return;
        }

        // Route catalog by track alias (set after SUBSCRIBE_OK §9.10).
        // Never guess the catalog alias — wait for SUBSCRIBE_OK to confirm it.
        // Data may arrive before SUBSCRIBE_OK (§10.4.2); unknown aliases are
        // buffered below and replayed when the alias is resolved.
        // Staged-recovery candidate: its alias routes into the CANDIDATE
        // coordinator only — the active catalog machinery never sees it.
        const recoveryForLive = this.catalogRecovery;
        if (recoveryForLive && recoveryForLive.conn === conn
            && recoveryForLive.alias !== null && alias === recoveryForLive.alias) {
          if (!this.emitCatalogRaw(obj)) return;
          this.catalogLiveStreams.set(streamId, { conn, coord: recoveryForLive.coord });
          recoveryForLive.coord.onLiveStreamEvent(streamId, 'header');
          recoveryForLive.coord.onLiveCatalogObject(this.toCatalogEvent(obj), streamId);
          return;
        }

        // During staged recovery, the RETIRED catalog alias may be reused by
        // the candidate: its traffic parks in the transaction-local
        // fail-closed buffer (bounded objects/bytes/lifecycle; overflow aborts
        // the candidate) until the candidate SUBSCRIBE_OK binds or refutes it.
        const recoveryPark = this.catalogRecovery;
        if (recoveryPark && recoveryPark.conn === conn
            && recoveryPark.retiredAlias !== null && alias === recoveryPark.retiredAlias
            && recoveryPark.alias === null) {
          recoveryPark.parked.push({ streamId, obj });
          recoveryPark.parkedBytes += obj.kind === 'data' ? obj.payload.byteLength : 0;
          if (!this.catalogParkingWithinBounds(conn)) {
            this.onCatalogParkingOverflow(conn);
          }
          return;
        }

        if (this.catalogTrackAlias !== null && alias === this.catalogTrackAlias) {
          // GOAWAY quarantine: the old session's catalog delivery is dropped
          // unconditionally (the old generation may still be authoritative
          // until migration commits, so this cannot rely on generation checks).
          if (this.catalogQuarantinedConns.has(conn)) return;
          if (this.catalogBootstrapCoord) {
            if (!this.emitCatalogRaw(obj)) return;
            this.catalogLiveStreams.set(streamId, { conn, coord: this.catalogBootstrapCoord });
            this.catalogBootstrapCoord.onLiveStreamEvent(streamId, 'header');
            this.catalogBootstrapCoord.onLiveCatalogObject(this.toCatalogEvent(obj), streamId);
            return;
          }
          this.handleCatalogObject(obj);
          return;
        }

        // Unknown-alias data is OWNABLE only while a subscribe is awaiting its
        // SUBSCRIBE_OK on this session — pre-OK pre-roll belongs to an
        // unanswered request. With none outstanding, nothing can ever bind
        // this alias to the data legitimately (e.g. a drained catalog
        // subscription's stragglers): drop instead of parking bytes that a
        // FUTURE unrelated request would inherit.
        if (conn === this.connection && this.pendingAliasBinds.size === 0) return;

        // Buffer unrouted objects — data may arrive before SUBSCRIBE_OK
        // resolves the alias. Tag each with its SOURCE session (this connection)
        // so replay uses the delivering session's draft and only replays for an
        // alias resolved on that same session — never routing an old-session
        // object into a reused-alias track on the new one.
        const existingBucket = this.pendingObjectsByAlias.get(alias);
        // Cap the number of distinct unresolved aliases — a peer must not be able
        // to pin unbounded memory (and connection references) by emitting one
        // object per unique unknown alias.
        if (existingBucket === undefined && this.pendingObjectsByAlias.size >= MoqtPlayer.MAX_PENDING_ALIASES) {
          // GENERIC drop policy — but if the dropped entry would belong to
          // the active catalog transaction, that transaction fails closed (an
          // incomplete delta chain must never be blessed as converged state).
          if (this.wouldBeCatalogTransactionOwned(conn)) this.onCatalogParkingOverflow(conn);
          return; // drop — too many distinct unresolved aliases already buffered
        }
        const pending = existingBucket ?? [];
        if (pending.length < MoqtPlayer.MAX_PENDING_PER_ALIAS) {
          // During staged recovery, an unknown alias could be the CANDIDATE's
          // (pre-SUBSCRIBE_OK): flag the entry so a failed candidate purges it,
          // and account bytes fail-closed under the recovery bound.
          // Ownership snapshot: only a request that was ALREADY awaiting its
          // SUBSCRIBE_OK could own this pre-roll. When each of these resolves
          // to a different alias (or errors), the entry loses that owner —
          // and an ownerless entry is dropped, never inherited by a later
          // unrelated request that happens to receive this alias. Recovery
          // budgeting derives from the same ownership (no separate tag).
          const owners = conn === this.connection ? [...this.pendingAliasBinds] : undefined;
          let resetBefore: number | undefined;
          for (const entry of pending) {
            if (entry.sourceConnection !== conn || entry.obj.groupId !== obj.groupId || entry.locmafResetOrdinal === undefined) continue;
            resetBefore = Math.max(resetBefore ?? -1, entry.locmafResetOrdinal);
          }
          pending.push({ streamId, obj, sourceDraft: conn.draftVersion, sourceConnection: conn,
            ...(resetBefore !== undefined ? { locmafResetBeforeOrdinal: resetBefore, locmafResetOrdinal: resetBefore } : {}),
            ...(owners ? { owners } : {}) });
          this.pendingObjectsByAlias.set(alias, pending);
          if (!this.catalogParkingWithinBounds(conn)) {
            this.onCatalogParkingOverflow(conn);
            return;
          }
          // Silently buffer — will be replayed when SUBSCRIBE_OK resolves the alias
        } else if (this.wouldBeCatalogTransactionOwned(conn)) {
          // The per-alias cap dropped a TRANSACTION-owned entry: fail closed.
          // Unrelated media overflow follows the generic drop policy only.
          this.onCatalogParkingOverflow(conn);
        }
      }, 'data', objBytes),

      // §10.4: Stream reset vs FIN
      onStreamClosed: stageable((streamId, error, terminal) => {
        // If a pending catalog-fetch's stream closed without delivering
        // an object, reject — otherwise the promise hangs until timeout.
        // (If onObject already settled, the reqId is gone from
        // catalogFetchStreams — this is a no-op.)
        const recoveryClose = this.catalogRecovery;
        if (recoveryClose && recoveryClose.conn === conn) {
          const rAttempt = recoveryClose.fetchStreams.get(streamId);
          if (rAttempt !== undefined) {
            recoveryClose.fetchStreams.delete(streamId);
            recoveryClose.coord.onFetchStreamClosed(rAttempt, terminal === 'fin');
          }
          // Lifecycle evidence for PARKED retired-alias streams (fail-closed
          // bound: overflow aborts the candidate rather than dropping).
          if (recoveryClose.parked.some((e) => e.streamId === streamId)) {
            recoveryClose.parkedEvents.set(streamId, terminal);
            if (!this.catalogParkingWithinBounds(conn)) {
              this.onCatalogParkingOverflow(conn);
            }
          }
        }
        const bootstrapEntry2 = this.bootstrapFetchStreams.get(streamId);
        if (bootstrapEntry2 !== undefined && bootstrapEntry2.conn === conn) {
          this.bootstrapFetchStreams.delete(streamId);
          this.catalogBootstrapCoord?.onFetchStreamClosed(bootstrapEntry2.attempt, terminal === 'fin');
        }
        // Live catalog stream lifecycle → retained-chain clean-FIN tracking,
        // dispatched to the OWNING coordinator (main or candidate).
        const liveEntry = this.catalogLiveStreams.get(streamId);
        if (liveEntry !== undefined && liveEntry.conn === conn) {
          this.catalogLiveStreams.delete(streamId);
          liveEntry.coord.onLiveStreamEvent(streamId, terminal);
        }
        // The legacy fetch registries below are keyed by BARE stream ID and are
        // authoritative only for the current connection (see onObject) — a
        // delayed old-session close must not settle or delete current-session
        // state through a reused stream ID.
        const closeMapsAuthoritative = conn === this.connection;
        const catalogReqId = closeMapsAuthoritative ? this.catalogFetchStreams.get(streamId) : undefined;
        if (catalogReqId !== undefined) {
          const whole = this.pendingCatalogFetches.get(catalogReqId)?.whole;
          this.settleCatalogFetch(catalogReqId, terminal !== 'reset' && whole?.state ? { ok: true, state: whole.state } : {
            ok: false,
            error: new Error(terminal === 'reset'
              ? `fetchCatalog: stream reset (code 0x${error!.toString(16)})`
              : 'fetchCatalog: stream closed without object'),
          });
        }
        if (this.staleFetchStreams.get(streamId) === conn) this.staleFetchStreams.delete(streamId);
        if (terminal === 'reset') {
          // Carry negative evidence on every retained object of the affected group.
          // Ownership filtering may remove all records of the reset stream; frozen
          // before-arrival snapshots preserve earlier boundaries across later resets.
          let resetOrdinal: number | undefined;
          const known = conn === this.connection ? this.subgroupStreams.get(streamId) : undefined;
          for (const [alias, bucket] of this.pendingObjectsByAlias) {
            const groups = new Set<bigint>();
            if (known?.trackAlias === alias) groups.add(known.groupId);
            for (const entry of bucket) {
              if (entry.streamId !== streamId || entry.sourceConnection !== conn) continue;
              groups.add(BigInt(entry.obj.groupId));
            }
            for (const entry of bucket) {
              if (entry.sourceConnection !== conn || !groups.has(BigInt(entry.obj.groupId))) continue;
              resetOrdinal ??= this.pendingResetOrdinal++;
              entry.locmafResetOrdinal = resetOrdinal;
            }
          }
        }
        // §10.4.3: RESET_STREAM is normal (UNSUBSCRIBE, timeout, track switch).
        // Log at debug level — not an application error. But a reset on a
        // DELIVERING track's subgroup stream is a liveness hint: shorten that
        // track's fuse so a dead delivery path (Safari WT stream death) is
        // detected in resetProbeMs instead of the full liveness timeout.
        // A healthy track re-stamps via its successor stream — benign resets
        // (group end, switch, unsubscribe) stay free.
        // Record the close for a stream whose objects are still parked
        // pre-alias, so the coordinator's clean-FIN evidence survives the
        // alias-resolution replay (bounded; eviction is fail-closed — it only
        // removes POSITIVE evidence).
        if (this.catalogBootstrapCoord || this.catalogRecovery) {
          // Close-to-object correlation matches BOTH stream id and the
          // delivering connection — a colliding stream id on another session
          // must not fabricate lifecycle evidence here.
          let hasParked = false;
          for (const bucket of this.pendingObjectsByAlias.values()) {
            if (bucket.some((e) => e.streamId === streamId && e.sourceConnection === conn)) { hasParked = true; break; }
          }
          if (hasParked) {
            const catalogOwned = this.streamOwnedByCatalogTransaction(conn, streamId);
            // The catalog TRANSACTION's lifecycle limit is one count across
            // BOTH stores (retired-alias parkedEvents + transaction-owned
            // generic records) — and it covers the MAIN bootstrap's pre-OK
            // evidence exactly like a candidate's: overflow is explicit
            // (fail-closed ladder / candidate abort), never silent eviction
            // of catalog evidence. Unrelated media records never charge it.
            if (catalogOwned
                && this.catalogOwnedStreamEventCount(conn) >= MoqtPlayer.MAX_RECOVERY_PARKED_EVENTS) {
              this.onCatalogParkingOverflow(conn);
              return;
            }
            if (this.pendingStreamEventCount() >= MoqtPlayer.MAX_PENDING_STREAM_EVENTS) {
              // Global pressure: evict UNRELATED evidence first (dropping
              // positive evidence is itself fail-closed for the chain
              // rules); candidate evidence is never evicted for it.
              if (!this.evictOldestUnownedStreamEvent()) {
                // Everything retained is transaction-owned; an unrelated
                // newcomer is dropped rather than displacing it.
                if (!catalogOwned) return;
              }
            }
            const perConn = this.pendingStreamEvents.get(conn)
              ?? new Map<bigint, { error: number | undefined; terminal: DataStreamTerminal }>();
            perConn.set(streamId, { error, terminal });
            this.pendingStreamEvents.set(conn, perConn);
          }
        }

        const subgroup = closeMapsAuthoritative ? this.subgroupStreams.get(streamId) : undefined;
        if (subgroup !== undefined) {
          this.subgroupStreams.delete(streamId); // map never outlives the stream
          if (terminal === 'reset') {
            if (error !== undefined && MoqtPlayer.SKIP_RESET_CODES.has(BigInt(error))) {
              this.abandonedMediaGroup.set(subgroup.trackAlias, subgroup.groupId);
            }
            this.livenessMonitor?.noteStreamReset(subgroup.trackAlias, performance.now());
            this.subscriptionManager?.invalidateLocmafGroup(subgroup.trackAlias, subgroup.groupId, conn);
            for (const subscription of this.activeSubscriptions.values()) {
              if (subscription.trackAlias === subgroup.trackAlias) {
                this.locmafDecoders.get(subscription.trackName)?.resetGroup(subgroup.groupId);
              }
            }
          }
        }
        // §9.16.3: a fetch's single data stream ending (however it ended) ends
        // the fetch — drop its routing maps and active-fetch bookkeeping. An
        // UNREGISTERED stream keeps its buffered objects and RECORDS ITS
        // TERMINAL: registration replays the pre-roll, and only a peer FIN
        // there counts as completion.
        if (closeMapsAuthoritative) {
          const pendingFetch = this.pendingFetchStreams.get(streamId);
          if (pendingFetch) pendingFetch.terminal = terminal;
          this.droppedFetchStreams.delete(streamId); // tombstone ends with the stream
          const fetchReqId = this.fetchStreamRequestIds.get(streamId);
          if (fetchReqId !== undefined) {
            this.fetchStreamRequestIds.delete(streamId);
            this.fetchStreamAliases.delete(streamId);
            this.activeFetches.delete(fetchReqId);
            if (this.deliveryTimeoutDue.has(fetchReqId)) this.applyDeliveryTimeout(fetchReqId);
          }
        }
        if (terminal === 'reset') {
          this.log.debug('Data stream %s reset with code 0x%s', streamId, error!.toString(16));
        }
        // Consume the entry on every terminal so the map cannot grow. RESET is
        // claimed from the adapter's classification, never from a present code —
        // and FIN only from `onSubgroupFin`, which alone carries the resolved
        // header this record needs.
        const lifecycle = subgroupLifecycle.get(streamId);
        if (lifecycle !== undefined) {
          subgroupLifecycle.delete(streamId);
          if (terminal === 'reset') {
            emitSubgroupLifecycle(lifecycle, streamId, lifecycle.subgroupId, {
              terminal: 'reset',
              reset_code: `0x${error!.toString(16)}`,
            });
          }
        }
      }, 'data'),

      // §10.4.4: Fetch data stream headers for object routing
      onSubgroupFin: stageable((streamId: bigint, header: SubgroupHeader) => {
        const lifecycle = subgroupLifecycle.get(streamId);
        if (lifecycle === undefined) return;
        subgroupLifecycle.delete(streamId);
        // The header handed back here has its FIRST_OBJECT subgroup id
        // resolved; the one captured at open may still be a placeholder.
        emitSubgroupLifecycle(lifecycle, streamId, header.subgroupId, { terminal: 'fin' });
      }, 'data'),

      onDataStream: stageable((streamId, header) => {
        // Liveness: remember which track each SUBGROUP stream belongs to so
        // a reset can shorten that track's liveness fuse. Subgroup streams
        // only — fetch streams have their own request lifecycle and must
        // never touch track liveness (datagrams have no stream at all).
        if (header.type === 'subgroup') {
          // Liveness bookkeeping is a CURRENT-session concern; a superseded
          // session's header must not overwrite a colliding current stream id.
          if (conn !== this.connection) return;
          const sub = header.header;
          this.subgroupStreams.set(streamId, { trackAlias: BigInt(sub.trackAlias), groupId: BigInt(sub.groupId) });
          const alias = BigInt(sub.trackAlias);
          // Only FIRST_OBJECT defers its subgroup id; ZERO and EXPLICIT are
          // authoritative from the header, so reporting them as unknown would
          // discard a fact we already have.
          const mode = getSubgroupIdMode(sub.typeByte);
          // Track a stream only when its alias is a CONFIRMED video track.
          //
          // Classification is made once and never revised: a stream opened
          // against an unconfirmed alias is simply never reported, which also
          // means no state is retained for it.
          const confirmed = this.subscriptionManager?.getMediaType(alias);
          if (confirmed !== 'video') return;
          this.noteVideoGroup(alias, BigInt(sub.groupId));
          subgroupLifecycle.set(streamId, {
            groupId: sub.groupId,
            endOfGroup: sub.isEndOfGroup,
            subgroupId: mode === SubgroupIdMode.FIRST_OBJECT ? undefined : sub.subgroupId,
          });
          return;
        }
        if (header.type === 'fetch') {
          // See onObject: the fetch registries are current-connection only. A
          // STALE session's fetch stream is tagged so its objects (which carry
          // wire alias 0) are discarded instead of falling through to a real
          // alias-0 route on the current session.
          if (conn !== this.connection) {
            this.staleFetchStreams.set(streamId, conn);
            return;
          }
          const reqId = BigInt(header.header.requestId);
          // Catalog-fetch dispatch: map streamId → reqId so the
          // matching object reaches the pending fetchCatalog promise.
          // Kept separate from fetchStreamAliases because catalog
          // doesn't have (and shouldn't synthesize) a media alias.
          if (this.pendingCatalogFetches.has(reqId)) {
            this.catalogFetchStreams.set(streamId, reqId);
            return;
          }
          // Staged-recovery candidate fetch.
          const recovery = this.catalogRecovery;
          if (recovery && recovery.conn === conn
              && recovery.fetch && recovery.fetch.reqId === reqId) {
            recovery.fetchStreams.set(streamId, recovery.fetch.attempt);
            return;
          }

          // Catalog-bootstrap fetch: connection-scoped ownership, attempt-tagged.
          const bootstrap = this.bootstrapFetch;
          if (bootstrap && bootstrap.reqId === reqId
              && bootstrap.conn === conn && bootstrap.gen === this.bootstrapGeneration) {
            this.bootstrapFetchStreams.set(streamId, { attempt: bootstrap.attempt, conn });
            return;
          }
          // A cancelled, refused, or discarded request's late streams are
          // tombstoned, never parked as
          // unowned pending streams awaiting an owner that will never come.
          if (this.quarantinedFetchRequests.has(reqId)) {
            this.droppedFetchStreams.add(streamId);
            return;
          }
          const fetchInfo = this.activeFetches.get(reqId);
          if (fetchInfo?.trackAlias != null) {
            this.fetchStreamAliases.set(streamId, fetchInfo.trackAlias);
            this.fetchStreamRequestIds.set(streamId, reqId);
          } else {
            // Data can beat request registration or its subscription's alias
            // binding. Keep it FETCH-owned until both are known.
            // BOUNDED: a peer cycling unknown fetch streams must not grow
            // this for the session lifetime — evict the oldest entry.
            if (this.pendingFetchStreams.size >= MoqtPlayer.MAX_PENDING_FETCH_STREAMS) {
              const oldest = this.pendingFetchStreams.values().next().value;
              if (oldest !== undefined) {
                this.quarantineFetchRequest(oldest.requestId);
              }
            }
            this.pendingFetchStreams.set(streamId, { requestId: reqId, objects: [], bytes: 0 });
          }
        }
      }, 'data'),

      // §6.1: Namespace discovery messages (bidi-stream NAMESPACE / NAMESPACE_DONE)
      // §6.2: Control-stream PUBLISH_NAMESPACE / PUBLISH_NAMESPACE_DONE
      onNamespaceMessage: stageable((requestId, msg) => {
        switch (msg.type) {
          case 'NAMESPACE':
            this.emitter.emit('namespace_discovered', {
              type: 'namespace_discovered',
              requestId,
              namespaceSuffix: msg.trackNamespaceSuffix,
            });
            this.follower.onNamespaceMessage(conn, requestId, 'NAMESPACE', msg.trackNamespaceSuffix);
            break;
          case 'NAMESPACE_DONE':
            this.emitter.emit('namespace_done', {
              type: 'namespace_done',
              requestId,
              namespaceSuffix: msg.trackNamespaceSuffix,
            });
            this.follower.onNamespaceMessage(conn, requestId, 'NAMESPACE_DONE', msg.trackNamespaceSuffix);
            break;
          case 'PUBLISH_NAMESPACE': {
            const ns = msg.trackNamespace;
            // The connection answers it with REQUEST_OK.
            this.requestsFor(conn).received('publish-namespace', BigInt(requestId));
            this.requestsFor(conn).answered('publish-namespace', BigInt(requestId));
            this.announcedNamespaces.set(requestId, ns);
            this.emitter.emit('namespace_announced', {
              type: 'namespace_announced',
              requestId,
              trackNamespace: ns,
            });
            break;
          }
          case 'PUBLISH_NAMESPACE_DONE': {
            this.announcedNamespaces.delete(requestId);
            this.emitter.emit('namespace_announcement_done', {
              type: 'namespace_announcement_done',
              requestId,
              ...(msg.trackNamespace ? { trackNamespace: msg.trackNamespace } : {}),
            });
            break;
          }
        }
      }, 'control', msgBytes),

      // §10.3: Datagram objects — convert to MoqtObject for routing
      onDatagram: stageable((datagram) => {
        const alias = BigInt(datagram.trackAlias);
        if (this.subscriptionRecords.awaitingFirstObject && conn === this.connection) this.subscriptionRecords.objectArrived(alias);
        const bridged = this.bridge?.conn === conn;
        const datagramMedia = this.subscriptionManager?.getMediaType(alias);
        if ((datagramMedia === undefined && !bridged) || !this.subscriptionManager) return;
        if (datagramMedia === 'audio' || datagramMedia === 'video') this._datagramObjects[datagramMedia]++;
        if (datagramMedia === 'video' && !bridged) this.noteVideoGroup(alias, BigInt(datagram.groupId));
        if (datagramMedia === 'audio' && datagram.status === undefined && !bridged) {
          this.noteAudioDatagram(alias, BigInt(datagram.groupId), BigInt(datagram.objectId));
        }
        this.log.debug('Datagram alias=%s group=%s obj=%s', alias, datagram.groupId, datagram.objectId);

        const obj: MoqtObject = datagram.status !== undefined
          ? {
              kind: 'gap',
              trackAlias: datagram.trackAlias,
              groupId: datagram.groupId,
              subgroupId: varint(0n),
              objectId: datagram.objectId,
              status: datagram.status,
            }
          : {
              kind: 'data',
              trackAlias: datagram.trackAlias,
              groupId: datagram.groupId,
              subgroupId: varint(0n),
              objectId: datagram.objectId,
              publisherPriority: datagram.publisherPriority,
              extensions: datagram.extensions,
              payload: datagram.payload,
            };

        if (this.routeBridged(0n, obj, conn) || !this.admitBeside(obj)) return;
        this.subscriptionManager.routeObject(0n, obj, conn.draftVersion, conn);
      }, 'datagram', dgBytes),

      // §draft-pardue-moq-qlog-moq-events-06: qlog tracing
      ...(this.config.onQlogEvent ? { onQlogEvent: this.config.onQlogEvent } : {}),
    });
    if (this.config.sessionAnalytics === true) {
      conn.serveSessionTrack?.(SESSION_ANALYTICS_TRACK);
      conn.onSubscribe = (requestId, namespace, trackName) => this.onPeerSubscribe(conn, requestId, namespace, trackName);
      conn.onSubscribeClosed = (requestId) => { this.sessionTracks.get(conn)?.track.onSubscribeClosed(requestId); };
    }
  }

  /** Session analytics: configured, and analytics not turned off. */
  private sessionAnalyticsOn(): boolean {
    return this.config.sessionAnalytics === true && this.config.analytics !== false;
  }

  /** Serve `.session/analytics` to the relay; refuse any other SUBSCRIBE, as the player publishes nothing else. */
  private onPeerSubscribe(conn: MoqtConnection, requestId: bigint, namespace: Uint8Array[], trackName: Uint8Array): void {
    const requests = this.requestsFor(conn);
    requests.received('subscribe', requestId);
    if (this.sessionAnalyticsOn() && isRequestStreamDraft(conn.draftVersion) && isSessionAnalyticsTrack(namespace, trackName)
        && this.sessionTrackFor(conn).onSubscribe(requestId, namespace, trackName)) {
      requests.answered('subscribe', requestId);
      return;
    }
    requests.answered('subscribe', requestId, BigInt(RequestError.DOES_NOT_EXIST));
    conn.rejectSubscribe(requestId, BigInt(RequestError.DOES_NOT_EXIST), 'no such track').catch(() => {});
  }

  /** Read the relay's `.session/analytics` on a session that just became current. */
  private startSessionAnalytics(conn: MoqtConnection): void {
    if (!this.sessionAnalyticsOn() || !isRequestStreamDraft(conn.draftVersion)) return;
    if (this.ownServerReportRequest) this.sessionTrackFor(conn).setOwnRequest(this.ownServerReportRequest);
    void this.sessionTrackFor(conn).readServerTrack().then((subscribed) => {
      if (subscribed !== null) this.requestsFor(conn).outcome('subscribe', 'outgoing', subscribed ? 'succeeded' : 'failed');
    });
  }

  /**
   * Ask the server of each session for its reports on `.session/analytics` (`metricSets`, `intervalMs`,
   * `deltaReports`), sent in the player's own reports there; null withdraws it. Kept for later sessions too.
   */
  requestServerReports(request: Pick<ReportRequest, 'metricSets' | 'intervalMs' | 'deltaReports'> | null): void {
    this.ownServerReportRequest = request;
    if (this.connection && this.sessionAnalyticsOn() && isRequestStreamDraft(this.connection.draftVersion)) {
      this.sessionTrackFor(this.connection).setOwnRequest(request);
    }
  }

  /** The server's latest `.session/analytics` report about the current session; null when none has arrived. */
  get serverSessionReport(): ServerSessionReport | null {
    return this.connection ? this.sessionTracks.get(this.connection)?.track.serverReport ?? null : null;
  }

  /** The current session's latest `.session/analytics` group each way; null without a session track. */
  get sessionTrackGroups(): SessionTrackGroups | null {
    return this.connection ? this.sessionTracks.get(this.connection)?.track.latestGroups ?? null : null;
  }

  /** The `.session/analytics` of `conn`, made on first use. */
  private sessionTrackFor(conn: MoqtConnection): SessionAnalytics {
    const existing = this.sessionTracks.get(conn);
    if (existing) return existing.track;
    const marks = newReportMarks();
    const emit = (e: Omit<SessionAnalyticsEvent, 'type'>): void => {
      this.emitter.emit('session_analytics', { type: 'session_analytics', ...e });
    };
    const track: SessionAnalytics = new SessionAnalytics(conn, {
      nextAlias: () => ++this.analyticsAlias,
      reporterId: this.reporterId,
      reporter: this.analyticsReporterInfo(),
      log: this.log,
      collect: (now, environment) => this.collectMetricSets(now, conn, marks,
        environment ? track.reportRequest?.intervalMs ?? DEFAULT_SESSION_REPORT_INTERVAL_MS : null, 'session'),
      onServerTrack: (served) => emit({ serverTrack: served }),
      onReportRequest: (request) => emit({
        reportRequest: true,
        ...(request.metricSets ? { metricSets: request.metricSets } : {}),
        ...(request.intervalMs !== undefined ? { intervalMs: request.intervalMs } : {}),
      }),
      onReporting: (intervalMs) => emit({ intervalMs }),
      // Its response reaches noteResponse() before the track claims it.
      onPublish: {
        sent: () => this.requestsFor(conn).sent('publish'),
        named: (requestId) => this.requestsFor(conn).named('publish', requestId),
      },
    });
    this.sessionTracks.set(conn, { track, marks });
    return track;
  }

  private endSessionTrack(conn: MoqtConnection): void {
    const entry = this.sessionTracks.get(conn);
    if (!entry) return;
    this.sessionTracks.delete(conn);
    void entry.track.stop();
  }

  // handleControlMessage → extracted to player-message.ts

  /**
   * An accepted GOAWAY, already validated by the session and carrying the scope
   * the wire cannot express.
   *
   * A control-stream GOAWAY drains the whole session; one on a single request
   * stream migrates only that request and "leaves the rest of the session in
   * place" (draft-22 §6.6.1, draft-18 §10.4). Routing both through one unscoped
   * path cancelled unrelated subscriptions, so the scopes are handled apart.
   *
   * Session scope establishes a replacement session when connection factories
   * are configured — our own policy, built on a behavior the drafts say an
   * endpoint MAY implement (16 §8.4.1, 18 §9.4.1, 22 §7.4.1), not on a MUST.
   * Request scope re-issues that request: see {@link handleRequestGoaway}.
   */
  private handleGoawayNotice(notice: GoawayNotice, conn: MoqtConnection): void {
    this.factsFor(conn).goaways++;
    // A delayed GOAWAY from a superseded session must not touch the replacement's
    // subscriptions, requests, or catalog state.
    if (conn !== this.connection) {
      this.log.info('Ignoring GOAWAY from a superseded session (scope=%s)', notice.scope);
      return;
    }
    if (notice.scope === 'request') {
      this.handleRequestGoaway(notice.requestId, notice.newSessionUri, conn, notice.held === true);
      return;
    }
    this.handleSessionGoaway(notice.newSessionUri, conn);
  }

  /**
   * Settle the player-owned operations keyed by one request ID.
   *
   * `retireMediaSubscription` covers the subscription-general owners, but it
   * keys dependent fetches by their SUBSCRIPTION's request ID — it does not
   * reach an operation whose own request is the one being retired. Each of
   * these owns a promise, a timer, or late-data routing that would otherwise
   * stay live after the peer stopped serving the request: a FETCH left
   * unquarantined, a one-shot catalog FETCH pending until its own timeout, a
   * codec switch waiting forever for init data, or a TRACK_STATUS query that
   * never settles.
   *
   * Each is routed through its existing lifecycle rather than a generic helper,
   * and only the addressed request is touched. Re-issuing is application policy.
   */
  private retireOwnedRequest(requestId: bigint): void {
    const why = 'its request stream received GOAWAY; re-issue is application policy';

    // A media/warm-start FETCH this request owns: quarantine so its already-open
    // data streams are dropped rather than routed to a retired request.
    if (this.activeFetches.has(requestId)) this.quarantineFetchRequest(requestId);

    // A one-shot fetchCatalog() promise. settleCatalogFetch owns the timer and
    // stream-map cleanup, so it is used rather than repeated here.
    this.settleCatalogFetch(requestId, {
      ok: false,
      error: new Error(`Catalog FETCH ${requestId} retired: ${why}`),
    });

    // A TRACK_STATUS query awaiting its response.
    const trackStatus = this.pendingTrackStatuses.get(requestId);
    if (trackStatus) {
      trackStatus.reject(new Error(`TRACK_STATUS ${requestId} retired: ${why}`));
      this.pendingTrackStatuses.delete(requestId);
    }

    // An init-track subscription a codec switch is waiting on. These are keyed
    // by track name, with the request ID held separately, so both owners are
    // cleared together.
    for (const [name, initReqId] of this.initTrackRequestIds) {
      if (initReqId !== requestId) continue;
      this.initTrackRequestIds.delete(name);
      const pending = this.pendingInitTrackSubs.get(name);
      if (pending) {
        pending.reject(new Error(`Init track "${name}" retired: ${why}`));
        this.pendingInitTrackSubs.delete(name);
      }
    }
  }

  /**
   * Control-stream GOAWAY: the session is draining. A replacement is established
   * when factories allow it, and the subscriptions here end once it delivers.
   *
   * @see draft-ietf-moq-transport-16 §9.4, §3.5
   * @see draft-ietf-moq-transport-22 §7.4.1 (Graceful Subscriber Relay Switchover)
   */
  private handleSessionGoaway(newSessionUri: string, conn: MoqtConnection): void {
    this.log.info('GOAWAY received, uri=%s', newSessionUri || '(none)');
    this.drainingConn = conn;
    if (!this.config.createConnection) {
      // The application replaces the session; it does not overlap the two.
      for (const [requestId] of this.activeSubscriptions) {
        if (this.connection) this.unsubscribeOn(this.connection, requestId);
      }
      this.activeSubscriptions.clear();
      this.emitter.emit('session_goaway', { type: 'session_goaway', newSessionUri });
      return;
    }
    this.emitter.emit('session_goaway', { type: 'session_goaway', newSessionUri });
    // Catalog quarantine installs IMMEDIATELY at GOAWAY (not only on a
    // going-away PUBLISH_DONE): the old generation may stay authoritative
    // until the migration commits — and the migration may roll back — so
    // late old-session catalog data must never mutate state from here on.
    this.catalogQuarantinedConns.add(conn);
    if (this.catalogTrackAlias !== null) {
      this.quarantinedCatalogAliases.set(conn, this.catalogTrackAlias);
    }
    const current = this.connUrls.get(conn) ?? this.movedToUrl ?? this.config.url;
    const uri = webTransportUri(newSessionUri) || current;
    this.restartingConn = sameUrl(uri, current) ? conn : null;
    this.restartGoawayUntilUs = this.restartingConn ? this.clock.now() + MoqtPlayer.RESTART_RETRY_WINDOW_US : 0;
    if (this.currentMigration) {
      // A handoff is in flight (staged-event drain or old-session retirement
      // still holds the single-flight slot). Starting a migration now would be
      // rejected and the GOAWAY lost. QUEUE the target WITH its source session
      // (do NOT create the replacement adapter yet — it would leak); it is
      // acted on once the handoff finishes, only if `conn` is still current.
      this.pendingGoaway = { uri, sourceConnection: conn };
      return;
    }
    this.startGoawayMigration(uri);
  }

  /**
   * Request-stream GOAWAY: retire ONLY the addressed request, report it, and
   * re-issue it if it is a media track or the catalog.
   *
   * No unrelated subscription is cancelled, the session is not drained, and
   * neither `session_goaway` nor `session_migrated` is emitted — a listener on
   * those may reconnect the whole player, which is the wrong response to one
   * request migrating. The subscription's own bookkeeping is retired so no
   * apparently-active track is left behind.
   *
   * With no URI, or one naming this relay, the request is re-issued on this
   * session. A URI naming another relay moves the player there, as a session
   * GOAWAY does, when connection factories are configured; if that relay cannot
   * be reached, the request is re-issued here instead.
   *
   * @see draft-ietf-moq-transport-18 §10.4
   * @see draft-ietf-moq-transport-22 §9.2, §6.6.1
   */
  private handleRequestGoaway(requestId: bigint, newSessionUri: string, conn: MoqtConnection, held = false): void {
    const sub = this.activeSubscriptions.get(requestId);
    const trackName = sub?.trackName;
    this.log.info(
      'GOAWAY on request %s (track=%s), uri=%s%s',
      String(requestId), trackName ?? '(unknown)', newSessionUri || '(current session)', held ? ', held' : '',
    );
    const media = sub && (sub.mediaType === 'video' || sub.mediaType === 'audio')
      ? { name: sub.trackName, type: sub.mediaType } : undefined;
    // The catalog's retrieval is addressed either through its SUBSCRIBE or
    // through the bootstrap FETCH/FILL that feeds it.
    const isCatalogSubscribe = this.catalogRequestId === requestId;
    const isBootstrapFetch = this.bootstrapFetch?.reqId === requestId;
    const catalog = isCatalogSubscribe || isBootstrapFetch;
    const target = (media !== undefined || catalog) && this.sessionStaysUp(conn)
      ? this.requestGoawayTarget(requestId, newSessionUri, conn) : null;
    const report = (): void => {
      this.emitter.emit('request_goaway', {
        type: 'request_goaway',
        requestId,
        newSessionUri,
        ...(trackName !== undefined ? { trackName } : {}),
      });
    };
    // A held media track moving to another relay plays on here until the move takes it over.
    if (held && media !== undefined && target !== null && target !== 'here') {
      report();
      this.moveForRequest(conn, target, { ...media, heldRequestId: requestId }, false);
      return;
    }
    // §9.2: the old stream is closed once the request is re-issued; closing it
    // first keeps draft 18 from refusing the re-issue as a duplicate subscription.
    if (held) void this.unsubscribeOn(conn, requestId).catch(() => { /* already gone */ });
    // Retire the player's bookkeeping for this one request only; the peer is
    // migrating it, so it is no longer being served on this session.
    //
    // `retireMediaSubscription` covers the subscription-general owners —
    // activeSubscriptions, pendingMediaSubs, the subscription manager, parked
    // alias ownership and fetches dependent on this request. The catalog and
    // the timeline track their own request identity SEPARATELY, so they are
    // cleared explicitly rather than assumed to be handled by it.
    this.retireMediaSubscription(requestId, conn);
    this.activeSubscriptions.delete(requestId);
    this.retireOwnedRequest(requestId);
    // A staged recovery candidate carries its OWN request identity, separate
    // from the active catalog's, and has its own retirement lifecycle.
    const recovery = this.catalogRecovery;
    if (recovery && (recovery.reqId === requestId || recovery.fetch?.reqId === requestId)) {
      this.retireCatalogRecovery();
    }
    if (isCatalogSubscribe || isBootstrapFetch) {
      if (isCatalogSubscribe) {
        // The wire route is dead: nothing is served on this request any more,
        // and a retained alias would keep an authoritative routing identity for
        // a subscription the peer is migrating away.
        this.catalogRequestId = null;
        this.catalogTrackAlias = null;
      }
      // Retire the RETRIEVAL too, not just its identity. The coordinator owns an
      // inactivity timer and a legacy-resubscribe fallback: left running, it
      // reissues the catalog SUBSCRIBE on the OLD session even when the GOAWAY
      // named another relay (§10.4 / §9.2 point it at the supplied URI).
      //
      // Deliberately NOT cancelCatalogBootstrap(): its generation bump is a
      // SHARED token, also observed by subscribeToMediaTracks and
      // subscribeAuxTrackOwned, so using it here would abort unrelated pending
      // media and init-track work. This signal is scoped to one request
      // (§10.4 / §9.2), so the retirement is scoped to the catalog's own owners.
      if (this.catalogSubscribeRetryTimer !== null) {
        clearTimeout(this.catalogSubscribeRetryTimer);
        this.catalogSubscribeRetryTimer = null;
      }
      this.catalogBootstrapCoord?.abort();
      this.catalogBootstrapCoord = null;
      this.bootstrapFetch = null;
      this.bootstrapFetchStreams.clear();
      this.retireCatalogRecovery();
      // The PARSED catalog is left intact — tracks, codecs and selection stay
      // valid; only the dead route and its retrieval machinery go.
    }
    if (this.timelineRequestId === requestId) {
      this.timelineRequestId = null;
    }
    report();
    if (target === null) return;
    if (target === 'here') this.reissueHere(media, catalog, conn);
    else this.moveForRequest(conn, target, media, catalog);
  }

  /**
   * Where a request GOAWAY sends the request: 'here' (no URI, this relay's, or an
   * unusable one), another relay's URI, or null when the application owns the
   * connections.
   */
  private requestGoawayTarget(requestId: bigint, newSessionUri: string, conn: MoqtConnection): string | null {
    const uri = webTransportUri(newSessionUri);
    if (!uri) return 'here';
    if (this.leaving?.conn === conn && sameUrl(this.leaving.uri, uri)) return uri;
    const current = this.connUrls.get(conn) ?? this.movedToUrl ?? this.config.url;
    if (sameUrl(uri, current)) return 'here';
    if (!this.config.createConnection) return null;
    const invalid = invalidGoawayUriReason(uri);
    if (invalid !== null) {
      this.log.warn('GOAWAY on request %s names an unusable relay (%s): re-issuing here', String(requestId), invalid);
      return 'here';
    }
    return uri;
  }

  /** Move the player to `uri` for a request GOAWAY, remembering what it moved in case the move fails. */
  private moveForRequest(conn: MoqtConnection, uri: string, media: MovedTrack | undefined, catalog: boolean): void {
    const earlier = this.leaving?.conn === conn ? this.leaving : null;
    const moved = new Map(earlier?.media);
    if (media !== undefined) moved.set(media.name, media);
    this.leaving = { conn, uri, media: moved, catalog: catalog || (earlier?.catalog ?? false) };
    // Already on the way there.
    if (earlier !== null && sameUrl(earlier.uri, uri)) return;
    this.log.info('GOAWAY on a request names %s: moving there', uri);
    if (!this.currentMigration) this.startGoawayMigration(uri);
    else this.pendingGoaway ??= { uri, sourceConnection: conn };
  }

  /** Whether `conn` is the live session and not draining. */
  private sessionStaysUp(conn: MoqtConnection): boolean {
    return conn === this.connection && conn !== this.drainingConn && conn.session.state === SessionState.ESTABLISHED;
  }

  /** Ask for the catalog again on `conn` after a request GOAWAY retired its retrieval. */
  private scheduleCatalogReissue(conn: MoqtConnection): void {
    const gen = this.bootstrapGeneration;
    setTimeout(() => {
      if (this._destroyed || this.isTerminalState() || gen !== this.bootstrapGeneration || !this.sessionStaysUp(conn)) return;
      if (this.catalogReceived) {
        this.beginCatalogRecovery(conn);
        return;
      }
      this.subscribeCatalog(conn).catch((err: unknown) => {
        this.log.warn('Catalog re-subscribe after a request GOAWAY failed: %s',
          err instanceof Error ? err.message : String(err));
      });
    }, Math.random() * MoqtPlayer.RESUBSCRIBE_SPREAD_MS);
  }

  /** Close and retire a media request kept open after its GOAWAY. */
  private retireHeldRequest(requestId: bigint, conn: MoqtConnection): void {
    void this.unsubscribeOn(conn, requestId).catch(() => { /* already gone */ });
    this.retireMediaSubscription(requestId, conn);
    this.activeSubscriptions.delete(requestId);
    this.retireOwnedRequest(requestId);
  }

  /** Re-issue a migrated media track and/or the catalog on `conn`. */
  private reissueHere(media: MovedTrack | undefined, catalog: boolean, conn: MoqtConnection): void {
    if (media !== undefined) {
      // Before the first catalog (knownTracks), its arrival resumes the track.
      if (!this._catalogState) {
        this.migratedMedia = { video: this.migratedMedia?.video, audio: this.migratedMedia?.audio, [media.type]: media.name };
      } else {
        // After the old request's teardown, which follows this notice.
        setTimeout(() => this.scheduleResubscribe(media.name, 'publish_done', { trigger: 'going_away' }), 0);
      }
    }
    if (catalog) this.scheduleCatalogReissue(conn);
  }

  /** The move a request GOAWAY asked for failed: re-issue what it moved on the session still in use. */
  private reissueLeft(): void {
    const left = this.leaving;
    this.leaving = null;
    if (!left || !this.sessionStaysUp(left.conn)) return;
    this.log.info('Could not move to %s: re-issuing the moved requests here', left.uri);
    for (const media of left.media.values()) {
      if (media.heldRequestId !== undefined) this.retireHeldRequest(media.heldRequestId, left.conn);
      this.reissueHere(media, false, left.conn);
    }
    if (left.catalog) this.scheduleCatalogReissue(left.conn);
  }

  /**
   * Handle control messages for player-level events. GOAWAY is handled by
   * {@link handleGoawayNotice} instead, which carries the scope this channel
   * cannot express.
   *
   * @see draft-ietf-moq-transport-16 §9.10 (SUBSCRIBE_OK)
   * @see draft-ietf-moq-transport-16 §9.15 (PUBLISH_DONE)
   * @see draft-ietf-moq-transport-16 §9.7 (REQUEST_OK)
   * @see draft-ietf-moq-transport-16 §9.8 (REQUEST_ERROR)
   */
  private handleControlMessage(msg: ControlMessage, conn: MoqtConnection): void {
    const counted = this.noteResponse(msg, conn);
    // Ignore control messages from a SUPERSEDED session. After a migration
    // `this.connection`, `activeSubscriptions`, `pendingMediaSubs`, the track
    // registrations, and the catalog alias all belong to the NEW session; a
    // delayed old-session SUBSCRIBE_OK / PUBLISH_DONE / REQUEST_ERROR / GOAWAY
    // processed against them would remap or unregister a current track, settle a
    // current request, or send UNSUBSCRIBE/GOAWAY on the replacement adapter. The
    // old session is closing — its control state is not retained per session.
    if (conn !== this.connection) {
      this.log.info('Ignoring control message from a superseded session: %s', msg.type);
      return;
    }
    if (this.analytics?.onControlMessage(msg)) {
      if (!counted) this.noteClaimedResponse('publish', msg, conn);
      return;
    }
    if (this.sessionTracks.get(conn)?.track.onControlMessage(msg)) return;
    if (this.follower.onResponse(msg)) {
      if (!counted) this.noteClaimedResponse('subscribe-namespace', msg, conn);
      return;
    }
    if ((msg.type === 'SUBSCRIBE_OK' || msg.type === 'REQUEST_ERROR') && 'requestId' in msg) {
      const answeredReqId = BigInt((msg as { requestId: bigint | number }).requestId);
      const boundAlias = msg.type === 'SUBSCRIBE_OK' && 'trackAlias' in msg
        ? BigInt((msg as { trackAlias: bigint | number }).trackAlias) : null;
      this.settleParkedOwnership(answeredReqId, boundAlias, conn);
    }
    doControlMessage(msg, {
      adapter: this.connection,
      activeSubscriptions: this.activeSubscriptions,
      pendingMediaSubs: this.pendingMediaSubs,
      removeSubscription: (requestId) => this.retireMediaSubscription(requestId, conn),
      pendingTrackStatuses: this.pendingTrackStatuses,
      catalogRequestId: this.catalogRequestId,
      catalogTrackAlias: this.catalogTrackAlias,
      subscriptionManager: this.subscriptionManager,
      log: this.log,
      emitEvent: (event) => this.emitter.emit(event.type as any, event as any),
      setCatalogTrackAlias: (alias) => {
        this.catalogTrackAlias = alias;
        this.replayPendingObjects(alias, conn);
      },
      clearCatalogState: () => { this.catalogTrackAlias = null; this.catalogRequestId = null; },
      onAliasResolved: (alias) => { this.replayPendingObjects(alias, conn); },
      onPublishDone: (_requestId, trackName, _trackAlias, statusCode, errorReason) => {
        // TOO_FAR_BEHIND means the subscriber fell behind the live edge —
        // resubscribe from the current position instead of giving up; the relay
        // sends fresh data from live. The wire value is VERSION-SPECIFIC: draft-18
        // uses 0x5 (§15.10.3), draft-14/16 use 0x6 (§13.4.3). On draft-18, 0x6 is
        // EXPIRED, so comparing against the wrong table would both miss real
        // TOO_FAR_BEHIND and mis-fire recovery on EXPIRED.
        const d18Codes = isRequestStreamDraft(this.connection?.draftVersion);
        // The others end the subscription, not the track: a send-side condition
        // (e.g. no stream credit toward us), a refused update, an expiry.
        const known = new Map<bigint, ResubscribeTrigger>(d18Codes ? [
          [BigInt(PublishDoneCode18.TOO_FAR_BEHIND), 'too_far_behind'],
          [BigInt(PublishDoneCode18.INTERNAL_ERROR), 'internal_error'],
          [BigInt(PublishDoneCode18.EXCESSIVE_LOAD), 'excessive_load'],
          [BigInt(PublishDoneCode18.UPDATE_FAILED), 'update_failed'],
          [BigInt(PublishDoneCode18.EXPIRED), 'expired'],
        ] : [
          [BigInt(PublishDoneCode.TOO_FAR_BEHIND), 'too_far_behind'],
          [BigInt(PublishDoneCode.INTERNAL_ERROR), 'internal_error'],
          [BigInt(PublishDoneCode.UPDATE_FAILED), 'update_failed'],
          [BigInt(PublishDoneCode.EXPIRED), 'expired'],
        ]).get(BigInt(statusCode));
        // GOING_AWAY without a session GOAWAY ends only this subscription: subscribe again here.
        const goingAway = BigInt(statusCode) === BigInt(d18Codes ? PublishDoneCode18.GOING_AWAY : PublishDoneCode.GOING_AWAY)
          && this.sessionStaysUp(conn);
        // An unknown code counts as INTERNAL_ERROR (draft-22 §13).
        const trigger = known ?? (goingAway ? 'going_away' : undefined)
          ?? (this.normalizePublishDoneStatus(BigInt(statusCode)) === 'retriable' ? 'internal_error' : undefined);
        if (trigger) {
          this.onSubscriptionEnded(trackName, trigger, errorReason);
          return;
        }
        // A switch target that ends before its first object can never commit.
        this.failSwitchForSubscription(BigInt(_requestId), trackName,
          new Error(`track "${trackName}" ended (PUBLISH_DONE ${statusCode}${errorReason ? `: ${errorReason}` : ''})`));

        this.emitter.emit('track_unsubscribed', {
          type: 'track_unsubscribed',
          trackName,
          reason: errorReason,
        });
        // A live publisher that ended all its media may come back on the same
        // namespace. Without a namespace to follow, retry as a reconnect does.
        const liveTrack = this._catalogState?.tracks.some((t) => t.name === trackName && t.isLive === true);
        const mediaLeft = [...this.activeSubscriptions.values()]
          .some((s) => s.mediaType === 'video' || s.mediaType === 'audio');
        if (!this.config.followNamespace && liveTrack && !mediaLeft) {
          this.scheduleReconnect(`the publisher ended its tracks (${errorReason || 'PUBLISH_DONE'})`);
        }
      },
      onMediaSubscribeOk: (requestId, _trackName, _mediaType) => {
        this.clearMediaRefusal(_trackName);
        const refused = this.refusedTracks.get(_trackName);
        if (refused) {
          this.refusedTracks.delete(_trackName);
          const retry = this.publishDoneRetries.get(_trackName);
          if (retry) retry.attempts = 0;
          this.log.info('Track "%s" subscribed after %d refusal(s) over %d s', _trackName,
            refused.refusals, Math.round((performance.now() - refused.sinceMs) / 1000));
        }
        this._mediaSubsOk++;
        this.mediaSubWire.delete(requestId);
        if (this.deliveryTimeoutDue.has(BigInt(requestId))) this.applyDeliveryTimeout(BigInt(requestId));
        // A subscription made while paused (a retry, a reconnect) starts paused too.
        if (this.stateMachine.state === PlayerState.PAUSED) {
          this.requestForward(requestId, 0);
          if (this.connection) this.subscriptionRecords.setPaused(this.sessionNumber(this.connection), BigInt(requestId), true);
        }
      },
      onMediaSubscribeError: (requestId, trackName, mediaType, reason, errorCode, retryInterval) => {
        // Told to come back later, with nothing else playing this media type.
        if (BigInt(errorCode) !== BigInt(RequestError.DOES_NOT_EXIST)
            && retryInterval !== undefined && BigInt(retryInterval) > 0n
            && this.activeTrackName(mediaType) === undefined
            && this._catalogState?.tracks.some((t: CatalogTrack) => t.name === trackName)
            && this.retryRefusedMedia(conn, trackName, BigInt(retryInterval),
              `Track "${trackName}" refused: ${reason} (code=0x${errorCode.toString(16)})`)) {
          this.mediaSubWire.delete(requestId);
          return;
        }
        // Up to draft 19, one subscription per track (18 §5.1): a re-subscribe can reach
        // the relay before the close of the one it replaces. Ask again after the backoff.
        if (!isDraft22(conn.draftVersion) && BigInt(errorCode) === BigInt(RequestError.DUPLICATE_SUBSCRIPTION)
            && this.publishDoneRetries.has(trackName)) {
          this.mediaSubWire.delete(requestId);
          this.scheduleResubscribe(trackName, 'publish_done');
          return;
        }
        // What a draining session refuses, the next one is asked for.
        if (conn !== this.drainingConn || !this.config.createConnection) this._mediaSubsFailed++;
        // DOES_NOT_EXIST: the namespace's return resumes the track, or ends a failed resume.
        if (this.config.followNamespace && BigInt(errorCode) === 0x10n) this.follower.noteTrackMissing();
        this.failSwitchForSubscription(BigInt(requestId), trackName,
          new Error(`track "${trackName}" refused: ${reason} (code=0x${errorCode.toString(16)})`));
        this.emitter.emit('track_subscribe_failed', {
          type: 'track_subscribe_failed', trackName, mediaType, requestId, errorCode, reason,
        });
        // The wire detail travels in the message: this error reaches the
        // application log without debug logging, and a refusal of a track
        // another subscriber is receiving needs the exact bytes sent.
        const wire = this.mediaSubWire.get(requestId);
        this.mediaSubWire.delete(requestId);
        // A listed track not published yet, with nothing else playing this media type.
        const missing = BigInt(errorCode) === BigInt(RequestError.DOES_NOT_EXIST)
          && this.activeTrackName(mediaType) === undefined
          && this._catalogState?.tracks.some((t: CatalogTrack) => t.name === trackName) === true;
        const restart = this.livenessRestarts.get(`${mediaType}:${trackName}`);
        // Without followNamespace a running liveness ladder keeps the retry, and fails playback when exhausted.
        const ladderRetries = !this.config.followNamespace && restart?.active === true && !restart.cancelled;
        const waitForNamespace = missing && this.config.followNamespace === true
          && this.follower.state === 'withdrawn';
        const prior = missing ? this.refusedTracks.get(trackName) : undefined;
        if (prior?.conn === conn) {
          prior.refusals++;
        } else {
          if (missing) {
            this.refusedTracks.set(trackName, {
              conn, refusals: (prior?.refusals ?? 0) + 1, sinceMs: prior?.sinceMs ?? performance.now(),
            });
          }
          const next = !missing || ladderRetries ? ''
            : waitForNamespace ? '; waiting for the namespace to be published again'
              : `; retrying in ${REFUSED_RETRY_BASE_MS / 1000} s, backing off to ${REFUSED_RETRY_MAX_MS / 1000} s`;
          this.emitError(createPlayerError(
            'degraded', 'subscription', PlayerErrorCode.SUBSCRIPTION_REFUSED,
            `Track "${trackName}" refused: ${reason} (code=0x${errorCode.toString(16)})`
            + ` reqId=${requestId.toString()}`
            + (retryInterval !== undefined ? ` retryIn=${retryInterval.toString()}` : '')
            + (wire !== undefined ? ` ${wire}` : '')
            + next,
          ));
        }
        if (this._mediaSubsFailed === this._mediaSubsExpected && this._mediaSubsOk === 0 && this._mediaSubsExpected > 0) {
          this.emitError(createPlayerError(
            'fatal', 'subscription', PlayerErrorCode.ALL_TRACKS_REFUSED,
            'All media track subscriptions refused — no playable content',
          ));
        }
        if (missing && !ladderRetries) {
          // One retry owner per track: the refusal backoff replaces the liveness ladder.
          if (restart) restart.cancelled = true;
          if (waitForNamespace) this.cancelResubscribe(trackName);
          else this.scheduleResubscribe(trackName, 'refused');
        }
      },
      onCatalogSubscribeOk: (largest) => {
        this.catalogRefusal = null;
        this.catalogBootstrapCoord?.onSubscribeOk(largest);
        if (largest !== null && this.resolvedCatalogMode(conn) === 'subscribe') {
          this.scheduleSubscribeCatalogFetch(conn, largest);
        }
      },
      onCatalogSubscribeError: (errorCode, reason, retryInterval) => {
        if (conn !== this.connection) return;
        this.cancelCatalogBootstrap();
        const refused = `catalog SUBSCRIBE refused: ${reason} (code=0x${errorCode.toString(16)})`;
        // The refusal can overtake the GOAWAY, which comes on another stream.
        const goingAway = isRequestStreamDraft(conn.draftVersion) && errorCode === BigInt(RequestError18.GOING_AWAY);
        if (this.config.createConnection && (goingAway || conn === this.drainingConn)) {
          this.log.info('%s; the next session asks again', refused);
          this.drainingConn = conn;
          return;
        }
        if (errorCode !== BigInt(RequestError.DOES_NOT_EXIST)) {
          // A nonzero Retry Interval invites a retry, whatever the code.
          if (retryInterval === 0n) this.endRefusedPlayback(conn, refused);
          else this.retryRefusedCatalog(conn, errorCode, reason, retryInterval, refused);
          return;
        }
        this.catalogRefusal = null;
        // followNamespace: the namespace's publication resumes the catalog.
        if (this.follower.awaitPublisher(conn)) {
          this.emitError(createPlayerError(
            'degraded', 'catalog', PlayerErrorCode.SUBSCRIPTION_REFUSED,
            `catalog SUBSCRIBE refused: ${reason} (code=0x${errorCode.toString(16)}); waiting for the publisher`,
          ));
          return;
        }
        if (retryInterval === 0n) {
          this.endRefusedPlayback(conn, refused);
          return;
        }
        this.scheduleCatalogSubscribeRetry(conn, retryInterval);
      },
      onRecoveryCatalogSubscribeOk: (reqId, alias, largest) => {
        const r = this.catalogRecovery;
        if (!r || r.reqId !== reqId) return false;
        if (this._destroyed || this.isTerminalState() || r.gen !== this.bootstrapGeneration || r.conn !== conn) return true;
        r.alias = alias;
        r.coord.onSubscribeOk(largest);
        // Adoption is held for the WHOLE replay below: a valid head reaching
        // readiness mid-replay must not adopt before a later malformed parked
        // delta is examined (which fails the transaction instead).
        r.replaying = true;
        if (r.retiredAlias !== null && alias === r.retiredAlias) {
          // The publisher DID reuse the retired alias: replay the parked
          // traffic into the candidate ONLY — objects in arrival order, then
          // each stream's recorded lifecycle evidence.
          const parked = r.parked; r.parked = []; r.parkedBytes = 0;
          const events = r.parkedEvents; r.parkedEvents = new Map();
          for (const entry of parked) {
            if (!this.emitCatalogRaw(entry.obj)) return true;
            this.catalogLiveStreams.set(entry.streamId, { conn: r.conn, coord: r.coord });
            r.coord.onLiveStreamEvent(entry.streamId, 'header');
            r.coord.onLiveCatalogObject(this.toCatalogEvent(entry.obj), entry.streamId);
          }
          for (const [sid, kind] of events) {
            this.catalogLiveStreams.delete(sid);
            r.coord.onLiveStreamEvent(sid, kind);
          }
        } else {
          // Different alias: the parked retired-alias traffic was genuinely
          // late OLD-subscription data — discard it, and pull any
          // generic-parked objects for the candidate's NEW alias.
          r.parked = []; r.parkedBytes = 0; r.parkedEvents.clear();
          this.replayPendingObjects(alias, r.conn);
        }
        // Readiness may have been HELD on this bind (the joining fetch can
        // complete on a Pending subscription) — adopt now that the alias is
        // bound and the parked traffic has FULLY replayed. The recovery slot
        // may already be gone if the replay failed the transaction.
        if (this.catalogRecovery === r) {
          r.replaying = false;
          this.maybeAdoptCatalogRecovery();
        }
        return true;
      },
      onCatalogBootstrapFetchOk: (requestId, endLocation, endOfTrack) => {
        const r = this.catalogRecovery;
        if (r?.fetch && r.fetch.reqId === requestId) {
          r.coord.onFetchOk(r.fetch.attempt, endLocation, endOfTrack);
          return;
        }
        const fetch = this.bootstrapFetch;
        if (!fetch || fetch.reqId !== requestId || fetch.gen !== this.bootstrapGeneration) return;
        this.catalogBootstrapCoord?.onFetchOk(fetch.attempt, endLocation, endOfTrack);
      },
      onCatalogBootstrapFetchError: (requestId, errorCode) => {
        const r = this.catalogRecovery;
        if (r?.fetch && r.fetch.reqId === requestId) {
          const attempt = r.fetch.attempt;
          r.fetch = null;
          r.coord.onFetchError(attempt, errorCode === this.invalidRangeCode() ? 'invalid-range' : 'refused');
          return;
        }
        const fetch = this.bootstrapFetch;
        if (!fetch || fetch.reqId !== requestId || fetch.gen !== this.bootstrapGeneration) return;
        this.bootstrapFetch = null;
        // INVALID_RANGE (0x11) = track empty; anything else = refusal → ladder.
        this.catalogBootstrapCoord?.onFetchError(fetch.attempt,
          errorCode === this.invalidRangeCode() ? 'invalid-range' : 'refused');
      },
      onRecoveryCatalogRequestError: (reqId) => {
        const r = this.catalogRecovery;
        if (!r || r.reqId !== reqId) return false;
        this.failCatalogRecovery('candidate catalog subscription refused');
        return true;
      },
      onRecoveryCatalogPublishDone: (reqId, statusCode) => {
        const r = this.catalogRecovery;
        if (!r || r.reqId !== reqId) return false;
        const reason = this.normalizePublishDoneStatus(statusCode);
        if (reason === 'going-away') {
          // The CANDIDATE's session is going away: it must not remain
          // adoptable. Session-level GOAWAY drives migration; the active
          // snapshot stays retained.
          this.failCatalogRecovery('candidate session going away');
          return true;
        }
        r.coord.onPublishDone(reason);
        return true;
      },
      onCatalogPublishDone: (statusCode) => {
        if (this.catalogRequestId !== null) this.catalogEnded = { conn, requestId: this.catalogRequestId };
        const done = this.normalizePublishDoneStatus(statusCode);
        // GOING_AWAY without a session GOAWAY: recover the catalog on this session.
        const reason = done === 'going-away' && this.sessionStaysUp(conn) ? 'retriable' : done;
        if (reason === 'going-away') {
          // GOAWAY semantics: quarantine THIS connection's catalog delivery
          // immediately (not generation-gated — the old generation stays
          // authoritative until a migration commits and may roll back), and
          // never issue a new subscribe on the GOAWAY'd session. Migration is
          // driven by the session-level GOAWAY handling; on failure the
          // active snapshot remains, degraded, with no automatic recovery.
          if (this.connection) {
            this.catalogQuarantinedConns.add(this.connection);
            if (this.catalogTrackAlias !== null) {
              this.quarantinedCatalogAliases.set(this.connection, this.catalogTrackAlias);
            }
          }
        }
        const coord = this.catalogBootstrapCoord;
        if (coord) {
          coord.onPublishDone(reason);
          return;
        }
        // LEGACY retrieval (explicit 'subscribe' mode): no
        // coordinator exists, so the status policy applies directly — the
        // same matrix, minus staged recovery (documented legacy limitation).
        if (reason === 'fatal-track') {
          // Untrusted catalog: quarantine application delivery immediately
          // (the adapter still drains for alias hygiene) and surface fatally.
          // The ALIAS is quarantined too — drained stragglers must not park
          // against a pending request and later replay into a media track
          // that reuses it.
          if (this.connection) {
            this.catalogQuarantinedConns.add(this.connection);
            if (this.catalogTrackAlias !== null) {
              this.quarantinedCatalogAliases.set(this.connection, this.catalogTrackAlias);
            }
          }
          this.retireCatalogAliasRoute();
          this.failCatalogPlayback(createPlayerError(
            'fatal', 'catalog', PlayerErrorCode.CATALOG_PARSE_ERROR,
            'catalog track terminated as untrusted (unauthorized/malformed)',
          ));
          return;
        }
        if (reason === 'retriable' || reason === 'ended') {
          // PUBLISH_DONE is NOT a delivery barrier: record the terminal and
          // keep applying drained objects (a base may still arrive during
          // the drain). The DECISION happens in deliverCatalogDrained():
          // retriable+base → staged recovery (legacy candidate = fresh
          // AbsoluteStart subscribe); no base after the drain → fatal;
          // ended+base → quiet one-shot completion.
          this.legacyCatalogTerminal = {
            gen: this.bootstrapGeneration,
            reqId: this.catalogRequestId,
            reason,
          };
        }
      },
      onCatalogFetchError: (requestId, errorReason, errorCode) => {
        this.settleCatalogFetch(requestId, {
          ok: false,
          error: new Error(
            `fetchCatalog failed: ${errorReason} (code=0x${errorCode.toString(16)})`,
          ),
        });
      },
      onMediaFetchError: (requestId, errorReason, errorCode) => {
        const fetchInfo = this.activeFetches.get(requestId);
        if (!fetchInfo) {
          // Refusal raced the fetch()/joiningFetch() continuation — remember
          // it (bounded) so registration honors the refusal, and drop any
          // already-buffered streams for the dead request.
          if (this.refusedFetchRequests.size >= MoqtPlayer.MAX_REFUSED_FETCHES) {
            const oldest = this.refusedFetchRequests.keys().next().value;
            if (oldest !== undefined) this.refusedFetchRequests.delete(oldest);
          }
          this.refusedFetchRequests.set(requestId, { reason: errorReason, code: errorCode });
          this.quarantineFetchRequest(requestId);
          return;
        }
        this.quarantineFetchRequest(requestId);
        // Non-fatal by design: a refused warm-start (or manual) media fetch
        // just means no pre-roll — the live subscription is untouched and
        // playback starts at the next group boundary.
        this.log.warn('[%s] media FETCH %s for "%s" refused: %s (code=0x%s) — continuing live-only',
          fetchInfo.warmStart ? 'warm-start' : 'fetch',
          requestId, fetchInfo.trackName, errorReason, errorCode.toString(16));
      },
      onMediaAliasBound: (requestId, alias) => {
        // FETCH ownership follows the associated subscription, never a
        // coincidentally equal Request ID or another track's numeric alias.
        for (const [fetchId, info] of this.activeFetches) {
          if (info.subscriptionRequestId !== requestId) continue;
          info.trackAlias = alias;
          this.drainMediaFetch(fetchId);
        }
      },
    });
  }

  /**
   * Handle a catalog object from the catalog subscription.
   *
   * First catalog triggers track selection and media subscription.
   * Subsequent catalogs (independent or delta) emit catalog_updated.
   *
   * @see draft-ietf-moq-msf-00 §5 (Catalog)
   * @see draft-ietf-moq-msf-00 §5.2 (Delta Updates)
   */
  /**
   * Replay buffered objects for a resolved alias.
   * Called when SUBSCRIBE_OK maps an alias to a track — any objects that
   * arrived before the mapping was known are replayed through the normal
   * routing path.
   *
   * @see draft-ietf-moq-transport-16 §9.10 (Track Alias assignment)
   */
  /**
   * Drop every buffered object delivered by `conn` (its session is closing, so
   * its aliases can never resolve). Empties the alias buckets it owned and, with
   * them, the strong references to the connection — letting a superseded adapter
   * be collected after migration.
   */
  private purgePendingForConnection(conn: MoqtConnection): void {
    for (const [alias, bucket] of this.pendingObjectsByAlias) {
      const kept = bucket.filter((e) => e.sourceConnection !== conn);
      if (kept.length === 0) this.pendingObjectsByAlias.delete(alias);
      else if (kept.length !== bucket.length) this.pendingObjectsByAlias.set(alias, kept);
    }
    // The session's pre-alias lifecycle evidence dies with its objects —
    // stale records must not collide with a later session's stream ids or
    // exhaust a later recovery's lifecycle budget.
    this.pendingStreamEvents.delete(conn);
  }

  private replayPendingObjects(alias: bigint, resolvingConnection: MoqtConnection): void {
    const pending = this.pendingObjectsByAlias.get(alias);
    if (!pending || pending.length === 0) return;
    if (resolvingConnection === this.connection) this.subscriptionRecords.objectArrived(alias);

    // An alias resolution belongs to the session whose SUBSCRIBE_OK carried it.
    // Only entries delivered by THAT SAME session may be replayed now — entries
    // buffered by another (e.g. a new session buffering under a reused alias
    // while a delayed old-session SUBSCRIBE_OK arrives) must stay buffered until
    // their own session resolves them. So partition, never bulk-delete.
    const replay = pending.filter((e) => e.sourceConnection === resolvingConnection);
    const retain = pending.filter((e) => e.sourceConnection !== resolvingConnection);
    if (retain.length > 0) this.pendingObjectsByAlias.set(alias, retain);
    else this.pendingObjectsByAlias.delete(alias);

    // Catalog replay is two-phase: EVERY object is delivered first; each stream's
    // terminal event (fin/reset) is delivered exactly once AFTERWARDS. A
    // multi-object stream must never see its terminal replayed between its
    // own objects — that would corrupt the clean-chain evidence for an
    // otherwise valid independent-plus-delta sequence.
    // LOCMAF resets instead occur at their original position relative to ALL
    // parked objects, including full headers on a replacement stream.
    const latestResetByGroup = new Map<bigint, number>();
    for (const entry of replay) {
      if (entry.locmafResetOrdinal !== undefined) {
        const groupId = BigInt(entry.obj.groupId);
        latestResetByGroup.set(groupId, Math.max(latestResetByGroup.get(groupId) ?? -1, entry.locmafResetOrdinal));
      }
    }
    const appliedResetByGroup = new Map<bigint, number>();
    let mediaReplayed = false;
    const applyLocmafReset = (groupId: bigint, ordinal: number | undefined): void => {
      if (resolvingConnection !== this.connection || ordinal === undefined
          || ordinal <= (appliedResetByGroup.get(groupId) ?? -1)) return;
      this.subscriptionManager?.invalidateLocmafGroup(alias, groupId, resolvingConnection);
      for (const subscription of this.activeSubscriptions.values()) {
        if (subscription.trackAlias === alias) {
          this.locmafDecoders.get(subscription.trackName)?.resetGroup(groupId);
        }
      }
      appliedResetByGroup.set(groupId, ordinal);
    };
    const terminalTargets = new Map<bigint, CatalogBootstrap | null>();
    for (const { streamId, obj, sourceDraft, sourceConnection, locmafResetBeforeOrdinal } of replay) {
      // Re-route through the normal onObject path — alias is now resolved
      const resolvedAlias = BigInt(obj.trackAlias);

      if (sourceConnection !== undefined
          && this.quarantinedCatalogAliases.get(sourceConnection) === resolvedAlias) {
        continue; // a quarantined session's catalog alias — never re-attributed
      }
      if (this.subscriptionManager?.getMediaType(resolvedAlias) !== undefined) {
        mediaReplayed = true;
        applyLocmafReset(BigInt(obj.groupId), locmafResetBeforeOrdinal);
        // Route with the delivering session's own draft + connection.
        if (this.admitBeside(obj)) this.subscriptionManager.routeObject(streamId, obj, sourceDraft, sourceConnection);
        if (!terminalTargets.has(streamId)) terminalTargets.set(streamId, null);
      } else if (this.catalogRecovery !== null
          && this.catalogRecovery.alias !== null
          && resolvedAlias === this.catalogRecovery.alias
          && this.catalogRecovery.conn === sourceConnection) {
        const rec = this.catalogRecovery;
        if (!this.emitCatalogRaw(obj)) return;
        this.catalogLiveStreams.set(streamId, { conn: rec.conn, coord: rec.coord });
        rec.coord.onLiveStreamEvent(streamId, 'header');
        rec.coord.onLiveCatalogObject(this.toCatalogEvent(obj), streamId);
        terminalTargets.set(streamId, rec.coord);
      } else if (this.catalogTrackAlias !== null && resolvedAlias === this.catalogTrackAlias) {
        if (sourceConnection !== undefined && this.catalogQuarantinedConns.has(sourceConnection)) continue;
        if (this.catalogBootstrapCoord) {
          if (!this.emitCatalogRaw(obj)) return;
          if (sourceConnection !== undefined) this.catalogLiveStreams.set(streamId, { conn: sourceConnection, coord: this.catalogBootstrapCoord });
          this.catalogBootstrapCoord.onLiveStreamEvent(streamId, 'header');
          this.catalogBootstrapCoord.onLiveCatalogObject(this.toCatalogEvent(obj), streamId);
          terminalTargets.set(streamId, this.catalogBootstrapCoord);
        } else {
          this.handleCatalogObject(obj);
          if (!terminalTargets.has(streamId)) terminalTargets.set(streamId, null);
        }
      } else if (!terminalTargets.has(streamId)) {
        terminalTargets.set(streamId, null);
      }
    }
    // A reset after the last parked object must invalidate its newly replayed
    // full header before a post-binding live delta can use it.
    if (mediaReplayed) {
      for (const [groupId, ordinal] of latestResetByGroup) applyLocmafReset(groupId, ordinal);
    }
    // Phase 2 — deliver each stream's saved terminal exactly once, and
    // consume the record on every outcome (it must not outlive its objects).
    const perConn = this.pendingStreamEvents.get(resolvingConnection);
    if (perConn) {
      for (const [streamId, coord] of terminalTargets) {
        const closed = perConn.get(streamId);
        if (closed === undefined) continue;
        perConn.delete(streamId);
        if (coord) {
          this.catalogLiveStreams.delete(streamId);
          coord.onLiveStreamEvent(streamId, closed.terminal);
        }
      }
      if (perConn.size === 0) this.pendingStreamEvents.delete(resolvingConnection);
    }
  }

  private handleCatalogObject(obj: MoqtObject): void {
    if (this._destroyed || this.isTerminalState()) return;
    const conn = this.connection;
    const gen = this.bootstrapGeneration;
    const live = (): boolean => !this._destroyed && !this.isTerminalState()
      && this.connection === conn && this.bootstrapGeneration === gen;
    // Gaps on the catalog track are ignored — the catalog will
    // be re-sent as a new independent object on the next group.
    if (obj.kind === 'gap') return;

    // A zero-length payload carries no catalog; parsing it throws and drives
    // recovery.
    if (obj.payload.byteLength === 0) {
      this.emptyCatalogObjects++;
      if (this.emptyCatalogObjects === 1) {
        this.log.warn(
          'Catalog object with empty payload (group=%s object=%s) — dropped; '
          + 'further occurrences counted only',
          String(obj.groupId), String(obj.objectId),
        );
      }
      return;
    }

    // Emit raw payload before parsing — for debugging catalog format issues
    if (obj.payload && obj.payload.byteLength > 0) {
      let text: string | null = null;
      try { text = new TextDecoder().decode(obj.payload); } catch { /* not UTF-8 */ }
      this.emitter.emit('catalog_raw', {
        type: 'catalog_raw',
        payload: obj.payload,
        text,
      });
      if (!live()) return;
    }

    try {
      const catalogState = this.catalogManager!.processCatalogObject(obj.payload);

      if (!this.catalogReceived) {
        this.catalogReceived = true;
        this._catalogState = catalogState;
        this._stats.recordCatalogReceived();
        this.watchdog.fulfill('catalog_received');
        this.watchdog.expect('first_media_object', 20_000);
        this.log.info('Catalog received: %d tracks', catalogState.tracks.length);
        if (catalogState.ignoredTracks?.length) {
          this.log.warn('Catalog: ignoring track(s) with unsupported packaging: %s',
            catalogState.ignoredTracks.map((t) => `"${t.name}" (${t.packaging})`).join(', '));
        }
        this.emitCatalogReceived(catalogState);
        if (!live()) return;
        this.maybeStartAnalytics(catalogState);

        if (this.pipelinesCreated) {
          // Pipelines already exist: media was subscribed from knownTracks, or
          // is re-subscribed here after a migration.
          // Initialize QualityController for future ABR switches and validate.
          const previousController = this.qualityController;
          this.qualityController = new QualityController({
            autoQuality: this.config.autoQuality!,
            startLevel: this.config.startLevel!,
            ...(this.config.capLevelToResolution ? { capLevelToResolution: this.config.capLevelToResolution } : {}),
            ...(this.config.initialProgram !== undefined ? { initialProgram: this.config.initialProgram } : {}),
            ...(this.config.preferredLanguage !== undefined ? { preferredLanguage: this.config.preferredLanguage } : {}),
            qualitySwitchCooldownMs: this.config.qualitySwitchCooldownMs!,
            clock: this.clock,
          });
          const selected = this.selectCatalogTracks(catalogState);
          this.validateKnownTracks(catalogState);
          this.alignControllerWithPlayingTracks(previousController);
          this.resumeMigratedMedia(selected);
        } else {
          // Standard path — catalog-first: create pipelines and subscribe
          this.subscribeToMediaTracks(catalogState).catch((err) => {
            if (this.connection !== conn || this.bootstrapGeneration !== gen) return;
            this.log.error('subscribeToMediaTracks failed: %s', err?.message ?? err);
            this.failCatalogPlayback(createPlayerError(
              'fatal', 'player', PlayerErrorCode.LOAD_FAILED,
              `Media subscription failed: ${err?.message ?? err}`,
              err instanceof Error ? { cause: err } : {},
            ));
          });
        }
      } else {
        // A delta (or a re-sent independent catalog) changed the catalog —
        // refresh the cached state so track selection and initRef resolution see
        // delta-added tracks and the preserved root initDataList / protections.
        this.log.info('Catalog updated');
        this.applyCatalogUpdate(catalogState);
      }
    } catch (err) {
      // First catalog failure = fatal (can't proceed without catalog).
      // Subsequent catalog failures = degraded (delta update failed, old catalog still valid).
      const severity: ErrorSeverity = this.catalogReceived ? 'degraded' : 'fatal';
      const code = this.catalogReceived
        ? PlayerErrorCode.CATALOG_DELTA_ERROR
        : PlayerErrorCode.CATALOG_PARSE_ERROR;
      const cause = err instanceof Error ? err : new Error(String(err));
      // Once only: a malformed producer repeats per object, and every emit
      // drives recovery. Size and head separate truncation from a format
      // mismatch.
      this.catalogParseFailures++;
      if (this.catalogParseFailures === 1) {
        this.log.warn(
          'Catalog parse failed (%d bytes, head=%s): %s',
          obj.payload.byteLength,
          JSON.stringify(new TextDecoder().decode(obj.payload.subarray(0, 64))),
          cause.message,
        );
        const error = createPlayerError(severity, 'catalog', code, cause.message, { cause });
        if (severity === 'fatal') this.failCatalogPlayback(error);
        else this.emitError(error);
      }
    }
  }

  // validateKnownTracks → extracted to player-message.ts

  /** @see DESIGN-production-readiness.md §2 (TTFF optimization) */
  private validateKnownTracks(catalog: CatalogState): void {
    if (!this.config.knownTracks) return;
    doValidateKnownTracks(this.config.knownTracks, catalog, this.log);
  }

  /**
   * Create pipelines, CommandDispatcher, and browser adapters from track info.
   *
   * Shared by both the catalog-first path (subscribeToMediaTracks) and the
   * knownTracks TTFF path (load). Sets `pipelinesCreated` flag to prevent
   * double-creation.
   *
   * @see draft-ietf-moq-loc-01 §2.1 (video bitstream → VideoDecoderLike)
   * @see draft-ietf-moq-loc-01 §4.1 (audio → AudioDecoderLike)
   * @see DESIGN-production-readiness.md §2 (TTFF optimization)
   */
  private createPipelinesFromTrackInfo(trackInfo: TrackInfo): void {
    if (this.pipelinesCreated) return;

    const callbacks: PipelineCallbacks = {
      onAttached: () => this.handleCmafMediaSourceAttached(),
      onFirstFrame: () => {
        if (this.mseRebuildAwaitingFrame) {
          this.mseRebuildAwaitingFrame = false;
          this.fulfillCmafBootstrapDeadline('cmaf_first_frame');
          this.log.info('First frame rendered on the rebuilt MediaSource');
          return;
        }
        this._stats.recordFirstFrameRendered();
        this.fulfillCmafBootstrapDeadline('cmaf_first_frame');
        this.log.info('First frame rendered');
        this.emitter.emit('first_frame', { type: 'first_frame' });
      },
      onStallRecovered: (durationMs) => {
        if (this.endRaiseHoldStall(durationMs)) return;
        this._stats.recordStallRecovered(durationMs);
        this.emitter.emit('stall_recovered', { type: 'stall_recovered', durationMs });
      },
      onStall: (durationMs) => {
        if (this.deferRaiseHoldStall(durationMs, callbacks.onStall)) return;
        this._stats.recordStall(durationMs);
        this.emitter.emit('stall', { type: 'stall', durationMs });
        this.lastLocStallUs = this.clock.now();
        this.locHealthyRenderCount = 0;

        this.consecutiveStallCount++;
        this.videoRecoveryActive = true;
        this.videoRecoveryHealthyRenders = 0;
        this.clearStallPark();

        // Jump to live: when stalls persist (3+ consecutive without a
        // rendered frame), the player has fallen behind the live edge.
        // Don't limp through the backlog — flush everything, resubscribe
        // from NOW, and resume from the next keyframe.
        if (this.consecutiveStallCount >= 3) {
          this.consecutiveStallCount = 0;
          this.flushVideoForRecovery();
          this.log.warn('Jump to live: %d consecutive stalls — flushing and resubscribing', 3);

          // Tell relay to restart from live edge
          this.requestFreshSubscriptionStart('video');

          this.emitter.emit('recovery_action', {
            type: 'recovery_action',
            action: { type: 'jump_to_live' },
          });
          return;
        }

        // Relay signals overload via PUBLISH_DONE/TOO_FAR_BEHIND;
        // network bottlenecks produce no server signal, so the player
        // must self-detect via stall rate.
        const action = this.recoveryController?.evaluate({ type: 'stall' as any, durationMs } as any);
        if (action?.type === 'skip_forward') {
          // A delivery gap usually resumes with the group intact; skipping now
          // would discard it and wait for the next keyframe. Skip only if no
          // frame renders within the bound.
          this.stallParkTimer = setTimeout(() => {
            this.stallParkTimer = null;
            if (this._destroyed || this.isTerminalState()) return;
            // A buffered group start plays now: nothing is flushed or re-requested.
            const buffered = this.videoPipeline?.skipToBufferedGroup() ?? null;
            if (buffered !== null) {
              this.syncController?.reset();
              this.log.warn('Stall: moving to buffered group %s', buffered);
              return;
            }
            this.flushVideoForRecovery();
            this.applyStallRecovery(action);
          }, MoqtPlayer.STALL_PARK_MS);
          return;
        }
        this.flushVideoForRecovery();
        if (action) this.applyStallRecovery(action);
      },
      onDecodeError: (mediaType, error) => {
        if (this.stateMachine.state === PlayerState.ERROR) return;
        this._stats.recordDecodeError();

        // MSE playhead-wedge ladder exhausted (Safari frozen-element class):
        // the adapter already tried nudge/pulse/seek — the MediaSource must
        // be rebuilt, which only the application can do (fresh tune-in).
        // FATAL, unlike ordinary decode errors: this is the public signal
        // apps reconnect on.
        // MediaSource.isTypeSupported rejected the codec string — MSE can
        // never be configured on this UA. Fatal (adapter names the mime).
        if (error.name === 'CodecUnsupportedError') {
          this.emitError(createPlayerError(
            'fatal', 'decoder', PlayerErrorCode.CODEC_UNSUPPORTED, error.message,
            { cause: error, context: { mediaType } },
          ));
          if (!this.isTerminalState()) this.transitionState(PlayerState.ERROR);
          this.stopTicking();
          return;
        }

        if (error.name === 'MediaGapUnrecoverableError') {
          // Buffered-gap recovery was unrecoverable: either a hole exceeded
          // the bounded-skip policy, or a bounded skip's landing never
          // resumed playback. Only a MediaSource rebuild (fresh tune-in)
          // recovers.
          //
          // Terminal transaction FIRST, publications LAST: the adapter
          // spends its once-only fatal before calling onError, so no
          // externally supplied code (config.errorFilter, `error` or
          // `state_changed` listeners) may run until state AND ticking are
          // committed — a throwing listener must neither strand live
          // ticking behind a public ERROR state nor censor the other
          // publication. Same applyState/announceState split play()/pause()
          // use; first listener failure rethrows after both attempts.
          const doTransition = !this.isTerminalState();
          const from = this.state;
          if (doTransition) this.applyState(PlayerState.ERROR);
          this.stopTicking();
          let publishFailed = false;
          let publishError: unknown;
          try {
            this.emitError(createPlayerError(
              'fatal', 'decoder', PlayerErrorCode.MEDIA_GAP_UNRECOVERABLE, error.message,
              { cause: error, context: { mediaType } },
            ));
          } catch (publishErr) {
            // Boolean sentinel, payload verbatim: `throw undefined`/`null`
            // are legal and must neither be swallowed nor displaced.
            if (!publishFailed) { publishFailed = true; publishError = publishErr; }
          }
          if (doTransition) {
            try {
              this.announceState(from, PlayerState.ERROR);
            } catch (publishErr) {
              if (!publishFailed) { publishFailed = true; publishError = publishErr; }
            }
          }
          if (publishFailed) throw publishError;
          return;
        }

        if (error.name === 'MediaPipelineFailedError') {
          if (this.rebuildMediaSource(error)) return;
          this.emitError(createPlayerError(
            'fatal', 'decoder', PlayerErrorCode.MEDIA_PIPELINE_FAILED, error.message,
            { cause: error, context: { mediaType } },
          ));
          if (!this.isTerminalState()) this.transitionState(PlayerState.ERROR);
          this.stopTicking();
          return;
        }

        if (error.name === 'PlayheadWedgeError') {
          this.emitError(createPlayerError(
            'fatal', 'decoder', PlayerErrorCode.MEDIA_ELEMENT_WEDGED, error.message,
            { cause: error, context: { mediaType } },
          ));
          // Re-check across a function boundary (defeats stale narrowing from
          // the handler's top guard): an emitError listener may have
          // transitioned re-entrantly (e.g. destroy() → ENDED).
          if (!this.isTerminalState()) {
            this.transitionState(PlayerState.ERROR);
          }
          this.stopTicking();
          return;
        }

        // A codec this browser cannot decode is not a stream fault: leave the
        // track for one that plays rather than reset and retry into it.
        if (mediaType === 'video' && error.name === 'NotSupportedError') {
          this.leaveUndecodableVideo(error);
          return;
        }

        if (mediaType === 'video') {
          this.lastLocDecodeErrorUs = this.clock.now();
          this.locHealthyRenderCount = 0;
        }
        const code = mediaType === 'audio'
          ? PlayerErrorCode.AUDIO_DECODE_ERROR
          : PlayerErrorCode.VIDEO_DECODE_ERROR;
        this.emitError(createPlayerError(
          'degraded', 'decoder', code, error.message, { cause: error, context: { mediaType } },
        ));
        // After a WebCodecs decode error the browser-level decoder resets
        // itself and (for AVC) sets awaitingH264Idr = true. The pipeline's
        // DecoderStateMachine must be brought back to NEEDS_KEYFRAME so it
        // stops feeding delta frames that the decoder silently drops.
        // Without this, the two keyframe gates desync: the pipeline thinks
        // it's in DECODING state while the decoder is waiting for an IDR,
        // causing an indefinite stall.
        if (mediaType === 'video' && this.videoPipeline) {
          this.videoPipeline.reset();
          this.syncController?.reset();
        }
      },
      onFrameRendered: (_captureTimestampUs, actualRenderUs) => {
        this._stats.recordFrameRendered();
        if (this.currentVideoTrack !== undefined) {
          this.reportMeasures?.renderIntervals.frame(this.currentVideoTrack, actualRenderUs);
        }
        this.lastLocFrameUs = this.clock.now();
        this.clearStallPark();
        if (this.videoRecoveryActive) {
          // Pipeline reset(minFreshGroup) rejects stale in-flight objects,
          // so any frame reaching here is genuinely fresh relay data.
          this.videoRecoveryHealthyRenders++;
          if (this.videoRecoveryHealthyRenders >= MoqtPlayer.RECOVERY_HEALTHY_THRESHOLD) {
            this.videoRecoveryActive = false;
            this.videoRecoveryHealthyRenders = 0;
            this.recoveryController?.notifySuccess?.();
            this.consecutiveStallCount = 0;
          }
          return;
        }
        this.recoveryController?.notifySuccess?.();
        this.consecutiveStallCount = 0;
      },
      onFeedback: (fb) => this.handleFeedback(fb),
      onCommand: (cmd) => this.handlePipelineCommand(cmd),
      onEvent: (mediaType, evt) => this.handlePipelineEvent(mediaType, evt),
      onVideoKeyframeWanted: () => this.askVideoNewGroup(),
      onVideoDecoded: (key) => this._stats.recordFrameDecoded(key),
      // A/V skew observability (LOC): record every sample, emit ~1/s.
      onAvSkew: (skewUs) => {
        const skewMs = skewUs / 1000;
        this._stats.recordAvSkew(skewMs);
        const nowMs = performance.now();
        if (nowMs - this.lastSkewEmitMs >= 1000) {
          this.lastSkewEmitMs = nowMs;
          this.emitter.emit('sync_skew', {
            type: 'sync_skew',
            skewMs,
            ewmaMs: this.stats.avSkewEwmaMs ?? skewMs,
          });
        }
      },
    };
    const pipelines = createPipelines(this.config, this.clock, trackInfo, callbacks, this._handshakeRttMs);

    // Store pipeline set in player fields — MUST happen before
    // configurePipelines() because configure() triggers onCommand
    // synchronously, which needs this.commandDispatcher.
    this.videoPipeline = pipelines.videoPipeline;
    this.audioPipeline = pipelines.audioPipeline;
    this.syncController = pipelines.syncController;
    this.recoveryController = pipelines.recoveryController;
    this.commandDispatcher = pipelines.commandDispatcher;
    this.mediaSource = pipelines.mediaSource;
    // Declare playback intent on the newly created adapter. play()/pause() can
    // both happen before the catalog exists, so the adapter created afterwards
    // inherits the player's CURRENT intent. Undeclared means not playing: the
    // player owns startup, the adapter must never start on its own.
    this.mediaSource?.setPlaybackIntent?.(this.playbackIntent ?? false);
    const targetLatencyMs = this.config.targetLatencyMs ?? this.catalogTargetLatencyMs;
    if (targetLatencyMs != null) {
      this.mediaSource?.setTargetAheadSec?.(targetLatencyMs / 1000);
    }
    this.getRenderCushionUs = pipelines.getRenderCushionUs ?? null;
    this.latencyPolicy = pipelines.latencyPolicy ?? null;
    this.applyLocPlayout = pipelines.apply ?? null;

    // Wire MSE stall detection to ABR emergency downshift.
    // CMAF has no pipeline-level stall handler — the MseMediaSource
    // detects stalls directly from the <video> element.
    if (this.mediaSource) {
      this.mediaSource.onStallRecovered = (durationMs) => {
        this._stats.recordStallRecovered(durationMs);
        this.emitter.emit('stall_recovered', { type: 'stall_recovered', durationMs });
      };
      this.mediaSource.onStall = (durationMs, cause) => {
        this.lastMseStallAnyUs = this.clock.now();
        // A media-gap report is an already-elapsed interval, not a detection
        // latency, and nothing will later complete it.
        if (cause === 'media-gap') this._stats.recordResolvedStall(durationMs);
        else this._stats.recordStall(durationMs);
        this.emitter.emit('stall', { type: 'stall', durationMs, ...(cause ? { cause } : {}) });

        // A media-gap stall is missing SOURCE media the adapter already
        // skipped — not a bandwidth signal. Count it, never downshift on it.
        if (cause === 'media-gap') return;
        // Nor is a hidden page's stall; the buffer check still acts on real starvation.
        if (this.documentHidden()) return;
        this.lastMseStallUs = this.clock.now();

        // Don't cascade downshifts while a switch is already in flight.
        // Each switch needs time for the relay to deliver the new track's
        // first keyframe. Rapid cascading (4 switches in <2s) means no
        // track ever gets a chance to deliver — changeType() keeps wiping
        // the decoder before data arrives.
        if (this.pendingVideoSwitch || this.switchInProgress || this.videoSwitchStarting) return;

        // Emergency downshift: non-mutating peek, deferred commit.
        if (this.qualityController && this.bufferAbrController) {
          const newTrack = this.emergencyDownTarget();
          if (newTrack) {
            this.noteAbrDownshift(this.clock.now(), true);
            this.log.warn('MSE stall %dms → emergency downshift to %s', durationMs, newTrack.name);
            this.selectVideoTrack(newTrack.name, 'recovery', 'downshift').catch((err) => {
              this.log.warn('Stall downshift to "%s" failed: %s', newTrack.name, err);
            });
          }
        }
      };

      // Buffered-hole gap-jump: the adapter skipped missing source media.
      // Surface it as stats + a typed public event (apps subscribe to the
      // player event; the adapter slot has exactly one owner — this one).
      this.mediaSource.onGapJump = (info) => {
        this._stats.recordGapJump();
        this.log.warn(
          'MSE gap-jump (%s): skipped %ss hole %ss -> %ss (waited %sms)',
          info.reason, info.holeSec.toFixed(2), info.from.toFixed(2), info.to.toFixed(2), info.waitedMs.toFixed(0),
        );
        this.emitter.emit('gap_jump', {
          type: 'gap_jump',
          from: info.from, to: info.to, holeStart: info.holeStart,
          holeSec: info.holeSec, waitedMs: info.waitedMs, reason: info.reason,
        });
      };
    }

    // Configure pipelines (triggers decoder configure commands)
    // @see draft-ietf-moq-loc-01 §2.3.2.1 (Video Config)
    configurePipelines(pipelines, trackInfo);

    // CMAF init-source state machine: register each selected CMAF track.
    // Inline initData satisfies the entry immediately; initTrack deliveries
    // and in-band ftyp+moov objects satisfy on arrival. initialize() fires
    // exactly once, when every selected track has bytes — never with empty
    // init data. (initData on TrackInfo is base64, CatalogTrack §5.1.20;
    // selection-time validation already rejected undecodable/empty values.)
    if (this.mediaSource && !this.cmafInitialized) {
      const decodeBase64 = (b64: string): Uint8Array =>
        Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      this.cmafPendingInit = {};
      if (trackInfo.video && this.usesMse(trackInfo.video.packaging) && trackInfo.video.codec) {
        this.cmafPendingInit.video = {
          codec: trackInfo.video.codec,
          bytes: trackInfo.video.initData ? decodeBase64(trackInfo.video.initData) : null,
        };
      }
      if (trackInfo.audio && this.usesMse(trackInfo.audio.packaging) && trackInfo.audio.codec) {
        this.cmafPendingInit.audio = {
          codec: trackInfo.audio.codec,
          bytes: trackInfo.audio.initData ? decodeBase64(trackInfo.audio.initData) : null,
        };
      }
      this.maybeApplyCmafInit();
    }

    this.pipelinesCreated = true;
  }

  // ─── CMAF init-source state machine ─────────────────────────────────

  /**
   * Record init bytes for a selected CMAF track from any valid source
   * (initTrack delivery or in-band ftyp+moov). First source wins per
   * track; initialization happens when all selected tracks are satisfied.
   */
  private supplyCmafInitBytes(mediaType: 'video' | 'audio', bytes: Uint8Array): void {
    if (this.cmafInitialized) return;
    const entry = this.cmafPendingInit?.[mediaType];
    if (!entry || entry.bytes) return;
    entry.bytes = bytes;
    this.maybeApplyCmafInit();
  }

  /**
   * Initialize MSE + assembler once EVERY selected CMAF track has init
   * bytes. Called from pipeline creation (inline initData), initTrack
   * delivery, and in-band init detection. The single call site guarantees
   * the adapter's one-shot initialize() always receives the complete
   * config (split video/audio init sources initialize together).
   */
  private maybeApplyCmafInit(): void {
    if (this.cmafInitialized || !this.cmafPendingInit || !this.mediaSource) return;
    const kinds: Array<'video' | 'audio'> = ['video', 'audio'];
    const entries = kinds
      .map((mt) => [mt, this.cmafPendingInit![mt]] as const)
      .filter((pair): pair is readonly [('video' | 'audio'), { codec: string; bytes: Uint8Array | null }] => pair[1] !== undefined);
    if (entries.length === 0) return;
    if (entries.some(([, e]) => !e.bytes || e.bytes.byteLength === 0)) return; // still collecting

    const msConfig: {
      video?: { codec: string; initData: Uint8Array };
      audio?: { codec: string; initData: Uint8Array };
    } = {};
    for (const [mt, e] of entries) msConfig[mt] = { codec: e.codec, initData: e.bytes! };

    // ALL-OR-NOTHING contract: `false` means the adapter rejected the config
    // (unsupported codec / invalid init), surfaced reasons via onError
    // (which map to fatal player errors), and stayed un-latched. The player
    // must NOT mark CMAF initialized or build the assembler on failure —
    // the bootstrap deadline remains the backstop if no fatal fired.
    if (this.mediaSource.initialize(msConfig) === false) {
      this.log.warn('CMAF initialize rejected by the media source adapter — not marking initialized');
      return;
    }
    this.cmafInitialized = true;
    this.cmafVideoSynced = false; // wait for a keyframe after init
    // Record the codec for change-type detection on future switches.
    // (Audio codec switches aren't currently exposed in the API.)
    if (this.cmafPendingInit.video?.codec) this.currentVideoCodec = this.cmafPendingInit.video.codec;

    this.buildCmafAssembler();
    // Hand init bytes to the assembler so its strip path can fall back to
    // trex defaults for streams without tfhd sample defaults.
    for (const [mt, e] of entries) this.cmafAssembler?.setInitSegment?.(mt, e.bytes!);

    this._stats.recordDecoderConfigured();
    this.fulfillCmafBootstrapDeadline('cmaf_init');
    if (this.config.cmafBootstrapTimeoutMs! > 0) {
      // Second bootstrap deadline: initialized but never rendered a frame
      // (codec/init mismatch class) must not be a silent black player.
      // Renewed on each video segment arrival in buildCmafAssembler's
      // onSegment (bounded by cmafFirstFrameMaxWaitMs) so a fixed 10s
      // deadline from here doesn't misfire while delivery is healthy but
      // startup buffering legitimately takes longer (e.g. long-haul RTT).
      this.cmafFirstFrameDeadlineStartedAt = Date.now();
      this.expectCmafBootstrapDeadline('cmaf_first_frame', this.config.cmafBootstrapTimeoutMs!);
    }
    this.log.info('CMAF MediaSource initialized (%s)',
      entries.map(([mt, e]) => `${mt}=${e.bytes!.byteLength}B`).join(' '));
  }

  /**
   * Recover a failed MSE pipeline in-session: rebuild the MediaSource once and
   * re-initialize from the retained init segments, without audio when audio
   * failed and video can play alone. False when no rebuild applies.
   */
  private rebuildMediaSource(error: Error & { mediaType?: 'video' | 'audio' }): boolean {
    const ms = this.mediaSource;
    const pending = this.cmafPendingInit;
    if (this.mseRebuilt || !ms?.rebuild || !pending || !this.cmafInitialized) return false;
    this.mseRebuilt = true;
    const dropAudio = error.mediaType === 'audio' && pending.audio !== undefined && pending.video !== undefined;
    if (dropAudio) {
      this.mseAudioDropped = error.message;
      delete pending.audio;
    }
    this.log.warn('%s; rebuilding the MediaSource%s', error.message, dropAudio ? ' without audio' : '');
    this.cmafAssembler?.destroy();
    this.cmafAssembler = null;
    this.cmafInitialized = false;
    this.cmafVideoSynced = false;
    for (const decoder of this.locmafDecoders.values()) decoder.reset();
    ms.rebuild();
    this._stats.cancelStall();
    this.mseRebuildAwaitingFrame = true;
    this.maybeApplyCmafInit();
    this.emitError(createPlayerError(
      'degraded', 'decoder', PlayerErrorCode.MEDIA_PIPELINE_FAILED,
      dropAudio ? `Audio disabled, playing video only: ${error.message}` : `MediaSource rebuilt: ${error.message}`,
      { cause: error, context: { mediaType: error.mediaType, recovery: dropAudio ? 'video-only' : 'rebuilt' } },
    ));
    return true;
  }

  /**
   * The CMAF MediaSource just attached (MSE `sourceopen` → SourceBuffers).
   * If media was held while unattached, everything the assembler had seen
   * was dropped before MSE: start its timeline over on what will actually be
   * appended (re-seeding the init segments it needs for timescales/trex) and
   * wait for the next group start so the first appended video sample is a
   * keyframe — i.e. resume at the live edge.
   */
  private handleCmafMediaSourceAttached(): void {
    if (!this.cmafHoldingForAttach) return;
    this.cmafHoldingForAttach = false;
    this.cmafAssembler?.reset();
    this.cmafCaptures.clear();
    this.resetVideoLag();
    if (this.cmafPendingInit) {
      for (const mt of ['video', 'audio'] as const) {
        const bytes = this.cmafPendingInit[mt]?.bytes;
        if (bytes) this.cmafAssembler?.setInitSegment?.(mt, bytes);
      }
    }
    this.cmafVideoSynced = false;
    // Held LOCMAF objects never reached their decoders: restart each group reference.
    for (const decoder of this.locmafDecoders.values()) decoder.reset();
    this.log.info('[CMAF] MediaSource attached — resuming at the next group start (live edge)');
  }

  /** Whether a DOM document exists and is currently hidden (background tab). */
  private documentHidden(): boolean {
    const doc = (globalThis as { document?: { visibilityState?: string } }).document;
    return doc?.visibilityState === 'hidden';
  }

  /** Recovery waits for a visible page: autoResume is off and the document is hidden. */
  private holdWhileHidden(): boolean {
    return this.config.autoResume === false && this.documentHidden();
  }

  /** Run `resume` once the page is visible, on the session current now; one pending at a time. */
  private resumeWhenVisible(resume: () => void): void {
    this.cancelResumeWhenVisible();
    const doc = (globalThis as { document?: EventTarget }).document;
    if (!doc) return;
    const conn = this.connection;
    const listener = (): void => {
      if (this.documentHidden()) return;
      this.cancelResumeWhenVisible();
      if (this._destroyed || this.isTerminalState() || this.connection !== conn) return;
      resume();
    };
    this.mediaResumeListener = listener;
    doc.addEventListener('visibilitychange', listener);
  }

  private cancelResumeWhenVisible(): void {
    if (!this.mediaResumeListener) return;
    const doc = (globalThis as { document?: EventTarget }).document;
    doc?.removeEventListener('visibilitychange', this.mediaResumeListener);
    this.mediaResumeListener = null;
  }

  /** Suspend a CMAF bootstrap deadline while the document is hidden. */
  private deferCmafFirstFrameDeadline(timeoutMs: number): void {
    if (this.cmafFirstFrameDeferredTimeoutMs === undefined) {
      this.log.warn(
        'CMAF bootstrap deferred: document is hidden (background tab) — the browser '
        + 'defers media loading until the tab is visible; waiting for cmaf_first_frame');
    }
    this.watchdog.fulfill('cmaf_first_frame');
    this.cmafFirstFrameDeferredTimeoutMs = timeoutMs;
    if (this.cmafFirstFrameDeadlineStartedAt !== undefined
        && this.cmafFirstFrameHiddenAt === undefined) {
      this.cmafFirstFrameHiddenAt = Date.now();
    }
    this.installVisibilityListener();
  }

  /** Arm a CMAF deadline, or park it immediately when the document is hidden. */
  private expectCmafBootstrapDeadline(event: string, timeoutMs: number): void {
    if (event === 'cmaf_first_frame') {
      this.installVisibilityListener();
      if (this.documentHidden()) {
        this.deferCmafFirstFrameDeadline(timeoutMs);
        return;
      }
    }
    this.watchdog.expect(event, timeoutMs);
  }

  /** Fulfill a CMAF deadline and release its visibility bookkeeping. */
  private fulfillCmafBootstrapDeadline(event: string): void {
    this.watchdog.fulfill(event);
    if (event === 'cmaf_first_frame') {
      this.cmafFirstFrameDeferredTimeoutMs = undefined;
      this.cmafFirstFrameDeadlineStartedAt = undefined;
      this.cmafFirstFrameHiddenAt = undefined;
    }
    this.removeVisibilityListenerIfIdle();
  }

  private installVisibilityListener(): void {
    if (this.visibilityListener) return;
    const doc = (globalThis as { document?: EventTarget }).document;
    if (!doc) return;
    this.visibilityListener = () => {
      if (this.documentHidden()) {
        if (this.watchdog.activeExpectations.includes('cmaf_first_frame')) {
          this.deferCmafFirstFrameDeadline(this.config.cmafBootstrapTimeoutMs!);
        }
        return;
      }
      if (this.cmafFirstFrameHiddenAt !== undefined
          && this.cmafFirstFrameDeadlineStartedAt !== undefined) {
        this.cmafFirstFrameDeadlineStartedAt += Date.now() - this.cmafFirstFrameHiddenAt;
        this.cmafFirstFrameHiddenAt = undefined;
      }
      const timeoutMs = this.cmafFirstFrameDeferredTimeoutMs;
      this.cmafFirstFrameDeferredTimeoutMs = undefined;
      if (timeoutMs !== undefined) {
        this.log.info('Document visible — re-arming CMAF bootstrap deadline cmaf_first_frame (%dms)', timeoutMs);
        this.watchdog.expect('cmaf_first_frame', timeoutMs);
      }
      this.removeVisibilityListenerIfIdle();
    };
    doc.addEventListener('visibilitychange', this.visibilityListener);
  }

  private removeVisibilityListenerIfIdle(): void {
    const active = this.watchdog.activeExpectations;
    if (this.cmafFirstFrameDeferredTimeoutMs === undefined
        && !active.includes('cmaf_first_frame')) {
      this.removeVisibilityListener();
    }
  }

  private removeVisibilityListener(): void {
    if (!this.visibilityListener) return;
    const doc = (globalThis as { document?: EventTarget }).document;
    doc?.removeEventListener('visibilitychange', this.visibilityListener);
    this.visibilityListener = null;
  }

  /** Capture time (µs) of the CMAF video frame at `mediaTimeSec`, or null when unknown. */
  cmafCaptureUsAt(mediaTimeSec: number): number | null {
    return this.cmafCaptures.captureUsAt(mediaTimeSec);
  }

  private noteCmafCapture(mediaType: string, obj: MoqtObject, times: CaptureTimes | undefined): void {
    if (mediaType !== 'video' || obj.kind !== 'data') return;
    const picked = pickCaptureTime(times);
    if (picked) this.cmafCaptures.noteCapture(BigInt(obj.groupId), picked.us);
  }

  /** Create the moof+mdat assembler wired to the MediaSource (single site). */
  private buildCmafAssembler(): void {
    const ms = this.mediaSource!;
    this.cmafCaptures.clear();
    this.resetVideoLag();
    const timestampOffsetSet = { video: false, audio: false };
    if (!this.config.createCmafAssembler) {
      throw new Error('CMAF tracks require createCmafAssembler in MoqtPlayerConfig');
    }
    this.cmafAssembler = this.config.createCmafAssembler({
      onSegment: (mediaType: 'video' | 'audio', segment: Uint8Array, segTrackName: string, groupId: bigint, presentationStartSec?: number) => {
        if (mediaType === 'audio' && this.mseAudioDropped !== null) return;
        if (mediaType === 'video' && presentationStartSec !== undefined) {
          this.cmafCaptures.noteSegment(groupId, presentationStartSec);
          if (segTrackName === this.qualityController?.currentVideoTrack?.name) {
            this.recordVideoLag(segTrackName, presentationStartSec * 1_000_000, this.clock.now());
          }
        }
        if (!timestampOffsetSet[mediaType]) {
          timestampOffsetSet[mediaType] = true;
          if ('setTimestampOffset' in ms) {
            (ms as { setTimestampOffset: (t: string, o: number) => void }).setTimestampOffset(mediaType, 0);
          }
        }
        ms.appendChunk(mediaType, segment, segTrackName, groupId);
        this.renewCmafFirstFrameDeadline(mediaType);
      },
      onDiscontinuity: (mediaType, trackName) => {
        if (mediaType === 'video') {
          this.cmafCaptures.clear();
          this.resetVideoLag();
        }
        if ('clearTimeline' in ms) {
          (ms as { clearTimeline: (t: string, tn: string) => void }).clearTimeline(mediaType, trackName);
        }
      },
      // Bound how long out-of-order media may wait for a missing frame.
      audioAheadMs: () => ('getBufferAheadMsByKind' in ms
        ? (ms as { getBufferAheadMsByKind: () => { audio: number | null } }).getBufferAheadMsByKind().audio
        : null),
      videoAheadMs: () => ('getBufferAheadMsByKind' in ms
        ? (ms as { getBufferAheadMsByKind: () => { video: number | null } }).getBufferAheadMsByKind().video
        : null),
    });
  }

  /**
   * Renew the `cmaf_first_frame` watchdog deadline on a video segment
   * arrival, as long as media is still flowing.
   *
   * A fixed 10s deadline measured only from `cmaf_init` treats "delivery is
   * healthy but startup buffering needs more time" (observed on long-haul
   * RTT paths) the same as "nothing is arriving at all" — firing a fatal
   * `CMAF_INIT_TIMEOUT` and tearing the player down to `ERROR` even though
   * the underlying transport is fine and a frame would render moments later.
   *
   * Only renews while the expectation is still pending (a no-op after
   * `onFirstFrame` has already fulfilled it) and only within
   * `cmafFirstFrameMaxWaitMs` of the original `cmaf_init` — past that
   * ceiling, renewal stops so a genuinely broken decode path (segments
   * arriving, appendBuffer succeeding, but the browser never painting a
   * frame) still surfaces as fatal rather than buffering forever.
   */
  private renewCmafFirstFrameDeadline(mediaType: 'video' | 'audio'): void {
    if (mediaType !== 'video') return;
    if (!this.config.cmafBootstrapTimeoutMs || this.config.cmafBootstrapTimeoutMs <= 0) return;
    if (!this.watchdog.activeExpectations.includes('cmaf_first_frame')) return;

    const maxWaitMs = this.config.cmafFirstFrameMaxWaitMs!;
    const elapsed = Date.now() - (this.cmafFirstFrameDeadlineStartedAt ?? Date.now());
    if (elapsed >= maxWaitMs) return;

    this.expectCmafBootstrapDeadline('cmaf_first_frame', this.config.cmafBootstrapTimeoutMs);
  }

  /**
   * Whether a payload has the shape of an ISO-BMFF initialization segment:
   * a top-level `moov` box, optionally preceded by non-media boxes (ftyp,
   * styp, free, ...). Media payloads (moof/mdat before any moov), truncated
   * boxes, and garbage are rejected — a first-box-only sniff would classify
   * partial or malformed bytes as init and defer the real failure to the
   * "no first frame" deadline with a misleading message.
   */
  private static looksLikeCmafInitSegment(payload: Uint8Array): boolean {
    const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    let offset = 0;
    for (let i = 0; i < 16 && offset + 8 <= payload.byteLength; i++) {
      const type = String.fromCharCode(
        payload[offset + 4]!, payload[offset + 5]!, payload[offset + 6]!, payload[offset + 7]!);
      if (!/^[a-zA-Z0-9 ]{4}$/.test(type)) return false; // not a box structure
      if (type === 'moof' || type === 'mdat') return false; // media, not init
      let size = dv.getUint32(offset);
      if (size === 1) { // 64-bit largesize
        if (offset + 16 > payload.byteLength) return false;
        const big = dv.getBigUint64(offset + 8);
        if (big > BigInt(Number.MAX_SAFE_INTEGER)) return false;
        size = Number(big);
      }
      if (size < 8 || offset + size > payload.byteLength) return false; // truncated/malformed
      if (type === 'moov') return true; // a COMPLETE top-level moov: init segment
      offset += size;
    }
    return false; // no top-level moov found
  }

  /**
   * A CMAF media object arrived before initialization. An in-band init
   * segment (ftyp+moov) IS a valid init source (common fMP4-over-MoQ
   * publisher pattern); moof/mdat before init is dropped loudly (once per
   * track) and arms the bootstrap deadline so a missing init segment can
   * never present as a silent black player.
   */
  private handlePreInitCmafObject(
    mediaType: 'video' | 'audio',
    trackName: string,
    payload: Uint8Array,
  ): void {
    if (MoqtPlayer.looksLikeCmafInitSegment(payload)) {
      this.log.info('[CMAF] in-band init segment on "%s" (%s, %dB)',
        trackName, mediaType, payload.byteLength);
      // Cache for codec-changing switches, same as initTrack deliveries.
      this.initSegmentByTrack.set(trackName, payload);
      this.supplyCmafInitBytes(mediaType, payload);
      return;
    }
    const firstBox = payload.byteLength >= 8
      ? String.fromCharCode(payload[4]!, payload[5]!, payload[6]!, payload[7]!)
      : '(short)';
    const key = `${mediaType}:${trackName}`;
    if (!this.cmafPreInitDropWarned.has(key)) {
      this.cmafPreInitDropWarned.add(key);
      this.log.warn('[CMAF] dropping %s "%s" media before init (first box "%s") — '
        + 'waiting for initData/initTrack/in-band init segment',
        mediaType, trackName, firstBox);
    }
    if (!this.cmafInitDeadlineArmed && this.config.cmafBootstrapTimeoutMs! > 0) {
      this.cmafInitDeadlineArmed = true;
      this.expectCmafBootstrapDeadline('cmaf_init', this.config.cmafBootstrapTimeoutMs!);
    }
  }

  /** Select a catalog switching set, or adopt an already-active known track. */
  private selectCatalogTracks(catalog: CatalogState) {
    const activeSubscription = [...this.activeSubscriptions.values()].find(sub => sub.mediaType === 'video');
    const activeVideo = activeSubscription && catalog.tracks.find(t => t.role === 'video' && t.name === activeSubscription.trackName);
    // Pre-known subscriptions are already active: catalog arrival must describe
    // their view and program, not choose another one behind their back. The
    // other views stay listed for a later selectView.
    const selected = this.qualityController!.selectInitialTracks(catalog, defined({
      videoAltGroup: activeVideo ? undefined : this.config.videoAltGroup,
      videoConstraints: this.config.videoConstraints,
      audioConstraints: this.config.audioConstraints,
      ...(this.config.disableVideo ? { disableVideo: true } : {}),
      ...(this.config.disableAudio ? { disableAudio: true } : {}),
    }));
    if (activeVideo) {
      this.qualityController!.commitVideoTrack(activeVideo.name);
      this.syncBufferAbrController();
      return { ...selected, video: activeVideo };
    }
    this.syncBufferAbrController();
    return selected;
  }

  /** Keep both ABR controllers on the committed track and codec family. */
  private syncBufferAbrController(): void {
    const alts = this.qualityController?.alternatives ?? [];
    this.bufferAbrController = alts.length > 1 ? new BufferBasedController({
      clock: this.clock,
      ladder: alts.map(t => ({ name: t.name, bitrateKbps: (t.bitrate ?? 0) / 1000 })),
      initialIndex: this.qualityController!.currentIndex,
      lowThresholdUs: 500_000,
      highThresholdUs: 4_000_000,
    }) : null;
  }

  /** Subscribe to selected media tracks in parallel through beforeSubscribe. */
  private async subscribeToMediaTracks(catalog: CatalogState): Promise<void> {
    const conn = this.connection;
    const gen = this.bootstrapGeneration;
    const live = (): boolean => !this._destroyed && !this.isTerminalState()
      && this.subscriptionManager !== null && this.connection === conn && this.bootstrapGeneration === gen;
    if (!conn || !live()) return;
    this._mediaSubsExpected = 0;
    this._mediaSubsOk = 0;
    this._mediaSubsFailed = 0;
    const selected = this.selectCatalogTracks(catalog);

    // ── CMAF bootstrap validation: fail BEFORE any media SUBSCRIBE ──
    // A selected CMAF track with no codec string, or inline initData that
    // is not valid base64 / decodes to zero bytes, can never configure
    // MSE — subscribing would produce media with nowhere to go (the old
    // "clean subscribe, silent black player" failure). Absent init is
    // FINE: initTrack or an in-band ftyp+moov may still provide it, under
    // the bootstrap deadline.
    const cmafSelections: Array<['video' | 'audio', CatalogTrack | undefined]> =
      [['video', selected.video], ['audio', selected.audio]];
    for (const [mediaType, track] of cmafSelections) {
      if (!track || !isMsePackaging(track.packaging)) continue;
      let reason: string | null = null;
      if (!track.codec) {
        reason = 'no codec string';
      } else {
        // Validate the RESOLVED inline init (track.initData or an initRef that
        // resolves to a root inline initDataList entry) — same CMAF_INIT_INVALID
        // class for bad base64 / empty bytes from either source.
        try {
          this.decodeResolvedInlineInitData(track);
        } catch (err) {
          reason = err instanceof Error ? err.message : String(err);
        }
      }
      if (reason) {
        this.failCatalogPlayback(createPlayerError(
          'fatal', 'catalog', PlayerErrorCode.CMAF_INIT_INVALID,
          `CMAF track "${track.name}" (${mediaType}): ${reason} — cannot configure MSE`,
          { context: { trackName: track.name, mediaType } },
        ));
        return;
      }
    }

    // Record initial quality info for stats
    this._stats.setTrackInfo(
      selected.video ? defined({
        codec: selected.video.codec,
        bitrate: selected.video.bitrate,
        width: selected.video.width,
        height: selected.video.height,
      }) : undefined,
      selected.audio ? defined({ codec: selected.audio.codec }) : undefined,
    );
    if (selected.video?.targetLatency !== undefined) {
      this._stats.setTargetLatency(selected.video.targetLatency);
      this.catalogTargetLatencyMs = selected.video.targetLatency;
    }

    // §9.2.2: options for init and timeline tracks, which are needed however old they are.
    const { deliveryTimeout: _mediaOnly, ...configured } = buildSubscribeOptions(this.config) ?? {};
    const subscribeOptions = Object.keys(configured).length > 0 ? configured : undefined;

    // ── Create pipelines from SELECTED track info ─────────────────
    // Use the quality controller's selected tracks (not the first
    // catalog tracks) — codec / resolution / initData must match the
    // subscription or the decoder will be mis-configured.
    const videoPackaging: TrackPackaging = mediaTrackPackaging(selected.video?.packaging);
    const audioPackaging: TrackPackaging = mediaTrackPackaging(selected.audio?.packaging);

    this.createPipelinesFromTrackInfo({
      video: selected.video ? defined({
        codec: selected.video.codec,
        width: selected.video.width,
        height: selected.video.height,
        initData: this.pipelineInitData(selected.video),
        initTrack: selected.video.initTrack,
        packaging: videoPackaging,
      }) : undefined,
      audio: selected.audio ? defined({
        codec: selected.audio.codec,
        samplerate: selected.audio.samplerate,
        channels: selected.audio.channelConfig ? Number(selected.audio.channelConfig) : undefined,
        initData: this.pipelineInitData(selected.audio),
        initTrack: selected.audio.initTrack,
        packaging: audioPackaging,
      }) : undefined,
      isLive: selected.video?.isLive === true || selected.audio?.isLive === true,
      ...(this.catalogTargetLatencyMs != null ? { targetLatencyMs: this.catalogTargetLatencyMs } : {}),
    });

    // ── Subscribe to selected tracks (parallel) ──────────────────
    // §9.5: Multiple SUBSCRIBEs can be in-flight simultaneously.

    const tracks: Array<{ name: string; mediaType: 'video' | 'audio'; packaging: TrackPackaging }> = [];
    if (selected.video) tracks.push({ name: selected.video.name, mediaType: 'video', packaging: videoPackaging });
    if (selected.audio) tracks.push({ name: selected.audio.name, mediaType: 'audio', packaging: audioPackaging });

    await Promise.all(tracks.map(async ({ name, mediaType, packaging }) => {
      // Guard: if destroyed during async subscription, bail out
      if (!live()) return;

      // §5.1: Run through beforeSubscribe hook — null cancels the subscription
      const intent = this.hooks.beforeSubscribe.run({ trackName: name, mediaType });
      if (!intent || !live()) return;
      this._mediaSubsExpected++;

      const nsBytes = encodeNamespace(this.config.namespace, this.enc);
      const nameBytes = this.enc.encode(name);
      // Live media defaults to NextGroupStart (start at keyframe boundary).
      // Non-live/VOD defaults to AbsoluteStart {0,0} (start from beginning).
      const track = mediaType === 'video' ? selected.video : selected.audio;

      // Warm start (§5.1.3): a live LOC track subscribes with the Largest
      // Object filter so a relative Joining FETCH can prepend the current
      // group's head (issued below). MSE packagings cannot take that backlog
      // (see cmafBootstrap notes): their live video asks for a new group
      // instead (NEW_GROUP_REQUEST 0, §10.2.13), which a publisher with
      // dynamic groups honours and any other ignores. Non-live tracks already
      // start from group 0. Config validation guarantees any explicit
      // subscriptionFilter is LargestObject when warm start is on.
      const warmStartAsked = this.config.warmStartCurrentGroup === true && track?.isLive === true;
      const warmStart = warmStartAsked && !isMsePackaging(packaging);
      const newGroupRequest = warmStartAsked && isMsePackaging(packaging)
        && mediaType === 'video' && conn.draftVersion !== 14;
      if (newGroupRequest) this.log.info('[warm-start] %s track "%s" asks for a new group', packaging, name);
      // Warm start overrides ONLY the filter — configured subscribe options
      // (deliveryTimeout, subscriberPriority, groupOrder) are preserved.
      // draft 22: the SUBSCRIBE itself asks for the current group as a fill.
      const warmFill = warmStart && isDraft22(conn.draftVersion);
      const mediaOptions = {
        ...(warmStart
          ? {
            ...this.mediaSubscribeOptions(true, warmFill),
            subscriptionFilter: { type: 'LargestObject' as const },
          }
          : this.mediaSubscribeOptions(track?.isLive === true)),
        ...(newGroupRequest ? { newGroupRequest: 0n } : {}),
      };
      // Pre-send ownership (§9.10): register inside onRequestId — a
      // zero-latency SUBSCRIBE_OK must find the pending entry already in place. Adapters
      // that don't invoke the callback fall back to post-await registration.
      const connAtSubscribe = conn;
      const wireDetail = `ns=${namespaceDisplay(this.config.namespace)}`
        + ` nsFields=${nsBytes.length} nsHex=${nsBytes.map(hexBytes).join('/')}`
        + ` track="${name}" trackHex=${hexBytes(nameBytes)}`
        + ` filter=${(mediaOptions as { subscriptionFilter?: { type?: string } }).subscriptionFilter?.type ?? 'default'}`
        + ` packaging=${packaging}${warmStart ? ' warmStart' : ''}${newGroupRequest ? ' newGroupRequest=0' : ''}`;
      let subRegistered = false;
      const registerMediaSub = (reqIdBigInt: bigint): void => {
        if (subRegistered) return;
        subRegistered = true;
        if (!live()) throw new Error('Media subscription retired before emission');
        this.pendingAliasBinds.add(reqIdBigInt);
        this.activeSubscriptions.set(reqIdBigInt, { trackName: name, mediaType, trackAlias: null });
        this.pendingMediaSubs.set(reqIdBigInt, { trackName: name, mediaType, packaging, ...this.catalogInitConfig(name) });
        this.recordMediaSubWire(reqIdBigInt, wireDetail);
        this.log.info('SUBSCRIBE media reqId=%s %s', reqIdBigInt.toString(), wireDetail);
      };
      let registeredId: bigint | null = null;
      let reqIdBigInt: bigint;
      try {
        const reqId = await conn.subscribe(nsBytes, nameBytes,
          this.counted(conn, 'subscribe', nameBytes, { ...mediaOptions, onRequestId: (id: bigint) => { registeredId = id; registerMediaSub(id); } } as never));
        reqIdBigInt = BigInt(reqId);
        if (!live()) {
          if (registeredId === null) void this.unsubscribeOn(conn, reqIdBigInt).catch(() => { /* best effort */ });
          return;
        }
        registerMediaSub(reqIdBigInt);
      } catch (err) {
        // The send failed AFTER pre-send registration: undo the ownership so
        // no pending ownership survives a request the
        // peer never (usably) received.
        if (registeredId !== null) {
          this.retireMediaSubscription(registeredId, connAtSubscribe);
        }
        throw err;
      }

      // Re-check after await — destroy() may have been called
      if (!live()) return;

      if (warmFill) {
        // The fill stream carries the SUBSCRIBE's Request ID: route it under
        // that ID like a warm-start joining FETCH (parked until the alias binds).
        this.registerMediaFetch(reqIdBigInt, {
          trackName: name, mediaType, subscriptionRequestId: reqIdBigInt, trackAlias: null, warmStart: true,
        });
        if (this.config.deliveryTimeoutMs !== undefined) this.applyDeliveryTimeout(reqIdBigInt);
        this.log.info('[warm-start] fill requested on subscribe %s for %s "%s"', reqIdBigInt, mediaType, name);
      } else if (warmStart) {
        // §9.16.2 / §10.12.2: a Joining Fetch may reference a PENDING
        // subscription, so this is issued immediately after SUBSCRIBE without
        // awaiting SUBSCRIBE_OK. Registering the fetch under the LIVE track's
        // alias routes its objects through the same pipeline as live delivery
        // (onDataStream → fetchStreamAliases → onObject remap). Failure here
        // is never fatal — playback continues live-only from the next group.
        try {
          const connAtCall = conn;
          // Pre-send ownership: register inside `onRequestId` (invoked by the
          // adapter between allocation and emission) so a zero-latency
          // response or data stream can never beat the registration. The
          // teardown/migration guard runs inside the callback too — it fires
          // synchronously within this call, but the guard keeps the ownership
          // rule uniform. Adapters that don't invoke the callback fall back
          // to post-await registration (the historical behavior).
          let registered = false;
          let warmFetchId: bigint | null = null;
          const registerWarmFetch = (id: bigint): void => {
            if (registered) return;
            if (!live() || this.connection !== connAtCall) {
              this.log.debug('[warm-start] joining FETCH %s completed after teardown/migration — ignored', id);
              registered = true; // suppress the post-await fallback too
              return;
            }
            registered = true;
            warmFetchId = id;
            this.registerMediaFetch(id, {
              trackName: name, mediaType, subscriptionRequestId: reqIdBigInt, trackAlias: null, warmStart: true,
            });
          };
          try {
            const fetchReqId = await conn.joiningFetch(this.counted(conn, 'fetch', undefined, {
              joiningFetchType: 'relative',
              joiningRequestId: reqIdBigInt,
              joiningStart: 0n,
              onRequestId: registerWarmFetch,
            } as never));
            registerWarmFetch(BigInt(fetchReqId));
            this.log.info('[warm-start] joining FETCH requestId=%s for %s "%s" (subscribe %s)',
              fetchReqId, mediaType, name, reqIdBigInt);
          } catch (err) {
            // The send failed AFTER pre-send registration: reclaim the fetch
            // ownership, or a phantom activeFetches entry could alias-route
            // raced traffic for a request that was reported as failed.
            if (warmFetchId !== null && this.connection === connAtCall) {
              // Tombstone the request: late traffic quarantines (dropped, not
              // parked unowned) until the session boundary reclaims it.
              this.quarantineFetchRequest(warmFetchId);
            }
            throw err;
          }
        } catch (err) {
          this.log.warn('[warm-start] joining FETCH failed for "%s" — continuing live-only: %s',
            name, err instanceof Error ? err.message : String(err));
        }
      }

      if (!live()) return;
      this.log.info('Subscribe %s "%s" requestId=%s', mediaType, name, reqIdBigInt);
      this.emitter.emit('track_subscribed', {
        type: 'track_subscribed',
        trackName: name,
        mediaType,
        requestId: reqIdBigInt,
      });
    }));
    if (!live()) return;

    // ── Auto-subscribe to mediatimeline track (§7.2) ──────────────
    // §7: A mediatimeline track provides PTS→location mapping for seek.
    // §7.2: MUST have depends, mimeType "application/json".
    const timelineTrack = catalog.tracks.find(
      (t: CatalogTrack) => t.packaging === 'mediatimeline',
    );
    if (timelineTrack && this.connection && this.subscriptionManager) {
      this.timelineState = createTimelineState(timelineTrack);

      const nsBytes = encodeNamespace(this.config.namespace, this.enc);
      const nameBytes = this.enc.encode(timelineTrack.name);
      // §9.10 + pre-send ownership: registration (incl. pendingMediaSubs for
      // the SUBSCRIBE_OK alias remap) happens inside onRequestId.
      const reqIdBigInt = await this.subscribeAuxTrackOwned(nsBytes, nameBytes, subscribeOptions, {
        trackName: timelineTrack.name, mediaType: 'mediatimeline', packaging: 'mediatimeline',
      }, (id) => { this.timelineRequestId = id; },
      (id) => { if (this.timelineRequestId === id) this.timelineRequestId = null; });
      this.log.info('Subscribe mediatimeline "%s" requestId=%s', timelineTrack.name, reqIdBigInt);
    }

    // ── Auto-subscribe to init tracks (CMSF §3.1) ──────────────
    // Init tracks deliver ftyp+moov initialization segments for CMAF-packaged media.
    // @see draft-ietf-moq-catalogformat-01 §3.2.16 (initTrack field)
    const initTrackNames = new Set<string>();
    if (selected.video?.initTrack) initTrackNames.add(selected.video.initTrack);
    if (selected.audio?.initTrack) initTrackNames.add(selected.audio.initTrack);

    for (const initName of initTrackNames) {
      if (!live()) break;

      const nsBytes = encodeNamespace(this.config.namespace, this.enc);
      const nameBytes = this.enc.encode(initName);
      const initOptions = {
        subscriptionFilter: {
          type: 'AbsoluteStart' as const,
          startGroup: varint(0n),
          startObject: varint(0n),
        },
      };
      // mediaType 'video' is a placeholder — routing is driven by packaging.
      const reqIdBigInt = await this.subscribeAuxTrackOwned(nsBytes, nameBytes, initOptions, {
        trackName: initName, mediaType: 'video', packaging: 'init',
      }, (id) => { this.initTrackRequestIds.set(initName, id); },
      (id) => { if (this.initTrackRequestIds.get(initName) === id) this.initTrackRequestIds.delete(initName); });
      this.log.info('Subscribe init track "%s" requestId=%s', initName, reqIdBigInt);
    }

    // ── Auto-subscribe to eventtimeline (SAP) tracks (§8.2) ────────
    // §8: Eventtimeline tracks provide event metadata for associated media tracks.
    // CMSF §3.6: SAP tracks (eventType "org.ietf.moq.cmsf.sap") provide
    // keyframe locations and earliest presentation times. The player MUST
    // subscribe to SAP tracks linked to subscribed media tracks so the relay
    // knows to begin delivery and so the player can receive SAP metadata.
    // @see draft-ietf-moq-msf-00 §8.2 (Event Timeline Catalog requirements)
    // @see draft-ietf-moq-cmsf-00 §3.6.1 (SAP Type Timeline)
    const selectedNames = new Set<string>();
    if (selected.video) selectedNames.add(selected.video.name);
    if (selected.audio) selectedNames.add(selected.audio.name);

    const eventTimelineTracks = catalog.tracks.filter(
      (t: CatalogTrack) =>
        t.packaging === 'eventtimeline' &&
        Array.isArray(t.depends) &&
        t.depends.some((dep: string) => selectedNames.has(dep)),
    );

    for (const evtTrack of eventTimelineTracks) {
      if (!live()) break;

      const nsBytes = encodeNamespace(this.config.namespace, this.enc);
      const nameBytes = this.enc.encode(evtTrack.name);
      // Eventtimeline objects are typically small JSON payloads; LargestObject
      // ensures we get recent events without waiting for the next group start.
      const eventTimelineOptions = subscribeOptions ?? { subscriptionFilter: { type: 'LargestObject' as const } };
      const reqIdBigInt = await this.subscribeAuxTrackOwned(nsBytes, nameBytes, eventTimelineOptions, {
        trackName: evtTrack.name, mediaType: 'eventtimeline', packaging: 'eventtimeline',
      });
      this.log.info('Subscribe eventtimeline "%s" (eventType=%s) requestId=%s',
        evtTrack.name, evtTrack.eventType ?? '(none)', reqIdBigInt);
    }

    // LOCMAF event-only tracks (draft-einarsson-moq-locmaf-01 §14): a locmaf track
    // of a non-media role whose chunks carry emsg genBoxes and no samples. Selected
    // like eventtimeline tracks -- by dependence on a selected media track -- and
    // delivered as `locmaf_event` player events rather than media.
    const locmafEventTracks = catalog.tracks.filter(
      (t: CatalogTrack) =>
        t.packaging === 'locmaf' &&
        t.role !== 'video' && t.role !== 'audio' &&
        isTrackPackagingSupported(t) &&
        Array.isArray(t.depends) &&
        t.depends.some((dep: string) => selectedNames.has(dep)),
    );
    for (const evtTrack of locmafEventTracks) {
      if (!this.connection || !this.subscriptionManager) break;
      const nsBytes = encodeNamespace(this.config.namespace, this.enc);
      const nameBytes = this.enc.encode(evtTrack.name);
      const eventOptions = subscribeOptions ?? { subscriptionFilter: { type: 'LargestObject' as const } };
      const reqIdBigInt = await this.subscribeAuxTrackOwned(nsBytes, nameBytes, eventOptions, {
        trackName: evtTrack.name, mediaType: 'eventtimeline', packaging: 'locmaf',
      });
      this.log.info('Subscribe LOCMAF event-only track "%s" (role=%s) requestId=%s',
        evtTrack.name, evtTrack.role ?? '(none)', reqIdBigInt);
    }
  }

  /**
   * Subscribe an auxiliary track (mediatimeline / init / eventtimeline) with
   * PRE-SEND ownership: pending subscription registration happens inside `onRequestId`
   * (post-allocation, pre-emission), so a zero-latency SUBSCRIBE_OK can never
   * beat it (§9.10 alias remap included). Adapters that don't invoke the
   * callback fall back to post-await registration; a send failure AFTER
   * registration rolls the ownership back before the error propagates.
   */
  private async subscribeAuxTrackOwned(
    nsBytes: Uint8Array[],
    nameBytes: Uint8Array,
    options: unknown,
    info: { trackName: string; mediaType: 'video' | 'audio' | 'mediatimeline' | 'eventtimeline'; packaging: TrackPackaging },
    onRegistered?: (reqId: bigint) => void,
    onRolledBack?: (reqId: bigint) => void,
  ): Promise<bigint> {
    const conn = this.connection;
    if (!conn) throw new Error('subscribeAuxTrackOwned: no connection');
    const gen = this.bootstrapGeneration;
    const live = (): boolean => !this._destroyed && !this.isTerminalState()
      && this.subscriptionManager !== null && this.connection === conn && this.bootstrapGeneration === gen;
    if (!live()) throw new Error('Auxiliary subscription retired before emission');
    let registered: bigint | null = null;
    const register = (reqId: bigint): void => {
      if (registered !== null) return;
      registered = reqId;
      if (!live()) throw new Error('Auxiliary subscription retired before emission');
      this.pendingAliasBinds.add(reqId);
      this.activeSubscriptions.set(reqId, {
        trackName: info.trackName, mediaType: info.mediaType, trackAlias: null,
      });
      this.pendingMediaSubs.set(reqId, {
        trackName: info.trackName, mediaType: info.mediaType, packaging: info.packaging,
      });
      onRegistered?.(reqId);
    };
    try {
      const reqId = await conn.subscribe(nsBytes, nameBytes,
        this.counted(conn, 'subscribe', nameBytes, { ...((options as object | undefined) ?? {}), onRequestId: (id: bigint) => register(BigInt(id)) } as never));
      if (!live()) {
        if (registered === null) void this.unsubscribeOn(conn, BigInt(reqId)).catch(() => { /* best effort */ });
        throw new Error('Auxiliary subscription retired during emission');
      }
      register(BigInt(reqId));
      return BigInt(reqId);
    } catch (err) {
      if (registered !== null) {
        this.retireMediaSubscription(registered, conn);
        onRolledBack?.(registered);
      }
      throw err;
    }
  }

  // buildSubscribeOptions, buildConnectUrl, buildSetupOptions
  // → extracted to player-connect.ts as pure functions

  // ─── Pipeline methods ──────────────────────────────────────

  /**
   * Handle decoder feedback — routes to the correct pipeline.
   *
   * Flow: browser adapter → CommandDispatcher → here → pipeline.handleFeedback()
   *
   * @see draft-ietf-moq-transport-16 §7 (backpressure)
   * @see draft-ietf-moq-loc-01 §2.3.1.1 (drift detection)
   */
  private handleFeedback(fb: DecoderFeedback): void {
    if (fb.mediaType === 'video') {
      if (fb.type === 'queue_pressure' && fb.depth >= fb.maxRecommended) {
        this.lastLocQueuePressureUs = this.clock.now();
        this.locHealthyRenderCount = 0;
      }
      if (fb.type === 'frame_rendered') {
        this.locHealthyRenderCount++;
      }
    }
    const pipeline = fb.mediaType === 'video' ? this.videoPipeline : this.audioPipeline;
    pipeline?.handleFeedback(fb);
  }

  // handlePipelineCommand, handlePipelineEvent, handleRecoveryAction
  // → extracted to player-pipeline.ts as pure functions

  /** @see draft-ietf-moq-loc-01 §4.2 (decode order) */
  private handlePipelineCommand(cmd: DecoderCommand): void {
    const emitEvent = (event: Record<string, unknown>) => {
      // Stats: record decoder milestones
      if (event.command && (event.command as DecoderCommand).type === 'configure') {
        this._stats.recordDecoderConfigured();
      } else if (!this.commandDispatcher && event.command && (event.command as DecoderCommand).type === 'decode_video') {
        // With a dispatcher, frames count as they reach the decoder (onVideoDecoded).
        this._stats.recordFrameDecoded((event.command as { chunk?: { type?: string } }).chunk?.type === 'key');
      }
      this.emitter.emit(event.type as any, event as any);
    };
    doPipelineCommand(cmd, this.config.commandTransform, this.commandDispatcher, this.mediaSource, emitEvent);
  }

  /** @see draft-ietf-moq-transport-16 §10.2.1.1 (Object Status gaps) */
  private handlePipelineEvent(mediaType: 'video' | 'audio', evt: PlaybackEvent): void {
    // Stats: record event-level metrics before delegating
    if (evt.type === 'gap_detected') this._stats.recordGapDetected();
    if (evt.type === 'recovery') this._stats.recordRecoveryAction();
    if (evt.type === 'catch_up_changed') this._stats.recordLatency(evt.state.latencyMs);
    if (evt.type === 'partial_group_abandoned' && mediaType === 'video') {
      this.lastLocPartialAbandonUs = this.clock.now();
      this.locHealthyRenderCount = 0;
    }

    doPipelineEvent(mediaType, evt, {
      emitEvent: (event) => this.emitter.emit(event.type as any, event as any),
      log: this.log,
      syncController: this.syncController,
      syncResetThisTick: this.syncResetThisTick,
      setSyncResetThisTick: (v) => { this.syncResetThisTick = v; },
      recordDiagnostic: (kind) => {
        this._stats.recordLocDiagnostic(kind);
        if (kind === 'sync_reset') this.commandDispatcher?.drainAudioLag();
      },
      recoveryHook: (action, localSkip) => {
        const result = this.hooks.onRecovery.run(action);
        if (result) {
          doRecoveryAction(result, mediaType, this.qualityController, this.log, {
            onQualityReduced: (newTrack) => {
              this.selectVideoTrack(newTrack.name, 'recovery', 'downshift').catch((err) => {
                this.log.warn('Quality switch to "%s" failed: %s', newTrack.name, err);
              });
            },
            onResubscribe: (recoveryMediaType, startGroup) => {
              this.recoveryResubscribe(recoveryMediaType, startGroup);
            },
            onTerminate: (_reason) => {
              if (this.stateMachine.state !== PlayerState.ERROR) {
                this.transitionState(PlayerState.ERROR);
              }
              this.stopTicking();
            },
          }, localSkip);
        }
        return result;
      },
    });
  }

  /** Re-join at the live edge, abandoning whatever is buffered. For callers that
   *  know playback was suspended (frozen tab, sleep) and the buffer is stale. */
  jumpToLive(reason: string): void {
    if (!this.connection) return;
    this.log.info('Jump to live: %s', reason);
    this.clearStallPark();
    // As the stall path does: drop the backlog, refuse stale groups still in
    // flight, and re-anchor on what arrives next.
    for (const pipeline of [this.videoPipeline, this.audioPipeline]) {
      pipeline?.reset(pipeline.currentGroupId + 1n);
    }
    this.syncController?.reset();
    this.requestFreshSubscriptionStart('video');
    this.requestFreshSubscriptionStart('audio');
    this.emitter.emit('recovery_action', {
      type: 'recovery_action',
      action: { type: 'jump_to_live' },
    });
  }

  private clearStallPark(): void {
    if (this.stallParkTimer === null) return;
    clearTimeout(this.stallParkTimer);
    this.stallParkTimer = null;
  }

  /**
   * A LOC stall detected inside the raise hold waits until the hold (a later
   * raise's, if one came) has ended RAISE_HOLD_GRACE_MS ago; still stalled
   * then, it is handled as a stall.
   */
  private deferRaiseHoldStall(durationMs: number, onStall: (durationMs: number) => void): boolean {
    const graceUs = MoqtPlayer.RAISE_HOLD_GRACE_MS * 1000;
    const detectedUs = this.clock.now();
    if (!this.raiseHold || detectedUs > this.raiseHold.untilUs + graceUs) return false;
    if (this.raiseHoldTimer !== null) return true;
    this.raiseHoldStall = { detectedUs, durationMs, onStall };
    const check = (): void => {
      const now = this.clock.now();
      const hold = this.raiseHold;
      if (hold && now < hold.untilUs + graceUs) {
        this.raiseHoldTimer = setTimeout(check, (hold.untilUs + graceUs - now) / 1000);
        return;
      }
      const stall = this.raiseHoldStall;
      this.clearRaiseHold();
      // Frames drawn since detection with no recovery event: a seek or flush ended it.
      if (!stall || this._destroyed || this.isTerminalState() || this.lastLocFrameUs > stall.detectedUs) return;
      stall.onStall(stall.durationMs + (now - stall.detectedUs) / 1000);
    };
    this.raiseHoldTimer = setTimeout(check, (this.raiseHold.untilUs + graceUs - detectedUs) / 1000);
    return true;
  }

  /** True when the recovered stall was the raise hold: logged, not counted. */
  private endRaiseHoldStall(durationMs: number): boolean {
    if (this.raiseHoldTimer === null || !this.raiseHold) return false;
    const { untilUs, heldUs } = this.raiseHold;
    const stall = this.raiseHoldStall;
    this.clearRaiseHold();
    // Recovered past the deadline (its timer ran late): a stall after all, counted before its recovery.
    if (this.clock.now() > untilUs + MoqtPlayer.RAISE_HOLD_GRACE_MS * 1000) {
      stall?.onStall(durationMs);
      return false;
    }
    this.log.info('Latency: delay raised to %s s, held %s s', (heldUs / 1e6).toFixed(1), (durationMs / 1000).toFixed(1));
    return true;
  }

  private clearRaiseHold(): void {
    if (this.raiseHoldTimer !== null) clearTimeout(this.raiseHoldTimer);
    this.raiseHoldTimer = null;
    this.raiseHold = null;
    this.raiseHoldStall = null;
  }

  /**
   * Drop the video backlog and refuse stale groups still in flight (the
   * pipeline's minAcceptGroupId), so playback resumes at the next keyframe.
   */
  private flushVideoForRecovery(): void {
    const minFreshGroup = (this.videoPipeline?.currentGroupId ?? -1n) + 1n;
    this.videoPipeline?.reset(minFreshGroup);
    this.syncController?.reset();
  }

  /** Publish and carry out the recovery controller's answer to a video stall. */
  private applyStallRecovery(action: RecoveryAction): void {
    this.emitter.emit('recovery_action', { type: 'recovery_action', action });
    doRecoveryAction(action, 'video', this.qualityController, this.log, {
      onQualityReduced: (newTrack) => {
        // No stats here — deferred to completePendingVideoSwitch.
        this.selectVideoTrack(newTrack.name, 'recovery', 'downshift').catch((err) => {
          this.log.warn('Quality switch to "%s" failed: %s', newTrack.name, err);
        });
      },
      onResubscribe: (mt, sg) => this.recoveryResubscribe(mt, sg),
      onTerminate: (_reason) => {
        if (this.stateMachine.state !== PlayerState.ERROR) {
          this.transitionState(PlayerState.ERROR);
        }
        this.stopTicking();
      },
    });
  }

  /**
   * SUBSCRIBE_NAMESPACE for config.namespace on `conn` (d18 §10.18, d22 §9.15). Draft-18
   * and later: on draft-16 the same request can solicit PUBLISH, which this player does not serve.
   */
  private async followNamespace(conn: MoqtConnection): Promise<void> {
    if (!this.config.followNamespace || !isRequestStreamDraft(conn.draftVersion)) return;
    await this.follower.follow(conn);
  }

  /**
   * The followed namespace returned and media has not arrived since: the session
   * may be rebuilt during playback, or while still loading without a catalog.
   */
  private mayReestablishOnNamespaceReturn(returnedAtUs: number): boolean {
    if (this._destroyed || this.currentMigration || this.reconnect !== null) return false;
    if (!this.config.createConnection || !this.config.createTransport) return false;
    const state = this.stateMachine.state;
    const awaitingCatalog = state === PlayerState.LOADING && !this.catalogReceived;
    if (state !== PlayerState.PLAYING && state !== PlayerState.PAUSED && !awaitingCatalog) return false;
    return this.lastMediaArrivalUs <= returnedAtUs;
  }

  /**
   * The followed namespace returned: resubscribe the refused catalog, or the
   * ended media, on the current session. 'settle' when live media
   * subscriptions remain (they may resume by themselves) or there is nothing to
   * resubscribe; 'reestablish' when the catalog subscription ended, since a
   * fresh session renews the catalog before its media.
   */
  private resumeOnNamespaceReturn(catalogLost: boolean): ReturnAction {
    if (this._destroyed || this.currentMigration || this.reconnect !== null) return 'settle';
    const conn = this.connection;
    if (!conn) return 'settle';
    const state = this.stateMachine.state;
    if (state !== PlayerState.PLAYING && state !== PlayerState.PAUSED
        && !(state === PlayerState.LOADING && !this.catalogReceived)) return 'settle';
    if (!this.catalogReceived) {
      if (!catalogLost) return 'settle';
      this.log.info('Namespace published again: re-subscribing the catalog on this session');
      this.cancelCatalogBootstrap();
      this.terminateCatalogRetrieval(conn, this.catalogRequestId, null);
      this.subscribeCatalog(conn).catch((err: unknown) => {
        this.log.warn('Catalog re-subscribe after the namespace returned failed: %s',
          err instanceof Error ? err.message : String(err));
      });
      return 'resumed';
    }
    for (const sub of this.activeSubscriptions.values()) {
      if (sub.mediaType === 'video' || sub.mediaType === 'audio') return 'settle';
    }
    if (!this.catalogSubscriptionLive()) {
      this.log.info('Namespace published again with the catalog subscription ended');
      return 'reestablish';
    }
    const names = [
      this.config.disableVideo ? undefined : this.qualityController?.currentVideoTrack?.name,
      this.config.disableAudio ? undefined : this.qualityController?.currentAudioTrack?.name,
    ].filter((n): n is string => n !== undefined);
    if (names.length === 0) return 'settle';
    this.log.info('Namespace published again: re-subscribing %s on this session', names.join(', '));
    for (const name of names) {
      // Retry now rather than at the pending backoff.
      const retry = this.publishDoneRetries.get(name);
      if (retry && retry.timer !== null) {
        clearTimeout(retry.timer);
        retry.timer = null;
        retry.attempts = 0;
      }
      this.scheduleResubscribe(name, 'namespace_return');
    }
    return 'resumed';
  }

  /** Whether catalog updates can still arrive on the current session. */
  private catalogSubscriptionLive(): boolean {
    if (this.catalogRecovery !== null) return true;
    const ended = this.catalogEnded;
    if (ended && ended.conn === this.connection && ended.requestId === this.catalogRequestId) return false;
    return this.catalogRequestId !== null && this.catalogTrackAlias !== null;
  }

  /** Rebuild the catalog and subscriptions on a fresh session, as a reconnect does. */
  private reestablishOnNamespaceReturn(): void {
    this.log.info('Namespace published again: re-establishing the session');
    this.migrate(this.config.createConnection!()).catch((err: unknown) => {
      this.log.warn('Re-establishing after the namespace returned failed: %s',
        err instanceof Error ? err.message : String(err));
      this.scheduleReconnect('namespace returned; re-establish failed');
    });
  }

  /**
   * Reconnect after the current session closed during playback: a migration to
   * the configured URL on a fresh connection, retried with backoff, fatal after
   * RECONNECT_MAX_ATTEMPTS. Each failed attempt rolls back cleanly.
   */
  private scheduleReconnect(closeReason: string): void {
    if (!this.canReconnect()) return;
    if (this.reconnect === null) {
      // A relay that accepts sessions and closes them at once is not redialled at once each time.
      const last = this.reconnected;
      const carried = last !== null && this.clock.now() - last.atUs < MoqtPlayer.RECONNECT_STABLE_US ? last.attempt : 0;
      // A relay that restarts again soon after the last reconnect gets the backoff, not fast tries.
      const restarting = carried === 0 && this.connection !== null && this.connection === this.restartingConn;
      if (restarting) {
        this.log.info('Relay restarting: trying it every %d ms for %d s',
          MoqtPlayer.RESTART_RETRY_MS, MoqtPlayer.RESTART_RETRY_WINDOW_US / 1_000_000);
      }
      const restartUntilUs = restarting ? this.clock.now() + MoqtPlayer.RESTART_RETRY_WINDOW_US : 0;
      const draftVersion = restarting ? this.sessionDraftHint(this.connection!)?.draftVersion : undefined;
      const restartHint = draftVersion !== undefined
        ? { url: this.connUrls.get(this.connection!) ?? this.config.url, draftVersion }
        : null;
      this.reconnect = {
        attempt: carried, carried, restartUntilUs, restartHint, restartAnnounced: false, tries: 0, timer: null, closeReason,
      };
    }
    const r = this.reconnect;
    if (r.timer !== null) return;
    if (r.attempt - r.carried >= MoqtPlayer.RECONNECT_MAX_ATTEMPTS) {
      this.reconnect = null;
      this.emitError(createPlayerError(
        'fatal', 'connection', PlayerErrorCode.CONNECTION_LOST,
        `Session closed (${r.closeReason}); reconnect gave up after ${r.attempt - r.carried} attempts`,
      ));
      if (this.stateMachine.state !== PlayerState.ERROR) {
        this.transitionState(PlayerState.ERROR);
      }
      this.stopTicking();
      return;
    }
    if (r.attempt > 0 && this.clock.now() < r.restartUntilUs) {
      r.timer = setTimeout(() => {
        r.timer = null;
        this.attemptReconnect(r);
      }, MoqtPlayer.RESTART_RETRY_MS);
      if (!r.restartAnnounced) {
        r.restartAnnounced = true;
        this.emitter.emit('session_reconnecting', {
          type: 'session_reconnecting', attempt: r.attempt, delayMs: MoqtPlayer.RESTART_RETRY_MS,
        });
      }
      return;
    }
    r.attempt++;
    const delays = MoqtPlayer.RECONNECT_DELAYS_MS;
    const delayMs = delays[Math.min(r.attempt, delays.length) - 1]!;
    r.timer = setTimeout(() => {
      r.timer = null;
      this.attemptReconnect(r);
    }, delayMs);
    this.emitter.emit('session_reconnecting', { type: 'session_reconnecting', attempt: r.attempt, delayMs });
  }

  /** Restart playback the browser suspended while the page was frozen or hidden. No-op unless playing. */
  resumeSuspendedPlayback(): void {
    if (this._destroyed || this.stateMachine.state !== PlayerState.PLAYING) return;
    this.mediaSource?.resumePlayback?.();
  }

  /**
   * The platform suspended the page (frozen, or kept in the back/forward cache) or runs it again.
   * A suspension while playing is counted as a pause, never as a stall; a repeat is ignored.
   */
  setSuspended(suspended: boolean): void {
    if (!suspended) this._stats.recordSuspendEnd();
    else if (this.stateMachine.state === PlayerState.PLAYING) this._stats.recordSuspend();
  }

  /** Whether a closed session would be reconnected now. */
  private canReconnect(): boolean {
    if (this._destroyed || this.currentMigration) return false;
    if (!this.config.createConnection || !this.config.createTransport) return false;
    const state = this.stateMachine.state;
    // While loading, only where a draining relay turned the player away, or retryLoad() asked for it.
    return state === PlayerState.PLAYING || state === PlayerState.PAUSED
      || (state === PlayerState.LOADING && this.connection !== null
        && (this.retriesLoad || this.connection === this.drainingConn));
  }

  private retriesLoad = false;

  /**
   * After a load() that got no session, e.g. from a relay that is draining or
   * restarting: go on trying, as a reconnect does. False when there is nothing
   * to retry.
   */
  retryLoad(reason: string): boolean {
    if (this._destroyed || this.stateMachine.state !== PlayerState.LOADING) return false;
    if (this.currentMigration || this.goawayRetry !== null) return true;
    this.retriesLoad = true;
    this.scheduleReconnect(reason);
    return this.reconnect !== null;
  }

  private attemptReconnect(r: NonNullable<MoqtPlayer['reconnect']>): void {
    if (this._destroyed || this.reconnect !== r) return;
    const conn = this.config.createConnection!();
    const moved = r.tries++ % 2 === 0 ? this.movedToUrl : null;
    const h = r.restartHint;
    const hint = h && this.clock.now() < r.restartUntilUs && sameUrl(moved ?? this.config.url, h.url)
      ? { draftVersion: h.draftVersion } : undefined;
    (moved !== null ? this.migrateToUrl(conn, moved, hint) : this.migrateConfigured(conn, hint)).then(
      () => {
        if (this.reconnect !== r) return;
        this.reconnect = null;
        this.reconnected = { attempt: r.attempt, atUs: this.clock.now() };
      },
      (err: unknown) => {
        this.log.warn('Reconnect attempt %d failed: %s',
          r.attempt, err instanceof Error ? err.message : String(err));
        if (this.reconnect === r) this.scheduleReconnect(r.closeReason);
      },
    );
  }

  /**
   * Run a reconnect waiting out its backoff now, with the backoff restarted,
   * e.g. when the page becomes visible again: failures while it was hidden say
   * nothing about the network now. No-op without a pending attempt.
   */
  reconnectNow(): void {
    const r = this.reconnect;
    if (!r || r.timer === null || this._destroyed) return;
    clearTimeout(r.timer);
    r.timer = null;
    r.attempt = 0;
    r.carried = 0;
    this.log.info('Reconnecting now (session closed: %s)', r.closeReason);
    this.attemptReconnect(r);
  }

  /** Recovery's resubscribe: at most one REQUEST_UPDATE per media type per interval. */
  private recoveryResubscribe(mediaType: 'video' | 'audio', startGroup?: bigint): void {
    const now = this.clock.now();
    if (now - this.lastRecoveryUpdateUs[mediaType] < MoqtPlayer.RECOVERY_UPDATE_MIN_INTERVAL_US) return;
    this.lastRecoveryUpdateUs[mediaType] = now;
    this.requestFreshSubscriptionStart(mediaType, startGroup);
  }

  private requestFreshSubscriptionStart(
    mediaType: 'video' | 'audio',
    startGroup?: bigint,
  ): void {
    if (!this.connection) return;
    // The session is gone; the reconnect re-subscribes.
    if (this.reconnect !== null) return;
    // Re-issuing on every failure exhausts the request-ID space.
    if (this.clock.now() < this.recoveryUpdateBlockedUntilUs) return;

    const matching = [...this.activeSubscriptions.entries()]
      .filter(([requestId, sub]) => sub.mediaType === mediaType && requestId !== this.timelineRequestId
        && this.isSubscriptionEstablished(requestId));
    if (matching.length > 0) this.mediaSource?.expectDiscontinuity?.();

    for (const [requestId, sub] of matching) {
      // This request can reset the group in progress: not the relay's skip.
      if (sub.trackAlias != null) this.abandonedMediaGroup.delete(BigInt(sub.trackAlias));
      this.connection.requestUpdate(varint(requestId), {
        subscriptionFilter: startGroup !== undefined
          ? {
            type: 'AbsoluteStart',
            startGroup: varint(startGroup),
            startObject: varint(0n),
          }
          : { type: 'NextGroupStart' },
      }).then(() => {
        this.recoveryUpdateFailures = 0;
        this.log.info(
          'Recovery REQUEST_UPDATE %s "%s" reqId=%s filter=%s',
          mediaType,
          sub.trackName,
          requestId,
          startGroup !== undefined ? `AbsoluteStart(${startGroup})` : 'NextGroupStart',
        );
      }).catch((err: unknown) => {
        const cause = err instanceof Error ? err : new Error(String(err));
        this.recoveryUpdateBlockedUntilUs =
          this.clock.now() + MoqtPlayer.RECOVERY_UPDATE_COOLDOWN_US;
        this.recoveryUpdateFailures++;
        if (this.recoveryUpdateFailures > 1) return;
        this.log.warn(
          'Recovery REQUEST_UPDATE failed for %s reqId=%s: %s — backing off; '
          + 'further failures counted only',
          mediaType,
          requestId,
          cause.message,
        );
        this.emitError(createPlayerError(
          'degraded',
          'connection',
          PlayerErrorCode.REQUEST_UPDATE_FAILED,
          `Recovery REQUEST_UPDATE failed: ${cause.message}`,
          { cause, context: { requestId, mediaType } },
        ));
      });
    }
  }

  // ─── Media liveness: starvation detection + restart ladder ──────────

  /**
   * Reconcile the liveness monitor with the live subscription map, then
   * evaluate starvation. Called from tick(); a handful of entries, so no
   * gating needed. Init/catalog/timeline subscriptions are excluded —
   * they deliver one object (or sparse objects) by design.
   */
  private syncAndCheckLiveness(): void {
    const monitor = this.livenessMonitor;
    if (!monitor) return;
    if (this.stateMachine.state !== PlayerState.PLAYING) return;
    // Restarts cannot succeed on a closed session; the reconnect owns recovery.
    if (this.reconnect !== null) return;
    monitor.reconcile(this.collectLivenessTracks());
    monitor.check(performance.now());
  }

  /**
   * Stamp a media-object arrival on the liveness monitor. An object can
   * race the first tick's reconcile (subscription registered, no tick yet) —
   * on an unknown alias, reconcile immediately and retry once, so a track
   * that delivers exactly one object before dying is still armed.
   */
  private stampMediaArrival(trackAlias: bigint): void {
    const monitor = this.livenessMonitor;
    if (!monitor) return;
    const nowMs = performance.now();
    if (!monitor.noteArrival(trackAlias, nowMs)) {
      monitor.reconcile(this.collectLivenessTracks());
      monitor.noteArrival(trackAlias, nowMs);
    }
  }

  /** Active video/audio media subscriptions eligible for liveness monitoring. */
  private collectLivenessTracks(): LivenessTrack[] {
    const initRequestIds = new Set(this.initTrackRequestIds.values());
    const out: LivenessTrack[] = [];
    for (const [requestId, sub] of this.activeSubscriptions) {
      if (sub.mediaType !== 'video' && sub.mediaType !== 'audio') continue;
      if (sub.trackAlias === null) continue;
      if (requestId === this.catalogRequestId || requestId === this.timelineRequestId) continue;
      if (initRequestIds.has(requestId)) continue;
      out.push({
        requestId,
        trackAlias: sub.trackAlias,
        mediaType: sub.mediaType,
        trackName: sub.trackName,
      });
    }
    return out;
  }

  /**
   * Restart ladder for a starved track. One incident per track at a time.
   *
   * Attempt 1: REQUEST_UPDATE refresh (NextGroupStart) on the existing
   * subscription — but on draft-18 the request stream may have died WITH
   * the delivery path (requestUpdate throws), in which case escalate to a
   * full resubscribe within the same attempt. Attempts ≥2: full
   * resubscribe directly. Bounded by livenessMaxRestarts with exponential
   * backoff; the budget resets after livenessHealthyResetMs of health.
   * Exhausted → fatal MEDIA_STARVED (the application layer reconnects), or
   * with followNamespace a degraded MEDIA_STARVED and a wait for the publisher.
   */
  private async handleTrackStarvation(
    track: LivenessTrack,
    starvedForMs: number,
    healthyForMs: number,
  ): Promise<void> {
    const key = `${track.mediaType}:${track.trackName}`;
    let restart = this.livenessRestarts.get(key);
    if (!restart) {
      restart = { attempts: 0, active: false, cancelled: false };
      this.livenessRestarts.set(key, restart);
    }
    if (restart.active) return;

    // A pending video switch already implies a fresh subscription — let it
    // finish (it has its own staging timeout). If the track is still starved
    // afterwards, the monitor fires again.
    if (track.mediaType === 'video' && this.pendingVideoSwitch) return;

    // Budget reset on REAL health: the monitor reports the uninterrupted
    // arrival streak that preceded this starvation — not merely time since
    // the last incident (which would credit a stretch of repeated failures).
    if (restart.attempts > 0 && healthyForMs >= this.config.livenessHealthyResetMs!) {
      restart.attempts = 0;
    }

    restart.active = true;
    restart.cancelled = false;
    this.log.warn('Liveness: %s "%s" starved (%dms without objects) — restarting delivery',
      track.mediaType, track.trackName, Math.round(starvedForMs));
    try {
      const maxAttempts = this.config.livenessMaxRestarts!;
      while (restart.attempts < maxAttempts && this.livenessLadderMayContinue(restart)) {
        if (await this.livenessHoldWhileHidden(track, restart)) return;
        if (!this.livenessLadderMayContinue(restart)) return;
        const attempt = restart.attempts + 1;
        // Backoff before retries (not before the first attempt — the
        // starvation timeout already waited).
        if (restart.attempts > 0) {
          const backoffMs = this.config.livenessRestartBackoffMs! * 2 ** (restart.attempts - 1);
          await this.livenessSleep(backoffMs, restart);
          if (!this.livenessLadderMayContinue(restart)) return;
        }
        const attemptStartMs = performance.now();
        restart.attempts++;
        this.emitter.emit('recovery_action', {
          type: 'recovery_action',
          action: {
            type: 'track_restart',
            mediaType: track.mediaType,
            trackName: track.trackName,
            attempt,
          },
        });

        this.flushForLivenessRestart(track);
        if (attempt === 1 && await this.tryRefreshSubscription(track)) {
          this.log.info('Liveness: refreshed %s "%s" via REQUEST_UPDATE (attempt %d)',
            track.mediaType, track.trackName, attempt);
        } else {
          // Refresh unavailable/failed or a later attempt — full resubscribe.
          this.fullResubscribeForLiveness(track);
        }

        // Probe: did delivery resume? (A full resubscribe registers a new
        // requestId — the probe matches by track name, not identity.)
        if (await this.waitForTrackArrival(track, attemptStartMs, this.config.livenessTimeoutMs!, restart)) {
          this.log.info('Liveness: %s "%s" recovered on attempt %d',
            track.mediaType, track.trackName, attempt);
          return;
        }
      }

      if (this.livenessLadderMayContinue(restart) && this.config.followNamespace) {
        await this.waitForStarvedTrack(track, restart);
      } else if (this.livenessLadderMayContinue(restart)) {
        this.emitError(createPlayerError(
          'fatal', 'connection', PlayerErrorCode.MEDIA_STARVED,
          `Media delivery starved: ${track.mediaType} "${track.trackName}" — ` +
          `${this.config.livenessMaxRestarts} restart attempts failed`,
          { context: { mediaType: track.mediaType, trackName: track.trackName } },
        ));
        if (this.stateMachine.state !== PlayerState.ERROR) {
          this.transitionState(PlayerState.ERROR);
        }
        this.stopTicking();
      }
    } finally {
      restart.active = false;
    }
  }

  /**
   * followNamespace: an exhausted ladder waits for the publisher instead of
   * failing. The track is resubscribed every 2 × livenessTimeoutMs (a wait,
   * then a probe) until media returns; a namespace withdrawn and published
   * again re-establishes the session meanwhile.
   */
  private async waitForStarvedTrack(
    track: LivenessTrack,
    restart: { attempts: number; cancelled: boolean },
  ): Promise<void> {
    const timeoutMs = this.config.livenessTimeoutMs!;
    this.emitError(createPlayerError(
      'degraded', 'connection', PlayerErrorCode.MEDIA_STARVED,
      `Media delivery starved: ${track.mediaType} "${track.trackName}" — `
      + `${this.config.livenessMaxRestarts} restart attempts failed; waiting for the publisher, `
      + `resubscribing every ${Math.round((2 * timeoutMs) / 1000)}s`,
      { context: { mediaType: track.mediaType, trackName: track.trackName } },
    ));
    while (this.livenessLadderMayContinue(restart)) {
      await this.livenessSleep(timeoutMs, restart);
      if (!this.livenessLadderMayContinue(restart)) return;
      if (await this.livenessHoldWhileHidden(track, restart)) return;
      if (!this.livenessLadderMayContinue(restart)) return;
      const attemptStartMs = performance.now();
      restart.attempts++;
      this.emitter.emit('recovery_action', {
        type: 'recovery_action',
        action: {
          type: 'track_restart',
          mediaType: track.mediaType,
          trackName: track.trackName,
          attempt: restart.attempts,
        },
      });
      this.flushForLivenessRestart(track);
      this.fullResubscribeForLiveness(track);
      if (await this.waitForTrackArrival(track, attemptStartMs, timeoutMs, restart)) {
        this.log.info('Liveness: %s "%s" recovered while waiting (attempt %d)',
          track.mediaType, track.trackName, restart.attempts);
        return;
      }
    }
  }

  /**
   * With autoResume off, hold a restart while the document is hidden. Once
   * visible: true if delivery resumed within one reset probe, else the ladder
   * continues with a fresh budget.
   */
  private async livenessHoldWhileHidden(
    track: LivenessTrack,
    restart: { attempts: number; cancelled: boolean },
  ): Promise<boolean> {
    if (!this.holdWhileHidden()) return false;
    const heldAtMs = performance.now();
    this.log.info('Liveness: %s "%s" restart held while the page is hidden',
      track.mediaType, track.trackName);
    while (this.holdWhileHidden()) {
      if (!this.livenessLadderMayContinue(restart)) return false;
      await new Promise((r) => setTimeout(r, 250));
    }
    if (await this.waitForTrackArrival(track, heldAtMs, this.config.livenessResetProbeMs!, restart)) {
      this.log.info('Liveness: %s "%s" resumed once the page was visible',
        track.mediaType, track.trackName);
      return true;
    }
    restart.attempts = 0;
    return false;
  }

  /** The ladder stops on cancel (stop/destroy), destroy, or leaving PLAYING. */
  private livenessLadderMayContinue(restart: { cancelled: boolean }): boolean {
    return !restart.cancelled && !this._destroyed
      && this.stateMachine.state === PlayerState.PLAYING;
  }

  /** Cancellation-aware sleep (checks every 250ms). */
  private async livenessSleep(ms: number, restart: { cancelled: boolean }): Promise<void> {
    const deadline = performance.now() + ms;
    while (performance.now() < deadline) {
      if (!this.livenessLadderMayContinue(restart)) return;
      const remaining = deadline - performance.now();
      await new Promise((r) => setTimeout(r, Math.min(250, Math.max(0, remaining))));
    }
  }

  /** Poll for a post-restart arrival on the track (by name — identity may change). */
  private async waitForTrackArrival(
    track: LivenessTrack,
    sinceMs: number,
    timeoutMs: number,
    restart: { cancelled: boolean },
  ): Promise<boolean> {
    const deadline = performance.now() + timeoutMs;
    const pollMs = Math.min(250, Math.max(10, timeoutMs / 5));
    // Arrival is checked AFTER each sleep too — an object landing between
    // the final poll and the deadline must count as recovery.
    for (;;) {
      if (!this.livenessLadderMayContinue(restart)) return false;
      const last = this.livenessMonitor?.lastArrivalForTrack(track.trackName, track.mediaType);
      if (last !== undefined && last > sinceMs) return true;
      const remaining = deadline - performance.now();
      if (remaining <= 0) return false;
      await new Promise((r) => setTimeout(r, Math.min(pollMs, remaining)));
    }
  }

  /**
   * Flush stale per-path state before a delivery restart, so the restart
   * never resubscribes against a dirty decoder/assembler (the verified gap
   * where recovery only flushed if a stall happened to fire first).
   */
  private flushForLivenessRestart(track: LivenessTrack): void {
    const catalogTrack = this._catalogState?.tracks.find((t: CatalogTrack) => t.name === track.trackName);
    // LOCMAF on either path: drop the in-group reference; the restarted delivery begins at a full header.
    if (catalogTrack?.packaging === 'locmaf') {
      this.locmafDecoders.get(track.trackName)?.reset();
      this.locmafFrameIds.delete(track.trackName);
    }
    if (this.usesMse(catalogTrack?.packaging)) {
      // CMAF bypasses the LOC pipelines: re-arm the wait-for-keyframe gate
      // (post-restart mid-group deltas must be dropped, as on init) and drop
      // any stranded moof half-pair so it can't mispair after the restart.
      // The MSE buffer itself is NOT flushed — eviction/quota policy governs
      // it, and the live-edge chase follows the post-restart PTS jump.
      if (track.mediaType === 'video') this.cmafVideoSynced = false;
      this.cmafAssembler?.clearPending?.(track.mediaType);
      return;
    }
    // LOC: flush pipeline + sync. Video also gates out stale in-flight
    // groups (same idiom as the stall path) so pre-restart objects that
    // straggle in don't replay old content.
    if (track.mediaType === 'video') {
      const minFreshGroup = (this.videoPipeline?.currentGroupId ?? -1n) + 1n;
      this.videoPipeline?.reset(minFreshGroup);
    } else {
      this.audioPipeline?.reset();
    }
    this.syncController?.reset();
  }

  /**
   * Attempt a REQUEST_UPDATE refresh (NextGroupStart) on the track's
   * existing subscription(s). Returns false when there is nothing to
   * refresh or the update fails — e.g. draft-18 throws when the
   * subscription's request stream died with the delivery path (§9.11).
   */
  private async tryRefreshSubscription(track: LivenessTrack): Promise<boolean> {
    if (!this.connection) return false;
    const matching = [...this.activeSubscriptions.entries()].filter(([, sub]) =>
      sub.trackName === track.trackName && sub.mediaType === track.mediaType);
    if (matching.length === 0) return false;
    try {
      for (const [requestId] of matching) {
        await this.connection.requestUpdate(varint(requestId), {
          subscriptionFilter: { type: 'NextGroupStart' },
        });
      }
      return true;
    } catch (err) {
      this.log.warn('Liveness: REQUEST_UPDATE refresh failed for %s "%s" (%s) — escalating to resubscribe',
        track.mediaType, track.trackName, err instanceof Error ? err.message : String(err));
      return false;
    }
  }

  /**
   * Tear down the (presumed dead) subscription and create a fresh one.
   * Reuses the PUBLISH_DONE resubscribe machinery for the new SUBSCRIBE +
   * pipeline reset; outcome is observed by the caller's arrival probe.
   */
  private fullResubscribeForLiveness(track: LivenessTrack): void {
    if (!this.connection || !this.subscriptionManager) return;
    for (const [requestId, sub] of [...this.activeSubscriptions.entries()]) {
      if (sub.trackName !== track.trackName || sub.mediaType !== track.mediaType) continue;
      this.retireMediaSubscription(requestId, this.connection);
      // Async — a sync try/catch would let the rejection escape. Best-effort:
      // the request stream may have died with the delivery path.
      void this.unsubscribeOn(this.connection, requestId).catch(() => { /* gone */ });
    }
    this.replaceSubscription(track.trackName, 'liveness',
      () => this.scheduleResubscribe(track.trackName, 'liveness'));
  }

  /**
   * The relay ended a media subscription, not the track: subscribe to it again, at the
   * live edge when live.
   */
  private onSubscriptionEnded(trackName: string, trigger: ResubscribeTrigger, reason: string): void {
    this.log.warn('Relay ended "%s": %s%s', trackName, trigger, reason ? ` (${reason})` : '');
    this.scheduleResubscribe(trackName, trigger === 'too_far_behind' ? trigger : 'publish_done',
      { trigger, ...(reason ? { reason } : {}) });
  }

  /**
   * Resubscribe a track at once (a refused one after REFUSED_RETRY_BASE_MS), then
   * with doubling backoff, one pending retry per track; parked while hidden when
   * autoResume is off.
   */
  private scheduleResubscribe(trackName: string, cause: ResubscribeCause, ended?: EndedSubscription): void {
    const nowMs = performance.now();
    let retry = this.publishDoneRetries.get(trackName);
    if (!retry) {
      retry = { attempts: 0, lastDoneAtMs: nowMs, timer: null, conn: null };
      this.publishDoneRetries.set(trackName, retry);
    } else if (cause !== 'refused' && nowMs - retry.lastDoneAtMs >= PUBLISH_DONE_RETRY_RESET_MS) {
      retry.attempts = 0;
    }
    retry.lastDoneAtMs = nowMs;
    if (retry.conn !== this.connection) {
      // A fresh session starts the backoff over; a retry pending on the replaced one would never fire.
      if (retry.timer !== null) clearTimeout(retry.timer);
      retry.timer = null;
      retry.attempts = 0;
    }
    if (retry.timer !== null) return;
    const spread = cause === 'too_far_behind' || cause === 'publish_done'
      ? Math.random() * MoqtPlayer.RESUBSCRIBE_SPREAD_MS : 0;
    const delayMs = cause === 'refused'
      ? Math.min(REFUSED_RETRY_BASE_MS * 2 ** retry.attempts, REFUSED_RETRY_MAX_MS)
      : retry.attempts === 0
        ? spread
        : Math.min(PUBLISH_DONE_RETRY_BASE_MS * 2 ** (retry.attempts - 1),
          cause === 'too_far_behind' ? TOO_FAR_BEHIND_RETRY_MAX_MS : PUBLISH_DONE_RETRY_MAX_MS);
    retry.attempts++;
    const state = retry;
    const conn = this.connection;
    state.conn = conn;
    const fire = (): void => {
      state.timer = null;
      // A migration re-subscribes the replaced session's tracks itself.
      if (this._destroyed || this.isTerminalState() || this.connection !== conn) return;
      // A reconnect in flight either replaces this session or has just made it.
      if (this.reconnect !== null || this.holdWhileHidden()) {
        state.timer = setTimeout(fire, HIDDEN_RETRY_POLL_MS);
        return;
      }
      for (const sub of this.activeSubscriptions.values()) {
        if (sub.trackName === trackName) return;
      }
      this.replaceSubscription(trackName, cause,
        () => this.scheduleResubscribe(trackName, cause, ended), ended);
    };
    if (delayMs === 0) fire();
    else state.timer = setTimeout(fire, delayMs);
  }

  /** The player switched away from this track: end its liveness ladder and any pending re-subscribe. */
  private stopRecoveringTrack(mediaType: 'video' | 'audio', trackName: string): void {
    const restart = this.livenessRestarts.get(`${mediaType}:${trackName}`);
    if (restart) restart.cancelled = true;
    this.cancelResubscribe(trackName);
    this.publishDoneRetries.delete(trackName);
    this.refusedTracks.delete(trackName);
  }

  /** Drop a pending re-subscribe of this track, keeping its backoff. */
  private cancelResubscribe(trackName: string): void {
    const retry = this.publishDoneRetries.get(trackName);
    if (retry?.timer != null) {
      clearTimeout(retry.timer);
      retry.timer = null;
    }
  }

  /** The group a recording's track resumes from: the last received on MSE, which keeps its buffer, else the one playing. */
  private resumeGroup(trackName: string, mediaType: 'video' | 'audio', packaging: TrackPackaging): bigint | null {
    if (isMsePackaging(packaging)) {
      const largest = this.inboundTracks.snapshot(trackName)?.largestLocation;
      return largest ? BigInt(largest.group) : null;
    }
    const group = (mediaType === 'video' ? this.videoPipeline : this.audioPipeline)?.currentGroupId ?? -1n;
    return group >= 0n ? group : null;
  }

  /** Whether a different media track of this type is subscribed; init tracks register as 'video' too. */
  private otherTrackPlaying(mediaType: 'video' | 'audio', trackName: string): boolean {
    const initRequestIds = new Set(this.initTrackRequestIds.values());
    for (const [requestId, sub] of this.activeSubscriptions) {
      if (sub.mediaType === mediaType && sub.trackName !== trackName && !initRequestIds.has(requestId)) return true;
    }
    return false;
  }

  /** Make ready for a subscription that does not continue what the track played. */
  private resetForResubscribe(trackName: string): void {
    const track = this._catalogState?.tracks.find((t: CatalogTrack) => t.name === trackName);
    const mediaType = track?.role === 'audio' ? 'audio' : 'video';
    if (isMsePackaging(mediaTrackPackaging(track?.packaging))) {
      this.mediaSource?.expectDiscontinuity?.();
      // The new subscription's Group IDs may restart below the old ones.
      this.cmafAssembler?.resetGroupOrder?.(mediaType);
      this.mediaSource?.clearGroupFloor?.(mediaType, trackName);
      if (mediaType === 'video') {
        // The new subscription may start mid-group: wait for a keyframe, as on init.
        this.cmafVideoSynced = false;
        this.cmafAssembler?.clearPending?.('video');
      }
    }

    // Reset pipeline + sync to prepare for fresh data.
    // Audio resubscribe MUST reset sync — the new subscription will
    // deliver from a different live-edge position, so the old audio
    // reference (which anchors A/V sync) is stale.
    if (mediaType === 'video') {
      this.videoPipeline?.reset();
      this.resetVideoLag();
    } else {
      this.audioPipeline?.reset();
    }
    this.syncController?.reset();
  }

  /**
   * Replace a track's subscription with a fresh one.
   *
   * Shared by two unrelated causes, which must stay distinguishable to an
   * application: a publisher-signalled PUBLISH_DONE with a retriable status,
   * and a locally-detected liveness incident. Only the former publishes
   * `track_resubscribe`; the liveness ladder publishes its own
   * `track_restart`, and attributing a local incident to peer backpressure
   * would defeat the point of the event.
   *
   * @see draft-ietf-moq-transport-16 §9.15, §13.4.3
   */
  private replaceSubscription(
    trackName: string,
    cause: ResubscribeCause,
    onFailed?: () => void,
    ended?: EndedSubscription,
  ): void {
    if (!this.connection || !this.subscriptionManager || !this._catalogState) return;
    // A draining session takes no new requests; its replacement subscribes afresh.
    if (this.connection === this.drainingConn) return;

    // Don't resurrect the OLD track during a make-before-break switch —
    // that would fight the switch by resubscribing to a track we're
    // intentionally abandoning.
    if (this.pendingVideoSwitch?.oldTrackName === trackName) {
      this.log.info('Ignoring %s replacement for "%s" — pending switch to "%s"',
        cause, trackName, this.pendingVideoSwitch.newTrackName);
      return;
    }
    if (this.pendingAudioSwitch?.oldTrackName === trackName) {
      this.log.info('Ignoring %s replacement for "%s" — pending audio switch to "%s"',
        cause, trackName, this.pendingAudioSwitch.newTrackName);
      return;
    }

    const track = this._catalogState.tracks.find((t: CatalogTrack) => t.name === trackName);
    if (!track) {
      this.log.warn('Cannot resubscribe "%s": track not found in catalog', trackName);
      return;
    }

    const mediaType: 'video' | 'audio' = track.role === 'audio' ? 'audio' : 'video';
    // One decoder per media type: a second track would interleave into it.
    if (this.otherTrackPlaying(mediaType, trackName)) {
      this.log.info('Ignoring %s replacement for "%s" — another %s track is playing', cause, trackName, mediaType);
      return;
    }
    const packaging = mediaTrackPackaging(track.packaging);
    const isLive = track.isLive === true;
    // Live rejoins at the next group; a recording resumes where it stopped.
    const resumeGroup = isLive ? null : this.resumeGroup(trackName, mediaType, packaging);
    const start = resumeGroup === null ? defaultMediaSubscriptionFilter(isLive)
      : { subscriptionFilter: { type: 'AbsoluteStart' as const, startGroup: varint(resumeGroup), startObject: varint(0n) } };
    // The draining session plays on up to the group the new one starts with: nothing restarts.
    const bridged = cause === 'migration' && this.bridge?.media.carries(trackName) === true;
    if (!bridged) this.resetForResubscribe(trackName);

    const nsBytes = encodeNamespace(this.config.namespace, this.enc);
    const nameBytes = this.enc.encode(trackName);
    // A relay move restarts the track from its current group where the SUBSCRIBE can carry it.
    const moved = cause === 'migration' || ended?.trigger === 'going_away';
    const warm = moved && !bridged ? this.warmResubscribeOptions(track, packaging, mediaType, this.connection) : null;
    // A relay that has just come up holds no group to start from: a publisher with
    // dynamic groups starts one at once (§9.20.19), any other ignores the ask.
    const newGroup = moved && isLive && mediaType === 'video' && this.connection.draftVersion !== 14;

    // Pre-send ownership (§9.10): a same-tick SUBSCRIBE_OK must find the
    // pending entry; the EVENT still waits for the send to succeed.
    const resubConn = this.connection;
    let resubRegisteredId: bigint | null = null;
    const registerResub = (id: bigint): void => {
      if (resubRegisteredId !== null) return;
      resubRegisteredId = id;
      if (!this.subscriptionManager || this.connection !== resubConn) return;
      this.pendingAliasBinds.add(id);
      this.activeSubscriptions.set(id, { trackName, mediaType, trackAlias: null });
      this.pendingMediaSubs.set(id, { trackName, mediaType, packaging, ...this.catalogInitConfig(trackName) });
    };
    // Start through the CAPTURED connection and attach both observers before
    // publishing: a recovery listener may synchronously destroy or migrate the
    // player, and `this.connection` is mutable. Announcing afterwards also
    // makes the event's contract true — the replacement has really started.
    const pending = resubConn.subscribe(nsBytes, nameBytes,
      this.counted(resubConn, 'subscribe', nameBytes, {
        ...this.mediaSubscribeOptions(isLive, warm?.fill), ...start, ...warm?.options,
        ...(newGroup ? { newGroupRequest: 0n } : {}),
        onRequestId: (id: bigint) => registerResub(BigInt(id)),
      } as never),
    ).then((reqId) => {
      const reqIdBigInt = BigInt(reqId);
      if (!this.subscriptionManager) return;
      registerResub(reqIdBigInt);
      // The fill stream carries the SUBSCRIBE's Request ID, as at load.
      if (warm?.fill && this.connection === resubConn) {
        this.registerMediaFetch(reqIdBigInt, {
          trackName, mediaType, subscriptionRequestId: reqIdBigInt, trackAlias: null, warmStart: true,
        });
        if (this.config.deliveryTimeoutMs !== undefined) this.applyDeliveryTimeout(reqIdBigInt);
      }

      this.log.info('Resubscribed %s "%s" requestId=%s after %s',
        mediaType, trackName, reqIdBigInt, cause);
      this.emitter.emit('track_subscribed', {
        type: 'track_subscribed',
        trackName,
        mediaType,
        requestId: reqIdBigInt,
      });
    }).catch((err: unknown) => {
      if (resubRegisteredId !== null) {
        this.retireMediaSubscription(resubRegisteredId, resubConn);
      }
      const failure = err instanceof Error ? err : new Error(String(err));
      this.log.warn('Resubscribe "%s" failed: %s', trackName, failure.message);
      this.emitError(createPlayerError(
        'degraded', 'connection', PlayerErrorCode.CONNECTION_LOST,
        `Resubscribe after ${cause} failed: ${failure.message}`,
        { cause: failure, context: { trackName, mediaType, cause } },
      ));
      this.emitter.emit('track_unsubscribed', {
        type: 'track_unsubscribed',
        trackName,
        reason: `${cause} resubscribe failed: ${failure.message}`,
      });
      if (!this._destroyed) onFailed?.();
    });

    // Now that the replacement exists and its outcome is observed, announce it.
    if (ended) {
      this.emitter.emit('recovery_action', {
        type: 'recovery_action',
        action: { type: 'track_resubscribe', ...ended, trackName, mediaType },
      });
    }
    void pending;
  }

  /** Start pipeline tick interval (~60fps). */
  private startTicking(): void {
    if (this.tickInterval) return;
    this.tickInterval = setInterval(() => this.tick(), TICK_INTERVAL_MS);
  }

  /** Stop pipeline tick interval. */
  private stopTicking(): void {
    if (this.tickInterval) {
      clearInterval(this.tickInterval);
      this.tickInterval = null;
    }
  }

  /**
   * Handle malformed track detection.
   *
   * §2.4.2: "When a subscriber detects a Malformed Track, it MUST
   * UNSUBSCRIBE any subscription [...] for that Track from that publisher,
   * and SHOULD deliver an error to the application."
   *
   * @see draft-ietf-moq-transport-16 §2.4.2
   */
  private handleMalformedTrack(trackAlias: bigint, trackName: string, error: Error, sourceConnection?: MoqtConnection): void {
    this.log.warn('Malformed track "%s": %s', trackName, error.message);
    // A malformed object from a SUPERSEDED session (migration overlap: not the
    // current connection) must not drive recovery against the current session.
    // `this.connection`, `activeSubscriptions`, and the shared track
    // registrations all belong to the NEW session now — its requestId space is
    // unrelated, so UNSUBSCRIBE/unregister here would cancel a live new-session
    // request or drop a valid track. The superseded session is already closing;
    // let its bad track die with it. Log only.
    if (sourceConnection !== undefined && sourceConnection !== this.connection) {
      this.log.info('Ignoring malformed object from a superseded session for track "%s"', trackName);
      return;
    }

    // A malformed switch TARGET must abort the pending switch: otherwise its
    // staging timeout later "completes" the switch and unsubscribes the old,
    // working track, or the switch stays pending forever.
    const pendingSwitch = this.pendingVideoSwitch;
    if (pendingSwitch && !this.switchInProgress && pendingSwitch.newTrackName === trackName) {
      this.abortPendingVideoSwitch(pendingSwitch, error);
    }
    const pendingAudio = this.pendingAudioSwitch;
    if (pendingAudio && !pendingAudio.committing && pendingAudio.newTrackName === trackName) {
      this.abortPendingAudioSwitch(pendingAudio, error);
    }

    // Find the requestId for this track alias in activeSubscriptions
    let matchedRequestId: bigint | undefined;
    for (const [requestId, sub] of this.activeSubscriptions) {
      if (sub.trackAlias === trackAlias) {
        matchedRequestId = requestId;
        break;
      }
    }

    if (matchedRequestId !== undefined) {
      // §2.4.2 MUST: UNSUBSCRIBE
      if (this.connection) this.retireMediaSubscription(matchedRequestId, this.connection);
      if (this.connection) this.unsubscribeOn(this.connection, matchedRequestId);

      // §2.4.2 SHOULD: deliver error to application
      this.emitter.emit('track_unsubscribed', {
        type: 'track_unsubscribed',
        trackName,
        reason: `Malformed track: ${error.message}`,
      });
    }
  }

  /** Create a default MoqtConnection. Placeholder for real WebTransport. */
  private createDefaultConnection(): MoqtConnection {
    // In production, this would create a real MoqtConnection with WebTransport.
    // For now, throw — users must provide createConnection in config.
    throw new Error(
      'No createConnection provided in config. ' +
      'Provide a factory function or use a default browser adapter.',
    );
  }
}
