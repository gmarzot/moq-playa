/**
 * G5 Player
 *
 * Plays LOC and CMAF through the relay and instruments what it sees: a metrics
 * row of health counters, three charts on one shared time axis, the catalog,
 * and a transport panel. Built on openmoq/moq-playa; the engine is
 * theirs, the instrument is not.
 */

import { Player, pickCaptureTime } from '@openmoq/playa';
import { findAnalyticsRequest } from '@openmoq/player';
import type { MetricSet, ServerSessionReport, SessionTrackGroups } from '@openmoq/player';
import type { StreamStatsTotals, TransportInfo } from '@openmoq/webtransport';
import type { CaptureTimeSource } from '@openmoq/playa';
import { initBuildInfo } from '../shared/build-info.js';
import { analyticsReporterFromQuery } from '../shared/analytics-reporter.js';
import { namespace, certHash, draftVersion, catalogBootstrap } from '../shared/cert.js';
import { parseCompat } from '../shared/compat.js';
import { orderCatalogForDisplay } from '../shared/msf-order.js';
import {
  FreezeWatch, noteSeq, rebaseSeqs, stallsCell, SETTLE_WINDOW_MS, type ObjSeq,
} from './counters.js';
import {
  catalogIsLive, deliveryTimeoutMs, migrateLatencyQuery, nextLiveState, overlayLine, parseDeliveryTimeout,
  parseLatencySettings, playbackLatency,
  postureLabel, reportedLiveLatencyMs, targetText, timeoutSuits, type LiveState,
} from './latency-settings.js';
import {
  readMdhdTimescale, readSegmentTimeRanges, readTrexDefaults, type TrexDefaults,
} from '../../packages/browser/src/mp4-box.js';

/** The retired latency params as they arrived, when the URL was rewritten without them. */
const migratedLatencyQuery: string | null = (() => {
  const before = location.search;
  const next = migrateLatencyQuery(new URLSearchParams(before));
  if (!next) return null;
  const qs = next.toString();
  history.replaceState(history.state, '', location.pathname + (qs ? `?${qs}` : '') + location.hash);
  return before;
})();

/** `?status=1` shows the playback state over the picture (off by default). */
let showStatus = new URLSearchParams(location.search).get('status') === '1';

/** `?compat=`: opt-in interop for a non-conformant relay (shared/compat.ts). */
const compatParam = parseCompat(new URLSearchParams(location.search).get('compat'));

/** `?locmaf=frame`: LOCMAF tracks through WebCodecs instead of MSE (the default). */
const locmafFrame = new URLSearchParams(location.search).get('locmaf') === 'frame';
/**
 * Analytics on unless `?analytics=0`: publish the Metric Reports a catalog asks for and those the relay
 * reads on .session/analytics (draft-marzot-moq-analytics).
 */
const analyticsFromQuery = (p: URLSearchParams): boolean => p.get('analytics') !== '0';
let analyticsSetting = analyticsFromQuery(new URLSearchParams(location.search));
/** `?analyticsUserId=`, `?analyticsCountry=`, `?analyticsRegion=`: reporter fields for Metric Reports. */
const pageReporter = analyticsReporterFromQuery(new URLSearchParams(location.search), 'G5 Player');
/** G5 starts from the current group unless `?warmStart=0`. */
const warmStart = new URLSearchParams(location.search).get('warmStart') !== '0';
/** Media recovers in a background tab unless `?autoResume=0`. */
const autoResume = new URLSearchParams(location.search).get('autoResume') !== '0';

/** The playback settings a query sets; they apply to a running session without a reload. */
function playbackParams(p: URLSearchParams) {
  const positiveMs = (name: string): number | undefined => {
    const v = Number(p.get(name));
    return Number.isFinite(v) && v > 0 ? v : undefined;
  };
  const catchUp = Number(p.get('catchUp'));
  return {
    targetLatencyMs: parseLatencySettings(p).targetLatencyMs,
    renderCushionFloorMs: positiveMs('cushion'),
    renderCushionMaxMs: positiveMs('cushionMax'),
    catchUpRate: Number.isFinite(catchUp) && catchUp >= 1 ? catchUp : undefined,
    debug: p.get('debug') === '1',
  };
}
const initialPlayback = playbackParams(new URLSearchParams(location.search));

/** `?catchUp=1.1`: max playback rate for chasing the catalog targetLatency (>= 1). */
let catchUpRate = initialPlayback.catchUpRate;

/** `?targetLatency=MS`: Target latency, the catalog's when absent. The catch-up set
 *  point and the adaptive floor; on CMAF also where live-edge and gap-jump seeks land. */
let targetLatencyOverrideMs = initialPlayback.targetLatencyMs;

/** `?cushion=MS` / `?cushionMax=MS`: LOC render-cushion floor and cap. */
let renderCushionFloorMs = initialPlayback.renderCushionFloorMs;
let renderCushionMaxMs = initialPlayback.renderCushionMaxMs;

/** `?deliveryTimeout=MS`: overrides the delivery timeout the latency settings give; 0 sends none. */
const deliveryTimeoutOverride = parseDeliveryTimeout(new URLSearchParams(location.search));

/** `?debug=1`: engine debug logging, MSE adapter tracing, and media-element
 *  events mirrored into the on-page log. */
let debug = initialPlayback.debug;

/** Applies a query's playback settings to the running player, throwing if it rejects them; null until it exists. */
let applyPlaybackQuery: ((query: URLSearchParams) => void) | null = null;

/** The gear popup's hooks for quick choices made outside its fields. */
let gearPopup: { closeUnlessEditing(): void } | null = null;

/** Fatal media errors only a fresh tune-in recovers: wedged element, unrecoverable gap, dead pipeline. */
const REJOIN_CODES = new Set([0x1102, 0x1104, 0x1105]);
/** This tab's automatic rejoins, at most REJOIN_MAX in REJOIN_WINDOW_MS. */
const REJOIN_KEY = 'g5-rejoins';
const REJOIN_REASON_KEY = 'g5-rejoin-reason';
const REJOIN_MAX = 3;
const REJOIN_WINDOW_MS = 10 * 60_000;

const VOLUME_KEY = 'g5-volume';
const MUTED_KEY = 'g5-muted';
/** This tab's last volume and mute choice; survives its reloads. */
const storedAudio: { volume?: number; muted?: boolean } = (() => {
  try {
    const raw = sessionStorage.getItem(VOLUME_KEY);
    const volume = raw === null ? NaN : Number(raw);
    const muted = sessionStorage.getItem(MUTED_KEY);
    return {
      ...(Number.isFinite(volume) && volume >= 0 && volume <= 1 ? { volume } : {}),
      ...(muted === '1' || muted === '0' ? { muted: muted === '1' } : {}),
    };
  } catch { return {}; }
})();

/** `?congestionControl=low-latency|throughput`: the QUIC hint, and the posture
 *  (latency-settings.ts): Low latency holds the target; Browser default and Smooth
 *  (`throughput`) let the buffer grow. Unset leaves the browser default. */
const congestionControl = parseLatencySettings(new URLSearchParams(location.search)).congestionControl;
import { resolveRelayEndpoint, onDiscoveryAttempt } from '../shared/relay-endpoint.js';
import { attachRelayPicker, DEFAULT_RELAY } from '../shared/relay-list.js';
import { attachSettingsPopup, rememberOpen, rememberedOpen, storeOpen } from '../shared/settings-popup.js';
import '../shared/settings-popup.css';
import { copyOnClick } from '../shared/copyable.js';
import { mountSessionTrackPanes } from '../shared/session-track-panes.js';
import { SparkSeries, drawSparkline } from '../shared/sparkline.js';
import { setBadge } from '../shared/status-badge.js';
import { LogPanel } from '../shared/log.js';
import { describeControlMessage } from '../shared/control-message-log.js';
import type { BadgeTone } from '../shared/status-badge.js';
import type { SubscriptionStatus } from '@openmoq/playa';
import type { Level } from '@openmoq/playa';
import { ClockDriftEstimator, clockAheadMs, shownLatencyMs } from '../shared/clock-drift.js';
import { ClockReference, describeClockOffset, pageTimerLagMs, wallMsAt } from '../shared/clock-sync.js';

// ─── DOM refs & helpers ─────────────────────────────────────────────

const playBtn = document.getElementById('play-btn') as HTMLButtonElement;
const seekBar = document.getElementById('seek') as HTMLInputElement;
const timeDisplay = document.getElementById('time')!;
const volumeBar = document.getElementById('volume') as HTMLInputElement;
const muteBtn = document.getElementById('mute-btn') as HTMLButtonElement;
const qualitySelect = document.getElementById('quality') as HTMLSelectElement;
const viewSelect = document.getElementById('view') as HTMLSelectElement;
const audioSelect = document.getElementById('audio') as HTMLSelectElement;
const langSelect = document.getElementById('lang') as HTMLSelectElement;
const menuBtn = document.getElementById('menu-btn') as HTMLButtonElement;
const menu = document.getElementById('menu')!;
function setMenuOpen(open: boolean): void {
  menu.hidden = !open;
  menuBtn.setAttribute('aria-expanded', String(open));
  if (open) setVolumePopOpen(false);
}
const popMuteBtn = document.getElementById('pop-mute') as HTMLButtonElement;
const volumeGroup = muteBtn.parentElement!;
/** Phone width: the speaker opens a volume popup that holds the mute toggle. */
const phoneBar = window.matchMedia('(max-width: 600px)');
function setVolumePopOpen(open: boolean): void {
  volumeGroup.classList.toggle('open', open);
  if (phoneBar.matches) muteBtn.setAttribute('aria-expanded', String(open));
  if (open) setMenuOpen(false);
}

// ─── Theme ───────────────────────────────────────────────────────────

const THEME_KEY = 'g5-theme';
const themeBtn = document.getElementById('theme-btn') as HTMLButtonElement;
const prefersLight = matchMedia('(prefers-color-scheme: light)');
/** The tapped theme; null follows the OS preference. */
let themeChoice: 'dark' | 'light' | null = null;

/** Chart colours from the CSS tokens of the same names, re-read on a theme change. */
const chartColors = { grid: '', loss: '', max: '', p50: '', p95: '', jitter: '', audio: '', video: '', value: '' };
/** Series line width in CSS px, from `--chart-line`. */
let chartLine = 1;

const osTheme = (): 'dark' | 'light' => (prefersLight.matches ? 'light' : 'dark');

/** Sets `data-theme` and the toggle's label from the choice, else the OS preference. */
function applyTheme(): void {
  const theme = themeChoice ?? osTheme();
  document.documentElement.dataset.theme = theme;
  themeBtn.title = `Switch to the ${theme === 'dark' ? 'light' : 'dark'} theme`;
  themeBtn.setAttribute('aria-label', themeBtn.title);
  const css = getComputedStyle(document.documentElement);
  for (const k of Object.keys(chartColors) as Array<keyof typeof chartColors>) {
    chartColors[k] = css.getPropertyValue(`--${k}`).trim();
  }
  chartLine = parseFloat(css.getPropertyValue('--chart-line')) || 1;
}

{
  let stored: string | null = null;
  try { stored = localStorage.getItem(THEME_KEY); } catch { /* storage unavailable */ }
  themeChoice = stored === 'dark' || stored === 'light' ? stored : null;
  applyTheme();
  // A tap back to the OS theme clears the choice, so the page follows the OS again.
  themeBtn.addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    themeChoice = next === osTheme() ? null : next;
    try {
      if (themeChoice) localStorage.setItem(THEME_KEY, themeChoice);
      else localStorage.removeItem(THEME_KEY);
    } catch { /* storage unavailable */ }
    applyTheme();
  });
  prefersLight.addEventListener('change', () => { if (!themeChoice) applyTheme(); });
}
const stateBadge = document.getElementById('state')!;
const statusStats = document.getElementById('status-stats')!;
const statusOverlay = document.getElementById('status-overlay')!;
statusOverlay.hidden = !showStatus;
/** Shows or hides the status overlay without a reload. */
function setShowStatus(on: boolean): void {
  showStatus = on;
  statusOverlay.hidden = !on;
}
const diagGrid = document.getElementById('diag-grid')!;
const advGrid = document.getElementById('adv-grid')!;
const advPanel = document.getElementById('adv-panel') as HTMLDetailsElement;
const latSpark = document.getElementById('lat-spark') as HTMLCanvasElement;
const jitSpark = document.getElementById('jit-spark') as HTMLCanvasElement;
const cusSpark = document.getElementById('cus-spark') as HTMLCanvasElement;
const cusAVal = document.getElementById('cus-a')!;
const cusVVal = document.getElementById('cus-v')!;
const cusDVal = document.getElementById('cus-d')!;
const cusTarget = document.getElementById('cus-target')!;
const cusCushion = document.getElementById('cus-cushion')!;
const latVal = document.getElementById('lat-val')!;
const latP95 = document.getElementById('lat-p95')!;
const latMax = document.getElementById('lat-max')!;
const latScreen = document.getElementById('lat-screen')!;
const latKind = document.getElementById('lat-kind')!;
const latLabel = document.getElementById('lat-label')!;
const jitVal = document.getElementById('jit-val')!;
const catalogPanel = document.getElementById('catalog-panel')!;
const catMeta = document.getElementById('cat-meta')!;
const catSize = document.getElementById('cat-size')!;
const catTracks = document.getElementById('cat-tracks')!;
const catJson = document.getElementById('cat-json')!;
const catToggle = document.getElementById('cat-toggle') as HTMLButtonElement;
const catView = document.getElementById('cat-view') as HTMLButtonElement;
const setupBadge = document.getElementById('setup-badge')!;
const nsBadge = document.getElementById('ns-badge')!;
const catBadge = document.getElementById('cat-badge')!;
const catCopy = document.getElementById('cat-copy') as HTMLButtonElement;
const logCopy = document.getElementById('log-copy') as HTMLButtonElement;
const layoutEl = document.getElementById('layout')!;
const catalogShown = (): boolean => !layoutEl.classList.contains('cat-hidden');
const logPanelEl = document.getElementById('log-panel') as HTMLDetailsElement;
const logEl = document.getElementById('log')!;
// Transport metrics and logs start collapsed; each keeps this tab's choice across reloads.
rememberOpen(advPanel, 'g5-transport-open');
rememberOpen(logPanelEl, 'g5-log-open');
const logPanel = new LogPanel(logPanelEl, logEl);
const playerContainer = document.getElementById('player-container')!;

const setText = (id: string, value: string): void => {
  const el = document.getElementById(id);
  if (el) el.textContent = value;
};

/** Metrics-row hover text. */
/** The fields of the engine's AudioRepairStats this page reads. */
interface RepairStats {
  readonly filled: number;
  readonly failed: number;
  readonly fetches: number;
  readonly fetchesFilled: number;
  readonly fetchesFailed: number;
  readonly fillP50Ms: number | null;
  readonly fillMaxMs: number | null;
}

const CELL_TIPS: Record<string, string> = {
  'ttff': 'Connection start to first frame drawn.',
  'bitrate a/v': 'Received kbps, audio/video.',
  'reorder a/v': 'Out-of-order arrivals, audio/video, not counting audio recovered by FETCH. Small: slowest to settle.',
  'lag': 'Worst page stall. Hundreds of ms: page blocked or throttled.',
  'clk drift': 'Publisher clock vs this browser, ms/min. Removed from the latency chart once steady.',
  'slowest t/a/d': 'Slowest object: transfer / assembly / dispatch ms. Small: its size.',
  'resyncs': 'A/V sync reference re-anchored.',
  'underruns': 'Audio ran dry. Small: total silence.',
  'late/snap': 'Audio dropped late before decode / snapped to the live edge.',
  'dropped': "Video frames the browser didn't draw.",
  'obj lost a/v': 'Objects that never arrived, audio/video. Fixed by FETCH: audio datagrams lost in transit and recovered with FETCH when the buffer adapts (Browser default or Smooth); they are not counted as lost.',
  'stalls': 'Time playback was interrupted.',
};

/** Tooltips for the Transport Metrics cells. */
const TRANSPORT_TIPS: Record<string, string> = {
  'protocol': 'MoQT version agreed for this WebTransport session.',
  'congestion': 'Congestion control the browser reports for this connection.',
  'datagrams': 'Whether this connection can carry datagrams.',
  'max datagram': 'Largest datagram this connection can send.',
  'streams in/out': 'WebTransport streams open now: from the relay / to the relay.',
  'unread': 'Bytes received on open streams and not yet read by the player.',
  'unacked': 'Bytes sent on open streams and not yet acknowledged.',
  'rtt smoothed': 'Smoothed round-trip time.',
  'rtt min': 'Lowest round-trip time seen.',
  'rtt latest': 'Latest round-trip sample.',
  'rtt var': 'Round-trip time variation.',
  'pkts lost': 'Packets declared lost on this connection.',
  'pkts rx/tx': 'Packets received / sent.',
  'bytes rx': 'Bytes received on this connection.',
  'bytes tx': 'Bytes sent on this connection.',
  'goodput': 'Received rate on the wire, all streams and MoQT overhead included.',
  'cwnd': 'Congestion window for this connection.',
  'in flight': 'Bytes sent and not yet acknowledged.',
  'send rate': 'Estimated rate the sender can send at.',
  'streams made': 'WebTransport streams created: from the relay / to the relay.',
  'session': 'Session state.',
  'audio repair': 'FETCH requests to recover lost audio: sent / filled / failed.',
  'repair fill': 'Time to fill a repair FETCH: p50 / max.',
};

function log(msg: string): void {
  const ts = new Date().toLocaleTimeString('en-US', {
    hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3,
  });
  logPanel.append(`[${ts}] ${msg}\n`);
}

// ─── Settings popup ──────────────────────────────────────────────────

{
  /** Rewritten on apply. Every other param in the URL is carried over, so
   *  multi-valued and unlisted ones (nsField) survive a round trip. */
  const MANAGED = ['url', 'ns', 'v', 'targetLatency', 'congestionControl',
    'catalogBootstrap', 'warmStart', 'autoResume', 'authority', 'hash', 'analytics', 'status', 'debug'];
  /** Applied to the running session without a reload. */
  const LIVE_KEYS = ['targetLatency', 'analytics', 'debug', 'status'];

  const byId = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
  const fUrl = byId<HTMLInputElement>('s-url');
  const relayPicker = attachRelayPicker(fUrl);
  const fNs = byId<HTMLInputElement>('s-ns');
  const fV = byId<HTMLSelectElement>('s-v');
  const fTarget = byId<HTMLInputElement>('s-target');
  const fBootstrap = byId<HTMLSelectElement>('s-bootstrap');
  const fWarmStart = byId<HTMLInputElement>('s-warm-start');
  const fAutoResume = byId<HTMLInputElement>('s-auto-resume');
  const fCc = byId<HTMLSelectElement>('s-cc');
  const fAuthority = byId<HTMLInputElement>('s-authority');
  const fHash = byId<HTMLInputElement>('s-hash');
  const fAnalytics = byId<HTMLInputElement>('s-analytics');
  const fStatus = byId<HTMLInputElement>('s-status');
  const fDebug = byId<HTMLInputElement>('s-debug');
  const advSec = byId<HTMLDetailsElement>('s-adv');

  function populate(): void {
    const p = new URLSearchParams(location.search);
    fUrl.value = p.get('url') ?? '';
    relayPicker.sync();
    fNs.value = p.get('ns') ?? '';
    const v = p.get('v') ?? '';
    // A draft the picker no longer offers stays selected, so applying other settings keeps it.
    if (v && ![...fV.options].some((o) => o.value === v)) fV.add(new Option(`Draft ${v}`, v));
    fV.value = v;
    fTarget.value = p.get('targetLatency') ?? '';
    fBootstrap.value = p.get('catalogBootstrap') ?? '';
    fWarmStart.checked = p.get('warmStart') !== '0';
    fAutoResume.checked = p.get('autoResume') !== '0';
    fCc.value = p.get('congestionControl') ?? '';
    fAuthority.value = p.get('authority') ?? '';
    fHash.value = p.get('hash') ?? '';
    fAnalytics.checked = p.get('analytics') !== '0';
    fStatus.checked = p.get('status') === '1';
    fDebug.checked = p.get('debug') === '1';
    // Unless this tab chose otherwise, Advanced opens when anything in it is set.
    if (rememberedOpen('g5-settings:advanced') === null && MANAGED.slice(MANAGED.indexOf('targetLatency')).some((k) => p.has(k))) advSec.open = true;
  }

  /** The query the fields describe; every unmanaged param carries over. */
  function fieldsQuery(): URLSearchParams {
    const next = new URLSearchParams(location.search);
    for (const k of MANAGED) next.delete(k);
    // A blank field means "use the default", and a default is never written —
    // the URL stays short enough to paste.
    const set = (k: string, v: string): void => { if (v) next.set(k, v); };
    set('url', fUrl.value.trim());
    const ns = fNs.value.trim();
    if (ns && ns !== 'live') next.set('ns', ns);
    set('v', fV.value);
    set('targetLatency', fTarget.value.trim());
    set('catalogBootstrap', fBootstrap.value);
    if (!fWarmStart.checked) next.set('warmStart', '0');
    if (!fAutoResume.checked) next.set('autoResume', '0');
    set('congestionControl', fCc.value);
    set('authority', fAuthority.value.trim());
    set('hash', fHash.value.trim());
    if (!fAnalytics.checked) next.set('analytics', '0');
    if (fStatus.checked) next.set('status', '1');
    if (fDebug.checked) next.set('debug', '1');
    return next;
  }
  const changedKeys = (next: URLSearchParams): string[] => {
    const cur = new URLSearchParams(location.search);
    return MANAGED.filter((k) => JSON.stringify(cur.getAll(k)) !== JSON.stringify(next.getAll(k)));
  };
  /** Playback keys and the overlay apply in place; anything else needs a new session. */
  const inPlace = (changed: string[]): boolean =>
    changed.every((k) => LIVE_KEYS.includes(k)) && (changed.every((k) => k === 'status') || applyPlaybackQuery !== null);

  /** Applies `next`, in place when it can; returns false when a rejected update leaves the popup open. */
  function applyQuery(next: URLSearchParams, forceReload: boolean): boolean {
    const qs = next.toString();
    const href = location.pathname + (qs ? `?${qs}` : '');
    const changed = changedKeys(next);
    const playback = changed.some((k) => k !== 'status');
    if (changed.length && !forceReload && inPlace(changed)) {
      if (playback) {
        try {
          applyPlaybackQuery!(next);
        } catch (err) {
          log(`Settings not applied: ${(err as Error).message}`);
          return false;
        }
      }
      history.replaceState(history.state, '', href + location.hash);
      if (changed.includes('status')) setShowStatus(next.get('status') === '1');
    } else if (changed.length || forceReload) {
      location.href = href;
    }
    return true;
  }

  const popup = attachSettingsPopup({
    button: menuBtn,
    popup: menu,
    applyButton: byId<HTMLButtonElement>('set-apply'),
    cancelButton: byId<HTMLButtonElement>('set-cancel'),
    advanced: advSec,
    storageKey: 'g5-settings',
    pending: () => {
      const changed = changedKeys(fieldsQuery());
      return changed.length === 0 ? 'none' : inPlace(changed) ? 'live' : 'reload';
    },
    onOpen: populate,
    onApply: (forceReload) => { if (applyQuery(fieldsQuery(), forceReload)) popup.close(); },
  });
  gearPopup = {
    // A quick choice closes the popup unless other edits are still pending in it.
    closeUnlessEditing: () => {
      if (changedKeys(fieldsQuery()).length === 0) popup.close();
      else popup.refresh();
    },
  };

}

/** Copy to the clipboard, confirming in the button itself. */
function wireCopy(btn: HTMLButtonElement, text: () => string): void {
  btn.addEventListener('click', async () => {
    const restore = btn.textContent;
    try {
      await navigator.clipboard.writeText(text());
      btn.textContent = 'copied';
    } catch {
      // Denied permission, or no clipboard outside a secure context.
      btn.textContent = 'blocked';
    }
    setTimeout(() => { btn.textContent = restore; }, 1200);
  });
}

function formatTime(ms: number): string {
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, '0')}`;
}

// ─── Main ───────────────────────────────────────────────────────────
// Explicit ?url= is used as-is; otherwise the shared discovery probes the
// page host's common endpoint paths and, when none answers, falls back to the
// default relay. A failing explicit ?url= renders the diagnostic and stops —
// no rethrow, no unhandled page error.

async function main(): Promise<void> {
  initBuildInfo(log);
  /** Draws the catalog panel from the latest state; set once the catalog code is ready. */
  let renderCatalogView = (): void => {};
  const setCatalogHidden = (hidden: boolean): void => {
    layoutEl.classList.toggle('cat-hidden', hidden);
    catToggle.setAttribute('aria-pressed', String(!hidden));
    catToggle.title = hidden ? 'Show the catalog' : 'Hide the catalog';
    if (!hidden) renderCatalogView();
  };
  // Hidden unless shown in this tab; set before relay discovery awaits.
  setCatalogHidden(rememberedOpen('g5-catalog-open') !== true);
  catToggle.addEventListener('click', () => {
    const hidden = !layoutEl.classList.contains('cat-hidden');
    setCatalogHidden(hidden);
    storeOpen('g5-catalog-open', !hidden);
  });
  if (migratedLatencyQuery !== null) {
    log(`URL: retired latency params rewritten (${migratedLatencyQuery} → ${location.search || 'none'})`);
  }
  try {
    const reason = sessionStorage.getItem(REJOIN_REASON_KEY);
    if (reason !== null) {
      sessionStorage.removeItem(REJOIN_REASON_KEY);
      log(`Rejoined live after a fatal playback error: ${reason}`);
    }
  } catch { /* storage unavailable */ }
  log('Discovering relay endpoint...');
  onDiscoveryAttempt((url, outcome) => log(`  probe ${url}: ${outcome}`));
  let relayUrl: string;
  try {
    relayUrl = await resolveRelayEndpoint();
  } catch (err) {
    if (new URLSearchParams(location.search).get('url')) {
      log(`Fatal: ${(err as Error).message}`);
      stateBadge.textContent = 'error';
      stateBadge.className = 'state-badge error';
      return;
    }
    log(`${(err as Error).message}; using ${DEFAULT_RELAY}`);
    relayUrl = DEFAULT_RELAY;
  }

  // ── Create Player ─────────────────────────────────────────────────

  // Engine-level options reach MoqtPlayer only via moqtPlayerConfig.
  const engineConfig = {
    ...(catalogBootstrap ? { catalogBootstrap } : {}),
    ...(warmStart ? { warmStartCurrentGroup: true } : {}),
    ...(autoResume ? {} : { autoResume: false }),
    ...(catchUpRate ? { maxCatchUpRate: catchUpRate } : {}),
    ...(renderCushionFloorMs ? { renderCushionFloorMs } : {}),
    ...(renderCushionMaxMs ? { renderCushionMaxMs } : {}),
    ...(debug ? { logLevel: 'debug' as const } : {}),
    ...(compatParam.compat.length ? { compat: compatParam.compat } : {}),
    ...(locmafFrame ? { locmafDecoding: 'frame' as const } : {}),
    analytics: analyticsSetting,
    analyticsReporter: pageReporter.reporter,
    // Reports on .session/analytics when the relay asks; ?analytics=0 turns these off too.
    sessionAnalytics: true,
    // SUB_NS: report the namespace and re-establish when it is published again.
    followNamespace: true,
  };
  if (compatParam.unknown.length) log(`Ignoring unknown compat: ${compatParam.unknown.join(', ')}`);
  for (const problem of pageReporter.problems) log(`Analytics: ${problem}`);
  /** Compat activity, logged when it changes (the engine's own warnings go to the console). */
  let compatReported = '';
  const reportCompat = (): void => {
    const unanswered: number = (player as any).engine?.connection?.unansweredUpdateCount ?? 0;
    if (!compatParam.compat.length && !unanswered) return;
    const credit = (player as any).engine?.connection?.session?.uncappedRequestCredit;
    const flagged = compatParam.compat.length
      ? `requests sent without credit ${credit?.requests ?? 0}`
        + (credit?.active ? ' (relay has granted none)' : '')
        + ` · empty media objects skipped ${(player as any).engine?.emptyMediaObjectsSkipped ?? 0}`
      : '';
    // Tolerated by default: the relay ended a subscription before answering its updates.
    const line = [flagged, unanswered ? `updates left unanswered by PUBLISH_DONE ${unanswered}` : '']
      .filter(Boolean).join(' · ');
    if (line === compatReported) return;
    compatReported = line;
    log(`compat: ${line}`);
  };
  /** `?debug=1`: each control message where it crosses the wire. */
  const noteControlMessage = (e: { type: string; message?: unknown }): void => {
    if (!debug || (e.type !== 'control_message_created' && e.type !== 'control_message_parsed')) return;
    log(`MOQT ${e.type === 'control_message_created' ? 'send' : 'recv'}: ${describeControlMessage(e.message)}`);
  };
  /** The latency options in force; the catalog target fills an adaptive floor once known. */
  let latency = playbackLatency({ targetLatencyMs: targetLatencyOverrideMs, congestionControl });
  const startLatency = latency;
  /** The e2e latency the status tick last measured, for Metric Reports; null when unmeasured. */
  let liveLatencyForReportsMs: number | null = null;
  const player = new Player(playerContainer, {
    url: relayUrl,
    namespace,
    autoplay: true,
    pauseWhenHidden: true,
    ...storedAudio,
    ...(certHash ? { certHash } : {}),
    ...(draftVersion ? { draftVersion } : {}),
    ...(congestionControl ? { congestionControl } : {}),
    ...(startLatency.targetLatencyMs ? { targetLatencyMs: startLatency.targetLatencyMs } : {}),
    ...(startLatency.latencyMode === 'smooth' ? { latencyMode: 'smooth' as const } : {}),
    ...(startLatency.smoothCeilingMs ? { smoothCeilingMs: startLatency.smoothCeilingMs } : {}),
    ...(startLatency.smoothFloorMs !== undefined ? { smoothFloorMs: startLatency.smoothFloorMs } : {}),
    moqtPlayerConfig: {
      ...engineConfig, onQlogEvent: noteControlMessage, analyticsLiveLatencyMs: () => liveLatencyForReportsMs,
    },
  });
  const optionSummary = Object.entries({
    ...engineConfig, ...startLatency,
  })
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}=${typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v)}`)
    .join(' ');
  if (optionSummary) log(`Options: ${optionSummary}`);

  // ── Wire Events ───────────────────────────────────────────────────

  // Playing with no new frame on screen for FROZEN_AFTER_MS reads "frozen", not live,
  // until frames have kept coming for FROZEN_AFTER_MS.
  const FROZEN_AFTER_MS = 1_000;
  const FRAME_RUN_GAP_MS = 500;
  let lastFrameShownMs: number | null = null;
  let frameRunSinceMs = 0;
  let pictureFrozenSinceMs: number | null = null;
  /** A return that resumed delivery paused while hidden, until its first frame. */
  let rejoinAtMs: number | null = null;
  /** CMAF: media time of the first frame presented after the return. */
  let rejoinFirstMediaSec: number | null = null;
  const noteFrameShown = (nowMs: number, mediaTimeSec?: number): void => {
    if (lastFrameShownMs === null || nowMs - lastFrameShownMs > FRAME_RUN_GAP_MS) frameRunSinceMs = nowMs;
    lastFrameShownMs = nowMs;
    if (rejoinAtMs !== null) {
      // CMAF presents the old picture again on return: the first new frame has another media time.
      if (mediaTimeSec !== undefined) {
        rejoinFirstMediaSec ??= mediaTimeSec;
        if (mediaTimeSec === rejoinFirstMediaSec) return;
      }
      log(`Rejoined live: first frame ${((nowMs - rejoinAtMs) / 1000).toFixed(1)} s after return`);
      rejoinAtMs = null;
      rejoinFirstMediaSec = null;
    }
  };
  /** From the catalog's isLive; null before the first catalog. */
  let liveState: LiveState | null = null;
  /** The settings log line's target, e.g. "target 205 ms (catalog)". */
  let targetLabel = targetText(targetLatencyOverrideMs, undefined);
  const renderStateBadge = (): void => {
    const state = player.state;
    const frozen = state === 'playing' && pictureFrozenSinceMs !== null;
    const ended = liveState === 'ended' && state !== 'error';
    const vod = liveState === 'vod' && state === 'playing' && !frozen;
    stateBadge.textContent = ended ? 'ended' : frozen ? 'frozen' : state === 'playing' ? (vod ? 'vod' : 'live') : state;
    stateBadge.title = ended ? "The catalog's isLive turned false: the broadcast ended"
      : vod ? "The catalog's isLive is false" : '';
    // VOD and ENDED stay neutral; green is live playback.
    stateBadge.className = `state-badge ${ended ? 'ended' : frozen ? 'loading' : vod ? 'vod' : state}`;
  };
  /** Audio and video buffered ahead and the target in force (ms), from the UI tick. */
  let overlayAudioMs: number | null = null;
  let overlayVideoMs: number | null = null;
  let overlayTargetMs: number | null = null;
  /** The player's own starting target, when neither the viewer nor the catalog sets one. */
  let overlayDefaultInitialMs: number | null = null;
  const renderOverlayLine = (): void => {
    if (!showStatus) return;
    const typed = targetLatencyOverrideMs;
    const catalogMs = catalogTargetLatencyMs || undefined;
    let line = overlayLine({
      targetMs: overlayTargetMs,
      initialMs: typed ?? catalogMs ?? overlayDefaultInitialMs,
      initialSource: typed !== undefined ? 'manual' : catalogMs !== undefined ? 'catalog' : 'default',
      cc: congestionControl, audioMs: overlayAudioMs, videoMs: overlayVideoMs,
    });
    const r = repairStats();
    if (r && r.fetches > 0) {
      line += ` · repairs: ${r.fetchesFilled}/${r.fetches}${r.fillP50Ms === null ? '' : ` fill ${fmtFillMs(r)}`}`;
    }
    statusStats.textContent = line;
  };
  /** Per UI tick. `stalledSinceMs`: the freeze watch's verdict (engine stall, MSE playhead). */
  const updatePictureFrozen = (nowMs: number, hidden: boolean, stalledSinceMs: number | null): void => {
    if (hidden) {
      // A hidden page draws nothing; its return starts a fresh wait.
      if (lastFrameShownMs !== null) lastFrameShownMs = frameRunSinceMs = nowMs;
      if (pictureFrozenSinceMs === null) return;
      pictureFrozenSinceMs = null;
    } else if (pictureFrozenSinceMs === null) {
      if (player.state !== 'playing' || lastFrameShownMs === null) return;
      if (stalledSinceMs === null && nowMs - lastFrameShownMs <= FROZEN_AFTER_MS) return;
      pictureFrozenSinceMs = Math.min(stalledSinceMs ?? Infinity, lastFrameShownMs);
    } else {
      const moving = stalledSinceMs === null && lastFrameShownMs !== null
        && nowMs - lastFrameShownMs <= FRAME_RUN_GAP_MS && nowMs - frameRunSinceMs >= FROZEN_AFTER_MS;
      if (player.state === 'playing' && !moving) return;
      if (moving) log(`Picture was frozen for ${((nowMs - pictureFrozenSinceMs) / 1000).toFixed(1)} s`);
      pictureFrozenSinceMs = null;
    }
    renderStateBadge();
  };

  player.on('statechange', ({ state }) => {
    if (state !== 'playing') pictureFrozenSinceMs = null;
    renderStateBadge();
    if (state === 'error') {
      setupBadgeState = { tone: 'bad', detail: 'Session ended in a fatal error' };
      nsBadgeState = { tone: 'idle', detail: 'No namespace subscription: the session ended' };
    }
  });

  // ── MoQT state badges ─────────────────────────────────────────────
  // SETUP is the session; each FWD is one SUBSCRIBE: grey none or awaiting
  // SUBSCRIBE_OK, yellow Forward State 0, green objects arriving, grey-green no object for a second.

  let setupBadgeState: { tone: BadgeTone; detail: string } = { tone: 'idle', detail: 'No session' };
  /** The catalog SUBSCRIBE can be accepted long before any catalog arrives. */
  let catalogArrived = false;
  /** The catalog's own label; a refusal or a failure shows in its place. */
  const catalogWaitingText = catMeta.textContent ?? '';
  let catalogLabelText = catalogWaitingText;
  const renderCatalogStatus = (): void => {
    if (!catalogShown()) return;
    const retry = (player as any).engine?.catalogRetry;
    let text = catalogLabelText;
    let color = text === catalogWaitingText ? 'var(--badge-idle-fg)' : '';
    let detail = '';
    if (player.state === 'error' && !catalogArrived) {
      text = 'failed';
      color = 'var(--badge-bad-fg)';
    } else if (retry) {
      const inSec = Math.ceil((retry.retryAtMs - Date.now()) / 1000);
      text = inSec > 0 ? `relay busy, retrying in ${inSec} s` : 'relay busy, retrying';
      color = 'var(--badge-wait-fg)';
      detail = `catalog SUBSCRIBE refused: ${retry.reason} (code=0x${retry.code.toString(16)})`;
    }
    if (catMeta.textContent !== text) catMeta.textContent = text;
    catMeta.style.color = color;
    catMeta.title = detail;
  };
  let catalogWaitSinceMs: number | null = null;
  let catalogWaitLogged = false;
  let lastCatalogPhase: string | null = null;
  // Catalog retrieval steps worth a log line; the normal join passes through
  // 'joining' and 'fetching' too briefly to report.
  const CATALOG_PHASE_TEXT: Record<string, string> = {
    joining: 'Joining FETCH sent with the SUBSCRIBE',
    fetching: 'FETCH for the catalog in flight',
    'empty-wait': 'the relay reported the track empty; waiting on the subscription',
    'await-first-payload': 'FETCH completed without a catalog; waiting on the subscription',
    'await-newer-head': 'waiting for a newer catalog group',
    'fallback-legacy': 'falling back to subscribe-only retrieval',
    fatal: 'catalog retrieval failed',
  };
  const QUIET_CATALOG_PHASES = new Set(['idle', 'joining', 'fetching', 'ready', 'live', 'aborted']);
  // SUB_NS follows the namespace: yellow sent, accepted or withdrawn; green published; red refused.
  let nsBadgeState: { tone: BadgeTone; detail: string } = { tone: 'idle', detail: 'SUBSCRIBE_NAMESPACE not sent' };
  const NS_TONE: Record<string, BadgeTone> = {
    pending: 'wait', listening: 'wait', published: 'ok', withdrawn: 'wait', refused: 'bad',
  };
  /** Last data object per media type, for a subscription gone silent. */
  const lastArrivalMs: { video?: number; audio?: number } = {};
  const SILENT_MS = 1_000;
  /** Silence is counted from the resume, not across the pause. */
  let resumedAtMs = -Infinity;
  player.on('play', () => { resumedAtMs = performance.now(); });
  /** Last arrival of a Forward State 1 subscription silent past SILENT_MS while playing, else null. */
  const quietSinceMs = (sub: SubscriptionStatus, nowMs: number): number | null => {
    if (!sub.established || !sub.forward || player.state !== 'playing') return null;
    const arrived = sub.kind === 'video' || sub.kind === 'audio' ? lastArrivalMs[sub.kind] : undefined;
    if (arrived === undefined) return null;
    const last = Math.max(arrived, resumedAtMs);
    return nowMs - last > SILENT_MS ? last : null;
  };
  /** Quiet FWD spells per media type: the first logged as it starts, ended ones summed once a minute. */
  const QUIET_REPORT_MS = 60_000;
  const quietSpells = {
    video: { sinceMs: null as number | null, logged: false, count: 0, longestMs: 0 },
    audio: { sinceMs: null as number | null, logged: false, count: 0, longestMs: 0 },
  };
  let quietReportAtMs = performance.now();
  const noteQuietSpells = (subs: readonly SubscriptionStatus[], nowMs: number): void => {
    for (const kind of ['video', 'audio'] as const) {
      const q = quietSpells[kind];
      const sub = subs.find((s) => s.kind === kind && s.established && s.forward);
      const sinceMs = sub ? quietSinceMs(sub, nowMs) : null;
      if (sinceMs === null) {
        if (q.sinceMs !== null) {
          q.count++;
          q.longestMs = Math.max(q.longestMs, nowMs - q.sinceMs);
          q.sinceMs = null;
        }
      } else if (q.sinceMs === null) {
        q.sinceMs = sinceMs;
        if (!q.logged) {
          q.logged = true;
          log(`FWD ${kind} quiet: nothing has arrived for ${((nowMs - sinceMs) / 1000).toFixed(1)} s; `
            + `the subscription is in Forward State 1 (SUBSCRIBE reqId=${sub!.requestId})`);
        }
      }
    }
    if (nowMs - quietReportAtMs < QUIET_REPORT_MS) return;
    quietReportAtMs = nowMs;
    for (const kind of ['video', 'audio'] as const) {
      const q = quietSpells[kind];
      if (q.count > 0) {
        log(`FWD ${kind} quiet ${q.count}× in the last ${QUIET_REPORT_MS / 1000} s, longest ${(q.longestMs / 1000).toFixed(1)} s`);
      }
      q.count = 0;
      q.longestMs = 0;
    }
  };
  const subscriptionBadge = (el: HTMLElement, sub: SubscriptionStatus | undefined, nowMs: number): void => {
    if (!sub) { setBadge(el, 'FWD --', 'idle', 'No subscription'); return; }
    const req = `SUBSCRIBE reqId=${sub.requestId}${sub.alias !== null ? ` · alias=${sub.alias}` : ''}`;
    if (!sub.established) { setBadge(el, 'FWD …', 'idle', `${req} sent; awaiting SUBSCRIBE_OK`); return; }
    if (!sub.forward) { setBadge(el, 'FWD 0', 'wait', `${req} · Forward State 0: paused by this player`); return; }
    const last = quietSinceMs(sub, nowMs);
    if (last !== null) {
      setBadge(el, 'FWD 1', 'quiet',
        `${req} · Forward State 1, but nothing has arrived for ${((nowMs - last) / 1000).toFixed(1)}s`);
      return;
    }
    setBadge(el, 'FWD 1', 'ok', `${req} · Forward State 1`);
  };
  /** The catalog step the bootstrap is on. */
  const catalogStep = (phase: string | null): string =>
    phase === null ? 'subscribe-only' : (CATALOG_PHASE_TEXT[phase] ?? phase);
  /** Accepted, forwarding, and no catalog yet. */
  const awaitingCatalog = (sub: SubscriptionStatus | undefined): boolean =>
    !!sub?.established && sub.forward && !catalogArrived;
  /** The catalog panel's status and badges, while it is shown. */
  const showBadges = (nowMs: number): void => {
    if (!catalogShown()) return;
    renderCatalogStatus();
    setBadge(setupBadge, 'SETUP', setupBadgeState.tone, setupBadgeState.detail);
    setBadge(nsBadge, 'SUB_NS', nsBadgeState.tone, nsBadgeState.detail);
    const subs = player.subscriptions;
    const catSub = subs.find((s) => s.kind === 'catalog');
    if (awaitingCatalog(catSub)) {
      setBadge(catBadge, 'FWD 1', 'wait',
        `SUBSCRIBE reqId=${catSub!.requestId} · Forward State 1, but no catalog yet: ${catalogStep(player.catalogBootstrapPhase)}`);
    } else {
      subscriptionBadge(catBadge, catSub, nowMs);
    }
    for (const el of catTracks.querySelectorAll<HTMLElement>('.badge[data-track]')) {
      subscriptionBadge(el, subs.find((s) => s.kind !== 'catalog' && s.trackName === el.dataset['track']), nowMs);
    }
  };
  const renderStatusBadges = (nowMs: number): void => {
    const subs = player.subscriptions;
    noteQuietSpells(subs, nowMs);
    const catSub = subs.find((s) => s.kind === 'catalog');
    const phase = player.catalogBootstrapPhase;
    if (!catalogArrived && phase !== null && phase !== lastCatalogPhase) {
      lastCatalogPhase = phase;
      if (!QUIET_CATALOG_PHASES.has(phase)) {
        log(`Catalog retrieval: ${CATALOG_PHASE_TEXT[phase] ?? phase}`);
      }
    }
    if (awaitingCatalog(catSub)) {
      catalogWaitSinceMs ??= nowMs;
      if (!catalogWaitLogged && nowMs - catalogWaitSinceMs > 5_000) {
        catalogWaitLogged = true;
        log(`No catalog 5s after SUBSCRIBE_OK (${catalogStep(phase)})`);
      }
    }
    showBadges(nowMs);
  };

  const logCongestionControl = (): void => log(`Congestion control: requested `
    + `${congestionControl ?? 'browser default'}, browser applied ${player.congestionControl ?? 'not reported'}`);

  player.on('ready', ({ levels }) => {
    log(`Ready: ${levels.length} quality level(s)`);
    setupBadgeState = { tone: 'ok', detail: 'Session established' };
    logCongestionControl();
    playBtn.disabled = false;
    muteBtn.disabled = false;
    qualitySelect.disabled = false;
    fillQuality(levels);
    fillTrackPickers();
  });

  // The quality ladder is the current view's; a view switch replaces it.
  function fillQuality(levels: readonly Level[]): void {
    qualitySelect.innerHTML = '<option value="auto">Auto</option>';
    for (const level of levels) {
      const opt = document.createElement('option');
      opt.value = String(level.index);
      opt.textContent = `${level.label} (${Math.round(level.bitrate / 1000)}k)`;
      qualitySelect.appendChild(opt);
    }
    qualitySelect.value = player.autoQuality || player.currentLevel < 0 ? 'auto' : String(player.currentLevel);
    qualitySelect.closest<HTMLElement>('.sp-row')!.hidden = levels.length < 2;
  }
  player.on('levelsloaded', ({ levels }) => fillQuality(levels));
  player.on('qualitychange', ({ level, auto }) => { if (!auto) qualitySelect.value = String(level.index); });

  // Program / View / Language pickers, shown only when the catalog offers a choice.
  function fillPicker(sel: HTMLSelectElement, options: ReadonlyArray<[string, string]>, current: string | undefined): void {
    sel.replaceChildren(...options.map(([value, label]) => {
      const opt = document.createElement('option');
      opt.value = value;
      opt.textContent = label;
      return opt;
    }));
    if (current !== undefined) sel.value = current;
    // Menu pickers hide their row; the view picker on the bar hides itself.
    (sel.closest<HTMLElement>('.sp-row') ?? sel).hidden = options.length < 2;
  }
  /** One video view of the catalog: an altGroup within a program (renderGroup). */
  interface CatalogView {
    readonly renderGroup: number | undefined;
    readonly altGroup: number;
    readonly label: string;
    readonly tracks: ReadonlyArray<{ codec: string; width?: number; height?: number; packaging?: string }>;
  }
  let catalogViews: CatalogView[] = [];
  /** Whether this browser decodes a track, by `packaging|codec|WxH`; absent while checking. */
  const decodable = new Map<string, boolean>();
  const decodeKey = (t: CatalogView['tracks'][number]): string =>
    `${t.packaging ?? ''}|${t.codec}|${t.width ?? ''}x${t.height ?? ''}`;
  /** Asks the decoder MSE or WebCodecs would use; without that API the player is left to try. */
  async function canDecode(t: CatalogView['tracks'][number]): Promise<boolean> {
    try {
      if (t.packaging === 'cmaf' || (t.packaging === 'locmaf' && !locmafFrame)) {
        return typeof MediaSource === 'undefined' || MediaSource.isTypeSupported(`video/mp4; codecs="${t.codec}"`);
      }
      if (typeof VideoDecoder === 'undefined') return true;
      const r = await VideoDecoder.isConfigSupported({
        codec: t.codec, ...(t.width && t.height ? { codedWidth: t.width, codedHeight: t.height } : {}),
      });
      return r.supported === true;
    } catch {
      return false;
    }
  }
  /** Every video view of every program, from the catalog; decode checks refill the picker. */
  function noteCatalogViews(tracks: any[]): void {
    const byView = new Map<string, { renderGroup: number | undefined; altGroup: number; label?: string; tracks: CatalogView['tracks'][number][] }>();
    for (const t of tracks) {
      const video = t.role === 'video' || (!t.role && /^(avc|hvc|hev|av01|vp0?[89])/.test(t.codec ?? ''));
      if (!video || !Number.isFinite(Number(t.altGroup))) continue;
      const renderGroup = Number.isFinite(Number(t.renderGroup)) ? Number(t.renderGroup) : undefined;
      const key = `${renderGroup ?? ''}:${Number(t.altGroup)}`;
      const view = byView.get(key) ?? { renderGroup, altGroup: Number(t.altGroup), tracks: [] };
      view.label ??= typeof t.label === 'string' ? t.label : undefined;
      const width = Number(t.width) || 0;
      const height = Number(t.height) || 0;
      view.tracks.push({ codec: String(t.codec ?? ''), ...(width ? { width } : {}), ...(height ? { height } : {}),
        ...(typeof t.packaging === 'string' ? { packaging: t.packaging } : {}) });
      byView.set(key, view);
    }
    catalogViews = [...byView.values()].map((v) => ({ ...v, label: v.label ?? `View ${v.altGroup}` }));
    for (const t of catalogViews.flatMap((v) => v.tracks)) {
      const key = decodeKey(t);
      if (decodable.has(key)) continue;
      void canDecode(t).then((ok) => {
        decodable.set(key, ok);
        fillTrackPickers();
      });
    }
  }
  /** View picker: every view, grouped by program; one this browser cannot decode is listed but disabled. */
  function fillViewPicker(): void {
    const programs = [...new Set(catalogViews.map((v) => v.renderGroup))];
    const option = (v: CatalogView): HTMLOptionElement => {
      const opt = document.createElement('option');
      opt.value = `${v.renderGroup ?? ''}:${v.altGroup}`;
      const unplayable = v.tracks.every((t) => decodable.get(decodeKey(t)) === false);
      opt.textContent = unplayable ? `${v.label} (not supported here)` : v.label;
      opt.disabled = unplayable;
      return opt;
    };
    viewSelect.replaceChildren(...(programs.length < 2 ? catalogViews.map(option) : programs.map((rg) => {
      const group = document.createElement('optgroup');
      group.label = rg === undefined ? 'Every program' : `Program ${rg}`;
      group.append(...catalogViews.filter((v) => v.renderGroup === rg).map(option));
      return group;
    })));
    const current = catalogViews.find((v) => v.altGroup === player.currentView
      && (v.renderGroup === undefined || v.renderGroup === player.currentProgram));
    if (current) viewSelect.value = `${current.renderGroup ?? ''}:${current.altGroup}`;
    viewSelect.closest<HTMLElement>('.sp-row')!.hidden = catalogViews.length < 2;
  }
  type AudioTrack = (typeof player.availableAudioTracks)[number];
  /** The program's audio feeds: tracks sharing an altGroup are one feed in several languages. */
  const audioFeeds = (): AudioTrack[][] => {
    const feeds = new Map<string, AudioTrack[]>();
    for (const t of player.availableAudioTracks) {
      const key = t.altGroup === undefined ? `track:${t.name}` : `group:${t.altGroup}`;
      feeds.set(key, [...(feeds.get(key) ?? []), t]);
    }
    return [...feeds.values()];
  };
  /** A language in its own name ("English", "Español"); the code when the browser cannot name it. */
  const languageName = (lang: string): string => {
    try {
      const name = new Intl.DisplayNames([lang], { type: 'language' }).of(lang) ?? lang;
      return name.charAt(0).toLocaleUpperCase(lang) + name.slice(1);
    } catch {
      return lang;
    }
  };
  /** Audio lists the feeds; Language lists the languages of the feed playing. */
  function fillAudioPickers(): void {
    const feeds = audioFeeds();
    const current = player.currentAudioTrackName;
    const playing = feeds.find((f) => f.some((t) => t.name === current)) ?? feeds[0] ?? [];
    fillPicker(audioSelect, feeds.map((f) => [f[0]!.name, f[0]!.label ?? f[0]!.name]), playing[0]?.name);
    fillPicker(langSelect, playing.map((t) => [t.name, t.lang ? languageName(t.lang) : t.label ?? t.name]), current);
  }
  function fillTrackPickers(): void {
    fillViewPicker();
    fillAudioPickers();
  }
  player.on('catalog_updated', () => fillTrackPickers());
  player.on('view_changed', ({ fromView, toView, trackName }) => {
    log(`View: ${fromView ?? '—'} → ${toView ?? '—'} (${trackName})`);
    fillTrackPickers();
  });
  player.on('program_changed', ({ fromProgram, toProgram }) => {
    log(`Program: ${fromProgram ?? '—'} → ${toProgram}`);
    fillTrackPickers();
  });
  player.on('audio_track_changed', ({ toTrackName, lang }) => {
    log(`Audio: ${toTrackName}${lang ? ` (${lang})` : ''}`);
    fillTrackPickers();
  });
  player.on('audio_track_switch_failed', ({ toTrackName, error }) => {
    log(`Audio switch to ${toTrackName} failed: ${error.message}`);
    fillTrackPickers();
  });

  // Each milestone is ms from load(), so the gaps between them say which
  // stage a slow start spent its time in (late joiners differ from the first).
  player.on('playing', () => {
    const b = (player as any).engine?.stats?.ttffBreakdown;
    if (!b) { log('First frame rendered'); return; }
    const ms = (v: number | null) => (v == null ? '—' : v.toFixed(0));
    log(`First frame rendered · transport ${ms(b.transportConnectedMs)}`
      + ` · setup ${ms(b.setupCompleteMs)} · catalog ${ms(b.catalogReceivedMs)}`
      + ` · firstObject ${ms(b.firstObjectReceivedMs)}`
      + ` · decoder ${ms(b.decoderConfiguredMs)} · frame ${ms(b.firstFrameRenderedMs)}`);
  });

  player.on('timeupdate', ({ currentTime }) => {
    timeDisplay.textContent = formatTime(currentTime);
    if (player.duration) {
      seekBar.max = String(player.duration);
      seekBar.value = String(currentTime);
      seekBar.disabled = !player.seekable;
    }
  });

  player.on('durationchange', ({ duration }) => log(`Duration: ${formatTime(duration)}`));
  player.on('qualitychange', ({ level, auto }) => log(`Quality: ${level.label} (${auto ? 'ABR' : 'manual'})`));
  // MSE path: buffered ranges at the moment the element stalled ('waiting')
  // and again when the stall ends — a hole that has closed by the end is a
  // late object landing behind the playhead.
  const describeVideo = (video: HTMLVideoElement): string => {
    const r: string[] = [];
    for (let i = 0; i < video.buffered.length; i++) {
      r.push(`[${video.buffered.start(i).toFixed(2)}–${video.buffered.end(i).toFixed(2)}]`);
    }
    return `t=${video.currentTime.toFixed(2)} rs=${video.readyState} rate=${video.playbackRate} `
      + `buffered=${r.join('') || 'none'}${arrivalAges()}`;
  };
  /** How long ago each track's last object arrived: separates a delivery
   *  pause from a stop with media in hand. */
  const arrivalAges = (): string => {
    const now = performance.now();
    const age = (t?: number) => (t === undefined ? '—' : (now - t).toFixed(0));
    return ` last obj v/a ${age(lastArrivalMs.video)}/${age(lastArrivalMs.audio)}ms ago`;
  };
  let watchedVideo: HTMLVideoElement | null = null;
  let stallStartSnap = '';
  /** Refused tracks until their next object; a repeat of the logged code is not logged again. */
  const refusedTracks = new Map<string, { code: bigint; count: number; sinceMs: number }>();
  const noteTrackBack = (trackName: string): void => {
    const refused = refusedTracks.get(trackName);
    if (!refused) return;
    refusedTracks.delete(trackName);
    log(`Track "${trackName}" back after ${refused.count} refused subscribe(s) over `
      + `${((performance.now() - refused.sinceMs) / 1000).toFixed(0)} s`);
  };
  const watchVideo = () => {
    const video = playerContainer.querySelector('video');
    if (!video || video === watchedVideo) return video;
    watchedVideo = video;
    video.addEventListener('waiting', () => { stallStartSnap = describeVideo(video); });
    measurePresentedFrames(video);
    // With debug on: an element-side view of every playhead disturbance,
    // timestamped like the stall lines so the two can be correlated.
    for (const ev of ['play', 'playing', 'pause', 'waiting', 'stalled', 'suspend',
                      'seeking', 'seeked', 'ratechange', 'ended', 'error']) {
      video.addEventListener(ev, () => { if (debug) log(`[video] ${ev} ${describeVideo(video)}`); });
    }
    return video;
  };
  // Fires at the detection threshold; the outage length comes with stall_recovered.
  /** CMAF: each SourceBuffer's ranges, which the element's combined range can hide. */
  const describeBuffers = (): string => {
    const text = (player as any).engine?.mediaSource?.describeBuffers?.() as string | undefined;
    return text ? ` · ${text}${audioOrderNote()}` : '';
  };
  type OrderStats = { restored: number; missing: number; late: number; worstLateMs: number; passed?: number };
  /** CMAF decode-order repair so far (CmafAssembler audio/videoOrderStats). */
  const orderStats = (): Array<[string, OrderStats]> => {
    const asm = (player as any).engine?.cmafAssembler;
    return (['audio', 'video'] as const)
      .map((kind): [string, OrderStats | undefined] => [kind, asm?.[`${kind}OrderStats`]])
      .filter((e): e is [string, OrderStats] => e[1] !== undefined);
  };
  const audioOrderNote = (): string => orderStats().map(([kind, o]) => {
    const worst = o.late > 0 && o.worstLateMs ? ` (worst ${o.worstLateMs.toFixed(0)}ms behind)` : '';
    const passed = o.passed ? `, ${o.passed} gaps passed without a hold` : '';
    return ` · ${kind} order restored/missing/late ${o.restored}/${o.missing}/${o.late}${worst}${passed}`;
  }).join('');
  player.on('stall', ({ durationMs }) => {
    const video = watchVideo();
    const where = video
      ? ` start: ${stallStartSnap || '?'} · end: ${describeVideo(video)}` : '';
    log(`Stall detected after ${durationMs.toFixed(0)}ms${where}${describeBuffers()}`);
    stallMarks.push(performance.now());
    clockDrift.disturb(performance.now());
  });

  player.on('stall_recovered', ({ durationMs }) => {
    stallStartSnap = '';
    clockDrift.disturb(performance.now());
    log(`Stall recovered — outage ${(durationMs / 1000).toFixed(2)}s${describeBuffers()}`);
  });

  // Page suspensions otherwise look like network gaps in the log.
  if ((document as { wasDiscarded?: boolean }).wasDiscarded) {
    log('Page reloaded: the browser discarded this tab while it was in the background');
  }
  player.on('lifecycle', ({ state, awayMs, paused, lateMs, rejoined }) => {
    if (paused === 'silent') {
      log('Page hidden 60 s while silent: delivery paused (Forward State 0) until visible');
    } else if (paused === 'throttled') {
      log(`Page hidden: timers ran ${((lateMs ?? 0) / 1000).toFixed(1)} s late (throttled): `
        + 'delivery paused (Forward State 0) until visible');
    } else {
      log(awayMs === undefined
        ? `Page ${state}`
        : `Page ${state} after ${(awayMs / 1000).toFixed(1)}s away${rejoined ? ': rejoining live' : ''}`);
    }
    if (rejoined) {
      rejoinAtMs = performance.now();
      rejoinFirstMediaSec = null;
    }
    if (rejoined || (state === 'visible' && (awayMs ?? 0) > CLOCK_DRIFT_WINDOW_MS)) reanchorClock();
  });
  player.on('session_closed', ({ code, reason }) => {
    log(`Session closed${code !== undefined ? ` (code ${code})` : ''}${reason ? `: ${reason}` : ''}`);
    setupBadgeState = {
      tone: 'bad',
      detail: `Session closed${code !== undefined ? ` (code ${code})` : ''}${reason ? `: ${reason}` : ''}`,
    };
  });
  player.on('session_reconnecting', ({ attempt, delayMs }) => {
    log(delayMs > 0
      ? `Reconnecting (attempt ${attempt} in ${delayMs / 1000}s)`
      : `Reconnecting (attempt ${attempt})`);
    setupBadgeState = { tone: 'wait', detail: `No session; connection attempt ${attempt}` };
    rebaseSeqs(objSeq, { dropPending: true });
  });
  player.on('track_unsubscribed', ({ trackName, reason }) => {
    log(`Track "${trackName}" ended: ${reason || '(no reason)'}`);
  });
  player.on('track_subscribe_failed', ({ trackName, mediaType, errorCode, reason }) => {
    const prior = refusedTracks.get(trackName);
    if (prior && prior.code === BigInt(errorCode)) {
      prior.count++;
      return;
    }
    refusedTracks.set(trackName, {
      code: BigInt(errorCode), count: (prior?.count ?? 0) + 1, sinceMs: prior?.sinceMs ?? performance.now(),
    });
    log(`Subscribe ${mediaType} "${trackName}" refused (0x${errorCode.toString(16)}): ${reason || '(no reason)'}`);
  });
  player.on('namespace_state', ({ state, detail }) => {
    nsBadgeState = { tone: NS_TONE[state] ?? 'idle', detail };
    if (state === 'published' || state === 'withdrawn' || state === 'refused') log(`SUB_NS: ${detail}`);
  });
  player.on('session_established', () => {
    setupBadgeState = { tone: 'ok', detail: 'SETUP complete: session established' };
    reportCompat();
  });
  player.on('session_migrated', () => {
    log('Session re-established');
    reanchorClock();
    rebaseSeqs(objSeq, { dropPending: true });
    setupBadgeState = { tone: 'ok', detail: 'Session re-established' };
    logCongestionControl();
    // The new session retrieves the catalog again: report its progress too.
    catalogArrived = false;
    lastCatalogPhase = null;
    catalogWaitSinceMs = null;
    catalogWaitLogged = false;
  });
  player.on('error', ({ severity, code, message }) => {
    log(`[${severity}] ${message}`);
    if (severity !== 'fatal' || !REJOIN_CODES.has(code)) return;
    const nowMs = Date.now();
    let recent: number[] = [];
    try {
      const raw: unknown = JSON.parse(sessionStorage.getItem(REJOIN_KEY) ?? '[]');
      if (Array.isArray(raw)) recent = raw.filter((t): t is number => typeof t === 'number' && nowMs - t < REJOIN_WINDOW_MS);
      if (recent.length >= REJOIN_MAX) {
        log(`Not rejoining: ${REJOIN_MAX} rejoins in the last ${REJOIN_WINDOW_MS / 60_000} min; reload to try again`);
        return;
      }
      sessionStorage.setItem(REJOIN_KEY, JSON.stringify([...recent, nowMs]));
      sessionStorage.setItem(REJOIN_REASON_KEY, message);
    } catch { return; /* without storage the rejoin bound cannot hold */ }
    log('Rejoining live in 1 s with a fresh session');
    setTimeout(() => location.reload(), 1_000);
  });

  const renderCushionMs = (): number | null =>
    (player as any).engine?.stats?.loc?.renderCushionMs ?? null;
  let lastSyncResets = 0;
  /** The latest stats event, drawn into the Playback grid while transport metrics is open. */
  let lastStats: any = null;
  player.on('stats', (s: any) => {
    const syncResets: number = (player as any).engine?.stats?.loc?.syncResetCount ?? 0;
    if (syncResets > lastSyncResets) {
      log(`Sync reference re-anchored (${syncResets} total)`);
      lastSyncResets = syncResets;
      clockDrift.disturb(performance.now());
    }
    noteAudioDatagrams();
    lastStats = s;
    renderDiagGrid();
  });
  function renderDiagGrid(): void {
    if (!advPanel.open || lastStats === null) return;
    const s = lastStats;
    const syncResets: number = (player as any).engine?.stats?.loc?.syncResetCount ?? 0;
    // `unit` renders small and muted after the value; `tone` colours the value
    // by health, so a non-zero fault counter is visible without reading labels.
    const cell = (label: string, v: string, unit = '', tone = '', unitTone = '', tip = CELL_TIPS[label]) =>
      `<div class="cell"${tip ? ` title="${tip}"` : ''}>${label}:<b${tone ? ` class="${tone}"` : ''}>${v}`
      + `${unit ? `<span class="u${unitTone ? ` ${unitTone}` : ''}">${unit}</span>` : ''}</b></div>`;
    // Role, not severity: green measures, amber marks the counters that
    // should stay at zero. Stream identity lives in the catalog panel.
    const NUM = 'num';
    // Amber only once a counter has something to report; white at zero.
    const FAULT = (n: number) => (n > 0 ? 'fault' : '');
    const fmtKbps = (v: number | null): string => (v == null ? '…' : v.toFixed(0));
    // Session-long counters: exact below 10k, then compact (12.3K, 1.20M).
    const fmtCount = (n: number): string => {
      if (n < 10_000) return String(n);
      if (n < 1_000_000) return `${(n / 1_000).toFixed(1)}K`;
      return `${(n / 1_000_000).toFixed(2)}M`;
    };
    // One row shape on every path: the LOC gauges (render cushion, skew, audio
    // underruns/late/snap) read n/a on the MSE path; "…" is still measuring.
    const NA = 'na';
    const naTip = (label: string) => `${CELL_TIPS[label]} Not on this stream's path: it plays through MSE.`;
    const cushion = renderCushionMs();
    const locPath = cushion != null || s.avSkewMs != null;
    // Interruptions: playback stalls, including one still going on, plus on MSE
    // the video holes played through (picture frozen while audio continues; no
    // stall is reported).
    const stallsNow = stallsCell({
      stallCount: s.stallCount ?? 0, stallDurationMs: s.stallDurationMs ?? 0,
      ongoingStallMs: s.ongoingStallMs ?? 0, freezes: videoFreezes, frozenSec: videoFrozenSec, locPath,
    });
    // TTFF runs from connection start; the connect share goes in its tooltip.
    const connectMs: number | null = (player as any).engine?.stats?.ttffBreakdown?.setupCompleteMs ?? null;
    // Compared against the playout cushion, which is on screen and static: a
    // reorder settling inside it is absorbed invisibly, one settling beyond it
    // arrived later than the buffer was sized to cope with. The adaptive gap
    // timeout is the true discard threshold but it moves, which made a frozen
    // value change colour on its own.
    const settleMs = settleMaxMs();
    const lagWorst = Math.max(0, ...lagSamples.map(([, d]) => d));
    const minCushionMs: number = ((player as any).engine?.mediaSource?.minTargetAheadSec ?? 0) * 1000;
    const settleTone = targetLatencyMs > 0 && settleMs > Math.max(targetLatencyMs, minCushionMs) ? 'fault' : '';
    diagGrid.innerHTML = [
      cell('ttff', s.timeToFirstFrameMs != null ? s.timeToFirstFrameMs.toFixed(0) : '…', 'ms', NUM, '',
        connectMs != null ? `${CELL_TIPS['ttff']} Connect: ${connectMs.toFixed(0)} ms.` : CELL_TIPS['ttff']),
      cell('bitrate a/v', `${fmtKbps(trackKbps('audio'))}/${fmtKbps(trackKbps('video'))}`, 'kbps', NUM),
      // Cross-stream arrival order, not a fault: LOC audio is one group per frame
      // on its own QUIC stream and independent streams carry no ordering between
      // them. The settle time is the one with a cliff in front of it — past the
      // adaptive gap timeout the object is discarded and costs a sync reset — so
      // it, not the count, is what goes amber.
      // Audio filled by FETCH arrives after later datagrams; it is a repair, not a reorder.
      cell('reorder a/v',
        `${fmtCount(Math.max(0, seqStat('audio', 'reorders') - fetchFilled()))}/${fmtCount(seqStat('video', 'reorders'))}`,
        `&le;${settleMs.toFixed(0)}ms`, NUM, settleTone),
      // Worst event-loop lag in the window. Tens of ms is ordinary scheduling;
      // hundreds means the thread is blocked or the tab is being throttled.
      cell('lag', lagSamples.length ? lagWorst.toFixed(0) : '…', 'ms',
        lagWorst > 100 ? 'fault' : NUM),
      // Clock divergence removed from the latency chart; amber past 10 ms/min.
      cell('clk drift',
        clockDriftMsPerMin != null ? clockDriftMsPerMin.toFixed(1) : '…', 'ms/min',
        clockDriftMsPerMin != null && Math.abs(clockDriftMsPerMin) > 10 ? 'fault' : NUM, '',
        clockDriftMsPerMin != null ? CELL_TIPS['clk drift']
          : `${CELL_TIPS['clk drift']} Measuring: needs a few undisturbed minutes; hiding the page restarts it.`),
      // Worst object in the window: transit / reassembly / routing ms, then its size.
      cell('slowest t/a/d', worstDelivery(), worstDeliverySize(),
        worstDeliveryLocalMs() > 50 ? 'fault' : NUM, '',
        worstSpan() !== null ? CELL_TIPS['slowest t/a/d']
          : `${CELL_TIPS['slowest t/a/d']} No object measured yet.`),
      // Queue depths are on the queued chart; this row is facts and fault counts.
      ...(locPath ? [
        cell('resyncs', fmtCount(syncResets), '', FAULT(syncResets)),
        // Count, then the silence they left.
        cell('underruns', fmtCount(s.audioUnderruns ?? 0),
          `${((player as any).audioOutput?.underrunGapSec ?? 0).toFixed(1)}s`,
          FAULT(s.audioUnderruns ?? 0)),
        // Why audio underran: dropped late before decode / snapped by the output clamp.
        cell('late/snap',
          `${fmtCount((player as any).engine?.stats?.loc?.audioLateDrops ?? 0)}`
          + `/${fmtCount((player as any).audioOutput?.liveEdgeSnapCount ?? 0)}`, '',
          FAULT(((player as any).engine?.stats?.loc?.audioLateDrops ?? 0)
            + ((player as any).audioOutput?.liveEdgeSnapCount ?? 0))),
      ] : [
        cell('resyncs', 'n/a', '', NA, '', naTip('resyncs')),
        cell('underruns', 'n/a', '', NA, '', naTip('underruns')),
        cell('late/snap', 'n/a', '', NA, '', naTip('late/snap')),
      ]),
      cell('dropped', fmtCount(s.framesDropped ?? 0), '', FAULT(s.framesDropped ?? 0)),
      // An id that never arrived: a frame missing inside a buffered range, which
      // nothing else on this panel can see.
      cell('obj lost a/v',
        `${fmtCount(seqStat('audio', 'lost'))}/${fmtCount(seqStat('video', 'lost'))}`,
        fetchFilled() > 0 ? `${fmtCount(fetchFilled())} fixed by FETCH` : '',
        FAULT(seqStat('video', 'lost') + seqStat('audio', 'lost'))),
      cell('stalls', stallsNow.sec.toFixed(1), 's', FAULT(stallsNow.faults), '',
        `${CELL_TIPS['stalls']} ${stallsNow.detail}`),
    ].join('');
  }

  // ── Latency & jitter sparklines (from media_object arrivals) ─────

  // Latency is wall-clock: arrival minus the publisher's capture stamp,
  // so it reads true only when both clocks agree. A systematic negative
  // offset is reported as clock skew rather than silently dropped.
  //
  // Jitter is RFC 3550 §6.4.1 interarrival jitter — the smoothed
  // deviation between arrival spacing and capture spacing, which
  // separates network jitter from the publisher's own pacing. Without
  // capture timestamps it degrades to arrival-interval deviation.

  // Raw per-object latency with arrival times, trimmed to a window. The chart
  // series below are filled on the tick instead of per object and drawn against
  // the tick's time, so every chart shares one time axis and features line up.
  const TICK_MS = 250;
  /** Time span each chart shows. */
  const CHART_SPAN_MS = 45_000;
  /** Latency and jitter start this long after the first media object, past the join's burst. */
  const ARRIVAL_CHARTS_HOLD_MS = 1_000;
  /** The queued chart starts this long after it, past the queue's fill. */
  const QUEUED_CHART_HOLD_MS = 2_500;
  /** performance.now() of the first media object; null before it. */
  let firstMediaObjectMs: number | null = null;
  /** Whether `nowMs` is within `holdMs` of the first media object, or before it. */
  const inStartupHold = (nowMs: number, holdMs: number): boolean =>
    firstMediaObjectMs === null || nowMs - firstMediaObjectMs < holdMs;
  /** Tick times; every chart series holds one value per entry. */
  const sampleAtMs: number[] = [];
  /** [arrival ms, latency ms, group]: the group lets a timeline jump take its samples back out. */
  const latWindow: Array<[number, number, bigint | undefined]> = [];
  const LAT_WINDOW_MS = 4_000;
  /** latWindow's samples over every charted tick's window, for recomputing them after a jump. */
  const latHistory: Array<[number, number, bigint | undefined]> = [];
  /** Clock divergence rate from the drift fit, in ms per minute. */
  let clockDriftMsPerMin: number | null = null;
  const CLOCK_DRIFT_WINDOW_MS = 10 * 60_000;
  /** Fitted from the latency floor; stalls, re-anchors and returns to view unsettle it. */
  const clockDrift = new ClockDriftEstimator({ windowMs: CLOCK_DRIFT_WINDOW_MS });
  // Latency compares this machine's clock with the publisher's. The relay
  // site's /time (?clockUrl= overrides) calibrates it; without an answer the
  // figures read this clock uncorrected, and the label's hover says so.
  const clockUrl = new URLSearchParams(location.search).get('clockUrl') ?? new URL('/time', location.href).href;
  let clockMissingLogged = false;
  /** When the clock offset in force was adopted (performance.now() ms). */
  let clockAdoptedAtMs = 0;
  const referenceClock = new ClockReference(clockUrl, {
    onAdopt: (o) => {
      clockAdoptedAtMs = performance.now();
      log(`Clock: ${describeClockOffset(o, clockUrl)}; latency corrected`);
      clockDrift.disturb(performance.now());
    },
    onFail: () => {
      if (clockMissingLogged || referenceClock.offset !== null) return;
      clockMissingLogged = true;
      log(`Clock: no reference at ${clockUrl}; latency uses this machine's clock`);
    },
  });
  /** Page timer against Date.now(): logged once when they differ by more than this (ms). */
  const PAGE_TIMER_LAG_LOG_MS = 100;
  let pageTimerLagLogged = false;
  const notePageTimerLag = (): void => {
    const lagMs = pageTimerLagMs(performance.timeOrigin, performance.now(), Date.now());
    if (pageTimerLagLogged || Math.abs(lagMs) <= PAGE_TIMER_LAG_LOG_MS) return;
    pageTimerLagLogged = true;
    log(`Clock: this page's timer runs ${Math.abs(lagMs).toFixed(0)} ms `
      + `${lagMs > 0 ? 'behind' : 'ahead of'} the system clock`);
  };
  const calibrateClock = (): Promise<void> => {
    notePageTimerLag();
    return referenceClock.calibrate();
  };
  /** Drop the drift fit and measure this clock again. */
  const reanchorClock = (): void => {
    clockDrift.reset();
    void calibrateClock();
  };
  /** The publisher's stated clock error (catalog `g5Clock.uncertaintyMs`). */
  let publisherClockErrMs = 0;
  /** The catalog names the same reference clock as this page's. */
  let publisherClockShared = false;
  /** Smallest clock error assumed (ms). */
  const CLOCK_ERR_FLOOR_MS = 20;
  /** Clock error (ms): this page's against the reference plus the publisher's. */
  const clockErrorMs = (): number => Math.max(CLOCK_ERR_FLOOR_MS,
    (referenceClock.offset ? referenceClock.offset.rttMs / 2 : 0) + publisherClockErrMs);
  /** How far the publisher's clock runs ahead of ours beyond the clock error; null while latency is measurable. */
  let clockAhead: number | null = null;
  /** Date.now() on the reference clock. */
  const wallNowMs = (): number => referenceClock.nowMs();
  void calibrateClock();
  setInterval(() => { void calibrateClock(); }, 300_000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) void calibrateClock(); });
  let clockDriftApplied = false;
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) clockDrift.disturb(performance.now());
  });
  // Both curves are the printed p50 and p95 over the same window, so the lines
  // and the numbers cannot disagree. Max stays a readout: as a curve it is one
  // sample wide and reads as noise.
  const latP50Samples: number[] = [];
  const latP95Samples: number[] = [];
  // Per-tick worst of the samples that arrived during that tick, so MAX covers
  // exactly the charted span. p95 over ~120 samples cannot be moved by a lone
  // spike, so this is the only series here that sees one; its peak is marked.
  const latTickMaxSamples: number[] = [];
  /** Worst raw latency since the previous tick. */
  let tickWorstRawMs = -Infinity;
  let lastDriftCorrectionMs = 0;
  /** Audio arrival latency, kept like latWindow: its tail is what the audio queue must absorb. */
  const audioLatWindow: Array<[number, number, bigint | undefined]> = [];
  /** Audio arrival p50/p95/p99 over the window, drift-corrected. */
  let audioLatPct: [number, number, number] | null = null;
  /** CMAF: estimated capture-to-screen latency, arrival p50 plus the video buffered ahead. */
  let cmafPlayoutMs: number | null = null;
  const playoutWindow: Array<[number, number]> = [];
  /** LOC: capture-to-paint age of each frame drawn, kept like latWindow. */
  const screenWindow: Array<[number, number]> = [];
  const noteFrameDrawn = (captureUs: number, drawnAtWallMs: number): void => {
    const ageMs = drawnAtWallMs + (referenceClock.offset?.offsetMs ?? 0) - captureUs / 1000;
    const nowMs = performance.now();
    // Drawn frames are still draining the queue's fill.
    if (Math.abs(ageMs) < 120_000 && !inStartupHold(nowMs, QUEUED_CHART_HOLD_MS)) screenWindow.push([nowMs, ageMs]);
  };
  /** CMAF: feed each presented frame's capture-to-screen age to the E2E window. */
  function measurePresentedFrames(video: HTMLVideoElement): void {
    if (!('requestVideoFrameCallback' in video)) return;
    const onFrame = (_now: number, meta: VideoFrameCallbackMetadata): void => {
      if (watchedVideo !== video) return;
      // Pair the clocks before any work, so the conversion carries no processing delay.
      const perfNowMs = performance.now();
      const wallNowMs = Date.now();
      noteFrameShown(perfNowMs, meta.mediaTime);
      const captureUs = (player as any).engine?.cmafCaptureUsAt?.(meta.mediaTime) as number | null | undefined;
      if (captureUs != null) noteFrameDrawn(captureUs, wallMsAt(meta.presentationTime, perfNowMs, wallNowMs));
      video.requestVideoFrameCallback(onFrame);
    };
    video.requestVideoFrameCallback(onFrame);
  }
  /** Underruns since the last report: buffers late past their slot, buffers on
   *  time after missing audio, silence, and the worst lateness. */
  const UNDERRUN_REPORT_MS = 10_000;
  const emptyUnderrunWindow = () => ({ count: 0, late: 0, onTime: 0, gapSec: 0, worstLateSec: 0 });
  let underrunWindow = emptyUnderrunWindow();
  let underrunReportAtMs = 0;
  let audioOrderReported = '';
  let audioBypassesReported = 0;
  let audioBypassLoggedAtMs = Number.NEGATIVE_INFINITY;
  let chaseStartsReported = 0;
  /** Audio repair counters at the last report. */
  let repairReported = { filled: 0, failed: 0, fetches: 0 };
  let staleDropsReported = 0;
  let staleDropsReportedAtMs = 0;
  const noteUnderrun = (gapSec: number, lateSec: number | null): void => {
    underrunWindow.count++;
    underrunWindow.gapSec += gapSec;
    if (lateSec === null) return;
    if (lateSec > 0) {
      underrunWindow.late++;
      underrunWindow.worstLateSec = Math.max(underrunWindow.worstLateSec, lateSec);
    } else {
      underrunWindow.onTime++;
    }
  };
  const jitSamples: number[] = [];
  // Per-track queued media ahead of the playhead, one sample per tick.
  const queuedASamples: number[] = [];
  const queuedVSamples: number[] = [];
  // Event-loop lag: how late a timer that does nothing actually runs. The 250 ms
  // tick below cannot measure this — setInterval waits for its own callback, so
  // its period carries this page's draw cost. A bare probe carries only
  // contention: other work blocking the thread, or Chrome clamping timers toward
  // 1 Hz for a tab that is hidden or inaudible. Either starves every stage of the
  // pipeline and surfaces downstream as queue oscillation.
  const LAG_PERIOD_MS = 50;
  const lagSamples: Array<[number, number]> = [];
  let lagDueAt = 0;
  let lastChaseNoteMs = 0;
  const lagProbe = (): void => {
    const now = performance.now();
    // A hidden page's timers are clamped by Chrome; that is not this page's lag.
    if (lagDueAt && !document.hidden) lagSamples.push([now, Math.max(0, now - lagDueAt)]);
    while (lagSamples.length && now - lagSamples[0]![0] > SETTLE_WINDOW_MS) {
      lagSamples.shift();
    }
    lagDueAt = now + LAG_PERIOD_MS;
    setTimeout(lagProbe, LAG_PERIOD_MS);
  };
  setTimeout(lagProbe, LAG_PERIOD_MS);
  // The probe armed before a visibility change fires late; it must not sample.
  document.addEventListener('visibilitychange', () => { lagDueAt = 0; });
  /** Stall detection times, drawn over the queue chart. */
  const stallMarks: number[] = [];
  let targetLatencyMs = 0;
  /** The largest catalog targetLatency (ms); 0 when none. */
  let catalogTargetLatencyMs = 0;
  let audioCodec: string | null = null;
  let videoFps: number | null = null;
  let prevArrivalMs = 0;
  let prevCaptureMs = 0;
  let jitterEwma = 0;
  let expectedIntervalMs = 0;
  /** Media-time stamps carry no capture clock: delay is drawn above its lowest value. */
  let relativeDelay = false;
  let relativeBaseMs: number | null = null;
  /** Where the video capture time behind the latency chart comes from. */
  let latencySource: CaptureTimeSource | null = null;
  const SOURCE_TIP: Record<CaptureTimeSource, string> = {
    property: 'Capture time from the MOQT timestamp properties.',
    loc: 'Capture time from the LOC Timestamp.',
    prft: 'Capture time from CMAF prft, once per group.',
  };
  /** Per track: each other capture-time source minus the one in use, ms. */
  const timingDiffs = new Map<string, { n: number; min: number; max: number; sum: number }>();
  const timingErrorsSeen = new Set<string>();
  let timingLogAtMs = performance.now();
  const noteTiming = (e: any, picked: { source: CaptureTimeSource; us: number } | undefined): void => {
    if (e.timingError && !timingErrorsSeen.has(`${e.trackName}: ${e.timingError}`)) {
      timingErrorsSeen.add(`${e.trackName}: ${e.timingError}`);
      log(`timing ${e.trackName}: ${e.timingError}; its timestamp properties are ignored`);
    }
    if (!picked) return;
    for (const [source, us] of Object.entries(e.captureTimes ?? {}) as [CaptureTimeSource, number][]) {
      if (source === picked.source) continue;
      const key = `${e.mediaType} ${source} − ${picked.source}`;
      const d = (us - picked.us) / 1000;
      const st = timingDiffs.get(key);
      if (!st) timingDiffs.set(key, { n: 1, min: d, max: d, sum: d });
      else { st.n++; st.sum += d; st.min = Math.min(st.min, d); st.max = Math.max(st.max, d); }
    }
    const nowMs = performance.now();
    if (timingDiffs.size && nowMs - timingLogAtMs >= 30_000) {
      timingLogAtMs = nowMs;
      for (const [key, st] of timingDiffs) {
        log(`timing ${key} min/mean/max ${st.min.toFixed(1)}/${(st.sum / st.n).toFixed(1)}/${st.max.toFixed(1)} ms (n=${st.n})`);
      }
    }
  };
  (window as any).__player = player;
  const chartSeries = [sampleAtMs, latP50Samples, latP95Samples, latTickMaxSamples,
    jitSamples, queuedASamples, queuedVSamples];
  /** Drop samples and stall marks older than the chart span. */
  const trimSamples = (nowMs: number): void => {
    while (sampleAtMs.length && nowMs - sampleAtMs[0]! > CHART_SPAN_MS) {
      for (const s of chartSeries) s.shift();
    }
    while (stallMarks.length && nowMs - stallMarks[0]! > CHART_SPAN_MS) stallMarks.shift();
  };

  // Series carry NaN for "nothing to report" so the charts stay on one axis;
  // readouts must skip those rather than print them.
  const lastFinite = (a: number[]): number | null => {
    for (let i = a.length - 1; i >= 0; i--) if (Number.isFinite(a[i]!)) return a[i]!;
    return null;
  };
  const maxFinite = (a: number[]): number | null => {
    const f = a.filter(Number.isFinite);
    return f.length ? Math.max(...f) : null;
  };

  const percentile = (a: number[], p: number): number => {
    const s = [...a].sort((x, y) => x - y);
    return s[Math.min(s.length - 1, Math.floor(s.length * p))] ?? 0;
  };

  /** The object with the worst socket-to-engine total in the window. */
  type DeliverySpan =
    { transferMs: number; assemblyMs: number; decodeMs: number; bytes: number };
  const worstSpan = (): DeliverySpan | null => {
    const spans = (player as any).engine?.deliveryBreakdown as DeliverySpan[] | undefined;
    if (!spans?.length) return null;
    let worst = spans[0]!;
    let worstTotal = -1;
    for (const s of spans) {
      const total = s.transferMs + s.assemblyMs + s.decodeMs;
      if (total > worstTotal) { worstTotal = total; worst = s; }
    }
    return worst;
  };
  const worstDelivery = (): string => {
    const s = worstSpan();
    return s === null ? '…'
      : `${s.transferMs.toFixed(0)}/${s.assemblyMs.toFixed(0)}/${s.decodeMs.toFixed(0)}`;
  };
  /** The worst object's size, shown in the unit slot. */
  const worstDeliverySize = (): string => {
    const s = worstSpan();
    return s === null ? '' : `ms @${(s.bytes / 1024).toFixed(0)}K`;
  };
  /** The share of the worst object that was spent in this stack, not in transit. */
  const worstDeliveryLocalMs = (): number => {
    const s = worstSpan();
    return s === null ? 0 : s.assemblyMs + s.decodeMs;
  };

  // Per-track object continuity (counters.ts).
  const objSeq: Record<string, ObjSeq> = {};
  const seqStat = (t: string, k: 'reorders' | 'lost'): number => objSeq[t]?.[k] ?? 0;
  /** The engine's audio FETCH repair; null when it is not running. */
  const repairStats = (): RepairStats | null => (player as any).engine?.audioRepairStats ?? null;
  /** Audio objects the player recovered with FETCH (playing behind live, audio on datagrams). */
  const fetchFilled = (): number => repairStats()?.filled ?? 0;
  const fmtFillMs = (r: RepairStats): string =>
    r.fillP50Ms === null ? '—' : `${Math.round(r.fillP50Ms)}/${Math.round(r.fillMaxMs!)} ms`;
  const settleMaxMs = (): number => {
    let worst = 0;
    for (const s of Object.values(objSeq)) {
      for (const [, ms] of s.settles) if (ms > worst) worst = ms;
    }
    return worst;
  };
  // Payload bytes with arrival times, trimmed to a 5 s window: the measured
  // media bitrate, as distinct from the catalog's declared figure and from
  // wire goodput in the transport panel (which counts MOQT and QUIC overhead).
  const byteLog: Record<string, Array<[number, number]>> = { video: [], audio: [] };
  const BITRATE_WINDOW_MS = 5_000;
  const trackKbps = (t: string): number | null => {
    const w = byteLog[t];
    if (!w || w.length < 2) return null;
    const span = w[w.length - 1]![0] - w[0]![0];
    if (span < 500) return null;
    const total = w.reduce((n, [, b]) => n + b, 0);
    return (total * 8) / span;   // bytes/ms * 8 = kbit/s
  };
  const noteObject = (e: any): void => {
    const t = e.mediaType;
    if ((t !== 'video' && t !== 'audio') || e.kind !== 'data') return;
    // Bytes first: the sequence check below returns early when a relay omits
    // ids, and bitrate must not depend on that.
    if (e.bytes) {
      const w = byteLog[t]!;
      const now = performance.now();
      w.push([now, e.bytes]);
      while (w.length && now - w[0]![0] > BITRATE_WINDOW_MS) w.shift();
    }
    // The facade names these groupId/objectId.
    const gid = e.groupId ?? e.group, oid = e.objectId ?? e.object;
    if (gid === undefined || oid === undefined) return;
    const seq = noteSeq(objSeq, t, BigInt(gid), BigInt(oid), performance.now());
    if (seq.jump) log(`obj jump [${t}]: ${seq.jump}`);
    // One line per sweep: a multi-group gap expires every id it opened at once.
    if (seq.lost) log(`obj lost [${t}]: ${seq.lost} from ${seq.firstLostKey}`);
  };

  // Arrival and CMAF video timeline trace, at most four lines a second: an
  // arrival gap over 150 ms; a video fragment starting before the previous one
  // (another rendition's, or dropped), ending inside video already received
  // (overlap), or starting more than two frames after the previous one (MSE
  // drops to the next keyframe).
  let traceVideoInit: { timescale: number; trex?: TrexDefaults } | null = null;
  let tracePrev: { start: bigint; end: bigint; group: bigint; track: string } | null = null;
  let traceMaxEnd: bigint | null = null;
  /** When playback last resumed from a pause; arrivals before it measure no gap. */
  let lastResumeMs = -Infinity;
  /** The last video group starting 5 s or more past the previous fragment, and when it arrived. */
  let traceTimelineJump: { group: bigint; atMs: number } | null = null;
  let traceWindowMs = 0;
  let traceLines = 0;
  let traceUnlogged = 0;
  // A hidden page runs its handlers late; arrival gaps then measure the throttle.
  let traceShownAtMs = 0;
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) traceShownAtMs = performance.now();
  });
  /** When the trace last saw the video input reorder or jump. */
  let traceJumpAtMs = -Infinity;
  // Holes between buffered video ranges at or ahead of the playhead, and
  // whether the trace saw the input jump or reorder just before.
  const videoHolesSeen = new Map<string, [number, number]>();
  /** Holes the playhead ran through, and their total length. */
  let videoFreezes = 0;
  let videoFrozenSec = 0;
  /** Starts of holes that are not freezes: paused intervals, and holes skipped because they could not fill. */
  const skippedHoleStartsSec: number[] = [];
  const noteSkippedHole = (startSec: number): void => {
    skippedHoleStartsSec.push(startSec);
    if (skippedHoleStartsSec.length > 8) skippedHoleStartsSec.shift();
  };
  const holeSkipped = (startSec: number): boolean =>
    skippedHoleStartsSec.some((s) => Math.abs(startSec - s) < 0.05);
  /** Holes already counted as freezes, kept while the 1 s lookback still reaches them. */
  let countedHoles: Array<[number, number]> = [];
  const noteVideoHoles = (ms: any): void => {
    const ranges: Array<[number, number]> | undefined = ms?.bufferedRanges?.('video');
    const video = playerContainer.querySelector('video');
    if (!ranges || !video) return;
    const t = video.currentTime;
    countedHoles = countedHoles.filter(([, end]) => end >= t - 1);
    const holes = new Set<string>();
    for (let i = 1; i < ranges.length; i++) {
      const a = ranges[i - 1]![1];
      const b = ranges[i]![0];
      if (b < t - 1) continue;
      if (holeSkipped(a) || countedHoles.some(([s]) => Math.abs(a - s) < 0.05)) continue;
      const key = `${a.toFixed(2)}-${b.toFixed(2)}`;
      holes.add(key);
      if (videoHolesSeen.has(key)) continue;
      videoHolesSeen.set(key, [a, b]);
      const input = performance.now() - traceJumpAtMs < 5000
        ? 'the trace saw the input jump or reorder within 5 s'
        : 'input contiguous per trace';
      log(`MSE video hole [${a.toFixed(2)}–${b.toFixed(2)}] (${Math.round((b - a) * 1000)}ms) `
        + `at t=${t.toFixed(2)} · ${input}${describeBuffers()}`);
    }
    for (const [key, [a, b]] of videoHolesSeen) {
      if (t >= b) {
        if (!holeSkipped(a)) {
          videoFreezes++;
          videoFrozenSec += b - a;
          countedHoles.push([a, b]);
        }
        videoHolesSeen.delete(key);
      } else if (!holes.has(key)) {
        videoHolesSeen.delete(key); // filled before playback reached it
      }
    }
  };
  const traceLog = (msg: string): void => {
    const nowMs = performance.now();
    if (nowMs - traceWindowMs >= 1000) {
      if (traceUnlogged > 0) log(`trace: ${traceUnlogged} more lines not shown`);
      traceWindowMs = nowMs;
      traceLines = 0;
      traceUnlogged = 0;
    }
    if (traceLines >= 4) {
      traceUnlogged++;
      return;
    }
    traceLines++;
    log(msg);
  };
  /** Timescale and trex defaults of a CMAF track's init segment, from the catalog. */
  const cmafInit = (cat: any, track: any): { timescale: number; trex?: TrexDefaults } | null => {
    const b64: unknown = track?.initData
      ?? (cat?.initDataList ?? []).find((d: any) => d.id === track?.initRef)?.data;
    if (typeof b64 !== 'string') return null;
    try {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const timescale = readMdhdTimescale(bytes);
      if (!timescale) return null;
      const trex = readTrexDefaults(bytes).values().next().value;
      return trex ? { timescale, trex } : { timescale };
    } catch {
      return null;
    }
  };
  const traceArrival = (e: any, nowMs: number): void => {
    const kind = e.mediaType as 'video' | 'audio';
    const prevArrival = lastArrivalMs[kind];
    const throttled = document.hidden || nowMs - traceShownAtMs < 1000;
    if (!throttled && prevArrival !== undefined && prevArrival >= lastResumeMs && nowMs - prevArrival > 150) {
      traceLog(`trace ${kind}: arrival gap ${Math.round(nowMs - prevArrival)}ms before group ${e.groupId}/${e.objectId}`);
    }
  };
  /** CMAF video decode steps, from the engine's event: playa's carries no payload. */
  const traceVideoTimeline = (e: any, nowMs: number): void => {
    const init = traceVideoInit;
    if (e.mediaType !== 'video' || e.kind !== 'data' || !init || !e.payload) return;
    const ranges = readSegmentTimeRanges(e.payload, init.trex);
    if (!ranges || ranges.length === 0) return;
    let start = ranges[0]!.startTime;
    let end = ranges[0]!.endTime;
    for (const r of ranges) {
      if (r.startTime < start) start = r.startTime;
      if (r.endTime > end) end = r.endTime;
    }
    const ms = (ticks: bigint): string => ((Number(ticks) * 1000) / init.timescale).toFixed(1);
    const prev = tracePrev;
    const maxEnd = traceMaxEnd;
    const group = BigInt(e.groupId);
    tracePrev = { start, end, group, track: e.trackName };
    if (maxEnd === null || end > maxEnd) traceMaxEnd = end;
    if (prev === null || maxEnd === null) return;
    const where = `group ${e.groupId}/${e.objectId}${group !== prev.group ? ' (new group)' : ''}`;
    const prevDur = `previous dur ${ms(prev.end - prev.start)}ms`;
    if (start < prev.start) {
      traceJumpAtMs = nowMs;
      // Arrival order only: the player reorders or drops it (the CMAF order counts say which).
      const fate = e.trackName !== prev.track ? 'another rendition' : 'arrived out of order';
      traceLog(`trace video: ${where} starts ${ms(prev.start - start)}ms before the previous fragment (${fate}) · dur ${ms(end - start)}ms`);
    } else if (end <= maxEnd) {
      traceLog(`trace video: ${where} ends ${ms(maxEnd - end)}ms inside video already received (overlap, appended) · dur ${ms(end - start)}ms · ${prevDur}`);
    } else if (start - prev.start > 2n * (prev.end - prev.start)) {
      traceJumpAtMs = nowMs;
      if (start - prev.end >= 5n * BigInt(init.timescale)) traceTimelineJump = { group, atMs: nowMs };
      traceLog(`trace video: ${where} starts ${ms(start - prev.end)}ms after the previous fragment's end · ${prevDur}`);
    }
  };

  (player as any).engine?.on('media_object', (e: any) => traceVideoTimeline(e, performance.now()));
  // Samples a timeline jump left behind measure stale data: every latency
  // figure drops them, including ticks already charted.
  type LatSample = [number, number, bigint | undefined];
  const dropStaleLatency = (stale: (sample: LatSample) => boolean, video: boolean): void => {
    let firstDroppedMs = Infinity;
    const drop = (win: LatSample[]): void => {
      for (let i = win.length - 1; i >= 0; i--) {
        if (!stale(win[i]!)) continue;
        firstDroppedMs = Math.min(firstDroppedMs, win[i]![0]);
        win.splice(i, 1);
      }
    };
    if (!video) { drop(audioLatWindow); return; }
    drop(latWindow);
    drop(latHistory);
    if (firstDroppedMs === Infinity) return;
    const corrected = (from: number, to: number): number[] =>
      latHistory.filter(([t]) => t > from && t <= to).map(([, v]) => shownLatencyMs(v - lastDriftCorrectionMs));
    const lastTickMs = sampleAtMs.length ? sampleAtMs[sampleAtMs.length - 1]! : -Infinity;
    const pending = latWindow.filter(([t]) => t > lastTickMs).map(([, v]) => v);
    tickWorstRawMs = pending.length ? Math.max(...pending) : -Infinity;
    for (let i = sampleAtMs.length - 1; i >= 0 && sampleAtMs[i]! >= firstDroppedMs; i--) {
      const at = sampleAtMs[i]!;
      const inTick = corrected(i > 0 ? sampleAtMs[i - 1]! : -Infinity, at);
      const inWindow = corrected(at - LAT_WINDOW_MS, at);
      latTickMaxSamples[i] = inTick.length ? Math.max(...inTick) : NaN;
      latP50Samples[i] = inWindow.length ? percentile(inWindow, 0.5) : NaN;
      latP95Samples[i] = inWindow.length ? percentile(inWindow, 0.95) : NaN;
    }
  };
  /** Start of the current picture freeze (performance.now()), or null while it moves. */
  let frozenSinceMs: number | null = null;
  const freezeWatch = new FreezeWatch();
  /** Takes back the video latency samples and charted ticks since a freeze began. */
  const withdrawLatencySince = (sinceMs: number): void => {
    dropStaleLatency(([t]) => t >= sinceMs, true);
    for (let i = playoutWindow.length - 1; i >= 0; i--) {
      if (playoutWindow[i]![0] >= sinceMs) playoutWindow.splice(i, 1);
    }
    for (let i = sampleAtMs.length - 1; i >= 0 && sampleAtMs[i]! >= sinceMs; i--) {
      latP50Samples[i] = NaN;
      latP95Samples[i] = NaN;
      latTickMaxSamples[i] = NaN;
    }
  };
  /** Start of the video hole the playhead is in, or null. */
  const holeAtPlayhead = (t: number): number | null => {
    for (const [a, b] of videoHolesSeen.values()) if (t >= a && t < b && !holeSkipped(a)) return a;
    return null;
  };
  (player as any).engine?.on('group_skip', (e: any) => {
    if (e.mediaType === 'video') log(`Relay skipped ahead [video]: group ${e.fromGroupId} → ${e.toGroupId}`);
  });
  (player as any).engine?.on('timeline_jump', (e: any) => {
    log(`Timeline jump [${e.mediaType}]: group ${e.fromGroupId} → ${e.toGroupId} (+${(e.jumpMs / 1000).toFixed(1)} s)`);
    dropStaleLatency(([, , g]) => g !== undefined && g < e.toGroupId, e.mediaType === 'video');
  });
  // MSE skipped a hole that could not fill: no freeze, and on a timeline jump
  // the samples before the live group are stale.
  (player as any).engine?.on('gap_jump', (e: any) => {
    if (e.reason === 'hole') return;
    noteSkippedHole(e.holeStart);
    const jump = traceTimelineJump;
    if (e.reason !== 'timeline' || jump === null) return;
    log(`Timeline jump [cmaf]: skipped ${e.holeSec.toFixed(1)} s to group ${jump.group}`);
    dropStaleLatency(([, , g]) => g !== undefined && g < jump.group, true);
    dropStaleLatency(([t]) => t < jump.atMs, false);
  });
  // A new subscription restarts the track's ids: groups published across the
  // outage or switch were never requested, so they are not loss.
  (player as any).engine?.on('recovery_action', ({ action }: any) => {
    if (action.type !== 'track_resubscribe') return;
    const why = `${String(action.trigger).replaceAll('_', ' ')}${action.reason ? ` ("${action.reason}")` : ''}`;
    log(`Relay ended "${action.trackName}": ${why}; subscribed again`);
  });
  /** Whether the server answered the player's `.session/analytics` SUBSCRIBE; null before it did. */
  let serverOffersReport: boolean | null = null;
  (player as any).engine?.on('session_analytics', (e: any) => {
    if (e.serverTrack !== undefined) {
      serverOffersReport = e.serverTrack;
      log(e.serverTrack ? 'Analytics: the relay serves session analytics' : 'Analytics: the relay has no session analytics');
    } else if (e.reportRequest) {
      log(`Analytics: the relay's report request${e.metricSets ? `: sets ${e.metricSets.join(', ')}` : ''}`
        + `${e.intervalMs ? `, every ${e.intervalMs / 1000} s` : ''}`);
    } else if (e.intervalMs !== undefined) {
      log(e.intervalMs === null ? 'Analytics: reports on this session stopped'
        : `Analytics: reports on this session every ${e.intervalMs / 1000} s`);
    }
  });
  (player as any).engine?.on('track_subscribed', (e: any) => {
    rebaseSeqs(objSeq, { dropPending: true, track: e.mediaType });
    // 'ready' precedes track selection, so the pickers are empty until now.
    fillTrackPickers();
  });
  (player as any).on('media_object', (e: any) => {
    if (refusedTracks.size > 0) noteTrackBack(e.trackName);
    if ((e.mediaType === 'video' || e.mediaType === 'audio') && e.kind === 'data') {
      const nowMs = performance.now();
      firstMediaObjectMs ??= nowMs;
      traceArrival(e, nowMs);
      lastArrivalMs[e.mediaType as 'video' | 'audio'] = nowMs;
    }
    noteObject(e);
    const picked = e.kind === 'data' ? pickCaptureTime(e.captureTimes) : undefined;
    if (e.kind === 'data') noteTiming(e, picked);
    const sampleGroup = e.groupId ?? e.group;
    const latGroup = sampleGroup === undefined ? undefined : BigInt(sampleGroup);
    if (e.mediaType === 'audio' && picked) {
      const audioLatencyMs = wallNowMs() - picked.us / 1000;
      const nowMs = performance.now();
      if (Math.abs(audioLatencyMs) < 120_000 && !inStartupHold(nowMs, ARRIVAL_CHARTS_HOLD_MS)) {
        audioLatWindow.push([nowMs, audioLatencyMs, latGroup]);
      }
    }
    if (e.mediaType !== 'video' || e.kind !== 'data') return;

    const arrivalMs = performance.now();
    // Without a wall-clock source, the stamp is media time.
    const captureMs = picked ? picked.us / 1000
      : e.captureTimestamp && e.captureTimestamp > 0n ? Number(e.captureTimestamp) / 1000
      : 0;

    if (captureMs && prevCaptureMs) {
      // D = (Rj - Ri) - (Sj - Si);  J += (|D| - J) / 16
      const d = (arrivalMs - prevArrivalMs) - (captureMs - prevCaptureMs);
      jitterEwma += (Math.abs(d) - jitterEwma) / 16;
    } else if (prevArrivalMs) {
      const interval = arrivalMs - prevArrivalMs;
      if (expectedIntervalMs) jitterEwma += (Math.abs(interval - expectedIntervalMs) - jitterEwma) / 16;
      expectedIntervalMs = expectedIntervalMs
        ? expectedIntervalMs * 0.9 + interval * 0.1 : interval;
    }

    prevArrivalMs = arrivalMs;
    if (captureMs) {
      prevCaptureMs = captureMs;
      let latencyMs = wallNowMs() - captureMs;
      latencySource = picked?.source ?? null;
      relativeDelay = !picked;
      if (relativeDelay) {
        // A lower value, or a jump past any plausible delay, rebases.
        if (relativeBaseMs === null || latencyMs < relativeBaseMs || latencyMs - relativeBaseMs > 120_000) {
          relativeBaseMs = latencyMs;
        }
        latencyMs -= relativeBaseMs;
      }
      // Kept whatever the sign: a publisher stamping ahead of its own clock,
      // or an unsynchronised pair of machines, is an offset the tick removes.
      // Only a stamp too far out to be a clock difference is dropped.
      // Arrivals go on while the picture is frozen; they are not what is on screen.
      const now = performance.now();
      if (Math.abs(latencyMs) < 120_000 && frozenSinceMs === null && !inStartupHold(now, ARRIVAL_CHARTS_HOLD_MS)) {
        const sample: [number, number, bigint | undefined] = [now, latencyMs, latGroup];
        latWindow.push(sample);
        latHistory.push(sample);
        if (latencyMs > tickWorstRawMs) tickWorstRawMs = latencyMs;
      }
    }
  });

  /** Backing-store size for the element. Assigning width or height reallocates
   *  and clears the canvas, so it is done only when the size changed. */
  function fitCanvas(canvas: HTMLCanvasElement): [number, number] {
    const w = Math.floor(canvas.clientWidth * devicePixelRatio);
    const h = Math.floor(canvas.clientHeight * devicePixelRatio);
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    return [w, h];
  }

  /** Samples further apart than this are drawn as a gap (a stalled tick); a hidden page ticks at 1 Hz. */
  const CHART_GAP_MS = 2_000;

  /** x for a time on a chart of width `w` ending at `nowMs`. */
  const chartX = (atMs: number, nowMs: number, w: number) =>
    ((atMs - (nowMs - CHART_SPAN_MS)) / CHART_SPAN_MS) * w;

  /** Trace one series against the sample times; NaN and time gaps lift the pen. */
  function traceSeries(ctx: CanvasRenderingContext2D, data: number[], nowMs: number,
                       w: number, yOf: (v: number) => number): void {
    let pen = false;
    data.forEach((v, i) => {
      if (!Number.isFinite(v)) { pen = false; return; }
      const x = chartX(sampleAtMs[i]!, nowMs, w);
      if (pen && sampleAtMs[i]! - sampleAtMs[i - 1]! <= CHART_GAP_MS) ctx.lineTo(x, yOf(v));
      else ctx.moveTo(x, yOf(v));
      pen = true;
    });
  }

  function drawSpark(canvas: HTMLCanvasElement, nowMs: number, data: number[],
                     color: string, refLine = 0,
                     marks?: number[]): void {
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const [w, h] = fitCanvas(canvas);
    ctx.clearRect(0, 0, w, h);
    const live = data.filter(Number.isFinite);
    if (live.length < 2) return;
    const max = Math.max(...live, refLine) * 1.15 || 1;
    const yOf = (v: number) => h - (v / max) * (h - 6) - 3;
    if (refLine > 0) {
      ctx.beginPath();
      ctx.setLineDash([4 * devicePixelRatio, 4 * devicePixelRatio]);
      ctx.moveTo(0, yOf(refLine));
      ctx.lineTo(w, yOf(refLine));
      ctx.strokeStyle = chartColors.grid;
      ctx.lineWidth = devicePixelRatio;
      ctx.stroke();
      ctx.setLineDash([]);
    }
    for (const m of marks ?? []) {
      ctx.fillStyle = chartColors.loss;
      ctx.fillRect(chartX(m, nowMs, w) - devicePixelRatio, 0, 2 * devicePixelRatio, h);
    }
    ctx.beginPath();
    traceSeries(ctx, data, nowMs, w, yOf);
    ctx.strokeStyle = color;
    ctx.lineWidth = chartLine * devicePixelRatio;
    ctx.stroke();
  }

  /** Two series on one scale — only comparable on a shared axis. */
  function drawSpark2(canvas: HTMLCanvasElement, nowMs: number, a: number[], aColor: string,
                      b: number[], bColor: string, refLine = 0,
                      marks?: number[], peak?: { atMs: number; value: number } | null): void {
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const [w, h] = fitCanvas(canvas);
    ctx.clearRect(0, 0, w, h);
    const max = Math.max(1, refLine,
      ...a.filter(Number.isFinite), ...b.filter(Number.isFinite)) * 1.15;
    const yOf = (v: number) => h - (v / max) * (h - 6) - 3;
    if (refLine > 0) {
      ctx.beginPath();
      ctx.setLineDash([4 * devicePixelRatio, 4 * devicePixelRatio]);
      ctx.moveTo(0, yOf(refLine));
      ctx.lineTo(w, yOf(refLine));
      ctx.strokeStyle = chartColors.grid;
      ctx.lineWidth = devicePixelRatio;
      ctx.stroke();
      ctx.setLineDash([]);
    }
    for (const m of marks ?? []) {
      ctx.fillStyle = chartColors.loss;
      ctx.fillRect(chartX(m, nowMs, w) - devicePixelRatio, 0, 2 * devicePixelRatio, h);
    }
    for (const [data, color] of [[a, aColor], [b, bColor]] as Array<[number[], string]>) {
      if (data.filter(Number.isFinite).length < 2) continue;
      ctx.beginPath();
      traceSeries(ctx, data, nowMs, w, yOf);
      ctx.strokeStyle = color;
      ctx.lineWidth = chartLine * devicePixelRatio;
      ctx.stroke();
    }
    if (peak) {
      // Off the curves' scale, the dot is pinned to the top edge.
      const r = 2.5 * devicePixelRatio;
      ctx.beginPath();
      ctx.arc(chartX(peak.atMs, nowMs, w), Math.max(r, yOf(peak.value)), r, 0, 2 * Math.PI);
      ctx.fillStyle = chartColors.max;
      ctx.fill();
    }
  }

  // ── Transport Metrics panel ───────────────────────────────────────
  // Polled only while the panel is open. Cells match the playback metrics:
  // green measures, amber marks a counter that should stay at zero, grey is n/a.
  let prevWtBytes = 0;
  let prevWtAtMs = 0;
  /** Text from a peer, safe inside the panel's markup. */
  const esc = (text: unknown): string => String(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const unit = (text: string, tone = '') => `<span class="u${tone ? ` ${tone}` : ''}">${text}</span>`;
  const tcell = (label: string, v: string, units = '', tone = '', tip = TRANSPORT_TIPS[label]) =>
    `<div class="cell"${tip ? ` title="${esc(tip)}"` : ''}>${label}:<b${tone ? ` class="${tone}"` : ''}>${v}${units}</b></div>`;
  /** A measured figure with its unit; n/a when absent. */
  const fig = (label: string, v: number | undefined, digits: number, u: string, scale = 1) =>
    (v !== undefined ? tcell(label, (v / scale).toFixed(digits), unit(u), 'num') : tcell(label, 'n/a', '', 'na'));
  /** A counter that should stay at zero: amber once it is not. */
  const count = (label: string, v: number | undefined) =>
    (v !== undefined ? tcell(label, String(v), '', v > 0 ? 'fault' : '') : tcell(label, 'n/a', '', 'na'));
  /** Browser or relay: a heading of facts over its own cells. */
  interface MetricGroup { head: string; cells: string[] }
  /** A fact in a group heading. */
  const fact = (v: string, tip?: string) => `<b${tip ? ` title="${esc(tip)}"` : ''}>${v}</b>`;
  /** The groups in one grid: on one line each heading spans its own cells (see fitRow). */
  const metricsRow = (groups: MetricGroup[]): string => {
    let col = 1;
    const html = groups.map((g, i) => {
      const start = col;
      col += Math.max(1, g.cells.length);
      return `<div class="sec" style="--span:${col - start}">${g.head}</div>` + g.cells.map((c, j) =>
        (i > 0 && j === 0 ? c.replace('class="cell"', `class="cell row-start" style="--start:${start}"`) : c)).join('');
    }).join('');
    advGrid.style.setProperty('--cols', String(col - 1));
    return html;
  };
  /** One line while it fits the panel, aligned columns otherwise. */
  const fitRow = (): void => {
    advGrid.classList.add('one-line');
    if (advGrid.scrollWidth > advGrid.clientWidth + 1) advGrid.classList.remove('one-line');
  };
  addEventListener('resize', () => { if (advPanel.open) fitRow(); });
  const serverReport = (): ServerSessionReport | null | undefined => (player as any).engine?.serverSessionReport;
  const isRelay = (report: ServerSessionReport | null | undefined): boolean =>
    report?.reporter['relay'] === true || report?.reporter['role'] === 'relay';
  const num = (set: MetricSet | undefined, k: string): number | undefined =>
    (typeof set?.[k] === 'number' ? set[k] as number : undefined);
  /** The server's `.session/analytics` report about this session. Smoothed RTT and the queues are on the charts below. */
  const relayGroup = (): MetricGroup | null => {
    const report = serverReport();
    if (!report) {
      return serverOffersReport === false
        ? { head: `Server · ${fact('no report', 'The server does not offer a report on this session.')}`, cells: [] } : null;
    }
    const ageS = Math.max(0, (Date.now() - report.receivedAt) / 1000);
    const session = report.sets.find((s) => s.type === 'session');
    const transport = report.sets.find((s) => s.type === 'transport' && s.id === session?.['transportId'])
      ?? report.sets.find((s) => s.type === 'transport');
    const head = [
      isRelay(report) ? 'Relay' : 'Server',
      ...(session?.['state'] !== undefined ? [fact(esc(session['state']), TRANSPORT_TIPS['session'])] : []),
      `${ageS < 10 ? ageS.toFixed(1) : Math.round(ageS)} s ago`,
    ].join(' · ');
    return {
      head,
      cells: transport ? [
        fig('rtt min', num(transport, 'minRtt'), 1, 'ms', 1e-3),
        fig('rtt latest', num(transport, 'latestRtt'), 1, 'ms', 1e-3),
        fig('rtt var', num(transport, 'rttVar'), 1, 'ms', 1e-3),
        count('pkts lost', num(transport, 'packetsLost')),
        fig('bytes tx', num(transport, 'bytesSent'), 1, 'MB', 1e6),
        fig('cwnd', num(transport, 'congestionWindow') ?? num(transport, 'cwnd'), 0, 'KB', 1024),
        fig('in flight', num(transport, 'bytesInFlight'), 0, 'KB', 1024),
        fig('send rate', num(transport, 'availableBitrate'), 2, 'Mbps', 1e6),
      ] : [],
    };
  };
  /** WebTransport getStats() figures, for a browser that gives them. */
  const connStatsCells = (st: Record<string, number>): string[] => {
    const lost = st['packetsLost'] ?? 0;
    const rcvd = st['packetsReceived'] ?? 0;
    const lossPct = rcvd + lost > 0 ? (lost / (rcvd + lost)) * 100 : 0;
    const bytes = st['bytesReceived'] ?? 0;
    const nowMs = performance.now();
    // Wire goodput, which includes every stream and MOQT overhead — not the
    // media bitrate the catalog advertises.
    const goodputMbps = prevWtAtMs && bytes > prevWtBytes
      ? ((bytes - prevWtBytes) * 8) / ((nowMs - prevWtAtMs) * 1000)
      : 0;
    prevWtBytes = bytes; prevWtAtMs = nowMs;
    const cells = [
      fig('rtt smoothed', st['smoothedRtt'], 1, 'ms'),
      fig('rtt min', st['minRtt'], 1, 'ms'),
      fig('rtt var', st['rttVariation'], 1, 'ms'),
      tcell('pkts lost', String(lost), unit(`${lossPct.toFixed(2)}%`), lost > 0 ? 'fault' : ''),
      tcell('pkts rx/tx', `${rcvd}/${st['packetsSent'] ?? 0}`),
      fig('bytes rx', bytes, 1, 'MB', 1e6),
      fig('goodput', goodputMbps, 2, 'Mbps'),
      fig('send rate', st['estimatedSendRate'], 2, 'Mbps', 1e6),
      tcell('streams made', `${st['numIncomingStreamsCreated'] ?? 0}/${st['numOutgoingStreamsCreated'] ?? 0}`),
    ];
    // Datagram counters only exist once a datagram has moved.
    for (const k of Object.keys(st)) {
      if (k.startsWith('datagrams.')) cells.push(tcell(esc(k.slice(10)), String(st[k]), '', '', 'WebTransport datagram counter.'));
    }
    return cells;
  };
  /** Audio recovered with FETCH, when this session uses it. */
  const repairCells = (): string[] => {
    const r = repairStats();
    if (!r) return [];
    return [
      tcell('audio repair', `${r.fetches}/${r.fetchesFilled}/${r.fetchesFailed}`, '', r.fetchesFailed > 0 ? 'fault' : ''),
      r.fillP50Ms === null ? tcell('repair fill', 'n/a', '', 'na')
        : tcell('repair fill', `${Math.round(r.fillP50Ms)}/${Math.round(r.fillMaxMs!)}`, unit('ms'), 'num'),
    ];
  };
  /** This browser's side: the connection's attributes in the heading, then its figures and open streams. */
  const browserGroup = (conn: any, st: Record<string, number> | null | undefined,
                        streams: StreamStatsTotals | null | undefined): MetricGroup => {
    const info: TransportInfo | undefined = conn?.transportInfo;
    const head = [
      'Browser',
      ...(conn ? [] : ['not connected']),
      ...(info?.protocol ? [fact(esc(info.protocol), TRANSPORT_TIPS['protocol'])] : []),
      ...(info?.congestionControl ? [`cc ${fact(esc(info.congestionControl), TRANSPORT_TIPS['congestion'])}`] : []),
    ].join(' · ');
    const cells: string[] = [];
    if (info?.reliability) cells.push(tcell('datagrams', info.reliability === 'supports-unreliable' ? 'yes' : 'no'));
    if (info?.maxDatagramSize !== undefined) cells.push(fig('max datagram', info.maxDatagramSize, 0, 'B'));
    if (streams) {
      cells.push(
        tcell('streams in/out', `${streams.receiveStreams}/${streams.sendStreams}`),
        fig('unread', streams.bytesReceived - streams.bytesRead, 0, 'KB', 1024),
        fig('unacked', streams.bytesSent - streams.bytesAcknowledged, 0, 'KB', 1024),
      );
    }
    if (st && Object.keys(st).length > 0) cells.push(...connStatsCells(st));
    return { head, cells: [...cells, ...repairCells()] };
  };
  const renderTransport = async (): Promise<void> => {
    if (!advPanel.open) return;
    const conn = (player as any).engine?.connection;
    const [st, streams] = await Promise.all([conn?.getTransportStats?.(), conn?.getStreamStats?.()]);
    if (!advPanel.open) return;
    const relay = relayGroup();
    advGrid.innerHTML = metricsRow([browserGroup(conn, st, streams), ...(relay ? [relay] : [])]);
    fitRow();
  };
  // Transport charts: bitrate sampled each second from the start, so it is full when the panel opens;
  // the relay's figures from each of its reports, which carry transport and subscriptions only while the panel is open.
  const TRANSPORT_SPAN_MS = 60_000;
  /** Video received and the video bitrate the catalog advertises, kbps. */
  const bitrateChart = new SparkSeries(2, TRANSPORT_SPAN_MS);
  const relayRttChart = new SparkSeries(1, TRANSPORT_SPAN_MS);
  /** Bytes the relay holds for this viewer, audio and video, KB; marks where it dropped objects. */
  const relayQueueChart = new SparkSeries(2, TRANSPORT_SPAN_MS);
  let relayReportAt = 0;
  let relayDroppedSeen = 0;
  /** The catalog's queue at the relay, KB, and each subscription's state and queue, for the relay queue label. */
  let relayCatalogKb = Number.NaN;
  let relayQueueTip = '';
  const catalogVideoKbps = (): number => {
    const name = (player as any).engine?.currentVideoTrack as string | undefined;
    const track = (parsedCatalog as { tracks?: Array<{ name?: string; bitrate?: number }> } | null)?.tracks?.find((t) => t.name === name);
    return typeof track?.bitrate === 'number' ? track.bitrate / 1000 : Number.NaN;
  };
  const sampleTransportCharts = (): void => {
    const now = performance.now();
    bitrateChart.push(now, trackKbps('video') ?? Number.NaN, catalogVideoKbps());
    const report = serverReport();
    if (!report || report.receivedAt === relayReportAt) return;
    relayReportAt = report.receivedAt;
    const transport = report.sets.find((s) => s.type === 'transport');
    const rtt = transport?.['smoothedRtt'];
    if (typeof rtt === 'number') relayRttChart.push(now, rtt * 1000);
    const subs = report.sets.filter((s) => s.type === 'subscription');
    if (subs.length === 0) {
      relayCatalogKb = Number.NaN;
      relayQueueTip = '';
      return;
    }
    const queued = (name: string | undefined) => {
      const q = subs.find((s) => s['trackName'] === name)?.['queuedBytes'];
      return typeof q === 'number' ? q / 1024 : Number.NaN;
    };
    const engine = (player as any).engine;
    relayQueueChart.push(now, queued(engine?.currentAudioTrack), queued(engine?.currentVideoTrack));
    relayCatalogKb = queued(player.subscriptions.find((s) => s.kind === 'catalog')?.trackName);
    relayQueueTip = subs.map((sub) => {
      const kb = num(sub, 'queuedBytes');
      return [
        `${sub['trackName'] ?? sub.id}: ${sub['state'] ?? 'state not reported'}`,
        ...(sub['paused'] === true || sub['forward'] === false ? ['paused'] : []),
        ...(num(sub, 'priority') !== undefined ? [`priority ${num(sub, 'priority')}`] : []),
        `queue ${num(sub, 'queuedObjects') ?? '—'} objects / ${kb !== undefined ? (kb / 1024).toFixed(0) : '—'} KB`,
        `dropped ${num(sub, 'objectsDropped') ?? 0}`,
      ].join(' · ');
    }).join('\n');
    const dropped = subs.reduce((n, s) => n + (typeof s['objectsDropped'] === 'number' ? s['objectsDropped'] as number : 0), 0);
    if (dropped > relayDroppedSeen) relayQueueChart.mark(now);
    relayDroppedSeen = dropped;
  };
  const tcLabel = (id: string, html: string) => { document.getElementById(id)!.innerHTML = html; };
  const tcFixed = (v: number | undefined, digits: number) => (v === undefined ? '—' : v.toFixed(digits));
  const renderTransportCharts = (): void => {
    if (!advPanel.open) return;
    const now = performance.now();
    const opts = { grid: chartColors.grid, mark: chartColors.loss, lineWidth: chartLine };
    tcLabel('tc-bitrate-label', `bitrate: v:<b class="ser-v">${tcFixed(bitrateChart.last(0), 0)}</b>`
      + ` a:<b class="ser-a">${tcFixed(trackKbps('audio') ?? undefined, 0)}</b> kbps`);
    drawSparkline(document.getElementById('tc-bitrate') as HTMLCanvasElement, bitrateChart, now,
      [{ index: 1, color: chartColors.grid, dashed: true }, { index: 0, color: chartColors.video }], opts);
    const offered = serverOffersReport !== false;
    tcLabel('tc-rtt-label', offered ? `relay rtt: <b>${tcFixed(relayRttChart.last(0), 0)}</b> ms` : 'relay rtt: <b class="na">n/a</b>');
    drawSparkline(document.getElementById('tc-rtt') as HTMLCanvasElement, relayRttChart, now,
      [{ index: 0, color: chartColors.value }], { ...opts, floor: 20 });
    tcLabel('tc-queue-label', offered
      ? `relay queue: a:<b class="ser-a">${tcFixed(relayQueueChart.last(0), 0)}</b>/v:<b class="ser-v">${tcFixed(relayQueueChart.last(1), 0)}</b>`
        + (relayCatalogKb >= 0.5 ? `/catalog:<b>${relayCatalogKb.toFixed(0)}</b>` : '') + ' KB'
        + (relayDroppedSeen > 0 ? ` · dropped <b class="warn">${relayDroppedSeen}</b>` : '')
      : 'relay queue: <b class="na">n/a</b>');
    const queueLabel = document.getElementById('tc-queue-label')!;
    if (offered && relayQueueTip) queueLabel.title = relayQueueTip; else queueLabel.removeAttribute('title');
    drawSparkline(document.getElementById('tc-queue') as HTMLCanvasElement, relayQueueChart, now,
      [{ index: 0, color: chartColors.audio }, { index: 1, color: chartColors.video }], { ...opts, floor: 4 });
  };
  const rawPanes = mountSessionTrackPanes(advPanel, 'this player', () => renderRaw());
  function renderRaw(): void {
    if (!advPanel.open || !rawPanes.open) return;
    rawPanes.render((player as any).engine?.sessionTrackGroups as SessionTrackGroups | null | undefined,
      isRelay(serverReport()) ? 'relay' : 'server');
  }
  // An open panel asks the server for its session, transport and subscription figures; a closed one withdraws it.
  // Applied again once the player exists, and to each new one, so a panel opened first still asks.
  let panelRequest: { engine: unknown; open: boolean } | null = null;
  const applyPanelRequest = (): void => {
    const engine = (player as any).engine;
    if (!engine?.requestServerReports || (panelRequest?.engine === engine && panelRequest?.open === advPanel.open)) return;
    engine.requestServerReports(advPanel.open ? { metricSets: ['session', 'transport', 'subscription'], intervalMs: 2000 } : null);
    panelRequest = { engine, open: advPanel.open };
  };
  /** Draws the Playback charts from the last tick; null before the first. */
  let drawPlayback: (() => void) | null = null;
  advPanel.addEventListener('toggle', () => {
    applyPanelRequest();
    if (advPanel.open) {
      renderDiagGrid();
      drawPlayback?.();
    }
    void renderTransport();
    renderTransportCharts();
    renderRaw();
  });

  let advTick = 0;
  let latencyRaises = 0;
  let latencyLowers = 0;
  setInterval(() => {
    watchVideo();
    applyPanelRequest();
    if (++advTick % 4 === 0) {
      void renderTransport();
      sampleTransportCharts();
      renderTransportCharts();
      renderRaw();
    }
    // The MSE adapter exists only after the catalog. Its recovery reports are
    // informational slots the engine leaves to the app.
    const ms = (player as any).engine?.mediaSource;
    if (ms && ms.onPlayheadAdjust === null) {
      ms.onPlayheadAdjust = (kind: string, from: number, to: number) =>
        log(`[MSE] ${kind === 'nudge' ? 'stall nudge' : 'post-stall snap to live edge'} `
          + `${from.toFixed(2)} → ${to.toFixed(2)}`);
      ms.onWedge = (info: { rung: number; currentTime: number; readyState: number; bufferedRanges: string }) =>
        log(`[MSE] playhead wedged (rung ${info.rung}) at t=${info.currentTime.toFixed(2)} `
          + `rs=${info.readyState} buffered=${info.bufferedRanges}${describeBuffers()}`);
      ms.onLiveEdgeResync = (reason: string) => log(`[MSE] live-edge resync (${reason})`);
      ms.onChaseFloor = (floorSec: number, aheadSec: number) =>
        log(`[MSE] stalled with ${Math.round(aheadSec * 1000)}ms buffered while catching up; `
          + `catch-up now stops at ${Math.round(floorSec * 1000)}ms`);
    }
    if (ms && ms.debug === !debug) ms.debug = debug;
    // At most one line per 30 s bypass window, however often it re-arms.
    const bypasses: number = (player as any).engine?.cmafAssembler?.audioOrderStats?.bypasses ?? 0;
    if (bypasses > audioBypassesReported && performance.now() - audioBypassLoggedAtMs >= 30_000) {
      log(`CMAF audio: gap holds keep expiring unfilled, so audio gaps pass through without a hold `
        + `for 30 s (${bypasses - audioBypassesReported} since the last report, ${bypasses} in all)`);
      audioBypassesReported = bypasses;
      audioBypassLoggedAtMs = performance.now();
    }
    // Per-track depth ahead of the playhead: MSE SourceBuffers on CMAF; on LOC
    // the render queue and the audio scheduled in WebAudio.
    const tickNowMs = performance.now();
    renderStatusBadges(tickNowMs);
    const eng = (player as any).engine;
    noteVideoHoles(eng?.mediaSource);
    const byKind = eng?.mediaSource?.getBufferAheadMsByKind?.();
    const renderer = (player as any).renderer;
    if (renderer && renderer.onFrameDrawn === null) {
      renderer.onFrameDrawn = (captureUs: number, drawnAtWallMs: number) => {
        noteFrameShown(performance.now());
        noteFrameDrawn(captureUs, drawnAtWallMs);
      };
    }
    // An empty render queue is 0 ms ahead, not a missing sample.
    const vMs = byKind ? byKind.video
      : renderer ? (renderer.queuedAheadMs ?? 0) : null;
    const aMs = byKind ? byKind.audio
      : (((player as any).audioOutput?.scheduledAheadSec ?? null) != null
        ? (player as any).audioOutput.scheduledAheadSec * 1000 : null);
    // A hidden page ticks at 1 Hz or slower. Queue depths and the drift fit would
    // measure that throttle, so they skip it; latency and jitter come from arrivals.
    const hidden = document.hidden;

    // The playhead is watched on MSE only, while it should be moving.
    const engStats = eng?.stats;
    const videoEl = byKind ? playerContainer.querySelector('video') : null;
    const watchPlayhead = videoEl !== null && !hidden && player.state === 'playing'
      && engStats?.timeToFirstFrameMs != null;
    const freezeSince = freezeWatch.update({
      nowMs: tickNowMs,
      ongoingStallMs: engStats?.ongoingStallMs ?? 0,
      playheadSec: watchPlayhead ? videoEl.currentTime : null,
      playbackRate: videoEl?.playbackRate ?? 1,
      holeStartSec: watchPlayhead ? holeAtPlayhead(videoEl.currentTime) : null,
    });
    if (freezeSince !== null && (frozenSinceMs === null || freezeSince < frozenSinceMs)) {
      withdrawLatencySince(freezeSince);
    }
    frozenSinceMs = freezeSince;
    const frozen = frozenSinceMs !== null;
    updatePictureFrozen(tickNowMs, hidden, frozenSinceMs);

    const arrivalsSettling = inStartupHold(tickNowMs, ARRIVAL_CHARTS_HOLD_MS);
    const queueSettling = inStartupHold(tickNowMs, QUEUED_CHART_HOLD_MS);
    if (arrivalsSettling) jitterEwma = 0;

    // Trimmed here, not on arrival, so an outage empties the window and leaves a gap.
    while (latWindow.length && tickNowMs - latWindow[0]![0] > LAT_WINDOW_MS) latWindow.shift();
    while (latHistory.length && tickNowMs - latHistory[0]![0] > CHART_SPAN_MS + LAT_WINDOW_MS) latHistory.shift();
    const latRaw = latWindow.map(([, v]) => v);
    // Remove the clock divergence. The constant offset stays: one-way delay
    // cannot separate it from transit.
    if (!hidden && latRaw.length) clockDrift.addSample(tickNowMs, Math.min(...latRaw));
    const drift = clockDrift.estimate(tickNowMs);
    clockDriftMsPerMin = drift?.msPerMin ?? null;
    clockDriftApplied = drift?.applied ?? false;
    let driftCorrectionMs = drift?.correctionMs ?? 0;
    const errMs = clockErrorMs();
    const rawFloorMs = latRaw.length ? Math.min(...latRaw) : null;
    // Latency below zero past the clock error: the drift fit is wrong.
    if (!relativeDelay && driftCorrectionMs !== 0 && rawFloorMs !== null && rawFloorMs - driftCorrectionMs < -errMs) {
      log(`Clock: latency read ${(driftCorrectionMs - rawFloorMs).toFixed(0)} ms below zero `
        + `(±${errMs.toFixed(0)} ms); re-anchored`);
      reanchorClock();
      driftCorrectionMs = 0;
      clockDriftMsPerMin = null;
      clockDriftApplied = false;
    }
    // Even uncorrected below zero: the publisher's clock is ahead of ours.
    const ahead = relativeDelay ? null : rawFloorMs === null ? clockAhead : clockAheadMs(rawFloorMs, errMs);
    if ((ahead === null) !== (clockAhead === null)) {
      log(ahead === null ? 'Clock: latency measurable again'
        : `Clock: publisher timestamps are ${ahead.toFixed(0)} ms ahead of this page (±${errMs.toFixed(0)} ms); `
          + 'latency withheld until the clocks agree');
    }
    clockAhead = ahead;
    lastDriftCorrectionMs = driftCorrectionMs;
    const latVals = driftCorrectionMs
      ? latRaw.map((v) => v - driftCorrectionMs) : latRaw;
    while (audioLatWindow.length && tickNowMs - audioLatWindow[0]![0] > LAT_WINDOW_MS) audioLatWindow.shift();
    const audioLat = audioLatWindow.map(([, v]) => v - driftCorrectionMs);
    audioLatPct = audioLat.length
      ? [percentile(audioLat, 0.5), percentile(audioLat, 0.95), percentile(audioLat, 0.99)].map(shownLatencyMs) as
        [number, number, number] : null;
    // MSE plays behind its buffered end, so on screen is roughly arrival plus that buffer.
    // The buffered-ahead term is a sawtooth between appends: report its p50
    // over the chart's window, as the drawn-frame E2E is on LOC.
    if (byKind && latVals.length && !frozen && !queueSettling) playoutWindow.push([tickNowMs, percentile(latVals, 0.5) + byKind.video]);
    while (playoutWindow.length && tickNowMs - playoutWindow[0]![0] > LAT_WINDOW_MS) playoutWindow.shift();
    cmafPlayoutMs = playoutWindow.length ? percentile(playoutWindow.map(([, v]) => v), 0.5) : null;
    while (screenWindow.length && tickNowMs - screenWindow[0]![0] > LAT_WINDOW_MS) screenWindow.shift();
    const screenVals = screenWindow.map(([, v]) => v - driftCorrectionMs);
    // Every series takes a value on every tick, NaN where there is nothing to
    // report, so all of them index the same sample times.
    const have = latVals.length > 0 && !frozen && clockAhead === null;
    const queued = player.state !== 'idle' && !hidden;
    sampleAtMs.push(tickNowMs);
    latP50Samples.push(have ? shownLatencyMs(percentile(latVals, 0.5)) : NaN);
    latP95Samples.push(have ? shownLatencyMs(percentile(latVals, 0.95)) : NaN);
    latTickMaxSamples.push(Number.isFinite(tickWorstRawMs) && !frozen && clockAhead === null
      ? shownLatencyMs(tickWorstRawMs - driftCorrectionMs) : NaN);
    jitSamples.push(!arrivalsSettling && (prevCaptureMs || expectedIntervalMs) ? jitterEwma : NaN);
    queuedASamples.push(queued && !queueSettling ? (aMs ?? NaN) : NaN);
    queuedVSamples.push(queued && !queueSettling ? (vMs ?? NaN) : NaN);
    tickWorstRawMs = -Infinity;
    trimSamples(tickNowMs);

    const peakMs = maxFinite(latTickMaxSamples);
    const peakAt = peakMs === null ? -1 : latTickMaxSamples.indexOf(peakMs);
    // An adaptive posture moves the buffer: show the one in force (the LOC cushion, else the MSE hold).
    const smooth = player.stats.latency;
    const cushionTargetSec: number | undefined = eng?.mediaSource?.cushionTargetSec;
    const targetNowMs = smooth ? Math.round(renderCushionMs() ?? smooth.heldMs)
      : cushionTargetSec !== undefined ? Math.round(cushionTargetSec * 1000) : targetLatencyMs;
    if (smooth && (smooth.raises !== latencyRaises || smooth.lowers !== latencyLowers)) {
      log(`Latency: buffer ${smooth.raises !== latencyRaises ? 'raised' : 'lowered'} to `
        + `${Math.round(smooth.heldMs)} ms (bound ${smooth.ceilingMs} ms; ${smooth.raises} raised, ${smooth.lowers} lowered)`);
      latencyRaises = smooth.raises;
      latencyLowers = smooth.lowers;
    }
    overlayAudioMs = aMs ?? null;
    overlayVideoMs = vMs ?? null;
    overlayTargetMs = targetNowMs || null;
    overlayDefaultInitialMs ??= overlayTargetMs;
    // One measurement (queued) against one setting (target). The render
    // cushion is a third name for the same region and pub_media pins it equal
    // to the target anyway, so it is not shown; rate and chase state are.
    const rateNow = (playerContainer.querySelector('video')?.playbackRate ?? 1);
    const audioOut = (player as any).audioOutput;
    if (audioOut && audioOut.onUnderrun === null) audioOut.onUnderrun = noteUnderrun;
    const stale = (player as any).engine?.staleVideoDrops;
    if (stale && stale.count !== staleDropsReported && tickNowMs - staleDropsReportedAtMs >= 1_000) {
      log(`Stale video dropped before MSE: ${stale.count - staleDropsReported} object(s), `
        + `latest group ${stale.group} below floor ${stale.floor} · total ${stale.count}`);
      staleDropsReported = stale.count;
      staleDropsReportedAtMs = tickNowMs;
    }
    if (tickNowMs - underrunReportAtMs >= UNDERRUN_REPORT_MS) {
      underrunReportAtMs = tickNowMs;
      reportCompat();
      const order = audioOrderNote();
      const anyRepair = orderStats().some(([, o]) => o.restored + o.missing + o.late > 0);
      if (order && order !== audioOrderReported && anyRepair) {
        audioOrderReported = order;
        log(`CMAF${order}`);
      }
      const chaseStarts: number | undefined = (player as any).engine?.mediaSource?.chaseStarts;
      if (chaseStarts !== undefined && chaseStarts !== chaseStartsReported) {
        log(`[MSE] catch-up (1.05x) started ${chaseStarts - chaseStartsReported}× in the last `
          + `${UNDERRUN_REPORT_MS / 1000}s · ${chaseStarts} in all`);
        chaseStartsReported = chaseStarts;
      }
      const rs = repairStats();
      if (rs && (rs.filled !== repairReported.filled || rs.failed !== repairReported.failed
          || rs.fetches !== repairReported.fetches)) {
        const filled = rs.filled - repairReported.filled;
        const failed = rs.failed - repairReported.failed;
        log(`Audio repair in ${UNDERRUN_REPORT_MS / 1000}s: ${filled + failed} lost → ${filled} filled by FETCH, `
          + `${failed} still lost · ${rs.fetches - repairReported.fetches} FETCHes · `
          + `${rs.fetchesFilled}/${rs.fetches} filled in all, fill p50/max ${fmtFillMs(rs)}`);
        repairReported = { filled: rs.filled, failed: rs.failed, fetches: rs.fetches };
      }
      const u = underrunWindow;
      if (u.count > 0) {
        const lagNow = Math.max(0, ...lagSamples.map(([, d]) => d));
        const pct = clockAhead !== null ? 'clock' : audioLatPct ? audioLatPct.map((v) => v.toFixed(0)).join('/') : '—';
        log(`Audio underruns in ${UNDERRUN_REPORT_MS / 1000}s: ${u.count}, `
          + `${(u.gapSec * 1000).toFixed(0)} ms silent · ${u.late} late `
          + `(worst ${(u.worstLateSec * 1000).toFixed(0)} ms past its slot) · `
          + `${u.onTime} on time after missing audio · `
          + `audio arrival p50/p95/p99 ${pct} ms · lag ${lagNow.toFixed(0)} ms`);
      }
      underrunWindow = emptyUnderrunWindow();
    }
    // One label for one concept: playout sped up to shed latency. CMAF does it
    // with the video element's playbackRate, LOC inside WebAudioOutput where
    // there is none to read — the value carries the difference, not the name.
    const chaseRate = audioOut ? (audioOut.chasing ? 1.02 : 1) : rateNow;

    // The chase acts on `lead`, which the panel cannot see; the queue also holds
    // the cushion and output buffering, so it alone is no contradiction. Log a
    // lead above the target with the chase idle, or a large queue with no lead
    // at all (alignedTime null: no chase or snap could have run).
    if (audioOut && targetLatencyMs > 0) {
      const qMs = audioOut.scheduledAheadSec * 1000;
      const leadSec = audioOut.captureLeadSec;
      const contradiction = leadSec === null
        ? qMs > targetLatencyMs * 2 : leadSec * 1000 > targetLatencyMs;
      if (contradiction && !audioOut.chasing && tickNowMs - lastChaseNoteMs > 5_000) {
        lastChaseNoteMs = tickNowMs;
        const lagNow = Math.max(0, ...lagSamples.map(([, d]) => d));
        log(`chase idle: queued=${qMs.toFixed(0)}ms target=${targetLatencyMs}ms `
          + `lead=${leadSec == null ? 'null' : (leadSec * 1000).toFixed(0) + 'ms'} `
          + `lag=${lagNow.toFixed(0)}ms snaps=${audioOut.liveEdgeSnapCount ?? 0}`);
      }
    }

    const clockFault = clockAhead !== null;
    const clockOffset = referenceClock.offset;
    // Reports carry only frames aged with the offset in force, never the CMAF estimate.
    const reportVals = screenWindow.filter(([t]) => t >= clockAdoptedAtMs).map(([, v]) => v - driftCorrectionMs);
    liveLatencyForReportsMs = reportedLiveLatencyMs({
      medianMs: reportVals.length ? percentile(reportVals, 0.5) : null,
      clockCalibrated: clockOffset !== null, clockShared: publisherClockShared, clockFault, relativeDelay, frozen,
    });
    renderOverlayLine();

    // The Playback charts and readouts as of this tick: drawn now while transport metrics is open, and when it opens.
    drawPlayback = (): void => {
      drawSpark2(latSpark, tickNowMs, latP50Samples, chartColors.p50, latP95Samples, chartColors.p95, 0, undefined,
        peakAt >= 0 ? { atMs: sampleAtMs[peakAt]!, value: peakMs! } : null);
      drawSpark(jitSpark, tickNowMs, jitSamples, chartColors.jitter);
      drawSpark2(cusSpark, tickNowMs, queuedASamples, chartColors.audio, queuedVSamples, chartColors.video,
                 targetNowMs, stallMarks);
      cusAVal.textContent = aMs != null ? aMs.toFixed(0) : '—';
      cusVVal.textContent = vMs != null ? vMs.toFixed(0) : '—';
      // a − v, following the order the pair is printed in.
      cusDVal.textContent = (vMs != null && aMs != null)
        ? `${aMs - vMs >= 0 ? '+' : ''}${(aMs - vMs).toFixed(0)}` : '—';
      cusTarget.textContent = targetNowMs ? `${targetNowMs}` : '—';
      // Own strings only — no remote input reaches this, so markup is safe here.
      cusCushion.innerHTML = audioOut || rateNow !== 1
        ? `<span class="wide">rate: </span><b${chaseRate > 1 ? '' : ' class="idle"'}>${chaseRate.toFixed(2)}x</b>`
        : '';
      // Nothing is on screen to be late: a figure here would describe arrivals only.
      const STALLED = 'stalled';
      // A publisher clock ahead of ours makes every figure here meaningless: say so instead.
      const CLOCK = 'clock';
      const shown = (v: number): string => shownLatencyMs(v).toFixed(0);
      latVal.textContent = frozen ? STALLED : clockFault ? CLOCK : latVals.length ? shown(percentile(latVals, 0.5)) : '—';
      latP95.textContent = frozen ? STALLED : clockFault ? CLOCK : latVals.length ? shown(percentile(latVals, 0.95)) : '—';
      // Own strings only; the short word is for a phone-width label.
      const kind = relativeDelay ? 'relative' : 'latency';
      if (latKind.dataset.kind !== kind) {
        latKind.dataset.kind = kind;
        latKind.innerHTML = relativeDelay
          ? '<span class="wide">relative delay</span><span class="narrow">rel delay</span>'
          : '<span class="wide">latency</span><span class="narrow">lat</span>';
      }
      latScreen.textContent = frozen ? STALLED : relativeDelay ? '—' : clockFault ? CLOCK
        : screenVals.length ? shown(percentile(screenVals, 0.5))
        : cmafPlayoutMs != null ? `≈${shown(cmafPlayoutMs)}` : '—';
      latMax.textContent = frozen ? STALLED : clockFault ? CLOCK : peakMs?.toFixed(0) ?? '—';
      for (const el of [latVal, latP95, latMax, latScreen]) el.style.color = clockFault ? 'var(--warn)' : '';
      // Drift details ride the label's hover; an empty title falls back to the chart's.
      latLabel.title = relativeDelay
        ? 'The stream carries media time, not a capture clock: delay above the lowest seen.'
        : [clockAhead !== null
            ? `Publisher timestamps are ${clockAhead.toFixed(0)} ms ahead of this page (clock error ±${errMs.toFixed(0)} ms): `
              + 'latency is not measurable until the clocks agree.' : '',
          latencySource ? SOURCE_TIP[latencySource] : '',
          clockOffset
            ? `Clock: ${(clockOffset.offsetMs >= 0 ? '+' : '') + clockOffset.offsetMs.toFixed(0)} ms against `
              + `${new URL(clockUrl).host}, ±${(clockOffset.rttMs / 2).toFixed(0)} ms; applied to latency and E2E.`
            : 'No clock reference answered: this machine\'s clock, uncorrected.',
          clockDriftMsPerMin !== null
          ? `Clock drift ${clockDriftMsPerMin.toFixed(1)} ms/min; `
            + (clockDriftApplied ? `${driftCorrectionMs.toFixed(0)} ms removed. Constant offset remains.`
              : 'not applied until it holds steadily across the window.')
          : ''].filter(Boolean).join(' ');
      jitVal.textContent = lastFinite(jitSamples)?.toFixed(1) ?? '—';
    };
    if (advPanel.open) drawPlayback();
  }, TICK_MS);

  // ── CMSF / MSF catalog panel ──────────────────────────────────────
  // Redrawn only on catalog events (initial + deltas), never per frame.
  // Catalog values are remote input: built as text nodes, never HTML.

  /** Audio, then video, then anything else in the order it arrived. */
  const trackRank = (role: unknown): number =>
    role === 'audio' ? 0 : role === 'video' ? 1 : 2;

  /** CMSF when any track is CMAF or LOCMAF, else MSF, with the catalog's version. */
  const catalogLabel = (packagings: unknown[], version: unknown): string => {
    const format = packagings.some((p) => p === 'cmaf' || p === 'locmaf') ? 'CMSF' : 'MSF';
    const v = String(version ?? '?');
    return `${format} ${v.startsWith('draft-') ? v : `v${v}`}`;
  };

  // Audio delivery shown on its catalog line while audio objects arrive as datagrams.
  let audioViaDatagrams = false;
  let datagramAudioSeen = 0;
  let datagramAudioAtMs = -Infinity;
  const audioDetail = (base: string): string => (audioViaDatagrams ? `${base} · datagrams` : base);
  function noteAudioDatagrams(): void {
    const count: number = (player as any).engine?.datagramObjects?.audio ?? 0;
    const nowMs = performance.now();
    if (count > datagramAudioSeen) {
      datagramAudioSeen = count;
      datagramAudioAtMs = nowMs;
    }
    const via = nowMs - datagramAudioAtMs < 3_000;
    if (via === audioViaDatagrams) return;
    audioViaDatagrams = via;
    if (!catalogShown()) return;
    const dt = catTracks.querySelector<HTMLElement>('.cat-track.audio .dt');
    if (dt?.dataset['base'] !== undefined) dt.textContent = audioDetail(dt.dataset['base']);
  }

  let timeoutAllowed = false;
  let deliveryTimeoutInForce: number | undefined;
  /** Brings the relay's delivery timeout in line with the latency settings. */
  function applyDeliveryTimeout(typedMs: number | undefined, catalogMs: number | undefined): void {
    const ms = deliveryTimeoutMs({ targetLatencyMs: typedMs, congestionControl }, catalogMs, timeoutAllowed, deliveryTimeoutOverride);
    if (ms === deliveryTimeoutInForce) return;
    player.updatePlayback({ deliveryTimeoutMs: ms });
    deliveryTimeoutInForce = ms;
    log(ms === undefined ? 'Delivery timeout: none' : `Delivery timeout: the relay drops media it has held for ${ms} ms`);
  }

  /** The catalog's target and isLive: the adaptive floor, the badge, the Target latency placeholder. */
  function noteCatalogLatency(tracks: any[]): void {
    const catalogMs = catalogTargetLatencyMs || undefined;
    targetLabel = targetText(targetLatencyOverrideMs, catalogMs);
    const targetField = document.getElementById('s-target') as HTMLInputElement | null;
    if (targetField) targetField.placeholder = catalogMs ? `Catalog (${catalogMs} ms)` : 'Catalog';
    const next = playbackLatency({ targetLatencyMs: targetLatencyOverrideMs, congestionControl }, catalogMs);
    if (next.smoothFloorMs !== latency.smoothFloorMs || next.smoothCeilingMs !== latency.smoothCeilingMs) {
      try {
        player.updatePlayback({ smoothFloorMs: next.smoothFloorMs, smoothCeilingMs: next.smoothCeilingMs });
        latency = next;
        log(`Latency: buffer floor ${next.smoothFloorMs} ms from the catalog, bound ${next.smoothCeilingMs} ms`);
      } catch (err) {
        log(`Latency: catalog floor not applied: ${(err as Error).message}`);
      }
    }
    timeoutAllowed = timeoutSuits(tracks);
    applyDeliveryTimeout(targetLatencyOverrideMs, catalogMs);
    const isLive = catalogIsLive(tracks);
    const state = nextLiveState(liveState, isLive);
    if (state !== liveState) {
      if (state === 'ended') log("Broadcast ENDED: the catalog's isLive turned false");
      else if (state === 'vod') log('Catalog isLive false: VOD');
      else if (liveState !== null) log('Broadcast LIVE again: catalog isLive true');
      else if (isLive === undefined) log('Catalog tracks carry no isLive; treated as live');
      liveState = state;
    }
    renderStateBadge();
  }

  function renderCatalog(cat: any): void {
    const tracks: any[] = cat?.tracks ?? [];
    const videoTrack = tracks.find((t) => (t.role ?? t.name) === 'video');
    traceVideoInit = videoTrack?.packaging === 'cmaf' ? cmafInit(cat, videoTrack) : null;
    tracePrev = null;
    traceMaxEnd = null;
    audioCodec = tracks.find((t) => (t.role ?? t.name) === 'audio')?.codec ?? null;
    // Absent on the --ts path: the live demuxer has no framerate to declare.
    videoFps = Number(videoTrack?.framerate) || null;
    noteCatalogViews(tracks);
    fillTrackPickers();
    // The engine runs at the URL override when one is given.
    catalogTargetLatencyMs = Math.max(0, ...tracks.map((t) => Number(t.targetLatency) || 0));
    targetLatencyMs = targetLatencyOverrideMs ?? catalogTargetLatencyMs;
    noteCatalogLatency(tracks);
    // Same header as the broadcaster's catalog panel.
    catalogLabelText = catalogLabel(tracks.map((t) => t.packaging), receivedVersion ?? cat?.version);
    parsedCatalog = cat;
    renderCatalogView();
  }

  /** The catalog's tracks, one line each, while the catalog is shown. */
  function renderCatalogTracks(): void {
    if (!catalogShown()) return;
    const tracks: any[] = (parsedCatalog as { tracks?: any[] } | null)?.tracks ?? [];
    // Display order only; the catalog keeps its published order.
    const ordered = [...tracks].sort((a, b) => trackRank(a.role ?? a.name) - trackRank(b.role ?? b.name));
    catTracks.replaceChildren(...ordered.map((t) => {
      const row = document.createElement('div');
      // Whitelisted: remote input must not reach the class attribute.
      const role = (t.role ?? t.name) === 'video' ? ' video'
        : (t.role ?? t.name) === 'audio' ? ' audio' : '';
      row.className = `cat-track${role}`;
      const name = document.createElement('span');
      name.className = 'nm';
      name.textContent = `${t.name ?? '(unnamed)'}:`;
      // Remote input: a text node, never markup.
      const detail = document.createElement('span');
      detail.className = 'dt';
      detail.textContent = [
        t.codec,
        t.width && t.height ? `${t.width}×${t.height}` : '',
        // 24000/1001 arrives as 23.976043701171875; three places is the most
        // that distinguishes real rates.
        t.framerate ? `${Number(Number(t.framerate).toFixed(3))}fps` : '',
        t.samplerate ? `${t.samplerate}Hz` : '',
        t.channelConfig ? `${t.channelConfig}ch` : '',
        t.bitrate ? `${Math.round(t.bitrate / 1000)}kbps` : '',
        t.initRef ? `init=${t.initRef}` : '',
      ].filter(Boolean).join(' · ');
      if (role === ' audio') {
        detail.dataset['base'] = detail.textContent;
        detail.textContent = audioDetail(detail.textContent);
      }
      const badge = document.createElement('span');
      badge.className = 'badge idle';
      badge.dataset['track'] = String(t.name ?? '');
      badge.textContent = 'FWD --';
      row.append(name, detail, badge);
      return row;
    }));
  }

  // The pane shows the last full catalog as received, values untouched and
  // fields in display order; "parsed" shows the engine's catalog with deltas applied.
  let parsedCatalog: unknown = null;
  let receivedCatalog: string | null = null;
  /** The last full catalog's `version` as sent; the parsed catalog holds the parser's number. */
  let receivedVersion: unknown;
  let receivedBytes = 0;
  let deltasSinceReceived = 0;
  let showParsed = false;
  function showCatalogJson(): void {
    if (!catalogShown()) return;
    const received = !showParsed && receivedCatalog !== null;
    catJson.textContent = received
      ? receivedCatalog
      : JSON.stringify(orderCatalogForDisplay(parsedCatalog), null, 2);
    const deltas = deltasSinceReceived === 0 ? ''
      : ` +${deltasSinceReceived} delta${deltasSinceReceived > 1 ? 's' : ''}`;
    catView.textContent = received ? `${receivedBytes}B${deltas}` : 'parsed';
    catView.title = received
      ? 'The catalog as received; click for the parsed catalog'
      : 'The parsed catalog; click for the catalog as received';
    catSize.hidden = false;
  }
  /** A full catalog replaces the received view; a delta is counted against it. */
  function noteReceivedCatalog(text: string, bytes: number): void {
    let obj: unknown;
    try {
      obj = JSON.parse(text);
    } catch {
      receivedCatalog = text;
      receivedBytes = bytes;
      deltasSinceReceived = 0;
      return;
    }
    const full = typeof obj === 'object' && obj !== null && !Array.isArray(obj)
      && 'version' in obj && (obj as { deltaUpdate?: unknown }).deltaUpdate !== true;
    if (full) {
      receivedVersion = (obj as { version?: unknown }).version;
      receivedCatalog = JSON.stringify(orderCatalogForDisplay(obj), null, 2);
      receivedBytes = bytes;
      deltasSinceReceived = 0;
    } else {
      deltasSinceReceived++;
    }
  }
  catView.addEventListener('click', () => {
    showParsed = !showParsed;
    showCatalogJson();
  });

  // Periodic catalog refreshes repeat an unchanged catalog; logging each one
  // buries the stall lines. Log and redraw only on a real change.
  let lastCatalogKey = '';
  let analyticsRequest: ReturnType<typeof findAnalyticsRequest> = null;
  const logAnalytics = (): void => {
    if (!analyticsRequest) return;
    const { namespace, trackName, intervalMs } = analyticsRequest;
    log(!analyticsSetting ? 'Analytics: the broadcast asks for reports; off in Settings'
      : `Analytics: reporting to ${namespace}/${trackName} every ${intervalMs / 1000} s`);
  };
  // The version as sent too: draft-01 and draft-02 parse to the same catalog.
  const catalogKey = (cat: any): string => JSON.stringify({ ...cat, generatedAt: undefined, receivedVersion });
  player.on('catalog_received', ({ catalog }) => {
    catalogArrived = true;
    lastCatalogKey = catalogKey(catalog);
    log(`Catalog received: ${catalog?.tracks?.length ?? 0} track(s)`);
    analyticsRequest = findAnalyticsRequest(catalog?.publishTracks);
    logAnalytics();
    renderCatalog(catalog);
  });
  player.on('catalog_updated', ({ catalog }) => {
    const key = catalogKey(catalog);
    if (key === lastCatalogKey) return;
    lastCatalogKey = key;
    analyticsRequest = findAnalyticsRequest(catalog?.publishTracks);
    log('Catalog changed');
    renderCatalog(catalog);
  });
  // Size goes in the header; `?debug=1` also logs each object's head.
  let rawSeen = 0;
  // The publisher's clock reference (catalog root `g5Clock`), checked against this page's.
  let publisherClockKey = '';
  const hostOf = (url: string): string | null => { try { return new URL(url).host; } catch { return null; } };
  const notePublisherClock = (text: string): void => {
    let clock: { source?: unknown; uncertaintyMs?: unknown } | undefined;
    try { clock = (JSON.parse(text) as { g5Clock?: typeof clock }).g5Clock; } catch { return; }
    const source = typeof clock?.source === 'string' ? hostOf(clock.source) : null;
    publisherClockErrMs = typeof clock?.uncertaintyMs === 'number' ? clock.uncertaintyMs : 0;
    const key = clock === undefined ? 'absent' : source ?? 'none';
    if (key === publisherClockKey) return;
    publisherClockKey = key;
    const here = hostOf(clockUrl);
    if (clock === undefined) {
      log('Clock: the catalog names no publisher clock; E2E assumes it is right');
    } else if (source === null) {
      log("Clock: the publisher's clock is uncorrected; E2E includes its error");
    } else if (source === here) {
      const u = typeof clock.uncertaintyMs === 'number' ? ` (publisher ±${clock.uncertaintyMs} ms)` : '';
      log(`Clock: publisher and this page both follow ${here}${u}`);
    } else {
      log(`Clock: the publisher follows ${source}, this page ${here}; E2E includes the difference between them`);
    }
    publisherClockShared = source !== null && source === here;
    if (!publisherClockShared) liveLatencyForReportsMs = null;
    latScreen.dataset.clock = publisherClockShared ? 'shared' : 'unshared';
  };
  player.on('catalog_raw', ({ bytes, text }) => {
    rawSeen++;
    // Empty text: the bytes were not UTF-8.
    if (text) {
      noteReceivedCatalog(text, bytes);
      showCatalogJson();
      notePublisherClock(text);
    }
    if (!debug) return;
    const head = text === null ? '(not UTF-8)' : text.slice(0, 120);
    log(`Catalog raw #${rawSeen}: ${bytes}B ${head}`);
  });

  renderCatalogView = () => {
    if (!catalogShown()) return;
    renderCatalogStatus();
    renderCatalogTracks();
    if (parsedCatalog !== null || receivedCatalog !== null) showCatalogJson();
    showBadges(performance.now());
  };
  wireCopy(logCopy, () => logPanel.text());
  logCopy.addEventListener('click', (e) => e.preventDefault());
  wireCopy(catCopy, () => catJson.textContent ?? '');

  // ── Controls ──────────────────────────────────────────────────────

  const setPlayIcon = (playing: boolean): void => {
    playBtn.classList.toggle('playing', playing);
    playBtn.title = playing ? 'Pause' : 'Play';
    playBtn.setAttribute('aria-label', playBtn.title);
  };
  /** On phones the speaker opens the volume popup; elsewhere it mutes. */
  const labelSpeaker = (): void => {
    if (phoneBar.matches) {
      muteBtn.title = 'Volume';
      muteBtn.setAttribute('aria-expanded', String(volumeGroup.classList.contains('open')));
    } else {
      setVolumePopOpen(false);
      muteBtn.title = muteBtn.classList.contains('muted') ? 'Unmute' : 'Mute';
      muteBtn.removeAttribute('aria-expanded');
    }
    muteBtn.setAttribute('aria-label', muteBtn.title);
  };
  const setMuteIcon = (muted: boolean): void => {
    for (const btn of [muteBtn, popMuteBtn]) {
      btn.classList.toggle('muted', muted);
      btn.title = muted ? 'Unmute' : 'Mute';
      btn.setAttribute('aria-label', btn.title);
    }
    labelSpeaker();
  };
  setPlayIcon(false);
  setMuteIcon(player.muted);
  volumeBar.value = String(Math.round(player.volume * 100));
  /** Saves the viewer's own choices for this tab; a mute the autoplay policy forces is not one. */
  const saveAudioChoice = (): void => {
    try {
      sessionStorage.setItem(VOLUME_KEY, String(player.volume));
      sessionStorage.setItem(MUTED_KEY, player.muted ? '1' : '0');
    } catch { /* storage unavailable */ }
  };
  phoneBar.addEventListener('change', labelSpeaker);

  playBtn.addEventListener('click', () => {
    log(player.state === 'playing' ? 'Pause: play/pause button' : 'Play: play/pause button');
    if (player.state === 'playing') player.pause();
    else player.play();
  });

  // Paused time is neither an arrival gap, a timeline jump nor a frozen picture.
  let pausedAtMs: number | null = null;
  player.on('pause', () => { pausedAtMs = performance.now(); });
  player.on('play', () => {
    if (pausedAtMs === null) return;
    const nowMs = performance.now();
    log(`Resumed after ${((nowMs - pausedAtMs) / 1000).toFixed(1)} s paused`);
    pausedAtMs = null;
    lastResumeMs = nowMs;
    tracePrev = null;
    traceMaxEnd = null;
    if (lastFrameShownMs !== null) lastFrameShownMs = frameRunSinceMs = nowMs;
  });

  let pausedByUser = false;
  player.on('play', () => {
    setPlayIcon(true);
    if (!pausedByUser) return;
    pausedByUser = false;
    // Delivery stops while paused: neither the skipped ids nor the buffered hole is loss.
    rebaseSeqs(objSeq, { dropPending: false });
    const ranges: Array<[number, number]> | undefined =
      (player as any).engine?.mediaSource?.bufferedRanges?.('video');
    if (ranges?.length) noteSkippedHole(ranges[ranges.length - 1]![1]);
  });
  player.on('pause', () => {
    setPlayIcon(false);
    pausedByUser = true;
  });

  seekBar.addEventListener('input', () => player.seek(Number(seekBar.value)));
  volumeBar.addEventListener('input', () => {
    player.setVolume(Number(volumeBar.value) / 100);
    saveAudioChoice();
  });
  muteBtn.addEventListener('click', () => {
    if (phoneBar.matches) setVolumePopOpen(!volumeGroup.classList.contains('open'));
    else void player.toggleMute().then(saveAudioChoice);
  });
  popMuteBtn.addEventListener('click', () => { void player.toggleMute().then(saveAudioChoice); });
  player.on('volumechange', ({ muted }) => setMuteIcon(muted));

  for (const sel of [viewSelect, qualitySelect, audioSelect, langSelect]) {
    sel.addEventListener('change', () => gearPopup?.closeUnlessEditing());
  }
  applyPlaybackQuery = (query: URLSearchParams): void => {
    const p = playbackParams(query);
    const catalogMs = catalogTargetLatencyMs || undefined;
    const next = playbackLatency({ targetLatencyMs: p.targetLatencyMs, congestionControl }, catalogMs);
    player.updatePlayback({
      latencyMode: next.latencyMode === 'smooth' ? 'smooth' : undefined,
      targetLatencyMs: next.targetLatencyMs,
      smoothFloorMs: next.smoothFloorMs,
      smoothCeilingMs: next.smoothCeilingMs,
      renderCushionFloorMs: p.renderCushionFloorMs,
      renderCushionMaxMs: p.renderCushionMaxMs,
      maxCatchUpRate: p.catchUpRate,
      logLevel: p.debug ? 'debug' : undefined,
      analytics: analyticsFromQuery(query),
    });
    latency = next;
    applyDeliveryTimeout(p.targetLatencyMs, catalogMs);
    const analyticsWas = analyticsSetting;
    analyticsSetting = analyticsFromQuery(query);
    ({ renderCushionFloorMs, renderCushionMaxMs, catchUpRate, debug, targetLatencyMs: targetLatencyOverrideMs } = p);
    targetLatencyMs = targetLatencyOverrideMs ?? catalogTargetLatencyMs;
    targetLabel = targetText(targetLatencyOverrideMs, catalogMs);
    renderStateBadge();
    const parts = [postureLabel(congestionControl), targetLabel];
    if (latency.latencyMode === 'smooth') {
      parts.push(`buffer from ${latency.smoothFloorMs} ms up to ${latency.smoothCeilingMs} ms`);
    }
    if (renderCushionFloorMs !== undefined) parts.push(`cushion ${renderCushionFloorMs} ms`);
    if (renderCushionMaxMs !== undefined) parts.push(`cushion max ${renderCushionMaxMs} ms`);
    if (catchUpRate !== undefined) parts.push(`catch-up ${catchUpRate}x`);
    if (debug) parts.push('debug');
    log(`Playback settings applied: ${parts.join(', ')}`);
    if (analyticsSetting !== analyticsWas) logAnalytics();
  };
  document.addEventListener('click', (e) => {
    if (!volumeGroup.contains(e.target as Node)) setVolumePopOpen(false);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    // Focus inside the closing popup returns to the speaker.
    const popFocused = volumeGroup.classList.contains('open')
      && popMuteBtn.parentElement!.contains(document.activeElement);
    setVolumePopOpen(false);
    if (popFocused) muteBtn.focus();
  });

  qualitySelect.addEventListener('change', () => {
    const val = qualitySelect.value;
    void player.setQuality(val === 'auto' ? 'auto' : Number(val))
      .catch((err: unknown) => log(`Quality switch failed: ${(err as Error).message}`));
  });
  // A switch commits at the new track's next group; a refused one is rolled back.
  const switchFrom = (sel: HTMLSelectElement, what: string, run: () => Promise<void>): void => {
    sel.addEventListener('change', () => {
      void run().catch((err: unknown) => {
        log(`${what} switch failed: ${(err as Error).message}`);
        fillTrackPickers();
      });
    });
  };
  /** Resolves once the program switch has committed (selectProgram resolves when it starts). */
  const programCommitted = (renderGroup: number): Promise<void> => new Promise((resolve, reject) => {
    if (player.currentProgram === renderGroup) { resolve(); return; }
    const timer = setTimeout(() => { off(); reject(new Error(`program ${renderGroup} did not start within 10 s`)); }, 10_000);
    const off = player.on('program_changed', ({ toProgram }) => {
      if (toProgram !== renderGroup) return;
      clearTimeout(timer);
      off();
      resolve();
    });
  });
  // A view in another program switches the program first, then the view within it.
  switchFrom(viewSelect, 'View', async () => {
    const [rgText, altText] = viewSelect.value.split(':');
    const renderGroup = rgText ? Number(rgText) : undefined;
    const altGroup = Number(altText);
    if (renderGroup !== undefined && renderGroup !== player.currentProgram) {
      await player.selectProgram(renderGroup);
      await programCommitted(renderGroup);
    }
    if (altGroup !== player.currentView) await player.selectView(altGroup);
  });
  // A feed switch keeps the language playing when the feed has it.
  switchFrom(audioSelect, 'Audio', () => {
    const feed = audioFeeds().find((f) => f[0]!.name === audioSelect.value) ?? [];
    const lang = player.availableAudioTracks.find((t) => t.name === player.currentAudioTrackName)?.lang;
    const track = feed.find((t) => lang !== undefined && t.lang === lang) ?? feed[0];
    return track ? player.selectAudioTrack(track.name) : Promise.resolve();
  });
  switchFrom(langSelect, 'Language', () => player.selectAudioTrack(langSelect.value));

  // ── Load ──────────────────────────────────────────────────────────

  log(`Relay: ${relayUrl}`);
  log(`Namespace: ${namespace}`);
  setText('conn-relay', relayUrl);
  setText('conn-ns', namespace);
  for (const id of ['conn-relay', 'conn-ns']) {
    const el = document.getElementById(id);
    if (el) copyOnClick(el);
  }
  setText('conn-draft', draftVersion === undefined ? 'auto' : String(draftVersion));
  setupBadgeState = { tone: 'wait', detail: `SETUP to ${relayUrl}; awaiting the relay` };
  // Closing, reloading or navigating away ends the session now instead of at the
  // relay's idle timeout. A page kept in the back/forward cache stays connected.
  window.addEventListener('pagehide', (e) => {
    if (e.persisted) return;
    void (player as any).engine?.connection?.close().catch(() => { /* already closed */ });
  });
  player.load().catch((err) => {
    const { message } = err as Error;
    log(player.retryLoad(message) ? `No session: ${message}` : `Fatal: ${message}`);
  });
}

void main();
