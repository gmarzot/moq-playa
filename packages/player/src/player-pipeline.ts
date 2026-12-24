/**
 * Pipeline creation and event/command handling — extracted from MoqtPlayer.
 *
 * Pure functions that take explicit parameters. No class state.
 *
 * @see draft-ietf-moq-loc-01 §2.1 (video bitstream → VideoDecoderLike)
 * @see draft-ietf-moq-loc-01 §4.1 (audio → AudioDecoderLike)
 * @see draft-ietf-moq-transport-16 §10.2.1.1 (Object Status gaps)
 * @module
 */

import { PlaybackPipeline, SyncController, DefaultRecoveryController, DEFAULT_TOLERANCE_CONFIG } from '@openmoq/playback';
import type {
  ClockSource,
  DecoderCommand,
  PlaybackEvent,
  PlaybackConfig,
  RecoveryAction,
  RecoveryController,
  DecoderFeedback,
} from '@openmoq/playback';
import type { MoqtPlayerConfig } from './config.js';
import type { MediaSourceLike } from './interfaces.js';
import { CommandDispatcher } from './command-dispatcher.js';
import type { LoggerLike } from './logger.js';
import type { LocDiagnosticKind } from './stats.js';
import { RenderCushionSmoother, RENDER_CUSHION_MAX_US, RENDER_CUSHION_BURST_MAX_US } from './render-cushion.js';
import { LatencyPolicy, SMOOTH_CEILING_MS, SMOOTH_FLOOR_MS, SMOOTH_STARTUP_GRACE_US } from './latency-policy.js';
import type { QualityController } from './quality-controller.js';
import type { TrackPackaging } from './subscription-manager.js';
import { usesMsePath } from './packaging.js';

// ─── Helpers ─────────────────────────────────────────────────────────

/**
 * Strip keys with `undefined` values from an object literal.
 * Required by `exactOptionalPropertyTypes`.
 */
type Defined<T> = {
  [K in keyof T as undefined extends T[K] ? never : K]: T[K];
} & {
  [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined>;
};

function defined<T extends Record<string, unknown>>(obj: T): Defined<T> {
  const result: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) result[k] = v;
  }
  return result as Defined<T>;
}

// ─── Types ───────────────────────────────────────────────────────────

/** Track metadata for pipeline creation. */
export interface TrackInfo {
  video: {
    codec?: string;
    width?: number;
    height?: number;
    initData?: string;
    /** Separate init track name (catalogformat-01 §3.2.16). */
    initTrack?: string;
    packaging?: TrackPackaging;
  } | undefined;
  audio: {
    codec?: string;
    samplerate?: number;
    channels?: number;
    initData?: string;
    /** Separate init track name (catalogformat-01 §3.2.16). */
    initTrack?: string;
    packaging?: TrackPackaging;
  } | undefined;
  /** Whether the stream is live. Gates bounded release + backlog shedding. */
  isLive?: boolean;
  /** Catalog targetLatency of the selected tracks (ms); config overrides it. */
  targetLatencyMs?: number;
}

/** Callbacks from pipeline to player. */
export interface PipelineCallbacks {
  /**
   * The CMAF MediaSource became attached to its media element (MSE
   * `sourceopen`). Optional: only CMAF sessions produce it.
   */
  onAttached?: () => void;
  onFirstFrame: () => void;
  onStall: (durationMs: number) => void;
  /**
   * A detected stall ended with genuine recovery. Full outage length.
   *
   * Optional: a caller that only wants detection stays source-compatible.
   */
  onStallRecovered?: (durationMs: number) => void;
  onDecodeError: (mediaType: 'video' | 'audio', error: Error) => void;
  onFrameRendered: (captureTimestampUs: bigint, actualRenderUs: number) => void;
  onFeedback: (fb: DecoderFeedback) => void;
  onCommand: (cmd: DecoderCommand) => void;
  onEvent: (mediaType: 'video' | 'audio', evt: PlaybackEvent) => void;
  /** Measured A/V skew at video render (µs, positive = video ahead). Optional observability. */
  onAvSkew?: (skewUs: number) => void;
  /** Back in view after a hidden page, video decoding waits for a keyframe. */
  onVideoKeyframeWanted?: () => void;
  /** A video chunk went to the decoder; `key` for a keyframe. */
  onVideoDecoded?: (key: boolean) => void;
}

/** Result of createPipelines — player stores these in its fields. */
export interface PipelineSet {
  videoPipeline: PlaybackPipeline | null;
  audioPipeline: PlaybackPipeline | null;
  syncController: SyncController;
  recoveryController: RecoveryController;
  commandDispatcher: CommandDispatcher | null;
  mediaSource: MediaSourceLike | null;
  /**
   * READ-ONLY view of the SMOOTHED render cushion (µs) last applied to LOC
   * video render times and audio scheduling — slew-limited and clamped,
   * distinct from the raw adaptive gap fuse. Peeks without advancing the
   * smoother (only scheduling does). Absent for CMAF-only sessions.
   */
  getRenderCushionUs?: () => number;
  /** The LOC smooth latency policy; undefined in live mode or without LOC media. */
  readonly latencyPolicy?: LatencyPolicy | undefined;
  /**
   * Apply new latency settings to the running LOC playout: the cushion bounds,
   * and the smooth policy, created, re-bounded or dropped. `targetMs` is the
   * catalog's target latency, used when the config sets none. Returns the
   * policy in force. A no-op without LOC media.
   */
  apply?: (config: MoqtPlayerConfig, targetMs: number | undefined) => LatencyPolicy | undefined;
}

/** Context for handlePipelineEvent. */
export interface PipelineEventContext {
  emitEvent: (event: Record<string, unknown>) => void;
  log: LoggerLike;
  syncController: SyncController | null;
  syncResetThisTick: boolean;
  setSyncResetThisTick: (value: boolean) => void;
  /** `localSkip`: the pipeline already moved to a buffered group. */
  recoveryHook: (action: RecoveryAction, localSkip: boolean) => RecoveryAction | null;
  /**
   * Observability-only counter hook for LOC diagnostics (stats.loc).
   * `sync_reset` is recorded exactly when the reset is actually performed,
   * not on same-tick suppressed duplicates. Optional — absent = no counting.
   */
  recordDiagnostic?: (kind: LocDiagnosticKind) => void;
}

/** Callbacks for handleRecoveryAction. */
export interface RecoveryCallbacks {
  onQualityReduced: (newTrack: { name: string; codec?: string; bitrate?: number; width?: number; height?: number }) => void;
  onResubscribe: (mediaType: 'video' | 'audio', startGroup?: bigint) => void;
  onTerminate: (reason: string) => void;
}

/**
 * The single playout-cushion POLICY for a LOC session (µs) — the one source
 * consumed by both the video render-time recompute and audio scheduling
 * (via the dispatcher's getPlaybackDelayUs hook). Video adopts the value
 * per-frame; audio adopts it at anchor/underrun boundaries (a healthy audio
 * chain is never retimed mid-run), so any divergence from a changed cushion
 * persists until the next audio anchor/underrun/reset.
 *
 * `max(adaptive, static)`: the adaptive component is the video pipeline's
 * effective gap timeout (arrival-jitter EMA); the static floor is 200 ms,
 * or 50 ms when the WebTransport handshake RTT is under 5 ms (LAN/loopback).
 *
 * A declared target latency caps the result: the floor is a jitter estimate
 * and must not exceed the latency the publisher asked for.
 */
export function computePlaybackDelayUs(
  effectiveGapTimeoutUs: number | undefined,
  handshakeRttMs: number | undefined,
  targetLatencyUs?: number,
): number {
  const staticDelayUs = handshakeRttMs !== undefined && handshakeRttMs < 5
    ? 50_000 : 200_000;
  const delayUs = Math.max(effectiveGapTimeoutUs ?? 0, staticDelayUs);
  return targetLatencyUs !== undefined && targetLatencyUs > 0
    ? Math.min(delayUs, targetLatencyUs)
    : delayUs;
}

// ─── LOC playout delay ───────────────────────────────────────────────

/** Unless low-latency congestion control is requested, late arrival may grow the LOC cushion up to the burst cap. */
function expandsCushion(config: MoqtPlayerConfig): boolean {
  return config.congestionControl !== 'low-latency';
}

/** LOC render-cushion floor and cap (µs) for a config and target latency. */
function cushionBounds(
  config: MoqtPlayerConfig,
  catalogTargetMs: number | undefined,
  handshakeRttMs: number | undefined,
): { floorUs: number; maxUs: number } {
  // Resolved before the floor so it can cap it; an explicit floor still wins.
  const targetLatencyMs = config.targetLatencyMs ?? catalogTargetMs;
  const floorUs = config.renderCushionFloorMs !== undefined
    ? config.renderCushionFloorMs * 1000
    : computePlaybackDelayUs(undefined, handshakeRttMs,
      targetLatencyMs !== undefined ? targetLatencyMs * 1000 : undefined);
  // Low-latency congestion control holds the target: the live cap, or the
  // target latency (config, else catalog) if lower. Otherwise the cap leaves
  // room for bursty arrival. An explicit cap wins; a floor above the cap lifts it.
  const defaultMaxUs = expandsCushion(config)
    ? RENDER_CUSHION_BURST_MAX_US
    : targetLatencyMs !== undefined
      ? Math.min(targetLatencyMs * 1000, RENDER_CUSHION_MAX_US)
      : RENDER_CUSHION_MAX_US;
  const maxUs = Math.max(
    config.renderCushionMaxMs !== undefined ? config.renderCushionMaxMs * 1000 : defaultMaxUs,
    floorUs,
  );
  return { floorUs, maxUs };
}

/**
 * Smooth floor and ceiling (µs): late media raises the cushion past the live cap,
 * up to the ceiling. An explicit ceiling holds; the default one covers the live cap.
 */
function smoothBounds(config: MoqtPlayerConfig, cushionMaxUs: number): { floorUs: number; ceilingUs: number } {
  return {
    floorUs: (config.smoothFloorMs ?? SMOOTH_FLOOR_MS) * 1000,
    ceilingUs: config.smoothCeilingMs !== undefined
      ? config.smoothCeilingMs * 1000
      : Math.max(SMOOTH_CEILING_MS * 1000, cushionMaxUs),
  };
}

/** A hidden page: the browser throttles its timers and decoding. */
function pageHidden(): boolean {
  return (globalThis as { document?: { visibilityState?: string } }).document?.visibilityState === 'hidden';
}

/**
 * The LOC playout delay: the smoothed render cushion within its live bounds,
 * and in smooth mode the latency policy's hold above them. Unless low-latency
 * congestion control is requested, live late arrivals raise the cushion too,
 * held the same way within the live bounds. Bounds and mode follow
 * {@link LocPlayout.apply}.
 */
class LocPlayout {
  private floorUs: number;
  private maxUs: number;
  private expands: boolean;
  policy: LatencyPolicy | null = null;
  /** Live without low latency: holds raises between the live floor and cap. */
  private liveHold: LatencyPolicy | null = null;
  /** The page was hidden at an arrival since the hold last saw one. */
  private sawHidden = false;
  readonly cushion: RenderCushionSmoother;

  constructor(
    config: MoqtPlayerConfig,
    catalogTargetMs: number | undefined,
    private readonly handshakeRttMs: number | undefined,
    private readonly clock: ClockSource,
    /** The video pipeline's raw adaptive gap timeout (µs). */
    private readonly gapUs: () => number,
    /** Audio realigns to a raised cushion. */
    private readonly realign: () => void,
  ) {
    const { floorUs, maxUs } = cushionBounds(config, catalogTargetMs, handshakeRttMs);
    this.floorUs = floorUs;
    this.maxUs = maxUs;
    this.expands = expandsCushion(config);
    this.policy = this.policyFor(config, null);
    this.liveHold = this.liveHoldFor(null);
    this.cushion = new RenderCushionSmoother({ floorUs, maxUs: this.policy?.ceilingUs ?? maxUs }, clock);
    // Smooth starts at its held delay: audio scheduled before the first frame uses it too.
    if (this.policy) this.cushion.raiseTo(this.policy.heldUs);
  }

  /** The cushion in force: the jitter estimate within the live cap, or the held raise above it. */
  cushionUs(): number {
    const heldUs = (this.policy ?? this.liveHold)?.heldUs ?? 0;
    return this.cushion.update(Math.max(Math.min(this.gapUs(), this.maxUs), heldUs));
  }

  /** Smooth, or live without low latency: arrivals report their slack against the cushion. */
  get raisesOnLate(): boolean {
    return this.policy !== null || this.expands;
  }

  /**
   * An arrival `slackUs` past its slot raises the cushion at once, and audio
   * realigns to it. The raise holds until a clean window lets it step down.
   * Arrivals on a hidden page are not counted, and the hold re-arms its grace
   * when the page returns.
   */
  noteSlack(slackUs: number): number {
    const hold = this.policy ?? this.liveHold;
    if (!hold) return this.cushionUs();
    if (pageHidden()) {
      this.sawHidden = true;
      return this.cushion.currentUs;
    }
    if (this.sawHidden) {
      this.sawHidden = false;
      hold.rearm();
    }
    // While the cushion slews down to a lowered hold, measure slack against the hold.
    const aboveHoldUs = Math.max(0, this.cushion.currentUs - hold.heldUs);
    const raised = hold.noteArrival(slackUs - aboveHoldUs, this.cushion.currentUs - aboveHoldUs);
    if (raised !== null) this.raiseTo(raised);
    return this.cushion.currentUs;
  }

  /** The ceiling armed hold allows: audio later than this is dropped before decode. */
  get armedCeilingUs(): number | undefined {
    const hold = this.policy ?? this.liveHold;
    return hold?.armed ? hold.ceilingUs : undefined;
  }

  apply(config: MoqtPlayerConfig, catalogTargetMs: number | undefined): LatencyPolicy | undefined {
    const { floorUs, maxUs } = cushionBounds(config, catalogTargetMs, this.handshakeRttMs);
    this.floorUs = floorUs;
    this.maxUs = maxUs;
    this.expands = expandsCushion(config);
    this.policy = this.policyFor(config, this.policy);
    this.liveHold = this.liveHoldFor(this.liveHold);
    this.cushion.setBounds(floorUs, this.policy?.ceilingUs ?? maxUs);
    if (this.policy) this.raiseTo(this.policy.heldUs);
    return this.policy ?? undefined;
  }

  /** Smooth: the existing policy re-bounded, else a new one; live: none. */
  private policyFor(config: MoqtPlayerConfig, current: LatencyPolicy | null): LatencyPolicy | null {
    if (config.latencyMode !== 'smooth') return null;
    const bounds = smoothBounds(config, this.maxUs);
    if (current) {
      current.setBase(this.floorUs);
      current.setBounds(bounds);
      return current;
    }
    return new LatencyPolicy({
      mode: 'smooth', baseUs: this.floorUs, ...bounds, startupGraceUs: SMOOTH_STARTUP_GRACE_US,
    }, this.clock);
  }

  /** Live without low latency: the existing hold re-bounded, else a new one; otherwise none. */
  private liveHoldFor(current: LatencyPolicy | null): LatencyPolicy | null {
    if (this.policy || !this.expands) return null;
    const bounds = { floorUs: this.floorUs, ceilingUs: this.maxUs };
    if (current) {
      current.setBase(this.floorUs);
      current.setBounds(bounds);
      return current;
    }
    return new LatencyPolicy({
      mode: 'smooth', baseUs: this.floorUs, ...bounds, startupGraceUs: SMOOTH_STARTUP_GRACE_US,
    }, this.clock);
  }

  /** Realigns audio only when the clamped cushion actually grew. */
  private raiseTo(heldUs: number): void {
    const beforeUs = this.cushion.currentUs;
    if (this.cushion.raiseTo(heldUs) > beforeUs) this.realign();
  }
}

// ─── createPipelines ─────────────────────────────────────────────────

/**
 * Create PlaybackPipelines, SyncController, RecoveryController,
 * CommandDispatcher, and MediaSource from track info + config.
 *
 * Returns a PipelineSet struct — caller stores the fields.
 *
 * @see draft-ietf-moq-loc-01 §2.1 (video bitstream → VideoDecoderLike)
 * @see draft-ietf-moq-loc-01 §4.1 (audio → AudioDecoderLike)
 * @see draft-ietf-moq-cmsf-00 §3 (CMAF Packaging)
 */
export function createPipelines(
  config: MoqtPlayerConfig,
  clock: ClockSource,
  trackInfo: TrackInfo,
  callbacks: PipelineCallbacks,
  handshakeRttMs?: number,
): PipelineSet {
  let mediaSource: MediaSourceLike | null = null;

  // ── Create MediaSource adapter for CMAF tracks ────────────────
  // cmaf and locmaf both play through MSE (LOCMAF §6).
  // cmaf always; locmaf unless config.locmafDecoding selects the §16 frame path.
  const hasCmafVideo = usesMsePath(trackInfo.video?.packaging, config.locmafDecoding);
  const hasCmafAudio = usesMsePath(trackInfo.audio?.packaging, config.locmafDecoding);
  const hasCmaf = hasCmafVideo || hasCmafAudio;

  if (hasCmaf && config.createMediaSource) {
    mediaSource = config.createMediaSource();

    // initialize() is NOT called here. The player owns CMAF initialization
    // via its init-source state machine (inline initData, initTrack
    // delivery, or an in-band ftyp+moov object) and calls initialize()
    // exactly once with the COMPLETE config — never with empty init bytes,
    // and never per-track (a partial first call would latch the adapter
    // and orphan the other track's SourceBuffer).
    // @see draft-ietf-moq-cmsf-00 §3.1 (Initialization headers)
    // @see draft-ietf-moq-catalogformat-01 §3.2.16 (initTrack)

    mediaSource.onAttached = () => callbacks.onAttached?.();
    mediaSource.onFirstFrame = () => callbacks.onFirstFrame();
    mediaSource.onStall = (durationMs) => callbacks.onStall(durationMs);
    mediaSource.onStallRecovered = (durationMs) => callbacks.onStallRecovered?.(durationMs);
    mediaSource.onError = (error) => callbacks.onDecodeError('video', error);
  }

  // ── PlaybackConfig ──────────────────────────────────────────────
  const playbackConfig: PlaybackConfig = {
    gapTimeoutUs: config.gapTimeoutMs! * 1000,
    driftThresholdUs: config.driftThresholdMs! * 1000,
    maxBufferDepth: config.maxBufferDepth!,
    adaptiveTolerance: true,
    ...(handshakeRttMs !== undefined ? { handshakeRttMs } : {}),
  };

  const syncController = new SyncController(defined({
    driftThresholdUs: playbackConfig.driftThresholdUs,
    dropThresholdUs: config.lateFrameThresholdMs! * 1000,
    clock,
    targetLatencyMs: config.targetLatencyMs,
    maxCatchUpRate: config.maxCatchUpRate,
    catchUpThresholdMs: config.catchUpThresholdMs,
    catchUpRecoveryMs: config.catchUpRecoveryMs,
  }));

  // The default controller's windowed escalation — the only path by which
  // stalls reduce quality — is disabled until it has a clock.
  const recoveryController = config.createRecoveryController?.(clock) ?? (() => {
    const recovery = new DefaultRecoveryController({
      gapEscalationThreshold: config.maxConsecutiveGaps!,
      maxDecodeErrors: config.maxDecodeErrors!,
    });
    recovery.setClock(clock);
    return recovery;
  })();

  // ── CommandDispatcher + browser adapters ────────────────────────
  // Only create WebCodecs adapters for LOC media types — CMAF goes through MSE.
  const videoDecoder = !hasCmafVideo ? config.createVideoDecoder?.() : undefined;
  const audioDecoder = !hasCmafAudio ? config.createAudioDecoder?.() : undefined;
  const renderer    = !hasCmafVideo ? config.createRenderer?.()     : undefined;
  const audioOutput = !hasCmafAudio ? config.createAudioOutput?.()  : undefined;

  let commandDispatcher: CommandDispatcher | null = null;

  // Smooth the raw adaptive gap timeout into the stable cushion used for render
  // scheduling. Gap detection continues to use the raw value.
  const hasLoc = (trackInfo.video !== undefined && !hasCmafVideo)
    || (trackInfo.audio !== undefined && !hasCmafAudio);
  // A join's backlog arrives in a burst: the jitter estimate counts again once its window holds live frames only.
  let framesSinceJoin = Infinity;
  const jitterUs = (): number => (syncController.videoJoining || framesSinceJoin < DEFAULT_TOLERANCE_CONFIG.slidingWindowSize
    ? 0 : videoPipeline?.effectiveGapTimeoutUs ?? 0);
  const playout = hasLoc
    ? new LocPlayout(config, trackInfo.targetLatencyMs, handshakeRttMs, clock,
      jitterUs, () => audioOutput?.realign?.())
    : null;
  /** The cushion in force; without LOC media, the static floor. */
  const cushionUs = (): number => playout?.cushionUs()
    ?? cushionBounds(config, trackInfo.targetLatencyMs, handshakeRttMs).floorUs;

  if (videoDecoder || audioDecoder) {
    commandDispatcher = new CommandDispatcher(defined({
      videoDecoder,
      audioDecoder,
      renderer,
      audioOutput,
      videoCodec: trackInfo.video?.codec,
      videoWidth: trackInfo.video?.width,
      videoHeight: trackInfo.video?.height,
      audioCodec: trackInfo.audio?.codec,
      audioSampleRate: trackInfo.audio?.samplerate,
      audioChannels: trackInfo.audio?.channels,
      onFirstFrame: () => callbacks.onFirstFrame(),
      onStall: (durationMs: number) => callbacks.onStall(durationMs),
      onStallRecovered: (durationMs: number) => callbacks.onStallRecovered?.(durationMs),
      onError: (mediaType: 'video' | 'audio', error: Error) => callbacks.onDecodeError(mediaType, error),
      onFrameRendered: (captureTimestampUs: bigint, actualRenderUs: number) => callbacks.onFrameRendered(captureTimestampUs, actualRenderUs),
      onFeedback: (fb: DecoderFeedback) => callbacks.onFeedback(fb),
      onAvSkew: callbacks.onAvSkew,
      onVideoKeyframeWanted: callbacks.onVideoKeyframeWanted,
      onVideoDecoded: callbacks.onVideoDecoded,
      // Recompute video render time at decode OUTPUT using the SyncController.
      // Eliminates startup stutter from async decode latency — render times
      // are fresh relative to the current clock, not stale from pipeline processing.
      // Adds a playback delay cushion to absorb network jitter — frames are
      // scheduled slightly into the future so delivery stalls don't cause stutter.
      recomputeVideoRenderTime: (captureTimestampUs: bigint, fromHoldQueue?: boolean) => {
        // The SMOOTHED shared playout cushion (the same smoothed value is
        // passed to audio scheduling via getPlaybackDelayUs; audio adopts it
        // at anchor/underrun boundaries) — slew-limited so raw gap-fuse
        // swings cannot step render times (a stepwise collapse froze video
        // in the field).
        let playbackDelayUs = cushionUs();

        // Sync reference is guaranteed here — CommandDispatcher holds frames
        // until hasSyncReference() returns true, so this callback only fires
        // after the reference is established. No speculative fallback needed.
        const timing = syncController.computeVideoRenderTime(captureTimestampUs, playbackDelayUs);
        if (!timing) return clock.now() + playbackDelayUs; // safety: shouldn't happen
        // A join's backlog is shown as it decodes; its lateness is not the network's.
        framesSinceJoin = syncController.videoJoining ? 0 : framesSinceJoin + 1;
        if (syncController.videoJoining) return timing.renderTimeUs + playbackDelayUs;
        // Frames held for the sync reference waited on the player, not the network.
        if (playout?.raisesOnLate && !fromHoldQueue) {
          playbackDelayUs = playout!.noteSlack(timing.renderTimeUs + playbackDelayUs - clock.now());
        }
        // A frame behind its base render time but inside the cushion renders at
        // its slot; rendering it now would bunch it with the frames queued ahead.
        if (timing.shouldDrop && timing.renderTimeUs + playbackDelayUs < clock.now()) {
          return clock.now();
        }

        // PTS-anchored render time + playback delay. No future cap — the
        // CaptureTimestamp spacing IS correct frame pacing. The maxFutureUs
        // cap was a band-aid for the pre-reference race that sync gating eliminates.
        return timing.renderTimeUs + playbackDelayUs;
      },
      hasSyncReference: () => syncController.hasReference,
      getPlaybackDelayUs: (renderTimeUs?: number) => playout?.raisesOnLate && renderTimeUs !== undefined
        ? playout.noteSlack(renderTimeUs + cushionUs() - clock.now())
        : cushionUs(),
    }));
  }

  // ── LOC video pipeline ─────────────────────────────────────────
  let videoPipeline: PlaybackPipeline | null = null;
  if (trackInfo.video && !hasCmafVideo) {
    videoPipeline = new PlaybackPipeline({
      mediaType: 'video',
      config: playbackConfig,
      clock,
      sync: syncController,
      onCommand: (cmd) => callbacks.onCommand(cmd),
      onEvent: (evt) => callbacks.onEvent('video', evt),
      recovery: recoveryController,
      // MSE audio never supplies a reference to the LOC sync controller.
      videoOnly: !trackInfo.audio || hasCmafAudio,
      ...(trackInfo.isLive !== undefined ? { isLive: trackInfo.isLive } : {}),
    });
  }

  // ── LOC audio pipeline ─────────────────────────────────────────
  let audioPipeline: PlaybackPipeline | null = null;
  if (trackInfo.audio && !hasCmafAudio) {
    audioPipeline = new PlaybackPipeline({
      mediaType: 'audio',
      config: playbackConfig,
      clock,
      sync: syncController,
      onCommand: (cmd) => callbacks.onCommand(cmd),
      onEvent: (evt) => callbacks.onEvent('audio', evt),
      recovery: recoveryController,
      // The cushion the dispatcher adds to audio render times (peek only).
      // An armed hold drops before decode only audio late past its ceiling; the rest raises the cushion.
      getPlaybackDelayUs: () => playout?.armedCeilingUs ?? playout?.cushion.currentUs ?? cushionUs(),
      getCushionUs: () => playout?.cushion.currentUs ?? cushionUs(),
      // Audio dropped with its group raises the cushion like audio decoded late.
      onLateAudio: (slackUs) => { if (playout?.raisesOnLate) playout.noteSlack(slackUs); },
    });
  }

  return {
    videoPipeline,
    audioPipeline,
    syncController,
    recoveryController,
    commandDispatcher,
    mediaSource,
    ...(playout ? {
      // Observability contract: PEEK the smoothed value. Only the scheduling
      // paths (video recompute, audio getPlaybackDelayUs) advance the
      // smoother — polling player.stats must never mutate playback timing.
      getRenderCushionUs: () => playout.cushion.currentUs,
    } : {}),
    get latencyPolicy() { return playout?.policy ?? undefined; },
    apply: (next, targetMs) => playout?.apply(next, targetMs),
  };
}

// ─── configurePipelines ─────────────────────────────────────────────

/**
 * Configure pipelines with initData/codec after they've been created.
 *
 * MUST be called after the caller has stored the PipelineSet fields
 * (especially commandDispatcher), because configure() triggers
 * onCommand callbacks synchronously.
 *
 * @see draft-ietf-moq-loc-01 §2.3.2.1 (Video Config → VideoDecoderConfig.description)
 * @see draft-ietf-moq-loc-01 §4.1 (audio configuration)
 */
export function configurePipelines(
  pipelines: PipelineSet,
  trackInfo: TrackInfo,
): void {
  if (pipelines.videoPipeline && trackInfo.video) {
    // Set codec for keyframe payload validation before configure
    if (trackInfo.video.codec) {
      pipelines.videoPipeline.setCodec(trackInfo.video.codec);
    }

    if (trackInfo.video.initData || trackInfo.video.codec) {
      const configBytes = trackInfo.video.initData
        ? Uint8Array.from(atob(trackInfo.video.initData), c => c.charCodeAt(0))
        : new Uint8Array(0);
      pipelines.videoPipeline.configure(configBytes);
    }
  }

  if (pipelines.audioPipeline && trackInfo.audio) {
    if (trackInfo.audio.initData || trackInfo.audio.codec) {
      const configBytes = trackInfo.audio.initData
        ? Uint8Array.from(atob(trackInfo.audio.initData), c => c.charCodeAt(0))
        : new Uint8Array(0);
      pipelines.audioPipeline.configure(configBytes);
    }
  }
}

// ─── handlePipelineCommand ───────────────────────────────────────────

/**
 * Handle a DecoderCommand from the pipeline — apply transform, emit, dispatch.
 *
 * @see draft-ietf-moq-loc-01 §4.2 (decode order)
 */
export function handlePipelineCommand(
  cmd: DecoderCommand,
  commandTransform: ((cmd: DecoderCommand) => DecoderCommand | null) | undefined,
  dispatcher: CommandDispatcher | null,
  _mediaSource: MediaSourceLike | null,
  emitEvent: (event: Record<string, unknown>) => void,
): void {
  const transformed = commandTransform ? commandTransform(cmd) : cmd;
  if (transformed) {
    emitEvent({
      type: 'decoder_command',
      command: transformed,
    });
    dispatcher?.dispatch(transformed);
  }
}

// ─── handlePipelineEvent ─────────────────────────────────────────────

/**
 * Handle a PlaybackEvent from the pipeline — bridge to player events.
 *
 * @see draft-ietf-moq-transport-16 §10.2.1.1 (Object Status gaps)
 * @see draft-ietf-moq-loc-01 §2.3.1.1 (CaptureTimestamp drift)
 */
export function handlePipelineEvent(
  mediaType: 'video' | 'audio',
  evt: PlaybackEvent,
  ctx: PipelineEventContext,
): void {
  switch (evt.type) {
    case 'gap_detected':
      ctx.recordDiagnostic?.('gap_detected');
      ctx.log.warn('Gap detected %s group=%s', mediaType, evt.groupId);
      ctx.emitEvent({
        type: 'gap_detected', mediaType, groupId: evt.groupId,
      });
      break;
    case 'skip_forward':
      ctx.recordDiagnostic?.('skip_forward');
      ctx.log.warn('Skip forward %s group=%s→%s', mediaType, evt.fromGroupId, evt.toGroupId);
      // Skipping a lost audio frame leaves the timeline where it was.
      if (mediaType === 'video' && !ctx.syncResetThisTick && ctx.syncController) {
        ctx.syncController.reset();
        ctx.setSyncResetThisTick(true);
        ctx.recordDiagnostic?.('sync_reset');
      }
      ctx.emitEvent({
        type: 'skip_forward', mediaType,
        fromGroupId: evt.fromGroupId, toGroupId: evt.toGroupId,
      });
      break;
    case 'timeline_jump':
      ctx.log.info('Timeline jump %s group=%s→%s (+%ss): playing the newer group now',
        mediaType, evt.fromGroupId, evt.toGroupId, (evt.jumpUs / 1e6).toFixed(1));
      // The abandoned group's timeline anchored the shared reference.
      if (!ctx.syncResetThisTick && ctx.syncController) {
        ctx.syncController.reset();
        ctx.setSyncResetThisTick(true);
        ctx.recordDiagnostic?.('sync_reset');
      }
      ctx.emitEvent({
        type: 'timeline_jump', mediaType,
        fromGroupId: evt.fromGroupId, toGroupId: evt.toGroupId, jumpMs: evt.jumpUs / 1000,
      });
      break;
    case 'keyframe_waiting':
      ctx.recordDiagnostic?.('keyframe_waiting');
      ctx.emitEvent({
        type: 'keyframe_waiting', mediaType, groupId: evt.groupId,
      });
      break;
    case 'track_ended':
      ctx.emitEvent({ type: 'track_ended', mediaType });
      break;
    case 'sync_drift':
      ctx.log.warn('A/V sync drift: %dms', evt.driftUs / 1000);
      ctx.emitEvent({
        type: 'sync_drift', driftMs: evt.driftUs / 1000,
      });
      break;
    case 'recovery': {
      const action = ctx.recoveryHook(evt.action, evt.localSkip === true);
      if (action) {
        ctx.recordDiagnostic?.('recovery_action');
        ctx.emitEvent({ type: 'recovery_action', action });
      }
      break;
    }
    case 'audio_reanchored':
      ctx.recordDiagnostic?.('sync_reset');
      ctx.log.warn('Audio late by %dms for a sustained run — sync reference re-anchored',
        Math.round(evt.lateByUs / 1000));
      break;
    case 'sync_reference_fallback':
      // warn, not debug: the catalog advertised audio that never arrived, and
      // without this the picture would have stayed black indefinitely.
      ctx.log.warn('No audio frame in %dms — video anchored the sync reference itself; '
        + 'the advertised audio track has delivered nothing',
        Math.round(evt.waitedUs / 1000));
      break;
    case 'catch_up_changed':
      ctx.log.debug('Catch-up %s rate=%.2f latency=%dms target=%dms',
        evt.state.active ? 'active' : 'inactive',
        evt.state.currentRate, evt.state.latencyMs, evt.state.targetMs);
      ctx.emitEvent({
        type: 'catch_up_changed',
        active: evt.state.active,
        rate: evt.state.currentRate,
        latencyMs: evt.state.latencyMs,
        targetMs: evt.state.targetMs,
      });
      break;
    case 'keyframe_validation_failed':
      ctx.log.warn('Keyframe validation failed %s group=%s object=%s codec=%s',
        mediaType, evt.groupId, evt.objectId, evt.codec);
      ctx.emitEvent({
        type: 'keyframe_validation_failed',
        mediaType,
        groupId: evt.groupId,
        objectId: evt.objectId,
        codec: evt.codec,
      });
      break;
    case 'partial_group_abandoned':
      ctx.recordDiagnostic?.('partial_group_abandoned');
      ctx.log.warn('Partial group abandoned %s group=%s→%s reason=%s',
        mediaType, evt.fromGroupId, evt.toGroupId, evt.reason);
      ctx.emitEvent({
        type: 'partial_group_abandoned',
        mediaType,
        fromGroupId: evt.fromGroupId,
        toGroupId: evt.toGroupId,
        reason: evt.reason,
      });
      break;
    case 'backlog_shed':
      ctx.recordDiagnostic?.('backlog_shed');
      ctx.log.warn('Backlog shed %s: dropped=%d remaining=%d reason=%s',
        mediaType, evt.droppedGroups, evt.remainingGroups, evt.reason);
      ctx.emitEvent({
        type: 'backlog_shed',
        mediaType,
        droppedGroups: evt.droppedGroups,
        remainingGroups: evt.remainingGroups,
        reason: evt.reason,
      });
      break;
  }
}

// ─── handleRecoveryAction ────────────────────────────────────────────

/**
 * Act on a recovery action — closes the feedback loop.
 *
 * reduce_quality → step down via QualityController
 * terminate → transition to error state
 */
export function handleRecoveryAction(
  action: RecoveryAction,
  mediaType: 'video' | 'audio',
  qualityController: QualityController | null,
  log: LoggerLike,
  callbacks: RecoveryCallbacks,
  localSkip = false,
): void {
  switch (action.type) {
    case 'skip_forward':
      // Each audio group stands alone and the live subscription already
      // carries the next one: skipping needs no REQUEST_UPDATE.
      if (mediaType === 'audio') {
        log.debug('Recovery: skip forward audio — continue at the next group');
        break;
      }
      // Re-requesting the next group would cut short the buffered group the
      // pipeline moved to.
      if (localSkip) {
        log.debug('Recovery: skip forward %s — continuing at the buffered group', mediaType);
        break;
      }
      log.warn('Recovery: skip forward %s — flush pipeline and resubscribe from live edge', mediaType);
      callbacks.onResubscribe(mediaType);
      break;
    case 'reduce_quality':
      if (qualityController) {
        const newTrack = qualityController.peekLowerVideoQuality();
        if (newTrack) {
          callbacks.onQualityReduced(newTrack);
          log.warn('Quality reduced to %s (%dkbps)',
            newTrack.name, (newTrack.bitrate ?? 0) / 1000);
        } else {
          log.warn('Quality reduction requested but already at lowest');
        }
      }
      break;
    case 'resubscribe':
      log.warn('Recovery: request fresh %s subscription at next group boundary', mediaType);
      callbacks.onResubscribe(mediaType, action.startGroup);
      break;
    case 'terminate':
      log.error('Recovery: terminate — %s',
        'reason' in action ? action.reason : 'unknown');
      callbacks.onTerminate('reason' in action ? action.reason : 'unknown');
      break;
  }
}
