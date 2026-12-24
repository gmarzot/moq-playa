/**
 * Player — batteries-included MoQ media player.
 *
 * Pass a container element and options, call load() + play(), done.
 * Internally creates an MoqtPlayer with the appropriate adapters based
 * on browser capabilities (WebCodecs+Canvas or MSE+<video>).
 *
 * **Classic usage** (Player manages DOM elements automatically):
 * ```ts
 * const player = new Player(document.getElementById('container')!, {
 *   url: 'https://relay.example.com/moq',
 *   namespace: 'live/stream',
 * });
 * await player.load();
 * player.play();
 * ```
 *
 * **Framework usage** (caller owns DOM elements, e.g. React):
 * ```ts
 * const player = new Player(null, {
 *   url: 'https://relay.example.com/moq',
 *   namespace: 'live/stream',
 *   canvas: canvasRef.current,   // <canvas> declared in JSX
 *   video: videoRef.current,     // <video> declared in JSX
 * });
 * await player.load();
 * player.play();
 * ```
 * When elements are provided via options the Player never touches the DOM
 * (no `appendChild`, no `removeChild`, no `hidden` or style mutations).
 *
 * @see draft-ietf-moq-transport-16 §3 (Session lifecycle)
 * @module
 */

import {
  MoqtPlayer, QualityController, TypedEmitter, checkSupport, usesMsePath,
} from '@openmoq/player';
import type { LocmafDecoding, MoqtPlayerConfig, SupportReport, VideoPresentation } from '@openmoq/player';
import type { BootstrapPhase, NamespaceState, SubscriptionStatus } from '@openmoq/player';
import type { AudioTrackInfo, ProgramInfo, VideoViewInfo } from '@openmoq/player';
import { forwardSelectionEvents } from './selection.js';
import { MoqtConnection } from '@openmoq/webtransport';
import {
  AudioAlignedClock,
  WebCodecsVideoDecoder,
  WebCodecsAudioDecoder,
  CanvasRenderer,
  DeferredAudioOutput,
  WebAudioOutput,
  MseMediaSource,
  CmafAssembler,
  createWebTransport,
} from '@openmoq/browser';

import { detectStrategy } from './auto-detect.js';
import type { DecoderStrategy } from './auto-detect.js';
import { VolumeController } from './volume-controller.js';
import { TimeController } from './time-controller.js';
import type { CatalogState } from '@openmoq/msf';
import { mapLevels, mapAudioTracks } from './level-mapper.js';
import type { PlayerOptions, PlaybackUpdate, Level, AudioTrack, PlayerStats, PlayerState } from './types.js';
import type { PlayerEventMap } from './events.js';
import type { AltGroup } from '@openmoq/msf';

/** Default player options, merged with user-provided options. */
const DEFAULTS = {
  autoplay: false,
  volume: 1,
  muted: false,
  autoQuality: true,
  startLevel: 'auto' as const,
} satisfies Partial<PlayerOptions>;

/** PlaybackUpdate keys that are also top-level PlayerOptions. */
const PLAYER_PLAYBACK_KEYS = ['targetLatencyMs', 'latencyMode', 'smoothFloorMs', 'smoothCeilingMs'] as const satisfies
  ReadonlyArray<keyof PlayerOptions & keyof PlaybackUpdate>;

/**
 * Batteries-included MoQ media player.
 *
 * Wraps MoqtPlayer (@openmoq/player) with browser adapters (@openmoq/browser)
 * and a UI-friendly API. Handles DOM element creation, adapter wiring,
 * volume control, time tracking, and event bridging automatically.
 */
export class Player {
  // ─── Static ──────────────────────────────────────────────────────

  /** Player version (set at build time). */
  static readonly version = '0.6.0';

  /** Check if the current browser supports MoQ playback. */
  static isSupported(): boolean {
    return checkSupport().supported;
  }

  /** Detailed capability report. */
  static checkSupport(): SupportReport {
    return checkSupport();
  }

  // ─── Internals ───────────────────────────────────────────────────

  private readonly engine: MoqtPlayer;
  private presentationRetired = false;
  private readonly emitter = new TypedEmitter<PlayerEventMap>();
  private readonly container: HTMLElement | null;
  private options: PlayerOptions;
  private readonly strategy: DecoderStrategy;
  /** How the engine consumes LOCMAF tracks; decides the render sink for them. */
  private readonly locmafDecoding: LocmafDecoding | undefined;
  private readonly selectionConfig: MoqtPlayerConfig;

  // DOM elements — may be user-provided (borrowed) or created by Player (owned).
  private canvas: HTMLCanvasElement | null = null;
  private videoElement: HTMLVideoElement | null = null;
  // Track whether each element was created by the Player (owned) or supplied by the
  // caller (borrowed).  Owned elements are appended to the container in the
  // constructor and removed in destroy().  Borrowed elements are never touched.
  private ownsCanvas = false;
  private ownsVideo = false;

  /** When the page went away, for the duration reported on the way back. */
  private awaySinceMs: number | null = null;
  /** When the page was frozen. Only a frozen page stops draining; a hidden one keeps up. */
  private frozenSinceMs: number | null = null;
  /** Frozen or in the back/forward cache, and not yet running again. */
  private suspended = false;
  /** Frozen at least this long and the buffer is stale: re-join live rather than play it out. */
  private static readonly RESUME_JUMP_TO_LIVE_MS = 3_000;
  /** pauseWhenHidden: why delivery is paused, until the page is visible again. */
  private hiddenPause: 'silent' | 'throttled' | null = null;
  /** pauseWhenHidden: a chained timer while hidden and playing. */
  private hiddenProbe: ReturnType<typeof setTimeout> | null = null;
  private static readonly HIDDEN_PROBE_MS = 1_000;
  private static readonly HIDDEN_SILENT_PAUSE_MS = 60_000;
  /** A probe this late means the browser runs the page's timers only in bursts. */
  private static readonly HIDDEN_THROTTLED_LATE_MS = 10_000;

  /** The MSE autoplay ladder may mute the element itself; mirror it. */
  private readonly syncMutedFromElement = (): void => {
    const el = this.videoElement;
    if (!el || el.muted === this._muted) return;
    this._muted = el.muted;
    this.emitter.emit('volumechange', { volume: this.volume, muted: this.muted });
  };

  // Resolved after catalog_received — 'canvas' for LOC/WebCodecs, 'video' for CMAF/MSE.
  private _activeMediaType: 'canvas' | 'video' | null = null;
  private webAudioRequired = false;

  // Controllers
  private volumeCtrl: VolumeController | null = null;
  /** Live-edge aim from the catalog target, applied to each audio output. */
  private liveEdgeTargetSec: number | null = null;
  /** The largest catalog targetLatency (ms); 0 when none. */
  private catalogTargetLatencyMs = 0;
  private timeCtrl: TimeController | null = null;

  // Adapter instances (held for lifecycle)
  private readonly audioClock = new AudioAlignedClock();
  private readonly deferredAudio = new DeferredAudioOutput();
  private renderer: CanvasRenderer | null = null;
  /** Congestion-control class the browser reported for the latest transport. */
  private _congestionControl: string | undefined;
  private audioOutput: WebAudioOutput | null = null;
  private audioCtx: AudioContext | null = null;
  private _prepareAudioPromise: Promise<void> | null = null;

  // State
  private _state: PlayerState = 'idle';
  private _levels: Level[] = [];
  private _audioTracks: AudioTrack[] = [];
  private _currentLevel = -1;
  private _currentAudioTrack = 0;
  private _autoQuality: boolean;
  private _volume: number;
  private _muted: boolean;
  private _duration: number | undefined;
  private _currentTime = 0;
  private statsTimer: ReturnType<typeof setInterval> | null = null;

  // ─── Constructor ─────────────────────────────────────────────────

  /**
   * Create a new Player.
   *
   * @param container DOM element to render into.  When neither `options.canvas`
   *                  nor `options.video` is supplied the Player creates
   *                  `<canvas>` and/or `<video>` elements inside this container
   *                  automatically (classic behaviour).  Pass `null` when you
   *                  supply both media elements via `options` (e.g. in React).
   * @param options   Connection and playback options.  Optionally includes
   *                  `canvas` and/or `video` elements owned by the caller.
   */
  constructor(container: HTMLElement | null, options: PlayerOptions) {
    this.container = container;
    this.options = options;
    this._autoQuality = options.autoQuality ?? DEFAULTS.autoQuality;
    this._volume = this.clampVolume(options.volume ?? DEFAULTS.volume);
    this._muted = options.muted ?? DEFAULTS.muted;
    this.installLifecycleListeners();

    // Detect decode strategy
    this.strategy = detectStrategy();

    // ── Canvas element ──────────────────────────────────────────────
    if (options.canvas) {
      // Caller owns this element — use it as-is, no DOM mutations.
      this.canvas = options.canvas;
      this.ownsCanvas = false;
    } else if (container) {
      // Classic mode: create the element and append it to the container.
      this.canvas = document.createElement('canvas');
      this.canvas.style.width = '100%';
      this.canvas.style.height = '100%';
      this.canvas.style.objectFit = 'contain';
      this.canvas.hidden = this.strategy !== 'webcodecs';
      container.appendChild(this.canvas);
      this.ownsCanvas = true;
    }

    // ── Video element ───────────────────────────────────────────────
    if (options.video) {
      // Caller owns this element — use it as-is, no DOM mutations.
      this.videoElement = options.video;
      this.videoElement.volume = this._volume;
      this.videoElement.muted = this._muted;
      this.videoElement.addEventListener?.('volumechange', this.syncMutedFromElement);
      this.ownsVideo = false;
    } else if (container) {
      // Classic mode: create the element and append it to the container.
      this.videoElement = document.createElement('video');
      this.videoElement.style.width = '100%';
      this.videoElement.style.height = '100%';
      this.videoElement.style.objectFit = 'contain';
      this.videoElement.playsInline = true;
      this.videoElement.hidden = this.strategy === 'webcodecs';
      this.videoElement.volume = this._volume;
      this.videoElement.muted = this._muted;
      this.videoElement.addEventListener?.('volumechange', this.syncMutedFromElement);
      container.appendChild(this.videoElement);
      this.ownsVideo = true;
    }

    // Build MoqtPlayer config and create MoqtPlayer
    const moqtPlayerConfig = this.buildMoqtPlayerConfig();
    this.locmafDecoding = moqtPlayerConfig.locmafDecoding;
    this.selectionConfig = moqtPlayerConfig;
    this.engine = new MoqtPlayer(moqtPlayerConfig);

    // Wire MoqtPlayer events → Player events
    this.wireEngineEvents();

    // Time controller for timeupdate events
    this.timeCtrl = new TimeController(() => {
      // Use the video element's native currentTime when it is the active sink.
      // For owned elements we check the hidden flag; for borrowed elements we
      // rely on _activeMediaType (set after catalog_received), falling back to
      // the capability-detected strategy before the catalog arrives.
      let videoIsActive: boolean;
      if (this.ownsVideo) {
        videoIsActive = this.videoElement != null && !this.videoElement.hidden;
      } else {
        const effectiveType = this._activeMediaType ?? (this.strategy === 'webcodecs' ? 'canvas' : 'video');
        videoIsActive = effectiveType === 'video';
      }
      if (videoIsActive && this.videoElement) {
        this._currentTime = this.videoElement.currentTime * 1000;
      } else {
        this._currentTime = this.engine.stats.playbackDurationMs;
      }
      this.emitter.emit('timeupdate', { currentTime: this._currentTime });
    });
  }

  // ─── Properties ──────────────────────────────────────────────────

  /** Current player state. */
  get state(): PlayerState { return this._state; }

  /** Congestion-control class the browser applied to the current transport,
   *  or undefined where it does not report one. */
  get congestionControl(): string | undefined { return this._congestionControl; }

  /** The SUBSCRIBEs this player holds, with their MoQT state. */
  get subscriptions(): readonly SubscriptionStatus[] { return this.engine.subscriptions; }

  /** The followed namespace's state at the relay, or null when not following. */
  get namespaceState(): NamespaceState | null { return this.engine.namespaceState; }

  /** The catalog retrieval step; null in subscribe-only mode. */
  get catalogBootstrapPhase(): BootstrapPhase | null { return this.engine.catalogBootstrapPhase; }

  /**
   * Which media element is currently used as the render sink.
   *
   * Resolves to `'canvas'` (WebCodecs/LOC path) or `'video'` (MSE/CMAF path)
   * once the catalog has been received, or `null` before that.
   *
   * Useful when the caller owns the media elements (e.g. in React) and needs
   * to know which one to show after the `'ready'` event fires.
   */
  get activeMediaType(): 'canvas' | 'video' | null { return this._activeMediaType; }

  /** Current playback position in ms. */
  get currentTime(): number { return this._currentTime; }

  /** Last video draw evidence, not content position; null for unsupported outputs. */
  get videoPresentation(): VideoPresentation | null {
    if (this.presentationRetired) return null;
    const observation = this.engine.videoPresentation;
    return this.presentationRetired ? null : observation;
  }

  /** Stream duration in ms, or undefined for live. */
  get duration(): number | undefined { return this._duration; }

  /** Whether seek is available (timeline loaded). */
  get seekable(): boolean { return this.engine.seekable; }

  /** Current volume (0–1). */
  get volume(): number { return this._volume; }

  /** Whether audio is muted. */
  get muted(): boolean { return this._muted; }

  /** Available quality levels (sorted by bitrate, highest first). */
  get levels(): readonly Level[] { return this._levels; }

  /** Available catalog video views; select one with videoAltGroup at tune-in. */
  get videoGroups(): readonly AltGroup[] { return this.engine.availableVideoGroups; }

  /** Current quality level index, or -1 if unknown. */
  get currentLevel(): number { return this._currentLevel; }

  /** Whether ABR is active. */
  get autoQuality(): boolean { return this._autoQuality; }

  /** Available audio tracks. */
  get audioTracks(): readonly AudioTrack[] { return this._audioTracks; }

  /** Current audio track index. */
  get currentAudioTrack(): number { return this._currentAudioTrack; }

  // ─── Programs, views and audio languages ────────────────────────

  /** Catalog programs (renderGroups). */
  get availablePrograms(): readonly ProgramInfo[] { return this.engine.availablePrograms; }

  /** renderGroup of the program playing. */
  get currentProgram(): number | undefined { return this.engine.currentProgram; }

  /** Video views (altGroups) of the current program. */
  get availableViews(): readonly VideoViewInfo[] { return this.engine.availableViews; }

  /** altGroup of the view playing. */
  get currentView(): number | undefined { return this.engine.currentView; }

  /** Audio tracks of the current program, e.g. one per language. */
  get availableAudioTracks(): readonly AudioTrackInfo[] { return this.engine.availableAudioTracks; }

  /** Name of the audio track playing. */
  get currentAudioTrackName(): string | undefined { return this.engine.currentAudioTrack; }

  /** Switch program live: video and audio together, keeping the language when it can. */
  selectProgram(renderGroup: number): Promise<void> { return this.engine.selectProgram(renderGroup); }

  /** Switch to another view of the current program live; audio is untouched. */
  selectView(altGroup: number): Promise<void> { return this.engine.selectView(altGroup); }

  /** Switch audio track live (e.g. another language); video is untouched. */
  selectAudioTrack(trackName: string): Promise<void> { return this.engine.selectAudioTrack(trackName); }

  /** Simplified stats for UI display. */
  get stats(): PlayerStats {
    const s = this.engine.stats;
    // MSE path: the engine counts only WebCodecs frames; the element knows.
    const q = this._activeMediaType === 'video' && this.videoElement?.getVideoPlaybackQuality
      ? this.videoElement.getVideoPlaybackQuality() : null;
    return {
      framesDecoded: q ? q.totalVideoFrames : s.framesDecoded,
      framesRendered: q ? q.totalVideoFrames - q.droppedVideoFrames : s.framesRendered,
      framesDropped: q ? q.droppedVideoFrames : s.framesDropped,
      bitrate: s.currentBitrate,
      latencyMs: s.currentLatencyMs,
      stallCount: s.stallCount,
      timeToFirstFrameMs: s.timeToFirstFrameMs,
      ttffBreakdown: s.ttffBreakdown,
      resolution: s.currentResolution ?? null,
      videoCodec: s.currentVideoCodec ?? null,
      audioCodec: s.currentAudioCodec ?? null,
      sessionAgeMs: s.sessionAgeMs,
      stallDurationMs: s.totalStallDurationMs,
      ongoingStallMs: s.ongoingStallMs,
      gapCount: s.gapCount,
      avSkewMs: s.avSkewEwmaMs ?? null,
      cushionMs: this.cushionMs(),
      audioUnderruns: this.audioOutput?.underrunCount ?? 0,
      latency: s.latency,
    };
  }

  /** Playable media ahead of the playhead, per active path. */
  private cushionMs(): number | null {
    const v = this.videoElement;
    if (this._activeMediaType === 'video' && v) {
      let buffered: TimeRanges;
      try { buffered = v.buffered; } catch { return null; }
      const t = v.currentTime;
      for (let i = 0; i < buffered.length; i++) {
        if (buffered.start(i) <= t + 0.05 && t < buffered.end(i)) {
          return (buffered.end(i) - t) * 1000;
        }
      }
      return buffered.length ? 0 : null;
    }
    if (this.audioOutput) return this.audioOutput.scheduledAheadSec * 1000;
    return this.engine.stats.loc?.renderCushionMs ?? null;
  }

  // ─── Lifecycle Methods ───────────────────────────────────────────

  /**
   * Connect to the relay, fetch catalog, subscribe to tracks.
   * Resolves when the session is established and catalog is loaded.
   */
  async load(): Promise<void> {
    this.setState('loading');
    await this.engine.load();
  }

  /**
   * After a load() that got no session: go on trying, as after a lost session
   * (`session_reconnecting`). False when there is nothing to retry.
   */
  retryLoad(reason: string): boolean {
    return this.engine.retryLoad(reason);
  }

  /**
   * Start playback. In 'auto' mode, creates AudioContext eagerly.
   * In 'gesture' mode, audio stays deferred until prepareAudio()/unmute().
   */
  play(): void {
    this.hiddenPause = null;
    if (this.options.audioActivation !== 'gesture') {
      this.ensureAudioContext();
    }
    this.engine.play();
    this.renderer?.start();
    this.timeCtrl?.start();
    this.startStatsTimer();
    this.setState('playing');
    this.emitter.emit('play', {});
  }

  /** Pause playback (REQUEST_UPDATE forward:0). */
  pause(): void {
    this.hiddenPause = null;
    this.engine.pause();
    this.renderer?.stop();
    this.timeCtrl?.stop();
    this.setState('paused');
    this.emitter.emit('pause', {});
  }

  /** Toggle between play and pause. */
  togglePlay(): void {
    if (this._state === 'playing') this.pause();
    else this.play();
  }

  /** Seek to a position in ms (requires timeline). */
  async seek(timeMs: number): Promise<void> {
    this.emitter.emit('seeking', { targetTime: timeMs });
    await this.engine.seek(timeMs);
    this._currentTime = timeMs;
    this.emitter.emit('seeked', { currentTime: timeMs });
  }

  /**
   * Set quality level by index, or 'auto' for ABR.
   *
   * When a number is passed, ABR is disabled and the engine switches
   * to the specified track. `_currentLevel` is NOT updated until the
   * `quality_switched` event fires (deferred commit).
   *
   * When 'auto' is passed, ABR is re-enabled on the engine.
   */
  async setQuality(levelIndex: number | 'auto'): Promise<void> {
    if (levelIndex === 'auto') {
      this._autoQuality = true;
      this.engine.setAutoQuality(true);
      return;
    }
    if (levelIndex < 0 || levelIndex >= this._levels.length) return;
    this._autoQuality = false;
    this.engine.setAutoQuality(false);
    const level = this._levels[levelIndex]!;
    await this.engine.selectVideoTrack(level.trackName, 'manual');
  }

  /**
   * Apply playback settings to the running session without a reload; video
   * keeps playing. Throws on an invalid merged config, changing nothing.
   */
  updatePlayback(update: PlaybackUpdate): void {
    this.engine.updatePlayback(update);
    // Top-level keys stay top-level, the rest go in moqtPlayerConfig; either replaces a moqtPlayerConfig override.
    const top: Record<string, unknown> = { ...this.options };
    const engine: Record<string, unknown> = { ...this.options.moqtPlayerConfig };
    for (const [key, value] of Object.entries(update)) {
      delete engine[key];
      const into = (PLAYER_PLAYBACK_KEYS as readonly string[]).includes(key) ? top : engine;
      if (value === undefined) delete into[key];
      else into[key] = value;
    }
    top['moqtPlayerConfig'] = engine;
    this.options = top as unknown as PlayerOptions;
    if ('targetLatencyMs' in update) this.aimLiveEdge();
  }

  /** Set audio track by index. */
  setAudioTrack(index: number): void {
    if (index >= 0 && index < this._audioTracks.length) {
      this._currentAudioTrack = index;
      // TODO: route to engine audio track switch when API is available
    }
  }

  /** Set volume (0–1). Does NOT activate audio — use unmute() for that. */
  setVolume(vol: number): void {
    this._volume = this.clampVolume(vol);
    this.applyVolumeState();
    this.emitter.emit('volumechange', { volume: this.volume, muted: this.muted });
  }

  /** Mute audio. */
  mute(): void {
    this._muted = true;
    this.applyVolumeState();
    this.emitter.emit('volumechange', { volume: this.volume, muted: this.muted });
  }

  /**
   * Unmute audio. If audio has not been prepared yet (audioActivation: 'gesture'),
   * this creates the AudioContext and activates the deferred audio output.
   * **Call from a user gesture** to satisfy browser autoplay policy.
   */
  async unmute(): Promise<void> {
    await this.prepareAudio();
    this._muted = false;
    this.applyVolumeState();
    this.emitter.emit('volumechange', { volume: this.volume, muted: this.muted });
  }

  /**
   * Toggle mute on/off. On first unmute with audioActivation: 'gesture',
   * creates the AudioContext (async). Returns a Promise — safe to ignore
   * if you don't need to await audio readiness.
   */
  async toggleMute(): Promise<void> {
    if (this._muted) {
      await this.unmute();
    } else {
      this.mute();
    }
  }

  /**
   * Prepare audio for playback. Creates AudioContext (WebCodecs path only),
   * attaches the audio-aligned clock, creates VolumeController, and — under
   * `audioActivation: 'gesture'` — activates the deferred audio output.
   *
   * When the selected audio uses MSE, the HTMLVideoElement owns audio and
   * no AudioContext is created. Safe to call either way.
   *
   * **Call from a user gesture** to satisfy browser autoplay policy.
   *
   * Safe to call multiple times — returns the same promise if already in progress.
   * Retries on failure (does not latch on rejected resume).
   */
  async prepareAudio(): Promise<void> {
    if (this._activeMediaType === 'video' && !this.webAudioRequired) return;

    if (this._prepareAudioPromise) return this._prepareAudioPromise;

    this._prepareAudioPromise = (async () => {
      this.ensureAudioContext();
      await this.audioCtx!.resume();

      // Only the deferred proxy needs a real output installed here. Eager mode
      // wires one at pipeline creation; replacing it would orphan the output the
      // decoder feeds, leaving every audio gauge reading a dead instance.
      if (this.options.audioActivation === 'gesture' && !this.deferredAudio.isActive) {
        const dest = this.volumeCtrl?.destinationNode;
        // Delay unification: the shared playout cushion arrives inside
        // renderTimeUs (CommandDispatcher adds getPlaybackDelayUs) — the
        // output must not add a second, divergent delay of its own.
        const real = new WebAudioOutput(this.audioCtx!, dest, 0, this.audioClock);
        if (this.liveEdgeTargetSec !== null) real.setTargetAheadSec(this.liveEdgeTargetSec);
        this.audioOutput = real;
        this.deferredAudio.activate(real);
      }
    })();

    try {
      await this._prepareAudioPromise;
    } catch (err) {
      // Reset so next call retries instead of returning a rejected promise
      this._prepareAudioPromise = null;
      throw err;
    }
  }

  // ─── Event API ───────────────────────────────────────────────────

  /**
   * Subscribe to a player event. Returns an unsubscribe function.
   *
   * ```ts
   * const unsub = player.on('timeupdate', (e) => seekBar.value = e.currentTime);
   * // later:
   * unsub();
   * ```
   */
  on<K extends keyof PlayerEventMap>(
    event: K,
    handler: (data: PlayerEventMap[K]) => void,
  ): () => void {
    return this.emitter.on(event, handler);
  }

  /** Unsubscribe from a player event. */
  off<K extends keyof PlayerEventMap>(
    event: K,
    handler: (data: PlayerEventMap[K]) => void,
  ): void {
    this.emitter.off(event, handler);
  }

  // ─── Cleanup ─────────────────────────────────────────────────────

  /**
   * Report page-lifecycle transitions; re-join live after RESUME_JUMP_TO_LIVE_MS frozen.
   * The engine counts the time frozen or in the back/forward cache as a pause.
   */
  private readonly onLifecycle = (kind: 'hidden' | 'visible' | 'frozen' | 'resumed'): void => {
    if (kind === 'hidden' || kind === 'frozen') {
      if (kind === 'frozen' && this.suspended) return;
      this.awaySinceMs ??= Date.now();
      if (kind === 'frozen') {
        this.frozenSinceMs ??= Date.now();
        this.suspended = true;
        this.engine.setSuspended(true);
      }
      this.emitter.emit('lifecycle', { state: kind });
      if (kind === 'hidden') this.startHiddenProbe();
      return;
    }
    // Visible or resumed, the page runs again.
    this.suspended = false;
    this.engine.setSuspended(false);
    this.stopHiddenProbe();
    // A frozen page can resume while still hidden: it stays paused and is watched again.
    if (typeof document !== 'undefined' && document.hidden) {
      this.startHiddenProbe();
      if (this.hiddenPause !== null) return;
    }
    const now = Date.now();
    const awayMs = this.awaySinceMs === null ? 0 : now - this.awaySinceMs;
    const frozenMs = this.frozenSinceMs === null ? 0 : now - this.frozenSinceMs;
    this.awaySinceMs = null;
    this.frozenSinceMs = null;
    const rejoin = this.hiddenPause !== null;
    this.emitter.emit('lifecycle', { state: kind, awayMs, ...(rejoin ? { rejoined: true } : {}) });
    this.engine.reconnectNow();
    if (rejoin) {
      // From paused, play() resets the pipelines and resumes forwarding at the live edge.
      this.play();
      return;
    }
    // A frozen page comes back with its media element and audio context suspended.
    if (this.state === 'playing') {
      this.engine.resumeSuspendedPlayback();
      if (this.audioCtx && this.audioCtx.state !== 'running' && this.audioCtx.state !== 'closed') {
        void this.audioCtx.resume().catch(() => { /* needs a gesture */ });
      }
    }
    if (frozenMs >= Player.RESUME_JUMP_TO_LIVE_MS && this.state === 'playing') {
      this.engine.jumpToLive(`resumed after ${(frozenMs / 1000).toFixed(1)}s frozen`);
    }
  };

  /** pauseWhenHidden: once a second while hidden and playing, until it pauses. */
  private startHiddenProbe(): void {
    if (!this.options.pauseWhenHidden || this.hiddenProbe !== null || this._state !== 'playing') return;
    const hiddenAtMs = Date.now();
    let dueMs = hiddenAtMs + Player.HIDDEN_PROBE_MS;
    const probe = (): void => {
      this.hiddenProbe = null;
      if (this._state !== 'playing' || typeof document === 'undefined' || !document.hidden) return;
      const now = Date.now();
      const lateMs = now - dueMs;
      if (lateMs >= Player.HIDDEN_THROTTLED_LATE_MS) {
        this.pauseForHidden('throttled', lateMs);
      } else if (now - hiddenAtMs >= Player.HIDDEN_SILENT_PAUSE_MS && this.isSilent()) {
        this.pauseForHidden('silent');
      } else {
        dueMs = now + Player.HIDDEN_PROBE_MS;
        this.hiddenProbe = setTimeout(probe, Player.HIDDEN_PROBE_MS);
      }
    };
    this.hiddenProbe = setTimeout(probe, Player.HIDDEN_PROBE_MS);
  }

  private stopHiddenProbe(): void {
    if (this.hiddenProbe === null) return;
    clearTimeout(this.hiddenProbe);
    this.hiddenProbe = null;
  }

  /** Muted, at volume 0, or with its audio context not running. */
  private isSilent(): boolean {
    return this._muted || this._volume === 0
      || (this.audioCtx !== null && this.audioCtx.state !== 'running');
  }

  private pauseForHidden(reason: 'silent' | 'throttled', lateMs?: number): void {
    this.pause();
    this.hiddenPause = reason;
    this.emitter.emit('lifecycle', {
      state: 'hidden', paused: reason, ...(lateMs !== undefined ? { lateMs: Math.round(lateMs) } : {}),
    });
  }

  private readonly onVisibilityChange = (): void =>
    this.onLifecycle(document.hidden ? 'hidden' : 'visible');
  private readonly onFreeze = (): void => this.onLifecycle('frozen');
  private readonly onResume = (): void => {
    if (this.suspended) this.onLifecycle('resumed');
  };
  /** Back/forward cache. Chromium also fires freeze after pagehide and resume before pageshow. */
  private readonly onPageHide = (e: PageTransitionEvent): void => {
    if (e.persisted) this.onLifecycle('frozen');
  };
  private readonly onPageShow = (e: PageTransitionEvent): void => {
    if (e.persisted && this.suspended) this.onLifecycle('resumed');
  };

  /** No-op without a DOM (tests, Node). */
  private installLifecycleListeners(): void {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
    document.addEventListener('visibilitychange', this.onVisibilityChange);
    document.addEventListener('freeze', this.onFreeze);
    document.addEventListener('resume', this.onResume);
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    window.addEventListener('pagehide', this.onPageHide);
    window.addEventListener('pageshow', this.onPageShow);
  }

  private removeLifecycleListeners(): void {
    this.stopHiddenProbe();
    if (typeof document === 'undefined' || typeof document.removeEventListener !== 'function') return;
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
    document.removeEventListener('freeze', this.onFreeze);
    document.removeEventListener('resume', this.onResume);
    if (typeof window === 'undefined' || typeof window.removeEventListener !== 'function') return;
    window.removeEventListener('pagehide', this.onPageHide);
    window.removeEventListener('pageshow', this.onPageShow);
  }

  /** Destroy the player and release all resources. */
  async destroy(): Promise<void> {
    this.removeLifecycleListeners();
    this.presentationRetired = true;
    this.timeCtrl?.stop();
    this.stopStatsTimer();
    this.renderer?.destroy();
    if (this.audioCtx && this.audioCtx.state !== 'closed') {
      await this.audioCtx.close();
    }
    this.audioClock.detachAudioContext();
    await this.engine.destroy();
    this.videoElement?.removeEventListener?.('volumechange', this.syncMutedFromElement);

    // Remove owned DOM elements (never touch caller-provided elements).
    // ownsCanvas/ownsVideo are only true when container was non-null (invariant),
    // so the optional chaining on container is a safety net only.
    if (this.ownsCanvas && this.canvas?.parentNode === this.container) {
      this.container?.removeChild(this.canvas);
    }
    if (this.ownsVideo && this.videoElement?.parentNode === this.container) {
      this.container?.removeChild(this.videoElement);
    }

    this.setState('idle');
  }

  // ─── Private: MoqtPlayer Config ──────────────────────────────────────

  private buildMoqtPlayerConfig(): MoqtPlayerConfig {
    const opts = this.options;
    // Unset: offer every draft and play the one the relay picks.
    const draftVersion = opts.draftVersion;
    const transportFactory = createWebTransport({
      ...(opts.certHash ? { certHash: opts.certHash } : {}),
      ...(opts.congestionControl ? { congestionControl: opts.congestionControl } : {}),
      ...(draftVersion !== undefined ? { draftVersion } : {}),
    });

    const base: MoqtPlayerConfig = {
      url: opts.url,
      namespace: opts.namespace,
      ...(draftVersion !== undefined ? { draftVersion } : {}),
      ...(opts.congestionControl ? { congestionControl: opts.congestionControl } : {}),
      autoQuality: opts.autoQuality ?? DEFAULTS.autoQuality,
      startLevel: opts.startLevel ?? DEFAULTS.startLevel,
      clock: this.audioClock,
      // Every transport, a reconnect's included, records what the browser applied.
      createTransport: async (url, hint) => {
        const transport = await transportFactory(url, hint);
        this._congestionControl = transport.congestionControl;
        return transport;
      },
      createConnection: () => new MoqtConnection(
        draftVersion,
        opts.maxPendingStreams === undefined ? {} : { maxPendingUniStreams: opts.maxPendingStreams },
      ),
      // Asks the decoder the track would use (MSE or WebCodecs); without that API, or on error, the track is tried.
      canDecodeVideo: async (track): Promise<boolean> => {
        const codec = track.codec;
        if (!codec) return true;
        try {
          if (usesMsePath(track.packaging, this.locmafDecoding)) {
            return typeof MediaSource === 'undefined' || MediaSource.isTypeSupported(`video/mp4; codecs="${codec}"`);
          }
          if (typeof VideoDecoder === 'undefined') return true;
          const { supported } = await VideoDecoder.isConfigSupported({
            codec, ...(track.width && track.height ? { codedWidth: track.width, codedHeight: track.height } : {}),
          });
          return supported === true;
        } catch {
          return true;
        }
      },
    };

    if (this.strategy === 'webcodecs') {
      Object.assign(base, {
        createVideoDecoder: () => new WebCodecsVideoDecoder(),
        createAudioDecoder: () => new WebCodecsAudioDecoder(),
        createRenderer: () => {
          // A caller-owned canvas keeps its size (no DOM mutations); our own
          // follows the frame size and is letterboxed by object-fit.
          this.renderer = new CanvasRenderer(this.canvas!, { clock: this.audioClock, followFrameSize: this.ownsCanvas });
          // Catalog discovery can create the pipeline after play() has returned.
          if (this._state === 'playing') this.renderer.start();
          return this.renderer;
        },
        createAudioOutput: () => {
          this.webAudioRequired = true;
          if (this.options.audioActivation === 'gesture') {
            // Deferred: drops audio until prepareAudio()/unmute() from user gesture
            return this.deferredAudio;
          }
          // Eager: create AudioContext immediately (backward compat)
          this.ensureAudioContext();
          const dest = this.volumeCtrl?.destinationNode;
          // Delay unification: the shared playout cushion arrives inside
          // renderTimeUs (CommandDispatcher adds getPlaybackDelayUs) — the
          // output must not add a second, divergent delay of its own.
          this.audioOutput = new WebAudioOutput(this.audioCtx!, dest, 0, this.audioClock);
          if (this.liveEdgeTargetSec !== null) {
            this.audioOutput.setTargetAheadSec(this.liveEdgeTargetSec);
          }
          return this.audioOutput;
        },
      });
    }

    Object.assign(base, {
      // Latency settings are read when the adapter is built, moqtPlayerConfig overrides winning.
      createMediaSource: () => {
        const cur = { ...this.options, ...this.options.moqtPlayerConfig };
        return new MseMediaSource(this.videoElement!, {
          ...(this.options.targetLatencyMs !== undefined
            ? { targetAheadSec: this.options.targetLatencyMs / 1000 } : {}),
          ...(cur.latencyMode !== undefined ? { latencyMode: cur.latencyMode } : {}),
          ...(cur.smoothCeilingMs !== undefined ? { smoothCeilingSec: cur.smoothCeilingMs / 1000 } : {}),
          ...(cur.smoothFloorMs !== undefined ? { smoothFloorSec: cur.smoothFloorMs / 1000 } : {}),
        });
      },
      createCmafAssembler: (opts: { onSegment: (mediaType: 'video' | 'audio', segment: Uint8Array) => void }) =>
        new CmafAssembler(opts),
    });

    if (opts.maxResolution) {
      (base as unknown as Record<string, unknown>).capLevelToResolution = opts.maxResolution;
    }
    if (opts.videoAltGroup !== undefined) {
      Object.assign(base, { videoAltGroup: opts.videoAltGroup });
    }
    if (opts.targetLatencyMs !== undefined) {
      (base as unknown as Record<string, unknown>).targetLatencyMs = opts.targetLatencyMs;
    }
    if (opts.latencyMode !== undefined) Object.assign(base, { latencyMode: opts.latencyMode });
    if (opts.smoothCeilingMs !== undefined) Object.assign(base, { smoothCeilingMs: opts.smoothCeilingMs });
    if (opts.smoothFloorMs !== undefined) Object.assign(base, { smoothFloorMs: opts.smoothFloorMs });
    if (opts.authTokens) {
      (base as unknown as Record<string, unknown>).authTokens = opts.authTokens;
    }
    if (opts.authorization !== undefined) {
      Object.assign(base, { authorization: opts.authorization });
    }

    // Power-user escape hatch: merge moqtPlayerConfig overrides last
    if (opts.moqtPlayerConfig) {
      Object.assign(base, opts.moqtPlayerConfig);
    }

    return base;
  }

  // ─── Private: Event Bridging ─────────────────────────────────────

  private wireEngineEvents(): void {
    // Pass-through: catalog state and per-object arrivals carry no UI
    // semantics of their own, but diagnostics and measurement need them
    // and the engine is not public.
    this.engine.on('catalog_updated', (e) => {
      this.emitter.emit('catalog_updated', { catalog: e.catalog });
      this.followCatalogLevels(e.catalog);
    });
    // Size and text only: the payload itself stays inside the engine.
    this.engine.on('catalog_raw', (e) => {
      this.emitter.emit('catalog_raw', {
        bytes: e.payload?.byteLength ?? 0,
        text: e.text ?? null,
      });
    });
    this.engine.on('media_object', (e) => {
      this.emitter.emit('media_object', {
        mediaType: e.mediaType,
        trackName: e.trackName,
        groupId: e.groupId,
        objectId: e.objectId,
        kind: e.kind,
        // Size only: the payload itself stays inside the engine.
        bytes: e.payload?.byteLength ?? 0,
        captureTimestamp: e.captureTimestamp,
        timestampIsWallClock: e.timestampIsWallClock,
        isKeyframe: e.isKeyframe,
        captureTimes: e.captureTimes,
        timingError: e.timingError,
      });
    });

    this.engine.on('catalog_received', (e) => {
      this.emitter.emit('catalog_received', { catalog: e.catalog });
      // Catalog events precede subscription selection. A missing requested
      // group is reported by the engine, not thrown from an event listener.
      const config = this.selectionConfig;
      const knownVideo = !config.catalog && !config.disableVideo ? config.knownTracks?.video : undefined;
      const activeVideo = knownVideo && e.catalog.tracks.find(t => t.role === 'video' && t.name === knownVideo.name);
      const selectionCatalog = activeVideo ? {
        ...e.catalog, tracks: e.catalog.tracks.filter(t => t.role !== 'video' || t.altGroup === activeVideo.altGroup),
      } : e.catalog;
      const selector = new QualityController({
        autoQuality: config.autoQuality ?? true,
        startLevel: config.startLevel ?? 'auto',
        ...(config.capLevelToResolution ? { capLevelToResolution: config.capLevelToResolution } : {}),
        qualitySwitchCooldownMs: config.qualitySwitchCooldownMs ?? 5000,
        clock: this.audioClock,
      });
      let selected;
      try {
        selected = selector.selectInitialTracks(selectionCatalog, config);
        if (activeVideo) {
          selector.commitVideoTrack(activeVideo.name);
          selected = { ...selected, video: activeVideo };
        }
      } catch {
        this._levels = [];
        return;
      }
      this._levels = mapLevels({ ...e.catalog, tracks: [...selector.allAlternatives] });
      this._audioTracks = mapAudioTracks(e.catalog);
      // cmaf renders through MSE into the <video> element, as does locmaf
      // unless the engine decodes it frame by frame onto the canvas.
      const sinkTrack = selected.video ?? selected.audio;
      const hasCmaf = sinkTrack !== undefined && usesMsePath(sinkTrack.packaging, this.locmafDecoding);

      this.catalogTargetLatencyMs = Math.max(0, ...e.catalog.tracks.map((t) => Number(t.targetLatency) || 0));
      this.aimLiveEdge();

      // Record which element is the active render sink so callers can react.
      this._activeMediaType = hasCmaf ? 'video' : 'canvas';
      this.webAudioRequired = selected.audio !== undefined && !usesMsePath(selected.audio.packaging, this.locmafDecoding);
      this.applyVolumeState();

      // Only toggle visibility on elements the Player created itself.
      // Caller-provided (borrowed) elements are never mutated.
      if (this.ownsCanvas && this.canvas) this.canvas.hidden = hasCmaf;
      if (this.ownsVideo && this.videoElement) this.videoElement.hidden = !hasCmaf;
      this.emitter.emit('ready', {
        levels: this._levels,
        audioTracks: this._audioTracks,
        duration: this._duration,
      });
      this.emitter.emit('levelsloaded', { levels: this._levels });
      // A reconnect's catalog finds playback running, or paused by the viewer or while hidden: leave it.
      if ((this.options.autoplay ?? DEFAULTS.autoplay) && this._state !== 'playing' && this._state !== 'paused') {
        this.play();
      }
    });

    this.engine.on('first_frame', () => {
      this.emitter.emit('playing', {});
    });

    this.engine.on('stall', (e) => {
      this.emitter.emit('stall', { durationMs: e.durationMs });
    });

    this.engine.on('stall_recovered', (e) => {
      this.emitter.emit('stall_recovered', { durationMs: e.durationMs });
    });

    this.engine.on('session_closed', (e) => {
      this.emitter.emit('session_closed', {
        ...(e.error !== undefined ? { code: e.error } : {}),
        ...(e.reason !== undefined ? { reason: e.reason } : {}),
      });
    });

    this.engine.on('session_reconnecting', (e) => {
      this.emitter.emit('session_reconnecting', { attempt: e.attempt, delayMs: e.delayMs });
    });

    this.engine.on('session_established', () => {
      this.emitter.emit('session_established', {});
    });

    this.engine.on('session_migrated', () => {
      this.emitter.emit('session_migrated', {});
    });

    this.engine.on('namespace_state', (e) => {
      this.emitter.emit('namespace_state', { state: e.state, detail: e.detail });
    });

    this.engine.on('track_unsubscribed', (e) => {
      this.emitter.emit('track_unsubscribed', { trackName: e.trackName, reason: e.reason });
    });

    this.engine.on('track_subscribe_failed', (e) => {
      this.emitter.emit('track_subscribe_failed', {
        trackName: e.trackName, mediaType: e.mediaType, errorCode: e.errorCode, reason: e.reason,
      });
    });

    this.engine.on('state_changed', (e) => {
      if (e.to === 'ended') {
        this.timeCtrl?.stop();
        this.stopStatsTimer();
        this.setState('ended');
        this.emitter.emit('ended', {});
      }
    });

    this.engine.on('quality_switched', (e) => {
      const level = this._levels.find(l => l.trackName === e.toTrackName);
      if (level) {
        this._currentLevel = level.index;
        this.emitter.emit('qualitychange', { level, auto: this._autoQuality });
      }
    });
    forwardSelectionEvents(this.engine, this.emitter, (levels, current) => this.applyViewLevels(levels, current));

    this.engine.on('duration_changed', (e) => {
      this._duration = e.durationMs;
      this.emitter.emit('durationchange', { duration: e.durationMs });
    });

    this.engine.on('error', (e) => {
      const severity = e.error.severity === 'fatal' ? 'fatal' as const : 'recoverable' as const;
      this.emitter.emit('error', {
        severity,
        code: e.error.code,
        message: e.error.message,
      });
      if (severity === 'fatal') {
        this.setState('error');
      }
    });
  }

  /**
   * Aim the live edge at the declared target. The audio output is built
   * later, at pipeline creation, so the aim is stored for it too.
   */
  private aimLiveEdge(): void {
    const targetMs = this.options.targetLatencyMs ?? this.catalogTargetLatencyMs;
    if (targetMs > 0) {
      this.liveEdgeTargetSec = (targetMs / 1000) / 2;
      this.audioOutput?.setTargetAheadSec(this.liveEdgeTargetSec);
    }
  }

  /** Rebuild the levels when a catalog update changes the ladder, keeping the current level by track name. */
  private followCatalogLevels(catalog: CatalogState): void {
    const ladder = new Set(this.engine.availableVideoTracks.map(t => t.name));
    if (ladder.size === 0) return;
    const levels = mapLevels({ ...catalog, tracks: catalog.tracks.filter(t => t.role === 'video' && ladder.has(t.name)) });
    if (JSON.stringify(levels) === JSON.stringify(this._levels)) return;
    this._levels = levels;
    const current = this.engine.currentVideoTrack;
    this._currentLevel = levels.findIndex(l => l.trackName === current);
    this.emitter.emit('levelsloaded', { levels });
  }

  /** A view switch replaced the quality ladder. */
  private applyViewLevels(levels: Level[], current: number): void {
    this._levels = levels;
    this._currentLevel = current;
    this.emitter.emit('levelsloaded', { levels });
    const level = levels[current];
    if (level) this.emitter.emit('qualitychange', { level, auto: this._autoQuality });
  }

  // ─── Private: State ──────────────────────────────────────────────

  private setState(state: PlayerState): void {
    if (this._state === state) return;
    const prev = this._state;
    this._state = state;
    // Avoid emitting during destroy after listeners are cleared
    if (prev !== 'idle' || state !== 'idle') {
      this.emitter.emit('statechange', { state });
    }
  }

  // ─── Private: Audio ──────────────────────────────────────────────

  private ensureAudioContext(): void {
    if (this.audioCtx) return;
    this.audioCtx = new AudioContext();
    // Created without a gesture the context stays suspended; resume it on
    // the first one so autoplay gets audio without a pause/play round trip.
    if (this.audioCtx.state === 'suspended' && typeof document !== 'undefined') {
      const resume = () => { void this.audioCtx?.resume(); };
      for (const ev of ['pointerdown', 'keydown']) {
        document.addEventListener(ev, resume, { once: true, passive: true });
      }
    }
    this.audioClock.attachAudioContext(this.audioCtx);
    this.volumeCtrl = new VolumeController(this.audioCtx, {
      initialVolume: this._volume,
      initialMuted: this._muted,
    });
  }

  /**
   * Apply volume/mute to both audio outputs. The visible video sink does not
   * determine where audio plays (LOC video can accompany CMAF audio).
   *
   * - CMAF/MSE path: HTMLVideoElement owns audio playout.
   * - LOC/WebCodecs path: WebAudioOutput graph owns audio playout.
   */
  private applyVolumeState(): void {
    if (this.videoElement) {
      this.videoElement.volume = this._volume;
      this.videoElement.muted = this._muted;
    }

    if (this.strategy === 'webcodecs') {
      // Don't create AudioContext from volume/mute state changes in gesture mode.
      // Audio activation only happens via prepareAudio()/unmute().
      if (this.options.audioActivation !== 'gesture' && (this._activeMediaType !== 'video' || this.webAudioRequired)) {
        this.ensureAudioContext();
      }
      this.volumeCtrl?.setVolume(this._volume);
      this.volumeCtrl?.setMuted(this._muted);
    }
  }

  private clampVolume(vol: number): number {
    return Math.max(0, Math.min(1, vol));
  }

  // ─── Private: Stats ──────────────────────────────────────────────

  private startStatsTimer(): void {
    if (this.statsTimer) return;
    this.statsTimer = setInterval(() => {
      this.emitter.emit('stats', this.stats);
    }, 1000);
  }

  private stopStatsTimer(): void {
    if (this.statsTimer) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
  }
}
