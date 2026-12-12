/** The time between two clock readings, in whole milliseconds. */
export function computeDurationMs(from: number, to: number): number {
  return Math.round(to - from);
}

/** How long the steps of a turn took together, or null when the turn took no such step. */
export function computeTotalMs(steps: readonly { readonly durationMs: number }[]): number | null {
  return steps.length === 0 ? null : steps.reduce((total, { durationMs }) => total + durationMs, 0);
}
