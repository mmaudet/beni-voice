/**
 * The median of the figures: the middle one when their count is odd, and the mean of the two in the
 * middle when it is even. Null for no figure. The figures are left in their order.
 */
export function median(figures: readonly number[]): number | null {
  if (figures.length === 0) {
    return null;
  }
  const sorted = figures.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const upper = sorted[middle];
  const lower = sorted[sorted.length - 1 - middle];
  return upper === undefined || lower === undefined ? null : (lower + upper) / 2;
}

/** The largest of the figures, whichever its sign. Null for no figure. */
export function maximum(figures: readonly number[]): number | null {
  return figures.length === 0 ? null : Math.max(...figures);
}

/** The smallest of the figures, whichever its sign. Null for no figure. */
export function minimum(figures: readonly number[]): number | null {
  return figures.length === 0 ? null : Math.min(...figures);
}
