/**
 * The player's `inbound-media` set from what each playback path can measure.
 *
 * @see draft-marzot-moq-analytics, inbound-media
 * @module
 */

import { metricSet } from './report.js';
import type { MetricSet } from './report.js';
import type { HistogramSnapshot } from './histogram.js';

export interface InboundMediaInput {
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
  /** Arrival jitter from the LOC pipeline, ms. */
  readonly jitterMs?: number | null | undefined;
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
  return metricSet('inbound-media', `IM:${input.name}`, now, {
    trackId: `IT:${input.name}`,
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
    jitter: loc && input.jitterMs != null ? input.jitterMs / 1000 : undefined,
    width: video ? input.width : undefined,
    height: video ? input.height : undefined,
  });
}
