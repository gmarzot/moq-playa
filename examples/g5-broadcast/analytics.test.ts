import { describe, it, expect } from 'vitest';
import { parseCatalog } from '@openmoq/msf';
import { RequestTally, findAnalyticsRequest } from '@openmoq/player';
import { buildCatalogPayload } from './catalog-publisher.js';
import type { BroadcastCatalogParams } from './catalog-publisher.js';
import { BroadcastMetrics, BroadcastReporting, VIEWER_METRIC_SETS, analyticsLog, analyticsOptionsFromParams, broadcasterRequest } from './analytics.js';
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

  it('lets viewers be asked for requests and subscription sets', () => {
    const { options, problems } = parse('analyticsSets=session,requests,subscription');
    expect(problems).toEqual([]);
    expect(options.metricSets).toEqual(['session', 'requests', 'subscription']);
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
    counters: {
      videoFrames: 30 * scale, keyframes: scale, videoBytes: 250_000 * scale, audioChunks: 50 * scale, audioBytes: 16_000 * scale,
      videoGroups: scale, audioGroups: 5 * scale, videoDropped: 0, audioDropped: 2,
    },
    video: {
      codec: 'avc1.42001f', width: 1280, height: 720, keyFrameIntervalSec: 2,
      largest: { group: 1_797_000_000_000n + BigInt(scale), object: 29n }, priority: 128, subscriptions: 1,
    },
    audio: { codec: 'opus', deliveryMode: 'subgroup', largest: { group: 1_797_001_000_000n, object: 0n }, priority: 64, subscriptions: 1 },
    encodeMsTotal: 90 * scale,
    setupTimeMs: 180, startedAt: 1_796_999_999_000, goawayCount: 0,
  });

  it('labels each set by type, session number and track, and names members as the drafts do', () => {
    const sets = new BroadcastMetrics(2).sets(sample(1_000, 1));
    expect(sets.map((s) => s.id)).toEqual([
      'session:2', 'transport:2', 'outbound-track:2:video', 'media-source:2:video', 'outbound-track:2:audio', 'media-source:2:audio',
    ]);
    expect(sets[0]).toMatchObject({
      role: 'client', transportId: 'transport:2', version: 'draft-18', binding: 'webtransport', state: 'established',
      setupTime: 0.18, startedAt: 1_796_999_999_000, goawayCount: 0,
    });
    expect(sets.find((s) => s.id === 'outbound-track:2:video')).toMatchObject({
      namespace: ['g5', 'abc'], trackName: 'video', sessionId: 'session:2', deliveryMode: 'subgroup', priority: 128,
      objectsSent: 30, bytesSent: 250_000, groupsSent: 1, objectsDropped: 0, subscriptions: 1,
      largestLocation: { group: 1_797_000_000_001, object: 29 },
    });
    expect(sets.find((s) => s.id === 'outbound-track:2:audio')).toMatchObject({
      deliveryMode: 'subgroup', priority: 64, groupsSent: 5, objectsDropped: 2, subscriptions: 1,
      largestLocation: { group: 1_797_001_000_000, object: 0 },
    });
    const video = sets.find((s) => s.id === 'media-source:2:video')!;
    expect(video).toMatchObject({
      trackId: 'outbound-track:2:video', framesEncoded: 30, keyFramesEncoded: 1, keyFrameInterval: 2,
      frameWidth: 1280, frameHeight: 720, totalEncodeTime: 0.09,
    });
    expect(video).not.toHaveProperty('width');
    expect(video).not.toHaveProperty('height');
  });

  it('counts frames out of the encoder as encoded, sent or not', () => {
    const base = sample(1_000, 1);
    const sets = new BroadcastMetrics(1).sets({ ...base, counters: { ...base.counters!, encodedFrames: 45, encodedKeyframes: 2 } });
    expect(sets.find((s) => s.id === 'media-source:1:video')).toMatchObject({ framesEncoded: 45, keyFramesEncoded: 2, totalEncodeTime: 0.09 });
  });

  it('adds each track\'s unsent and in-flight bytes, from its open streams, as extension members', () => {
    const base = sample(1_000, 1);
    const sets = new BroadcastMetrics(1).sets({
      ...base,
      counters: { ...base.counters!, videoUpload: { streams: 1, bytesWritten: 9000, bytesSent: 6000, bytesAcknowledged: 2000 }, audioUpload: null },
    });
    expect(sets.find((s) => s.id === 'outbound-track:1:video')).toMatchObject({
      'org.openmoq.playa.bytesUnsent': 3000, 'org.openmoq.playa.bytesInFlight': 4000,
    });
    expect(sets.find((s) => s.id === 'outbound-track:1:audio')).not.toHaveProperty('org.openmoq.playa.bytesUnsent');
  });

  it('reports counters at once and rates from the second sample', () => {
    const m = new BroadcastMetrics(1);
    const first = m.sets(sample(1_000, 1));
    expect(first.find((s) => s.id === 'media-source:1:video')).not.toHaveProperty('bitrate');
    expect(first.find((s) => s.id === 'media-source:1:video')).not.toHaveProperty('framesPerSecond');
    const second = m.sets(sample(2_000, 2));
    expect(second.find((s) => s.id === 'media-source:1:video')).toMatchObject({ bitrate: 2_000_000, framesPerSecond: 30 });
    expect(second.find((s) => s.id === 'media-source:1:audio')).toMatchObject({ bitrate: 128_000 });
  });

  it('reports sent bytes with overhead and a loss count that never goes down', () => {
    const m = new BroadcastMetrics(1);
    const at = (packetsLost: number) => m.sets({ ...sample(1, 1), transport: { bytesSent: 900, bytesSentOverhead: 100, packetsLost } })[1];
    expect(at(4)).toMatchObject({ type: 'transport', bytesSent: 1000, packetsLost: 4 });
    expect(at(2)).toMatchObject({ packetsLost: 4 });
  });

  it('reports the session ID the relay gave the broadcast', () => {
    const [session] = new BroadcastMetrics(1).sets({ ...sample(1, 1), sessionUid: new Uint8Array(8).fill(0xab) });
    expect(session).toMatchObject({ type: 'session', sessionUid: 'ab'.repeat(8) });
  });

  it('reports only the session before the publisher has counters, and no transport without stats', () => {
    const sets = new BroadcastMetrics(1).sets({ ...sample(1, 1), counters: null, transport: null });
    expect(sets.map((s) => s.type)).toEqual(['session']);
    expect(sets[0]).not.toHaveProperty('transportId');
  });

  it('reports a transport set from the connection\'s own counts when the browser has no stats', () => {
    const counts = { streamsOpened: 5, datagramsSent: 120, datagramsReceived: 0 };
    const sets = new BroadcastMetrics(1).sets({ ...sample(1, 1), counters: null, transport: null, transportCounts: counts });
    expect(sets.map((s) => s.type)).toEqual(['session', 'transport']);
    expect(sets[0]).toMatchObject({ transportId: 'transport:1' });
    expect(sets[1]).toEqual({ type: 'transport', id: 'transport:1', timestamp: sets[1]!.timestamp, sessionId: 'session:1', ...counts });
  });

  it('leaves out members it has no value for', () => {
    const sets = new BroadcastMetrics(1).sets({
      ...sample(1, 1), setupTimeMs: undefined, startedAt: undefined, goawayCount: undefined,
      video: { codec: 'avc1.42001f', width: 1280, height: 720 }, audio: { codec: 'opus' },
    });
    expect(sets[0]).not.toHaveProperty('setupTime');
    expect(sets[0]).not.toHaveProperty('startedAt');
    expect(sets.find((s) => s.id === 'media-source:1:video')).not.toHaveProperty('keyFrameInterval');
    expect(sets.find((s) => s.id === 'outbound-track:1:audio')).not.toHaveProperty('deliveryMode');
    expect(sets.find((s) => s.id === 'outbound-track:1:video')).not.toHaveProperty('largestLocation');
  });

  it('gives each set once more with ended, the session closed with its error, and no rates', () => {
    const m = new BroadcastMetrics(3);
    m.sets(sample(1_000, 1));
    m.sets(sample(2_000, 2));
    const final = m.finalSets(2_500, { errorCode: 0x10, reason: 'GOAWAY timeout' });
    expect(final.map((s) => s.id)).toEqual([
      'session:3', 'transport:3', 'outbound-track:3:video', 'media-source:3:video', 'outbound-track:3:audio', 'media-source:3:audio',
    ]);
    expect(final.every((s) => s['ended'] === true && s.timestamp === 2_500)).toBe(true);
    expect(final[0]).toMatchObject({ state: 'closed', errorCode: 0x10, reason: 'GOAWAY timeout', setupTime: 0.18 });
    expect(final.find((s) => s.id === 'outbound-track:3:video')).toMatchObject({ objectsSent: 60 });
    expect(final.find((s) => s.id === 'media-source:3:video')).not.toHaveProperty('bitrate');
    expect(final.find((s) => s.id === 'media-source:3:video')).not.toHaveProperty('framesPerSecond');
    expect(new BroadcastMetrics(1).finalSets(1)).toEqual([]);
    expect(m.finalSets(3_000)[0]).not.toHaveProperty('errorCode');
  });
});

describe('BroadcastMetrics requests', () => {
  it('goes into the session\'s report after the transport set', () => {
    const requests = new RequestTally(() => 0);
    requests.received('subscribe', 1n);
    const sets = new BroadcastMetrics(1).sets({
      now: 5, draftVersion: 18, namespace: 'g5', transport: { smoothedRtt: 20 }, counters: null,
      video: { codec: 'avc1', width: 1, height: 1 }, encodeMsTotal: null, requests,
    });
    expect(sets.map((s) => s.id)).toEqual(['session:1', 'transport:1', 'requests:1:subscribe:incoming']);
  });
});

describe('BroadcastReporting', () => {
  it('numbers sessions from 1 and keeps one reporter ID and sequence across them', () => {
    const r = new BroadcastReporting();
    expect(r.reporterId).toMatch(/^[0-9a-f]{16}$/);
    expect([r.nextSession(), r.nextSession()]).toEqual([1, 2]);
    r.sequence.next = 7;
    expect(r.sequence).toEqual({ next: 7 });
    expect(new BroadcastReporting().reporterId).not.toBe(r.reporterId);
  });

  it('sends an ended session\'s final sets once', () => {
    const r = new BroadcastReporting();
    const m = new BroadcastMetrics(r.nextSession());
    m.sets({ now: 1, draftVersion: 18, namespace: 'g5', transport: null, counters: null, video: { codec: 'avc1', width: 1, height: 1 }, encodeMsTotal: null });
    r.sessionEnded(m.finalSets(2));
    expect(r.takeEnded().map((s) => [s.id, s['ended']])).toEqual([['session:1', true]]);
    expect(r.takeEnded()).toEqual([]);
  });
});

describe('analyticsLog', () => {
  it('fills printf-style arguments', () => {
    const lines: string[] = [];
    analyticsLog((l) => lines.push(l)).info('a %s b %d', 'x', 3);
    expect(lines).toEqual(['a x b 3']);
  });
});
