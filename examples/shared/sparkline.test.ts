import { describe, expect, it } from 'vitest';
import { SparkSeries } from './sparkline.js';

describe('SparkSeries', () => {
  it('keeps one value per series per sample, NaN for a missing one, over the span', () => {
    const s = new SparkSeries(2, 10_000);
    s.push(1_000, 1, 10);
    s.push(2_000, 2);
    expect(s.at).toEqual([1_000, 2_000]);
    expect(s.values[0]).toEqual([1, 2]);
    expect(s.values[1]).toEqual([10, Number.NaN]);
    s.push(11_500, 3, 30);
    expect(s.at).toEqual([2_000, 11_500]);
    expect(s.values[0]).toEqual([2, 3]);
  });

  it('gives the latest finite value of a series', () => {
    const s = new SparkSeries(1, 60_000);
    expect(s.last(0)).toBeUndefined();
    s.push(1, 5);
    s.push(2, Number.NaN);
    expect(s.last(0)).toBe(5);
  });

  it('keeps marks within the span', () => {
    const s = new SparkSeries(1, 5_000);
    s.mark(1_000);
    s.mark(4_000);
    s.push(7_000, 1);
    expect(s.marks).toEqual([4_000]);
  });
});
