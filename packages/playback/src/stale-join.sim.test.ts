/**
 * Joining a live track whose relay serves a stale, partial cached group first.
 *
 * Replays recorded video arrivals (headless Chrome G5 viewer, LOC 23.976 fps,
 * 48-frame groups). Rows are [arrival ms, group offset, object id, capture µs],
 * relative to the first object. Group 0 is the cached group: its tail never
 * arrives; group 1 is live. A live group's stream ends before the next group
 * starts, so the replay adds its END_OF_GROUP there.
 *
 * @module
 */

import { describe, it, expect } from 'vitest';
import { PlaybackPipeline } from './pipeline.js';
import { SyncController } from './sync.js';
import { DefaultRecoveryController } from './recovery.js';
import type { ClockSource, DecoderCommand, PlaybackEvent, PlaybackConfig } from './types.js';
import type { LocHeaders } from '@openmoq/loc';
import { varint, ObjectStatus } from '@openmoq/transport';

type Row = [arrivalMs: number, group: number, objectId: number, captureUs: number];

/** A new viewer 1-3 s after the last one left: the cached group is ~4.4 s old. */
const NEW_VIEWER: Row[] = [
  [0,0,0,0],[26,0,1,32994],[91,0,2,80182],[110,0,3,114188],[127,0,4,157999],[127,0,5,204206],[127,0,6,250391],[182,0,7,282290],
  [182,0,8,329588],[201,0,9,375290],[206,0,10,407895],[214,0,11,454095],[214,0,12,501193],[220,0,13,532107],[223,0,14,579506],[228,0,15,625512],
  [228,0,16,657629],[272,0,17,702829],[272,0,18,751040],[272,0,19,781041],[272,0,20,827651],[285,0,21,874255],[289,0,22,906953],[295,0,23,953960],
  [298,0,24,999752],[299,0,25,1031040],[307,1,0,4454342],[308,1,1,4502240],[312,1,2,4534831],[317,1,3,4581522],[318,1,4,4629150],[319,1,5,4660870],
  [321,1,6,4707971],[350,1,7,4752972],[389,1,8,4785383],[436,1,9,4831484],[480,1,10,4877872],[534,1,11,4922565],[561,1,12,4953258],[595,1,13,5000358],
  [651,1,14,5046547],[674,1,15,5077736],[718,1,16,5127937],[783,1,17,5174731],[818,1,18,5205225],[868,1,19,5252832],[912,1,20,5301651],[940,1,21,5332245],
  [993,1,22,5378433],[1028,1,23,5423323],[1064,1,24,5455630],[1114,1,25,5502812],[1158,1,26,5546804],[1174,1,27,5578410],[1232,1,28,5625999],[1287,1,29,5672214],
  [1317,1,30,5704720],[1362,1,31,5752124],[1403,1,32,5800230],[1438,1,33,5829533],[1482,1,34,5875328],[1527,1,35,5922539],[1563,1,36,5952135],[1590,1,37,6000137],
  [1645,1,38,6045738],[1681,1,39,6077150],[1732,1,40,6125144],[1763,1,41,6171925],[1797,1,42,6203206],[1861,1,43,6248201],[1914,1,44,6295604],[1932,1,45,6328007],
  [1978,1,46,6374614],[2019,1,47,6423130],[2063,2,0,6454007],[2094,2,1,6499600],[2149,2,2,6545703],[2171,2,3,6577609],[2233,2,4,6626411],[2279,2,5,6672916],
  [2300,2,6,6703817],[2359,2,7,6749409],[2400,2,8,6795626],[2441,2,9,6827928],[2477,2,10,6873928],[2517,2,11,6921216],[2563,2,12,6952821],[2600,2,13,6998616],
  [2647,2,14,7044325],[2696,2,15,7091722],[2735,2,16,7122608],[2758,2,17,7168926],[2823,2,18,7217416],[2857,2,19,7247514],[2888,2,20,7293814],[2943,2,21,7340619],
  [2970,2,22,7372615],
];

/** A same-tab reload: the cached group is ~0.45 s staler than the live one. */
const RELOAD: Row[] = [
  [0,0,0,0],[14,0,1,47690],[14,0,2,77991],[64,0,3,125799],[93,0,4,172803],[93,0,5,204913],[99,0,6,250012],[110,0,7,298013],
  [157,0,8,328823],[165,0,9,376521],[184,0,10,425332],[186,0,11,454434],[190,0,12,500830],[194,0,13,548634],[198,0,14,578836],[201,0,15,624836],
  [205,0,16,669337],[210,0,17,701346],[255,0,18,748667],[261,0,19,793377],[261,0,20,840585],[277,0,21,871960],[277,0,22,920039],[277,0,23,952338],
  [287,0,24,999137],[287,0,25,1046139],[287,0,26,1077435],[289,0,27,1124637],[300,0,28,1170132],[300,0,29,1215542],[300,0,30,1247649],[300,0,31,1292754],
  [301,0,32,1340245],[303,0,33,1371542],[305,0,34,1419237],[359,1,0,1916649],[359,1,1,1967043],[359,1,2,1997430],[359,1,3,2044535],[359,1,4,2091733],
  [368,1,5,2122636],[368,1,6,2167930],[368,1,7,2216229],[368,1,8,2246840],[368,1,9,2292444],[368,1,10,2338747],[396,1,11,2370342],[431,1,12,2418530],
  [468,1,13,2465620],[476,1,14,2497632],[523,1,15,2543044],[580,1,16,2588647],[751,1,17,2620363],[751,1,18,2668465],[752,1,19,2717061],[752,1,20,2748161],
  [784,1,21,2793166],[840,1,22,2839958],[868,1,23,2870356],[917,1,24,2917137],[966,1,25,2965745],[985,1,26,2997534],[1046,1,27,3042444],[1082,1,28,3089749],
  [1122,1,29,3120944],[1163,1,30,3167831],[1196,1,31,3215747],[1235,1,32,3245650],[1276,1,33,3292046],[1327,1,34,3338645],[1356,1,35,3370858],[1407,1,36,3416758],
  [1471,1,37,3464368],[1509,1,38,3511348],[1537,1,39,3541351],[1594,1,40,3588177],[1627,1,41,3634682],[1671,1,42,3665078],[1707,1,43,3710887],[1756,1,44,3758370],
  [1774,1,45,3787861],[1836,1,46,3835666],[1902,1,47,3882066],[1952,2,0,3912962],[2016,2,1,3958748],[2042,2,2,4006745],[2052,2,3,4037946],[2080,2,4,4085226],
  [2120,2,5,4131412],[2155,2,6,4177400],[2187,2,7,4210099],[2234,2,8,4257021],[2274,2,9,4288714],[2347,2,10,4336015],[2402,2,11,4382608],[2422,2,12,4429211],
  [2451,2,13,4459607],[2515,2,14,4506912],[2532,2,15,4538618],[2590,2,16,4586533],[2629,2,17,4634328],[2665,2,18,4665827],[2711,2,19,4712524],[2759,2,20,4760216],
  [2784,2,21,4791318],[2836,2,22,4838411],[2889,2,23,4886504],[2932,2,24,4917814],[2973,2,25,4963813],
];

class SimClock implements ClockSource {
  private nowUs = 0;
  now(): number { return this.nowUs; }
  set(us: number): void { this.nowUs = us; }
}

const CONFIG: PlaybackConfig = {
  gapTimeoutUs: 200_000,
  driftThresholdUs: 500_000,
  maxBufferDepth: 240,
  adaptiveTolerance: true,
};
const ARRIVAL0_US = 50_000_000;
const CAPTURE0_US = 40_000_000;
const CFG = new Uint8Array([0x01, 0x64]);

function object(groupId: number, objectId: number) {
  const payload = new Uint8Array(32).fill(0x41);
  if (objectId === 0) payload[0] = 0x65;
  return {
    kind: 'data' as const,
    trackAlias: varint(1),
    groupId: varint(groupId),
    subgroupId: varint(0),
    objectId: varint(objectId),
    publisherPriority: 128,
    extensions: undefined,
    payload,
  };
}

function endOfGroup(groupId: number, lastObjectId: number) {
  return {
    kind: 'gap' as const,
    trackAlias: varint(1),
    groupId: varint(groupId),
    subgroupId: varint(0),
    objectId: varint(lastObjectId + 1),
    status: ObjectStatus.END_OF_GROUP,
  };
}

function headers(captureUs: number, independent: boolean): LocHeaders {
  return {
    captureTimestamp: BigInt(captureUs),
    videoFrameMarking: {
      startOfFrame: true, endOfFrame: true, independent,
      discardable: false, baseLayerSync: false, temporalId: 0,
    },
    ...(independent ? { videoConfig: CFG } : {}),
  };
}

/** Replays the rows with a 5 ms tick; records how long each decoded object waited after arriving. */
function replay(rows: Row[]) {
  const clock = new SimClock();
  const sync = new SyncController({ clock, driftThresholdUs: CONFIG.driftThresholdUs });
  const arrivals = new Map<number, number>();
  const decodes: { atUs: number; captureUs: number; waitUs: number }[] = [];
  const events: PlaybackEvent[] = [];
  const pipeline = new PlaybackPipeline({
    mediaType: 'video', config: CONFIG, clock, sync,
    videoOnly: true, isLive: true,
    recovery: new DefaultRecoveryController(),
    onCommand: (c: DecoderCommand) => {
      if (c.type !== 'decode_video' || c.captureTimestampUs === undefined) return;
      sync.computeVideoRenderTime(c.captureTimestampUs);
      const captureUs = Number(c.captureTimestampUs);
      decodes.push({ atUs: clock.now(), captureUs, waitUs: clock.now() - (arrivals.get(captureUs) ?? clock.now()) });
    },
    onEvent: (e) => events.push(e),
  });
  pipeline.setCodec('avc1.640028');
  pipeline.configure(CFG);
  const endUs = ARRIVAL0_US + (rows[rows.length - 1]![0] + 500) * 1000;
  const lastObject = new Map<number, number>();
  let next = 0;
  for (let now = ARRIVAL0_US; now <= endUs; now += 5_000) {
    clock.set(now);
    while (next < rows.length && ARRIVAL0_US + rows[next]![0] * 1000 <= now) {
      const [, g, o, c] = rows[next++]!;
      if (o === 0 && g >= 2) pipeline.pushObject(endOfGroup(1000 + g - 1, lastObject.get(g - 1)!));
      lastObject.set(g, o);
      arrivals.set(CAPTURE0_US + c, now);
      pipeline.pushObject(object(1000 + g, o), headers(CAPTURE0_US + c, o === 0));
    }
    pipeline.tick();
  }
  return { decodes, events, pipeline };
}

function liveHead(rows: Row[]): { arrivalUs: number; captureUs: number } {
  const row = rows.find(([, g, o]) => g === 1 && o === 0)!;
  return { arrivalUs: ARRIVAL0_US + row[0] * 1000, captureUs: CAPTURE0_US + row[3] };
}

describe('joining past a stale cached group (recorded arrivals)', () => {
  it.each([
    ['a new viewer, cached group ~4.4 s old', NEW_VIEWER],
    ['a same-tab reload, cached group ~0.45 s staler', RELOAD],
  ])('%s: the live group decodes on arrival, with no wait for the missing tail', (_name, rows) => {
    const { decodes, events, pipeline } = replay(rows);
    const head = liveHead(rows);
    const headDecode = decodes.find((d) => d.captureUs === head.captureUs);
    expect(headDecode).toBeDefined();
    expect(headDecode!.atUs - head.arrivalUs).toBeLessThanOrEqual(10_000);
    expect(events.find((e) => e.type === 'timeline_jump')).toMatchObject({ fromGroupId: 1000n, toGroupId: 1001n });
    expect(events.map((e) => e.type)).not.toContain('skip_forward');
    // Nothing is held back waiting for the cached group's tail.
    expect(Math.max(...decodes.map((d) => d.waitUs))).toBeLessThanOrEqual(10_000);
    expect(pipeline.effectiveGapTimeoutUs).toBeLessThan(300_000);
  });
});
