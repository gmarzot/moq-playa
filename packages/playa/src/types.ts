/**
 * Public types for @openmoq/playa.
 *
 * UI-friendly types that abstract away protocol internals.
 * Designed for developer ergonomics — no bigints, no spec jargon.
 *
 * @module
 */

import type { MoqtPlayerConfig, TTFFBreakdown, LatencyMode, LatencyStats } from '@openmoq/player';

/** Player state machine values. */
export type PlayerState = 'idle' | 'loading' | 'playing' | 'paused' | 'ended' | 'error';

/**
 * Options for the Player constructor.
 *
 * Simple, flat config with sensible defaults. Power users can pass
 * `moqtPlayerConfig` for full control over the underlying @openmoq/player instance.
 */
export interface PlayerOptions {
  /** WebTransport relay URL (e.g., `https://relay.example.com/moq`). */
  readonly url: string;
  /** Track namespace for the broadcast (e.g., `live/stream`). */
  readonly namespace: string;

  // ── Connection ──

  /** SHA-256 cert hash for self-signed certs (local dev). */
  readonly certHash?: ArrayBuffer;
  /** MOQT draft version. Default: 16. */
  readonly draftVersion?: 14 | 16 | 18 | 22;
  /** Auth tokens for CLIENT_SETUP. */
  readonly authTokens?: Uint8Array[];
  /** Issuer-supplied credentials for SETUP and subsequent requests. */
  readonly authorization?: MoqtPlayerConfig['authorization'];
  /** WebTransport congestion-control hint, which the browser may ignore;
   *  `Player.congestionControl` reports what it applied. `'low-latency'` also
   *  holds the LOC render cushion at its live cap; otherwise late arrival
   *  grows it to ride out bursts. */
  readonly congestionControl?: 'default' | 'throughput' | 'low-latency';
  /** Draft-18: incoming streams allowed to await classification or SETUP at
   *  once; at the bound, intake waits. Default: no bound beyond QUIC's
   *  stream limit. */
  readonly maxPendingStreams?: number;

  // ── Playback ──

  /** Auto-start playback after load(). Default: false. */
  readonly autoplay?: boolean;
  /** Initial volume (0–1). Default: 1. */
  readonly volume?: number;
  /** Start muted. Default: false. */
  readonly muted?: boolean;
  /**
   * Audio activation policy.
   * - `'auto'`: AudioContext created eagerly during load (current behavior).
   * - `'gesture'`: AudioContext deferred until prepareAudio()/unmute() — no
   *   autoplay policy violations. Audio data is dropped until activated.
   * Default: `'auto'`.
   */
  readonly audioActivation?: 'auto' | 'gesture';
  /** Target latency in ms for live edge. */
  readonly targetLatencyMs?: number;
  /**
   * `'live'` (default) holds the target and skips late media; `'smooth'`
   * starts the playout delay at `smoothFloorMs` and raises it when media
   * arrives late, up to `smoothCeilingMs`.
   */
  readonly latencyMode?: LatencyMode;
  /** Ceiling of the smooth playout delay in ms. Default: 2000. */
  readonly smoothCeilingMs?: number;
  /** Floor of the smooth playout delay in ms, where it starts. Default: 1000. */
  readonly smoothFloorMs?: number;
  /**
   * Pause delivery while the page is hidden and silent, and rejoin live when it
   * is visible again. It pauses after 60 s hidden while muted, at volume 0 or
   * with its audio context not running, or as soon as the hidden page's timers
   * run 10 s late (the browser is throttling it). Default: false.
   */
  readonly pauseWhenHidden?: boolean;

  // ── Quality ──

  /** Enable ABR quality switching. Default: true. */
  readonly autoQuality?: boolean;
  /** Initial quality level: 'auto' | 'lowest' | level index. Default: 'auto'. */
  readonly startLevel?: number | 'lowest' | 'auto';
  /** Initial video view (catalog altGroup). Omitted: first video group. */
  readonly videoAltGroup?: number;
  /** Cap quality to a maximum resolution. */
  readonly maxResolution?: { readonly width: number; readonly height: number };

  // ── Media Elements ──

  /**
   * Canvas element to render into for WebCodecs (LOC) playback.
   *
   * Provide this when the DOM is managed externally — for example in a React
   * component where `<canvas ref={canvasRef} />` is declared in JSX.  When
   * supplied, the Player uses it as-is: no styles, no `hidden` toggling, and
   * no DOM insertion or removal are performed on the element.
   *
   * If omitted and `container` is provided, the Player creates a `<canvas>`
   * automatically and appends it to `container` (classic behaviour).
   */
  readonly canvas?: HTMLCanvasElement;

  /**
   * Video element to render into for MSE (CMAF) playback.
   *
   * Provide this when the DOM is managed externally — for example in a React
   * component where `<video ref={videoRef} playsInline />` is declared in
   * JSX.  When supplied, the Player uses it as-is: no styles, no `hidden`
   * toggling, and no DOM insertion or removal are performed on the element.
   *
   * If omitted and `container` is provided, the Player creates a `<video>`
   * automatically and appends it to `container` (classic behaviour).
   */
  readonly video?: HTMLVideoElement;

  // ── Advanced ──

  /** Pass-through overrides for the underlying @openmoq/player config. */
  readonly moqtPlayerConfig?: Partial<MoqtPlayerConfig>;
}

/**
 * Playback settings `Player.updatePlayback()` applies to a running session,
 * named as in the engine config. A key set to `undefined` restores its default.
 */
export type PlaybackUpdate = {
  readonly [K in 'targetLatencyMs' | 'latencyMode' | 'smoothFloorMs' | 'smoothCeilingMs'
    | 'renderCushionFloorMs' | 'renderCushionMaxMs' | 'maxCatchUpRate' | 'logLevel' | 'deliveryTimeoutMs' | 'analytics']?: MoqtPlayerConfig[K] | undefined;
};

/** Quality level exposed to UI (e.g., for a quality selector menu). */
export interface Level {
  /** Index in the levels array (0-based, sorted by bitrate descending). */
  readonly index: number;
  /** MoQ track name — used by selectVideoTrack for switching. */
  readonly trackName: string;
  /** Human-readable label (e.g., "1080p", "720p", "4K"). */
  readonly label: string;
  /** Codec string (e.g., "avc1.640028"). */
  readonly codec: string;
  /** Width in pixels. */
  readonly width: number;
  /** Height in pixels. */
  readonly height: number;
  /** Bitrate in bits/sec. */
  readonly bitrate: number;
}

/** Audio track exposed to UI (e.g., for a language selector). */
export interface AudioTrack {
  /** Index in the audioTracks array. */
  readonly index: number;
  /** Human-readable label (e.g., "English", "Audio 1"). */
  readonly label: string;
  /** BCP 47 language tag (e.g., "en", "es"). */
  readonly language?: string | undefined;
  /** Codec string (e.g., "mp4a.40.2", "opus"). */
  readonly codec: string;
}

/** Simplified stats for UI display. */
export interface PlayerStats {
  readonly framesDecoded: number;
  readonly framesRendered: number;
  readonly framesDropped: number;
  readonly bitrate: number;
  readonly latencyMs: number;
  readonly stallCount: number;
  readonly timeToFirstFrameMs: number | null;
  /** Startup milestones, ms after load(); null before load(). */
  readonly ttffBreakdown: TTFFBreakdown | null;
  readonly resolution: { readonly width: number; readonly height: number } | null;
  readonly videoCodec: string | null;
  readonly audioCodec: string | null;
  readonly sessionAgeMs: number;
  /** Total time of completed stalls. */
  readonly stallDurationMs: number;
  /** Elapsed time of a stall still in progress; 0 when none. */
  readonly ongoingStallMs: number;
  readonly gapCount: number;
  /** A/V skew EWMA (LOC path), null when unknown. */
  readonly avSkewMs: number | null;
  /** Media playable ahead of the playhead: contiguous buffered range on
   *  the MSE path, scheduled audio on the WebCodecs path. */
  readonly cushionMs: number | null;
  /** WebCodecs audio buffers that arrived after the chain ran dry. */
  readonly audioUnderruns: number;
  /** The smooth latency policy's state; null in live mode. */
  readonly latency: LatencyStats | null;
}
