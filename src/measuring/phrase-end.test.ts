import { describe, expect, it } from 'vitest';

import type { AudioFrame } from '../audio/frames.ts';
import { frameOf, reads, Rig } from './test-rig.ts';
import type { TryKey } from './tries.ts';

// The measurement of the end of "Hé Beni", driven through the measuring session's ports, as the
// plain measuring's tests are: the audio is the clock, so each frame of a script is 32 ms, and the
// operator's keys come between the frames, each where the audio is when it is pressed.

const LABEL = 'end of "Hé Beni"  output robot  microphone robot  gain 0 dB';

/** The silence that ends a question, 0.8 s, which is 25 frames. */
const QUESTION_SILENCE = '.'.repeat(25);

/**
 * Frames that are enough for the debounce to run out, and for the operator to say the phrase: a try
 * opens at the latest 63 frames after the last wake-up, and the next wake-up comes after them.
 */
const TIME_TO_SAY_IT = 70;

/** Frames that are enough for a try to give up on a wake-up, which it does after 5 s, or 157. */
const TIME_TO_GIVE_UP = 200;

/**
 * What the microphone hears, the operator does, and the detectors read, which a try at a time is
 * added to. The wake word detector reads one score for each frame. The voice detector starts a
 * stretch of its own at each wake-up in a try, and reads the frames after the wake frame in it.
 * Each frame holds a sample of its own, the number of the frame from 1, so that a test can tell
 * which frames a detector was given.
 */
class Script {
  readonly audio: (AudioFrame | TryKey)[] = [];
  readonly frames: AudioFrame[] = [];
  readonly scores: number[] = [];
  readonly stretches: number[][] = [];

  key(key: TryKey): this {
    this.audio.push(key);
    return this;
  }

  /** The operator starts a try, and has time to say the phrase before the wake-up. */
  try(afterTheWakeUp: string): this {
    return this.key('enter').quiet(TIME_TO_SAY_IT).wakeUp(afterTheWakeUp);
  }

  /** The operator starts a try, and says nothing, so that it gives up on a wake-up. */
  tryWithNoWakeUp(): this {
    return this.key('enter').quiet(TIME_TO_GIVE_UP);
  }

  /** Frames in which the wake word detector hears nothing. */
  quiet(count: number): this {
    for (let index = 0; index < count; index += 1) {
      this.#frame(0);
    }
    return this;
  }

  /**
   * The frame at which the wake word detector wakes Beni, and the frames after it, which the voice
   * detector reads in a stretch of its own: one frame for each character, s for the frames that
   * it hears as speech, and any other for those that it hears as silence.
   */
  wakeUp(afterwards: string): this {
    this.#frame(0.9);
    this.stretches.push(reads(afterwards));
    return this.quiet(afterwards.length);
  }

  /** A wake-up that no try is waiting for, which starts no stretch of the voice detector. */
  strayWakeUp(): this {
    this.#frame(0.9);
    return this;
  }

  play(rig: Rig): void {
    rig.microphone.audio = this.audio;
    rig.wakeWord.scores = this.scores;
    rig.voice.stretches = this.stretches;
  }

  #frame(score: number): void {
    const frame = frameOf(this.frames.length + 1);
    this.frames.push(frame);
    this.audio.push(frame);
    this.scores.push(score);
  }
}

/** A run of the French session in which the operator does what the script says. */
async function runScript(
  script: Script,
  tries: Parameters<Rig['run']>[0] = {},
  rig = new Rig('robot'),
): Promise<Rig> {
  script.play(rig);
  await rig.run(tries);
  return rig;
}

/** The line of a try, as it is printed. */
function tryLine(text: string): string {
  return `${LABEL}  ${text}`;
}

describe('the figure of a try, which is how long the end of "Hé Beni" keeps sounding', () => {
  it.each([
    { speechFrames: 0, ms: 0 },
    { speechFrames: 1, ms: 32 },
    { speechFrames: 3, ms: 96 },
    { speechFrames: 10, ms: 320 },
  ])(
    'is $ms ms when $speechFrames frames of speech follow the wake frame',
    async ({ speechFrames, ms }) => {
      const rig = new Rig('robot');
      new Script()
        .key('enter')
        .quiet(4)
        .wakeUp('s'.repeat(speechFrames) + QUESTION_SILENCE)
        .play(rig);

      const result = await rig.run({ tries: { count: 1 } });

      expect(result).toEqual({ ok: true });
      expect(rig.lines).toEqual([
        tryLine(`try 1  tail ${String(ms)} ms`),
        tryLine(`wake-ups 1 of 1  tail median ${String(ms)} ms  maximum ${String(ms)} ms`),
      ]);
    },
  );

  it('is counted from the frame after the wake frame, which the voice detector reads afresh', async () => {
    const script = new Script()
      .key('enter')
      .quiet(4)
      .wakeUp('sss' + QUESTION_SILENCE);

    const rig = await runScript(script, { tries: { count: 1 } });

    // The wake frame is the 5th, and the 6th, the first that the voice detector reads, is the first
    // of its stretch: nothing that the wake word detector read before has gone into it.
    expect(rig.voice.started).toBe(1);
    expect(rig.voice.seenByStretch[0]).toHaveLength(3 + 25);
    expect(rig.voice.seenByStretch[0]?.[0]).toBe(script.frames[5]);
    expect(rig.voice.seenByStretch[0]?.at(-1)).toBe(script.frames[32]);
  });

  it('counts the silence that comes after the wake-up and before the speech, as the question holds it', async () => {
    const script = new Script().try('..' + 'sss' + QUESTION_SILENCE);

    const rig = await runScript(script, { tries: { count: 1 } });

    expect(rig.lines[0]).toBe(tryLine('try 1  tail 160 ms'));
  });

  it('goes on with a speech that resumes before 0.8 s of silence, which the figure then reaches', async () => {
    // 3 frames of speech, 24 of silence, which are 1 short of 0.8 s, then 2 of speech: the end is
    // the last of those, 29 frames from the wake frame.
    const script = new Script().try('sss' + '.'.repeat(24) + 'ss' + QUESTION_SILENCE);

    const rig = await runScript(script, { tries: { count: 1 } });

    expect(rig.lines[0]).toBe(tryLine('try 1  tail 928 ms'));
  });

  it('stops at the last speech before 0.8 s of silence, and not at speech that comes after it', async () => {
    const script = new Script().try('sss' + QUESTION_SILENCE + 'sssssss');

    const rig = await runScript(script, { tries: { count: 1 } });

    expect(rig.lines[0]).toBe(tryLine('try 1  tail 96 ms'));
  });

  it('ends at the silence that the question settings give', async () => {
    // 10 frames of silence, 320 ms, end a question here, so the figure is not told by 0.8 s alone:
    // the 2 frames of speech after 9 frames of silence extend it, and not those after 10.
    const script = new Script().try('sss' + '.'.repeat(9) + 'ss' + '.'.repeat(10) + 'ssss');

    const rig = await runScript(script, { tries: { count: 1, questionSilenceMs: 320 } });

    expect(rig.lines[0]).toBe(tryLine('try 1  tail 448 ms'));
  });

  it('is the figure of the phrase said in the language of the session', async () => {
    const script = new Script().try('s' + QUESTION_SILENCE);

    const rig = await runScript(script, { tries: { count: 1, language: 'en' } });

    expect(rig.lines[0]).toBe(
      'end of "Hey, Beni"  output robot  microphone robot  gain 0 dB  try 1  tail 32 ms',
    );
    expect(rig.notices).toContain('Try 1 of 1: say "Hey, Beni" now, then stay silent.');
  });
});

describe('the tries of a run', () => {
  /** The speech frames of the tries that woke Beni, with the tries that did not wake it between. */
  function playTries(script: Script, tries: readonly (number | null)[]): Script {
    for (const speechFrames of tries) {
      if (speechFrames === null) {
        script.tryWithNoWakeUp();
      } else {
        script.try('s'.repeat(speechFrames) + QUESTION_SILENCE);
      }
    }
    return script;
  }

  it('lists each try, and sums ten up with the wake-ups, and the median and the maximum of an odd count', async () => {
    // Nine wake-ups, of 96 32 320 0 160 64 224 128 192 ms, which in order are 0 32 64 96 128 160
    // 192 224 320 ms: the median is the fifth, 128 ms, and the maximum 320 ms. One try woke nobody.
    const script = playTries(new Script(), [3, 1, 10, 0, null, 5, 2, 7, 4, 6]);

    const rig = await runScript(script, { tries: { count: 10 } });

    expect(rig.lines).toEqual([
      tryLine('try  1  tail 96 ms'),
      tryLine('try  2  tail 32 ms'),
      tryLine('try  3  tail 320 ms'),
      tryLine('try  4  tail 0 ms'),
      tryLine('try  5  no wake-up'),
      tryLine('try  6  tail 160 ms'),
      tryLine('try  7  tail 64 ms'),
      tryLine('try  8  tail 224 ms'),
      tryLine('try  9  tail 128 ms'),
      tryLine('try 10  tail 192 ms'),
      tryLine('wake-ups 9 of 10  tail median 128 ms  maximum 320 ms'),
    ]);
  });

  it('sums ten up with the median of an even count, which is the mean of the two in the middle', async () => {
    // Eight wake-ups, of 96 32 320 0 160 64 224 128 ms, which in order are 0 32 64 96 128 160 224
    // 320 ms: the median is the mean of 96 and 128, 112 ms. Two tries woke nobody.
    const script = playTries(new Script(), [3, 1, null, 10, 0, 5, 2, null, 7, 4]);

    const rig = await runScript(script, { tries: { count: 10 } });

    expect(rig.lines.at(-1)).toBe(tryLine('wake-ups 8 of 10  tail median 112 ms  maximum 320 ms'));
    expect(rig.lines).toHaveLength(11);
  });

  it('says that there is no median and no maximum when no try woke Beni, and still ends the run', async () => {
    const script = playTries(new Script(), [null, null]);

    const rig = await runScript(script, { tries: { count: 2 } });

    expect(rig.lines).toEqual([
      tryLine('try 1  no wake-up'),
      tryLine('try 2  no wake-up'),
      tryLine('wake-ups 0 of 2  tail median none  maximum none'),
    ]);
  });

  it('ends a try with no wake-up once 5 s have passed since it opened, and not before', async () => {
    // A wake-up at the 151st frame, 4.8 s after the try opened, still counts; one at the 161st does not.
    const early = new Script()
      .key('enter')
      .quiet(150)
      .wakeUp('s' + QUESTION_SILENCE);
    const late = new Script()
      .key('enter')
      .quiet(160)
      .wakeUp('s' + QUESTION_SILENCE);

    const inTime = await runScript(early, { tries: { count: 1 } });
    const tooLate = await runScript(late, { tries: { count: 1 } }, new Rig('robot'));

    expect(inTime.lines[0]).toBe(tryLine('try 1  tail 32 ms'));
    expect(tooLate.lines[0]).toBe(tryLine('try 1  no wake-up'));
  });

  it('lists a try that is cut, and does not count it: it is not one of the tries asked for', async () => {
    const script = new Script()
      .key('enter')
      .quiet(10)
      .key('space')
      .try('sss' + QUESTION_SILENCE);

    const rig = await runScript(script, { tries: { count: 1 } });

    expect(rig.lines).toEqual([
      tryLine('try 1  cut'),
      tryLine('try 1  tail 96 ms'),
      tryLine('wake-ups 1 of 1  tail median 96 ms  maximum 96 ms'),
    ]);
  });

  it('starts the voice detector afresh for each try, with the frames after the wake-up of that try', async () => {
    const script = playTries(new Script(), [2, 5]);

    const rig = await runScript(script, { tries: { count: 2 } });

    expect(rig.voice.started).toBe(2);
    expect(rig.voice.seenByStretch.map((frames) => frames.length)).toEqual([2 + 25, 5 + 25]);
  });

  it('reads the wake word detector in one stretch for the whole run, whichever tries it holds', async () => {
    const script = playTries(new Script(), [2, null, 5]);

    const rig = await runScript(script, { tries: { count: 3 } });

    expect(rig.wakeWord.started).toBe(1);
    expect(rig.wakeWord.seen).toEqual(script.frames.slice(0, rig.wakeWord.seen.length));
  });
});

describe('the wait for the wake word detector to hear another wake-up', () => {
  /** The first try wakes Beni at the 5th frame, and its figure comes 25 frames after, at the 30th. */
  function afterTheFirstTry(): Script {
    return new Script().key('enter').quiet(4).wakeUp(QUESTION_SILENCE);
  }

  it('opens a try only 63 frames after the previous wake-up, which are 2.016 s, and says how long it waits', async () => {
    // The second try is started at the 30th frame, 25 after the wake frame, the 5th. The detector
    // wakes again at the 68th at the earliest, 63 after it: 38 frames are 1.2 s of the wait.
    const script = afterTheFirstTry()
      .key('enter')
      .quiet(80)
      .wakeUp('s' + QUESTION_SILENCE);

    const rig = await runScript(script, { tries: { count: 2 } });

    expect(rig.notices.slice(1)).toEqual([
      'Try 1 of 2: say "Hé Beni" now, then stay silent.',
      'Try 2 of 2: waiting 1.2 s, as the wake word detector hears no other wake-up within 2 s of the last.',
      'Try 2 of 2: say "Hé Beni" now, then stay silent.',
    ]);
    // What the wake word detector had read when each was said: nothing, nothing, the first 30
    // frames, and the first 68, the 68th being the first at which it wakes again.
    expect(rig.framesAtNotices).toEqual([0, 0, 30, 68]);
  });

  it('takes the wake-up at the first frame at which the detector can wake again as the try its own', async () => {
    // The wake frame of the second try is the 68th, 63 after the 5th, which opens the try: the
    // wake-up that comes with the frame that opens it is the one that the try waited for.
    const script = afterTheFirstTry()
      .key('enter')
      .quiet(37)
      .wakeUp('ss' + QUESTION_SILENCE);

    const rig = await runScript(script, { tries: { count: 2 } });

    expect(rig.lines.slice(0, 2)).toEqual([
      tryLine('try 1  tail 0 ms'),
      tryLine('try 2  tail 64 ms'),
    ]);
  });

  it('opens at once a try that starts more than 2 s after the previous wake-up, with no word of a wait', async () => {
    const script = afterTheFirstTry()
      .quiet(40)
      .key('enter')
      .quiet(10)
      .wakeUp('s' + QUESTION_SILENCE);

    const rig = await runScript(script, { tries: { count: 2 } });

    expect(rig.notices.slice(1)).toEqual([
      'Try 1 of 2: say "Hé Beni" now, then stay silent.',
      'Try 2 of 2: say "Hé Beni" now, then stay silent.',
    ]);
  });

  it('opens at once the first try, as no wake-up came before it', async () => {
    const script = new Script().try('s' + QUESTION_SILENCE);

    const rig = await runScript(script, { tries: { count: 1 } });

    expect(rig.notices.slice(1)).toEqual(['Try 1 of 1: say "Hé Beni" now, then stay silent.']);
    expect(rig.framesAtNotices[1]).toBe(0);
  });

  it('counts the wait from the debounce that the wake word detector says it applies', async () => {
    // 1 s is 32 frames, so the second try opens at the 37th frame, 32 after the wake frame, the 5th:
    // 7 frames, 0.2 s, after it was started at the 30th.
    const script = afterTheFirstTry()
      .key('enter')
      .quiet(80)
      .wakeUp('s' + QUESTION_SILENCE);
    const rig = new Rig('robot');
    rig.wakeWord.debounceMs = 1000;

    await runScript(script, { tries: { count: 2 } }, rig);

    expect(rig.notices).toContain(
      'Try 2 of 2: waiting 0.2 s, as the wake word detector hears no other wake-up within 1 s of the last.',
    );
    expect(rig.framesAtNotices.at(-1)).toBe(37);
  });

  it('counts a wake-up that no try was waiting for as the previous one', async () => {
    // A wake-up at the 68th frame, the first at which the detector wakes again, and a try that
    // starts at the 74th, 5 frames after it: the try waits 58 frames, 1.9 s, and opens at the 131st.
    const script = afterTheFirstTry()
      .quiet(37)
      .strayWakeUp()
      .quiet(5)
      .key('enter')
      .quiet(100)
      .wakeUp('s' + QUESTION_SILENCE);

    const rig = await runScript(script, { tries: { count: 2 } });

    expect(rig.notices).toContain(
      'Try 2 of 2: waiting 1.9 s, as the wake word detector hears no other wake-up within 2 s of the last.',
    );
    expect(rig.framesAtNotices.at(-1)).toBe(131);
  });

  it('does not take a wake-up that comes while the try waits for one that opens it', async () => {
    // The wake-up at the 40th frame is within the 2 s that the real detector hears none in: the
    // try, which waits, is not opened by it, and waits again from it.
    const script = afterTheFirstTry()
      .key('enter')
      .quiet(9)
      .strayWakeUp()
      .quiet(100)
      .wakeUp('s' + QUESTION_SILENCE);

    const rig = await runScript(script, { tries: { count: 2 } });

    expect(rig.notices.at(-1)).toBe('Try 2 of 2: say "Hé Beni" now, then stay silent.');
    // The try opened 63 frames after the wake-up at the 40th frame, at the 103rd.
    expect(rig.framesAtNotices.at(-1)).toBe(103);
  });
});

describe('the keys of the operator', () => {
  it('ignores Enter while a try is under way, and says so', async () => {
    const script = new Script()
      .key('enter')
      .quiet(3)
      .key('enter')
      .quiet(TIME_TO_SAY_IT)
      .wakeUp('s' + QUESTION_SILENCE);

    const rig = await runScript(script, { tries: { count: 1 } });

    expect(rig.notices.slice(1)).toEqual([
      'Try 1 of 1: say "Hé Beni" now, then stay silent.',
      'Try 1 of 1 is under way: Space cuts it.',
    ]);
    expect(rig.lines).toHaveLength(2);
  });

  it('ignores Space when no try is under way, and says so', async () => {
    const script = new Script()
      .key('space')
      .quiet(2)
      .try('s' + QUESTION_SILENCE);

    const rig = await runScript(script, { tries: { count: 1 } });

    expect(rig.notices[1]).toBe('No try is under way: Enter starts one.');
    expect(rig.lines).toEqual([
      tryLine('try 1  tail 32 ms'),
      tryLine('wake-ups 1 of 1  tail median 32 ms  maximum 32 ms'),
    ]);
  });

  it('cuts a try that waits for the debounce, as well as one that waits for the wake-up', async () => {
    const script = new Script()
      .try(QUESTION_SILENCE)
      .key('enter')
      .quiet(5)
      .key('space')
      .try('ss' + QUESTION_SILENCE);

    const rig = await runScript(script, { tries: { count: 2 } });

    expect(rig.lines).toEqual([
      tryLine('try 1  tail 0 ms'),
      tryLine('try 2  cut'),
      tryLine('try 2  tail 64 ms'),
      tryLine('wake-ups 2 of 2  tail median 32 ms  maximum 64 ms'),
    ]);
  });

  it('is read from before the microphone starts, so that no key is missed', async () => {
    const rig = new Rig();
    const readsAtTheStart: number[] = [];
    rig.microphone.onStart = () => {
      readsAtTheStart.push(rig.operator.reads);
    };
    const script = new Script().try('s' + QUESTION_SILENCE);

    await runScript(script, { tries: { count: 1 } }, rig);

    // At the probe's start no key is read yet, and at the measuring's start the keys are being read
    // already, once: they are read for the measuring alone, and from before its microphone starts.
    expect(readsAtTheStart).toEqual([0, 1]);
  });

  it('stops being read once the run is done, which gives the terminal back', async () => {
    const script = new Script().try('s' + QUESTION_SILENCE);

    const rig = await runScript(script, { tries: { count: 1 } });

    expect(rig.operator.isOver).toBe(true);
  });

  it('ends the run, with no summary, when the operator quits, as Ctrl-C does at a terminal', async () => {
    const rig = new Rig();
    rig.afterEachLine = (lines) => {
      if (lines.length === 1) {
        rig.operator.quit();
      }
    };
    const script = new Script().try('s' + QUESTION_SILENCE).try('s' + QUESTION_SILENCE);
    script.play(rig);

    const result = await rig.run({ tries: { count: 2 } });

    expect(result).toEqual({ ok: true });
    expect(rig.lines).toEqual([tryLine('try 1  tail 32 ms')]);
    expect(rig.events.at(-1)).toBe('resume');
  });

  it('is not read by the plain measuring, which has no use for them', async () => {
    const rig = new Rig();
    rig.microphone.audio = [frameOf(1000), ...Array.from({ length: 15 }, () => frameOf(1000))];
    rig.stopAfterLines(1);

    await rig.run();

    expect(rig.operator.reads).toBe(0);
  });
});

describe("the robot's own wake-up, the microphone and the detectors, in tries", () => {
  it('pauses the wake-up before the first try, and resumes it once the run is done', async () => {
    const script = new Script().try('s' + QUESTION_SILENCE);

    const rig = await runScript(script, { tries: { count: 1 } });

    expect(rig.events).toEqual([
      'microphone starts',
      'microphone stops',
      'pause',
      'microphone starts',
      'notice',
      'notice',
      'line',
      'line',
      'microphone is discarded',
      'resume',
    ]);
  });

  it('resumes the wake-up when the operator stops the run, even in the middle of a try', async () => {
    const rig = new Rig();
    const script = new Script().key('enter').quiet(20);
    script.play(rig);
    rig.onPause = () => undefined;
    const running = rig.run({ tries: { count: 2 } });
    await new Promise<void>((resolve) => setTimeout(resolve, 50));

    rig.stop.abort();
    const result = await running;

    expect(result).toEqual({ ok: true });
    expect(rig.lines).toEqual([]);
    expect(rig.events.at(-1)).toBe('resume');
    expect(rig.events.at(-2)).toBe('microphone is discarded');
    expect(rig.operator.isOver).toBe(true);
  });

  it('leaves the robot alone, as the Mac has none, and labels the figures with the Mac', async () => {
    const script = new Script().try('s' + QUESTION_SILENCE);
    const rig = new Rig('mac');

    await runScript(script, { microphone: 'mac', tries: { count: 1 } }, rig);

    expect(rig.events).not.toContain('pause');
    expect(rig.events).not.toContain('resume');
    expect(rig.lines[0]).toBe(
      'end of "Hé Beni"  output mac  microphone mac  gain 0 dB  try 1  tail 32 ms',
    );
  });

  it('labels the figures of the robot with the Mac microphone, which the output does not tell', async () => {
    const script = new Script().try('s' + QUESTION_SILENCE);

    const rig = await runScript(script, { microphone: 'mac', tries: { count: 1 } });

    expect(rig.lines[0]).toBe(
      'end of "Hé Beni"  output robot  microphone mac  gain 0 dB  try 1  tail 32 ms',
    );
  });

  it('applies the trial gain to the frames that both detectors read, and says it in the label', async () => {
    const rig = new Rig();
    rig.microphone.audio = [
      'enter',
      ...Array.from({ length: 3 }, () => frameOf(1000)),
      frameOf(1000),
      ...Array.from({ length: 26 }, () => frameOf(1000)),
    ];
    rig.wakeWord.scores = [0, 0, 0, 0.9];
    rig.voice.stretches = [reads(`s${QUESTION_SILENCE}`)];

    await rig.run({ gainDb: 20, tries: { count: 1 } });

    // 1000 at 20 dB is 10000.
    expect(rig.wakeWord.seen[0]?.[0]).toBe(10_000);
    expect(rig.voice.seenByStretch[0]?.[0]?.[0]).toBe(10_000);
    expect(rig.lines[0]).toBe(
      'end of "Hé Beni"  output robot  microphone robot  gain 20 dB  try 1  tail 32 ms',
    );
  });

  it('tells the operator what is measured and which keys drive it, apart from the lines', async () => {
    const script = new Script().try('s' + QUESTION_SILENCE);

    const rig = await runScript(script, { tries: { count: 1 } });

    expect(rig.notices[0]).toBe(
      'Measuring the end of "Hé Beni" through the robot\'s microphone, with no trial gain, in 1 try. ' +
        'Press Enter to start a try, and say "Hé Beni" once, then stay silent; ' +
        'Space cuts the try under way; Ctrl-C stops.',
    );
  });

  it('fails, with its reason, when the voice detector cannot tell, and resumes the wake-up', async () => {
    const rig = new Rig();
    rig.voice.override = (index) =>
      index === 3
        ? Promise.resolve({ ok: false, error: 'the voice detector failed: the model broke' })
        : undefined;
    new Script().try('s' + QUESTION_SILENCE).play(rig);

    const result = await rig.run({ tries: { count: 1 } });

    expect(result).toEqual({
      ok: false,
      error: 'Measuring stopped: the voice detector failed: the model broke.',
    });
    expect(rig.lines).toEqual([]);
    expect(rig.events.at(-1)).toBe('resume');
    expect(rig.operator.isOver).toBe(true);
  });

  it('fails, with its reason, when the wake word detector cannot tell', async () => {
    const rig = new Rig();
    rig.wakeWord.override = (index) =>
      index === 10
        ? Promise.resolve({ ok: false, error: 'the wake word detector failed: the model broke' })
        : undefined;
    new Script().try('s' + QUESTION_SILENCE).play(rig);

    const result = await rig.run({ tries: { count: 1 } });

    expect(result).toEqual({
      ok: false,
      error: 'Measuring stopped: the wake word detector failed: the model broke.',
    });
    expect(rig.events.at(-1)).toBe('resume');
  });

  it('fails when the microphone is lost, and resumes the wake-up', async () => {
    const rig = new Rig();
    rig.afterEachLine = () => undefined;
    new Script().key('enter').quiet(20).play(rig);
    const running = rig.run({ tries: { count: 1 } });
    await new Promise<void>((resolve) => setTimeout(resolve, 50));

    rig.microphone.lose('the robot disconnected');
    const result = await running;

    expect(result).toEqual({
      ok: false,
      error: 'Measuring stopped: the microphone stopped (the robot disconnected).',
    });
    expect(rig.events.at(-1)).toBe('resume');
  });

  it('says that the microphone does not start, and reads no key', async () => {
    const rig = new Rig();
    rig.microphone.failure = { onStart: 2, error: 'ffmpeg is missing' };

    const result = await rig.run({ tries: { count: 1 } });

    expect(result).toEqual({
      ok: false,
      error: 'The microphone did not start: ffmpeg is missing.',
    });
    expect(rig.operator.isOver).toBe(true);
    expect(rig.events.at(-1)).toBe('resume');
  });
});
