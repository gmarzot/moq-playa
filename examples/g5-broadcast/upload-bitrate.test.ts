import { describe, expect, it } from 'vitest';
import { UploadBitrate } from './upload-bitrate.js';

const CHOSEN = 4_500_000;
const FRAME_MS = 1000 / 24;

/**
 * An encoder that meets its target exactly, with a keyframe of five average
 * frames every 2 s, feeding a first-in first-out queue drained at `linkBps(t)`.
 */
function run(upload: UploadBitrate, seconds: number, linkBps: (sec: number) => number, startSec = 0) {
  const queue: Array<{ atMs: number; bytes: number; left: number }> = [];
  const changes: Array<[number, number]> = [];
  upload.newSession();
  let sent = 0;
  let peakMs = 0;
  for (let i = 0; i < seconds * 24; i++) {
    const nowMs = startSec * 1000 + i * FRAME_MS;
    const frameBytes = (upload.currentBps / 8 / 24) * (i % 48 === 0 ? 5 : 43 / 47);
    queue.push({ atMs: nowMs, bytes: frameBytes, left: frameBytes });
    const backlogMs = nowMs - queue[0]!.atMs;
    peakMs = Math.max(peakMs, backlogMs);
    const next = upload.update(nowMs, { ms: backlogMs, bytes: queue.reduce((n, f) => n + f.left, 0) }, sent);
    if (next !== null) changes.push([nowMs / 1000, next]);
    let room = (linkBps(nowMs / 1000) / 8) * (FRAME_MS / 1000);
    while (queue.length > 0 && room > 0) {
      const take = Math.min(room, queue[0]!.left);
      room -= take;
      queue[0]!.left -= take;
      if (queue[0]!.left <= 0) sent += queue.shift()!.bytes;
    }
  }
  return { changes, peakMs };
}

describe('UploadBitrate', () => {
  it('never changes on an upload with room, keyframes included', () => {
    expect(run(new UploadBitrate(CHOSEN), 120, () => 6_000_000).changes).toEqual([]);
  });

  it('goes below a slow upload before a second of video is waiting', () => {
    const upload = new UploadBitrate(CHOSEN);
    const { changes, peakMs } = run(upload, 60, () => 3_000_000);
    expect(changes[0]![1]).toBeLessThan(3_000_000);
    expect(peakMs).toBeLessThan(1_000);
  });

  it('settles near what the upload carries', () => {
    for (const link of [1_200_000, 2_000_000, 2_500_000, 3_000_000]) {
      const upload = new UploadBitrate(CHOSEN);
      run(upload, 12, () => link);
      expect(upload.currentBps / link).toBeGreaterThan(0.7);
      expect(upload.currentBps / link).toBeLessThan(1);
    }
  });

  it('returns to the chosen bitrate, and no further, once the upload recovers', () => {
    const upload = new UploadBitrate(CHOSEN);
    run(upload, 30, () => 2_500_000);
    expect(upload.currentBps).toBeLessThan(CHOSEN);
    const { changes } = run(upload, 70, () => 8_000_000, 30);
    expect(upload.currentBps).toBe(CHOSEN);
    expect(Math.max(...changes.map(([, bps]) => bps))).toBe(CHOSEN);
  });

  it('retries a bitrate that keeps failing less and less often', () => {
    const upload = new UploadBitrate(CHOSEN);
    const { changes } = run(upload, 300, () => 3_000_000);
    const cuts = changes.filter(([, bps], i) => i > 0 && bps < changes[i - 1]![1]).map(([sec]) => sec);
    const late = cuts.filter((sec) => sec > 120);
    for (let i = 1; i < late.length; i++) expect(late[i]! - late[i - 1]!).toBeGreaterThan(30);
    expect(late.length).toBeGreaterThan(0);
  });

  it('at most halves at once, and never goes below a fifth of the chosen bitrate', () => {
    const upload = new UploadBitrate(CHOSEN);
    const { changes } = run(upload, 30, () => 0);
    expect(changes[0]![1]).toBe(CHOSEN / 2);
    expect(upload.currentBps).toBe(CHOSEN / 5);
  });

  it('ignores a stop shorter than its window', () => {
    const { changes } = run(new UploadBitrate(CHOSEN), 20, (sec) => (sec >= 5.5 && sec < 6.2 ? 0 : 12_000_000));
    expect(changes).toEqual([]);
  });

  it('is back at the chosen bitrate soon after a two-second stop', () => {
    const upload = new UploadBitrate(CHOSEN);
    const { changes } = run(upload, 12, (sec) => (sec >= 5 && sec < 7 ? 0 : 20_000_000));
    expect(changes.map(([, bps]) => bps)).toEqual([CHOSEN / 2, CHOSEN]);
    expect(changes[1]![0]).toBeLessThan(9);
  });

  it.each([['sent video', 250_000], ['sent nothing', 0]])('a new session keeps the bitrate and drops what the old one measured (%s)', (_, sent) => {
    const upload = new UploadBitrate(CHOSEN);
    for (let t = 0; t <= 900; t += 100) upload.update(t, { ms: 500, bytes: 1_000 }, sent);
    upload.newSession();
    expect(upload.update(1_000, { ms: 500, bytes: 1_000 }, 0)).toBeNull();

    for (let t = 1_100; t <= 2_000; t += 100) upload.update(t, { ms: 500, bytes: 1_000 }, sent);
    const cut = upload.currentBps;
    expect(cut).toBeLessThan(CHOSEN);
    upload.newSession();
    // Calm on the new session: no settling on the old one's send rate, the next change is a raise.
    const changes: number[] = [];
    for (let t = 3_000; t <= 8_000; t += 100) {
      const next = upload.update(t, { ms: 0, bytes: 0 }, 0);
      if (next !== null) changes.push(t, next);
    }
    expect(changes).toEqual([8_000, cut + CHOSEN / 10]);
  });
});
