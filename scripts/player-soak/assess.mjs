/**
 * Soak metrics from a case's observation stream: 250 ms page samples (see
 * scripts/player-acceptance/assessment.mjs for their fields) and 1 s ticks
 * carrying the player's stats, per-object latency summaries and events.
 * Report-only, except the verdict: no-playback when nothing played, no-audio
 * when the catalog lists an audio track that is never heard, and, under an
 * adverse profile, unrecovered when no fresh frame follows a disruption or the
 * picture is still frozen at the end. A ladder case adds its ABR switches, and a
 * pauseWhenHidden case how each return from a hidden tab played.
 */

const STALL_MS = 500;
const FROZEN_MS = 1500;
const AUDIO_GAP_MS = 500;
const AUDIBLE_RMS = 0.015;
const AUDIO_CODEC = /^(mp4a|opus|ac-3|ec-3|flac|vorbis|alac|ulaw|alaw|pcm)/i;

const median = (values) => {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};
const quantile = (values, q) => {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
};

/** Intervals of at least `minMs` where `active(sample)` is false, from sample wall times. */
export function quietIntervals(samples, active, minMs) {
  const out = [];
  let since = null;
  for (const s of samples) {
    if (active(s)) {
      if (since !== null && s.wallMs - since >= minMs) out.push({ startMs: since, durationMs: s.wallMs - since });
      since = null;
    } else {
      since ??= s.wallMs;
    }
  }
  const last = samples.at(-1);
  if (since !== null && last && last.wallMs - since >= minMs) out.push({ startMs: since, durationMs: last.wallMs - since, open: true });
  return out;
}

function intervalSummary(intervals) {
  return {
    count: intervals.length,
    totalMs: Math.round(intervals.reduce((n, i) => n + i.durationMs, 0)),
    longestMs: Math.round(intervals.reduce((n, i) => Math.max(n, i.durationMs), 0)),
  };
}

/** Per-minute and overall latency from 1 s summaries keyed `<media>/<source>`. */
export function latencyReport(ticks) {
  const keys = new Set(ticks.flatMap((t) => Object.keys(t.latency ?? {})));
  const t0 = ticks[0]?.wallEpochMs ?? 0;
  const out = {};
  for (const key of keys) {
    const seconds = ticks.filter((t) => t.latency?.[key]?.n > 0)
      .map((t) => ({ minute: Math.floor((t.wallEpochMs - t0) / 60_000), ...t.latency[key] }));
    const perMinute = [];
    for (const minute of [...new Set(seconds.map((s) => s.minute))].sort((a, b) => a - b)) {
      const m = seconds.filter((s) => s.minute === minute);
      perMinute.push({ minute, n: m.reduce((n, s) => n + s.n, 0), p50: median(m.map((s) => s.p50)),
        p95: quantile(m.map((s) => s.p95), 0.95), max: Math.max(...m.map((s) => s.max)) });
    }
    out[key] = {
      perMinute,
      p50: median(seconds.map((s) => s.p50)),
      p95: quantile(seconds.map((s) => s.p95), 0.95),
      max: seconds.length ? Math.max(...seconds.map((s) => s.max)) : null,
      driftMs: perMinute.length > 1 ? perMinute.at(-1).p50 - perMinute[0].p50 : 0,
    };
  }
  return out;
}

/** A freeze still open this close to the end of the run is still recovering, not unrecovered. */
const OPEN_GRACE_MS = 15_000;
/** Latency is stable again once this many consecutive seconds sit near the baseline. */
const STABLE_S = 5;
const stableBound = (baseline) => baseline * 1.2 + 50;

/**
 * Recovery from each disruption: the first fresh frame after it ends, the
 * picture outage around it, and when video latency settles back near its
 * pre-disruption median. Without scheduled disruptions, each frozen interval
 * counts as one (a publisher restart is only visible as a freeze).
 */
export function recoveryReport(samples, ticks, disruptions, frozen) {
  const events = disruptions.length > 0 ? disruptions
    : frozen.filter((f) => !f.open || f.durationMs >= OPEN_GRACE_MS).map((f) => {
      const at = samples.find((s) => s.wallMs >= f.startMs)?.wallEpochMs;
      return { kind: 'freeze', startEpochMs: at, endEpochMs: at };
    }).filter((e) => e.startEpochMs !== undefined);
  const key = Object.keys(ticks.find((t) => Object.keys(t.latency ?? {}).some((k) => k.startsWith('video/')))?.latency ?? {})
    .find((k) => k.startsWith('video/'));
  const series = key ? ticks.filter((t) => t.latency?.[key]?.n > 0).map((t) => ({ at: t.wallEpochMs, p50: t.latency[key].p50 })) : [];
  const firstStart = events[0]?.startEpochMs ?? Infinity;
  const baseline = median(series.filter((p) => p.at < firstStart).map((p) => p.p50));
  const fresh = (s, prev) => s.presentedFrames > prev.presentedFrames && s.pictureDigest !== prev.pictureDigest;
  return events.map((e) => {
    let lastFresh = null;
    let next = null;
    for (let i = 1; i < samples.length; i++) {
      const s = samples[i];
      if (!fresh(s, samples[i - 1])) continue;
      if (s.wallEpochMs < e.endEpochMs) lastFresh = s;
      else { next = s; break; }
    }
    let stableAt = null;
    if (baseline !== null) {
      const after = series.filter((p) => p.at >= e.endEpochMs);
      const i = after.findIndex((_, j) => after.slice(j, j + STABLE_S).length === STABLE_S
        && after.slice(j, j + STABLE_S).every((p) => p.p50 <= stableBound(baseline)));
      if (i >= 0) stableAt = after[i].at;
    }
    return {
      kind: e.kind,
      ...(e.method ? { method: e.method } : {}),
      startEpochMs: e.startEpochMs,
      durationMs: e.endEpochMs - e.startEpochMs,
      freshFrameAfterMs: next ? next.wallEpochMs - e.endEpochMs : null,
      outageMs: next && lastFresh ? next.wallEpochMs - lastFresh.wallEpochMs : null,
      stableLatencyAfterMs: stableAt === null ? null : stableAt - e.endEpochMs,
      baselineLatencyMs: baseline,
    };
  });
}

/**
 * An ABR switch from a player console line: direction, target track, trigger and the
 * logged reason, or null. Playwright gives a console call as its format string followed
 * by the arguments, unsubstituted; a substituted line reads too.
 */
export function abrSwitch(text) {
  let m = /frames dropped → downshift to (?:%s;.* min \S+ \S+ (\S+) \S+ \S+$|([^;\s]+))/.exec(text);
  if (m) return { direction: 'down', to: m[1] ?? m[2], kind: 'decode', reason: null };
  m = /MSE stall (?:%dms → emergency downshift to %s \S+ (\S+)|\d+ms → emergency downshift to (\S+))/.exec(text);
  if (m) return { direction: 'down', to: m[1] ?? m[2], kind: 'stall', reason: null };
  m = /→ (?:%s to %s%s \S+ \S+ \S+ (downshift|upshift) (\S+)|(downshift|upshift) to (\S+?))(?:\s+\((.*)\))?\s*$/.exec(text);
  if (!m) return null;
  const reason = m[5] ?? null;
  const kind = reason === null ? 'buffer' : /late and rising|arriving .* later/.test(reason) ? 'lag'
    : /kbps under/.test(reason) ? 'link' : /probing/.test(reason) ? 'probe' : 'other';
  return { direction: (m[1] ?? m[3]) === 'downshift' ? 'down' : 'up', to: m[2] ?? m[4], kind, reason };
}

/**
 * Renditions played, from the per-second stats (bitrate and resolution of the playing
 * track), and the switches the player logged with their reasons. Times are seconds
 * from `startEpochMs`, the play click.
 */
export function abrReport(ticks, log = [], startEpochMs = ticks[0]?.wallEpochMs ?? 0) {
  const played = ticks.filter((t) => Number(t.stats?.bitrate) > 0);
  const kbpsOf = (t) => Math.round(Number(t.stats.bitrate) / 1000);
  const at = (ms) => +((ms - startEpochMs) / 1000).toFixed(1);
  const timeline = [];
  const levels = new Map();
  let downshifts = 0;
  let upshifts = 0;
  let firstTickDownS = null;
  played.forEach((t, i) => {
    const kbps = kbpsOf(t);
    const height = t.stats.resolution?.height ?? null;
    const prev = played[i - 1];
    if (prev && kbps < kbpsOf(prev)) { downshifts++; firstTickDownS ??= at(t.wallEpochMs); }
    if (prev && kbps > kbpsOf(prev)) upshifts++;
    if (timeline.at(-1)?.kbps !== kbps) timeline.push({ atS: at(t.wallEpochMs), kbps, height });
    const level = levels.get(kbps) ?? { kbps, height, seconds: 0 };
    level.seconds += played[i + 1] ? (played[i + 1].wallEpochMs - t.wallEpochMs) / 1000 : 0;
    levels.set(kbps, level);
  });
  const switches = log.map((l) => ({ atS: at(l.t), ...abrSwitch(l.text) })).filter((s) => s.direction);
  const down = switches.filter((s) => s.direction === 'down');
  const reasons = {};
  for (const s of down) reasons[s.kind] = (reasons[s.kind] ?? 0) + 1;
  return {
    timeline,
    timeAtLevelS: [...levels.values()].sort((a, b) => b.kbps - a.kbps)
      .map((l) => ({ ...l, seconds: Math.round(l.seconds) })),
    downshifts,
    upshifts,
    firstDownshiftS: down[0]?.atS ?? firstTickDownS,
    logged: { downshifts: down.length, upshifts: switches.length - down.length, reasons, switches },
  };
}

/**
 * Per hidden-tab disruption: whether pauseWhenHidden paused delivery, the first fresh
 * frame after the return, and the stalls, frozen pictures, MSE playhead nudges (null
 * without their log) and player stall events from the return until the next hide or the end.
 * Intervals are clipped to that window; a first fresh frame past it reads null.
 */
export function hiddenPauseReport(samples, ticks, recovery, { stalls, frozen, nudges = null }) {
  const offset = samples.length ? samples[0].wallEpochMs - samples[0].wallMs : 0;
  const hides = recovery.filter((r) => r.kind === 'hidden');
  const paused = ticks.flatMap((t) => (t.events ?? []).filter((e) => e.type === 'lifecycle' && e.data?.paused)
    .map((e) => ({ at: t.wallEpochMs, reason: e.data.paused })));
  return hides.map((h, i) => {
    const visibleAt = h.startEpochMs + h.durationMs;
    const until = hides[i + 1]?.startEpochMs ?? Infinity;
    const inWindow = (epochMs) => epochMs >= visibleAt && epochMs < until;
    const after = (list) => intervalSummary(list.flatMap((x) => {
      const from = Math.max(x.startMs + offset, visibleAt);
      const to = Math.min(x.startMs + offset + x.durationMs, until);
      return to > from ? [{ ...x, startMs: from - offset, durationMs: to - from }] : [];
    }));
    const fresh = h.freshFrameAfterMs;
    return {
      startEpochMs: h.startEpochMs,
      hiddenMs: h.durationMs,
      // Drained with the next tick, up to a second after the event.
      paused: paused.find((p) => p.at > h.startEpochMs && p.at <= visibleAt + 2000)?.reason ?? null,
      freshFrameAfterMs: fresh != null && visibleAt + fresh < until ? fresh : null,
      stalls: after(stalls),
      frozen: after(frozen),
      playheadNudges: nudges === null ? null : nudges.filter((l) => inWindow(l.t)).length,
      // By when each stall happened on the page clock, not when its tick drained it.
      playerStalls: ticks.flatMap((t) => t.events ?? [])
        .filter((e) => e.type === 'stall' && inWindow(e.timeMs + offset)).length,
    };
  });
}

/** The rate of a netem spec in kbit/s, or null when it sets none. */
export function netemRateKbit(spec) {
  const m = /\brate\s+(\d+(?:\.\d+)?)(bit|kbit|mbit|gbit)\b/.exec(spec ?? '');
  if (!m) return null;
  return Number(m[1]) * { bit: 0.001, kbit: 1, mbit: 1000, gbit: 1_000_000 }[m[2]];
}

/**
 * ABR score of a ladder play from its per-second stats: the video bitrate played,
 * switches, rebuffering, and with a `capacity` timeline ([{ epochMs, kbit }], each
 * step holding until the next) utilisation and seconds on a rung above capacity.
 * Stalled time earns no bitrate. QoE is the MPC paper's (Yin et al., SIGCOMM 2015):
 * Σ bitrate·s − Σ|Δbitrate| − 4.3 × rebuffer s, in Mbps, per minute. Null when
 * nothing played.
 */
export function abrScore(ticks, stalls = [], capacity = null) {
  const played = ticks.filter((t) => Number(t.stats?.bitrate) > 0);
  if (played.length < 2) return null;
  const mbps = (t) => Number(t.stats.bitrate) / 1e6;
  const overlapMs = (a, b) => stalls.reduce((n, x) => n + Math.max(0, Math.min(b, x.endEpochMs) - Math.max(a, x.startEpochMs)), 0);
  /** [from, to, kbit] pieces of [a, b) under the capacity in effect. */
  const pieces = (a, b) => {
    const out = [];
    let kbit = null;
    let at = a;
    for (const c of capacity ?? []) {
      if (c.epochMs <= a) { kbit = c.kbit; continue; }
      if (c.epochMs >= b) break;
      if (kbit !== null) out.push([at, c.epochMs, kbit]);
      at = c.epochMs;
      kbit = c.kbit;
    }
    if (kbit !== null) out.push([at, b, kbit]);
    return out;
  };
  let wallS = 0;
  let playedS = 0;
  let mbpsS = 0;
  let capacityS = 0;
  let cappedS = 0;
  let overS = 0;
  let switches = 0;
  let switchedMbps = 0;
  played.forEach((t, i) => {
    const prev = played[i - 1];
    if (prev && mbps(t) !== mbps(prev)) {
      switches++;
      switchedMbps += Math.abs(mbps(t) - mbps(prev));
    }
    const next = played[i + 1];
    if (!next) return;
    const a = t.wallEpochMs;
    const b = next.wallEpochMs;
    const playing = Math.max(0, b - a - overlapMs(a, b)) / 1000;
    wallS += (b - a) / 1000;
    playedS += playing;
    mbpsS += mbps(t) * playing;
    for (const [from, to, kbit] of pieces(a, b)) {
      const dt = (to - from) / 1000;
      capacityS += (kbit / 1000) * dt;
      cappedS += dt;
      if (mbps(t) > kbit / 1000) overS += dt;
    }
  });
  const round = (v, d = 2) => +v.toFixed(d);
  const meanMbps = playedS > 0 ? mbpsS / playedS : 0;
  const capacityMbps = cappedS > 0 ? capacityS / cappedS : null;
  const rebufferS = stalls.reduce((n, x) => n + (x.endEpochMs - x.startEpochMs), 0) / 1000;
  return {
    meanMbps: round(meanMbps),
    capacityMbps: capacityMbps === null ? null : round(capacityMbps),
    utilisation: capacityMbps === null ? null : round(meanMbps / capacityMbps),
    overCapacityS: capacityMbps === null ? null : Math.round(overS),
    switches,
    switchedMbps: round(switchedMbps),
    rebufferS: round(rebufferS, 1),
    qoePerMin: round((mbpsS - switchedMbps - 4.3 * rebufferS) / (wallS / 60), 1),
  };
}

/**
 * Rate catch-up over the run: rate-up starts (rate rising above 1) and time at a
 * rate other than 1, from the page's running counters, or from the sampled rate
 * where a sample has none. Null when no sample carries a rate.
 */
export function catchUpReport(samples) {
  const rated = samples.filter((s) => Number.isFinite(s.playbackRate));
  if (rated.length === 0) return null;
  const first = rated[0];
  const last = rated.at(-1);
  const maxRate = Math.max(...rated.map((s) => s.playbackRate));
  if (rated.every((s) => Number.isFinite(s.rateUps) && Number.isFinite(s.rateOffMs))) {
    return { rateUps: last.rateUps - first.rateUps, timeAtRateMs: Math.round(last.rateOffMs - first.rateOffMs),
      maxRate, source: 'counters' };
  }
  let rateUps = 0;
  let timeAtRateMs = 0;
  for (let i = 1; i < rated.length; i++) {
    const prev = rated[i - 1];
    if (prev.playbackRate !== 1) timeAtRateMs += rated[i].wallMs - prev.wallMs;
    if (rated[i].playbackRate > 1 && prev.playbackRate <= 1) rateUps++;
  }
  return { rateUps, timeAtRateMs: Math.round(timeAtRateMs), maxRate, source: 'samples' };
}

const COUNTERS = ['stallCount', 'stallDurationMs', 'framesDropped', 'audioUnderruns', 'gapCount', 'framesRendered'];

export function assessSoak({ samples, ticks, expected = {}, startup = {}, disruptions = [], adverse = false, abrLog = null,
  hiddenPause = false, nudgeLog = null, capacity = null }) {
  const first = samples[0];
  const last = samples.at(-1);
  const durationMs = first && last ? last.wallMs - first.wallMs : 0;
  // A hidden page draws a canvas about once a second: the browser's throttle, not a stall.
  const advanced = (prev) => (s) => {
    const moved = prev.s === undefined || s.mediaTimeS > prev.s.mediaTimeS + 0.001;
    prev.s = s;
    return moved || s.visibility === 'hidden';
  };
  const stalls = quietIntervals(samples, advanced({}), STALL_MS);
  /** Sample wall time to epoch time. */
  const epochOffsetMs = first?.wallEpochMs !== undefined ? first.wallEpochMs - first.wallMs : 0;
  const frozen = quietIntervals(samples, (() => {
    let previous;
    return (s) => {
      const changed = previous === undefined || (s.pictureDigest !== previous.pictureDigest && s.pictureChange > 1);
      previous = s;
      return changed;
    };
  })(), FROZEN_MS);
  const audioGaps = quietIntervals(samples, (s) => s.audioRms > AUDIBLE_RMS, AUDIO_GAP_MS);

  const fpsPerMinute = [];
  for (let m = 0; first && first.wallMs + (m + 1) * 60_000 <= last.wallMs + 1; m++) {
    const a = samples.find((s) => s.wallMs >= first.wallMs + m * 60_000);
    const b = [...samples].reverse().find((s) => s.wallMs <= first.wallMs + (m + 1) * 60_000);
    if (a && b && b.wallMs > a.wallMs) fpsPerMinute.push((b.presentedFrames - a.presentedFrames) / ((b.wallMs - a.wallMs) / 1000));
  }
  const fpsMean = first && last && durationMs > 0 ? (last.presentedFrames - first.presentedFrames) / (durationMs / 1000) : 0;

  const firstStats = ticks.find((t) => t.stats)?.stats;
  const lastStats = [...ticks].reverse().find((t) => t.stats)?.stats;
  const player = {};
  for (const c of COUNTERS) player[c] = firstStats && lastStats ? lastStats[c] - firstStats[c] : null;
  const skews = ticks.map((t) => t.stats?.avSkewMs).filter(Number.isFinite);
  const cushions = ticks.map((t) => t.stats?.cushionMs).filter(Number.isFinite);
  player.avSkewMs = { p50: median(skews), max: skews.length ? Math.max(...skews.map(Math.abs)) : null };
  player.cushionMs = { p50: median(cushions), min: cushions.length ? Math.min(...cushions) : null };
  player.timeToFirstFrameMs = lastStats?.timeToFirstFrameMs ?? null;
  player.latency = lastStats?.latency ?? null;

  const events = {};
  for (const e of ticks.flatMap((t) => t.events ?? [])) events[e.type] = (events[e.type] ?? 0) + 1;

  const recovery = recoveryReport(samples, ticks, disruptions, frozen);
  const unrecovered = recovery.filter((r) => r.freshFrameAfterMs === null).length;
  // A picture that resumed after a disruption and froze again for good did not recover either.
  const endedFrozenMs = frozen.find((f) => f.open && f.durationMs >= OPEN_GRACE_MS)?.durationMs ?? null;
  const maxOf = (values) => (values.length ? Math.max(...values) : null);
  const breakdown = [...ticks].reverse().find((t) => t.stats?.ttffBreakdown?.firstFrameRenderedMs != null)?.stats.ttffBreakdown;

  const resolution = last ? { width: last.videoWidth, height: last.videoHeight } : null;
  const played = samples.length > 0 && fpsMean > 0 && last.mediaTimeS > first.mediaTimeS;
  const catalog = ticks.flatMap((t) => t.events ?? []).find((e) => e.type === 'catalog_received')?.data?.catalog;
  const advertisesAudio = Array.isArray(catalog?.tracks) && catalog.tracks.some((t) => t.role === 'audio'
    || (t.role === undefined && AUDIO_CODEC.test(t.codec ?? '')));
  const audible = samples.some((s) => s.audioRms > AUDIBLE_RMS);
  return {
    verdict: !played ? 'no-playback' : advertisesAudio && !audible ? 'no-audio'
      : adverse && (unrecovered > 0 || endedFrozenMs !== null) ? 'unrecovered' : 'played',
    audio: { advertised: advertisesAudio, audible },
    durationS: Math.round(durationMs / 1000),
    samples: samples.length,
    startup: { ...startup, ...(breakdown ? { breakdownMs: breakdown } : {}) },
    recovery: {
      events: recovery,
      unrecovered,
      endedFrozenMs,
      unsettled: recovery.filter((r) => r.stableLatencyAfterMs === null).length,
      freshFrameAfterMsMax: maxOf(recovery.map((r) => r.freshFrameAfterMs).filter(Number.isFinite)),
      stableLatencyAfterMsMax: maxOf(recovery.map((r) => r.stableLatencyAfterMs).filter(Number.isFinite)),
    },
    playback: {
      stalls: intervalSummary(stalls),
      rebufferRatio: durationMs > 0 ? +(intervalSummary(stalls).totalMs / durationMs).toFixed(4) : null,
      frozen: intervalSummary(frozen),
      audioGaps: { ...intervalSummary(audioGaps), p99Ms: audioGaps.length
        ? Math.round(quantile(audioGaps.map((g) => g.durationMs), 0.99)) : null },
      fps: { mean: +fpsMean.toFixed(2), minPerMinute: fpsPerMinute.length ? +Math.min(...fpsPerMinute).toFixed(2) : null,
        expected: expected.videoFps ?? null },
      resolution,
      resolutionMatches: expected.videoWidth ? resolution?.width === expected.videoWidth && resolution?.height === expected.videoHeight : null,
    },
    latency: latencyReport(ticks),
    catchUp: catchUpReport(samples),
    ...(abrLog ? { abr: { ...abrReport(ticks, abrLog, startup.clickedEpochMs),
      score: abrScore(ticks, stalls.map((x) => ({ startEpochMs: x.startMs + epochOffsetMs,
        endEpochMs: x.startMs + x.durationMs + epochOffsetMs })), capacity),
      ...(capacity ? { capacity } : {}) } } : {}),
    ...(hiddenPause ? { hiddenPause: hiddenPauseReport(samples, ticks, recovery, { stalls, frozen, nudges: nudgeLog }) } : {}),
    player,
    events,
    intervals: { stalls, frozen, audioGaps },
  };
}
