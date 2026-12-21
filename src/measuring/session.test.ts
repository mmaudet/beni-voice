import { describe, expect, it, vi } from 'vitest';

import type { VoiceFigures } from './meters.ts';
import { frameOf, frameWithOneSample, framesOf, reasonOf, Rig } from './test-rig.ts';

// The audio is the session's clock, as it is the conversation's: a half second is 8000 samples, so
// the lines close at the frames that complete 8000, 16000, 24000 samples, and so on, which are the
// 16th, 32nd, 47th, 63rd, 79th, 94th, 110th and 125th, and then again, to the frame: it does not
// drift from the audio. So the tests need no clock: the microphone says what time it is.

/** The elapsed time and the probability that a line gives, which the cadence of the lines is about. */
function describeTimeAndVoice(line: string): string {
  const match = /^ *(\S+) s .* voice (\S+) /.exec(line);
  return `${match?.[1] ?? '?'} s: ${match?.[2] ?? '?'}`;
}

/** Checks that the robot's own wake-up is paused before the first line, and resumed after the last. */
function expectPausedAroundTheLines(events: readonly string[]): void {
  expect(events.filter((event) => event === 'pause')).toHaveLength(1);
  expect(events.filter((event) => event === 'resume')).toHaveLength(1);
  const pause = events.indexOf('pause');
  const resume = events.indexOf('resume');
  expect(pause).toBeGreaterThanOrEqual(0);
  expect(events.slice(0, pause)).not.toContain('line');
  expect(events.slice(resume)).not.toContain('line');
  expect(resume).toBe(events.length - 1);
}

describe('the lines that a measuring prints', () => {
  it('has one for each half second of the microphone, with its elapsed time, level, probability and score', async () => {
    const rig = new Rig();
    // Three half seconds, of 16, 16 and 15 frames: a steady 1024, a steady 2048, and silence but
    // for one sample of 16384, which a peak of -6.0 dBFS and an RMS 38.9 dB under it tell.
    rig.microphone.audio = [
      ...framesOf(1024, 16),
      ...framesOf(2048, 16),
      frameWithOneSample(16_384),
      ...framesOf(0, 14),
    ];
    const probabilities = Array.from({ length: 47 }, () => 0.01);
    probabilities[4] = 0.12;
    probabilities[20] = 0.97;
    probabilities[40] = 0.4;
    rig.voice.probabilities = probabilities;
    const scores = Array.from({ length: 47 }, () => 0);
    scores[25] = 0.3;
    scores[46] = 0.88;
    rig.wakeWord.scores = scores;
    rig.stopAfterLines(3);

    const result = await rig.run();

    expect(result).toEqual({ ok: true });
    expect(rig.lines).toEqual([
      '   0.5 s  rms  -30.1 dBFS  peak  -30.1 dBFS  voice 0.12  wake 0.00',
      '   1.0 s  rms  -24.1 dBFS  peak  -24.1 dBFS  voice 0.97  wake 0.30',
      '   1.5 s  rms  -44.9 dBFS  peak   -6.0 dBFS  voice 0.40  wake 0.88',
    ]);
  });

  it('closes each half second at the frame that completes it, so that it does not drift from the audio', async () => {
    const rig = new Rig();
    rig.microphone.audio = framesOf(1000, 125);
    // The highest probability of a half second is that of its last frame, as it grows by a 200th
    // of the frame's number: the lines name the frames at which the half seconds closed.
    rig.voice.probabilities = Array.from({ length: 125 }, (_, index) => (index + 1) / 200);
    rig.stopAfterLines(8);

    await rig.run();

    expect(rig.lines.map(describeTimeAndVoice)).toEqual([
      '0.5 s: 0.08',
      '1.0 s: 0.16',
      '1.5 s: 0.23',
      '2.0 s: 0.31',
      '2.5 s: 0.39',
      '3.0 s: 0.47',
      '3.5 s: 0.55',
      '4.0 s: 0.62',
    ]);
  });

  it('drops the half second that was not over when it stopped', async () => {
    const rig = new Rig();
    rig.microphone.audio = framesOf(1000, 47);
    rig.stopAfterLines(2);

    await rig.run();

    expect(rig.lines).toHaveLength(2);
  });

  it('prints a line of -inf dBFS for digital silence', async () => {
    const rig = new Rig();
    rig.microphone.audio = framesOf(0, 16);
    rig.stopAfterLines(1);

    await rig.run();

    expect(rig.lines).toEqual([
      '   0.5 s  rms   -inf dBFS  peak   -inf dBFS  voice 0.00  wake 0.00',
    ]);
  });

  it('tells the operator what it measures apart from the lines, which hold the figures alone', async () => {
    const robot = new Rig();
    robot.microphone.audio = framesOf(1000, 16);
    robot.stopAfterLines(1);
    const mac = new Rig('mac');
    mac.microphone.audio = framesOf(1000, 16);
    mac.stopAfterLines(1);

    await robot.run();
    await mac.run({ microphone: 'mac', gainDb: 12 });

    expect(robot.notices).toEqual([
      "Measuring what Beni hears through the robot's microphone, with no trial gain. " +
        'One line per half second; Ctrl-C stops.',
    ]);
    expect(mac.notices).toEqual([
      "Measuring what Beni hears through the Mac's microphone, with a trial gain of 12 dB. " +
        'One line per half second; Ctrl-C stops.',
    ]);
    expect(robot.lines).toHaveLength(1);
    expect(robot.lines[0]).toMatch(
      /^ {3}0\.5 s {2}rms .* dBFS {2}peak .* dBFS {2}voice \d\.\d\d {2}wake \d\.\d\d$/,
    );
  });
});

describe('the trial gain', () => {
  it('is applied to the frames before the readings, which hear and measure the louder audio', async () => {
    const rig = new Rig();
    rig.microphone.audio = [frameOf(1000), frameOf(5000), ...framesOf(1000, 14)];
    rig.stopAfterLines(1);

    await rig.run({ gainDb: 20 });

    // 1000 at 20 dB is 10000, and 5000 is cut at the top of the 16-bit range. The peak is 0 dBFS
    // less 20 log10 of 32768 over 32767, which a tenth of a dB does not tell from -0.0.
    expect(rig.voice.seen[0]?.[0]).toBe(10_000);
    expect(rig.voice.seen[1]?.[0]).toBe(32_767);
    expect(rig.wakeWord.seen[0]?.[0]).toBe(10_000);
    expect(rig.wakeWord.seen[1]?.[0]).toBe(32_767);
    expect(rig.lines[0]).toContain('peak   -0.0 dBFS');
  });

  it('leaves the frames as they are at 0 dB, the very frames that the microphone gave', async () => {
    const rig = new Rig();
    const frames = [frameOf(1000), frameOf(5000), ...framesOf(7, 14)];
    rig.microphone.audio = frames;
    rig.stopAfterLines(1);

    await rig.run({ gainDb: 0 });

    expect(rig.voice.seen).toEqual(frames);
    expect(rig.wakeWord.seen).toEqual(frames);
    expect(rig.voice.seen[0]).toBe(frames[0]);
  });

  it.each([-1, 25, 1.5, Number.NaN])(
    'refuses %s dB, which is no whole number of dB from 0 to 24, before it touches anything',
    async (gainDb) => {
      const rig = new Rig();

      const result = await rig.run({ gainDb });

      expect(result).toEqual({
        ok: false,
        error: `The trial gain is a whole number of dB from 0 to 24, not ${String(gainDb)}.`,
      });
      expect(rig.events).toEqual([]);
    },
  );
});

describe('the detectors', () => {
  it('each read one stretch of audio for the whole session, every frame in order', async () => {
    const rig = new Rig();
    const frames = Array.from({ length: 32 }, (_, index) => frameOf(index + 1));
    rig.microphone.audio = frames;
    rig.stopAfterLines(2);

    await rig.run();

    expect(rig.voice.started).toBe(1);
    expect(rig.wakeWord.started).toBe(1);
    expect(rig.voice.seen).toEqual(frames);
    expect(rig.wakeWord.seen).toEqual(frames);
  });
});

describe("the robot's own wake-up, while it measures", () => {
  it('is paused before the first line and resumed after the last, when it is stopped', async () => {
    const rig = new Rig();
    rig.microphone.audio = framesOf(1000, 32);
    rig.stopAfterLines(2);

    const result = await rig.run();

    expect(result).toEqual({ ok: true });
    expect(rig.events).toEqual([
      'microphone starts',
      'microphone stops',
      'pause',
      'microphone starts',
      'notice',
      'line',
      'line',
      'microphone is discarded',
      'resume',
    ]);
  });

  it('is resumed when an interrupt comes while a detector is reading, even one that never answers', async () => {
    const rig = new Rig();
    rig.microphone.audio = framesOf(1000, 32);
    rig.voice.override = () => new Promise<VoiceFigures>(() => undefined);
    const running = rig.run();
    await vi.waitFor(() => {
      expect(rig.voice.seen).toHaveLength(1);
    });

    rig.stop.abort();
    const result = await running;

    expect(result).toEqual({ ok: true });
    expect(rig.lines).toEqual([]);
    expectPausedAroundTheLines(rig.events);
  });

  it('is resumed when the microphone is lost, and the lines already printed stay', async () => {
    const rig = new Rig();
    rig.microphone.audio = framesOf(1000, 47);
    rig.afterEachLine = (lines) => {
      if (lines.length === 2) {
        rig.microphone.lose('the robot disconnected');
      }
    };

    const result = await rig.run();

    expect(result).toEqual({
      ok: false,
      error: 'Measuring stopped: the microphone stopped (the robot disconnected).',
    });
    expect(rig.lines).toHaveLength(2);
    expectPausedAroundTheLines(rig.events);
  });

  it('is resumed when a detector cannot tell, which is a failure with its reason', async () => {
    const rig = new Rig();
    rig.microphone.audio = framesOf(1000, 47);
    rig.voice.override = (index) =>
      index === 20
        ? Promise.resolve({ ok: false, error: 'the voice detector failed: the model broke' })
        : undefined;

    const result = await rig.run();

    expect(result).toEqual({
      ok: false,
      error: 'Measuring stopped: the voice detector failed: the model broke.',
    });
    expect(rig.lines).toHaveLength(1);
    expectPausedAroundTheLines(rig.events);
  });

  it('is resumed when a detector throws, which breaks its contract', async () => {
    const rig = new Rig();
    rig.microphone.audio = framesOf(1000, 47);
    rig.wakeWord.override = (index) =>
      index === 3 ? Promise.reject(new Error('the model crashed')) : undefined;

    const result = await rig.run();

    expect(result).toEqual({ ok: false, error: 'Measuring stopped: the model crashed.' });
    expect(rig.lines).toEqual([]);
    expectPausedAroundTheLines(rig.events);
  });

  it('is resumed when a stop comes while the wake-up is being paused, before the microphone starts', async () => {
    const rig = new Rig();
    rig.microphone.audio = framesOf(1000, 32);
    rig.onPause = () => {
      rig.stop.abort();
    };

    const result = await rig.run();

    expect(result).toEqual({ ok: true });
    expect(rig.lines).toEqual([]);
    expect(rig.notices).toEqual([]);
    expect(rig.events).toEqual(['microphone starts', 'microphone stops', 'pause', 'resume']);
  });

  it('is resumed when a stop comes while the microphone starts, with nothing printed or said', async () => {
    const rig = new Rig();
    rig.microphone.audio = framesOf(1000, 32);
    rig.microphone.onStart = (start) => {
      if (start === 2) {
        rig.stop.abort();
      }
    };

    const result = await rig.run();

    expect(result).toEqual({ ok: true });
    expect(rig.lines).toEqual([]);
    expect(rig.notices).toEqual([]);
    expect(rig.voice.started).toBe(0);
    expect(rig.events).toEqual([
      'microphone starts',
      'microphone stops',
      'pause',
      'microphone starts',
      'microphone is discarded',
      'resume',
    ]);
  });

  it('is told to the operator, and does not hide the end of the measuring, when it cannot be resumed', async () => {
    const rig = new Rig();
    rig.microphone.audio = framesOf(1000, 16);
    rig.stopAfterLines(1);
    rig.resumed = { ok: false, error: 'robot not connected' };

    const result = await rig.run();

    expect(result).toEqual({ ok: true });
    expect(rig.notices.at(-1)).toBe(
      "The robot's own voice wake-up could not be resumed: robot not connected. " +
        'It stays paused until beni-voice, or this command, next stops.',
    );
  });

  it('is left alone, as the Mac has none, when the output is the Mac', async () => {
    const rig = new Rig('mac');
    rig.microphone.audio = framesOf(1000, 16);
    rig.stopAfterLines(1);

    const result = await rig.run({ microphone: 'mac' });

    expect(result).toEqual({ ok: true });
    expect(rig.events).not.toContain('pause');
    expect(rig.events).not.toContain('resume');
  });
});

describe('the end of a measuring', () => {
  it('stops the microphone by dropping what it holds, and hears no frame that comes after', async () => {
    const rig = new Rig();
    rig.microphone.audio = framesOf(1000, 16);
    rig.stopAfterLines(1);
    await rig.run();
    const readsBefore = rig.voice.seen.length;

    for (let frame = 0; frame < 40; frame += 1) {
      rig.microphone.hear(frameOf(1000));
    }
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(rig.events).toContain('microphone is discarded');
    expect(rig.voice.seen).toHaveLength(readsBefore);
    expect(rig.lines).toHaveLength(1);
  });

  it('fails, rather than keep the audio, when the detectors fall more than 10 s behind the microphone', async () => {
    const rig = new Rig();
    // 10 s are 313 frames. The first detector never answers, so every frame after the first waits.
    rig.microphone.audio = framesOf(1000, 400);
    rig.voice.override = () => new Promise<VoiceFigures>(() => undefined);

    const result = await rig.run();

    expect(result).toEqual({
      ok: false,
      error: 'Measuring stopped: the detectors are 10 s behind the microphone.',
    });
    expectPausedAroundTheLines(rig.events);
  });

  it.each([
    [
      'a detector cannot tell',
      (rig: Rig) => {
        rig.voice.override = (index) =>
          index === 20 ? Promise.resolve({ ok: false, error: 'the model broke' }) : undefined;
      },
    ],
    [
      'the microphone is lost',
      (rig: Rig) => {
        rig.afterEachLine = (lines) => {
          if (lines.length === 1) {
            rig.microphone.lose('the robot disconnected');
          }
        };
      },
    ],
  ])(
    'drops what the microphone holds, before the wake-up is resumed, when %s',
    async (_, makeItFail) => {
      const rig = new Rig();
      rig.microphone.audio = framesOf(1000, 47);
      makeItFail(rig);

      const result = await rig.run();

      expect(result.ok).toBe(false);
      const dropped = rig.events.indexOf('microphone is discarded');
      expect(dropped).toBeGreaterThan(-1);
      expect(dropped).toBeLessThan(rig.events.indexOf('resume'));
    },
  );
});

describe('refusing to start', () => {
  it('says why the microphone does not start, and leaves the robot as it is', async () => {
    const rig = new Rig();
    rig.microphone.failure = { onStart: 1, error: 'connection refused' };

    const result = await rig.run();

    expect(reasonOf(result)).toContain("The robot's microphone did not start: connection refused.");
    expect(reasonOf(result)).toContain('Check that nebi-cockpit is running');
    expect(rig.events).toEqual(['microphone starts']);
    expect(rig.lines).toEqual([]);
    expect(rig.notices).toEqual([]);
  });

  it('says that the microphone sends only silence, and leaves the robot as it is', async () => {
    const rig = new Rig();
    rig.microphone.probe = framesOf(0, 10);

    const result = await rig.run();

    expect(reasonOf(result)).toContain("The robot's microphone sends only silence.");
    expect(rig.events).not.toContain('pause');
  });

  it("names the Mac's microphone when it is the one that does not work", async () => {
    const rig = new Rig('mac');
    rig.microphone.failure = { onStart: 1, error: 'not allowed' };

    const result = await rig.run({ microphone: 'mac' });

    expect(reasonOf(result)).toContain('The microphone did not start: not allowed.');
    expect(reasonOf(result)).toContain('System Settings > Privacy & Security > Microphone');
  });

  it("says why the robot's own wake-up cannot be paused, and asks for the resume all the same", async () => {
    const rig = new Rig();
    rig.paused = { ok: false, error: 'robot not connected' };

    const result = await rig.run();

    expect(result).toEqual({
      ok: false,
      error:
        "The robot's own voice wake-up could not be paused (robot not connected): the robot's own " +
        "assistant may answer to Beni's wake phrase, so nothing is measured.",
    });
    // A refusal may follow a pause that went through, so the resume is asked for, in silence.
    expect(rig.events).toEqual(['microphone starts', 'microphone stops', 'pause', 'resume']);
    expect(rig.notices).toEqual([]);
    expect(rig.lines).toEqual([]);
  });

  it('says why the microphone does not start for the measuring, and resumes the wake-up that it paused', async () => {
    const rig = new Rig();
    rig.microphone.failure = { onStart: 2, error: 'the intercom closed' };

    const result = await rig.run();

    expect(result).toEqual({
      ok: false,
      error: 'The microphone did not start: the intercom closed.',
    });
    expect(rig.events).toEqual([
      'microphone starts',
      'microphone stops',
      'pause',
      'microphone starts',
      'resume',
    ]);
  });

  it('does nothing at all when it is stopped before it starts', async () => {
    const rig = new Rig();
    rig.stop.abort();

    const result = await rig.run();

    expect(result).toEqual({ ok: true });
    expect(rig.events).toEqual([]);
  });
});
