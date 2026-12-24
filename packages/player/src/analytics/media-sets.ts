/**
 * The player's `inbound-media` set from what each playback path can measure.
 *
 * @see draft-marzot-moq-analytics, inbound-media
 * @module
 */

import { metricSet, setLabel } from './report.js';
import type { MetricSet } from './report.js';
import type { HistogramSnapshot } from './histogram.js';

export interface InboundMediaInput {
  /** The number of the session the track is received on, as in its `session` set label. */
  readonly session: number;
  readonly name: string;
  readonly kind: 'video' | 'audio';
  /** Played through MSE: frame counts come from the media element, and arrival per frame is not seen. */
  readonly mse: boolean;
  readonly codec?: string | null | undefined;
  readonly bitrate?: number | undefined;
  /** Objects received on the track; a LOC object is one frame. */
  readonly objectsReceived: number;
  readonly framesDecoded?: number | null | undefined;
  readonly framesDropped?: number | null | undefined;
  /** Key frames decoded on the LOC path. */
  readonly keyFramesDecoded?: number | undefined;
  readonly framesPerSecond?: number | undefined;
  /** RFC 3550 interarrival jitter of the track's frames, seconds. */
  readonly jitter?: number | undefined;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  /** Frames waiting in the WebCodecs decoder. */
  readonly decodeQueue?: number | undefined;
  /** Time between presented frames on the LOC path. */
  readonly renderInterval?: HistogramSnapshot | undefined;
}

/** One `inbound-media` set; members a path cannot measure are left out. */
export function inboundMediaSet(input: InboundMediaInput, now: number): MetricSet {
  const video = input.kind === 'video';
  const loc = !input.mse;
  return metricSet('inbound-media', setLabel('inbound-media', input.session, input.name), now, {
    trackId: setLabel('inbound-track', input.session, input.name),
    kind: input.kind,
    codec: input.codec,
    bitrate: input.bitrate,
    framesReceived: loc ? input.objectsReceived : undefined,
    framesDecoded: video ? input.framesDecoded : undefined,
    keyFramesDecoded: video && loc ? input.keyFramesDecoded : undefined,
    framesDropped: video ? input.framesDropped : undefined,
    framesPerSecond: video ? input.framesPerSecond : undefined,
    decodeQueue: loc ? input.decodeQueue : undefined,
    renderInterval: video && loc ? input.renderInterval : undefined,
    jitter: loc ? input.jitter : undefined,
    frameWidth: video ? input.width : undefined,
    frameHeight: video ? input.height : undefined,
  });
}

/**
 * Interarrival jitter per track (RFC 3550 §6.4.1), one frame in place of each packet. The
 * capture clock's epoch cancels out, so media time serves as well as wall clock.
 */
export class ArrivalJitter {
  private readonly tracks = new Map<string, { transitUs: number; jitterUs: number; samples: number }>();

  /** The last byte of a frame of `track`, captured at `captureUs`, arrived at `arrivalUs`. */
  frame(track: string, arrivalUs: number, captureUs: number): void {
    const transitUs = arrivalUs - captureUs;
    const t = this.tracks.get(track);
    if (!t) {
      this.tracks.set(track, { transitUs, jitterUs: 0, samples: 0 });
      return;
    }
    t.jitterUs += (Math.abs(transitUs - t.transitUs) - t.jitterUs) / 16;
    t.transitUs = transitUs;
    t.samples++;
  }

  /** Seconds; undefined before two frames of `track`. */
  seconds(track: string): number | undefined {
    const t = this.tracks.get(track);
    return t && t.samples > 0 ? t.jitterUs / 1e6 : undefined;
  }
}
