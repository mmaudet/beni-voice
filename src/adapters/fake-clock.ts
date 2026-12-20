import type { Clock, WallTime } from '../conversation/ports.ts';

/** A call to come, with the moment at which it falls due. */
interface ScheduledCall {
  readonly dueAt: number;
  readonly call: () => void;
}

/**
 * A clock that moves only when a test moves it, for code that waits on the clock between awaits:
 * each call that falls due is made in turn, soonest first, and what it starts runs before the next.
 */
export class FakeClock implements Clock {
  #now = 0;
  readonly #calls = new Set<ScheduledCall>();

  now(): number {
    return this.#now;
  }

  wallTime(): WallTime {
    return { moment: new Date(this.#now), timeZone: 'Europe/Paris' };
  }

  after(ms: number, call: () => void): () => void {
    const scheduled = { dueAt: this.#now + Math.max(0, ms), call };
    this.#calls.add(scheduled);
    return () => {
      this.#calls.delete(scheduled);
    };
  }

  /** How many calls are still to come. */
  get callsToCome(): number {
    return this.#calls.size;
  }

  /** Moves the clock on by the given milliseconds, making each call that falls due on the way. */
  async advance(ms: number): Promise<void> {
    const end = this.#now + ms;
    await settle();
    for (let next = this.#findSoonest(end); next !== null; next = this.#findSoonest(end)) {
      this.#calls.delete(next);
      this.#now = next.dueAt;
      next.call();
      await settle();
    }
    this.#now = end;
    await settle();
  }

  #findSoonest(end: number): ScheduledCall | null {
    let soonest: ScheduledCall | null = null;
    for (const scheduled of this.#calls) {
      if (scheduled.dueAt <= end && (soonest === null || scheduled.dueAt < soonest.dueAt)) {
        soonest = scheduled;
      }
    }
    return soonest;
  }
}

/** Lets everything that can run without the clock run, such as the promises that have settled. */
function settle(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}
