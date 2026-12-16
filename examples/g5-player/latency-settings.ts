/**
 * The page's latency settings: one target (the catalog's unless typed) and a
 * posture carried by the congestion-control choice. Low latency holds the
 * target; Browser default and Smooth let the playout buffer grow from the
 * target up to SMOOTH_CEILING_MS, Smooth also sending the `throughput` hint.
 */

import { shownLatencyMs } from '../shared/clock-drift.js';

export type CongestionControl = 'low-latency' | 'throughput';

/** The adaptive postures' expansion bound: the most late media may raise the playout buffer to (ms). */
export const SMOOTH_CEILING_MS = 3000;

export interface LatencySettings {
  /** Typed target (ms); undefined follows the catalog. */
  readonly targetLatencyMs: number | undefined;
  /** Undefined leaves the browser default. */
  readonly congestionControl: CongestionControl | undefined;
}

/** What the player is given. */
export interface PlaybackLatency {
  readonly latencyMode: 'live' | 'smooth';
  readonly targetLatencyMs: number | undefined;
  readonly smoothFloorMs: number | undefined;
  readonly smoothCeilingMs: number | undefined;
}

const positiveMs = (raw: string | null): number | undefined => {
  if (raw === null || raw.trim() === '') return undefined;
  const v = Number(raw);
  return Number.isFinite(v) && v > 0 ? v : undefined;
};

/** `targetLatency=MS` (absent or invalid: Catalog) and `congestionControl=low-latency|throughput`. */
export function parseLatencySettings(p: URLSearchParams): LatencySettings {
  const cc = p.get('congestionControl');
  return {
    targetLatencyMs: positiveMs(p.get('targetLatency')),
    congestionControl: cc === 'low-latency' || cc === 'throughput' ? cc : undefined,
  };
}

/** Retired params, rewritten once at load. */
const RETIRED = ['latency', 'latencyMin', 'latencyMax'] as const;

/**
 * `latency=smooth&latencyMin=X` → `targetLatency=X`, X being where the delay started;
 * `latency`, `latencyMax` and the rest are dropped. `congestionControl` keeps the posture.
 * Returns the rewritten query, or null when it has no retired param.
 */
export function migrateLatencyQuery(p: URLSearchParams): URLSearchParams | null {
  if (!RETIRED.some((k) => p.has(k))) return null;
  const next = new URLSearchParams(p);
  for (const k of RETIRED) next.delete(k);
  const min = positiveMs(p.get('latencyMin'));
  if (p.get('latency') === 'smooth' && min !== undefined) next.set('targetLatency', String(min));
  return next;
}

/**
 * The player's latency options. The adaptive floor is the typed target, else the
 * catalog's; with neither it is 0, so the buffer starts at the live hold and only
 * late media raises it.
 */
export function playbackLatency(s: LatencySettings, catalogTargetMs?: number): PlaybackLatency {
  if (s.congestionControl === 'low-latency') {
    return { latencyMode: 'live', targetLatencyMs: s.targetLatencyMs, smoothFloorMs: undefined, smoothCeilingMs: undefined };
  }
  const floor = s.targetLatencyMs ?? (catalogTargetMs !== undefined && catalogTargetMs > 0 ? catalogTargetMs : 0);
  return {
    latencyMode: 'smooth',
    targetLatencyMs: s.targetLatencyMs,
    smoothFloorMs: floor,
    // The engine rejects a ceiling below the floor.
    smoothCeilingMs: Math.max(SMOOTH_CEILING_MS, floor),
  };
}

/**
 * How long past the delay the player can hold a relay may keep media before dropping it. A
 * dropped object costs the rest of its group, so a short hold-up gets this long to catch up.
 */
export const DELIVERY_PADDING_MS = 1000;

/** `deliveryTimeout=MS` in the link: 0 sends none; absent or invalid follows the settings. */
export function parseDeliveryTimeout(p: URLSearchParams): number | undefined {
  return p.get('deliveryTimeout') === '0' ? 0 : positiveMs(p.get('deliveryTimeout'));
}

/**
 * The delivery timeout the player asks for, or undefined for none: the longest delay the
 * posture plays at plus DELIVERY_PADDING_MS. That is the target in Low latency and the
 * buffer's bound in the others. Without one a relay keeps everything for a viewer that
 * falls behind, until it ends the subscription. `allowed` is false where dropped groups do
 * more harm than good ({@link timeoutSuits}).
 */
export function deliveryTimeoutMs(
  s: LatencySettings, catalogTargetMs: number | undefined, allowed: boolean, override?: number,
): number | undefined {
  if (override !== undefined) return override > 0 ? Math.round(override) : undefined;
  if (!allowed) return undefined;
  const bound = playbackLatency(s, catalogTargetMs).smoothCeilingMs ?? s.targetLatencyMs ?? catalogTargetMs ?? 0;
  return Math.round(bound) + DELIVERY_PADDING_MS;
}

/**
 * Whether a broadcast takes a delivery timeout: LOC with one video quality. CMAF waits at the
 * hole a dropped group leaves, and a quality switch can lose the groups it starts with.
 */
export function timeoutSuits(tracks: ReadonlyArray<{ readonly role?: string; readonly name?: string; readonly packaging?: string }>): boolean {
  const of = (kind: string) => tracks.filter((t) => (t.role ?? t.name) === kind);
  const media = [...of('video'), ...of('audio')];
  return media.length > 0 && media.every((t) => t.packaging === 'loc') && of('video').length <= 1;
}

export function postureLabel(cc: CongestionControl | undefined): string {
  return cc === 'throughput' ? 'Smooth' : cc === 'low-latency' ? 'Low latency' : 'Browser default';
}

/** "target 205 ms (catalog)", "target 500 ms", or "target default" when neither sets one. */
export function targetText(typedMs: number | undefined, catalogMs: number | undefined): string {
  if (typedMs !== undefined) return `target ${typedMs} ms`;
  if (catalogMs !== undefined && catalogMs > 0) return `target ${catalogMs} ms (catalog)`;
  return 'target default';
}

export type TargetSource = 'manual' | 'catalog' | 'default';

/** The congestion-control choice as the overlay names it. */
export function ccLabel(cc: CongestionControl | undefined): 'default' | 'smooth' | 'low-latency' {
  return cc === 'throughput' ? 'smooth' : cc ?? 'default';
}

export interface OverlayValues {
  /** The delay the player holds now: the initial target, raised by late arrival outside Low latency. */
  readonly targetMs: number | null;
  /** The target playback started from, and where it came from. */
  readonly initialMs: number | null;
  readonly initialSource: TargetSource;
  readonly cc: CongestionControl | undefined;
  /** Audio and video buffered ahead of the playhead (ms). */
  readonly audioMs: number | null;
  readonly videoMs: number | null;
}

const ms = (v: number | null): string => (v === null || !Number.isFinite(v) ? '—' : String(Math.round(v)));
const msOrDash = (v: number | null): string => (v === null || !Number.isFinite(v) ? '—' : `${Math.round(v)} ms`);

/** "target latency: 380 ms (250 ms [catalog]) · cc-algo: default · buffer: 299/313 ms" (audio/video). */
export function overlayLine(v: OverlayValues): string {
  return `target latency: ${msOrDash(v.targetMs)} (${msOrDash(v.initialMs)} [${v.initialSource}])`
    + ` · cc-algo: ${ccLabel(v.cc)} · buffer: ${ms(v.audioMs)}/${ms(v.videoMs)} ms`;
}

/** LIVE while the catalog says live; ENDED once it stops; VOD when it never was. */
export type LiveState = 'live' | 'ended' | 'vod';

/** The media tracks' `isLive`: true if any is live; undefined when none carries the flag. */
export function catalogIsLive(tracks: readonly unknown[]): boolean | undefined {
  const flags: boolean[] = [];
  for (const t of tracks) {
    if (typeof t !== 'object' || t === null) continue;
    const track = t as { role?: unknown; name?: unknown; codec?: unknown; isLive?: unknown };
    const role = track.role ?? track.name;
    const media = role === 'video' || role === 'audio' || typeof track.codec === 'string';
    if (media && typeof track.isLive === 'boolean') flags.push(track.isLive);
  }
  return flags.length ? flags.includes(true) : undefined;
}

/** The indicator after a catalog; `prev` is null before the first. */
export function nextLiveState(prev: LiveState | null, isLive: boolean | undefined): LiveState {
  // Missing isLive reads as live: MSF requires the flag, and a relayed broadcast is live.
  if (isLive ?? true) return 'live';
  return prev === 'live' || prev === 'ended' ? 'ended' : 'vod';
}

/** Inputs behind the e2e readout at one status tick. */
export interface ScreenLatencyReading {
  /** Median capture-to-screen age of measured frames (ms), drift-corrected; null without samples. */
  readonly medianMs: number | null;
  /** This page's reference clock answered. */
  readonly clockCalibrated: boolean;
  /** The publisher follows the same reference clock. */
  readonly clockShared: boolean;
  /** The publisher's clock reads ahead of ours beyond the clock error. */
  readonly clockFault: boolean;
  /** Ages are relative to the first sample, not absolute. */
  readonly relativeDelay: boolean;
  readonly frozen: boolean;
}

/** The viewer's reported live latency (ms), as shown; null unless both ends follow one calibrated clock. */
export function reportedLiveLatencyMs(r: ScreenLatencyReading): number | null {
  const measured = r.clockCalibrated && r.clockShared && !r.clockFault && !r.relativeDelay && !r.frozen;
  if (r.medianMs === null || !measured) return null;
  return shownLatencyMs(r.medianMs);
}
