import { describe, expect, it } from 'vitest';

import { SYSTEM_CLOCK } from './system-clock.ts';

/** Timers fire in the order of their due times, so a call due earlier has been made by then. */
function waitFor(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('a call that the system clock makes later', () => {
  it('is made once, after the milliseconds that it is due after', async () => {
    let calls = 0;

    SYSTEM_CLOCK.after(5, () => {
      calls += 1;
    });
    await waitFor(50);

    expect(calls).toBe(1);
  });

  it('is not made once it is cancelled', async () => {
    let calls = 0;

    const cancel = SYSTEM_CLOCK.after(5, () => {
      calls += 1;
    });
    cancel();
    await waitFor(50);

    expect(calls).toBe(0);
  });
});
