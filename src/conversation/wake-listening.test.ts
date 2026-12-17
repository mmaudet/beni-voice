import { describe, expect, it } from 'vitest';

import { type AudioFrame, FRAME_SAMPLES } from '../audio/frames.ts';
import type { WakeWordDetection, WakeWordReading } from './ports.ts';
import { WakeListening } from './wake-listening.ts';

/** A frame that tells itself apart from the others by its sample value. */
function makeFrame(value: number): AudioFrame {
  return new Int16Array(FRAME_SAMPLES).fill(value);
}

/** Lets the promises that are ready run: a verdict handed in a turn of the loop ago is told. */
function settle(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

type Verdict = (frame: AudioFrame) => WakeWordReading | Promise<WakeWordReading>;

/** What the listening told, and what the detector was asked, as a scripted detector says. */
function setUp(verdict: Verdict): {
  readonly listening: WakeListening;
  readonly asked: number[];
  readonly woke: (readonly number[])[];
  readonly failed: string[];
  readonly judgedTwoAtOnce: () => boolean;
} {
  const asked: number[] = [];
  const woke: (readonly number[])[] = [];
  const failed: string[] = [];
  let judging = 0;
  let mostAtOnce = 0;
  const detection: WakeWordDetection = {
    detect: async (frame) => {
      judging += 1;
      mostAtOnce = Math.max(mostAtOnce, judging);
      asked.push(frame[0] ?? Number.NaN);
      try {
        return await verdict(frame);
      } finally {
        judging -= 1;
      }
    },
  };
  const listening = new WakeListening({
    detection,
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    onWake: (laterFrames) => woke.push(laterFrames.map((frame) => frame[0] ?? Number.NaN)),
    onFailure: (message) => failed.push(message),
  });
  return { listening, asked, woke, failed, judgedTwoAtOnce: () => mostAtOnce > 1 };
}

const NOBODY_WOKE: WakeWordReading = { ok: true, woke: false };
const WOKE: WakeWordReading = { ok: true, woke: true };

/** A verdict that wakes on the frame of the given value, and hears nothing in the others. */
function wakesOn(value: number): Verdict {
  return (frame) => (frame[0] === value ? WOKE : NOBODY_WOKE);
}

describe('the listening for the wake word', () => {
  it('has the detector hear every frame, in order, and tells nothing while nobody wakes Beni', async () => {
    const { listening, asked, woke, failed } = setUp(wakesOn(99));

    for (const value of [1, 2, 3, 4]) {
      listening.hearAndForget(makeFrame(value));
    }
    await settle();

    expect(asked).toEqual([1, 2, 3, 4]);
    expect({ woke, failed }).toEqual({ woke: [], failed: [] });
  });

  it('gives the detector one frame at a time, even when they come faster than it judges', async () => {
    const { listening, asked, judgedTwoAtOnce } = setUp(async () => {
      await settle();
      return NOBODY_WOKE;
    });

    for (const value of [1, 2, 3]) {
      listening.hearAndForget(makeFrame(value));
    }
    await settle();
    await settle();
    await settle();
    await settle();

    expect(asked).toEqual([1, 2, 3]);
    expect(judgedTwoAtOnce()).toBe(false);
  });

  it('wakes Beni with the frames that came after the one the phrase ended in, and drops the rest', async () => {
    const { listening, asked, woke } = setUp(async (frame) => {
      await settle();
      return wakesOn(3)(frame);
    });

    // The detector is still judging the first frame when the others come in.
    for (const value of [1, 2, 3, 4, 5, 6]) {
      listening.hearAndForget(makeFrame(value));
    }
    await settle();
    await settle();
    await settle();
    await settle();
    await settle();

    expect(asked).toEqual([1, 2, 3]);
    expect(woke).toEqual([[4, 5, 6]]);
  });

  it('wakes Beni with no frame when the phrase ended in the last one heard', async () => {
    const { listening, woke } = setUp(wakesOn(1));

    listening.hearAndForget(makeFrame(1));
    await settle();

    expect(woke).toEqual([[]]);
  });

  it('wakes Beni once, and hears nothing afterwards', async () => {
    const { listening, asked, woke } = setUp(wakesOn(1));

    listening.hearAndForget(makeFrame(1));
    await settle();
    listening.hearAndForget(makeFrame(2));
    listening.hearAndForget(makeFrame(1));
    await settle();

    expect({ asked, woke }).toEqual({ asked: [1], woke: [[]] });
  });

  it('tells a detector that cannot tell once, and does not ask it again', async () => {
    const { listening, asked, woke, failed } = setUp(() => ({
      ok: false,
      error: 'the wake word detector went on to another detection',
    }));

    listening.hearAndForget(makeFrame(1));
    listening.hearAndForget(makeFrame(2));
    await settle();
    listening.hearAndForget(makeFrame(3));
    await settle();

    expect({ asked, woke, failed }).toEqual({
      asked: [1],
      woke: [],
      failed: ['the wake word detector went on to another detection'],
    });
  });

  it('counts a detector that throws as one that cannot tell', async () => {
    const { listening, woke, failed } = setUp(() => {
      throw new Error('the model crashed');
    });

    listening.hearAndForget(makeFrame(1));
    await settle();

    expect({ woke, failed }).toEqual({ woke: [], failed: ['the model crashed'] });
  });

  it('never tells while a frame is being handed in, even when the detector answers at once', async () => {
    const { listening, woke, failed } = setUp(wakesOn(1));

    listening.hearAndForget(makeFrame(1));

    expect({ woke, failed }).toEqual({ woke: [], failed: [] });
    await settle();
    expect(woke).toEqual([[]]);
  });

  it('tells nothing, and keeps nothing, once closed, whatever the detector was judging', async () => {
    const { listening, asked, woke, failed } = setUp(async (frame) => {
      await settle();
      return wakesOn(1)(frame);
    });

    listening.hearAndForget(makeFrame(1));
    listening.hearAndForget(makeFrame(2));
    listening.close();
    listening.hearAndForget(makeFrame(3));
    await settle();
    await settle();
    await settle();

    expect({ asked, woke, failed }).toEqual({ asked: [1], woke: [], failed: [] });
  });

  it('gives up on a detector that falls ten seconds behind the microphone, once', async () => {
    const hang = new Promise<WakeWordReading>(() => undefined);
    const { listening, asked, woke, failed } = setUp(() => hang);

    // 10 s of 32 ms frames wait for the first verdict, and the next one is one frame too many.
    const framesInTenSeconds = Math.ceil(10_000 / 32);
    for (let count = 0; count <= framesInTenSeconds; count += 1) {
      listening.hearAndForget(makeFrame(1));
    }
    expect(failed).toEqual([]);
    listening.hearAndForget(makeFrame(2));
    listening.hearAndForget(makeFrame(3));
    await settle();

    expect({ asked, woke, failed }).toEqual({
      asked: [1],
      woke: [],
      failed: ['the wake word detector is 10 s behind the microphone'],
    });
  });

  it('logs the failure of a callback that throws, which no one waits for', async () => {
    const logged: string[] = [];
    const listening = new WakeListening({
      detection: { detect: () => Promise.resolve(WOKE) },
      logger: {
        info: (event) => logged.push(event),
        warn: (event) => logged.push(event),
        error: (event) => logged.push(event),
      },
      onWake: () => {
        throw new Error('the callback broke');
      },
      onFailure: () => undefined,
    });

    listening.hearAndForget(makeFrame(1));
    await settle();

    expect(logged).toEqual(['wake_listening_failed']);
  });
});
