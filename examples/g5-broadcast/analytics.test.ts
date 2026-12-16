import { describe, it, expect } from 'vitest';
import { parseCatalog } from '@openmoq/msf';
import { findAnalyticsRequest } from '@openmoq/player';
import { buildCatalogPayload } from './catalog-publisher.js';
import type { BroadcastCatalogParams } from './catalog-publisher.js';
import { BroadcastMetrics, VIEWER_METRIC_SETS, analyticsLog, analyticsOptionsFromParams, broadcasterRequest } from './analytics.js';
import type { BroadcastSample } from './analytics.js';

const PARAMS: BroadcastCatalogParams = {
  videoCodec: 'avc1.42001f', width: 1280, height: 720, fps: 30, videoBitrate: 2_000_000, targetLatencyMs: 200,
  audio: { sampleRate: 48_000, channels: 1 },
};

describe('broadcaster analytics catalog entry', () => {
  it('asks viewers to report on their own session when analytics is on', () => {
    const catalog = parseCatalog(buildCatalogPayload({ ...PARAMS, analytics: { namespace: 'g5/abc' } }));
    expect(findAnalyticsRequest(catalog.publishTracks)).toEqual({
      namespace: 'g5/abc/analytics/%reporterId%', trackName: 'analytics', metricSets: VIEWER_METRIC_SETS, intervalMs: 2000,
    });
    expect(catalog.tracks.map((t) => t.name)).toEqual(['video', 'audio']);
  });

  it('names the collector when one is given', () => {
    const catalog = parseCatalog(buildCatalogPayload({ ...PARAMS, analytics: { namespace: 'g5/abc', collector: 'https://c.example/moq' } }));
    expect(findAnalyticsRequest(catalog.publishTracks)?.connectionURI).toBe('https://c.example/moq');
  });

  it('carries no publish tracks when analytics is off', () => {
    expect(parseCatalog(buildCatalogPayload(PARAMS)).publishTracks).toBeUndefined();
  });

  it('reports its own sets on the same track layout', () => {
    expect(broadcasterRequest('g5/abc')).toEqual({ namespace: 'g5/abc/analytics/%reporterId%', trackName: 'analytics', intervalMs: 2000 });
  });
});

describe('broadcaster analytics options', () => {
  const parse = (query: string) => {
    const problems: string[] = [];
    return { options: analyticsOptionsFromParams(new URLSearchParams(query), (p) => problems.push(p)), problems };
  };

  it('reads the namespace template, track, interval, sets and collector', () => {
    expect(parse('analyticsNs=analytics/{ns}/%reporterId%&analyticsTrack=stats&analyticsInterval=1000'
      + '&analyticsSets=session,playback&analyticsCollector=https://c.example/moq')).toEqual({
      options: {
        namespaceTemplate: 'analytics/{ns}/%reporterId%', trackName: 'stats', intervalMs: 1000,
        metricSets: ['session', 'playback'], collector: 'https://c.example/moq',
      },
      problems: [],
    });
  });

  it('keeps the default and reports why for each invalid value', () => {
    const { options, problems } = parse('analyticsNs=analytics/{ns}&analyticsInterval=200&analyticsSets=playback,bogus');
    expect(options).toEqual({});
    expect(problems).toHaveLength(3);
    expect(problems[0]).toMatch(/%reporterId%/);
    expect(problems[1]).toMatch(/from 500/);
    expect(problems[2]).toMatch(/bogus/);
    expect(parse('analyticsNs=analytics//%reporterId%').problems[0]).toMatch(/empty namespace field/);
    expect(parse('analyticsInterval=1500.5').problems[0]).toMatch(/whole number/);
    expect(parse('analyticsInterval=2147483648').problems[0]).toMatch(/to 2147483647/);
  });

  it('lays out the catalog entry and the broadcaster\'s own reports', () => {
    const options = { namespaceTemplate: 'analytics/{ns}/%reporterId%', trackName: 'stats', intervalMs: 1000, metricSets: ['playback'] };
    const catalog = parseCatalog(buildCatalogPayload({ ...PARAMS, analytics: { namespace: 'g5/abc', ...options } }));
    expect(findAnalyticsRequest(catalog.publishTracks)).toEqual({
      namespace: 'analytics/g5/abc/%reporterId%', trackName: 'stats', metricSets: ['playback'], intervalMs: 1000,
    });
    expect(broadcasterRequest('g5/abc', options)).toEqual({
      namespace: 'analytics/g5/abc/%reporterId%', trackName: 'stats', intervalMs: 1000,
    });
  });
});

describe('BroadcastMetrics', () => {
  const sample = (now: number, scale: number): BroadcastSample => ({
    now, draftVersion: 18, namespace: 'g5/abc',
    transport: { smoothedRtt: 20, bytesSent: 1000 * scale },
    counters: { videoFrames: 30 * scale, keyframes: scale, videoBytes: 250_000 * scale, audioChunks: 50 * scale, audioBytes: 16_000 * scale },
    video: { codec: 'avc1.42001f', width: 1280, height: 720 },
    audio: { codec: 'opus' },
    encodeMsTotal: 90 * scale,
  });

  it('reports counters at once and rates from the second sample', () => {
    const m = new BroadcastMetrics();
    const first = m.sets(sample(1_000, 1));
    expect(first.map((s) => s.type)).toEqual(['session', 'transport', 'outbound-track', 'media-source', 'outbound-track', 'media-source']);
    const video = first.find((s) => s.id === 'MS:video')!;
    expect(video).toMatchObject({ framesEncoded: 30, keyFramesEncoded: 1, width: 1280, totalEncodeTime: 0.09 });
    expect(video['bitrate']).toBeUndefined();
    expect(video['framesPerSecond']).toBeUndefined();
    expect(first.find((s) => s.id === 'OT:video')).toMatchObject({ namespace: ['g5', 'abc'], trackName: 'video', objectsSent: 30, bytesSent: 250_000 });

    const second = m.sets(sample(2_000, 2));
    expect(second.find((s) => s.id === 'MS:video')).toMatchObject({ bitrate: 2_000_000, framesPerSecond: 30 });
    expect(second.find((s) => s.id === 'MS:audio')).toMatchObject({ bitrate: 128_000 });
  });

  it('reports sent bytes with overhead and a loss count that never goes down', () => {
    const m = new BroadcastMetrics();
    const at = (packetsLost: number) => m.sets({ ...sample(1, 1), transport: { bytesSent: 900, bytesSentOverhead: 100, packetsLost } })[1];
    expect(at(4)).toMatchObject({ type: 'transport', bytesSent: 1000, packetsLost: 4 });
    expect(at(2)).toMatchObject({ packetsLost: 4 });
  });

  it('reports the session ID the relay gave the broadcast', () => {
    const [session] = new BroadcastMetrics().sets({ ...sample(1, 1), sessionUid: new Uint8Array(16).fill(0xab) });
    expect(session).toMatchObject({ type: 'session', sessionUid: 'ab'.repeat(16) });
  });

  it('reports only the session and transport before the publisher has counters', () => {
    const sets = new BroadcastMetrics().sets({ ...sample(1, 1), counters: null, transport: null });
    expect(sets.map((s) => s.type)).toEqual(['session']);
    expect(sets[0]).not.toHaveProperty('transportId');
    expect(new BroadcastMetrics().sets(sample(1, 1))[0]).toMatchObject({ transportId: 'T1' });
  });
});

describe('analyticsLog', () => {
  it('fills printf-style arguments', () => {
    const lines: string[] = [];
    analyticsLog((l) => lines.push(l)).info('a %s b %d', 'x', 3);
    expect(lines).toEqual(['a x b 3']);
  });
});
