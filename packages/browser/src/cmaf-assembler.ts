/**
 * CmafAssembler — assembles CMAF segments for MSE delivery.
 *
 * Per CMSF §3.3, each MoQ object MUST contain at least one complete CMAF
 * chunk (moof followed immediately by mdat in the same payload). This is
 * the spec-compliant path used by moqxr and other conforming publishers.
 *
 * Also handles the legacy two-object pattern (separate moof / mdat objects)
 * used by moq-rs and other non-compliant publishers.
 *
 * Patches tfdt.baseMediaDecodeTime to zero-based for MSE compatibility.
 * Pure data transformation — no MSE or DOM dependency. Testable in Node.js.
 *
 * @see draft-ietf-moq-cmsf-01 §3.3 (Object Packaging — moof+mdat)
 * @see ISO/IEC 14496-12 §8.8.12 (Track Fragment Decode Time Box)
 * @module
 */

import {
  boxType,
  boxSize,
  readBaseMediaDecodeTime,
  patchBaseMediaDecodeTime,
  concatBuffers,
  rewriteFragmentDropSamples,
  firstHevcVclNalType,
  isHevcCraNalType,
  isHevcRaslNalType,
  readFirstCompositionOffset,
  readMdhdTimescale,
  readTrexDefaults,
  readSegmentTimeRanges,
  type TrexDefaults,
  type TrunSample,
} from './mp4-box.js';

/**
 * Startup geometry: what the rebase produced for each track's FIRST fragment,
 * and the resulting cross-track start gap. `gapSec` is positive when video
 * starts later than audio (the mid-stream-join shape: audio joins at the live
 * edge, video waits for the next GoP boundary).
 */
export interface CmafStartupGeometry {
  readonly videoRawBmd: string;
  readonly audioRawBmd: string;
  readonly videoTimescale: number | null;
  readonly audioTimescale: number | null;
  readonly videoStartSec: number | null;
  readonly audioStartSec: number | null;
  readonly gapSec: number | null;
  readonly epochMode: 'shared' | 'legacy';
}

/** Options for CmafAssembler construction. */
export interface CmafAssemblerOptions {
  /**
   * Called when a complete moof+mdat segment is ready for MSE.
   *
   * `trackName` identifies the source MoQ track. Downstream consumers
   * (e.g. MseMediaSource's overlap detector) keep per-track state and need
   * to distinguish between same-track duplicates and across-track
   * splices (ABR switches). `presentationStartSec` is the first video
   * sample's presentation time on the MSE timeline, ignoring edit lists.
   */
  readonly onSegment: (
    mediaType: 'video' | 'audio',
    segment: Uint8Array,
    trackName: string,
    groupId: bigint,
    presentationStartSec?: number,
  ) => void;
  /**
   * Called when a decode-time discontinuity is detected (bmd went
   * backward). The MseMediaSource should clear its per-track replay index;
   * the assembler maps the new epoch after the prior emitted epoch so MSE
   * still sees one monotonic presentation timeline.
   */
  readonly onDiscontinuity?: (mediaType: 'video' | 'audio', trackName: string) => void;
  /**
   * Audio buffered ahead of the playhead (ms), or null when unknown. Held
   * audio may wait until that depth falls to the release margin; without it
   * the wait is one frame.
   */
  readonly audioAheadMs?: () => number | null;
  /** Video buffered ahead of the playhead (ms), or null when unknown; as for audio. */
  readonly videoAheadMs?: () => number | null;
  /** The page is hidden. Default: `document.hidden`. */
  readonly isHidden?: () => boolean;
  /**
   * DIAGNOSTIC ONLY — rebase epoch mode; see `CmafAssembler.epochMode`.
   * Construction-time so it cannot change once an epoch is established.
   * Defaults to `shared` (production behavior).
   */
  readonly epochMode?: 'shared' | 'legacy';
}

interface HeldSegment {
  segment: Uint8Array;
  trackName: string;
  groupId: bigint;
  subgroupId: bigint | undefined;
  start: bigint;
  end: bigint;
}

/** Decode-order repair counts; `passed` and `bypasses` are audio only. */
export interface DecodeOrderStats {
  restored: number;
  missing: number;
  late: number;
  worstLateMs: number;
  /** Gaps passed through without a hold: the audio gap bypass was on or the page was hidden. */
  passed: number;
  /** Times the bypass switched on. */
  bypasses: number;
}

interface DecodeOrder {
  readonly held: HeldSegment[];
  timer: ReturnType<typeof setTimeout> | null;
  readonly stats: DecodeOrderStats;
  /** Holds that expired unfilled in a row. */
  unfilledRun: number;
  /** Audio gaps pass through without a hold until this Date.now(); null when holding. */
  bypassUntilMs: number | null;
  /** The next segment follows a deliberate pause: its gap is not missing media. */
  resumed: boolean;
  /** Group of the newest segment emitted. */
  lastGroup: bigint | null;
  /** Latest decode start emitted, and the subgroup it came from. */
  lastStart: bigint | null;
  lastSubgroup: bigint | null;
  /** Latest decode end emitted on the current rendition: the reference for gaps and lateness. */
  end: bigint | null;
  /** The held head the hold deadline belongs to (its decode start), and the deadline (Date.now()). */
  holdHead: bigint | null;
  holdUntilMs: number | null;
}

const newDecodeOrder = (): DecodeOrder => ({
  held: [], timer: null, stats: { restored: 0, missing: 0, late: 0, worstLateMs: 0, passed: 0, bypasses: 0 },
  unfilledRun: 0, bypassUntilMs: null, resumed: false, lastGroup: null, lastStart: null, lastSubgroup: null,
  end: null, holdHead: null, holdUntilMs: null,
});

/** Frames a decode gap stands for, at least one. */
const gapFrames = (gap: bigint, duration: bigint): number =>
  duration > 0n ? Math.max(1, Math.round(Number(gap) / Number(duration))) : 1;

/**
 * Pairs moof+mdat MoQ objects into complete CMAF segments.
 *
 * Usage:
 * ```ts
 * const assembler = new CmafAssembler({
 *   onSegment: (mediaType, segment) => mediaSource.appendChunk(mediaType, segment),
 * });
 *
 * // In onCmafObject callback:
 * assembler.push(mediaType, trackName, groupId, obj.payload);
 * ```
 */
export class CmafAssembler {
  private readonly onSegment: CmafAssemblerOptions['onSegment'];
  private readonly onDiscontinuity: CmafAssemblerOptions['onDiscontinuity'];
  private readonly audioAheadMs: CmafAssemblerOptions['audioAheadMs'];
  private readonly videoAheadMs: CmafAssemblerOptions['videoAheadMs'];
  private readonly isHidden: () => boolean;

  /**
   * Pending moofs keyed by "mediaType:trackName:groupId".
   * Multiple groups can have data in-flight simultaneously on different
   * QUIC streams — keying by groupId prevents cross-group contamination.
   */
  private pendingMoofs = new Map<string, Uint8Array>();

  /** Tracks (mediaType:trackName) already warned about non-media drops. */
  private readonly droppedNonMediaWarned = new Set<string>();

  /** Per-track rebase epoch (in that track's timescale units). */
  private videoEpoch: bigint | null = null;
  private audioEpoch: bigint | null = null;

  /** Media timescale per track, parsed from the init segment's mdhd. */
  private videoTimescale: number | null = null;
  private audioTimescale: number | null = null;

  /**
   * Shared cross-track epoch — the decode time (with its timescale) of the
   * first fragment from whichever track anchored first. Each track's rebase
   * epoch derives from this single origin so the publisher's A/V alignment
   * survives the rebase-to-zero. Without it, zero-basing each track at its
   * own first fragment bakes the audio-vs-video delivery-start gap (audio
   * joins at the live edge, video at the next GoP boundary) into every
   * segment as a constant A/V desync (RED5DEV-2315).
   *
   * Only established by tracks whose timescale is known (init seen);
   * tracks without a timescale fall back to per-track zero-basing.
   */
  private sharedEpochBmd: bigint | null = null;
  private sharedEpochTimescale: number | null = null;

  /**
   * Output position assigned to raw time zero of the current shared epoch.
   * Initial playback uses zero. A later publisher restart uses the exact end
   * of the first track that detects the restart, then scales that one origin
   * into the other track's timescale. This preserves A/V alignment while
   * preventing a looping source from overwriting presentation time zero.
   */
  private sharedOutputOffsetBmd: bigint | null = null;
  private sharedOutputOffsetTimescale: number | null = null;
  private videoOutputOffset = 0n;
  private audioOutputOffset = 0n;

  /** High-water marks of bytes actually emitted to MSE, in track ticks. */
  private lastVideoOutputBmd: bigint | null = null;
  private lastAudioOutputBmd: bigint | null = null;
  private lastVideoOutputEnd: bigint | null = null;
  private lastAudioOutputEnd: bigint | null = null;

  /**
   * Segments held for decode order, per media type. Audio usually travels one
   * frame per group and a group's video tail can trail the next group's
   * keyframe, each group or subgroup on its own stream, so adjacent frames race. MSE never
   * plays audio appended after its successor, and after a video append that
   * goes back in decode time it drops video until the next keyframe. A segment
   * that starts past the emitted end waits for the gap to fill, until the
   * playhead would reach the gap.
   */
  private readonly order: Record<'video' | 'audio', DecodeOrder> = {
    video: newDecodeOrder(),
    audio: newDecodeOrder(),
  };

  /**
   * Restart generation of the shared epoch. Bumped when a discontinuity
   * re-establishes the shared epoch; per-track generations record which
   * shared epoch a track's rebase derives from, so the second track to
   * see a publisher restart adopts the re-established epoch instead of
   * zero-basing independently (which would reintroduce the desync).
   */
  private sharedEpochGen = 0;
  private videoEpochGen = 0;
  private audioEpochGen = 0;

  /** Last raw bmd seen per media type — detects backward jumps (discontinuity). */
  private lastVideoBmd: bigint | null = null;
  private lastAudioBmd: bigint | null = null;
  private highestVideoGroupId: bigint | null = null;
  private highestAudioGroupId: bigint | null = null;

  /**
   * First Group ID accepted in the current source epoch. CMSF inherits MSF's
   * requirement that Group IDs increase monotonically, including across a
   * publisher restart. Once a timestamp restart is observed, a later-arriving
   * lower Group ID therefore belongs to the retired epoch and must not alter
   * timestamp state.
   */
  private videoEpochGroupFloor: bigint | null = null;
  private audioEpochGroupFloor: bigint | null = null;

  /** Armed by resetGroupOrder until a forward segment or a re-anchor: a restart check is pending. */
  private videoResubscribed = false;
  private audioResubscribed = false;

  /** Discontinuities committed but not yet reported to the sink. */
  private pendingDiscontinuities: Array<{
    mediaType: 'video' | 'audio';
    trackName: string;
  }> = [];

  /** Track name associated with the current epoch, for scoped timeline clear. */
  private videoTrackName: string | null = null;
  private audioTrackName: string | null = null;

  /** Track identities explicitly committed by the player after a switch. */
  private selectedVideoTrackName: string | null = null;
  private selectedAudioTrackName: string | null = null;

  /**
   * Trex defaults parsed from each init segment. Video uses them for the
   * RASL strip path; both tracks use them to record the exact emitted decode
   * end that becomes the continuation point after a source restart.
   */
  private videoTrex: TrexDefaults | null = null;
  private audioTrex: TrexDefaults | null = null;

  /** Enable diagnostic logging. */
  debug = false;

  /**
   * DIAGNOSTIC ONLY — which rebase epoch to use. Default `shared` is production
   * behavior: both tracks derive from one cross-track origin, preserving the
   * publisher's real A/V offset. `legacy` restores the pre-RED5DEV-2315
   * per-track zero-basing, which maps BOTH first fragments to 0 and therefore
   * ERASES that offset.
   *
   * This exists so the two startup geometries (0/+gap vs 0/0) can be compared
   * in the SAME build, isolating the geometry from every other change. `legacy`
   * is knowingly incorrect — it reintroduces the desync the shared epoch fixed —
   * and must never be a production default.
   *
   * Construction-time and readonly: a mode change after a track has already
   * established an epoch would rebase later fragments against a different
   * origin than the earlier ones, producing a geometry that never existed.
   */
  readonly epochMode: 'shared' | 'legacy';

  /** First raw + patched decode time per track, for the startup geometry report. */
  private startupGeometryState: {
    video?: { rawBmd: bigint; patched: bigint; timescale: number | null };
    audio?: { rawBmd: bigint; patched: bigint; timescale: number | null };
  } = {};
  /**
   * Fired once BOTH tracks' first fragments are known AND the segment that
   * completed the pair has been delivered. Delivery order matters: reporting
   * from inside patchEpoch would announce geometry for a segment the sink has
   * not yet seen.
   */
  onStartupGeometry: ((g: CmafStartupGeometry) => void) | null = null;
  private startupGeometryReported = false;
  private pendingStartupGeometry: CmafStartupGeometry | null = null;

  /** How many startup fragments per media type carry a debug timing log. */
  private static readonly STARTUP_DIAG_COUNT = 5;
  /** Buffered depth at which a hold gives up: Chrome reports `waiting` with about 130 ms still ahead. */
  private static readonly HOLD_RELEASE_MARGIN_MS = 150;
  /** Least wait for a previous group's tail before a newer video group is emitted over its gap. */
  private static readonly VIDEO_TAIL_HOLD_MS = 300;
  /** Audio gap holds that expire unfilled in a row before gaps pass straight through. */
  private static readonly AUDIO_BYPASS_AFTER = 3;
  /** How long audio gaps pass through before holding is tried again. */
  private static readonly AUDIO_BYPASS_MS = 30_000;
  /** Backward decode-time jump after a resubscribe that is a publisher restart whatever its Group IDs. */
  private static readonly RESTART_JUMP_SEC = 10n;
  /** Largest overlap of the emitted tail a rendition switch keeps on the shared timeline. */
  private static readonly SWITCH_OVERLAP_MAX_MS = 500n;
  private diagVideoCount = 0;
  private diagAudioCount = 0;

  constructor(options: CmafAssemblerOptions) {
    this.onSegment = options.onSegment;
    this.onDiscontinuity = options.onDiscontinuity;
    this.audioAheadMs = options.audioAheadMs;
    this.videoAheadMs = options.videoAheadMs;
    this.isHidden = options.isHidden ?? (() => typeof document !== 'undefined' && document.hidden);
    this.epochMode = options.epochMode ?? 'shared';
  }

  /**
   * Parse the init segment for trex defaults so the strip path can
   * fall back to them when tfhd doesn't carry sample defaults.
   *
   * Single-track init segments (one trex per init) are the common CMAF
   * case, so this picks the first trex if multiple are present.
   *
   * **Always overwrites** the stored trex (to the parsed value, or to
   * `null` if the new init has no mvex/trex). A new init means a new
   * track configuration — leftover trex from the previous track must
   * not leak into rewrites of the new stream's fragments.
   *
   * A changed timescale rescales the track's retained tick positions.
   */
  setInitSegment(mediaType: 'video' | 'audio', initBytes: Uint8Array): void {
    // Record the track's media timescale (mdhd) — required to derive this
    // track's rebase epoch from the shared cross-track epoch. Overwrites on
    // every init for the same reason as the trex below.
    const timescale = readMdhdTimescale(initBytes);
    const previous = mediaType === 'video' ? this.videoTimescale : this.audioTimescale;
    if (previous && timescale && previous !== timescale) this.rescaleTrack(mediaType, previous, timescale);
    if (mediaType === 'video') {
      this.videoTimescale = timescale;
    } else {
      this.audioTimescale = timescale;
    }
    const trexMap = readTrexDefaults(initBytes);
    const trex = trexMap.size > 0 ? trexMap.values().next().value! : null;
    if (mediaType === 'video') this.videoTrex = trex;
    else this.audioTrex = trex;
  }

  /**
   * Convert one track's retained tick positions from timescale `from` to `to`.
   * Held segments are in the old timescale and trex, so they are emitted first.
   * The shared epoch and output origin carry their own timescale.
   */
  private rescaleTrack(mediaType: 'video' | 'audio', from: number, to: number): void {
    this.flushHeld(mediaType);
    const scale = (ticks: bigint | null): bigint | null =>
      ticks === null ? null : (ticks * BigInt(to)) / BigInt(from);
    const o = this.order[mediaType];
    o.lastStart = scale(o.lastStart);
    o.end = scale(o.end);
    o.holdHead = scale(o.holdHead);
    if (mediaType === 'video') {
      this.videoEpoch = scale(this.videoEpoch);
      this.videoOutputOffset = scale(this.videoOutputOffset)!;
      this.lastVideoBmd = scale(this.lastVideoBmd);
      this.lastVideoOutputBmd = scale(this.lastVideoOutputBmd);
      this.lastVideoOutputEnd = scale(this.lastVideoOutputEnd);
    } else {
      this.audioEpoch = scale(this.audioEpoch);
      this.audioOutputOffset = scale(this.audioOutputOffset)!;
      this.lastAudioBmd = scale(this.lastAudioBmd);
      this.lastAudioOutputBmd = scale(this.lastAudioOutputBmd);
      this.lastAudioOutputEnd = scale(this.lastAudioOutputEnd);
    }
  }

  /**
   * Commit the track that may feed one media type.
   *
   * Track streams can overlap during a quality switch. Once the player has
   * committed the replacement, late objects from the retired track must not
   * be allowed to switch the assembler back. Pending half-pairs are discarded
   * at the same boundary so an old moof cannot pair with a later mdat.
   */
  selectTrack(mediaType: 'video' | 'audio', trackName: string): void {
    if (mediaType === 'video') this.selectedVideoTrackName = trackName;
    else this.selectedAudioTrackName = trackName;
    this.clearPending(mediaType);
  }

  /**
   * Push a CMAF MoQ object payload (moof or mdat).
   *
   * If it's a moof, buffer it keyed by (mediaType, trackName, groupId).
   * If it's an mdat, pair with the pending moof from the same key,
   * patch tfdt, concatenate, and emit via onSegment.
   *
   * @param mediaType 'video' or 'audio'
   * @param trackName Source MoQ track name — propagates to onSegment so
   *                  downstream consumers can distinguish overlapping
   *                  ranges from different tracks (ABR splice) vs the
   *                  same track (contained replay candidates).
   * @param groupId MoQ group ID — ensures moof+mdat from different groups
   *                don't cross-contaminate when streams interleave
   * @param payload Raw MoQ object payload (moof, mdat, or combined CMAF chunks)
   * @param subgroupId MoQ subgroup ID, when known: another subgroup's stream may fill a gap
   */
  push(
    mediaType: 'video' | 'audio',
    trackName: string,
    groupId: bigint,
    payload: Uint8Array,
    subgroupId?: bigint,
  ): void {
    const selectedTrackName = mediaType === 'video'
      ? this.selectedVideoTrackName
      : this.selectedAudioTrackName;
    if (selectedTrackName !== null && trackName !== selectedTrackName) return;
    if (payload.byteLength < 8) return;

    // CMAF segments may have prefix boxes before the moof: styp (Segment Type),
    // sidx (Segment Index), etc. Skip past all non-moof/non-mdat boxes to find
    // the moof for tfdt patching. The full payload (with prefixes) is preserved
    // in the output — MSE accepts the complete CMAF segment.
    // @see ISO/IEC 14496-12 §8.16.2 (styp), §8.16.3 (sidx)
    let moofOffset = 0;
    while (moofOffset + 8 <= payload.byteLength) {
      const t = boxType(payload, moofOffset);
      if (t === 'moof' || t === 'mdat') break;
      const s = boxSize(payload, moofOffset);
      if (s < 8) break; // malformed
      moofOffset += s;
    }

    if (moofOffset + 8 > payload.byteLength) {
      // No moof/mdat anywhere in the payload — e.g. an in-band ftyp+moov
      // init segment that should have been consumed by the player layer.
      // Silently eating it turns a publisher's init into a black screen;
      // warn once per track so the drop is diagnosable.
      const warnKey = `${mediaType}:${trackName}`;
      if (!this.droppedNonMediaWarned.has(warnKey)) {
        this.droppedNonMediaWarned.add(warnKey);
        console.warn(
          `[CMAF] dropped ${mediaType} "${trackName}" object with no moof/mdat `
          + `(${payload.byteLength}B, first box "${boxType(payload, 0)}") — `
          + `in-band init segments must be handled before the assembler`);
      }
      return;
    }
    const type = boxType(payload, moofOffset);
    const key = `${mediaType}:${trackName}:${groupId}`;

    if (type === 'moof') {
      const moofSize = boxSize(payload, moofOffset);
      const moofEnd = moofOffset + moofSize;

      if (payload.byteLength > moofEnd) {
        // §3.3 compliant: [styp+]moof+mdat, optionally followed by more
        // successive CMAF chunks in the same Object. Patch every moof in a
        // private copy; leaving a later chunk on the publisher's raw epoch
        // would create a gap and corrupt the recorded output horizon.
        const segment = new Uint8Array(payload.byteLength);
        segment.set(payload);
        let pos = moofOffset;
        while (pos + 8 <= segment.byteLength) {
          const size = boxSize(segment, pos);
          if (size < 8 || pos + size > segment.byteLength) break;
          if (boxType(segment, pos) === 'moof') {
            const chunkMoof = segment.subarray(pos, pos + size);
            if (!this.patchEpoch(mediaType, trackName, chunkMoof, groupId)) return;
          }
          pos += size;
        }
        this.emitInOrder(mediaType, segment, trackName, groupId, subgroupId);
        this.flushStartupGeometry();
        return;
      }

      // Legacy: moof-only object — buffer and wait for a separate mdat.
      // Copy — the original Uint8Array may share its ArrayBuffer with other
      // QUIC stream data. In-place tfdt patching would corrupt it.
      const copy = new Uint8Array(payload.byteLength);
      copy.set(payload);
      this.pendingMoofs.set(key, copy);
      return;
    }

    if (type === 'mdat') {
      const pending = this.pendingMoofs.get(key);
      if (!pending) return; // Orphaned mdat — drop
      this.pendingMoofs.delete(key);

      if (!this.patchEpoch(mediaType, trackName, pending, groupId)) return;

      // Concatenate moof + mdat
      const segment = concatBuffers(pending, payload);
      this.emitInOrder(mediaType, segment, trackName, groupId, subgroupId);
      this.flushStartupGeometry();
      return;
    }

    // Unknown box type — pass through as-is.
    this.onSegment(mediaType, payload, trackName, groupId);
  }

  /**
   * Strip RASL leading pictures from a fragment whose first sample is
   * a CRA random-access entry. Returns the rewritten segment when the
   * pattern matches and samples are dropped, otherwise the original
   * segment untouched.
   *
   * Why: when a fragment is delivered as a splice / random-access
   * entry (the typical case when MSE appends a CRA-led segment after
   * a flushing IDR — e.g., the Synamedia "tiny IDR + CRA-with-RASL"
   * shape), the CRA's associated RASL pictures reference frames from
   * before the CRA in decode order. After the IDR flushed the DPB
   * those references are gone, and HEVC decoders (notably
   * VideoToolbox) fail with `kVTVideoDecoderReferenceMissingErr`
   * (-17694).
   *
   * Per HEVC §8.1 (PicOutputFlag derivation), when a RASL picture is
   * associated with an IRAP that has `NoRaslOutputFlag = 1`,
   * `PicOutputFlag` is set to 0 and the DPB bumping process in C.5.2.4
   * therefore does not output the RASL. The clause-3 NOTE under the
   * CRA picture definition states such RASL pictures "are not output
   * by the decoder, because they may not be decodable". RFC 7798 §3
   * and the HEVC HLS design (Sjöberg/Chen/Wang) explicitly sanction
   * stripping RASL_N (NAL 8) and RASL_R (NAL 9) NAL units associated
   * with the random-access IRAP, since the observable output is
   * identical to a spec-compliant playthrough.
   *
   * Constraints honored:
   *   1. Stripping only applies when sample 0 is CRA (the random-access
   *      IRAP). Mid-stream CRAs that aren't tuning-in points have
   *      decodable RASLs that are meant to be output; we never see
   *      sample-0 != CRA in our path because CRA is always first in
   *      decode order.
   *   2. Atomic strip: every RASL sample in the fragment is dropped
   *      together. RASL_R may be referenced by other RASL pictures, so
   *      a partial drop would orphan retained samples.
   *
   * AVC fragments don't trigger this — `firstHevcVclNalType` returns
   * AVC NAL bytes interpreted as if they were HEVC, but AVC IDR (NAL
   * type 5) decodes as `((0x65 >> 1) & 0x3f) === 50`, never CRA(21).
   *
   * Audio fragments are skipped entirely — they have no NAL unit
   * structure, so feeding their bytes through `firstHevcVclNalType`
   * is meaningless and only safe by luck. Today we lack codec context
   * inside the assembler; in the future this gate could narrow further
   * to known hev1/hvc1 video tracks.
   */
  private maybeStripRaslSamples(
    mediaType: 'video' | 'audio',
    segment: Uint8Array,
  ): Uint8Array {
    if (mediaType !== 'video') return segment;
    let firstSampleIsCra = false;
    let sawRasl = false;
    const shouldDrop = (sample: TrunSample, sampleBytes: Uint8Array): boolean => {
      const nalType = firstHevcVclNalType(sampleBytes);
      if (nalType === null) return false;
      if (sample.index === 0) {
        firstSampleIsCra = isHevcCraNalType(nalType);
      }
      if (isHevcRaslNalType(nalType) && firstSampleIsCra) {
        sawRasl = true;
        return true;
      }
      return false;
    };
    const rewritten = rewriteFragmentDropSamples(
      segment, shouldDrop, this.videoTrex ?? undefined,
    );
    // Defensive: only return rewritten when both pattern conditions
    // matched. If first sample wasn't CRA, no RASLs got dropped, so
    // rewriter would have returned null anyway — but check explicitly.
    if (rewritten === null || !firstSampleIsCra || !sawRasl) return segment;
    return rewritten;
  }

  /**
   * Get the recorded epoch (first baseMediaDecodeTime) for a media type.
   * Returns null if no moof has been processed for that type.
   */
  getEpoch(mediaType: 'video' | 'audio'): bigint | null {
    return mediaType === 'video' ? this.videoEpoch : this.audioEpoch;
  }

  /**
   * Audio decode-order repair: gaps filled by a segment that arrived late,
   * frames given up as missing when a hold expired, segments that arrived
   * entirely behind the emitted audio end, and the furthest behind one was
   * (ms of audio already emitted past its start).
   */
  get audioOrderStats(): DecodeOrderStats {
    return { ...this.order.audio.stats };
  }

  /** Video decode-order repair, as for audio; late video is dropped, not appended. */
  get videoOrderStats(): DecodeOrderStats {
    return { ...this.order.video.stats };
  }

  /**
   * Audio gaps pass straight through: the last holds expired unfilled, so a
   * hold only drains the buffer ahead before the same gap is played anyway.
   */
  get audioGapBypass(): boolean {
    const o = this.order.audio;
    if (o.bypassUntilMs === null) return false;
    if (Date.now() < o.bypassUntilMs) return true;
    o.bypassUntilMs = null;
    return false;
  }

  private emitInOrder(
    mediaType: 'video' | 'audio',
    segment: Uint8Array,
    trackName: string,
    groupId: bigint,
    subgroupId: bigint | undefined,
  ): void {
    // A hidden page throttles the hold timer to 1 s or more, which drains the
    // buffer; late audio still fills its gap.
    const hidden = mediaType === 'audio' && this.isHidden();
    this.orderSegment(mediaType, segment, trackName, groupId, subgroupId, hidden);
    if (hidden) this.flushHeld('audio', false);
  }

  private orderSegment(
    mediaType: 'video' | 'audio',
    segment: Uint8Array,
    trackName: string,
    groupId: bigint,
    subgroupId: bigint | undefined,
    hidden: boolean,
  ): void {
    const o = this.order[mediaType];
    const timescale = mediaType === 'video' ? this.videoTimescale : this.audioTimescale;
    const span = this.segmentSpan(mediaType, segment);
    const emittedEnd = o.end;
    if (span === null || emittedEnd === null || !timescale || o.resumed) {
      o.resumed = false;
      this.emitSegment(mediaType, segment, trackName, groupId, subgroupId);
      return;
    }
    // Video is late when it starts before the latest start emitted (MSE would
    // drop video to the next keyframe); in-order video ending early only overlaps.
    const late = mediaType === 'audio'
      ? span.end <= emittedEnd
      : o.lastStart !== null && span.start < o.lastStart;
    if (late) {
      o.stats.late++;
      const lateMs = (Number(emittedEnd - span.start) * 1000) / timescale;
      if (lateMs > o.stats.worstLateMs) o.stats.worstLateMs = lateMs;
      if (mediaType === 'audio') this.emitSegment(mediaType, segment, trackName, groupId, subgroupId);
      return;
    }
    // Half a segment of slack: timestamp rounding is not a missing frame.
    const gap = span.start - emittedEnd > (span.end - span.start) / 2n;
    const mayFill = this.mayFillGap(mediaType, groupId, subgroupId);
    if (gap && mayFill && mediaType === 'audio' && o.held.length === 0 && (hidden || this.audioGapBypass)) {
      o.stats.missing += gapFrames(span.start - emittedEnd, span.end - span.start);
      o.stats.passed++;
      this.emitSegment(mediaType, segment, trackName, groupId, subgroupId);
      return;
    }
    // Video goes out in decode order: nothing passes an earlier held segment.
    const behindHeld = mediaType === 'video' && o.held.length > 0 && o.held[0]!.start < span.start;
    if ((gap && mayFill) || behindHeld) {
      o.held.push({ segment, trackName, groupId, subgroupId, ...span });
      o.held.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
      this.armHeldTimer(mediaType);
      return;
    }
    if (o.held.length > 0) {
      o.stats.restored++;
      o.unfilledRun = 0;
    }
    this.emitSegment(mediaType, segment, trackName, groupId, subgroupId);
    this.releaseHeld(mediaType, false);
  }

  /**
   * A subgroup's video arrives in order on one stream, so a gap behind it is a
   * skipped frame; only audio, a newer group or another subgroup can fill it.
   */
  private mayFillGap(mediaType: 'video' | 'audio', groupId: bigint, subgroupId: bigint | undefined): boolean {
    const o = this.order[mediaType];
    return mediaType === 'audio' || o.lastGroup === null || groupId > o.lastGroup
      || (groupId === o.lastGroup && subgroupId !== undefined && subgroupId !== o.lastSubgroup);
  }

  /**
   * Emit held segments that are now contiguous or follow a skipped frame; on
   * expiry, skip the first gap that may still be filled.
   * `countUnfilled`: the skip counts toward the audio gap bypass.
   */
  private releaseHeld(mediaType: 'video' | 'audio', expired: boolean, countUnfilled = expired): void {
    const o = this.order[mediaType];
    let skipGap = expired;
    while (o.held.length > 0) {
      const head = o.held[0]!;
      const emittedEnd = o.end;
      const duration = head.end - head.start;
      const gap = emittedEnd === null ? 0n : head.start - emittedEnd;
      // Late: an emit has already passed this video.
      if (mediaType === 'video' && o.lastStart !== null && head.start < o.lastStart) {
        o.held.shift();
        o.stats.late++;
        continue;
      }
      if (gap > duration / 2n && this.mayFillGap(mediaType, head.groupId, head.subgroupId)) {
        if (!skipGap) break;
        skipGap = false;
        o.stats.missing += gapFrames(gap, duration);
        if (countUnfilled && mediaType === 'audio' && ++o.unfilledRun >= CmafAssembler.AUDIO_BYPASS_AFTER) {
          o.unfilledRun = 0;
          o.bypassUntilMs = Date.now() + CmafAssembler.AUDIO_BYPASS_MS;
          o.stats.bypasses++;
        }
      }
      o.held.shift();
      this.emitSegment(mediaType, head.segment, head.trackName, head.groupId, head.subgroupId);
    }
    if (o.timer !== null) {
      clearTimeout(o.timer);
      o.timer = null;
    }
    this.armHeldTimer(mediaType);
  }

  /**
   * The head of the held segments waits until the buffered depth ahead of the
   * playhead falls to the release margin; at least one frame, and one frame
   * when the depth is unknown.
   */
  private armHeldTimer(mediaType: 'video' | 'audio'): void {
    const o = this.order[mediaType];
    const timescale = mediaType === 'video' ? this.videoTimescale : this.audioTimescale;
    if (o.timer !== null || o.held.length === 0 || !timescale) return;
    const head = o.held[0]!;
    const frameMs = (Number(head.end - head.start) * 1000) / timescale;
    const aheadMs = (mediaType === 'video' ? this.videoAheadMs : this.audioAheadMs)?.() ?? null;
    // A just-joined rendition's next group can overtake the previous group's tail;
    // waiting briefly costs less than the hole, which Chrome may not play past.
    const tailMs = mediaType === 'video' && o.lastGroup !== null && head.groupId > o.lastGroup
      ? CmafAssembler.VIDEO_TAIL_HOLD_MS : 0;
    const ms = Math.max(frameMs, tailMs,
      aheadMs === null ? 0 : aheadMs - CmafAssembler.HOLD_RELEASE_MARGIN_MS);
    // A partial fill keeps the head's deadline rather than restarting the hold.
    const nowMs = Date.now();
    if (o.holdHead !== head.start || o.holdUntilMs === null) {
      o.holdHead = head.start;
      o.holdUntilMs = nowMs + ms;
    }
    o.timer = setTimeout(() => {
      o.timer = null;
      this.releaseHeld(mediaType, true);
    }, Math.max(0, o.holdUntilMs - nowMs));
  }

  /** Emit everything held for one media type, skipping its gaps. */
  private flushHeld(mediaType: 'video' | 'audio', countUnfilled = true): void {
    while (this.order[mediaType].held.length > 0) this.releaseHeld(mediaType, true, countUnfilled);
  }

  /** Drop held segments and their timers (state reset). */
  private dropHeld(): void {
    for (const o of Object.values(this.order)) {
      if (o.timer !== null) clearTimeout(o.timer);
      o.timer = null;
      o.held.length = 0;
      o.holdHead = null;
      o.holdUntilMs = null;
    }
  }

  /** Decode-time extent of a segment, in track ticks. */
  private segmentSpan(mediaType: 'video' | 'audio', segment: Uint8Array): { start: bigint; end: bigint } | null {
    const trex = mediaType === 'video' ? this.videoTrex : this.audioTrex;
    const ranges = readSegmentTimeRanges(segment, trex ?? undefined);
    if (ranges === null || ranges.length === 0) return null;
    let start = ranges[0]!.startTime;
    let end = ranges[0]!.endTime;
    for (const r of ranges) {
      if (r.startTime < start) start = r.startTime;
      if (r.endTime > end) end = r.endTime;
    }
    return end > start ? { start, end } : null;
  }

  /** Deliver one final segment and retain its emitted decode-time extent. */
  private emitSegment(
    mediaType: 'video' | 'audio',
    segment: Uint8Array,
    trackName: string,
    groupId: bigint,
    subgroupId: bigint | undefined,
  ): void {
    const output = this.maybeStripRaslSamples(mediaType, segment);
    const o = this.order[mediaType];
    if (o.lastGroup === null || groupId > o.lastGroup) o.lastGroup = groupId;
    const trex = mediaType === 'video' ? this.videoTrex : this.audioTrex;
    const ranges = readSegmentTimeRanges(output, trex ?? undefined);
    const firstStart = ranges?.[0]?.startTime;
    const presentationStartSec = mediaType === 'video' && firstStart !== undefined && this.videoTimescale
      ? (Number(firstStart) + readFirstCompositionOffset(output)) / this.videoTimescale
      : undefined;
    this.onSegment(mediaType, output, trackName, groupId, presentationStartSec);
    if (ranges !== null && ranges.length > 0) {
      const start = ranges.reduce(
        (min, range) => range.startTime < min ? range.startTime : min,
        ranges[0]!.startTime,
      );
      if (o.lastStart === null || start > o.lastStart) {
        o.lastStart = start;
        o.lastSubgroup = subgroupId ?? null;
      }
      const end = ranges.reduce(
        (max, range) => range.endTime > max ? range.endTime : max,
        ranges[0]!.endTime,
      );
      if (o.end === null || end > o.end) o.end = end;
      if (mediaType === 'video') {
        if (this.lastVideoOutputEnd === null || end > this.lastVideoOutputEnd) {
          this.lastVideoOutputEnd = end;
        }
      } else if (this.lastAudioOutputEnd === null || end > this.lastAudioOutputEnd) {
        this.lastAudioOutputEnd = end;
      }
    }
    this.flushDiscontinuities();
  }

  /**
   * Drop pending half-pairs (moof without mdat) for one media type.
   *
   * Used by the player's media-liveness restart: a delivery restart can
   * strand a moof whose mdat never arrived, and a post-restart mdat for the
   * same group must not pair against the stale moof. Epochs, bmd history,
   * and the other media type are untouched — this is NOT a full reset().
   */
  clearPending(mediaType: 'video' | 'audio'): void {
    for (const key of [...this.pendingMoofs.keys()]) {
      if (key.startsWith(`${mediaType}:`)) this.pendingMoofs.delete(key);
    }
    // Held segments are complete media: deliver them rather than wait across the boundary.
    this.flushHeld(mediaType);
  }

  /**
   * A new subscription may start a restarted publisher's Group ID sequence for
   * one media type. Forget its epoch group floor and arm a restart check until
   * the next forward segment: a backward bmd re-anchors when the group falls more
   * than one below the high-water mark or decode time jumps back past
   * RESTART_JUMP_SEC. A re-delivered current or previous group stays late data.
   */
  resetGroupOrder(mediaType: 'video' | 'audio'): void {
    this.clearPending(mediaType);
    this.order[mediaType].lastGroup = null;
    if (mediaType === 'video') {
      this.videoEpochGroupFloor = null;
      this.videoResubscribed = true;
    } else {
      this.audioEpochGroupFloor = null;
      this.audioResubscribed = true;
    }
  }

  /**
   * Delivery is resuming after a deliberate pause: drop pending half-pairs and
   * held segments, and emit the next of each without waiting on its gap.
   */
  resumeAfterPause(): void {
    this.pendingMoofs.clear();
    this.dropHeld();
    this.order.video.resumed = true;
    this.order.audio.resumed = true;
  }

  /** Clear all pending moofs, epoch state, and parsed init defaults. */
  reset(): void {
    this.pendingMoofs.clear();
    this.dropHeld();
    for (const o of Object.values(this.order)) {
      o.resumed = false;
      o.lastGroup = null;
      o.lastStart = null;
      o.lastSubgroup = null;
      o.end = null;
    }
    this.videoEpoch = null;
    this.audioEpoch = null;
    this.lastVideoBmd = null;
    this.lastAudioBmd = null;
    this.highestVideoGroupId = null;
    this.highestAudioGroupId = null;
    this.videoEpochGroupFloor = null;
    this.audioEpochGroupFloor = null;
    this.videoResubscribed = false;
    this.audioResubscribed = false;
    this.pendingDiscontinuities = [];
    this.videoTrackName = null;
    this.audioTrackName = null;
    this.selectedVideoTrackName = null;
    this.selectedAudioTrackName = null;
    this.videoTrex = null;
    this.audioTrex = null;
    this.videoTimescale = null;
    this.audioTimescale = null;
    this.sharedEpochBmd = null;
    this.sharedEpochTimescale = null;
    this.sharedOutputOffsetBmd = null;
    this.sharedOutputOffsetTimescale = null;
    this.videoOutputOffset = 0n;
    this.audioOutputOffset = 0n;
    this.lastVideoOutputBmd = null;
    this.lastAudioOutputBmd = null;
    this.lastVideoOutputEnd = null;
    this.lastAudioOutputEnd = null;
    this.sharedEpochGen = 0;
    this.startupGeometryState = {};
    this.pendingStartupGeometry = null;
    this.startupGeometryReported = false;
    this.videoEpochGen = 0;
    this.audioEpochGen = 0;
  }

  /** Release all resources. */
  destroy(): void {
    this.reset();
  }

  /**
   * Scale the shared epoch into a track's timescale (floor division —
   * sub-tick error is at most one tick, i.e. microseconds).
   */
  private scaledSharedEpoch(timescale: number): bigint | null {
    if (this.sharedEpochBmd === null || this.sharedEpochTimescale === null) return null;
    if (this.sharedEpochTimescale === timescale) return this.sharedEpochBmd;
    return (this.sharedEpochBmd * BigInt(timescale)) / BigInt(this.sharedEpochTimescale);
  }

  /** Scale the current epoch's shared output origin into one track's ticks. */
  private scaledSharedOutputOffset(timescale: number): bigint | null {
    if (this.sharedOutputOffsetBmd === null || this.sharedOutputOffsetTimescale === null) return null;
    if (this.sharedOutputOffsetTimescale === timescale) return this.sharedOutputOffsetBmd;
    return (this.sharedOutputOffsetBmd * BigInt(timescale))
      / BigInt(this.sharedOutputOffsetTimescale);
  }

  /**
   * Start a new output epoch where the detecting track's prior emitted epoch
   * ended. If the fragment duration was unscorable, overlap the prior final
   * fragment rather than creating a hole; MSE's coded-frame replacement is
   * explicitly allowed to absorb that bounded overlap.
   */
  private reestablishOutputOrigin(mediaType: 'video' | 'audio'): void {
    const timescale = mediaType === 'video' ? this.videoTimescale : this.audioTimescale;
    const scoredEnd = mediaType === 'video' ? this.lastVideoOutputEnd : this.lastAudioOutputEnd;
    const latestBmd = mediaType === 'video' ? this.lastVideoOutputBmd : this.lastAudioOutputBmd;
    this.sharedOutputOffsetBmd = scoredEnd !== null && scoredEnd > (latestBmd ?? 0n)
      ? scoredEnd
      : (latestBmd ?? scoredEnd ?? 0n);
    this.sharedOutputOffsetTimescale = timescale;
  }

  /**
   * Resolve an offset that maps this fragment at or beyond committed media.
   * `switching`: variants of a switching set share media time, so a new
   * rendition that overlaps the emitted tail by at most SWITCH_OVERLAP_MAX_MS
   * keeps the shared offset and the sink replaces the overlap.
   */
  private outputOffsetFor(
    mediaType: 'video' | 'audio',
    bmd: bigint,
    epoch: bigint,
    switching = false,
  ): bigint {
    const timescale = mediaType === 'video' ? this.videoTimescale : this.audioTimescale;
    const lastOutputBmd = mediaType === 'video' ? this.lastVideoOutputBmd : this.lastAudioOutputBmd;
    let offset = timescale !== null
      ? (this.scaledSharedOutputOffset(timescale) ?? 0n)
      : (lastOutputBmd ?? 0n);
    const scoredEnd = mediaType === 'video' ? this.lastVideoOutputEnd : this.lastAudioOutputEnd;
    const reliableEnd = scoredEnd !== null && scoredEnd >= (lastOutputBmd ?? 0n)
      ? scoredEnd
      : null;
    if (reliableEnd !== null) {
      const overlap = reliableEnd - (offset + bmd - epoch);
      const aligned = switching && timescale !== null
        && overlap * 1000n <= BigInt(timescale) * CmafAssembler.SWITCH_OVERLAP_MAX_MS;
      if (overlap > 0n && !aligned) offset += overlap;
    }
    return offset;
  }

  /** Publish committed discontinuities after their triggering segment. */
  private flushDiscontinuities(): void {
    while (this.pendingDiscontinuities.length > 0) {
      const event = this.pendingDiscontinuities.shift()!;
      try {
        this.onDiscontinuity?.(event.mediaType, event.trackName);
      } catch { /* diagnostic callback is contained */ }
    }
  }

  /**
   * Compute a track's rebase epoch from the shared cross-track epoch,
   * establishing or re-establishing the shared epoch as needed.
   *
   * - No timescale known for this track → per-track zero-basing (legacy).
   * - Shared epoch unset (or being re-established after a restart this
   *   track saw first) → this track's bmd becomes the shared epoch.
   * - Otherwise → adopt the shared epoch scaled to this track's units,
   *   clamped to the track's own bmd only when the resulting output would
   *   be negative. A later restart has a positive output origin, so a track
   *   that detects the epoch second may retain an earlier raw start.
   */
  private anchorEpoch(
    mediaType: 'video' | 'audio',
    bmd: bigint,
    reestablish: boolean,
  ): bigint {
    const timescale = mediaType === 'video' ? this.videoTimescale : this.audioTimescale;
    if (timescale === null) return bmd;
    // Diagnostic control: per-track zero-basing, ignoring the shared origin.
    if (this.epochMode === 'legacy') return bmd;

    if (reestablish) {
      this.sharedEpochGen++;
      this.sharedEpochBmd = bmd;
      this.sharedEpochTimescale = timescale;
    } else if (this.sharedEpochBmd === null) {
      this.sharedEpochBmd = bmd;
      this.sharedEpochTimescale = timescale;
      this.sharedOutputOffsetBmd ??= 0n;
      this.sharedOutputOffsetTimescale ??= timescale;
    }
    if (mediaType === 'video') {
      this.videoEpochGen = this.sharedEpochGen;
    } else {
      this.audioEpochGen = this.sharedEpochGen;
    }

    const shared = this.scaledSharedEpoch(timescale)!;
    if (shared <= bmd) return shared;
    const outputOffset = this.scaledSharedOutputOffset(timescale) ?? 0n;
    return outputOffset >= shared - bmd ? shared : bmd;
  }

  /**
   * Capture each track's FIRST raw/patched decode time and, once both are
   * known, report the resulting cross-track start gap exactly once. This is the
   * geometry the browser actually receives — the number a startup skew must be
   * correlated against.
   */
  private recordStartupGeometry(mediaType: 'video' | 'audio', rawBmd: bigint, patched: bigint): void {
    if (this.startupGeometryReported) return;
    const timescale = mediaType === 'video' ? this.videoTimescale : this.audioTimescale;
    if (this.startupGeometryState[mediaType] === undefined) {
      this.startupGeometryState[mediaType] = { rawBmd, patched, timescale };
    }
    const v = this.startupGeometryState.video;
    const a = this.startupGeometryState.audio;
    if (!v || !a) return; // wait until BOTH first fragments are known
    this.startupGeometryReported = true;
    const sec = (t: bigint, ts: number | null): number | null =>
      ts && ts > 0 ? Number(t) / ts : null;
    const videoStartSec = sec(v.patched, v.timescale);
    const audioStartSec = sec(a.patched, a.timescale);
    const geometry: CmafStartupGeometry = {
      videoRawBmd: String(v.rawBmd),
      audioRawBmd: String(a.rawBmd),
      videoTimescale: v.timescale,
      audioTimescale: a.timescale,
      videoStartSec,
      audioStartSec,
      gapSec: videoStartSec !== null && audioStartSec !== null
        ? videoStartSec - audioStartSec : null,
      epochMode: this.epochMode,
    };
    if (this.debug) {
      console.log('[CMAF] startup-geometry %s', JSON.stringify(geometry));
    }
    this.pendingStartupGeometry = geometry;
  }

  /**
   * Deliver staged startup geometry, after the segment that completed it has
   * reached the sink. A throwing diagnostic consumer must never affect media
   * delivery, so the callback is contained.
   */
  private flushStartupGeometry(): void {
    const geometry = this.pendingStartupGeometry;
    if (!geometry) return;
    this.pendingStartupGeometry = null;
    try { this.onStartupGeometry?.(geometry); } catch { /* contained */ }
  }

  /** Record epoch from first moof, detect discontinuity, and rebase tfdt. */
  private patchEpoch(
    mediaType: 'video' | 'audio',
    trackName: string,
    moof: Uint8Array,
    groupId: bigint,
  ): boolean {
    const bmd = readBaseMediaDecodeTime(moof);
    if (bmd === null) return true;
    const resubscribed = mediaType === 'video' ? this.videoResubscribed : this.audioResubscribed;

    const currentTrackName = mediaType === 'video' ? this.videoTrackName : this.audioTrackName;
    const isTrackSwitch = currentTrackName !== null && currentTrackName !== trackName;
    const epochGroupFloor = mediaType === 'video'
      ? this.videoEpochGroupFloor
      : this.audioEpochGroupFloor;
    if (!isTrackSwitch && epochGroupFloor !== null && groupId < epochGroupFloor) {
      if (this.debug) {
        console.warn(
          '[CMAF] ignored late %s segment on "%s": group=%s belongs to epoch before group=%s',
          mediaType,
          trackName,
          String(groupId),
          String(epochGroupFloor),
        );
      }
      return false;
    }
    const lastBmd = mediaType === 'video' ? this.lastVideoBmd : this.lastAudioBmd;
    const epoch = mediaType === 'video' ? this.videoEpoch : this.audioEpoch;
    // A forward segment ends the restart check; late or overlapping data leaves it armed.
    if (lastBmd === null || bmd >= lastBmd) {
      if (mediaType === 'video') this.videoResubscribed = false;
      else this.audioResubscribed = false;
    }

    if (isTrackSwitch) {
      // Track switch (ABR splice): variants in a switching set are media-time
      // aligned. Keep the shared raw/output epochs so a switch cannot jump
      // back to presentation time zero after a source restart.
      this.flushHeld(mediaType);
      // The new rendition may start inside the emitted tail: order it on its own.
      const order = this.order[mediaType];
      order.lastGroup = null;
      order.lastStart = null;
      order.lastSubgroup = null;
      order.end = null;
      const anchored = this.anchorEpoch(mediaType, bmd, false);
      if (mediaType === 'video') {
        this.videoEpoch = anchored;
        this.videoTrackName = trackName;
        this.lastVideoBmd = null;
        this.videoEpochGen = this.sharedEpochGen;
        this.highestVideoGroupId = null;
        this.videoOutputOffset = this.outputOffsetFor('video', bmd, anchored, true);
        this.videoEpochGroupFloor = null;
      } else {
        this.audioEpoch = anchored;
        this.audioTrackName = trackName;
        this.lastAudioBmd = null;
        this.audioEpochGen = this.sharedEpochGen;
        this.highestAudioGroupId = null;
        this.audioOutputOffset = this.outputOffsetFor('audio', bmd, anchored, true);
        this.audioEpochGroupFloor = null;
      }
    } else if (epoch === null) {
      // First segment — anchor against the shared cross-track epoch so
      // the publisher's A/V alignment survives the rebase to zero.
      const anchored = this.anchorEpoch(mediaType, bmd, false);
      if (mediaType === 'video') {
        this.videoEpoch = anchored;
        this.videoTrackName = trackName;
        this.lastVideoBmd = null;
        this.videoOutputOffset = this.outputOffsetFor('video', bmd, anchored);
      } else {
        this.audioEpoch = anchored;
        this.audioTrackName = trackName;
        this.lastAudioBmd = null;
        this.audioOutputOffset = this.outputOffsetFor('audio', bmd, anchored);
      }
    } else if (lastBmd !== null && bmd < lastBmd) {
      // Same track, bmd went backward.
      // Audio: backward jumps of at most one second in the track's media
      // timescale are late subgroup data, not a real discontinuity. Use
      // the historical 48 kHz window when no init segment was available.
      // Video: any backward jump is treated as a discontinuity.
      const jumpBack = lastBmd - bmd;
      const audioReorderWindow = BigInt(this.audioTimescale ?? 48000);
      const isSmallAudioReorder = mediaType === 'audio' && jumpBack <= audioReorderWindow;
      const highestGroupId = mediaType === 'video'
        ? this.highestVideoGroupId
        : this.highestAudioGroupId;
      const isOutOfOrderGroup = highestGroupId !== null && groupId <= highestGroupId;
      const timescale = mediaType === 'video' ? this.videoTimescale : this.audioTimescale;
      const isRestart = resubscribed && (
        (highestGroupId !== null && groupId + 1n < highestGroupId)
        || jumpBack > BigInt(timescale ?? (mediaType === 'video' ? 90000 : 48000)) * CmafAssembler.RESTART_JUMP_SEC);
      if (isRestart || (!isSmallAudioReorder && !isOutOfOrderGroup)) {
        if (this.debug) console.warn('[CMAF] %s discontinuity on "%s": bmd=%s < lastBmd=%s (jump=%s) — re-anchoring',
          mediaType, trackName, bmd, lastBmd, jumpBack);
        // Both tracks re-base from what they emitted: held segments go out first.
        this.flushHeld('video');
        this.flushHeld('audio');
        // A restart affects both tracks. The first track to detect it
        // re-establishes the shared epoch (generation bump); the second
        // track sees its generation is behind and adopts the new epoch
        // instead of zero-basing independently.
        const trackGen = mediaType === 'video' ? this.videoEpochGen : this.audioEpochGen;
        const reestablish = trackGen === this.sharedEpochGen;
        if (reestablish) this.reestablishOutputOrigin(mediaType);
        const anchored = this.anchorEpoch(mediaType, bmd, reestablish);
        if (mediaType === 'video') {
          this.videoEpoch = anchored;
          this.lastVideoBmd = bmd;
          this.videoOutputOffset = this.outputOffsetFor('video', bmd, anchored);
          this.videoEpochGroupFloor = groupId;
          this.highestVideoGroupId = groupId;
          this.videoResubscribed = false;
        } else {
          this.audioEpoch = anchored;
          this.lastAudioBmd = bmd;
          this.audioOutputOffset = this.outputOffsetFor('audio', bmd, anchored);
          this.audioEpochGroupFloor = groupId;
          this.highestAudioGroupId = groupId;
          this.audioResubscribed = false;
        }
        this.pendingDiscontinuities.push({ mediaType, trackName });
      }
    }

    // Only advance the high-water mark — don't let out-of-order
    // delivery lower it, which would cause the NEXT in-order segment
    // to look like a forward jump past the reordered one.
    if (mediaType === 'video') {
      if (this.lastVideoBmd === null || bmd > this.lastVideoBmd) this.lastVideoBmd = bmd;
      if (this.highestVideoGroupId === null || groupId > this.highestVideoGroupId) {
        this.highestVideoGroupId = groupId;
      }
    } else {
      if (this.lastAudioBmd === null || bmd > this.lastAudioBmd) this.lastAudioBmd = bmd;
      if (this.highestAudioGroupId === null || groupId > this.highestAudioGroupId) {
        this.highestAudioGroupId = groupId;
      }
    }

    const currentEpoch = mediaType === 'video' ? this.videoEpoch! : this.audioEpoch!;
    const outputOffset = mediaType === 'video' ? this.videoOutputOffset : this.audioOutputOffset;
    const patchedBmd = outputOffset + bmd - currentEpoch;
    if (patchedBmd < 0n) return false;
    patchBaseMediaDecodeTime(moof, patchedBmd);
    if (mediaType === 'video') {
      if (this.lastVideoOutputBmd === null || patchedBmd > this.lastVideoOutputBmd) {
        this.lastVideoOutputBmd = patchedBmd;
      }
    } else if (this.lastAudioOutputBmd === null || patchedBmd > this.lastAudioOutputBmd) {
      this.lastAudioOutputBmd = patchedBmd;
    }
    this.recordStartupGeometry(mediaType, bmd, patchedBmd);

    // Startup timing diagnostic (debug-only, first N fragments per media type).
    // These numbers describe DECODE-time rebasing only: raw bmd, the chosen
    // epoch, and the patched result, with the timescale needed to read them as
    // seconds. Presentation offsets (edit lists, composition offsets) are not
    // represented here — they are not parsed — so this is the rebasing story,
    // not a complete account of presentation alignment.
    if (this.debug) {
      const seen = mediaType === 'video' ? this.diagVideoCount : this.diagAudioCount;
      if (seen < CmafAssembler.STARTUP_DIAG_COUNT) {
        if (mediaType === 'video') this.diagVideoCount++; else this.diagAudioCount++;
        const timescale = mediaType === 'video' ? this.videoTimescale : this.audioTimescale;
        const patched = patchedBmd;
        const sec = (t: bigint) => (timescale ? `${(Number(t) / timescale).toFixed(3)}s` : 'n/a');
        console.log(
          '[CMAF] startup#%d %s "%s" group=%s timescale=%s rawBmd=%s (%s) epoch=%s sharedEpoch=%s/%s patched=%s (%s)',
          seen + 1, mediaType, trackName, String(groupId), String(timescale ?? 'unknown'),
          String(bmd), sec(bmd), String(currentEpoch),
          String(this.sharedEpochBmd ?? 'unset'), String(this.sharedEpochTimescale ?? 'unset'),
          String(patched), sec(patched),
        );
      }
    }
    return true;
  }
}
