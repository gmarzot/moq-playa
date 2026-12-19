import { describe, it, expect } from 'vitest';
import {
  DELIVERY_PADDING_MS, SMOOTH_CEILING_MS, catalogIsLive, ccLabel, deliveryTimeoutMs, migrateLatencyQuery,
  nextLiveState, overlayLine, parseDeliveryTimeout, parseLatencySettings, playbackLatency, postureLabel, reportedLiveLatencyMs, targetText, timeoutSuits,
} from './latency-settings.js';

const q = (s: string): URLSearchParams => new URLSearchParams(s);
const fromUrl = (s: string, catalogMs?: number) => playbackLatency(parseLatencySettings(q(s)), catalogMs);

describe('URL to latency settings', () => {
  it('no targetLatency is Catalog', () => {
    expect(parseLatencySettings(q(''))).toEqual({ targetLatencyMs: undefined, congestionControl: undefined });
  });
  it('a typed target is kept', () => {
    expect(parseLatencySettings(q('targetLatency=500')).targetLatencyMs).toBe(500);
  });
  it('invalid targets fall back to Catalog', () => {
    for (const v of ['0', '-5', 'abc', '', ' ', 'Infinity']) {
      expect(parseLatencySettings(q(`targetLatency=${v}`)).targetLatencyMs).toBeUndefined();
    }
  });
  it('congestionControl takes its two values; anything else is the browser default', () => {
    expect(parseLatencySettings(q('congestionControl=low-latency')).congestionControl).toBe('low-latency');
    expect(parseLatencySettings(q('congestionControl=throughput')).congestionControl).toBe('throughput');
    expect(parseLatencySettings(q('congestionControl=bbr')).congestionControl).toBeUndefined();
  });
  it('labels each choice', () => {
    expect(postureLabel(undefined)).toBe('Browser default');
    expect(postureLabel('low-latency')).toBe('Low latency');
    expect(postureLabel('throughput')).toBe('Smooth');
  });
});

describe('settings to player options', () => {
  const smooth = (targetLatencyMs: number | undefined, smoothFloorMs: number | undefined) =>
    ({ latencyMode: 'smooth', targetLatencyMs, smoothFloorMs, smoothCeilingMs: SMOOTH_CEILING_MS });
  it('Low latency holds the target, live', () => {
    expect(fromUrl('congestionControl=low-latency&targetLatency=300', 205)).toEqual(
      { latencyMode: 'live', targetLatencyMs: 300, smoothFloorMs: undefined, smoothCeilingMs: undefined });
    expect(fromUrl('congestionControl=low-latency', 205).targetLatencyMs).toBeUndefined();
  });
  it('Browser default and Smooth adapt from the typed target', () => {
    expect(fromUrl('targetLatency=800', 205)).toEqual(smooth(800, 800));
    expect(fromUrl('congestionControl=throughput&targetLatency=800', 205)).toEqual(smooth(800, 800));
  });
  it('on Catalog they adapt from the catalog target', () => {
    expect(fromUrl('', 205)).toEqual(smooth(undefined, 205));
    expect(fromUrl('congestionControl=throughput', 205)).toEqual(smooth(undefined, 205));
  });
  it('with no target anywhere the buffer starts at the live hold', () => {
    expect(fromUrl('').smoothFloorMs).toBe(0);
    expect(fromUrl('congestionControl=throughput', 0).smoothFloorMs).toBe(0);
  });
  it('a target above the bound lifts the ceiling to it', () => {
    expect(fromUrl('congestionControl=throughput&targetLatency=5000').smoothCeilingMs).toBe(5000);
  });
});

describe('delivery timeout', () => {
  const timeout = (url: string, catalogMs: number | undefined, allowed = true) =>
    deliveryTimeoutMs(parseLatencySettings(q(url)), catalogMs, allowed, parseDeliveryTimeout(q(url)));
  it('Low latency asks for the target plus the padding', () => {
    expect(timeout('congestionControl=low-latency', 300)).toBe(300 + DELIVERY_PADDING_MS);
    expect(timeout('congestionControl=low-latency&targetLatency=800', 300)).toBe(800 + DELIVERY_PADDING_MS);
    expect(timeout('congestionControl=low-latency', undefined)).toBe(DELIVERY_PADDING_MS);
  });
  it('Browser default and Smooth ask for the buffer bound plus the padding', () => {
    for (const url of ['', 'congestionControl=throughput']) {
      expect(timeout(url, 300)).toBe(SMOOTH_CEILING_MS + DELIVERY_PADDING_MS);
      expect(timeout(url, undefined)).toBe(SMOOTH_CEILING_MS + DELIVERY_PADDING_MS);
    }
    expect(timeout('targetLatency=6000', 300)).toBe(6000 + DELIVERY_PADDING_MS);
  });
  it('a broadcast it does not suit asks for none', () => {
    for (const url of ['', 'congestionControl=throughput', 'congestionControl=low-latency']) {
      expect(timeout(url, 300, false)).toBeUndefined();
    }
  });
  it('deliveryTimeout= in the link overrides both; 0 is none', () => {
    expect(timeout('deliveryTimeout=2500', 300, false)).toBe(2500);
    expect(timeout('congestionControl=low-latency&deliveryTimeout=0', 300)).toBeUndefined();
    expect(timeout('congestionControl=low-latency&deliveryTimeout=-5', 300)).toBe(300 + DELIVERY_PADDING_MS);
  });
  it('suits LOC with one video quality, or audio alone', () => {
    const t = (role: string, packaging: string) => ({ role, packaging });
    expect(timeoutSuits([t('video', 'loc'), t('audio', 'loc'), t('audio', 'loc'), t('timeline', 'eventtimeline')])).toBe(true);
    expect(timeoutSuits([t('audio', 'loc')])).toBe(true);
    expect(timeoutSuits([t('video', 'loc'), t('video', 'loc'), t('audio', 'loc')])).toBe(false);
    expect(timeoutSuits([t('video', 'cmaf'), t('audio', 'cmaf')])).toBe(false);
    expect(timeoutSuits([])).toBe(false);
  });
});

describe('retired latency params', () => {
  it('leave a query without them alone', () => {
    expect(migrateLatencyQuery(q('ns=live&targetLatency=300'))).toBeNull();
  });
  it('latency=smooth with min and max becomes a target at the min', () => {
    const m = migrateLatencyQuery(q('ns=a&latency=smooth&latencyMin=1000&latencyMax=2000'))!;
    expect(m.toString()).toBe('ns=a&targetLatency=1000');
  });
  it('congestionControl keeps the posture', () => {
    const m = migrateLatencyQuery(q('latency=smooth&latencyMin=1000&congestionControl=low-latency'))!;
    expect(m.toString()).toBe('congestionControl=low-latency&targetLatency=1000');
  });
  it('latency=smooth alone is Catalog', () => {
    expect(migrateLatencyQuery(q('latency=smooth'))!.toString()).toBe('');
  });
  it('latencyMin replaces an older target, since the delay started there', () => {
    const m = migrateLatencyQuery(q('targetLatency=200&latency=smooth&latencyMin=2000'))!;
    expect(m.get('targetLatency')).toBe('2000');
  });
  it('an invalid or zero latencyMin sets no target', () => {
    for (const v of ['0', 'x', '-1', '']) {
      expect(migrateLatencyQuery(q(`latency=smooth&latencyMin=${v}`))!.has('targetLatency')).toBe(false);
    }
  });
  it('latency=live and min/max without smooth are dropped', () => {
    expect(migrateLatencyQuery(q('latency=live&ns=a'))!.toString()).toBe('ns=a');
    expect(migrateLatencyQuery(q('latencyMin=1000&latencyMax=2000'))!.toString()).toBe('');
  });
  it('the result parses as the new settings', () => {
    const m = migrateLatencyQuery(q('latency=smooth&latencyMin=1500&latencyMax=2500&congestionControl=throughput'))!;
    expect(playbackLatency(parseLatencySettings(m))).toEqual(
      { latencyMode: 'smooth', targetLatencyMs: 1500, smoothFloorMs: 1500, smoothCeilingMs: SMOOTH_CEILING_MS });
    expect(migrateLatencyQuery(m)).toBeNull();
  });
});

describe('overlay line', () => {
  it('names where the target came from', () => {
    expect(targetText(500, 205)).toBe('target 500 ms');
    expect(targetText(undefined, 205)).toBe('target 205 ms (catalog)');
    expect(targetText(undefined, 0)).toBe('target default');
  });
  it('shows measured latency in seconds next to the target', () => {
    const base = { targetMs: 380, initialMs: 250, initialSource: 'catalog' as const, cc: undefined, audioMs: 299, videoMs: 313 };
    expect(overlayLine(base)).toBe('target latency: 380 ms (250 ms [catalog]) · cc-algo: default · buffer: 299/313 ms');
    expect(overlayLine({ ...base, targetMs: 3000, initialMs: 0, initialSource: 'default', cc: 'throughput', audioMs: 2987.4, videoMs: 3012.6 }))
      .toBe('target latency: 3000 ms (0 ms [default]) · cc-algo: smooth · buffer: 2987/3013 ms');
    expect(overlayLine({ ...base, targetMs: null, initialSource: 'manual', cc: 'low-latency', audioMs: null, videoMs: null }))
      .toBe('target latency: — (250 ms [manual]) · cc-algo: low-latency · buffer: —/— ms');
    expect(ccLabel(undefined)).toBe('default');
    expect(ccLabel('low-latency')).toBe('low-latency');
  });
});

describe('LIVE indicator', () => {
  const tracks = (isLive: boolean | undefined) => [
    { name: 'catalog' },
    { name: 'video', role: 'video', codec: 'avc1', ...(isLive === undefined ? {} : { isLive }) },
    { name: 'audio', role: 'audio', codec: 'opus', ...(isLive === undefined ? {} : { isLive }) },
  ];
  it('reads isLive from the media tracks', () => {
    expect(catalogIsLive(tracks(true))).toBe(true);
    expect(catalogIsLive(tracks(false))).toBe(false);
    expect(catalogIsLive(tracks(undefined))).toBeUndefined();
    expect(catalogIsLive([{ name: 'timeline', isLive: false }, { role: 'video', isLive: true }])).toBe(true);
    expect(catalogIsLive([null, 3, 'x'])).toBeUndefined();
  });
  it('true is LIVE', () => {
    expect(nextLiveState(null, true)).toBe('live');
  });
  it('true then false is ENDED, and stays ENDED', () => {
    expect(nextLiveState('live', false)).toBe('ended');
    expect(nextLiveState('ended', false)).toBe('ended');
  });
  it('false from the start is VOD', () => {
    expect(nextLiveState(null, false)).toBe('vod');
    expect(nextLiveState('vod', false)).toBe('vod');
  });
  it('missing isLive is treated as live', () => {
    expect(nextLiveState(null, undefined)).toBe('live');
    expect(nextLiveState('live', undefined)).toBe('live');
  });
  it('live again after ENDED is LIVE', () => {
    expect(nextLiveState('ended', true)).toBe('live');
  });
});

describe('reported live latency', () => {
  const measured = {
    medianMs: 840, clockCalibrated: true, clockShared: true, clockFault: false, relativeDelay: false, frozen: false,
  };
  it('is the median screen latency when both ends follow the calibrated reference clock', () => {
    expect(reportedLiveLatencyMs(measured)).toBe(840);
  });
  it('reads 0 for a median within the clock error below zero, as shown', () => {
    expect(reportedLiveLatencyMs({ ...measured, medianMs: -12 })).toBe(0);
  });
  it('is not reported without samples or a shared calibrated clock, or while the readout is not a latency', () => {
    expect(reportedLiveLatencyMs({ ...measured, medianMs: null })).toBeNull();
    expect(reportedLiveLatencyMs({ ...measured, clockCalibrated: false })).toBeNull();
    expect(reportedLiveLatencyMs({ ...measured, clockShared: false })).toBeNull();
    expect(reportedLiveLatencyMs({ ...measured, clockFault: true })).toBeNull();
    expect(reportedLiveLatencyMs({ ...measured, relativeDelay: true })).toBeNull();
    expect(reportedLiveLatencyMs({ ...measured, frozen: true })).toBeNull();
  });
});
