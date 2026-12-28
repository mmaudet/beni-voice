import { describe, expect, it } from 'vitest';

import { maximum, median, minimum } from './statistics.ts';

describe('the median of some figures', () => {
  it.each([
    { name: 'one figure', figures: [96], median: 96 },
    { name: 'an odd count, which is the middle one', figures: [64, 32, 96], median: 64 },
    {
      name: 'an odd count of ten tries but one',
      figures: [352, 0, 96, 288, 32, 160, 64, 32, 128],
      median: 96,
    },
    {
      name: 'an even count, which is the mean of the two in the middle',
      figures: [32, 96],
      median: 64,
    },
    {
      name: 'an even count out of order',
      figures: [352, 0, 96, 288, 32, 160, 64, 32, 128, 224],
      median: 112,
    },
    { name: 'equal figures', figures: [64, 64, 64, 64], median: 64 },
    { name: 'negative figures, as an echo may be', figures: [-120, 40, -40, 200], median: 0 },
  ])('is $median for $name', ({ figures, median: expected }) => {
    expect(median(figures)).toBe(expected);
  });

  it('is none for no figure', () => {
    expect(median([])).toBeNull();
  });

  it('leaves the figures that it is given in their order', () => {
    const figures = [96, 32, 64];

    median(figures);

    expect(figures).toEqual([96, 32, 64]);
  });
});

describe('the maximum of some figures', () => {
  it.each([
    { name: 'one figure', figures: [96], maximum: 96 },
    { name: 'figures in any order', figures: [32, 352, 0, 96], maximum: 352 },
    { name: 'equal figures', figures: [64, 64], maximum: 64 },
    { name: 'only negative figures', figures: [-120, -40, -200], maximum: -40 },
  ])('is $maximum for $name', ({ figures, maximum: expected }) => {
    expect(maximum(figures)).toBe(expected);
  });

  it('is none for no figure', () => {
    expect(maximum([])).toBeNull();
  });
});

describe('the minimum of some figures', () => {
  it.each([
    { name: 'one figure', figures: [96], minimum: 96 },
    { name: 'figures in any order', figures: [32, 352, 0, 96], minimum: 0 },
    { name: 'equal figures', figures: [64, 64], minimum: 64 },
    { name: 'only negative figures', figures: [-120, -40, -200], minimum: -200 },
  ])('is $minimum for $name', ({ figures, minimum: expected }) => {
    expect(minimum(figures)).toBe(expected);
  });

  it('is none for no figure', () => {
    expect(minimum([])).toBeNull();
  });
});
