/**
 * CommandDispatcher — bridges sans-I/O playback core and browser adapters.
 *
 * Routes DecoderCommands (from PlaybackPipeline) to adapter instances
 * (VideoDecoderLike, AudioDecoderLike) and wires their callbacks through
 * to the renderer/audio-output and back to the player's event system.
 *
 * The dispatcher enriches configure commands with codec metadata from the
 * MSF catalog — the pipeline only knows about binary extradata, while
 * the browser's WebCodecs API needs the full codec string and dimensions.
 *
 * @see draft-ietf-moq-loc-01 §2.1 (video bitstream = EncodedVideoChunk.data)
 * @see draft-ietf-moq-loc-01 §2.3.2.1 (Video Config → VideoDecoderConfig.description)
 * @see draft-ietf-moq-loc-01 §4.1 (audio independently decodable)
 * @see draft-ietf-moq-msf-00 §5.1.24 (codec string)
 * @see draft-ietf-moq-msf-00 §5.1.29 (width → codedWidth)
 * @see draft-ietf-moq-msf-00 §5.1.30 (height → codedHeight)
 * @see draft-ietf-moq-msf-00 §5.1.25 (samplerate)
 * @see draft-ietf-moq-msf-00 §5.1.26 (channelConfig)
 * @module
 */

import type { DecoderCommand, DecoderFeedback } from '@openmoq/playback';
import type { VideoDecoderLike, AudioDecoderLike, VideoRendererLike, AudioOutputLike, VideoPresentation } from './interfaces.js';

// ─── Queue pressure hysteresis thresholds ─────────────────────────────

/** Emit queue_pressure when depth rises to this level. @see draft-ietf-moq-transport-16 §7 */
const QUEUE_HIGH_THRESHOLD = 8;
/** Emit queue_pressure (cleared) when depth drops to this level. */
const QUEUE_LOW_THRESHOLD = 4;

// ─── Options ──────────────────────────────────────────────────────────

export interface CommandDispatcherOptions {
  readonly videoDecoder?: VideoDecoderLike;
  readonly audioDecoder?: AudioDecoderLike;
  readonly renderer?: VideoRendererLike;
  readonly audioOutput?: AudioOutputLike;

  /** Codec string from MSF catalog for video. @see draft-ietf-moq-msf-00 §5.1.24 */
  readonly videoCodec?: string;
  /** Coded width from MSF catalog. @see draft-ietf-moq-msf-00 §5.1.29 */
  readonly videoWidth?: number;
  /** Coded height from MSF catalog. @see draft-ietf-moq-msf-00 §5.1.30 */
  readonly videoHeight?: number;

  /** Codec string from MSF catalog for audio. @see draft-ietf-moq-msf-00 §5.1.24 */
  readonly audioCodec?: string;
  /** Sample rate from MSF catalog. @see draft-ietf-moq-msf-00 §5.1.25 */
  readonly audioSampleRate?: number;
  /** Channel count from MSF catalog channelConfig. @see draft-ietf-moq-msf-00 §5.1.26 */
  readonly audioChannels?: number;

  readonly onFirstFrame?: () => void;
  readonly onStall?: (durationMs: number) => void;
  /** A detected stall ended with a rendered frame. Full outage length. */
  readonly onStallRecovered?: (durationMs: number) => void;
  readonly onFrameRendered?: (captureTimestampUs: bigint, actualRenderUs: number) => void;
  /**
   * Measured A/V skew at video frame render time:
   * `skewUs = videoFrameCaptureUs − audioOutput.playheadCaptureUs()`.
   * Positive = video ahead of audible audio. Only fired when the audio
   * output exposes a playhead AND audio is currently audible — pure
   * observability, no effect on scheduling or rendering.
   */
  readonly onAvSkew?: (skewUs: number) => void;
  readonly onError?: (mediaType: 'video' | 'audio', error: Error) => void;

  /** Feedback callback for pipeline backpressure. @see draft-ietf-moq-transport-16 §7 */
  readonly onFeedback?: (fb: DecoderFeedback) => void;

  /**
   * Recompute video render time at decode output.
   *
   * Called when a decoded VideoFrame arrives, with the frame's CaptureTimestamp.
   * Returns a fresh render time computed from the SyncController at THIS moment,
   * not the stale render time computed at pipeline processing time.
   *
   * This eliminates startup stutter from async decode latency — render times
   * are always relative to the current clock, not the clock at decode input.
   *
   * @see draft-ietf-moq-loc-01 §2.3.1.1 (CaptureTimestamp)
   */
  readonly recomputeVideoRenderTime?: (captureTimestampUs: bigint, fromHoldQueue?: boolean) => number;
  /** Current playback delay (µs) for A/V sync — applied to audio so it
   *  matches the same delay that recomputeVideoRenderTime adds to video.
   *  Given the buffer's render time, a smooth latency policy may raise it. */
  readonly getPlaybackDelayUs?: (renderTimeUs?: number) => number;

  /**
   * Returns true when the sync reference is established.
   * When false, decoded video frames are held in a queue instead of
   * being sent to the renderer. Drained on the first frame arrival
   * after the reference is ready.
   * @see Chromium VideoRendererAlgorithm (OnTimeProgressing gate)
   */
  readonly hasSyncReference?: () => boolean;

  /** The page is hidden: video is held, not decoded. Default: `document.visibilityState === 'hidden'`. */
  readonly isHidden?: () => boolean;
  /** Back in view, video decoding waits for a keyframe (too much was held); called once per return. */
  readonly onVideoKeyframeWanted?: () => void;
  /** A video chunk went to the decoder; `key` for a keyframe. */
  readonly onVideoDecoded?: (key: boolean) => void;
}

type DecodeVideo = Extract<DecoderCommand, { type: 'decode_video' }>;

const documentHidden = (): boolean =>
  (globalThis as { document?: { visibilityState?: string } }).document?.visibilityState === 'hidden';

// ─── CommandDispatcher ────────────────────────────────────────────────

/**
 * Routes DecoderCommands to browser adapter instances.
 *
 * The PlaybackPipeline (sans-I/O) emits typed commands. This class
 * translates them into adapter method calls and wires the adapter
 * callbacks (decoded frames, errors) back to the player's event system.
 */
export class CommandDispatcher {
  private readonly videoDecoder: VideoDecoderLike | undefined;
  private readonly audioDecoder: AudioDecoderLike | undefined;
  private readonly renderer: VideoRendererLike | undefined;
  private readonly audioOutput: AudioOutputLike | undefined;

  private videoCodec: string;
  private videoWidth: number | undefined;
  private videoHeight: number | undefined;
  private audioCodec: string;
  private audioSampleRate: number | undefined;
  private audioChannels: number | undefined;

  private readonly onError: ((mediaType: 'video' | 'audio', error: Error) => void) | undefined;
  private readonly onFeedback: ((fb: DecoderFeedback) => void) | undefined;

  /** Hysteresis state for queue pressure — prevents oscillation. */
  private videoQueuePressureHigh = false;
  private audioQueuePressureHigh = false;
  private renderFeedbackRetired = false;

  /** Hold queue for video frames decoded before sync reference exists. */
  private readonly videoHoldQueue: Array<{ frame: unknown; captureTimestampUs: bigint }> = [];
  private static readonly MAX_HOLD_QUEUE = 30; // 1 GOP at 30fps
  private readonly _hasSyncReference: (() => boolean) | undefined;
  private readonly _recomputeVideoRenderTime: ((captureTimestampUs: bigint, fromHoldQueue?: boolean) => number) | undefined;
  private readonly _getPlaybackDelayUs: ((renderTimeUs?: number) => number) | undefined;
  private readonly isHidden: () => boolean;
  private readonly onVideoKeyframeWanted: (() => void) | undefined;
  private readonly onVideoDecoded: ((key: boolean) => void) | undefined;
  /** Video chunks held while the page is hidden: those since the last keyframe, decoded on return. */
  private heldVideo: DecodeVideo[] = [];
  /** Back in view: held chunks, and those after them, fed as the decoder's queue drains. */
  private catchUp: DecodeVideo[] = [];
  private videoHidden = false;
  /** Too much was held: decoding waits for the next keyframe. */
  private awaitingKey = false;
  private keyframeAsked = false;
  private static readonly MAX_HELD_VIDEO = 1_000;
  /** Decoder queue depth up to which catch-up chunks are fed: below the decoder's overflow reset. */
  private static readonly CATCH_UP_DEPTH = 8;

  constructor(opts: CommandDispatcherOptions) {
    this.videoDecoder = opts.videoDecoder;
    this.audioDecoder = opts.audioDecoder;
    this.renderer = opts.renderer;
    this.audioOutput = opts.audioOutput;

    this.videoCodec = opts.videoCodec ?? '';
    this.videoWidth = opts.videoWidth;
    this.videoHeight = opts.videoHeight;
    this.audioCodec = opts.audioCodec ?? '';
    this.audioSampleRate = opts.audioSampleRate;
    this.audioChannels = opts.audioChannels;
    this.onError = opts.onError;
    this.onFeedback = opts.onFeedback;
    this._hasSyncReference = opts.hasSyncReference;
    this._recomputeVideoRenderTime = opts.recomputeVideoRenderTime;
    this._getPlaybackDelayUs = opts.getPlaybackDelayUs;
    this.isHidden = opts.isHidden ?? documentHidden;
    this.onVideoKeyframeWanted = opts.onVideoKeyframeWanted;
    this.onVideoDecoded = opts.onVideoDecoded;

    // Wire video decoder → renderer
    // Also check queue pressure on output — this is the un-throttle path.
    // When throttled, no decode() calls happen, so the only way to observe
    // the queue shrinking is when the decoder outputs a decoded frame.
    if (this.videoDecoder && this.renderer) {
      const renderer = this.renderer;
      const vd = this.videoDecoder;
      const recompute = opts.recomputeVideoRenderTime;
      this.videoDecoder.onFrame = (frame, renderTimeUs) => {
        const captureTs = BigInt((frame as any).timestamp);
        const syncReady = this._hasSyncReference?.() ?? true;

        if (!syncReady) {
          // No sync reference yet — hold frame, decode eagerly but don't render.
          // @see Chromium: VideoRendererAlgorithm only starts after OnTimeProgressing()
          if (this.videoHoldQueue.length >= CommandDispatcher.MAX_HOLD_QUEUE) {
            // Cap at 1 GOP — close oldest to prevent GPU memory leak
            const oldest = this.videoHoldQueue.shift()!;
            (oldest.frame as any).close?.();
          }
          this.videoHoldQueue.push({ frame, captureTimestampUs: captureTs });
          this.checkQueuePressure('video', vd);
          return;
        }

        // Drain any held frames first (reference just became ready)
        this.drainVideoHoldQueue(renderer);
        this.feedCatchUp();

        // Recompute render time at decode OUTPUT for correct pacing.
        const actualRenderTime = recompute
          ? recompute(captureTs)
          : renderTimeUs;
        renderer.enqueue(frame, actualRenderTime);
        this.checkQueuePressure('video', vd);
      };
    }

    // Wire audio decoder → audio output (same un-throttle path as video)
    if (this.audioDecoder && this.audioOutput) {
      const audioOutput = this.audioOutput;
      const ad = this.audioDecoder;
      this.audioDecoder.onData = (data, renderTimeUs, captureUs) => {
        // Delay unification: audio receives THE SAME playout cushion as the
        // video render-time recompute (getPlaybackDelayUs — adaptive gap
        // timeout with a static floor), applied here so the cushion arrives
        // inside renderTimeUs. Integrated audio outputs are constructed with
        // playbackDelayMs 0 and add no delay of their own. NOTE the adoption
        // boundary: WebAudioOutput never retimes a healthy chain to
        // renderTimeUs, so a grown cushion reaches audio at the next
        // anchor/underrun — video adopts per-frame. It does bound how far
        // the chain runs BEHIND renderTimeUs (rate chase, then a snap that
        // drops queued audio); pinned in webaudio-output.test.ts.
        const cushionUs = this._getPlaybackDelayUs?.(renderTimeUs) ?? 0;
        audioOutput.schedule(data, renderTimeUs + cushionUs, captureUs);
        this.checkQueuePressure('audio', ad);
      };
    }

    // Wire decoder errors — fires BOTH onError and onFeedback (different purposes)
    if (this.videoDecoder) {
      this.videoDecoder.onError = (err) => {
        opts.onError?.('video', err);
        // An unsupported configuration is not a stream fault: recovery cannot fix it.
        if (err.name === 'NotSupportedError') return;
        this.onFeedback?.({ type: 'decode_error', mediaType: 'video', message: err.message });
      };
    }
    if (this.audioDecoder) {
      this.audioDecoder.onError = (err) => {
        opts.onError?.('audio', err);
        // An unsupported configuration is not a stream fault: recovery cannot fix it.
        if (err.name === 'NotSupportedError') return;
        this.onFeedback?.({ type: 'decode_error', mediaType: 'audio', message: err.message });
      };
    }

    // Wire renderer lifecycle events
    if (this.renderer) {
      if (opts.onFirstFrame) {
        const onFirstFrame = opts.onFirstFrame;
        this.renderer.onFirstFrame = () => onFirstFrame();
      }
      if (opts.onStall) {
        const onStall = opts.onStall;
        this.renderer.onStall = (durationMs) => onStall(durationMs);
      }
      if (opts.onStallRecovered) {
        const onStallRecovered = opts.onStallRecovered;
        this.renderer.onStallRecovered = (durationMs) => onStallRecovered(durationMs);
      }
      // Always wire onFrameRendered when renderer exists — for feedback path.
      // User callback is also fired if provided.
      const audioOutput = this.audioOutput;
      this.renderer.onFrameRendered = (captureTimestampUs, actualRenderUs, scheduledRenderUs) => {
        if (this.renderFeedbackRetired) return;
        opts.onFrameRendered?.(captureTimestampUs, actualRenderUs);
        if (this.renderFeedbackRetired) return;
        // A/V skew observability: compare the rendered frame's capture
        // timestamp against what the speakers are playing RIGHT NOW.
        // Measurement only — no scheduling/render behavior depends on it.
        if (opts.onAvSkew && audioOutput?.playheadCaptureUs) {
          const playheadUs = audioOutput.playheadCaptureUs();
          if (this.renderFeedbackRetired) return;
          if (playheadUs !== null) {
            opts.onAvSkew(Number(captureTimestampUs) - playheadUs);
          }
        }
        if (this.renderFeedbackRetired) return;
        this.onFeedback?.({
          type: 'frame_rendered', mediaType: 'video', captureTimestampUs, actualRenderUs,
          ...(scheduledRenderUs !== undefined ? { scheduledRenderUs } : {}),
        });
      };
    }
  }

  /** Video re-anchored: audio drains the lag it now has against its slot. */
  drainAudioLag(): void {
    this.audioOutput?.drainLag?.();
  }

  /** Frames waiting in the decoder; undefined without one. */
  decodeQueue(mediaType: 'video' | 'audio'): number | undefined {
    return (mediaType === 'video' ? this.videoDecoder : this.audioDecoder)?.queueDepth;
  }

  /** Video queued for presentation, ms ahead of now: 0 when empty, undefined when the renderer cannot tell. */
  get videoQueuedAheadMs(): number | undefined {
    const renderer = this.renderer;
    if (this.renderFeedbackRetired || !renderer || !('queuedAheadMs' in renderer)) return undefined;
    return renderer.queuedAheadMs ?? 0;
  }

  /** Historical draw evidence; unavailable without the optional renderer hook. */
  get videoPresentation(): VideoPresentation | null {
    if (this.renderFeedbackRetired) return null;
    const observation = this.renderer?.videoPresentation;
    if (!observation || this.renderFeedbackRetired) return null;
    const snapshot: VideoPresentation = {
      frameTimestampUs: observation.frameTimestampUs,
      timestampDomain: observation.timestampDomain,
      renderedAtUs: observation.renderedAtUs,
    };
    return this.renderFeedbackRetired ? null : Object.freeze(snapshot);
  }

  /**
   * Update video codec metadata for subsequent configure commands.
   * Called during track switch when the codec changes (e.g., H.264 → HEVC).
   */
  updateVideoCodec(codec: string, width?: number, height?: number): void {
    this.videoCodec = codec;
    this.videoWidth = width;
    this.videoHeight = height;
  }

  /**
   * Update audio codec metadata for subsequent configure commands.
   * Called during an audio track switch (e.g. a language change).
   */
  updateAudioCodec(codec: string, sampleRate?: number, channels?: number): void {
    this.audioCodec = codec;
    this.audioSampleRate = sampleRate;
    this.audioChannels = channels;
  }

  /**
   * Dispatch a decoder command to the appropriate adapter.
   *
   * @see draft-ietf-moq-loc-01 §2.1 (decode_video)
   * @see draft-ietf-moq-loc-01 §4.1 (decode_audio)
   * @see draft-ietf-moq-loc-01 §2.3.2.1 (configure video)
   */
  dispatch(cmd: DecoderCommand): void {
    switch (cmd.type) {
      case 'configure':
        if (cmd.mediaType === 'video') {
          this.videoDecoder?.configure(
            cmd.config, this.videoCodec, this.videoWidth, this.videoHeight,
          );
          this.videoQueuePressureHigh = false; // a fresh decoder
        } else {
          this.audioDecoder?.configure(
            cmd.config, this.audioCodec, this.audioSampleRate, this.audioChannels,
          );
        }
        break;

      case 'decode_video':
        if (!this.holdVideo(cmd)) this.decodeVideo(cmd);
        break;

      case 'decode_audio':
        try {
          this.audioDecoder?.decode(cmd.chunk, cmd.renderTimeUs);
        } catch (err) {
          const e = err instanceof Error ? err : new Error(String(err));
          this.onError?.('audio', e);
          this.onFeedback?.({ type: 'decode_error', mediaType: 'audio', message: e.message });
        }
        if (this.audioDecoder) this.checkQueuePressure('audio', this.audioDecoder);
        break;

      case 'flush':
        if (cmd.mediaType === 'video') {
          const p = this.videoDecoder?.flush();
          if (p) p.then(() => this.onFeedback?.({ type: 'flush_complete', mediaType: 'video' }));
        } else {
          const p = this.audioDecoder?.flush();
          if (p) p.then(() => this.onFeedback?.({ type: 'flush_complete', mediaType: 'audio' }));
        }
        break;

      case 'reset':
        if (cmd.mediaType === 'video') {
          this.heldVideo = [];
          this.catchUp = [];
          this.closeVideoHoldQueue();
          this.renderer?.flush();
          this.videoDecoder?.reset();
          this.videoQueuePressureHigh = false;
        } else {
          this.audioDecoder?.reset();
          this.audioOutput?.flush?.();
          this.audioQueuePressureHigh = false;
        }
        break;

      case 'set_playback_rate':
        // Route to audio output — video catch-up uses frame dropping, not rate.
        // Optional chaining: AudioOutputLike.setPlaybackRate is optional.
        // @see draft-ietf-moq-msf-00 §5.1.16 (targetLatency)
        this.audioOutput?.setPlaybackRate?.(cmd.rate);
        break;
    }
  }

  private decodeVideo(cmd: DecodeVideo): void {
    if (!this.videoDecoder) return;
    try {
      this.videoDecoder.decode(cmd.chunk, cmd.renderTimeUs);
      this.onVideoDecoded?.(cmd.chunk.type === 'key');
    } catch (err) {
      const e = err instanceof Error ? err : new Error(String(err));
      this.onError?.('video', e);
      this.onFeedback?.({ type: 'decode_error', mediaType: 'video', message: e.message });
    }
    this.checkQueuePressure('video', this.videoDecoder);
  }

  /** Feed catch-up chunks in order while the decoder's queue has room. */
  private feedCatchUp(): void {
    while (this.catchUp.length > 0 && this.videoDecoder
      && this.videoDecoder.queueDepth < CommandDispatcher.CATCH_UP_DEPTH) {
      this.decodeVideo(this.catchUp.shift()!);
    }
  }

  /**
   * While the page is hidden, video is held, not decoded: the chunks since the last keyframe, fed to the decoder on
   * return as its queue drains. True when `cmd` was held, queued behind them, or dropped.
   */
  private holdVideo(cmd: DecodeVideo): boolean {
    const key = cmd.chunk.type === 'key';
    if (this.isHidden()) {
      this.videoHidden = true;
      if (this.catchUp.length > 0) {
        this.heldVideo = this.catchUp;
        this.catchUp = [];
      }
      if (key) {
        this.heldVideo = [cmd];
        this.awaitingKey = false;
      } else if (!this.awaitingKey) {
        this.heldVideo.push(cmd);
      }
      if (this.heldVideo.length > CommandDispatcher.MAX_HELD_VIDEO) {
        this.heldVideo = [];
        this.awaitingKey = true;
      }
      return true;
    }
    if (this.videoHidden) {
      this.videoHidden = false;
      this.keyframeAsked = false;
      this.catchUp = this.heldVideo;
      this.heldVideo = [];
    }
    if (this.catchUp.length > 0) {
      this.catchUp.push(cmd);
      this.feedCatchUp();
      return true;
    }
    if (!this.awaitingKey) return false;
    if (key) {
      this.awaitingKey = false;
      return false;
    }
    if (!this.keyframeAsked) {
      this.keyframeAsked = true;
      this.onVideoKeyframeWanted?.();
    }
    return true;
  }

  /**
   * Check decoder queue depth and emit queue_pressure feedback with hysteresis.
   *
   * Pressure emitted when crossing HIGH going up, LOW going down.
   * Prevents oscillation from rapid depth changes.
   *
   * @see draft-ietf-moq-transport-16 §7
   */
  private checkQueuePressure(
    mediaType: 'video' | 'audio',
    decoder: { readonly queueDepth: number },
  ): void {
    if (!this.onFeedback) return;
    const depth = decoder.queueDepth;
    const isVideo = mediaType === 'video';
    const wasHigh = isVideo ? this.videoQueuePressureHigh : this.audioQueuePressureHigh;

    if (!wasHigh && depth >= QUEUE_HIGH_THRESHOLD) {
      // Crossed high threshold going up
      if (isVideo) this.videoQueuePressureHigh = true;
      else this.audioQueuePressureHigh = true;
      this.onFeedback({
        type: 'queue_pressure', mediaType, depth, maxRecommended: QUEUE_HIGH_THRESHOLD,
      });
    } else if (wasHigh && depth <= QUEUE_LOW_THRESHOLD) {
      // Crossed low threshold going down
      if (isVideo) this.videoQueuePressureHigh = false;
      else this.audioQueuePressureHigh = false;
      this.onFeedback({
        type: 'queue_pressure', mediaType, depth, maxRecommended: QUEUE_HIGH_THRESHOLD,
      });
    }
  }

  /** Drain held video frames to renderer with recomputed render times. */
  private drainVideoHoldQueue(renderer: VideoRendererLike): void {
    for (const held of this.videoHoldQueue) {
      const renderTimeUs = this._recomputeVideoRenderTime
        ? this._recomputeVideoRenderTime(held.captureTimestampUs, true)
        : 0;
      renderer.enqueue(held.frame, renderTimeUs);
    }
    this.videoHoldQueue.length = 0;
  }

  /** Close all held video frames (GPU memory!). */
  private closeVideoHoldQueue(): void {
    for (const held of this.videoHoldQueue) {
      (held.frame as any).close?.();
    }
    this.videoHoldQueue.length = 0;
  }

  /**
   * Flush all pending output — stop scheduled audio and discard queued frames.
   *
   * Reached only from pause and from a seek, both of which supersede playback
   * rather than recover it, so any in-flight stall episode is abandoned. The
   * `reset` command path deliberately does not do this: that flush is owned by
   * stall recovery, and its episode must survive to be completed by the next
   * rendered frame.
   */
  flush(): void {
    // Cancel BEFORE the fallible flush: a custom renderer whose flush throws
    // would otherwise leave the episode live across an intentional pause.
    this.renderer?.cancelStallEpisode?.();
    this.closeVideoHoldQueue();
    this.renderer?.flush();
    this.audioOutput?.flush();
  }

  /** Release all adapter resources. */
  destroy(): void {
    // Retire before fallible cleanup; custom adapters may retain callbacks.
    this.renderFeedbackRetired = true;
    this.closeVideoHoldQueue();
    this.videoDecoder?.destroy();
    this.audioDecoder?.destroy();
    this.renderer?.destroy();
    this.audioOutput?.destroy();
  }
}
