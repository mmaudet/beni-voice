import { describe, expect, it } from 'vitest';

import { formatCoordinate } from './coordinates.ts';

describe('a coordinate as text', () => {
  it.each([
    [45.74846123, 4, '45.7485'],
    [45.74846123, 3, '45.748'],
    [-4.84671987, 4, '-4.8467'],
    [4.8001, 3, '4.8'],
    [10, 4, '10'],
    [-0.00001, 4, '0'],
  ])('is %s to %s decimals as %s', (degrees, decimals, text) => {
    expect(formatCoordinate(degrees, decimals)).toBe(text);
  });
});
