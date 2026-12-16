import type { Clock } from '../conversation/ports.ts';

/** The process's monotonic clock, and the wall clock in the time zone that the Mac is set to. */
export const SYSTEM_CLOCK: Clock = {
  now: () => performance.now(),
  wallTime: () => ({
    moment: new Date(),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  }),
  after: (ms, call) => {
    const timer = setTimeout(call, ms).unref();
    return () => {
      clearTimeout(timer);
    };
  },
};
