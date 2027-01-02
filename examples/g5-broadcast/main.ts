/**
 * Broadcast example — publish camera/screen to a MoQ relay.
 *
 * Captures via getUserMedia/getDisplayMedia, encodes via WebCodecs,
 * packages with LOC headers, and publishes via MoqtConnection.
 *
 * The viewer URL points to g5-player with matching relay + namespace.
 *
 * @see draft-ietf-moq-transport-16 §9.13 (PUBLISH)
 * @see draft-ietf-moq-transport-16 §10.4.2 (Subgroup streams)
 * @see draft-ietf-moq-loc-01 §2.3 (LOC header extensions)
 * @see draft-ietf-moq-msf-00 §5 (Catalog)
 * @module
 */

import { MoqtConnection } from '@openmoq/webtransport';
import { initBuildInfo } from '../shared/build-info.js';
import { analyticsReporterFromQuery } from '../shared/analytics-reporter.js';
import { varint } from '@openmoq/transport';
import { BroadcastSession, refusalRetryDelayMs } from './broadcast-session.js';
import type { BroadcastSessionConnection, CarriedCatalog, TrackStatus } from './broadcast-session.js';
import { BroadcastAttempt } from './broadcast-attempt.js';
import type { AttemptResources } from './broadcast-attempt.js';
import { buildCatalogPayload } from './catalog-publisher.js';
import {
  AnalyticsSession, DEFAULT_SESSION_REPORT_INTERVAL_MS, EnvironmentMonitor, RequestTally, detectClient, endedSets, invalidGoawayUriReason,
  webTransportUri,
} from '@openmoq/player';
import type { MetricSet, ReportRequest, SessionAnalytics } from '@openmoq/player';
import {
  ANALYTICS_TRACK_ALIAS, ANALYTICS_TRACK_NAME, BroadcastMetrics, BroadcastReporting, analyticsLog, analyticsNamespaceFor, analyticsOptionsFromParams,
  broadcasterRequest,
} from './analytics.js';
import type { AnalyticsOptions, BroadcastSample, SessionEnd } from './analytics.js';
import type { GoawayNotice, SendStreamTotals } from '@openmoq/webtransport';
import type { BroadcastCatalogParams } from './catalog-publisher.js';
import type { MediaPublisher, MediaPublisherOptions } from './media-publisher.js';
import { UploadBitrate } from './upload-bitrate.js';
import {
  AUDIO_PRIORITY, CMAF_AUDIO_TRACK_ID, CMAF_VIDEO_TRACK_ID, DEFAULT_AUDIO_FRAMES_PER_GROUP, VIDEO_PRIORITY,
  parseAudioFramesPerGroup,
} from './media-publisher.js';
import {
  aacAudioSpecificConfig, buildAudioInit, buildVideoInit, MICROSECOND_TIMESCALE, opusHead,
} from '../shared/browser/cmaf-mux.js';
import { LogPanel, log, logTo } from '../shared/log.js';
import { ClockReference, describeClockOffset } from '../shared/clock-sync.js';
import { parseCertHashHex } from '../shared/relay-url.js';
import { parseCompat } from '../shared/compat.js';
import { orderCatalogForDisplay } from '../shared/msf-order.js';
import { resolveRelayEndpoint, discoveredRelayUrl } from '../shared/relay-endpoint.js';
import { attachRelayPicker, DEFAULT_RELAY } from '../shared/relay-list.js';
import { attachSettingsPopup, rememberOpen, rememberedOpen, storeOpen } from '../shared/settings-popup.js';
import '../shared/settings-popup.css';
import { copyOnClick } from '../shared/copyable.js';
import { mountSessionTrackPanes } from '../shared/session-track-panes.js';
import { SparkSeries, drawSparkline } from '../shared/sparkline.js';
import { admitSessionTrack, answerSessionTrackSubscribe, newSessionTrack, readRelaySessionTrack, withinFinalWait } from './session-track.js';
import { setBadge } from '../shared/status-badge.js';
import type { BadgeTone } from '../shared/status-badge.js';
import { VOICE_AUDIO } from '../shared/browser/programme-audio.js';
import type { CameraChoice } from '../shared/browser/media-capture.js';
import {
  WebCodecsVideoEncoder,
  WebCodecsAudioEncoder,
  MediaCapture,
  createWebTransport,
} from '../shared/browser/index.js';

// ─── Settings ────────────────────────────────────────────────────────

/** Storage that is blocked or absent (private mode, site data off) reads as empty. */
function storageGet(store: () => Storage, key: string): string | null {
  try { return store().getItem(key); } catch { return null; }
}
/** False when the storage refused the write. */
function storageSet(store: () => Storage, key: string, value: string | null): boolean {
  try {
    if (value === null) store().removeItem(key);
    else store().setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

/** Settings saved by the popup, as URL parameters, per tab in sessionStorage (kept across its reloads). */
const SETTINGS_KEY = 'g5-broadcast.settings';
/** Saved settings, each overridden by a URL parameter of the same name. */
const params = (() => {
  const saved = storageGet(() => sessionStorage, SETTINGS_KEY);
  const merged = new URLSearchParams(saved ?? '');
  const url = new URLSearchParams(window.location.search);
  for (const name of new Set(url.keys())) {
    merged.delete(name);
    for (const value of url.getAll(name)) merged.append(name, value);
  }
  return merged;
})();
/** Our demos run draft 18; the shared default is draft 16. */
const DEFAULT_DRAFT = 18;
const broadcastDraft: 14 | 16 | 18 | 22 = (() => {
  const v = params.get('v');
  return v === '14' ? 14 : v === '16' ? 16 : v === '22' ? 22 : DEFAULT_DRAFT;
})();
const certHash: ArrayBuffer | undefined = (() => {
  const hex = params.get('hash');
  if (!hex) return undefined;
  try {
    return parseCertHashHex(hex);
  } catch (err) {
    log(`Ignoring certificate hash: ${(err as Error).message}`);
    return undefined;
  }
})();
/** `?compat=`: opt-in interop for a non-conformant relay (shared/compat.ts). URL only. */
const compatParam = parseCompat(params.get('compat'));
const videoCodec = params.get('codec') ?? 'avc1.42001f'; // Baseline Level 3.1 (720p)
/** `?audioCodec=aac`: AAC-LC instead of Opus. */
const audioCodecParam: 'opus' | 'aac' = params.get('audioCodec') === 'aac' ? 'aac' : 'opus';
const AUDIO_CODECS = { opus: 'opus', aac: 'mp4a.40.2' } as const;
/** `?height=`: camera capture height (16:9). Screen capture keeps its own size. */
const captureHeight = [1080, 720, 480, 360, 240].includes(Number(params.get('height')))
  ? Number(params.get('height')) : 720;
/** Default video bitrate (kbps) for each camera height. */
const DEFAULT_KBPS_BY_HEIGHT: Readonly<Record<number, number>> = { 1080: 4500, 720: 2000, 480: 1000, 360: 600, 240: 300 };
/** `?audio=0`: camera broadcasts video only. */
const cameraAudio = params.get('audio') !== '0';
/** `?voiceProcessing=1`: camera audio keeps the browser's call processing (echo
 *  cancellation, noise suppression, automatic gain), for speech. Off by default. */
const voiceProcessing = params.get('voiceProcessing') === '1';
/** `?audioBitrate=`: kbps. */
const audioBitrateParam = parseInt(params.get('audioBitrate') ?? '', 10);
const audioBitrate = (Number.isFinite(audioBitrateParam) && audioBitrateParam >= 6 ? audioBitrateParam : 128) * 1000;
/** Codecs this capture encodes: the requested ones, or the defaults when the browser cannot. */
let activeVideoCodec = videoCodec;
let activeAudioCodec: string = AUDIO_CODECS[audioCodecParam];
/** `?bitrate=` kbps; unset follows the camera height. */
const bitrateParam = parseInt(params.get('bitrate') ?? '', 10);
const videoBitrate = (Number.isFinite(bitrateParam) && bitrateParam > 0
  ? bitrateParam : DEFAULT_KBPS_BY_HEIGHT[captureHeight]!) * 1000;
/** `?keyframeSec=`: seconds between keyframes (default 2). `?keyframe=` (frames) is still read. */
const keyframeSecParam = parseFloat(params.get('keyframeSec') ?? '');
const keyframeSec = Number.isFinite(keyframeSecParam) && keyframeSecParam > 0 ? keyframeSecParam : null;
const keyframeFramesParam = parseInt(params.get('keyframe') ?? '', 10);
const keyframeFrames = keyframeSec === null && Number.isFinite(keyframeFramesParam) && keyframeFramesParam > 0
  ? keyframeFramesParam : null;
const DEFAULT_KEYFRAME_SEC = 2;
const keyframeIntervalFor = (framerate: number): number =>
  keyframeFrames ?? Math.max(1, Math.round((keyframeSec ?? DEFAULT_KEYFRAME_SEC) * framerate));
const describeKeyframes = (): string =>
  keyframeFrames !== null ? `${keyframeFrames} frames` : `${keyframeSec ?? DEFAULT_KEYFRAME_SEC} s`;
/** Published in the catalog as the viewer's playout set point. Without it the
 *  player has no target and runs with no cushion policy or chase at all. */
const targetLatencyMs = parseInt(params.get('target') ?? '200', 10);
/** Catalog re-publication period; null takes the draft's default
 *  ({@link catalogIntervalFor}). 0 publishes it only at subscribe time. */
const catalogIntervalParam = params.get('catalogInterval');
const catalogIntervalMs = catalogIntervalParam === null ? null : parseInt(catalogIntervalParam, 10);
/** Draft-18 viewers FETCH the latest catalog; draft-14/16 viewers, which
 *  this page cannot serve by FETCH, need it re-published. */
const catalogIntervalFor = (draft: number): number => catalogIntervalMs ?? (draft >= 18 ? 0 : 1000);
/** `?catalogDelivery=fetch|subscribe`: catalog by FETCH only, or on the subscription
 *  only. Default both. */
const catalogDeliveryParam = params.get('catalogDelivery');
const catalogDelivery: 'both' | 'fetch' | 'subscribe' =
  catalogDeliveryParam === 'fetch' || catalogDeliveryParam === 'subscribe' ? catalogDeliveryParam : 'both';
/** `?debug=1`: per-second ingest snapshots and catalog re-emissions. */
const debug = params.get('debug') === '1';
/** `?status=1`: state, relay time and send stats over the preview. */
const showStatus = params.get('status') === '1';
/** Capture frame rate. One frame period is latency before encode starts:
 *  42ms at 24fps, 17ms at 60. */
const captureFps = parseInt(params.get('fps') ?? '60', 10);
/** `?audioDatagram=1`: audio as OBJECT_DATAGRAMs. draft-18 only. */
const audioDatagrams = params.get('audioDatagram') === '1';
/** Audio actually on datagrams: asked for, draft-18, and not LOCMAF (subgroups only). */
let audioOnDatagrams = false;
/** `?dynamicGroups=1`: video honours NEW_GROUP_REQUEST (§10.2.13). draft-18 only. */
const dynamicGroups = params.get('dynamicGroups') === '1';
/** `?minGroup=ms`: youngest video group a NEW_GROUP_REQUEST may end. URL only. */
const minGroupParam = parseInt(params.get('minGroup') ?? '', 10);
const minGroupMs = Number.isFinite(minGroupParam) && minGroupParam >= 0 ? minGroupParam : 1000;
/** `?groupBurst=1`: each video group, and the audio sent meanwhile, goes out at once when
 *  the next group starts. URL only. */
const groupBurst = params.get('groupBurst') === '1';
/** `?audioFramesPerGroup=N`: LOC and CMAF audio frames per group on subgroup streams, 1-100.
 *  URL only. */
const audioFramesParam = params.get('audioFramesPerGroup');
const audioFramesPerGroup = (audioFramesParam !== null ? parseAudioFramesPerGroup(audioFramesParam) : null)
  ?? DEFAULT_AUDIO_FRAMES_PER_GROUP;
/** Dynamic groups in effect: asked for and draft-18. */
let videoDynamicGroups = false;
/** Parameter carrying a NEW_GROUP_REQUEST (§10.2.13). */
const NEW_GROUP_REQUEST_PARAM = 0x32n;
/** `?msf=draft-01`: the catalog follows MSF-01, for players that do not read MSF-02. URL only. */
const msfVersion: 'draft-01' | 'draft-02' = params.get('msf') === 'draft-01' ? 'draft-01' : 'draft-02';
/** `?analytics=1`: the catalog asks viewers for Metric Reports and the broadcaster reports its
 *  own (draft-marzot-moq-analytics). */
const analyticsOn = params.get('analytics') === '1';
/** With `analytics=1`: `analyticsUserId`, `analyticsCountry` and `analyticsRegion` for the broadcaster's reports. */
const pageReporter = analyticsReporterFromQuery(params, 'G5 Broadcast');
/** With `analytics=1`: `analyticsNs` (namespace template, `{ns}` = this namespace, must hold
 *  `%reporterId%`), `analyticsTrack`, `analyticsInterval` (ms), `analyticsSets` (sets viewers are
 *  asked for) and `analyticsCollector` (reports go there on their own session, the broadcaster's
 *  included). They also lay out the broadcaster's own reports. URL only. */
const analyticsProblems: string[] = [];
const analyticsOptions: AnalyticsOptions = analyticsOn
  ? analyticsOptionsFromParams(params, (problem) => analyticsProblems.push(problem)) : {};
const analyticsCollector = analyticsOptions.collector;
/** `?locmafVersion=0.3`: LOCMAF 0.3 (draft-einarsson-moq-locmaf-01) instead of 0.4. URL only. */
const locmafVersion: '0.3' | '0.4' = params.get('locmafVersion') === '0.3' ? '0.3' : '0.4';
/** `?packaging=cmaf|locmaf`: objects as CMAF chunks (CMSF-01) or LOCMAF Objects instead of LOC. */
const packagingParam = params.get('packaging');
const packaging: 'loc' | 'cmaf' | 'locmaf' =
  packagingParam === 'cmaf' || packagingParam === 'locmaf' ? packagingParam : 'loc';
/** `?annexb=1`: LOC H.264 as an Annex B bitstream: start codes instead of length
 *  prefixes (LOC-04 §2.1.4), parameter sets in each keyframe instead of the
 *  VIDEO_CONFIG property (§2.1.1), which some relays drop; catalog codec avc3. */
const annexbParam = params.get('annexb') === '1';
const annexb = annexbParam && packaging === 'loc' && videoCodec.startsWith('avc');
/** `?selfDescribing=1`: objects carry what a player without a catalog needs: LOC, the
 *  codec string and decoder config; CMAF, the CMAF header at group starts. */
const selfDescribing = params.get('selfDescribing') === '1';
/** `?timescale=1`: LOC objects carry Timescale 1000000, for players that require one.
 *  Stamps then read as media time: viewers lose end-to-end latency. */
const locTimescale = params.get('timescale') === '1';
/** `?bitrateMode=constant`: hold encoder output near the target instead of
 *  letting complex frames and keyframes burst. Unset uses the spec default. */
const bitrateMode: 'constant' | 'variable' | undefined =
  params.get('bitrateMode') === 'constant' ? 'constant'
    : params.get('bitrateMode') === 'variable' ? 'variable' : undefined;
/** `?congestionControl=low-latency|throughput`: a hint to the browser's QUIC
 *  congestion controller. Unset leaves the browser default. */
const congestionControl: 'low-latency' | 'throughput' | undefined =
  params.get('congestionControl') === 'low-latency' ? 'low-latency'
    : params.get('congestionControl') === 'throughput' ? 'throughput' : undefined;
/**
 * The tab's automatic namespace, held in sessionStorage. Each broadcast after
 * the first under it mints another, so a relay never answers a new catalog
 * from an earlier broadcast's cache; reconnects within a broadcast keep it.
 * A new tab, or New in the settings dialog, also mints one.
 */
const AUTO_NAMESPACE_KEY = 'g5-broadcast.namespace';
/** The automatic namespace a broadcast has already used. */
const AUTO_NAMESPACE_USED_KEY = 'g5-broadcast.namespace-used';
/** The audio decoder configuration for a codec: AudioSpecificConfig for AAC, else an OpusHead. */
function audioConfigFor(codec: string, a: { sampleRate: number; channels: number }): Uint8Array {
  return codec.startsWith('mp4a') ? aacAudioSpecificConfig(a.sampleRate, a.channels) : opusHead(a.sampleRate, a.channels);
}

/** An H.264 codec string whose level covers `height` at `framerate`: above 720p
 *  it rises to 4.0 (1080p30), 4.2 (1080p60) or 5.1, never lower. */
function h264LevelFor(codec: string, height: number, framerate: number): string {
  const m = /^(avc[13]\.[0-9a-f]{4})([0-9a-f]{2})$/i.exec(codec);
  if (!m || height <= 720) return codec;
  const needed = height > 1088 ? 0x33 : framerate > 30 ? 0x2a : 0x28;
  if (parseInt(m[2]!, 16) >= needed) return codec;
  const raised = m[1] + needed.toString(16);
  log(`H.264 level raised for ${height}p${Math.round(framerate)}: ${codec} → ${raised}`);
  return raised;
}

/** The requested codec if this browser can encode it, else the default (logged). */
async function supportedVideoCodec(
  codec: string, width: number, height: number, framerate: number, bitrate: number,
): Promise<string> {
  const fallback = 'avc1.42001f';
  if (codec === fallback) return codec;
  try {
    const { supported } = await VideoEncoder.isConfigSupported({ codec, width, height, framerate, bitrate });
    if (supported) return codec;
  } catch { /* unsupported */ }
  log(`Video codec ${codec} is not supported by this browser's encoder; using ${fallback}`);
  return fallback;
}

async function supportedAudioCodec(codec: string, sampleRate: number, numberOfChannels: number): Promise<string> {
  if (codec === 'opus') return codec;
  try {
    const { supported } = await AudioEncoder.isConfigSupported({ codec, sampleRate, numberOfChannels, bitrate: audioBitrate });
    if (supported) return codec;
  } catch { /* unsupported */ }
  log(`Audio codec ${codec} is not supported by this browser's encoder; using opus`);
  return 'opus';
}

const mintNamespace = (): string => `g5-${crypto.randomUUID().slice(0, 8)}`;
function tabNamespace(): string {
  const held = storageGet(() => sessionStorage, AUTO_NAMESPACE_KEY);
  if (held) return held;
  const minted = mintNamespace();
  storageSet(() => sessionStorage, AUTO_NAMESPACE_KEY, minted);
  return minted;
}
/** A named namespace (URL or saved), else the tab's automatic one. */
const namedNamespace = params.get('ns') || null;
let namespace = namedNamespace ?? tabNamespace();
let usedNamespace = storageGet(() => sessionStorage, AUTO_NAMESPACE_USED_KEY);

/** The namespace for a new broadcast: an automatic one already broadcast under is replaced. */
function claimNamespace(): void {
  if (namedNamespace === null && usedNamespace === namespace) {
    namespace = mintNamespace();
    storageSet(() => sessionStorage, AUTO_NAMESPACE_KEY, namespace);
    setText('conn-ns', namespace);
    log(`Namespace: ${namespace} (new broadcast)`);
  }
  usedNamespace = namespace;
  storageSet(() => sessionStorage, AUTO_NAMESPACE_USED_KEY, namespace);
}

/**
 * The last catalog this browser published: its namespace, group and bytes. A
 * later broadcast under that namespace with the same catalog keeps the group,
 * so a relay's cached copy stays the current catalog.
 */
const LAST_CATALOG_KEY = 'g5-broadcast.last-catalog';
function loadLastCatalog(ns: string): CarriedCatalog | null {
  try {
    const saved = JSON.parse(storageGet(() => localStorage, LAST_CATALOG_KEY) ?? 'null');
    if (saved?.namespace !== ns) return null;
    return { group: BigInt(saved.group), payload: Uint8Array.from(atob(saved.payload), (c) => c.charCodeAt(0)) };
  } catch {
    return null;
  }
}
function saveLastCatalog(ns: string, catalog: CarriedCatalog): void {
  storageSet(() => localStorage, LAST_CATALOG_KEY, JSON.stringify({
    namespace: ns,
    group: catalog.group.toString(),
    payload: btoa(String.fromCharCode(...catalog.payload)),
  }));
}

// ─── Settings popup ──────────────────────────────────────────────────

{
  const settingsBtn = document.getElementById('settings-btn')!;
  const settingsMenu = document.getElementById('settings-menu')!;
  const sUrl = document.getElementById('s-url') as HTMLInputElement;
  const relayPicker = attachRelayPicker(sUrl);
  const sNs = document.getElementById('s-ns') as HTMLInputElement;
  const sNsNew = document.getElementById('s-ns-new') as HTMLButtonElement;
  const sHash = document.getElementById('s-hash') as HTMLInputElement;
  const sVersion = document.getElementById('s-version') as HTMLSelectElement;
  const sCc = document.getElementById('s-cc') as HTMLSelectElement;
  const sCodec = document.getElementById('s-codec') as HTMLSelectElement;
  const sAudioCodec = document.getElementById('s-audio-codec') as HTMLSelectElement;
  const sHeight = document.getElementById('s-height') as HTMLSelectElement;
  const sAdvanced = document.getElementById('s-advanced') as HTMLDetailsElement;
  const sBitrate = document.getElementById('s-bitrate') as HTMLInputElement;
  const sKeyframe = document.getElementById('s-keyframe') as HTMLInputElement;
  const sBitrateMode = document.getElementById('s-bitrate-mode') as HTMLSelectElement;
  const sFps = document.getElementById('s-fps') as HTMLInputElement;
  const sTarget = document.getElementById('s-target') as HTMLInputElement;
  const sCatalogInterval = document.getElementById('s-catalog-interval') as HTMLInputElement;
  const sCatalogDelivery = document.getElementById('s-catalog-delivery') as HTMLSelectElement;
  const sAnalytics = document.getElementById('s-analytics') as HTMLInputElement;
  const sStatus = document.getElementById('s-status') as HTMLInputElement;
  const sDebug = document.getElementById('s-debug') as HTMLInputElement;
  const sAudioDatagram = document.getElementById('s-audio-datagram') as HTMLInputElement;
  const sDynamicGroups = document.getElementById('s-dynamic-groups') as HTMLInputElement;
  const sAnnexb = document.getElementById('s-annexb') as HTMLInputElement;
  const sSelfDescribing = document.getElementById('s-self-describing') as HTMLInputElement;
  const sTimescale = document.getElementById('s-timescale') as HTMLInputElement;
  const sVoiceProcessing = document.getElementById('s-voice-processing') as HTMLInputElement;
  const sPackaging = document.getElementById('s-packaging') as HTMLSelectElement;
  const applyBtn = document.getElementById('settings-apply')!;

  // Popup-scoped lazy discovery: opening settings with no relay URL set and
  // no cached result starts its own discovery consumer, aborted on
  // close/Apply. Independent of the Go Live flow's consumer — neither can
  // block the other (Stop never waits on this, and vice versa).
  let modalDiscovery: AbortController | undefined;
  /** The automatic namespace the field holds, if any; Apply keeps it unnamed. */
  let autoNamespace: string | null = null;
  /** fieldsQuery() as populateFields() left the fields. */
  let loadedQuery = '';

  function abortModalDiscovery() {
    modalDiscovery?.abort(new Error('settings closed'));
    modalDiscovery = undefined;
  }

  function populateFields() {
    sUrl.value = params.get('url') ?? discoveredRelayUrl() ?? DEFAULT_RELAY;
    relayPicker.sync();
    if (!sUrl.value && !modalDiscovery) {
      modalDiscovery = new AbortController();
      void resolveRelayEndpoint({ signal: modalDiscovery.signal }).then(
        (url) => { if (!sUrl.value) { sUrl.value = url; relayPicker.sync(); popup.refresh(); } },
        () => { /* aborted or failed — the field stays editable */ },
      );
    }
    sNs.value = namespace;
    autoNamespace = namedNamespace === null ? namespace : null;
    sHash.value = params.get('hash') ?? '';
    // A draft the picker no longer offers stays selected, so applying other settings keeps it.
    if (![...sVersion.options].some((o) => o.value === String(broadcastDraft))) sVersion.add(new Option(`Draft ${broadcastDraft}`, String(broadcastDraft)));
    sVersion.value = String(broadcastDraft);
    sCc.value = congestionControl ?? '';
    sCodec.value = videoCodec;
    sAudioCodec.value = audioCodecParam;
    // A URL-only height (360, 240) still shows as chosen.
    if (![...sHeight.options].some((o) => o.value === String(captureHeight))) {
      sHeight.add(new Option(`${captureHeight}p`, String(captureHeight)));
    }
    sHeight.value = String(captureHeight);
    sBitrate.value = Number.isFinite(bitrateParam) && bitrateParam > 0 ? String(bitrateParam) : '';
    sKeyframe.value = keyframeSec !== null ? String(keyframeSec)
      : keyframeFrames !== null ? String(Math.round((keyframeFrames / captureFps) * 10) / 10) : '';
    sBitrateMode.value = bitrateMode ?? '';
    sFps.value = String(captureFps);
    sTarget.value = String(targetLatencyMs);
    sCatalogInterval.value = catalogIntervalMs === null ? '' : String(catalogIntervalMs);
    showCatalogIntervalDefault();
    sCatalogDelivery.value = catalogDelivery;
    sAnalytics.checked = analyticsOn;
    sStatus.checked = showStatus;
    sDebug.checked = debug;
    sAudioDatagram.checked = audioDatagrams;
    sPackaging.value = packaging;
    sDynamicGroups.checked = dynamicGroups;
    sAnnexb.checked = annexbParam;
    sSelfDescribing.checked = selfDescribing;
    sTimescale.checked = locTimescale;
    sVoiceProcessing.checked = voiceProcessing;
    // Unless this tab chose otherwise, Advanced opens when anything in it is set.
    const advancedSet = videoCodec !== 'avc1.42001f' || audioCodecParam !== 'opus'
      || (Number.isFinite(bitrateParam) && bitrateParam > 0) || captureFps !== 60 || targetLatencyMs !== 200
      || keyframeSec !== null || keyframeFrames !== null || bitrateMode !== undefined || congestionControl !== undefined
      || catalogIntervalMs !== null || catalogDelivery !== 'both' || params.get('hash') !== null || dynamicGroups || audioDatagrams
      || selfDescribing || locTimescale || annexbParam || debug || showStatus || voiceProcessing || analyticsOn;
    if (advancedSet && rememberedOpen('g5-broadcast-settings:advanced') === null) sAdvanced.open = true;
    showApplicableFields();
  }

  /** Only the options the selected draft and packaging can use are offered. */
  const datagramsApply = () => Number(sVersion.value) >= 18 && sPackaging.value !== 'locmaf';
  const annexbApplies = () => sPackaging.value === 'loc' && sCodec.value.startsWith('avc');
  function showApplicableFields() {
    document.getElementById('s-annexb-row')!.hidden = !annexbApplies();
    document.getElementById('s-self-describing-row')!.hidden = sPackaging.value === 'locmaf';
    document.getElementById('s-timescale-row')!.hidden = sPackaging.value !== 'loc';
    document.getElementById('s-audio-datagram-row')!.hidden = !datagramsApply();
    document.getElementById('s-dynamic-groups-row')!.hidden = Number(sVersion.value) < 18;
  }
  sVersion.addEventListener('change', showApplicableFields);
  sPackaging.addEventListener('change', showApplicableFields);
  sCodec.addEventListener('change', showApplicableFields);

  /** The blank interval's value: the selected draft's default. */
  function showCatalogIntervalDefault() {
    sCatalogInterval.placeholder = String(catalogIntervalFor(Number(sVersion.value)));
  }
  sVersion.addEventListener('change', showCatalogIntervalDefault);

  sNsNew.addEventListener('click', () => {
    autoNamespace = mintNamespace();
    sNs.value = autoNamespace;
  });

  /** The settings the fields describe, `ns` included even when automatic. */
  function fieldsQuery(): URLSearchParams {
    const np = new URLSearchParams();
    const url = sUrl.value.trim();
    const ns = sNs.value.trim();
    if (url && url !== DEFAULT_RELAY) np.set('url', url);
    if (ns) np.set('ns', ns);
    if (sHash.value.trim()) np.set('hash', sHash.value.trim());
    if (sVersion.value && sVersion.value !== String(DEFAULT_DRAFT)) np.set('v', sVersion.value);
    if (sCc.value) np.set('congestionControl', sCc.value);
    if (sCodec.value !== 'avc1.42001f') np.set('codec', sCodec.value);
    if (sAudioCodec.value !== 'opus') np.set('audioCodec', sAudioCodec.value);
    if (sHeight.value !== '720') np.set('height', sHeight.value);
    if (sBitrate.value) np.set('bitrate', sBitrate.value);
    if (sKeyframe.value && Number(sKeyframe.value) !== DEFAULT_KEYFRAME_SEC) np.set('keyframeSec', sKeyframe.value);
    if (sBitrateMode.value) np.set('bitrateMode', sBitrateMode.value);
    if (sFps.value && sFps.value !== '60') np.set('fps', sFps.value);
    if (sTarget.value && sTarget.value !== '200') np.set('target', sTarget.value);
    if (sCatalogInterval.value) np.set('catalogInterval', sCatalogInterval.value);
    if (sCatalogDelivery.value !== 'both') np.set('catalogDelivery', sCatalogDelivery.value);
    if (sAnalytics.checked) np.set('analytics', '1');
    if (sStatus.checked) np.set('status', '1');
    if (sDebug.checked) np.set('debug', '1');
    if (sAudioDatagram.checked && datagramsApply()) np.set('audioDatagram', '1');
    if (sAnnexb.checked && annexbApplies()) np.set('annexb', '1');
    if (sSelfDescribing.checked && sPackaging.value !== 'locmaf') np.set('selfDescribing', '1');
    if (sTimescale.checked && sPackaging.value === 'loc') np.set('timescale', '1');
    if (sVoiceProcessing.checked) np.set('voiceProcessing', '1');
    if (sDynamicGroups.checked && Number(sVersion.value) >= 18) np.set('dynamicGroups', '1');
    if (sPackaging.value !== 'loc') np.set('packaging', sPackaging.value);
    return np;
  }

  /** Saves the fields and reloads, which starts a new broadcast. */
  function applySettings(): void {
    abortModalDiscovery();
    const np = fieldsQuery();
    const ns = np.get('ns');
    if (ns !== null && ns === autoNamespace) {
      np.delete('ns');
      storageSet(() => sessionStorage, AUTO_NAMESPACE_KEY, ns);
    }
    // The dialog showed URL overrides too, so they are saved and the URL drops
    // them; where storage is refused, the URL carries them instead. URL-only
    // settings stay.
    const qs = np.toString();
    // An empty string, not removal: this tab chose the defaults.
    const saved = storageSet(() => sessionStorage, SETTINGS_KEY, qs);
    const next = new URLSearchParams(saved ? '' : qs);
    const current = new URLSearchParams(window.location.search);
    for (const key of ['compat', 'minGroup', 'audioBitrate', 'audio', 'camera', 'msf', 'locmafVersion', 'analyticsCollector',
      'analyticsNs', 'analyticsTrack', 'analyticsInterval', 'analyticsSets', 'analyticsUserId', 'analyticsCountry',
      'analyticsRegion', 'audioFramesPerGroup']) {
      const value = current.get(key);
      if (value) next.set(key, value);
    }
    const query = next.toString();
    window.location.assign(window.location.pathname + (query ? '?' + query : ''));
  }

  /** The fields differ from what the popup opened with; any change needs a new broadcast. */
  const changed = (): boolean => fieldsQuery().toString() !== loadedQuery;
  const popup = attachSettingsPopup({
    button: settingsBtn,
    popup: settingsMenu,
    applyButton: applyBtn,
    cancelButton: document.getElementById('settings-cancel') as HTMLButtonElement,
    advanced: sAdvanced,
    storageKey: 'g5-broadcast-settings',
    pending: () => (changed() ? 'reload' : 'none'),
    reloadLabel: 'Apply · restarts broadcast',
    onOpen: () => {
      populateFields();
      loadedQuery = fieldsQuery().toString();
    },
    onApply: (forceReload) => {
      if (forceReload || changed()) applySettings();
      else popup.close();
    },
  });
  // Discovery for the relay field ends with the popup, however it closes.
  new MutationObserver(() => { if (settingsMenu.hidden) abortModalDiscovery(); })
    .observe(settingsMenu, { attributes: true, attributeFilter: ['hidden'] });
}

// ─── DOM ─────────────────────────────────────────────────────────────

const preview = document.getElementById('preview') as HTMLVideoElement;
const stateBadge = document.getElementById('state')!;
document.getElementById('status-overlay')!.hidden = !showStatus;
const statusStats = document.getElementById('status-stats')!;
const shareBtn = document.getElementById('share-btn') as HTMLButtonElement;
const shareBackdrop = document.getElementById('share-backdrop')!;
const shareUrlInput = document.getElementById('share-url') as HTMLInputElement;
const shareCopyBtn = document.getElementById('share-copy')!;
const shareCopied = document.getElementById('share-copied')!;
const shareOpenBtn = document.getElementById('share-open')!;
const shareCloseBtn = document.getElementById('share-close')!;
let currentViewerLink = '';
const diagGrid = document.getElementById('diag-grid')!;
const advGrid = document.getElementById('adv-grid')!;
const advPanel = document.getElementById('adv-panel') as HTMLDetailsElement;
const catMeta = document.getElementById('cat-meta')!;
const catSize = document.getElementById('cat-size')!;
const catTracks = document.getElementById('cat-tracks')!;
const catJson = document.getElementById('cat-json')!;
const catToggle = document.getElementById('cat-toggle') as HTMLButtonElement;
const catCopy = document.getElementById('cat-copy') as HTMLButtonElement;
const logCopy = document.getElementById('log-copy') as HTMLButtonElement;
const layoutEl = document.getElementById('layout')!;
const catalogShown = (): boolean => !layoutEl.classList.contains('cat-hidden');
const logPanelEl = document.getElementById('log-panel') as HTMLDetailsElement;
// Transport metrics and logs start collapsed; each keeps this tab's choice across reloads.
rememberOpen(advPanel, 'g5-broadcast-transport-open');
rememberOpen(logPanelEl, 'g5-broadcast-log-open');
const logPanel = new LogPanel(logPanelEl, document.getElementById('log')!);
logTo(logPanel);
const startCameraBtn = document.getElementById('start-camera') as HTMLButtonElement;
const cameraMenu = document.getElementById('camera-menu')!;
// Phone browsers cannot capture the screen.
const canCaptureScreen = !!navigator.mediaDevices?.getDisplayMedia;

// ─── Camera choice ───────────────────────────────────────────────────

const CAMERA_KEY = 'g5-broadcast.camera';
/** `front`, `back` or a device id, from `?camera=` else this tab's last pick; null = the browser's default. */
let cameraChoice: CameraChoice = params.get('camera') || storageGet(() => sessionStorage, CAMERA_KEY) || null;
/** Phones choose by facing; desktops by device. */
const facingChoice = window.matchMedia?.('(pointer: coarse)').matches ?? false;
/** [choice, label], the current choice first. */
let cameraOptions: [string, string][] = [];
/** Menu entries: each camera (one default entry before camera permission), then the screen. */
const sourceCount = (): number => Math.max(cameraOptions.length, 1) + (canCaptureScreen ? 1 : 0);

/** Rebuilds the camera list. Device labels and ids appear only after camera permission. */
async function refreshCameras(): Promise<void> {
  let options: [string, string][];
  if (facingChoice) {
    options = [['front', 'Front camera'], ['back', 'Back camera']];
  } else {
    let cameras: MediaDeviceInfo[] = [];
    try {
      cameras = (await navigator.mediaDevices.enumerateDevices())
        .filter((d) => d.kind === 'videoinput' && d.deviceId);
    } catch { /* no media devices: default only */ }
    options = cameras.map((d, i) => [d.deviceId, d.label || `Camera ${i + 1}`]);
  }
  const current = options.findIndex(([v]) => v === cameraChoice);
  if (current > 0) options.unshift(...options.splice(current, 1));
  cameraOptions = options;
  syncSourcePopup();
}

/** A pick replaces any `?camera=`, so a reload takes this tab's latest pick. */
function setCameraChoice(choice: string): void {
  cameraChoice = choice;
  const url = new URL(window.location.href);
  if (url.searchParams.has('camera')) {
    url.searchParams.delete('camera');
    window.history.replaceState(null, '', url);
  }
  params.delete('camera');
  storageSet(() => sessionStorage, CAMERA_KEY, choice);
  void refreshCameras();
}

/** A source entry; `checked` null for the screen, which is not a camera choice. */
function sourceItem(label: string, source: 'camera' | 'screen', checked: boolean | null,
  pick: () => void): HTMLButtonElement {
  const item = document.createElement('button');
  item.type = 'button';
  item.className = 'menu-item';
  item.dataset['source'] = source;
  item.setAttribute('role', checked === null ? 'menuitem' : 'menuitemradio');
  if (checked !== null) item.setAttribute('aria-checked', String(checked));
  item.textContent = label;
  item.addEventListener('click', () => {
    setCameraMenuOpen(false);
    pick();
    void startBroadcast(source);
    startCameraBtn.focus();
  });
  return item;
}

function setCameraMenuOpen(open: boolean): void {
  if (open) {
    const items = cameraOptions.length === 0
      ? [sourceItem('Camera', 'camera', true, () => {})]
      : cameraOptions.map(([value, label]) =>
        sourceItem(label, 'camera', value === cameraChoice, () => setCameraChoice(value)));
    if (canCaptureScreen) items.push(sourceItem('Screen', 'screen', null, () => {}));
    cameraMenu.replaceChildren(...items);
  }
  cameraMenu.hidden = !open;
  startCameraBtn.setAttribute('aria-expanded', String(open));
  if (open) (cameraMenu.firstElementChild as HTMLElement | null)?.focus();
}

document.addEventListener('click', (e) => {
  if (!cameraMenu.hidden && !cameraMenu.parentElement!.contains(e.target as Node)) setCameraMenuOpen(false);
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || cameraMenu.hidden) return;
  setCameraMenuOpen(false);
  startCameraBtn.focus();
});
navigator.mediaDevices?.addEventListener?.('devicechange', () => { void refreshCameras(); });
void refreshCameras();

// MoQ state. Everything a broadcast touches — capture, encoders, connection,
// media publisher, alias allocator, audio settings — is owned by the
// per-broadcast startup TRANSACTION (BroadcastAttempt) and its
// BroadcastSession. There are no mutable resource globals: stopping attempt
// A and starting attempt B lets A's late continuations clean up only A's
// own resources, never B's — and lifecycle callbacks are identity-guarded
// in the session, so a delayed old-session onClose/onSubscribe cannot stop
// or mutate a replacement.
let currentAttempt: BroadcastAttempt | null = null;

type BroadcastState = 'idle' | 'starting' | 'live' | 'error';
function setState(label: string, cls: BroadcastState): void {
  stateBadge.textContent = label;
  stateBadge.className = cls === 'idle' ? 'state-badge' : `state-badge ${cls}`;
}

// Publication state the 1 Hz strip reads. The publisher REFERENCE is held
// here, never its counters: a superseded attempt must not write into its
// replacement's UI, so resetBroadcastUi clears it.
let currentPublisher: MediaPublisher | null = null;
/** The bitrate the upload carries; kept across reconnects of one broadcast. */
let uploadBitrate: UploadBitrate | null = null;
let currentConnection: MoqtConnection | null = null;
/** The current session's `.session/analytics`, on draft 18 and later. */
let currentSessionTrack: SessionAnalytics | null = null;
/** What the broadcaster asks the relay for on every session: its session and transport figures, for the charts and the panel. */
const SERVER_REQUEST: Pick<ReportRequest, 'metricSets' | 'intervalMs'> = { metricSets: ['session', 'transport'], intervalMs: 2000 };
/** Each track's unclosed send streams, from their own stats; null when the browser does not offer them. */
let uploadStreams: Record<'video' | 'audio', SendStreamTotals | null> = { video: null, audio: null };

let currentTransport: { close(): void } | null = null;
let currentSession: BroadcastSession | null = null;
/** The PUBLISH_NAMESPACE awaiting or holding the relay's reply, and its badge. */
let nsRequestId: string | null = null;
/** Set while a namespace is published: try again after a refusal that allows it. */
let retryRefusedNamespace: ((delayMs: number, why: string) => void) | null = null;
/** Set while a namespace is published: the relay sent a GOAWAY on its PUBLISH_NAMESPACE. */
let namespaceGoaway: ((notice: GoawayNotice, from: MoqtConnection) => void) | null = null;
/** The announcement a re-announce replaces, withdrawn once the new one is accepted. */
let withdrawReplaced: (() => void) | null = null;
/** A move waiting for the relay it moves to to accept the namespace; settled with the refusal, if any. */
let nsAcceptance: { readonly rid: string; readonly settle: (refusal?: Error) => void } | null = null;
/** Longest a move waits for that acceptance before it fails and the old session stays. */
const MOVE_ACCEPT_MS = 5_000;
let nsBadgeState: { tone: BadgeTone; detail: string } = { tone: 'idle', detail: 'PUBLISH_NAMESPACE not sent' };
/** The MoQT session itself: SETUP, established, or closed. */
let setupBadgeState: { tone: BadgeTone; detail: string } = { tone: 'idle', detail: 'No session' };
let liveSinceMs: number | null = null;

/** Copy to the clipboard, confirming in the button itself. */
function wireCopy(btn: HTMLButtonElement, text: () => string): void {
  btn.addEventListener('click', async () => {
    const was = btn.textContent;
    try {
      await navigator.clipboard.writeText(text());
      btn.textContent = 'copied';
    } catch {
      btn.textContent = 'failed';
    }
    setTimeout(() => { btn.textContent = was; }, 1200);
  });
}

// ─── Published catalog ───────────────────────────────────────────────

/** Audio, then video, then anything else in the order it arrived. */
const trackRank = (name: unknown): number =>
  name === 'audio' ? 0 : name === 'video' ? 1 : 2;

/** CMSF when any track is CMAF or LOCMAF, else MSF, with the catalog's version. */
const catalogLabel = (packagings: unknown[], version: unknown): string => {
  const format = packagings.some((p) => p === 'cmaf' || p === 'locmaf') ? 'CMSF' : 'MSF';
  const v = String(version ?? '?');
  return `${format} ${v.startsWith('draft-') ? v : `v${v}`}`;
};

/** The catalog last given to the panel, drawn when the catalog is shown. */
let panelCatalog: BroadcastCatalogParams | null = null;

/** Render the catalog from the SAME builder the catalog track publishes, so
 *  the panel cannot drift from the bytes on the wire. Only while the catalog is shown. */
function renderCatalogPanel(params: BroadcastCatalogParams): void {
  panelCatalog = params;
  if (!catalogShown()) return;
  const bytes = buildCatalogPayload(params);
  const text = new TextDecoder().decode(bytes);
  let tracks: Array<Record<string, unknown>> = [];
  let version: unknown;
  try {
    const doc = JSON.parse(text) as
      { tracks?: Array<Record<string, unknown>>; version?: unknown };
    tracks = doc.tracks ?? [];
    version = doc.version;
    catJson.textContent = JSON.stringify(orderCatalogForDisplay(doc), null, 2);
  } catch {
    catJson.textContent = text;
  }
  // Same header as the player's catalog panel.
  catMeta.textContent = catalogLabel(tracks.map((t) => t['packaging']), version);
  catSize.textContent = ` · ${bytes.byteLength}B`;
  // Display order only; the published catalog keeps its own.
  const ordered = [...tracks].sort(
    (a, b) => trackRank(a['name']) - trackRank(b['name']));
  catTracks.replaceChildren(...ordered.map((t) => {
    const row = document.createElement('div');
    const role = t['name'] === 'video' ? ' video' : t['name'] === 'audio' ? ' audio' : '';
    row.className = `cat-track${role}`;
    // 24000/1001 arrives as 23.976043701171875; three places is the most that
    // distinguishes real rates.
    const fps = Number(Number(t['framerate']).toFixed(3));
    const detail = t['name'] === 'audio'
      ? `${t['codec']} · ${t['samplerate']}Hz · ${t['channelConfig']}ch · ${Math.round(Number(t['bitrate']) / 1000)}kbps`
        + (audioOnDatagrams ? ' · datagrams' : '')
      : `${t['codec']} · ${t['width']}×${t['height']} · ${fps}fps · ${Math.round(Number(t['bitrate']) / 1000)}kbps`;
    row.innerHTML = `<span class="nm">${String(t['name'])}:</span>`
      + `<span class="dt">${detail}</span>`
      + `<span class="badge idle" data-track="${String(t['name'])}">FWD --</span>`;
    return row;
  }));
}

const nsBadge = document.getElementById('ns-badge')!;
const setupBadge = document.getElementById('setup-badge')!;
const catBadge = document.getElementById('cat-badge')!;

/** A track's subscription as the relay drives it. NOT a viewer count: the
 *  relay subscribes once per track and fans out downstream on its own. */
function trackBadge(el: HTMLElement, status: TrackStatus | null): void {
  if (status === null || status.state === 'none') {
    setBadge(el, 'FWD --', 'idle', status?.ended ? `No subscription · ${status.ended}` : 'No subscription');
    return;
  }
  const sub = `SUBSCRIBE reqId=${status.requestId} · alias=${status.alias}`;
  if (status.fault) setBadge(el, 'ERR', 'bad', `${sub} · accepted, but the track is not being produced`);
  else if (status.forward) setBadge(el, 'FWD 1', 'ok', `${sub} · Forward State 1`);
  else setBadge(el, 'FWD 0', 'wait', `${sub} · Forward State 0: the relay paused forwarding`);
}

function renderStatusBadges(): void {
  if (!catalogShown()) return;
  setBadge(setupBadge, 'SETUP', setupBadgeState.tone, setupBadgeState.detail);
  setBadge(nsBadge, 'PUB_NS', nsBadgeState.tone, nsBadgeState.detail);
  trackBadge(catBadge, currentSession?.trackStatus('catalog') ?? null);
  for (const el of catTracks.querySelectorAll<HTMLElement>('.badge[data-track]')) {
    const track = el.dataset['track'];
    if (track === 'video' || track === 'audio') trackBadge(el, currentSession?.trackStatus(track) ?? null);
  }
}

// ─── Metrics strip ───────────────────────────────────────────────────

/** Metrics-row hover text. */
const CELL_TIPS: Record<string, string> = {
  'bitrate a/v': 'Sent kbps, audio/video. Small: the video target while the upload is slow.',
  'fps enc': 'Video frames encoded per second.',
  'target': 'Target latency in the catalog.',
  'objects a/v': 'Objects sent, audio/video.',
  'keyframes': 'Keyframes sent, one per group. Small: made on a new-group request.',
  'queue a/v': 'Chunks waiting to send, audio/video. Small: queue limit.',
  'unsent a/v': 'Bytes written to the streams that the browser has not sent yet, audio/video: the upload backlog.',
  'in flight a/v': 'Bytes sent and not yet acknowledged by the relay, audio/video.',
  'uptime': 'Time since going live.',
  'protocol': 'The MoQT version agreed for this session.',
  'congestion': 'Congestion control: as requested, and as the browser applied it.',
  'streams opened': 'Streams this session opened or accepted.',
  'datagrams out': 'Datagrams this session sent.',
  'session': 'The session\'s state, as the relay reports it.',
  'rtt smoothed': 'Round-trip time, smoothed, as the relay measures it.',
  'rtt min': 'Lowest round-trip time the relay has measured.',
  'rtt latest': 'The relay\'s latest round-trip sample.',
  'rtt var': 'Round-trip variation, as the relay measures it.',
  'bytes rx': 'Bytes the relay received from this broadcaster on this session.',
  'rx rate': 'The rate the relay received this broadcaster\'s upload at, between its last two reports.',
};

function cell(label: string, value: string, cls = ''): string {
  const tip = CELL_TIPS[label];
  return `<div class="cell"${tip ? ` title="${tip}"` : ''}>${label}<b${cls ? ` class="${cls}"` : ''}>${value}</b></div>`;
}
const u = (s: string): string => `<span class="u">${s}</span>`;

let lastSample = { t: 0, frames: 0, chunks: 0, vBytes: 0, aBytes: 0 };
let fpsEnc = 0, vKbps = 0, aKbps = 0;

/** When frames went into the encoder, by capture stamp. */
const encodeStartMs = new Map<number, number>();
let encodeMsTotal = 0, encodeMsCount = 0, statusStatsAtMs = 0;
/** Encode time (ms), frames and keyframes out of the encoder since the page loaded; each session reports its own share. */
let encodeMsCumulative = 0, encodedFrames = 0, encodedKeyframes = 0;
/** Encode times since the last chart sample, ms. */
const encodeSince = { sum: 0, count: 0, max: 0 };
/** One video frame's time at the capture rate, ms: the encode chart's budget line. */
let frameBudgetMs = 0;
/** The audio bitrate while audio is encoded, for the upload chart's target. */
let audioTargetBps = 0;

function noteEncodeStart(stampUs: number): void {
  // Frames the encoder drops never come back: the oldest start goes first.
  if (encodeStartMs.size >= 256) encodeStartMs.delete(encodeStartMs.keys().next().value!);
  encodeStartMs.set(stampUs, performance.now());
}

function noteEncodeEnd(stampUs: number): void {
  const startMs = encodeStartMs.get(stampUs);
  if (startMs === undefined) return;
  encodeStartMs.delete(stampUs);
  const spentMs = performance.now() - startMs;
  encodeMsTotal += spentMs;
  encodeMsCumulative += spentMs;
  encodeMsCount++;
  encodeSince.sum += spentMs;
  encodeSince.count++;
  if (spentMs > encodeSince.max) encodeSince.max = spentMs;
}

/** Overlay figures the metrics strip does not show. */
function renderStatusStats(): void {
  if (!showStatus) return;
  const nowMs = performance.now();
  const elapsedSec = statusStatsAtMs > 0 ? (nowMs - statusStatsAtMs) / 1000 : 0;
  if (!currentPublisher) {
    statusStats.textContent = '';
    statusStatsAtMs = 0;
    return;
  }
  statusStatsAtMs = nowMs;
  statusStats.textContent = [
    ...(preview.videoHeight ? [`${preview.videoHeight}p`] : []),
    // Counted at the encoder, so it reads true before anyone subscribes.
    ...(elapsedSec > 0 ? [`${(encodeMsCount / elapsedSec).toFixed(0)} fps`] : []),
    ...(encodeMsCount > 0 ? [`encode ${(encodeMsTotal / encodeMsCount).toFixed(0)} ms`] : []),
  ].join(' · ');
  encodeMsTotal = 0;
  encodeMsCount = 0;
}

/** The video target while it is below the chosen bitrate. */
const loweredTarget = (): string => (uploadBitrate && uploadBitrate.currentBps < uploadBitrate.chosenBps
  ? ` · target ${Math.round(uploadBitrate.currentBps / 1000)}` : '');

function renderMetrics(): void {
  const p = currentPublisher;
  const now = performance.now();
  if (p) {
    const dt = (now - lastSample.t) / 1000;
    if (lastSample.t > 0 && dt >= 0.5) {
      fpsEnc = (p.frameCount - lastSample.frames) / dt;
      vKbps = ((p.videoByteCount - lastSample.vBytes) * 8) / dt / 1000;
      aKbps = ((p.audioByteCount - lastSample.aBytes) * 8) / dt / 1000;
    }
    if (lastSample.t === 0 || dt >= 0.5) {
      lastSample = {
        t: now, frames: p.frameCount, chunks: p.audioChunkCount,
        vBytes: p.videoByteCount, aBytes: p.audioByteCount,
      };
    }
  }
  renderDiagGrid();
  renderStatusBadges();
}

/** The Broadcast grid, while transport metrics is open. */
function renderDiagGrid(): void {
  if (!advPanel.open) return;
  const p = currentPublisher;
  const upS = liveSinceMs === null ? 0 : Math.floor((Date.now() - liveSinceMs) / 1000);
  const up = `${Math.floor(upS / 60)}:${String(upS % 60).padStart(2, '0')}`;
  const q = p?.queueLimits ?? { video: 0, audio: 0 };
  const qv = p?.videoQueueDepth ?? 0, qa = p?.audioQueueDepth ?? 0;
  const backlog = qv > q.video / 2 || qa > q.audio / 2;
  const kb = (s: SendStreamTotals | null, of: (s: SendStreamTotals) => number) => (s ? (of(s) / 1024).toFixed(0) : '—');
  const streamsKnown = uploadStreams.video !== null || uploadStreams.audio !== null;
  const unsent = (s: SendStreamTotals) => s.bytesWritten - s.bytesSent;
  const inFlight = (s: SendStreamTotals) => s.bytesSent - s.bytesAcknowledged;

  // Measurements only; relay, namespace and draft are on the title line.
  diagGrid.innerHTML = [
    cell('bitrate a/v', p ? `${aKbps.toFixed(0)}/${vKbps.toFixed(0)}${u(`kbps${loweredTarget()}`)}` : '—', p ? 'num' : 'idle'),
    cell('fps enc', p ? fpsEnc.toFixed(0) : '—', p ? 'num' : 'idle'),
    // A setting published in the catalog, so it reads the same live or idle.
    cell('target', `${targetLatencyMs}${u('ms')}`, 'num'),
    cell('objects a/v', p ? `${p.audioChunkCount}/${p.frameCount}` : '—', p ? 'num' : 'idle'),
    cell('keyframes', p ? `${p.keyframeCount}${videoDynamicGroups ? u(`${p.newGroupRequestCount} req`) : ''}` : '—',
      p ? 'num' : 'idle'),
    // Frames waiting for the wire, against the depth where shedding starts.
    cell('queue a/v', p ? `${qa}/${qv}${u(`max ${q.audio}/${q.video}`)}` : '—',
      backlog ? 'fault' : p ? 'num' : 'idle'),
    ...(streamsKnown ? [
      cell('unsent a/v', `${kb(uploadStreams.audio, unsent)}/${kb(uploadStreams.video, unsent)}${u('KB')}`, 'num'),
      cell('in flight a/v', `${kb(uploadStreams.audio, inFlight)}/${kb(uploadStreams.video, inFlight)}${u('KB')}`, 'num'),
    ] : []),
    cell('uptime', up, liveSinceMs === null ? 'idle' : 'num'),
  ].join('');
}

/** Text from a peer, safe inside the panel's markup. */
const esc = (text: unknown): string => String(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
/** Browser or relay: a heading of facts over its own cells. */
interface MetricGroup { head: string; cells: string[] }
/** A fact in a group heading. */
const fact = (v: string, tip?: string): string => `<b${tip ? ` title="${esc(tip)}"` : ''}>${v}</b>`;
/** The groups in one grid: on one line each heading spans its own cells (see fitRow). */
function metricsRow(groups: MetricGroup[]): string {
  let col = 1;
  const html = groups.map((g, i) => {
    const start = col;
    col += Math.max(1, g.cells.length);
    return `<div class="sec" style="--span:${col - start}">${g.head}</div>` + g.cells.map((c, j) =>
      (i > 0 && j === 0 ? c.replace('class="cell"', `class="cell row-start" style="--start:${start}"`) : c)).join('');
  }).join('');
  advGrid.style.setProperty('--cols', String(col - 1));
  return html;
}
/** One line while it fits the panel, aligned columns otherwise. */
function fitRow(): void {
  advGrid.classList.add('one-line');
  if (advGrid.scrollWidth > advGrid.clientWidth + 1) advGrid.classList.remove('one-line');
}
addEventListener('resize', () => { if (advPanel.open) fitRow(); });
/** A figure with its unit, n/a when absent. */
const fig = (label: string, v: number | undefined, digits: number, unit: string, scale = 1): string =>
  (v !== undefined ? cell(label, `${(v / scale).toFixed(digits)}${u(unit)}`, 'num') : cell(label, 'n/a', 'idle'));
/** The relay's last bytesReceived for this session and its timestamp, for the upload rate it saw. */
let relayRx: { id: string; timestamp: number; bytes: number; rateBps?: number } | null = null;

const num = (set: MetricSet | undefined, k: string): number | undefined =>
  (typeof set?.[k] === 'number' ? set[k] as number : undefined);
/** The session and transport sets of the relay's latest report on this session. */
function relaySets(): { session?: MetricSet; transport?: MetricSet } {
  const report = currentSessionTrack?.serverReport;
  if (!report) return {};
  const session = report.sets.find((x) => x.type === 'session');
  const transport = report.sets.find((x) => x.type === 'transport' && x.id === session?.['transportId'])
    ?? report.sets.find((x) => x.type === 'transport');
  return { ...(session ? { session } : {}), ...(transport ? { transport } : {}) };
}

/** The relay's round trip (ms) and the rate it received the upload at (bps), updated from each new transport set. */
function sampleRelay(): { rttMs?: number; rxBps?: number } {
  const { transport } = relaySets();
  if (!transport) return {};
  const bytes = num(transport, 'bytesReceived');
  if (bytes !== undefined && (relayRx?.id !== transport.id || relayRx.timestamp !== transport.timestamp)) {
    // Only between reports close together: none may have come for a while.
    const prev = relayRx?.id === transport.id && transport.timestamp - relayRx.timestamp <= 10_000 ? relayRx : null;
    const rateBps = prev && transport.timestamp > prev.timestamp && bytes >= prev.bytes
      ? ((bytes - prev.bytes) * 8 * 1000) / (transport.timestamp - prev.timestamp) : undefined;
    relayRx = { id: transport.id, timestamp: transport.timestamp, bytes, ...(rateBps !== undefined ? { rateBps } : {}) };
  }
  const rtt = num(transport, 'smoothedRtt');
  const rx = relayRx?.id === transport.id ? relayRx.rateBps : undefined;
  return { ...(rtt !== undefined ? { rttMs: rtt * 1000 } : {}), ...(rx !== undefined ? { rxBps: rx } : {}) };
}

/** The relay's report on this session: what it measures of the upload. Smoothed RTT is on the relay rtt chart. */
function relayGroup(): MetricGroup | null {
  const report = currentSessionTrack?.serverReport;
  if (!report) return null;
  const { session, transport } = relaySets();
  const ageS = Math.max(0, (Date.now() - report.receivedAt) / 1000);
  const head = [
    report.reporter['relay'] === true || report.reporter['role'] === 'relay' ? 'Relay' : 'Server',
    ...(session?.['state'] !== undefined ? [fact(esc(session['state']), CELL_TIPS['session'])] : []),
    `${ageS < 10 ? ageS.toFixed(1) : Math.round(ageS)} s ago`,
  ].join(' · ');
  return {
    head,
    cells: transport ? [
      fig('rtt min', num(transport, 'minRtt'), 1, 'ms', 1e-3),
      fig('rtt latest', num(transport, 'latestRtt'), 1, 'ms', 1e-3),
      fig('rtt var', num(transport, 'rttVar'), 1, 'ms', 1e-3),
      fig('bytes rx', num(transport, 'bytesReceived'), 1, 'MB', 1e6),
      fig('rx rate', relayRx?.id === transport.id ? relayRx.rateBps : undefined, 2, 'Mbps', 1e6),
    ] : [],
  };
}

const rawPanes = mountSessionTrackPanes(advPanel, 'this broadcaster', () => renderRaw());
function renderRaw(): void {
  if (!advPanel.open || !rawPanes.open) return;
  const report = currentSessionTrack?.serverReport;
  rawPanes.render(currentSessionTrack?.latestGroups,
    report?.reporter['relay'] === true || report?.reporter['role'] === 'relay' ? 'relay' : 'server');
}

/** Transport Metrics: the browser's own figures, then the relay's on this session. */
async function renderTransport(): Promise<void> {
  if (!advPanel.open) return;
  const conn = currentConnection;
  const stats = conn ? await conn.getTransportStats() : null;
  if (!advPanel.open) return;
  const head = ['Browser'];
  const browser: string[] = [];
  if (conn) {
    head.push(fact(`moqt-${conn.draftVersion}`, CELL_TIPS['protocol']));
    const asked = congestionControl ?? 'default';
    const applied = conn.transportInfo?.congestionControl;
    head.push(`cc ${fact(`${asked}${applied && applied !== asked ? ` → ${applied}` : ''}`, CELL_TIPS['congestion'])}`);
    const counts = conn.transportCounts;
    browser.push(cell('streams opened', String(counts.streamsOpened), 'num'), cell('datagrams out', String(counts.datagramsSent), 'num'));
  } else {
    head.push('not connected');
  }
  if (stats && Object.keys(stats).length > 0) {
    const pick = (k: string): number | undefined => stats[k];
    browser.push(
      fig('rtt smoothed', pick('smoothedRtt'), 1, 'ms'),
      fig('rtt min', pick('minRtt'), 1, 'ms'),
      fig('bytes sent', pick('bytesSent'), 1, 'MB', 1e6),
      fig('est send rate', pick('estimatedSendRate'), 2, 'Mbps', 1e6),
      cell('packets lost', String(pick('packetsLost') ?? 0), Number(pick('packetsLost') ?? 0) > 0 ? 'fault' : ''),
    );
  }
  const relay = relayGroup();
  advGrid.innerHTML = metricsRow([{ head: head.join(' · '), cells: browser }, ...(relay ? [relay] : [])]);
  fitRow();
  renderRaw();
}

advPanel.addEventListener('toggle', () => {
  renderDiagGrid();
  renderCharts();
  void renderTransport();
});

/** Read each track's send stream stats, for the metrics strip and the reports. */
async function pollUploadStreams(): Promise<void> {
  const p = currentPublisher;
  const conn = currentConnection;
  if (!p || !conn) {
    uploadStreams = { video: null, audio: null };
    return;
  }
  const [video, audio] = await Promise.all([
    conn.getSendStreamStats(p.sendingStreamIds('video')),
    conn.getSendStreamStats(p.sendingStreamIds('audio')),
  ]);
  uploadStreams = { video, audio };
}

// ── Charts under the metrics strip, sampled each second ──
const CHART_SPAN_MS = 60_000;
const CHART = {
  grid: '#667', mark: 'rgba(204, 68, 68, 0.55)', sent: '#4d4', relay: '#b8c2d0',
  audio: '#6cf', video: '#a98cf0', avg: '#d9c25c', max: '#e07a7a',
};
/** Sent, received at the relay, and the encoder's target, kbps. */
const uploadChart = new SparkSeries(3, CHART_SPAN_MS);
/** Unsent bytes, audio and video, KB; marks where frames were dropped. */
const backlogChart = new SparkSeries(2, CHART_SPAN_MS);
/** Encode time per frame, average and max over each second, ms. */
const encodeChart = new SparkSeries(2, CHART_SPAN_MS);
const rttChart = new SparkSeries(1, CHART_SPAN_MS);
let droppedSeen = 0;

function sampleCharts(): void {
  const relay = sampleRelay();
  const p = currentPublisher;
  const now = performance.now();
  const since = { ...encodeSince };
  Object.assign(encodeSince, { sum: 0, count: 0, max: 0 });
  if (!p) return;
  const videoTargetBps = uploadBitrate?.currentBps ?? videoBitrate;
  uploadChart.push(now, aKbps + vKbps, relay.rxBps !== undefined ? relay.rxBps / 1000 : Number.NaN, (videoTargetBps + audioTargetBps) / 1000);
  const unsentKb = (s: SendStreamTotals | null) => (s ? (s.bytesWritten - s.bytesSent) / 1024 : Number.NaN);
  backlogChart.push(now, unsentKb(uploadStreams.audio), unsentKb(uploadStreams.video));
  const dropped = p.videoDropCount + p.audioDropCount;
  if (dropped > droppedSeen) backlogChart.mark(now);
  droppedSeen = dropped;
  encodeChart.push(now, since.count ? since.sum / since.count : Number.NaN, since.count ? since.max : Number.NaN);
  rttChart.push(now, relay.rttMs ?? Number.NaN);
}

const chartCanvas = (id: string) => document.getElementById(id) as HTMLCanvasElement;
const chartLabel = (id: string, html: string) => { document.getElementById(id)!.innerHTML = html; };
const fixed = (v: number | undefined, digits: number, scale = 1) => (v === undefined ? '—' : (v / scale).toFixed(digits));

/** The Broadcast charts, while transport metrics is open. */
function renderCharts(): void {
  if (!advPanel.open) return;
  const now = performance.now();
  const opts = { grid: CHART.grid, mark: CHART.mark };
  chartLabel('ch-up-label', `upload: <b>${fixed(uploadChart.last(0), 2, 1000)}</b> · relay <b class="r">${fixed(uploadChart.last(1), 2, 1000)}</b>`
    + ` · target ${fixed(uploadChart.last(2), 2, 1000)} Mbps`);
  drawSparkline(chartCanvas('ch-up'), uploadChart, now,
    [{ index: 2, color: CHART.grid, dashed: true }, { index: 1, color: CHART.relay }, { index: 0, color: CHART.sent }], opts);
  const p = currentPublisher;
  const dropped = p ? p.videoDropCount + p.audioDropCount : 0;
  chartLabel('ch-backlog-label', `backlog: a:<b class="a">${fixed(backlogChart.last(0), 0)}</b>/v:<b class="v">${fixed(backlogChart.last(1), 0)}</b> KB`
    + (dropped > 0 ? ` · dropped <b class="warn">${dropped}</b>` : ''));
  drawSparkline(chartCanvas('ch-backlog'), backlogChart, now,
    [{ index: 0, color: CHART.audio }, { index: 1, color: CHART.video }], { ...opts, floor: 4 });
  chartLabel('ch-enc-label', `encode: avg <b class="avg">${fixed(encodeChart.last(0), 1)}</b> · max <b class="max">${fixed(encodeChart.last(1), 0)}</b> ms`);
  drawSparkline(chartCanvas('ch-enc'), encodeChart, now,
    [{ index: 0, color: CHART.avg }, { index: 1, color: CHART.max }], { ...opts, refLine: frameBudgetMs });
  const served = currentSessionTrack?.serverReport != null;
  chartLabel('ch-rtt-label', served ? `relay rtt: <b>${fixed(rttChart.last(0), 0)}</b> ms` : 'relay rtt: <b class="na">n/a</b>');
  drawSparkline(chartCanvas('ch-rtt'), rttChart, now, [{ index: 0, color: CHART.sent }], { ...opts, floor: 20 });
}

setInterval(() => {
  void pollUploadStreams();
  renderMetrics();
  sampleCharts();
  renderCharts();
  renderStatusStats();
  void renderTransport();
  logSnapshot();
}, 1000);
renderMetrics();

function setText(id: string, value: string): void {
  const el = document.getElementById(id);
  if (el) el.textContent = value;
}

/** `?debug=1`: one line per second while publishing, so an overnight soak
 *  leaves a copyable time series rather than only a final reading. */
function logSnapshot(): void {
  if (!debug) return;
  const p = currentPublisher;
  if (!p || liveSinceMs === null) return;
  const q = p.queueLimits;
  log(`[ingest] fps=${fpsEnc.toFixed(0)} v=${vKbps.toFixed(0)}kbps a=${aKbps.toFixed(0)}kbps `
    + `obj=${p.frameCount}/${p.audioChunkCount} kf=${p.keyframeCount} `
    + `queue=${p.videoQueueDepth}/${p.audioQueueDepth} of ${q.video}/${q.audio}`
    + (p.pausedTracks.length ? ` paused=[${p.pausedTracks.join(',')}]` : '')
    + (p.endedTracks.length ? ` ended=[${p.endedTracks.join(',')}]` : ''));
}

// The log is the durable record of what a soak ran with: echo the whole
// configuration before anything starts.
initBuildInfo(log);
log(`Namespace: ${namespace}${namedNamespace === null ? ' (this tab)' : ''}`);
log(`Settings: ${params.toString() || 'defaults'}`);
if (compatParam.unknown.length) log(`Ignoring unknown compat: ${compatParam.unknown.join(', ')}`);
log(`Relay: ${params.get('url') ?? `${DEFAULT_RELAY} (default)`}`);
setText('conn-relay', params.get('url') ?? DEFAULT_RELAY);
setText('conn-ns', namespace);
for (const id of ['conn-relay', 'conn-ns']) {
  const el = document.getElementById(id);
  if (el) copyOnClick(el);
}
setText('conn-draft', String(broadcastDraft));
log(`Draft: ${broadcastDraft} · codec ${videoCodec} + ${AUDIO_CODECS[audioCodecParam]} · ${videoBitrate / 1000}kbps · `
  + `keyframe every ${describeKeyframes()} · target ${targetLatencyMs}ms`);

// ─── Catalog panel controls ──────────────────────────────────────────

const setCatalogHidden = (hidden: boolean): void => {
  layoutEl.classList.toggle('cat-hidden', hidden);
  catToggle.setAttribute('aria-pressed', String(!hidden));
  catToggle.title = hidden ? 'Show the catalog' : 'Hide the catalog';
  if (hidden) return;
  if (panelCatalog) renderCatalogPanel(panelCatalog);
  renderStatusBadges();
};
// Hidden unless shown in this tab.
setCatalogHidden(rememberedOpen('g5-broadcast-catalog-open') !== true);
catToggle.addEventListener('click', () => {
  const hidden = !layoutEl.classList.contains('cat-hidden');
  setCatalogHidden(hidden);
  storeOpen('g5-broadcast-catalog-open', !hidden);
});
wireCopy(catCopy, () => catJson.textContent ?? '');
wireCopy(logCopy, () => logPanel.text());
// The copy button rides the log's summary without toggling it.
logCopy.addEventListener('click', (e) => e.preventDefault());

// ─── Share modal ─────────────────────────────────────────────────────

shareBtn.addEventListener('click', () => {
  shareUrlInput.value = currentViewerLink;
  shareCopied.hidden = true;
  shareBackdrop.classList.add('visible');
  shareUrlInput.select();
});

shareCopyBtn.addEventListener('click', () => {
  navigator.clipboard.writeText(currentViewerLink).then(() => {
    shareCopied.hidden = false;
    setTimeout(() => { shareCopied.hidden = true; }, 2000);
  });
});

shareOpenBtn.addEventListener('click', (e) => {
  if (e.ctrlKey || e.metaKey || e.shiftKey) {
    // A separate window at this window's size, opened on the next task: inside
    // the click, Chrome applies the held modifier instead (Ctrl = background
    // tab). A popup carries less chrome than a tabbed window, so the outer size
    // is matched after opening.
    const features = `popup,width=${window.innerWidth},height=${window.innerHeight}`;
    setTimeout(() => {
      const win = window.open(currentViewerLink, '_blank', features);
      win?.resizeTo(window.outerWidth, window.outerHeight);
    }, 0);
  } else {
    window.open(currentViewerLink, '_blank');
  }
  shareBackdrop.classList.remove('visible');
});
shareCloseBtn.addEventListener('click', () => shareBackdrop.classList.remove('visible'));
shareBackdrop.addEventListener('click', (e) => {
  if (e.target === shareBackdrop) shareBackdrop.classList.remove('visible');
});

// ─── Reference clock ─────────────────────────────────────────────────
// Capture times go out on the relay site's clock (/time; ?clockUrl= overrides),
// the reference g5-player corrects its own clock to.

const clockUrl = new URLSearchParams(location.search).get('clockUrl') ?? new URL('/time', location.href).href;
/** Longest a broadcast start waits for the first clock answer. */
const CLOCK_WAIT_MS = 2_000;
let clockMissingLogged = false;
const referenceClock = new ClockReference(clockUrl, {
  onAdopt: (o) => log(`Clock: ${describeClockOffset(o, clockUrl)}; capture times corrected`),
  onFail: () => {
    if (clockMissingLogged || referenceClock.offset !== null) return;
    clockMissingLogged = true;
    log(`Clock: no reference at ${clockUrl}; capture times use this machine's clock`);
  },
});
const statusClock = document.getElementById('status-clock')!;
const paintStatusClock = (): void => {
  statusClock.textContent = referenceClock.offset !== null
    ? new Date(referenceClock.nowMs()).toISOString().slice(11, 23) : '';
  // About 30 updates a second; the timer requests no frames between them.
  setTimeout(() => requestAnimationFrame(paintStatusClock), 26);
};
if (showStatus) requestAnimationFrame(paintStatusClock);
void referenceClock.calibrate();
setInterval(() => { void referenceClock.calibrate(); }, 300_000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) void referenceClock.calibrate(); });

/** Publisher clocks on the reference clock; a later offset change eases in
 *  through the publisher's wall-clock follow. */
function referenceStampClocks(): Pick<MediaPublisherOptions, 'wallClockUs' | 'timeOriginUs' | 'monotonicNowUs'> {
  return {
    wallClockUs: () => referenceClock.nowMs() * 1000,
    timeOriginUs: () => (performance.timeOrigin + (referenceClock.offset?.offsetMs ?? 0)) * 1000,
    monotonicNowUs: () => (performance.timeOrigin + performance.now()) * 1000,
  };
}

// ─── Start ───────────────────────────────────────────────────────────

// Live, the button stops the broadcast; a click while it stops does nothing.
startCameraBtn.addEventListener('click', () => {
  if (startCameraBtn.classList.contains('live')) {
    if (currentAttempt !== null) void stopBroadcast();
  } else if (sourceCount() < 2) void startBroadcast('camera');
  else setCameraMenuOpen(cameraMenu.hidden);
});

/** Longest Stop waits for the namespace withdrawal before closing the session. */
const NS_WITHDRAW_MS = 500;

// A page closing or reloading mid-broadcast cannot await the shutdown: start the
// withdrawal and close the session now, so a reload reusing ?ns= finds no stale
// registration at the relay.
window.addEventListener('pagehide', (e) => {
  if (e.persisted) return;
  if (currentConnection && nsRequestId !== null) {
    void currentConnection.publishNamespaceDone(BigInt(nsRequestId)).catch(() => {});
  }
  try { currentTransport?.close(); } catch { /* already closed */ }
});

/** Backoff between reconnects after the session closes under a broadcast:
 *  the first is immediate, later ones back off until a session stays up. */
const RECONNECT_DELAYS_MS = [0, 1_000, 2_000, 4_000, 8_000, 15_000];
/** Attempts before giving up: about ten minutes at the longest delay. */
const RECONNECT_MAX_ATTEMPTS = 40;
/** A session up this long resets the backoff. */
const RECONNECT_STABLE_MS = 30_000;
/** After a session whose GOAWAY named no other relay closes, that relay is tried this often... */
const RESTART_RETRY_MS = 500;
/** ...for this long, outside the attempt limit. */
const RESTART_RETRY_WINDOW_MS = 10_000;

async function startBroadcast(source: 'camera' | 'screen'): Promise<void> {
  claimNamespace();
  setBroadcasting(true);
  setState('connecting', 'starting');

  // Attempt-local state threaded between steps (never module globals).
  let capture: MediaCapture | null = null;
  let videoEncoder: WebCodecsVideoEncoder | null = null;
  let audioEncoder: WebCodecsAudioEncoder | null = null;
  let connection: MoqtConnection | null = null;
  let resolvedRelayUrl = '';   // set by openSession; feeds the viewer link
  let negotiatedDraft: 14 | 16 | 18 | 22 = broadcastDraft;  // replaced by the agreed value at connect
  let audio: { sampleRate: number; channels: number } | undefined;
  let width = 1280;
  let height = 720;
  let fps = 30;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectCount = 0;
  /** Tries made: they alternate between the relay moved to and the page's own. */
  let reconnectTries = 0;
  /** The session whose GOAWAY named no other relay: that relay is restarting. */
  let restartingConn: MoqtConnection | null = null;
  let restartUntilMs = 0;
  let sessionUpSinceMs: number | null = null;
  /** The broadcast's reporter ID, report sequence and session count, kept across reconnects and moves. */
  const reporting = new BroadcastReporting();
  /** The current session's requests. */
  let sessionRequests: RequestTally | null = null;
  /** Where the next session goes; null for the page's own relay. */
  let nextRelayUrl: string | null = null;
  /** The relay a GOAWAY moved the broadcast to; reconnects alternate between it and the page's own. */
  let movedToUrl: string | null = null;
  let moving = false;
  let reopening = false;
  /** The session being left closed during the move, or the one moved to did. */
  let closedDuringMove = false;
  let replacementClosed = false;
  let moveTimer: ReturnType<typeof setTimeout> | null = null;
  /** A session is being set up; a GOAWAY on it waits in pendingGoaway until it is. */
  let settling = true;
  let pendingGoaway: { readonly uri: string; readonly conn: MoqtConnection } | null = null;
  /** The session the namespace was announced on. */
  let announcedOn: MoqtConnection | null = null;
  /** The session set up (or failed to): act on a GOAWAY that came meanwhile. */
  const settled = (): void => {
    settling = false;
    const goaway = pendingGoaway;
    pendingGoaway = null;
    if (goaway && goaway.conn === connection) followGoaway(goaway.uri, goaway.conn, 1);
  };
  /** The catalog the current session serves; CMAF attaches its init segments later. */
  let sessionCatalog: BroadcastCatalogParams | null = null;
  /** The catalog group last published under this namespace; kept when the catalog is unchanged. */
  let carriedCatalog: CarriedCatalog | null = loadLastCatalog(namespace);
  /** The video encoder's decoder description, from its first keyframe: CMAF's video init needs it. */
  let videoDescription: Uint8Array | null = null;
  const descriptionWaiters = new Set<(description: Uint8Array) => void>();
  const noteVideoDescription = (description: Uint8Array): void => {
    if (videoDescription) return;
    videoDescription = description;
    for (const wake of descriptionWaiters) wake(description);
    descriptionWaiters.clear();
  };
  /** Bounds the wait for the first keyframe; encoding starts right after the namespace is announced. */
  const CMAF_INIT_WAIT_MS = 5_000;
  const videoDescriptionReady = (): Promise<Uint8Array> => {
    if (videoDescription) return Promise.resolve(videoDescription);
    // The description comes with a keyframe: ask for one rather than wait out the interval.
    videoEncoder?.requestKeyframe();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        descriptionWaiters.delete(wake);
        reject(new Error(`no keyframe from the video encoder within ${CMAF_INIT_WAIT_MS / 1000}s`));
      }, CMAF_INIT_WAIT_MS);
      const wake = (description: Uint8Array): void => { clearTimeout(timer); resolve(description); };
      descriptionWaiters.add(wake);
    });
  };
  /** LOC H.264/HEVC: the encoder's description becomes the catalog's initialization
   *  data. Not with Annex B, whose length-prefix-free payload a description would contradict. */
  const locNeedsConfig = (): boolean => packaging === 'loc' && !annexb && /^(avc|hvc|hev)/.test(activeVideoCodec);
  const attachLocConfig = async (catalog: BroadcastCatalogParams): Promise<void> => {
    if (catalog.locVideoConfig) return;
    catalog.locVideoConfig = await videoDescriptionReady();
    if (catalog === sessionCatalog) renderCatalogPanel(catalog);
  };
  /** CMAF: build both init segments once the video description exists. */
  const attachCmafInit = async (catalog: BroadcastCatalogParams): Promise<void> => {
    if (catalog.cmaf) return;
    // VP9 has no decoder description; its vpcC comes from the codec string.
    const description = catalog.videoCodec.startsWith('vp09') ? new Uint8Array() : await videoDescriptionReady();
    catalog.cmaf = {
      videoInit: buildVideoInit({
        trackId: CMAF_VIDEO_TRACK_ID, timescale: MICROSECOND_TIMESCALE, codec: catalog.videoCodec,
        width: catalog.width, height: catalog.height, description,
      }),
      ...(catalog.audio ? {
        audioInit: buildAudioInit({
          trackId: CMAF_AUDIO_TRACK_ID, timescale: MICROSECOND_TIMESCALE,
          sampleRate: catalog.audio.sampleRate, channels: catalog.audio.channels,
          ...(catalog.audio.codec ? { codec: catalog.audio.codec } : {}),
        }),
      } : {}),
    };
    if (catalog === sessionCatalog) renderCatalogPanel(catalog);
  };

  // The publisher's drift report measures each chunk as it is sent, after
  // encoding. This twin takes the same lowest wall − stamp gap as frames come
  // off the camera and microphone, plus each encoder's peak queue, so a stamp
  // that loses time can be told from a pipeline that falls behind.
  const captureAnchorUs = new Map<'video' | 'audio', number>();
  const captureMinUs = new Map<'video' | 'audio', number>();
  const encoderQueuePeak = { video: 0, audio: 0 };
  // Camera frames about two frames apart or more, or whose stamp does not
  // advance, are logged; at most one line a second.
  let lastVideoCaptureUs: number | null = null;
  let videoFrameUs: number | null = null;
  let videoGapLoggedMs = 0;
  let videoGapsUnlogged = 0;
  const noteVideoCaptureGap = (timestampUs: number): void => {
    const prev = lastVideoCaptureUs;
    lastVideoCaptureUs = timestampUs;
    if (prev === null) return;
    const deltaUs = timestampUs - prev;
    const frameUs = videoFrameUs;
    // Typical spacing, learned from ordinary intervals only.
    if (deltaUs > 0 && (frameUs === null || deltaUs < 1.5 * frameUs)) {
      videoFrameUs = frameUs === null ? deltaUs : frameUs + (deltaUs - frameUs) / 32;
    }
    if (frameUs === null || (deltaUs > 0 && deltaUs < 1.8 * frameUs)) return;
    const nowMs = performance.now();
    if (nowMs - videoGapLoggedMs < 1000) {
      videoGapsUnlogged++;
      return;
    }
    log(`Capture ${deltaUs > 0 ? 'gap' : 'stamp did not advance'}: video frames ${(deltaUs / 1000).toFixed(1)}ms apart`
      + ` (typical ${(frameUs / 1000).toFixed(1)}ms)`
      + (videoGapsUnlogged > 0 ? ` · ${videoGapsUnlogged} more since the last line` : ''));
    videoGapLoggedMs = nowMs;
    videoGapsUnlogged = 0;
  };
  const noteCapture = (track: 'video' | 'audio', timestampUs: number, queueDepth: number): void => {
    if (track === 'video') noteVideoCaptureGap(timestampUs);
    const gapUs = Date.now() * 1000 - timestampUs;
    if (!captureAnchorUs.has(track)) captureAnchorUs.set(track, gapUs);
    const min = captureMinUs.get(track);
    if (min === undefined || gapUs < min) captureMinUs.set(track, gapUs);
    if (queueDepth > encoderQueuePeak[track]) encoderQueuePeak[track] = queueDepth;
  };
  const driftMs = (us: number) => `${us >= 0 ? '+' : ''}${(us / 1000).toFixed(1)}ms`;
  const describeDrift = (videoUs: number | null, audioUs: number | null): string => [
    ...(videoUs !== null ? [`video ${driftMs(videoUs)}`] : []),
    ...(audioUs !== null ? [`audio ${driftMs(audioUs)}`] : []),
    ...(videoUs !== null && audioUs !== null ? [`video−audio ${driftMs(videoUs - audioUs)}`] : []),
  ].join(', ');
  const describeLocmafHeaders = ({ full, delta }: { full: number; delta: number }): string =>
    `full/delta ${full}/${delta}`;
  /** This period's capture-side drift and encoder peaks; starts the next period. */
  const takeCaptureDrift = (): string => {
    const at = (t: 'video' | 'audio'): number | null => {
      const min = captureMinUs.get(t);
      const anchor = captureAnchorUs.get(t);
      return min === undefined || anchor === undefined ? null : min - anchor;
    };
    const line = `captured ${describeDrift(at('video'), at('audio'))}`
      + ` · encoder queue peak video ${encoderQueuePeak.video}, audio ${encoderQueuePeak.audio}`;
    captureMinUs.clear();
    encoderQueuePeak.video = 0;
    encoderQueuePeak.audio = 0;
    return line;
  };

  // The session closed under the broadcast: rebuild only the network side,
  // with backoff, while capture and encoders keep running.
  function scheduleReconnect(): void {
    if (currentAttempt !== attempt || reconnectTimer !== null) return;
    if (restartingConn !== null && connection === restartingConn) {
      restartingConn = null;
      restartUntilMs = Date.now() + RESTART_RETRY_WINDOW_MS;
      log(`Relay restarting: trying it every ${RESTART_RETRY_MS / 1000} s for ${RESTART_RETRY_WINDOW_MS / 1000} s`);
    }
    if (sessionUpSinceMs !== null && Date.now() - sessionUpSinceMs >= RECONNECT_STABLE_MS) {
      reconnectCount = 0;
      reconnectTries = 0;
    }
    sessionUpSinceMs = null;
    nsRequestId = null;
    if (reconnectCount > 0 && Date.now() < restartUntilMs) {
      reopenAfter(RESTART_RETRY_MS);
      return;
    }
    if (reconnectCount >= RECONNECT_MAX_ATTEMPTS) {
      setupBadgeState = { tone: 'bad', detail: `Session closed; reconnect gave up after ${reconnectCount} attempts` };
      log(`Reconnect gave up after ${reconnectCount} attempts.`);
      void stopBroadcast();
      return;
    }
    reconnectCount++;
    nsBadgeState = { tone: 'wait', detail: `Session lost; reconnect attempt ${reconnectCount}` };
    setupBadgeState = { tone: 'wait', detail: `Session closed; reconnect attempt ${reconnectCount}` };
    const delayMs = RECONNECT_DELAYS_MS[Math.min(reconnectCount, RECONNECT_DELAYS_MS.length) - 1]!;
    setState('reconnecting', 'starting');
    log(delayMs > 0
      ? `Reconnecting (attempt ${reconnectCount} in ${delayMs / 1000}s)`
      : `Reconnecting (attempt ${reconnectCount})`);
    reopenAfter(delayMs);
  }

  function reopenAfter(delayMs: number): void {
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (currentAttempt !== attempt) return;
      nextRelayUrl = movedToUrl !== null && reconnectTries++ % 2 === 0 ? movedToUrl : null;
      reopening = true;
      attempt.reopen().then((result) => {
        reopening = false;
        if (result !== 'completed' || currentAttempt !== attempt) return;
        sessionUpSinceMs = Date.now();
        log('Session re-established.');
        settled();
      }, (err: unknown) => {
        reopening = false;
        log(`Reconnect failed: ${(err as Error)?.message ?? err}`);
        pendingGoaway = null;
        scheduleReconnect();
      });
    }, delayMs);
  }

  /**
   * The relay sent GOAWAY: publish at the address it names, the old session
   * serving until the new one does. Without an address the relay closes the
   * session in its own time, and the reconnect comes back to it. A failed move
   * is tried again while the old session is open.
   */
  /** Settles when the relay answers PUBLISH_NAMESPACE `rid`: rejects on a refusal, or after {@link MOVE_ACCEPT_MS}. */
  function namespaceAccepted(rid: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => waiter.settle(new Error(`no PUBLISH_NAMESPACE reply in ${MOVE_ACCEPT_MS / 1000} s`)), MOVE_ACCEPT_MS);
      const waiter = {
        rid,
        settle: (refusal?: Error): void => {
          clearTimeout(timer);
          if (nsAcceptance === waiter) nsAcceptance = null;
          if (refusal) reject(refusal); else resolve();
        },
      };
      nsAcceptance = waiter;
    });
  }

  function followGoaway(uri: string, from: MoqtConnection, tryNo: number): void {
    if (currentAttempt !== attempt || moving || reopening || reconnectTimer !== null) return;
    const target = uri ? webTransportUri(uri) : '';
    if (!target || target === webTransportUri(resolvedRelayUrl)) {
      restartingConn = from;
      log('GOAWAY names this relay: publishing here until it closes the session, then trying it again');
      return;
    }
    const invalid = invalidGoawayUriReason(target);
    if (invalid !== null) {
      log(`${invalid}; publishing here until the relay closes the session`);
      return;
    }
    const prior = {
      connection, currentConnection, currentTransport, resolvedRelayUrl, nsRequestId, retryRefusedNamespace, namespaceGoaway,
    };
    moving = true;
    closedDuringMove = false;
    replacementClosed = false;
    log(tryNo === 1 ? `GOAWAY: moving to ${target}` : `Moving to ${target} (try ${tryNo})`);
    // openSession reads the address before its first await.
    const reconnectUrl = nextRelayUrl;
    nextRelayUrl = target;
    const move = attempt.moveSession();
    nextRelayUrl = reconnectUrl;
    move.then((result) => {
      moving = false;
      if (result !== 'completed' || currentAttempt !== attempt) return;
      movedToUrl = target;
      sessionUpSinceMs = Date.now();
      log(`Moved to ${target}.`);
      if (replacementClosed) {
        scheduleReconnect();
        return;
      }
      settled();
    }, (err: unknown) => {
      moving = false;
      settling = false;
      pendingGoaway = null;
      log(`Move to ${target} failed: ${(err as Error)?.message ?? err}`);
      if (currentAttempt !== attempt) return;
      ({ connection, currentConnection, currentTransport, resolvedRelayUrl, nsRequestId, retryRefusedNamespace, namespaceGoaway } = prior);
      // Not announced here: a reconnect, which alternates with the page's own relay, does better than staying.
      if (closedDuringMove || announcedOn !== from) {
        closedDuringMove = false;
        scheduleReconnect();
        return;
      }
      const delayMs = RECONNECT_DELAYS_MS[Math.min(tryNo, RECONNECT_DELAYS_MS.length - 1)]!;
      moveTimer = setTimeout(() => {
        moveTimer = null;
        if (connection === from) followGoaway(uri, from, tryNo + 1);
      }, delayMs);
    });
  }

  /** Give the encoder the bitrate the upload carries; logs when that leaves the chosen one and when it is back. */
  const followUpload = (ve: WebCodecsVideoEncoder, publisher: MediaPublisher): void => {
    const upload = uploadBitrate!;
    const fromBps = upload.currentBps;
    const toBps = upload.update(performance.now(), publisher.videoBacklog, publisher.videoByteCount);
    if (toBps === null) return;
    ve.setBitrate(toBps);
    const change = `${Math.round(fromBps / 1000)} → ${Math.round(toBps / 1000)} kbps`;
    if (toBps === upload.chosenBps) log(`Upload recovered: video bitrate ${change}`);
    else if (fromBps === upload.chosenBps) log(`Upload slow: video bitrate ${change}, following the upload`);
    else if (debug) log(`Upload: video bitrate ${change}`);
  };

  const attempt: BroadcastAttempt = new BroadcastAttempt({
    // 1. Start capture — audio settings are ATTEMPT-LOCAL, derived from the
    // actual tracks (a screen capture without audio yields none).
    startCapture: async (ctx: AttemptResources) => {
      // Adopted BEFORE the start resolves: a rejected getUserMedia (or a
      // cancellation mid-prompt) must still stop the handle.
      const cap = ctx.adopt(new MediaCapture(), (c) => { c.stop(); });
      // Capture retires SYNCHRONOUSLY when Stop is pressed — camera/mic tracks
      // are released immediately, not after the session's bounded shutdown.
      ctx.onCancel(() => { try { cap.stop(); } catch { /* not started */ } });
      ctx.onCancel(() => { if (reconnectTimer !== null) clearTimeout(reconnectTimer); });
      ctx.onCancel(() => { if (moveTimer !== null) clearTimeout(moveTimer); });
      capture = cap;
      cap.onCameraFallback = (camera, err) => {
        log(`Camera ${camera} not available (${err.name}); using the default camera`);
      };
      const stream = source === 'camera'
        ? await cap.startCamera({
          width: Math.round((captureHeight * 16) / 9), height: captureHeight,
          // ideal only: a min is mandatory and hides devices that cannot meet it.
          frameRate: { ideal: captureFps },
        }, cameraAudio && voiceProcessing ? VOICE_AUDIO : cameraAudio, cameraChoice)
        : await cap.startScreen({ video: { frameRate: { ideal: captureFps } }, audio: false });
      // The tracks only become real HERE — MediaCapture.stop() before this
      // point cannot stop a stream it does not yet hold. Re-adopt the ACQUIRED
      // capture so a permission prompt that resolved AFTER Stop still has its
      // camera released (the adoption disposes immediately when cancelled).
      ctx.adopt(cap, (c) => { c.stop(); });
      ctx.throwIfCancelled();
      preview.srcObject = stream;
      log(`Capture started: ${source}`);
      if (source === 'camera') void refreshCameras();

      const settings = cap.videoSettings;
      width = settings?.width ?? 1280;
      height = settings?.height ?? 720;
      fps = settings?.frameRate ?? 30;
      frameBudgetMs = 1000 / fps;
      log(`Video: ${width}x${height} @ ${fps}fps`);

      const audioTrack = stream.getAudioTracks()[0];
      if (audioTrack) {
        const audioSettings = audioTrack.getSettings();
        const onOff = (v: boolean | undefined) => (v === undefined ? '?' : v ? 'on' : 'off');
        log(`Audio processing: echo cancellation ${onOff(audioSettings.echoCancellation)} · `
          + `noise suppression ${onOff(audioSettings.noiseSuppression)} · gain control ${onOff(audioSettings.autoGainControl)}`);
        audio = {
          sampleRate: audioSettings.sampleRate ?? 48000,
          channels: audioSettings.channelCount ?? 1,
        };
      } else {
        log('Audio: no audio track in this capture');
      }
      activeVideoCodec = await supportedVideoCodec(h264LevelFor(videoCodec, height, fps), width, height, fps, videoBitrate);
      if (audio) activeAudioCodec = await supportedAudioCodec(AUDIO_CODECS[audioCodecParam], audio.sampleRate, audio.channels);
      // After capture starts: Screen's picker needs the click's activation.
      if (referenceClock.offset === null) {
        await Promise.race([referenceClock.calibrate(), new Promise((r) => setTimeout(r, CLOCK_WAIT_MS))]);
      }
      ctx.throwIfCancelled();
      return { stop: () => cap.stop() };
    },

    // 2. Configure encoders
    createEncoders: (ctx: AttemptResources) => {
      // Each encoder is adopted at construction, so a throw while configuring
      // the SECOND one still destroys the first.
      const ve = ctx.adopt(new WebCodecsVideoEncoder(), (e) => { e.destroy(); });
      videoDescription = null;
      // Encoders also retire synchronously at Stop: no further frames are
      // encoded while the session drains.
      ctx.onCancel(() => { try { ve.destroy(); } catch { /* already destroyed */ } });
      videoEncoder = ve;
      uploadBitrate = new UploadBitrate(videoBitrate);
      ve.configure(activeVideoCodec, width, height, {
        bitrate: videoBitrate,
        framerate: fps,
        keyframeInterval: keyframeIntervalFor(fps),
        latencyMode: 'realtime',
        ...(bitrateMode ? { bitrateMode } : {}),
        ...(annexb ? { annexb: true } : {}),
      });
      log(`Video encoder: ${activeVideoCodec} @ ${videoBitrate / 1000}kbps`
        + ` · ${bitrateMode ?? 'variable'} bitrate${annexb ? ' · Annex B (start codes, parameter sets in keyframes)' : ''}`);
      if (annexbParam && !annexb) log('Annex B applies to LOC H.264 only; off');
      if (packaging === 'loc' && selfDescribing) {
        log('LOC objects self-describing: codec string and decoder config on every object');
      }
      if (packaging === 'cmaf' && selfDescribing) {
        log('CMAF objects self-describing: CMAF header on a group\'s first object, at most once a second');
      }
      if (packaging === 'loc' && locTimescale) {
        log('LOC objects carry Timescale 1000000: viewers read media time, no end-to-end latency');
      }
      if (audio) {
        const ae = ctx.adopt(new WebCodecsAudioEncoder(), (e) => { e.destroy(); });
        ctx.onCancel(() => { try { ae.destroy(); } catch { /* already destroyed */ } });
        audioEncoder = ae;
        ae.configure(activeAudioCodec, audio.sampleRate, audio.channels, { bitrate: audioBitrate });
        audioTargetBps = audioBitrate;
        log(`Audio encoder: ${activeAudioCodec} @ ${audioBitrate / 1000}kbps (${audio.sampleRate}Hz, ${audio.channels}ch)`);
      }
      // Disposal is handled per-encoder by the adoptions above.
      return { destroy: () => { /* owned by the attempt registry */ } };
    },

    // 3. Transport + connection + session, wired. The session's wire
    // behavior binds to the NEGOTIATED draft (connection.draftVersion after
    // connect), not the configured preference.
    openSession: async (ctx: AttemptResources) => {
      const relayUrl = nextRelayUrl ?? params.get('url') ?? DEFAULT_RELAY;
      settling = true;
      ctx.throwIfCancelled();
      resolvedRelayUrl = relayUrl;

      log(`Connecting to ${relayUrl}...`);
      const connectStartMs = performance.now();
      let goawayCount = 0;
      const requests = new RequestTally();
      sessionRequests = requests;
      const transportFactory = createWebTransport({
        ...(certHash ? { certHash } : {}),
        draftVersion: broadcastDraft,
        ...(congestionControl ? { congestionControl } : {}),
      });
      // Each resource is adopted the moment it exists — a cancellation or a
      // handshake failure between these awaits must not leak the transport or
      // the connection.
      const transport = ctx.adopt(await transportFactory(relayUrl), (t) => {
        try { (t as unknown as { close(): void }).close(); } catch { /* already closed */ }
      });
      currentTransport = transport as unknown as { close(): void };
      ctx.throwIfCancelled();
      const conn = ctx.adopt(new MoqtConnection(broadcastDraft), (c) => c.close());
      connection = conn;
      admitSessionTrack(conn);
      // Set before SETUP: a relay that sends new sessions on sends GOAWAY right after it.
      conn.onGoawayNotice = (notice) => {
        goawayCount++;
        if (ctx.cancelled || connection !== conn) return;
        if (notice.scope === 'request') {
          if (nsRequestId !== null && String(notice.requestId) === nsRequestId) namespaceGoaway?.(notice, conn);
          return;
        }
        if (settling) pendingGoaway = { uri: notice.newSessionUri, conn };
        else followGoaway(notice.newSessionUri, conn, 1);
      };

      conn.onError = (err) => {
        // A cancelled attempt's failures are its own teardown.
        if (ctx.cancelled) return;
        // A non-fatal note leaves the session up; its message carries its context.
        const fatal = (err as { isFatal?: boolean }).isFatal !== false;
        log(fatal ? `Session error: ${err.message}` : err.message);
      };
      conn.onMessage = (msg) => {
        const refusal = msg.type === 'REQUEST_ERROR' ? ` code=0x${msg.errorCode.toString(16)} "${msg.errorReason}"` : '';
        log(`[CTRL] ${msg.type}${('requestId' in msg) ? ` reqId=${(msg as any).requestId}` : ''}${refusal}`);
        // The relay's reply to our PUBLISH_NAMESPACE.
        const rid = (msg as { requestId?: unknown }).requestId;
        if (rid === undefined || nsRequestId === null || String(rid) !== nsRequestId) return;
        if (msg.type === 'REQUEST_OK' || msg.type === 'PUBLISH_NAMESPACE_OK') {
          requests.responded('publish-namespace', BigInt(rid as bigint));
          nsBadgeState = { tone: 'ok', detail: `PUBLISH_NAMESPACE reqId=${nsRequestId} · ${msg.type}` };
          if (nsAcceptance?.rid === nsRequestId) nsAcceptance.settle();
          const withdraw = withdrawReplaced;
          withdrawReplaced = null;
          withdraw?.();
        } else if (msg.type === 'REQUEST_ERROR' || msg.type === 'PUBLISH_NAMESPACE_ERROR') {
          requests.responded('publish-namespace', BigInt(rid as bigint), BigInt((msg as { errorCode?: bigint | number }).errorCode ?? 0));
          const why = (msg as { errorReason?: string; reasonPhrase?: string }).errorReason
            ?? (msg as { reasonPhrase?: string }).reasonPhrase ?? '';
          // A move fails on a refusal: the old session keeps publishing.
          if (nsAcceptance?.rid === nsRequestId) {
            nsAcceptance.settle(new Error(`PUBLISH_NAMESPACE refused: ${why}`.trim()));
            return;
          }
          const delayMs = msg.type === 'REQUEST_ERROR' ? refusalRetryDelayMs(msg.retryInterval) : null;
          if (delayMs !== null && retryRefusedNamespace) {
            retryRefusedNamespace(delayMs, why);
            return;
          }
          nsBadgeState = { tone: 'bad', detail: `PUBLISH_NAMESPACE reqId=${nsRequestId} · ${msg.type} ${why}`.trim() };
        }
      };

      // Cancellation must REACH the in-progress handshake: closing the
      // transport makes a pending connect() settle instead of hanging. After
      // setup the teardown closes it, after the goodbye.
      let handshaking = true;
      ctx.onCancel(() => {
        if (!handshaking) return;
        try { (transport as unknown as { close(): void }).close(); } catch { /* already closed */ }
      });
      setupBadgeState = { tone: 'wait', detail: `SETUP sent to ${resolvedRelayUrl || relayUrl}; awaiting the relay` };
      await conn.connect(transport, {
        maxRequestId: varint(100),
        ...(compatParam.compat.includes('request-credit') ? { requestsUncappedUntilMaxRequestId: true } : {}),
      });
      handshaking = false;
      const setupTimeMs = performance.now() - connectStartMs;
      const startedAt = Date.now();
      ctx.throwIfCancelled();
      if (conn.session?.uncappedRequestCredit.active) {
        log('Relay granted no request credit (SERVER_SETUP without MAX_REQUEST_ID); '
          + 'requests go uncapped until it sends one (compat request-credit)');
      }
      negotiatedDraft = conn.draftVersion as typeof broadcastDraft;  // built for broadcastDraft only
      setupBadgeState = { tone: 'ok', detail: `Session established, draft-${conn.draftVersion}` };
      // Show the negotiated draft.
      setText('conn-draft', String(negotiatedDraft));
      currentConnection = conn;
      log(`Session established (draft-${negotiatedDraft}).`);
      audioOnDatagrams = audioDatagrams && negotiatedDraft >= 18 && packaging !== 'locmaf';
      if (packaging === 'locmaf' && audioDatagrams) log('LOCMAF: audio stays on subgroups (no datagrams)');
      videoDynamicGroups = dynamicGroups && negotiatedDraft >= 18;
      if (dynamicGroups && !videoDynamicGroups) log(`Dynamic groups need draft 18 or later; off on draft-${negotiatedDraft}`);
      if (groupBurst) log(`Group burst: each ${describeKeyframes()} group is held and sent when the next starts`);
      if (audioFramesParam !== null && parseAudioFramesPerGroup(audioFramesParam) === null) {
        log(`audioFramesPerGroup=${audioFramesParam} ignored: not a whole number 1-100; `
          + `using ${DEFAULT_AUDIO_FRAMES_PER_GROUP}`);
      }
      if (audio && packaging !== 'locmaf' && !audioOnDatagrams) log(`Audio: ${audioFramesPerGroup} frame${audioFramesPerGroup === 1 ? '' : 's'} per group`);
      log(`Congestion control: requested ${congestionControl ?? 'browser default'}, `
        + `browser applied ${transport.congestionControl ?? 'not reported'}`);

      const catalog: BroadcastCatalogParams = {
        // avc3: parameter sets may be carried in-band.
        videoCodec: annexb ? activeVideoCodec.replace(/^avc1/, 'avc3') : activeVideoCodec,
        width,
        height,
        fps,
        videoBitrate,
        targetLatencyMs,
        packaging,
        msfVersion,
        ...(analyticsOn ? { analytics: { namespace, ...analyticsOptions } } : {}),
        ...(packaging === 'locmaf' ? { locmafVersion } : {}),
        // Opus is decoded at 48 kHz whatever the capture rate (RFC 7845 §5.1); the encoder resamples.
        ...(audio ? { audio: { ...audio, ...(activeAudioCodec === 'opus' ? { sampleRate: 48_000 } : {}),
          codec: activeAudioCodec, bitrate: audioBitrate } } : {}),
        ...(audio && packaging === 'loc' ? { locAudioConfig: audioConfigFor(activeAudioCodec, audio) } : {}),
        clock: referenceClock.offset !== null
          ? { source: clockUrl, offsetMs: Math.round(referenceClock.offset.offsetMs),
            uncertaintyMs: Math.round(referenceClock.offset.rttMs / 2) }
          : { source: null },
      };
      sessionCatalog = catalog;
      const session = ctx.adopt(new BroadcastSession(conn as unknown as BroadcastSessionConnection, {
        catalog,
        requests,
        namespace: namespace.split('/').map((p) => new TextEncoder().encode(p)),
        ...(packaging !== 'loc' ? { catalogReady: () => attachCmafInit(catalog) }
          : locNeedsConfig() ? { catalogReady: () => attachLocConfig(catalog) } : {}),
        ...(carriedCatalog ? { carriedCatalog } : {}),
        onCatalogGroup: (published) => {
          carriedCatalog = published;
          saveLastCatalog(namespace, published);
        },
        publisher: {
          wrapInt: (n) => varint(n),
          draft: negotiatedDraft,
          audioDatagrams,
          packaging,
          ...(packaging === 'locmaf' ? { locmafVersion } : {}),
          ...(packaging === 'loc' && locTimescale ? { locTimescale: true } : {}),
          ...((packaging === 'loc' || packaging === 'cmaf') && selfDescribing ? {
            selfDescribing: {
              videoCodec: catalog.videoCodec,
              ...(audio ? { audioCodec: activeAudioCodec, audioConfig: audioConfigFor(activeAudioCodec, audio) } : {}),
            },
          } : {}),
          cmafInit: () => catalog.cmaf,
          // On the reference clock only if it answered before this session.
          ...(referenceClock.offset !== null ? referenceStampClocks() : {}),
          // The anchor's measured error, once per track.
          onAnchor: ({ track, excessUs, timeOriginDeltaUs }) => log(
            `Capture anchor ${track}: first chunk cost `
            + `${(excessUs / 1000).toFixed(1)}ms vs the best seen`
            + (timeOriginDeltaUs === undefined ? ''
              : `, ${(timeOriginDeltaUs / 1000).toFixed(1)}ms from timeOrigin`)),
          // Each track's capture clock against the wall clock, per minute.
          onDrift: ({ elapsedMs, videoUs, audioUs, followUs }) => {
            log(`Capture drift at ${(elapsedMs / 60_000).toFixed(1)} min: `
              + `sent ${describeDrift(videoUs, audioUs)} · ${takeCaptureDrift()}`
              + (followUs !== null ? ` · wall-clock follow ${driftMs(followUs)}` : '')
              + (packaging === 'locmaf' ? ` · LOCMAF headers ${describeLocmafHeaders(session.publisher.locmafHeaders)}` : ''));
          },
          onError: (context, err) => log(`Failed ${context}: ${(err as Error)?.message ?? err}`),
          onStatus: (track, message) => log(`${track}: ${message}`),
          onKeyframeNeeded: () => videoEncoder?.requestKeyframe(),
          minGroupMs,
          audioFramesPerGroup,
          ...(groupBurst ? { groupBurst: { onLog: log } } : {}),
        },
        dynamicGroups: videoDynamicGroups,
        log,
        catalogIntervalMs: catalogIntervalFor(negotiatedDraft),
        catalogDelivery,
        ...(debug ? { onCatalogReemitted: (bytes: number) => log(`Catalog re-emitted (${bytes} bytes)`) } : {}),
        onCatalogPublished: () => {
          setState('live', 'live');
          liveSinceMs ??= Date.now();
        },
        // Only the CURRENT attempt's session may drive a reconnect.
        onSessionClosed: () => {
          if (currentAttempt !== attempt) return;
          if (moveTimer !== null) clearTimeout(moveTimer);
          moveTimer = null;
          // The move under way either replaces this session or reconnects when it fails.
          if (!moving) scheduleReconnect();
          else if (connection === conn) replacementClosed = true;
          else closedDuringMove = true;
        },
      }), (sess) => sess.shutdown());

      // No await between connect resolution and these assignments — nothing
      // can be missed. Handlers reference only this attempt's session.
      /** Queues this session's final sets for the broadcast's next report; set when it reports. */
      let endReport: ((end: SessionEnd) => void) | null = null;
      /** The catalog track's sets of this session, when it reports. */
      let catalogMetrics: BroadcastMetrics | null = null;
      const sessionNumber = reporting.nextSession();
      const keyFrameIntervalSec = videoDynamicGroups ? undefined : keyframeIntervalFor(catalog.fps) / catalog.fps;
      const reporterInfo = detectClient().catch(() => ({})).then((client) => ({
        ...pageReporter.reporter, client: { ...client, ...pageReporter.reporter.client },
      }));
      const encodeBase = { ms: encodeMsCumulative, frames: encodedFrames, keyframes: encodedKeyframes };
      /** This session's figures at `now`, for the broadcaster's reports. */
      const sample = async (now: number): Promise<BroadcastSample> => {
        const p = session.publisher;
        return {
          now,
          draftVersion: conn.draftVersion,
          sessionUid: conn.sessionUid,
          namespace,
          transport: await conn.getTransportStats(),
          transportCounts: conn.transportCounts,
          counters: {
            videoFrames: p.frameCount, keyframes: p.keyframeCount, videoBytes: p.videoByteCount,
            audioChunks: p.audioChunkCount, audioBytes: p.audioByteCount,
            videoGroups: p.videoGroupCount, audioGroups: p.audioGroupCount,
            videoUpload: uploadStreams.video, audioUpload: uploadStreams.audio,
            videoDropped: p.videoDropCount, audioDropped: p.audioDropCount,
            encodedFrames: encodedFrames - encodeBase.frames, encodedKeyframes: encodedKeyframes - encodeBase.keyframes,
          },
          video: {
            codec: catalog.videoCodec, width: catalog.width, height: catalog.height,
            keyFrameIntervalSec, largest: p.largestLocation('video'),
            priority: VIDEO_PRIORITY, subscriptions: session.subscriptionCount('video'),
          },
          ...(catalog.audio ? { audio: {
            codec: catalog.audio.codec ?? 'opus', deliveryMode: audioOnDatagrams ? 'datagram' as const : 'subgroup' as const,
            largest: p.largestLocation('audio'),
            priority: AUDIO_PRIORITY, subscriptions: session.subscriptionCount('audio'),
          } } : {}),
          requests,
          encodeMsTotal: encodeMsCumulative - encodeBase.ms,
          setupTimeMs,
          startedAt,
          goawayCount,
        };
      };
      // The relay's `.session/analytics`: its reports on this session, and this broadcaster's when it asks.
      // Its own metrics instance, so the catalog-track reporter's rates are not sampled twice.
      const sessionTrackMetrics = new BroadcastMetrics(sessionNumber);
      let sessionTrack: SessionAnalytics | null = null;
      /** The environment set's monitor: made when the relay first asks for the set, stopped with the session track. */
      let environment: EnvironmentMonitor | null = null;
      const newTrack = newSessionTrack(conn, {
        reporterId: reporting.reporterId, reporter: reporterInfo, log, requests,
        collect: async (now, withEnvironment) => {
          // Made before the wait, so none is made once the track has stopped.
          if (withEnvironment) {
            environment ??= new EnvironmentMonitor(newTrack?.reportRequest?.intervalMs ?? DEFAULT_SESSION_REPORT_INTERVAL_MS);
          }
          const sets = sessionTrackMetrics.sets(await sample(now));
          return withEnvironment && environment ? [...sets, environment.sample('environment:1', now)] : sets;
        },
        // The request rides the track the relay subscribed to: a track published only to carry it is refused.
        onReporting: (ms) => { if (ms !== null) sessionTrack?.setOwnRequest(SERVER_REQUEST); },
      });
      const stopEnvironment = (): void => {
        environment?.stop();
        environment = null;
      };
      let analytics: AnalyticsSession | null = null;
      /**
       * Before this end closes the session: the relay's final report, every set ended, and when the broadcast stops
       * the catalog track's; one wait for both.
       */
      let finals: Promise<void> | null = null;
      const finishReports = (): Promise<void> => finals ??= withinFinalWait(Promise.all([
        sessionTrack?.finish((sets) => endedSets(sets, sessionTrackMetrics.finalSets(Date.now()))),
        ctx.cancelled ? analytics?.finish((sets) => endedSets(sets, catalogMetrics?.finalSets(Date.now()))) : analytics?.stop(),
      ]));
      sessionTrack = newTrack ? ctx.adopt(newTrack, (t) => finishReports().then(() => t.stop()).finally(stopEnvironment)) : null;
      conn.onClose = (error, reason) => {
        endReport?.({ errorCode: error, reason });
        endReport = null;
        if (sessionTrack) {
          void sessionTrack.stop();
          stopEnvironment();
        }
        if (currentSessionTrack === sessionTrack) currentSessionTrack = null;
        if (connection !== conn) {
          log(`Previous session closed: ${reason ?? 'clean'}`);
          session.handleClose(error, reason);
          return;
        }
        log(`Session closed: error=${error ?? 'none'} reason=${reason ?? 'clean'}`);
        setupBadgeState = { tone: 'bad', detail: `Session closed: error=${error ?? 'none'} ${reason ?? ''}`.trim() };
        transport.closed.then((info: any) => {
          log(`WebTransport closed: code=${info?.closeCode ?? 'N/A'} reason=${info?.reason ?? 'N/A'}`);
        }).catch(() => {});
        session.handleClose(error, reason);
      };
      conn.onSubscribe = (requestId, ns, trackName, parameters) => {
        if (answerSessionTrackSubscribe(sessionTrack, requests, requestId, ns, trackName)) return;
        session.handleSubscribe(requestId, new TextDecoder().decode(trackName), parameters, ns);
      };
      conn.onSubscribeClosed = (requestId) => {
        requests.cancelled('incoming', BigInt(requestId));
        sessionTrack?.onSubscribeClosed(requestId);
        session.handleSubscribeClosed(requestId);
      };
      conn.onFetch = (requestId, fetch) => session.handleFetch(requestId, fetch);
      conn.onTrackStatus = (requestId, msg) => session.handleTrackStatus(requestId, msg);
      conn.onSubscribeForwardStateChange = (requestId, forward) =>
        session.handleForwardChange(requestId, forward);
      const logControl = conn.onMessage;
      conn.onMessage = (msg) => {
        logControl?.(msg);
        if (sessionTrack?.onControlMessage(msg)) return;
        // A NEW_GROUP_REQUEST rides a REQUEST_UPDATE on the video subscription.
        if (msg.type !== 'REQUEST_UPDATE') return;
        const value = msg.parameters.get(NEW_GROUP_REQUEST_PARAM)?.[0];
        if (typeof value === 'bigint') session.handleNewGroupRequest(BigInt(msg.existingRequestId), value);
      };
      // A draft-18 resume must carry the Largest Location (§5.1).
      conn.setLargestLocationProvider((requestId) =>
        session.largestLocation(requestId) ?? analytics?.largestLocation(requestId) ?? null);
      // The relay asks which namespaces we publish under a prefix (§10.18):
      // accept, and report ours when it falls under that prefix.
      conn.onSubscribeNamespace = (requestId, msg) => {
        requests.received('subscribe-namespace', BigInt(requestId));
        requests.answered('subscribe-namespace', BigInt(requestId));
        const ours = namespace.split('/').map((p) => new TextEncoder().encode(p));
        const prefix = msg.trackNamespacePrefix;
        const under = prefix.length <= ours.length
          && prefix.every((f, i) => f.length === ours[i]!.length && f.every((b, j) => b === ours[i]![j]));
        conn.acceptSubscribeNamespace(requestId)
          .then(() => (under ? conn.sendNamespace(requestId, ours.slice(prefix.length)) : undefined))
          .catch((err: unknown) => log(`SUBSCRIBE_NAMESPACE reqId=${requestId}: ${(err as Error)?.message ?? err}`));
      };
      if (analyticsOn) {
        for (const problem of [...analyticsProblems, ...pageReporter.problems]) log(`Analytics: ${problem}`);
        const metrics = new BroadcastMetrics(sessionNumber);
        catalogMetrics = metrics;
        endReport = (end) => reporting.sessionEnded(metrics.finalSets(Date.now(), end));
        const report = (publishConn: MoqtConnection): AnalyticsSession => {
          const reporter = ctx.adopt(new AnalyticsSession(publishConn, broadcasterRequest(namespace, analyticsOptions), {
            trackAlias: ANALYTICS_TRACK_ALIAS,
            reporterId: reporting.reporterId,
            sequence: reporting.sequence,
            reporter: reporterInfo,
            log: analyticsLog(log),
            collect: async (now) => [...reporting.takeEnded(), ...metrics.sets(await sample(now))],
          }), async (a) => {
            await finishReports();
            // One adopted after the session's finals began, a late collector's, still ends.
            await a.stop();
          });
          analytics = reporter;
          return reporter;
        };
        const target = analyticsCollector
          ?? `${analyticsNamespaceFor(namespace, analyticsOptions.namespaceTemplate)}/${analyticsOptions.trackName ?? ANALYTICS_TRACK_NAME}`;
        if (analyticsCollector) {
          // The collector gets its own session; a failure there leaves the broadcast alone.
          void (async () => {
            try {
              const collectorTransport = ctx.adopt(await transportFactory(analyticsCollector), (t) => {
                try { (t as unknown as { close(): void }).close(); } catch { /* already closed */ }
              });
              const collector = ctx.adopt(new MoqtConnection(broadcastDraft), (c) => c.close());
              await collector.connect(collectorTransport, { maxRequestId: varint(16) });
              if (ctx.cancelled) return;
              const reporter = report(collector);
              collector.onMessage = (msg) => { reporter.onControlMessage(msg); };
              collector.onError = (err) => log(`Analytics: collector: ${err.message}`);
              collector.setLargestLocationProvider((requestId) => reporter.largestLocation(requestId));
              log(`Analytics: viewers and this broadcaster (${reporter.reporterId}) report to ${target}`);
              void reporter.start();
            } catch (err) {
              if (!ctx.cancelled) log(`Analytics: collector ${analyticsCollector} unreachable: ${(err as Error)?.message ?? err}`);
            }
          })();
        } else {
          const reporter = report(conn);
          const routeControl = conn.onMessage;
          let publishAnswered = false;
          conn.onMessage = (msg) => {
            if (reporter.onControlMessage(msg) && !publishAnswered && 'requestId' in msg) {
              const rid = BigInt((msg as { requestId: bigint | number }).requestId);
              if (msg.type === 'PUBLISH_OK' || msg.type === 'REQUEST_OK') requests.responded('publish', rid);
              else if (msg.type === 'REQUEST_ERROR') requests.responded('publish', rid, BigInt(msg.errorCode));
              publishAnswered = msg.type === 'PUBLISH_OK' || msg.type === 'REQUEST_OK' || msg.type === 'REQUEST_ERROR';
            }
            routeControl?.(msg);
          };
          requests.sent('publish');
          log(`Analytics: viewers report to ${target}; this broadcaster reports as ${reporter.reporterId}`);
          void reporter.start();
        }
      }
      if (sessionTrack) {
        currentSessionTrack = sessionTrack;
        readRelaySessionTrack(sessionTrack, requests);
      }
      return session;
    },

    // 4. Announce namespace
    publishNamespace: async (ctx: AttemptResources, session: BroadcastSession) => {
      const enc = new TextEncoder();
      const nsBytes = namespace.split('/').map(p => enc.encode(p));
      log(`Sending PUBLISH_NAMESPACE for [${namespace}]...`);
      const nsConn = connection!;
      // A relay that sends a new session on at once takes no PUBLISH_NAMESPACE: the move announces it there.
      if (pendingGoaway?.conn === nsConn && pendingGoaway.uri
          && invalidGoawayUriReason(webTransportUri(pendingGoaway.uri)) === null) {
        log('GOAWAY before PUBLISH_NAMESPACE: announcing at the relay it names');
        return;
      }
      const tally = sessionRequests;
      // Held on a GOAWAY: it serves until the namespace is announced again.
      const nsRid = await nsConn.publishNamespace(nsBytes, { holdOnGoaway: true });
      tally?.sent('publish-namespace', BigInt(nsRid));
      announcedOn = nsConn;
      let liveNsRid = nsRid;
      let nsRetryTimer: ReturnType<typeof setTimeout> | null = null;
      let nsRetired = false;
      const retryHere = (delayMs: number, why: string): void => {
        const inSec = Math.ceil(delayMs / 1000);
        nsBadgeState = { tone: 'wait', detail: `PUBLISH_NAMESPACE refused: ${why}; retrying in ${inSec} s` };
        log(`PUBLISH_NAMESPACE refused: ${why}; retrying in ${inSec} s`);
        if (nsRetryTimer !== null) clearTimeout(nsRetryTimer);
        nsRetryTimer = setTimeout(() => {
          nsRetryTimer = null;
          void nsConn.publishNamespace(nsBytes, { holdOnGoaway: true }).then((rid) => {
            tally?.sent('publish-namespace', BigInt(rid));
            // Stopped while it was in flight: withdraw it and leave a newer broadcast's state alone.
            if (nsRetired) {
              // Counted once the withdrawal goes out; a still-pending namespace can't be withdrawn.
              void nsConn.publishNamespaceDone(rid).then(() => { tally?.cancelled('outgoing', BigInt(rid)); }).catch(() => {});
              return;
            }
            liveNsRid = rid;
            nsRequestId = String(rid);
          }).catch((err: unknown) => log(`PUBLISH_NAMESPACE retry: ${(err as Error)?.message ?? err}`));
        }, delayMs);
      };
      retryRefusedNamespace = retryHere;
      // §9.2: announce again at the relay the GOAWAY names (the broadcast moves
      // there), or here; a held announcement is withdrawn once the new one is in.
      const onGoaway = (notice: GoawayNotice, from: MoqtConnection): void => {
        const target = notice.newSessionUri ? webTransportUri(notice.newSessionUri) : '';
        if (target && target !== webTransportUri(resolvedRelayUrl) && invalidGoawayUriReason(target) === null) {
          log(`GOAWAY on PUBLISH_NAMESPACE names ${target}: moving the broadcast there`);
          if (settling) pendingGoaway = { uri: notice.newSessionUri, conn: from };
          else followGoaway(notice.newSessionUri, from, 1);
          return;
        }
        const replaced = liveNsRid;
        log('GOAWAY on PUBLISH_NAMESPACE: announcing it again here');
        void nsConn.publishNamespace(nsBytes, { holdOnGoaway: true }).then((rid) => {
          tally?.sent('publish-namespace', BigInt(rid));
          if (nsRetired) {
            void nsConn.publishNamespaceDone(rid).then(() => { tally?.cancelled('outgoing', BigInt(rid)); }).catch(() => {});
            return;
          }
          liveNsRid = rid;
          nsRequestId = String(rid);
          if (notice.scope === 'request' && notice.held === true) {
            withdrawReplaced = () => {
              void nsConn.publishNamespaceDone(replaced).then(() => { tally?.cancelled('outgoing', BigInt(replaced)); }).catch(() => {});
            };
          }
        }).catch((err: unknown) => log(`PUBLISH_NAMESPACE after GOAWAY: ${(err as Error)?.message ?? err}`));
      };
      namespaceGoaway = onGoaway;
      // Disposed before the session (LIFO): Stop and reconnect end each
      // subscription with PUBLISH_DONE, then withdraw the namespace, so the
      // relay drops its state through the protocol instead of holding it for a
      // timeout. Bounded: a dead session must not stall Stop.
      ctx.adopt(nsRid, async () => {
        nsRetired = true;
        if (retryRefusedNamespace === retryHere) retryRefusedNamespace = null;
        if (namespaceGoaway === onGoaway) namespaceGoaway = null;
        withdrawReplaced = null;
        if (nsRetryTimer !== null) clearTimeout(nsRetryTimer);
        await session.endSubscriptions();
        await Promise.race([
          nsConn.publishNamespaceDone(liveNsRid).then(() => { tally?.cancelled('outgoing', BigInt(liveNsRid)); }).catch(() => {}),
          new Promise<void>((resolve) => setTimeout(resolve, NS_WITHDRAW_MS)),
        ]);
      });
      nsRequestId = String(nsRid);
      nsBadgeState = { tone: 'wait', detail: `PUBLISH_NAMESPACE reqId=${nsRid} sent; awaiting the relay's reply` };
      ctx.throwIfCancelled();
      log(`PUBLISH_NAMESPACE sent, waiting for relay response...`);
      // A move leaves the old session only once the relay it moves to has taken the namespace.
      if (moving) await namespaceAccepted(String(nsRid));
    },

    // 5. Wire encoder output → MoQ publish. WebCodecs chunk callbacks are
    // synchronous and void — publication is a synchronous ENQUEUE into this
    // generation's serialized publisher, which builds the LOC extensions
    // under the negotiated draft's wire profile.
    wirePublication: (session) => {
      const mediaPublisher = session.publisher;
      currentPublisher = mediaPublisher;
      uploadBitrate?.newSession();
      currentSession = session;
      const ve = videoEncoder!;
      ve.onChunk = (data, isKeyframe, timestamp, duration, description) => {
        encodedFrames++;
        if (isKeyframe) encodedKeyframes++;
        noteEncodeEnd(timestamp);
        const videoConfig = description ?? ve.description;
        if (videoConfig) noteVideoDescription(videoConfig);
        mediaPublisher.publishVideo(data, {
          isKeyframe,
          timestampUs: timestamp,
          ...(videoConfig ? { videoConfig } : {}),
          ...(duration > 0 ? { durationUs: duration } : {}),
        });
        followUpload(ve, mediaPublisher);
      };
      ve.onError = (err) => log(`[VideoEncoder ERROR] ${err.message}`);
      capture!.onError = (err) => log(`[Capture ERROR] ${err.message}`);
      if (audioEncoder) {
        const ae = audioEncoder;
        ae.onChunk = (data, timestamp, duration) => {
          mediaPublisher.publishAudio(data, { timestampUs: timestamp, ...(duration > 0 ? { durationUs: duration } : {}) });
        };
        ae.onError = (err) => log(`[AudioEncoder ERROR] ${err.message}`);
        ae.onInputDiscontinuity = (deltaUs) => {
          log(`Audio input discontinuity: ${driftMs(deltaUs)} (capture stamp vs sample count)`);
        };
      }

      // 6. Wire capture → encoder
      capture!.onVideoFrame = (frame) => {
        noteCapture('video', frame.timestamp, ve.queueDepth);
        noteEncodeStart(frame.timestamp);
        ve.encode(frame);
        frame.close();
      };
      capture!.onAudioData = (data) => {
        noteCapture('audio', data.timestamp, audioEncoder?.queueDepth ?? 0);
        audioEncoder?.encode(data);
        data.close();
      };

      // Carry the resolved endpoint and certificate hash into the viewer link.
      const viewerBase = window.location.origin + '/g5-player/';
      const viewerParams = new URLSearchParams();
      viewerParams.set('url', resolvedRelayUrl);
      viewerParams.set('ns', namespace);
      // Draft-18 viewers use the default SUBSCRIBE + Joining FETCH (MSF-01 §5);
      // earlier drafts' FETCH is refused here, so they rely on re-publication.
      if (negotiatedDraft < 18) viewerParams.set('catalogBootstrap', 'subscribe');
      // A verbose broadcaster hands out a verbose viewer.
      if (debug) viewerParams.set('debug', '1');
      viewerParams.set('v', String(negotiatedDraft));
      const hashParam = params.get('hash');
      if (hashParam) viewerParams.set('hash', hashParam);
      // Viewers of the same relay need the same compat.
      if (compatParam.compat.length) viewerParams.set('compat', compatParam.compat.join(','));
      currentViewerLink = `${viewerBase}?${viewerParams.toString()}`;
      shareBtn.hidden = false;
      // A CMAF catalog appears once its init segments exist (attachCmafInit).
      if (sessionCatalog && (packaging === 'loc' || sessionCatalog.cmaf)) renderCatalogPanel(sessionCatalog);
      if (sessionCatalog && packaging !== 'loc') {
        void attachCmafInit(sessionCatalog).catch((err: unknown) => log(`CMAF init: ${(err as Error)?.message ?? err}`));
      }
      setState('awaiting subscribe', 'starting');
    },
  });

  currentAttempt = attempt;
  try {
    const result = await attempt.run();
    if (result === 'cancelled') return; // superseded — the UI belongs to the replacement
    sessionUpSinceMs = Date.now();
    settled();
  } catch (err) {
    // Only the CURRENT attempt's failure is the user's failure; a stale
    // attempt has already been quiet-cancelled inside run().
    log(`Fatal: ${(err as Error).message}`);
    console.error(err);
    if (currentAttempt === attempt) {
      currentAttempt = null;
      resetBroadcastUi();
    }
  }
}

// ─── Stop ────────────────────────────────────────────────────────────

async function stopBroadcast(): Promise<void> {
  // Cancel the pending/current attempt SYNCHRONOUSLY (its continuations go
  // inert at their next gate), then await its teardown: capture, encoders,
  // and a graceful bounded session shutdown.
  const attempt = currentAttempt;
  currentAttempt = null;
  await attempt?.cancel();
  // If a new broadcast started while we awaited, the UI belongs to it.
  if (currentAttempt === null) resetBroadcastUi();
  log('Broadcast stopped.');
}

function resetBroadcastUi(): void {
  preview.srcObject = null;
  setState('idle', 'idle');
  shareBtn.hidden = true;
  currentPublisher = null;
  currentSession = null;
  nsRequestId = null;
  nsBadgeState = { tone: 'idle', detail: 'PUBLISH_NAMESPACE not sent' };
  setupBadgeState = { tone: 'idle', detail: 'No session' };
  currentConnection = null;
  currentSessionTrack = null;
  currentTransport = null;
  setText('conn-draft', String(broadcastDraft));
  liveSinceMs = null;
  lastSample = { t: 0, frames: 0, chunks: 0, vBytes: 0, aBytes: 0 };
  setBroadcasting(false);
}

/** While a broadcast runs, the source button is its Stop. */
function setBroadcasting(on: boolean): void {
  startCameraBtn.classList.toggle('live', on);
  const label = on ? 'Stop the broadcast' : 'Start a broadcast';
  startCameraBtn.title = label;
  startCameraBtn.setAttribute('aria-label', label);
  syncSourcePopup();
}

/** The source button opens a menu only while idle, with more than one source. */
function syncSourcePopup(): void {
  if (sourceCount() > 1 && !startCameraBtn.classList.contains('live')) {
    startCameraBtn.setAttribute('aria-haspopup', 'menu');
  } else {
    startCameraBtn.removeAttribute('aria-haspopup');
  }
}
