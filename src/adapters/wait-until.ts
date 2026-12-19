import { setTimeout as sleep } from 'node:timers/promises';

/**
 * Waits until the condition holds, checking it every so often, for at most this long, and says
 * whether it held. For the tests, which wait for what happens on its own, such as a request that a
 * timer sends.
 */
export async function waitUntil(
  condition: () => boolean | Promise<boolean>,
  timeoutMs: number,
  checkEveryMs = 20,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() >= deadline) {
      return false;
    }
    await sleep(checkEveryMs);
  }
  return true;
}
