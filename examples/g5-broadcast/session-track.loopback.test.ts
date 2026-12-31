/**
 * The broadcaster's `.session/analytics` over the in-memory loopback, drafts 18 and 22: the relay reads the
 * broadcaster's reports and serves its own; other SUBSCRIBEs still reach the broadcast.
 */

import { describe, it, expect, vi } from 'vitest';
import { connectedPair } from '../../packages/webtransport/src/testkit/pair.js';
import { EnvironmentMonitor, RequestTally, endedSets } from '@openmoq/player';
import type { MetricReport, SessionAnalytics } from '@openmoq/player';
import type { MoqtConnection } from '@openmoq/webtransport';
import type { MoqtObject } from '@openmoq/transport';
import { ANALYTICS_TRACK_ALIAS, BroadcastMetrics } from './analytics.js';
import {
  FINAL_REPORT_MS, admitSessionTrack, answerSessionTrackSubscribe, newSessionTrack, readRelaySessionTrack, withinFinalWait,
} from './session-track.js';

type Report = MetricReport & { readonly reportRequest?: unknown };
const te = new TextEncoder();
const td = new TextDecoder();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await sleep(20);
}

describe.each([18, 22] as const)('broadcaster .session/analytics over the d%i loopback', (draft) => {
  it('serves its reports to the relay, reads the relay\'s, carries its own request, and leaves other tracks to the broadcast', async () => {
    const pair = await connectedPair(draft);
    const conn = pair.client as unknown as MoqtConnection;
    const relay = pair.server as unknown as MoqtConnection;
    const lines: string[] = [];
    const requests = new RequestTally();
    admitSessionTrack(conn);
    const track = newSessionTrack(conn, {
      reporterId: 'bc-1', reporter: {}, log: (l) => lines.push(l),
      collect: (now) => [{ type: 'session', id: 'session:1', timestamp: now, role: 'client' }],
    }) as SessionAnalytics;
    expect(track).not.toBeNull();
    const broadcastTracks: string[] = [];
    conn.onSubscribe = (requestId, ns, trackName) => {
      if (answerSessionTrackSubscribe(track, requests, requestId, ns, trackName)) return;
      broadcastTracks.push(td.decode(trackName));
      void conn.rejectSubscribe(requestId, 0x4n, 'not in this test').catch(() => {});
    };
    conn.onSubscribeClosed = (requestId) => track.onSubscribeClosed(requestId);
    conn.onMessage = (msg) => { track.onControlMessage(msg); };

    // The relay serves its own track.
    let relayAlias: bigint | null = null;
    relay.serveSessionTrack('analytics');
    relay.onSubscribe = (requestId, ns, trackName) => {
      if (td.decode(ns[0]!) !== '.session' || td.decode(trackName) !== 'analytics') return;
      relayAlias = 77n;
      void relay.acceptSubscribe(requestId, relayAlias);
    };
    try {
      readRelaySessionTrack(track, requests);
      const reports: Report[] = [];
      const objects: MoqtObject[] = [];
      await relay.subscribeTrack([te.encode('.session')], te.encode('analytics'), {
        onObject: (obj) => {
          objects.push(obj);
          if (obj.kind === 'data') reports.push(JSON.parse(td.decode(obj.payload)) as Report);
        },
      });
      await waitFor(() => reports.length >= 1, 4000);
      expect(reports[0]).toMatchObject({ reporter: { id: 'bc-1' }, sets: [{ type: 'session', id: 'session:1', role: 'client' }] });
      // Aliases above the catalog-track reporter's; media aliases start at 1.
      expect(objects[0]!.kind === 'data' && objects[0]!.trackAlias).toBe(ANALYTICS_TRACK_ALIAS + 1n);
      expect(track.latestGroups.sent).not.toBeNull();

      // The relay's report reaches the broadcaster.
      await waitFor(() => relayAlias !== null, 2000);
      const sid = await relay.openSubgroup(relayAlias!, 5n, 0n, { publisherPriority: 255, endOfGroup: true, firstObject: true });
      await relay.sendObject(sid, 0n, te.encode(JSON.stringify({
        version: 'draft-00', reporter: { id: 'relay-1', relay: true }, generatedAt: 5, sequence: 0,
        reportRequest: { reportInterval: 2000 },
        sets: [{ type: 'transport', id: 'transport:9', timestamp: 5, smoothedRtt: 0.02, bytesReceived: 1000 }],
      })));
      await relay.closeSubgroup(sid);
      await waitFor(() => track.serverReport !== null, 2000);
      expect(track.serverReport!.sets).toEqual([expect.objectContaining({ id: 'transport:9', bytesReceived: 1000 })]);
      expect(track.latestGroups.received).toMatchObject({ groupId: 5n });
      expect(lines).toEqual(expect.arrayContaining(['Analytics: the relay serves session analytics']));

      // An open panel's request rides the broadcaster's next report.
      track.setOwnRequest({ metricSets: ['session', 'transport'], intervalMs: 2000 });
      await waitFor(() => reports.some((r) => r.reportRequest !== undefined), 3000);
      expect(reports.find((r) => r.reportRequest !== undefined)!.reportRequest)
        .toEqual({ metricSets: ['session', 'transport'], reportInterval: 2000 });

      // Any other SUBSCRIBE goes to the broadcast.
      await relay.subscribeTrack([te.encode('live'), te.encode('bc')], te.encode('video'), {}).catch(() => {});
      await waitFor(() => broadcastTracks.length > 0, 2000);
      expect(broadcastTracks).toEqual(['video']);
      const subs = requests.sets(1, 0).filter((s) => s['kind'] === 'subscribe');
      expect(subs.find((s) => s['direction'] === 'incoming')).toMatchObject({ count: 1, succeeded: 1 });
      expect(subs.find((s) => s['direction'] === 'outgoing')).toMatchObject({ succeeded: 1 });
    } finally {
      await track.stop();
      await conn.close();
      await relay.close();
    }
  }, 15_000);

  it('before the session closes, sends one final report: the session closed, every set ended but environment', async () => {
    const pair = await connectedPair(draft);
    const conn = pair.client as unknown as MoqtConnection;
    const relay = pair.server as unknown as MoqtConnection;
    admitSessionTrack(conn);
    const metrics = new BroadcastMetrics(1);
    const track = newSessionTrack(conn, {
      reporterId: 'bc-1', reporter: {}, log: () => {},
      collect: (now) => [
        ...metrics.sets({
          now, draftVersion: draft, namespace: 'live/bc', transport: null, counters: null,
          video: { codec: 'avc1.42001f', width: 1280, height: 720 }, encodeMsTotal: null,
        }),
        { type: 'environment', id: 'environment:1', timestamp: now },
      ],
    }) as SessionAnalytics;
    conn.onSubscribe = (requestId, ns, trackName) => { answerSessionTrackSubscribe(track, new RequestTally(), requestId, ns, trackName); };
    conn.onMessage = (msg) => { track.onControlMessage(msg); };
    try {
      const reports: Report[] = [];
      await relay.subscribeTrack([te.encode('.session')], te.encode('analytics'), {
        onObject: (obj) => { if (obj.kind === 'data') reports.push(JSON.parse(td.decode(obj.payload)) as Report); },
      });
      await waitFor(() => reports.length >= 1, 4000);
      await withinFinalWait(track.finish((sets) => endedSets(sets, metrics.finalSets(Date.now()))));
      await waitFor(() => reports.at(-1)!.sets.some((s) => s['ended'] === true), 2000);
      const final = reports.at(-1)!;
      expect(final.sets.find((s) => s.type === 'session')).toMatchObject({ state: 'closed', ended: true });
      expect(final.sets.filter((s) => s['ended'] === true).length).toBe(final.sets.length - (final.sets.some((s) => s.type === 'environment') ? 1 : 0));
      expect(reports.filter((r) => r.sets.some((s) => s['ended'] === true))).toHaveLength(1);
    } finally {
      await track.stop();
      await conn.close();
      await relay.close();
    }
  }, 15_000);

  it('counts its PUBLISH of the track, made on the relay\'s request, in the session\'s requests', async () => {
    const pair = await connectedPair(draft);
    const conn = pair.client as unknown as MoqtConnection;
    const relay = pair.server as unknown as MoqtConnection;
    const requests = new RequestTally();
    admitSessionTrack(conn);
    const track = newSessionTrack(conn, {
      reporterId: 'bc-1', reporter: {}, log: () => {}, requests,
      collect: (now) => [{ type: 'session', id: 'session:1', timestamp: now }],
    }) as SessionAnalytics;
    conn.onMessage = (msg) => { track.onControlMessage(msg); };
    let relayAlias: bigint | null = null;
    relay.serveSessionTrack('analytics');
    relay.onSubscribe = (requestId) => { relayAlias = 77n; void relay.acceptSubscribe(requestId, relayAlias); };
    const published: MoqtObject[] = [];
    relay.onPublish = (publish) => {
      publish.onObject = (obj) => { published.push(obj); };
      void relay.acceptSubscribe(publish.requestId, publish.trackAlias);
    };
    try {
      readRelaySessionTrack(track, requests);
      await waitFor(() => relayAlias !== null, 2000);
      const sid = await relay.openSubgroup(relayAlias!, 5n, 0n, { publisherPriority: 255, endOfGroup: true, firstObject: true });
      await relay.sendObject(sid, 0n, te.encode(JSON.stringify({
        version: 'draft-00', reporter: { id: 'relay-1', relay: true }, generatedAt: 5, sequence: 0,
        reportRequest: { metricSets: ['session'], reportInterval: 500 }, sets: [],
      })));
      await relay.closeSubgroup(sid);
      await waitFor(() => published.some((o) => o.kind === 'data'), 3000);
      expect(requests.sets(1, 0).find((s) => s['kind'] === 'publish')).toMatchObject({
        direction: 'outgoing', count: 1, succeeded: 1, active: 0,
      });
    } finally {
      await track.stop();
      await conn.close();
      await relay.close();
    }
  }, 15_000);

  it('adds the environment set only while the relay\'s request asks for it', async () => {
    const pair = await connectedPair(draft);
    const conn = pair.client as unknown as MoqtConnection;
    const relay = pair.server as unknown as MoqtConnection;
    admitSessionTrack(conn);
    let environment: EnvironmentMonitor | null = null;
    const track = newSessionTrack(conn, {
      reporterId: 'bc-1', reporter: {}, log: () => {},
      collect: (now, withEnvironment) => {
        if (withEnvironment) environment ??= new EnvironmentMonitor(500, { document: { visibilityState: 'visible' } });
        const session = { type: 'session', id: 'session:1', timestamp: now };
        return withEnvironment && environment ? [session, environment.sample('environment:1', now)] : [session];
      },
    }) as SessionAnalytics;
    conn.onSubscribe = (requestId, ns, trackName) => { track.onSubscribe(requestId, ns, trackName); };
    conn.onMessage = (msg) => { track.onControlMessage(msg); };
    let relayAlias: bigint | null = null;
    relay.serveSessionTrack('analytics');
    relay.onSubscribe = (requestId) => { relayAlias = 77n; void relay.acceptSubscribe(requestId, relayAlias); };
    const relayRequest = async (groupId: bigint, metricSets: string[]): Promise<void> => {
      const sid = await relay.openSubgroup(relayAlias!, groupId, 0n, { publisherPriority: 255, endOfGroup: true, firstObject: true });
      await relay.sendObject(sid, 0n, te.encode(JSON.stringify({
        version: 'draft-00', reporter: { id: 'relay-1' }, generatedAt: Number(groupId), sets: [],
        reportRequest: { metricSets, reportInterval: 500 },
      })));
      await relay.closeSubgroup(sid);
    };
    const types = (r: Report) => r.sets.map((s) => s.type);
    try {
      void track.readServerTrack();
      const reports: Report[] = [];
      await relay.subscribeTrack([te.encode('.session')], te.encode('analytics'), {
        onObject: (obj) => { if (obj.kind === 'data') reports.push(JSON.parse(td.decode(obj.payload)) as Report); },
      });
      await waitFor(() => reports.length >= 1 && relayAlias !== null, 4000);
      expect(types(reports[0]!)).toEqual(['session']);

      await relayRequest(5n, ['session', 'environment']);
      await waitFor(() => reports.some((r) => types(r).includes('environment')), 3000);
      expect(reports.find((r) => types(r).includes('environment'))!.sets[1]).toMatchObject({ id: 'environment:1', visible: true });

      await relayRequest(6n, ['session']);
      const asked = reports.length;
      await waitFor(() => reports.length >= asked + 2, 3000);
      expect(types(reports.at(-1)!)).toEqual(['session']);
    } finally {
      await track.stop();
      await conn.close();
      await relay.close();
    }
  }, 15_000);
});

describe('withinFinalWait', () => {
  it('settles with its promise, or after FINAL_REPORT_MS, and never rejects', async () => {
    vi.useFakeTimers();
    try {
      let done = false;
      void withinFinalWait(new Promise(() => {})).then(() => { done = true; });
      await vi.advanceTimersByTimeAsync(FINAL_REPORT_MS - 1);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(done).toBe(true);
      await expect(withinFinalWait(Promise.reject(new Error('gone')))).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});
