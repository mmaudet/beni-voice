import type { Clock } from '../conversation/ports.ts';

/** The process's monotonic clock. */
export const SYSTEM_CLOCK: Clock = { now: () => performance.now() };
