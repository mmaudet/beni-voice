import { describe, expect, it } from 'vitest';

import type { AudioFrame } from '../audio/frames.ts';
import type { CueSaid } from './cue.ts';
import { type CueSounding, frameOf, reads, Rig } from './test-rig.ts';
import type { TryKey } from './tries.ts';

// The measurement of the echo of Beni's listening cue, driven through the measuring session's
// ports, as the end of "Hé Beni" is: the audio is the clock, so each frame of a script is 32 ms,
// the operator's keys come between the frames, each where the audio is when it is pressed, and so
// do the cue's beginning to sound and its being said, which the scripted output does where the
// script says it.

const LABEL = 'echo of the listening cue  output robot  microphone robot  gain 0 dB';

/** The silence that ends a question, 0.8 s, which is 25 frames. */
const QUESTION_SILENCE = '.'.repeat(25);

/** Frames that are enough for a try to give up on an echo, which it does 5 s after the cue, or 157. */
const TIME_TO_GIVE_UP = 160;

/**
 * What the microphone hears, the operator does, the output says and the voice detector reads. A try
 * is what the operator starts with Enter: the voice detector starts a stretch of its own for it, and
 * reads the frames after the key in it, one character for each frame: s for a frame that it hears as
 * speech, and any other for one that it hears as silence. Each frame holds a sample of its own, the
 * number of the frame from 1, so that a test can tell which frames a detector was given.
 */
class Script {
  readonly audio: (AudioFrame | TryKey | CueSounding | CueSaid)[] = [];
  readonly frames: AudioFrame[] = [];
  readonly stretches: number[][] = [];

  /**
   * The operator starts a try: Beni is asked for its cue, which begins to sound at once, and the
   * voice detector starts afresh.
   */
  enter(): this {
    return this.enterBeforeTheCueSounds().sounding();
  }

  /** The operator starts a try, and the cue does not sound yet: what comes is the room's. */
  enterBeforeTheCueSounds(): this {
    this.audio.push('enter');
    this.stretches.push([]);
    return this;
  }

  /** The cue begins to sound. */
  sounding(): this {
    this.audio.push({ sounding: true });
    return this;
  }

  space(): this {
    this.audio.push('space');
    return this;
  }

  /** Frames of the room, one for each character of the pattern. */
  room(pattern: string): this {
    const frames = Array.from(pattern, (_, index) => frameOf(this.frames.length + index + 1));
    this.frames.push(...frames);
    this.audio.push(...frames);
    this.stretches.at(-1)?.push(...reads(pattern));
    return this;
  }

  /** The cue is said, to its end, with the take that the output read. */
  said(takeMs: number | null = 100): this {
    this.audio.push({ ok: true, takeMs });
    return this;
  }

  /** The cue is not said, for the reason that the output gives. */
  notSaid(error: string): this {
    this.audio.push({ ok: false, error });
    return this;
  }

  /**
   * A try, from its Enter to the silence that ends it: the frames before the cue is said, the
   * frames after, which the silence follows.
   */
  try(beforeSaid: string, afterSaid: string, takeMs?: number | null): this {
    return this.enter()
      .room(beforeSaid)
      .said(takeMs)
      .room(afterSaid + QUESTION_SILENCE);
  }

  play(rig: Rig): void {
    rig.microphone.audio = this.audio;
    rig.voice.stretches = this.stretches;
  }
}

/** A run of the French session in which the operator does what the script says. */
async function runScript(
  script: Script,
  tries: Parameters<Rig['run']>[0] = {},
  rig = new Rig('robot'),
): Promise<Rig> {
  script.play(rig);
  await rig.run({ ...tries, tries: { measurement: 'cue-echo', count: 1, ...tries.tries } });
  return rig;
}

/** The line of a try, or of the summary, as it is printed. */
function line(text: string): string {
  return `${LABEL}  ${text}`;
}

describe('the echo of a try, which is how long the cue keeps coming back after it is said', () => {
  it.each([
    {
      speech: 'ssss',
      afterwards: 'sss',
      ms: 96,
      what: 'goes on for 3 frames after the cue is said',
    },
    { speech: 'ssss', afterwards: '', ms: 0, what: 'ends as the cue is said' },
    { speech: 'sss....', afterwards: '', ms: -128, what: 'ended 4 frames before the cue was said' },
    { speech: '..', afterwards: 'ss', ms: 64, what: 'begins only after the cue is said' },
  ])('is $ms ms when the speech $what', async ({ speech, afterwards, ms }) => {
    const script = new Script().try(speech, afterwards);

    const rig = await runScript(script);

    expect(rig.lines).toEqual([
      line(`try 1  echo ${String(ms)} ms  take 100 ms`),
      line(
        `echoes 1 of 1  echo median ${String(ms)} ms  maximum ${String(ms)} ms  take median 100 ms  maximum 100 ms`,
      ),
    ]);
  });

  it('is counted from the frame at which the cue is said, in the order of the audio', async () => {
    // The cue is said after the 6th frame, whichever the speech does: the figure is the distance
    // from there to the 9th, the last frame that the voice detector hears as speech.
    const script = new Script().try('..ssss', 'sss');

    const rig = await runScript(script);

    expect(rig.lines[0]).toBe(line('try 1  echo 96 ms  take 100 ms'));
  });

  it('is counted from the request to the frames that come after it, with none of those before', async () => {
    const script = new Script()
      .enter()
      .said(40)
      .room('ss' + QUESTION_SILENCE);

    const rig = await runScript(script);

    // The cue is said before any frame came: the figure is the 2 frames of speech after it.
    expect(rig.lines[0]).toBe(line('try 1  echo 64 ms  take 40 ms'));
  });

  it('waits for the speech however long it takes to begin, as the 0.8 s of silence are counted after it', async () => {
    // 40 frames of the room's silence, 1.28 s, before the speech: the stretch does not end on them.
    const script = new Script().try('.'.repeat(40) + 'sss', 'ss');

    const rig = await runScript(script);

    expect(rig.lines[0]).toBe(line('try 1  echo 64 ms  take 100 ms'));
  });

  it('goes on with a speech that resumes before 0.8 s of silence, which the figure then reaches', async () => {
    // 3 frames of speech before the cue, then 24 of silence, 1 short of 0.8 s, and 2 of speech.
    const script = new Script().try('sss', '.'.repeat(24) + 'ss');

    const rig = await runScript(script);

    expect(rig.lines[0]).toBe(line('try 1  echo 832 ms  take 100 ms'));
  });

  it('stops at the last speech before 0.8 s of silence, and not at speech that comes after it', async () => {
    // The 200 ms chirp of the simulator, every 3 s, is one such speech: it is not the cue's echo.
    const script = new Script()
      .enter()
      .room('sss')
      .said()
      .room(QUESTION_SILENCE + 'sssssss');

    const rig = await runScript(script);

    expect(rig.lines[0]).toBe(line('try 1  echo 0 ms  take 100 ms'));
  });

  it('ends at the silence that the question settings give', async () => {
    // 10 frames of silence, 320 ms, end a question here, so the figure is not told by 0.8 s alone:
    // the 2 frames of speech after 9 frames of silence extend it, and not those after 10.
    const script = new Script()
      .enter()
      .room('sss')
      .said()
      .room('.'.repeat(9) + 'ss' + '.'.repeat(10) + 'ssss');

    const rig = await runScript(script, { tries: { questionSilenceMs: 320 } });

    expect(rig.lines[0]).toBe(line('try 1  echo 352 ms  take 100 ms'));
  });

  it('is negative as far as the speech ended before the cue was said, however long before', async () => {
    // The speech ended 0.8 s and more before the cue is said, and the figure waits for it: it ends
    // at the first frame that follows, 30 frames after the last of speech.
    const script = new Script().try('sss' + '.'.repeat(30), '.');

    const rig = await runScript(script);

    expect(rig.lines[0]).toBe(line('try 1  echo -960 ms  take 100 ms'));
  });

  it('is not told by a sound that comes before the cue sounds, however long the silence after it', async () => {
    // A cough, then 0.8 s of silence, before the cue begins to sound: the silence that ends the try
    // counts from the speech that comes after, which is the cue's echo, 2 frames past its saying.
    const script = new Script()
      .enterBeforeTheCueSounds()
      .room('ss' + QUESTION_SILENCE)
      .sounding()
      .room('sss')
      .said()
      .room('ss' + QUESTION_SILENCE);

    const rig = await runScript(script);

    expect(rig.lines[0]).toBe(line('try 1  echo 64 ms  take 100 ms'));
  });

  it('starts the voice detector afresh for each try, with the frames after its Enter', async () => {
    const script = new Script().try('s', 'ss').try('ss', 's');

    const rig = await runScript(script, { tries: { count: 2 } });

    expect(rig.voice.started).toBe(2);
    expect(rig.voice.seenByStretch.map((frames) => frames.length)).toEqual([
      1 + 2 + 25,
      2 + 1 + 25,
    ]);
    expect(rig.voice.seenByStretch[0]?.[0]).toBe(script.frames[0]);
    expect(rig.voice.seenByStretch[1]?.[0]).toBe(script.frames[28]);
  });
});

describe('the tries that hear no echo', () => {
  it('lists a try with no echo once 5 s have passed since the cue was said, and not before', async () => {
    // Speech at the 151st frame after the cue, 4.8 s, still counts; at the 161st it does not.
    const early = new Script()
      .enter()
      .room('.....')
      .said()
      .room('.'.repeat(150) + 's' + QUESTION_SILENCE);
    const late = new Script()
      .enter()
      .room('.....')
      .said()
      .room('.'.repeat(TIME_TO_GIVE_UP) + 's');

    const inTime = await runScript(early);
    const tooLate = await runScript(late, {}, new Rig('robot'));

    expect(inTime.lines[0]).toBe(line('try 1  echo 4832 ms  take 100 ms'));
    expect(tooLate.lines).toEqual([
      line('try 1  no echo'),
      line('echoes 0 of 1  echo median none  maximum none  take median none  maximum none'),
    ]);
  });

  it('lists a try with no echo when only a sound that came before the cue sounds was heard', async () => {
    // The speech of the room is over before the cue begins to sound, and nothing is heard after it.
    const script = new Script()
      .enterBeforeTheCueSounds()
      .room('sssss')
      .sounding()
      .room('...')
      .said()
      .room('.'.repeat(TIME_TO_GIVE_UP));

    const rig = await runScript(script);

    expect(rig.lines[0]).toBe(line('try 1  no echo'));
  });

  it('counts the 5 s from the cue being said, and not from the request, which the take and the saying come first', async () => {
    const script = new Script()
      .enter()
      .room('.'.repeat(300))
      .said()
      .room('.'.repeat(100) + 'ss' + QUESTION_SILENCE);

    const rig = await runScript(script);

    expect(rig.lines[0]).toBe(line('try 1  echo 3264 ms  take 100 ms'));
  });
});

describe('the tries of a run, and what they sum up to', () => {
  it('lists each try with its echo and its take, and sums them up with the echoes and the median and the maximum of each', async () => {
    // Echoes of 64 192 0 -32 ms, which in order are -32 0 64 192: the median is the mean of 0 and
    // 64, 32 ms, and the maximum 192 ms. Takes of 96 160 128 64 ms, in order 64 96 128 160: the
    // median is 112 ms and the maximum 160 ms.
    const script = new Script()
      .try('ssss', 'ss', 96)
      .try('sss', 'ssssss', 160)
      .try('ss', '', 128)
      .try('sss.', '', 64);

    const rig = await runScript(script, { tries: { count: 4 } });

    expect(rig.lines).toEqual([
      line('try 1  echo 64 ms  take 96 ms'),
      line('try 2  echo 192 ms  take 160 ms'),
      line('try 3  echo 0 ms  take 128 ms'),
      line('try 4  echo -32 ms  take 64 ms'),
      line('echoes 4 of 4  echo median 32 ms  maximum 192 ms  take median 112 ms  maximum 160 ms'),
    ]);
  });

  it('sums up the echoes out of the tries made, one of which heard none', async () => {
    const script = new Script()
      .try('ss', 's', 100)
      .enter()
      .room('.')
      .said()
      .room('.'.repeat(TIME_TO_GIVE_UP));

    const rig = await runScript(script, { tries: { count: 2 } });

    expect(rig.lines).toEqual([
      line('try 1  echo 32 ms  take 100 ms'),
      line('try 2  no echo'),
      line('echoes 1 of 2  echo median 32 ms  maximum 32 ms  take median 100 ms  maximum 100 ms'),
    ]);
  });

  it('lists a try that is cut, and does not count it, and silences the cue that it said', async () => {
    const script = new Script().enter().room('..').space().try('s', 's');

    const rig = await runScript(script);

    expect(rig.cue.cuts).toBe(1);
    expect(rig.cue.says).toBe(2);
    expect(rig.lines).toEqual([
      line('try 1  cut'),
      line('try 1  echo 32 ms  take 100 ms'),
      line('echoes 1 of 1  echo median 32 ms  maximum 32 ms  take median 100 ms  maximum 100 ms'),
    ]);
  });

  it('does not take what a cut try said late for what the next try says', async () => {
    // The first cue is silenced as the try is cut, and says so: the next try is the one that is said.
    const script = new Script().enter().room('s').space().try('ss', '', 52);

    const rig = await runScript(script);

    expect(rig.lines[1]).toBe(line('try 1  echo 0 ms  take 52 ms'));
  });
});

describe('the cue, which each try asks the output for, and the operator is told of', () => {
  it('asks for the cue once for each try, when Enter starts it, and tells the operator to stay silent', async () => {
    const script = new Script().try('ss', 's').try('s', 's');

    const rig = await runScript(script, { tries: { count: 2 } });

    expect(rig.cue.says).toBe(2);
    expect(rig.notices.slice(1)).toEqual([
      'Try 1 of 2: Beni says its cue now: stay silent.',
      'Try 2 of 2: Beni says its cue now: stay silent.',
    ]);
  });

  it('tells the operator what is measured and which keys drive it, apart from the lines', async () => {
    const script = new Script().try('s', 's');

    const rig = await runScript(script);

    expect(rig.notices[0]).toBe(
      "Measuring the echo of the listening cue through the robot's microphone, with no trial gain, in 1 try. " +
        'Press Enter to start a try, and stay silent while Beni says its cue; ' +
        'Space cuts the try under way; Ctrl-C stops.',
    );
  });

  it('asks for no cue before the operator presses Enter', async () => {
    const rig = new Rig();
    new Script().room('.....').play(rig);

    const running = rig.run({ tries: { measurement: 'cue-echo', count: 1 } });
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    rig.stop.abort();
    await running;

    expect(rig.cue.says).toBe(0);
  });

  it('gives no take, and says why once, where the output has none, as the Mac has none', async () => {
    const rig = new Rig('mac');
    rig.cue.noTakeBecause = 'the Mac has no speaker to hand over';
    const script = new Script().try('ss', 's', null);

    await runScript(script, { microphone: 'mac' }, rig);

    expect(rig.notices).toEqual([
      "Measuring the echo of the listening cue through the Mac's microphone, with no trial gain, in 1 try. " +
        'Press Enter to start a try, and stay silent while Beni says its cue; ' +
        'Space cuts the try under way; Ctrl-C stops.',
      'No take is printed: the Mac has no speaker to hand over.',
      'Try 1 of 1: Beni says its cue now: stay silent.',
    ]);
    expect(rig.lines).toEqual([
      'echo of the listening cue  output mac  microphone mac  gain 0 dB  try 1  echo 32 ms',
      'echo of the listening cue  output mac  microphone mac  gain 0 dB  echoes 1 of 1  echo median 32 ms  maximum 32 ms',
    ]);
  });

  it('fails, with why, when the cue cannot be said, and resumes the robot as it does for any failure', async () => {
    const script = new Script()
      .enter()
      .room('ss')
      .notSaid('Another cockpit tab is talking')
      .room('.');

    const rig = new Rig();
    script.play(rig);
    const result = await rig.run({ tries: { measurement: 'cue-echo', count: 1 } });

    expect(result).toEqual({
      ok: false,
      error:
        'Measuring stopped: the listening cue could not be said: Another cockpit tab is talking.',
    });
    expect(rig.lines).toEqual([]);
    expect(rig.events.at(-1)).toBe('resume');
    expect(rig.operator.isOver).toBe(true);
  });

  it('fails when the robot says the cue and reads no take, which only a bug can give', async () => {
    const script = new Script().enter().room('ss').said(null).room('.');

    const rig = new Rig();
    script.play(rig);
    const result = await rig.run({ tries: { measurement: 'cue-echo', count: 1 } });

    expect(result).toEqual({
      ok: false,
      error: 'Measuring stopped: the output said the cue and gave no take.',
    });
  });

  it('fails when the output says the cue and never told that it sounds, which only a bug can give', async () => {
    const script = new Script().enterBeforeTheCueSounds().room('ss').said().room('.');

    const rig = new Rig();
    script.play(rig);
    const result = await rig.run({ tries: { measurement: 'cue-echo', count: 1 } });

    expect(result).toEqual({
      ok: false,
      error: 'Measuring stopped: the output said the cue and did not tell when it began to sound.',
    });
  });
});

describe("the robot's own wake-up, the microphone and the detectors, in tries of the cue", () => {
  it('pauses the wake-up before the first try, and resumes it once the run is done', async () => {
    const script = new Script().try('s', 's');

    const rig = await runScript(script);

    expect(rig.events).toEqual([
      'microphone starts',
      'microphone stops',
      'pause',
      'microphone starts',
      'notice',
      'notice',
      'cue says',
      'line',
      'line',
      'microphone is discarded',
      'resume',
    ]);
  });

  it('resumes the wake-up when the operator stops the run, even while the cue is being said', async () => {
    const rig = new Rig();
    new Script().enter().room('.....').play(rig);
    const running = rig.run({ tries: { measurement: 'cue-echo', count: 2 } });
    await new Promise<void>((resolve) => setTimeout(resolve, 50));

    rig.stop.abort();
    const result = await running;

    expect(result).toEqual({ ok: true });
    expect(rig.lines).toEqual([]);
    expect(rig.events.at(-1)).toBe('resume');
    expect(rig.events.at(-2)).toBe('microphone is discarded');
    expect(rig.operator.isOver).toBe(true);
  });

  it('fails, with its reason, when the voice detector cannot tell, and resumes the wake-up', async () => {
    const rig = new Rig();
    rig.voice.override = (index) =>
      index === 2
        ? Promise.resolve({ ok: false, error: 'the voice detector failed: the model broke' })
        : undefined;
    new Script().try('sss', 's').play(rig);

    const result = await rig.run({ tries: { measurement: 'cue-echo', count: 1 } });

    expect(result).toEqual({
      ok: false,
      error: 'Measuring stopped: the voice detector failed: the model broke.',
    });
    expect(rig.lines).toEqual([]);
    expect(rig.events.at(-1)).toBe('resume');
  });

  it('applies the trial gain to the frames that the voice detector reads, and says it in the label', async () => {
    const rig = new Rig();
    rig.microphone.audio = [
      'enter',
      { sounding: true },
      ...Array.from({ length: 2 }, () => frameOf(1000)),
      { ok: true, takeMs: 100 },
      ...Array.from({ length: 26 }, () => frameOf(1000)),
    ];
    rig.voice.stretches = [reads(`ss${QUESTION_SILENCE}`)];

    await rig.run({ gainDb: 20, tries: { measurement: 'cue-echo', count: 1 } });

    // 1000 at 20 dB is 10000.
    expect(rig.voice.seenByStretch[0]?.[0]?.[0]).toBe(10_000);
    expect(rig.lines[0]).toBe(
      'echo of the listening cue  output robot  microphone robot  gain 20 dB  try 1  echo 0 ms  take 100 ms',
    );
  });
});
