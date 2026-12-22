import { describe, expect, it } from 'vitest';

import { FakeClock } from '../adapters/fake-clock.ts';
import {
  CueSaying,
  LISTENING_CUE_DELAY_MS,
  LISTENING_CUE_IGNORED_MS,
  LISTENING_CUE_MARGIN_MS,
  logListeningCue,
  makeRobotCuePlayback,
} from './cue-saying.ts';
import type { LogFields } from './ports.ts';
import { computeFrameCount } from './question-listening.ts';

/** A cue that a test drives: its saying ends, fails or is cut as the test says, on a clock of its own. */
function setUp(): {
  readonly cue: CueSaying;
  readonly clock: FakeClock;
  /** How many times the cue told that it is over. */
  readonly over: () => number;
  /** Ends, or fails, the saying of the cue. */
  readonly saying: PromiseWithResolvers<undefined>;
  /** The signal that the saying was given, which a cut aborts. */
  readonly cutSignal: () => AbortSignal;
} {
  const clock = new FakeClock();
  const saying = Promise.withResolvers<undefined>();
  let over = 0;
  let signal: AbortSignal | null = null;
  const cue = new CueSaying({
    clock,
    say: (cut) => {
      signal = cut;
      return saying.promise;
    },
    onOver: () => {
      over += 1;
    },
  });
  return {
    cue,
    clock,
    over: () => over,
    saying,
    cutSignal: () => {
      if (signal === null) {
        throw new Error('the saying of the cue has not begun');
      }
      return signal;
    },
  };
}

describe('the delay and the margin of the listening cue', () => {
  it('are 0.6 s that the voice detector hears the phrase go on, and 0.5 s after the cue', () => {
    expect(LISTENING_CUE_DELAY_MS).toBe(600);
    expect(LISTENING_CUE_MARGIN_MS).toBe(500);
  });
});

describe('the first of the 0.6 s after the wake-up, whose verdicts the listening cue leaves out', () => {
  it('is 0.4 s, which leave 0.2 s of the 0.6 s to decide on the cue', () => {
    expect(LISTENING_CUE_IGNORED_MS).toBe(400);
    expect(LISTENING_CUE_DELAY_MS - LISTENING_CUE_IGNORED_MS).toBe(200);
  });

  it('is 13 whole frames of 32 ms, and the 0.6 s are 19, as the conversation counts them', () => {
    expect(computeFrameCount(LISTENING_CUE_IGNORED_MS)).toBe(13);
    expect(computeFrameCount(LISTENING_CUE_DELAY_MS)).toBe(19);
  });

  it('covers the end of the phrase that the measuring command counts in the same frames: the 128 ms of the session and the 380 ms of the skipped cues', () => {
    expect(computeFrameCount(128)).toBe(4);
    expect(computeFrameCount(380)).toBe(12);
    expect(computeFrameCount(LISTENING_CUE_IGNORED_MS)).toBeGreaterThanOrEqual(12);
  });
});

describe('the saying of the listening cue', () => {
  it('is over once it has been said and its margin of 0.5 s has gone by', async () => {
    const { cue, clock, over, saying } = setUp();

    const begun = cue.begin();
    saying.resolve(undefined);
    await begun;
    await clock.advance(LISTENING_CUE_MARGIN_MS - 1);
    const justBeforeTheEnd = over();
    await clock.advance(1);

    expect(justBeforeTheEnd).toBe(0);
    expect(over()).toBe(1);
    expect(clock.callsToCome).toBe(0);
  });

  it('counts the margin from the end of the saying, not from its start', async () => {
    const { cue, clock, over, saying } = setUp();

    const begun = cue.begin();
    await clock.advance(3 * LISTENING_CUE_MARGIN_MS);
    const whileItIsSaid = over();
    saying.resolve(undefined);
    await begun;
    await clock.advance(LISTENING_CUE_MARGIN_MS - 1);
    const justBeforeTheEnd = over();
    await clock.advance(1);

    expect([whileItIsSaid, justBeforeTheEnd]).toEqual([0, 0]);
    expect(over()).toBe(1);
  });

  it('is cut as it is said: the saying is told to stop, and the cue is over at once', async () => {
    const { cue, clock, over, saying, cutSignal } = setUp();
    const begun = cue.begin();
    const beforeTheCut = cutSignal().aborted;

    cue.cut();
    saying.resolve(undefined);
    await begun;
    await clock.advance(10 * LISTENING_CUE_MARGIN_MS);

    expect(beforeTheCut).toBe(false);
    expect(cutSignal().aborted).toBe(true);
    expect(over()).toBe(1);
    expect(clock.callsToCome).toBe(0);
  });

  it('is cut in its margin: the margin is called off, and the cue is over at once', async () => {
    const { cue, clock, over, saying } = setUp();
    const begun = cue.begin();
    saying.resolve(undefined);
    await begun;

    cue.cut();
    await clock.advance(10 * LISTENING_CUE_MARGIN_MS);

    expect(over()).toBe(1);
    expect(clock.callsToCome).toBe(0);
  });

  it('goes on being said when it is dropped, and is never over: no margin follows', async () => {
    const { cue, clock, over, saying, cutSignal } = setUp();
    const begun = cue.begin();

    cue.drop();
    saying.resolve(undefined);
    await begun;
    await clock.advance(10 * LISTENING_CUE_MARGIN_MS);

    expect(cutSignal().aborted).toBe(false);
    expect(over()).toBe(0);
    expect(clock.callsToCome).toBe(0);
  });

  it('is dropped in its margin: the margin is called off, and the cue is never over', async () => {
    const { cue, clock, over, saying } = setUp();
    const begun = cue.begin();
    saying.resolve(undefined);
    await begun;

    cue.drop();
    await clock.advance(10 * LISTENING_CUE_MARGIN_MS);

    expect(over()).toBe(0);
    expect(clock.callsToCome).toBe(0);
  });

  it('is over once, whatever the presenter does after: a cut or a drop of a cue that is over changes nothing', async () => {
    const { cue, clock, over, saying, cutSignal } = setUp();
    const begun = cue.begin();
    saying.resolve(undefined);
    await begun;
    await clock.advance(LISTENING_CUE_MARGIN_MS);

    cue.cut();
    cue.drop();
    cue.cut();
    await clock.advance(10 * LISTENING_CUE_MARGIN_MS);

    expect(over()).toBe(1);
    expect(cutSignal().aborted).toBe(false);
  });

  it('is over all the same when its saying throws, which is reported to whoever began it', async () => {
    const { cue, clock, over, saying } = setUp();
    const begun = cue.begin();

    saying.reject(new Error('the voice broke'));
    await expect(begun).rejects.toThrow('the voice broke');
    await clock.advance(LISTENING_CUE_MARGIN_MS);

    expect(over()).toBe(1);
    expect(clock.callsToCome).toBe(0);
  });

  it('is not given a margin when the saying of a cue that was dropped throws', async () => {
    const { cue, clock, over, saying } = setUp();
    const begun = cue.begin();

    cue.drop();
    saying.reject(new Error('the voice broke'));
    await expect(begun).rejects.toThrow('the voice broke');
    await clock.advance(LISTENING_CUE_MARGIN_MS);

    expect(over()).toBe(0);
    expect(clock.callsToCome).toBe(0);
  });
});

describe('the log of the listening cue', () => {
  /** What the logger was asked, with the level of each line. */
  function logWith(
    report: Parameters<typeof logListeningCue>[1],
  ): { level: string; event: string; fields: LogFields }[] {
    const lines: { level: string; event: string; fields: LogFields }[] = [];
    logListeningCue(
      {
        info: (event, fields = {}) => lines.push({ level: 'info', event, fields }),
        warn: (event, fields = {}) => lines.push({ level: 'warn', event, fields }),
        error: (event, fields = {}) => lines.push({ level: 'error', event, fields }),
      },
      report,
    );
    return lines;
  }

  it.each(['said', 'skipped', 'unavailable'] as const)(
    'tells that the cue was %s as information, with nothing else',
    (outcome) => {
      expect(logWith({ outcome })).toEqual([
        { level: 'info', event: 'listening_cue', fields: { outcome } },
      ]);
    },
  );

  it('tells that the cue failed as a warning, with why', () => {
    expect(logWith({ outcome: 'failed', reason: 'ffplay was killed' })).toEqual([
      {
        level: 'warn',
        event: 'listening_cue',
        fields: { outcome: 'failed', reason: 'ffplay was killed' },
      },
    ]);
  });
});

describe("the listening cue, as the robot's body reports that it said it", () => {
  it('is said when the robot said all of it', () => {
    expect(makeRobotCuePlayback({ ok: true, completed: true })).toEqual({ ok: true });
  });

  it("is not said when the robot's voice was cut before its end, whatever the body answered to the request", () => {
    expect(makeRobotCuePlayback({ ok: true, completed: false })).toEqual({
      ok: false,
      error: "the robot's voice was cut before its end",
    });
  });

  it('is not said, for the reason of the body, when the body could not say it', () => {
    expect(
      makeRobotCuePlayback({ ok: false, error: 'Robot refused intercom (ret_code=3)' }),
    ).toEqual({ ok: false, error: 'Robot refused intercom (ret_code=3)' });
  });
});
