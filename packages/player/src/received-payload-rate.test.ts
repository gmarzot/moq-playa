import { describe, expect, it } from 'vitest';
import { ReceivedPayloadRate } from './received-payload-rate.js';

describe('selected-source received payload rate', () => {
  function stream(key: number, other: number) {
    const rate = new ReceivedPayloadRate();
    rate.observe(20_000, 0);
    for (let frame = 1; frame <= 250; frame++) rate.observe(frame % 25 === 1 ? key : other, frame * 40_000);
    return rate;
  }
  it('gives equal-weight and keyframe-heavy streams the same received rate', () => {
    expect(stream(20_000, 20_000).read(10_000_000)).toBeCloseTo(4000, 6);
    expect(stream(100_016, 16_666).read(10_000_000)).toBeCloseTo(4000, 6);
  });
  it('warms up by observed time, not the number of objects', () => {
    const rate = new ReceivedPayloadRate(); rate.observe(1, 0);
    for (let n = 1; n <= 4999; n++) rate.observe(500, n * 1000);
    expect(rate.read(4_999_000)).toBeNull();
    rate.observe(500, 5_000_000);
    expect(rate.read(5_000_000)).toBeCloseTo(4000, 6);
  });
  it('uses actual elapsed time for a delayed window', () => {
    const rate = new ReceivedPayloadRate(); rate.observe(1, 0);
    for (let n = 1; n <= 4; n++) rate.observe(625_000, n * 1_250_000);
    expect(rate.read(5_000_000)).toBeCloseTo(4000, 6);
  });
  it('includes an arrival closing a window once and excludes the initial unknown interval', () => {
    const rate = new ReceivedPayloadRate(); rate.observe(9_000_000, 0);
    for (let n = 1; n <= 5; n++) rate.observe(125_000, n * 1_000_000);
    expect(rate.read(5_000_000)).toBeCloseTo(1000, 6);
    expect(rate.read(5_000_000)).toBeCloseTo(1000, 6);
  });
  it('decays during observed silence without waiting for another Group', () => {
    const rate = stream(20_000, 20_000);
    for (let n = 11; n <= 15; n++) rate.advance(n * 1_000_000);
    expect(rate.read(15_000_000)).toBeCloseTo(4000 * 0.7 ** 5, 6);
  });
  it('does not invent observations through a suspended clock gap', () => {
    const rate = stream(20_000, 20_000);
    expect(rate.read(16_000_000)).toBeNull();
    rate.observe(500_000, 16_000_000);
    expect(rate.read(17_000_000)).toBeNull();
  });
  it.each([NaN, Infinity, -1, 0.5, Number.MAX_SAFE_INTEGER + 1])('invalid bytes %s retire the estimate', bytes => {
    const rate = stream(20_000, 20_000);
    rate.observe(bytes, 10_010_000);
    expect(rate.read(10_020_000)).toBeNull();
  });
  it.each([NaN, Infinity, -1, 9_000_000])('invalid or reversed clock %s retires the estimate', now => {
    const rate = stream(20_000, 20_000);
    expect(rate.read(now)).toBeNull();
  });
  it('overflow retires an interval instead of rounding its bytes', () => {
    const rate = new ReceivedPayloadRate(); rate.observe(1, 0);
    rate.observe(Number.MAX_SAFE_INTEGER, 1);
    rate.observe(1, 2);
    expect(rate.read(1_000_000)).toBeNull();
  });
  it('objects delivered in one batch never read above the bytes per second', () => {
    const rate = new ReceivedPayloadRate(); rate.observe(1, 0);
    for (let n = 1; n <= 10; n++) {
      for (let k = 0; k < 10; k++) rate.observe(12_500, n * 1_000_000);
    }
    expect(rate.read(10_000_000)).toBeLessThanOrEqual(1000);
    expect(rate.read(10_000_000)).toBeGreaterThan(900);
  });
  it('the latest window reads its own rate, unsmoothed, after warmup', () => {
    const rate = new ReceivedPayloadRate(); rate.observe(1, 0);
    for (let n = 1; n <= 4; n++) rate.observe(500_000, n * 1_000_000);
    expect(rate.readLatest(4_000_000)).toBeNull();
    rate.observe(500_000, 5_000_000);
    expect(rate.readLatest(5_000_000)).toBeCloseTo(4000, 6);
    rate.observe(125_000, 6_000_000);
    expect(rate.readLatest(6_000_000)).toBeCloseTo(1000, 6);
    expect(rate.read(6_000_000)).toBeGreaterThan(3000);
    expect(rate.readLatest(8_000_000)).toBe(0);
    rate.reset();
    expect(rate.readLatest(8_000_000)).toBeNull();
  });
  it('a capacity drop shows in the last second, not a window later', () => {
    const rate = new ReceivedPayloadRate(); rate.observe(1, 0);
    // 30 objects a second: 8 Mbps up to 10.5 s, then 2.2 Mbps.
    for (let n = 1; n <= 345; n++) {
      const us = Math.round(n * 1_000_000 / 30);
      rate.observe(Math.round((us <= 10_500_000 ? 8_000_000 : 2_200_000) / 8 / 30), us);
    }
    expect(rate.readLatest(11_560_000)).toBeLessThan(2_400);
    expect(rate.read(11_560_000)).toBeGreaterThan(4_000);
  });
  it('a burst leaves the last second once it is a second old', () => {
    const rate = new ReceivedPayloadRate(); rate.observe(1, 0);
    for (let n = 1; n <= 4; n++) rate.observe(500_000, n * 1_000_000);
    rate.observe(500_000, 4_010_000);
    for (let ms = 4_250; ms <= 5_000; ms += 250) rate.advance(ms * 1000);
    expect(rate.readLatest(5_200_000)).toBeLessThan(1_000);
    expect(rate.readLatest(5_260_000)).toBe(0);
  });
  it('reset drops unfinished bytes and all prior source evidence', () => {
    const rate = stream(20_000, 20_000); rate.reset();
    expect(rate.read(10_000_000)).toBeNull();
    rate.observe(1, 10_000_000);
    for (let n = 11; n <= 15; n++) rate.observe(125_000, n * 1_000_000);
    expect(rate.read(15_000_000)).toBeCloseTo(1000, 6);
  });
});
