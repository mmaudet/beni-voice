import { describe, expect, it } from 'vitest';

import type { RangeCondition } from './range-condition.ts';
import { frameOf, QUESTION_SILENCE, reasonOf, Rig, ScriptedAudio } from './test-rig.ts';

// The measurement of the range of "Hé Beni", driven through the measuring session's ports, as the
// measurement of the end of the phrase is: the audio is the clock, so each frame of a script is 32
// ms, and the operator's keys come between the frames, each where the audio is when it is pressed.
// The levels are worked out by hand, from frames whose samples are all the same: one of 100 has a
// level of 20 log10(100 / 32768) = -50.3 dBFS, and one of 4096, which is 32768 / 8, has
// 20 log10(1 / 8) = -18.1 dBFS. Each power of 2 is 6.02 dB over the one under it.

const ONE_METER_SEATED: RangeCondition = { distanceM: 1, posture: 'seated' };
const ONE_METER_STANDING: RangeCondition = { distanceM: 1, posture: 'standing' };
const THREE_METERS_SEATED: RangeCondition = { distanceM: 3, posture: 'seated' };
const THREE_METERS_STANDING: RangeCondition = { distanceM: 3, posture: 'standing' };
const LABEL = 'range at 1 m, robot seated  output robot  microphone robot  gain 0 dB';

/** The room's silence that opens a try, 2 s, which is 63 frames. */
const ROOM_SILENCE_FRAMES = 63;

/** Frames that are enough for a try to give up on a wake-up, which it does after 5 s, or 157. */
const TIME_TO_GIVE_UP = 157;

/** "Hé Beni", in 10 frames of voice, the last of which wakes Beni. */
const PHRASE = 'sssssssssW';

/** What a frame of a try's listening is: how loud, what the voice detector reads, what the wake word reads. */
interface Sound {
  readonly amplitude: number;
  readonly probability: number;
  readonly score: number;
}

/** What a try's frames are made of: the amplitude of the room's noise and of a voice, and the wake score. */
interface TryOptions {
  /** The amplitude of the room, which is the noise: 100 by default, which is -50.3 dBFS. */
  readonly room?: number;
  /** The amplitude of a voice: 4096 by default, which is -18.1 dBFS. */
  readonly voice?: number;
  /** The score at which the wake word detector wakes Beni: 0.78 by default. */
  readonly wake?: number;
  /** Sounds of their own, by the character that writes each, which take the place of the others. */
  readonly sounds?: Readonly<Record<string, Sound>>;
}

/**
 * The frames of a try's listening, written one character for each. `.` is the room, and the voice
 * detector reads a voice as speech at 0.90 for `s`, 0.97 for `S` and 0.95 for `T`. The wake word
 * detector reads 0 in all of them but three: `W` is a voice that wakes Beni, `w` is the room after
 * the voice, which wakes Beni too, and `n` is a voice that comes short of waking Beni, at 0.31.
 */
function soundsOf({
  room = 100,
  voice = 4096,
  wake = 0.78,
  sounds = {},
}: TryOptions): Record<string, Sound> {
  return {
    '.': { amplitude: room, probability: 0, score: 0 },
    s: { amplitude: voice, probability: 0.9, score: 0 },
    S: { amplitude: voice, probability: 0.97, score: 0 },
    T: { amplitude: voice, probability: 0.95, score: 0 },
    W: { amplitude: voice, probability: 0.9, score: wake },
    w: { amplitude: room, probability: 0, score: wake },
    n: { amplitude: voice, probability: 0.9, score: 0.31 },
    ...sounds,
  };
}

/**
 * What the microphone hears, the operator does, and the detectors read, which a try at a time is
 * added to. The wake word detector reads one score for each frame. The voice detector starts a
 * stretch of its own at the start of each try's listening, and another at its wake-up, which reads
 * the frames after the wake frame.
 */
class Script extends ScriptedAudio {
  /** Frames of the room, as it is between the tries. */
  quiet(count: number, amplitude = 100): this {
    for (let index = 0; index < count; index += 1) {
      this.#frame(amplitude, 0);
    }
    return this;
  }

  /** A frame at which the wake word detector wakes Beni, in a room that nobody is saying a phrase in. */
  wakeUp(amplitude = 100): this {
    this.#frame(amplitude, 0.78);
    return this;
  }

  /**
   * The operator starts a try: the room is silent for 2 s, and then the frames of the listening
   * come, one for each character of the pattern.
   */
  try(listening: string, options: TryOptions = {}): this {
    return this.key('enter').quiet(ROOM_SILENCE_FRAMES, options.room).listen(listening, options);
  }

  /**
   * The frames of a try's listening, one for each character of the pattern, which the voice
   * detector starts to read as the first begins, and afresh as the frame after the wake frame does.
   */
  listen(listening: string, options: TryOptions = {}): this {
    const legend = soundsOf(options);
    const sounds = Array.from(listening, (character) => {
      const sound = legend[character];
      if (sound === undefined) {
        throw new Error(`no sound is written "${character}"`);
      }
      return sound;
    });
    for (const sound of sounds) {
      this.#frame(sound.amplitude, sound.score);
    }
    this.stretches.push(sounds.map((sound) => sound.probability));
    const wakeFrame = sounds.findIndex((sound) => sound.score >= 0.5);
    if (wakeFrame >= 0) {
      this.stretches.push(sounds.slice(wakeFrame + 1).map((sound) => sound.probability));
    }
    return this;
  }

  #frame(amplitude: number, score: number): void {
    this.audio.push(frameOf(amplitude));
    this.scores.push(score);
  }
}

/** A run of the French session at the conditions, in which the operator does what the script says. */
async function runScript(
  script: Script,
  tries: Parameters<Rig['run']>[0] = {},
  rig = new Rig('robot'),
): Promise<Rig> {
  script.play(rig);
  await rig.run({
    ...tries,
    tries: { measurement: 'range', conditions: [ONE_METER_SEATED], count: 1, ...tries.tries },
  });
  return rig;
}

/** The line of a try, as it is printed. */
function tryLine(text: string): string {
  return `${LABEL}  ${text}`;
}

describe('the figures of a try that woke Beni', () => {
  it('are the noise of the room, the level of the voice, its highest probability and score, and the gap', async () => {
    // The voice says "Hé Beni" in 10 frames, the last of which wakes Beni, then the room is silent
    // for 12 frames, 384 ms, and the voice says the rest in 26, and 0.8 s of silence ends it.
    const script = new Script().try(
      PHRASE + '.'.repeat(12) + 'sS' + 's'.repeat(24) + QUESTION_SILENCE,
    );

    const rig = await runScript(script);

    expect(rig.lines).toEqual([
      tryLine(
        'try 1  woke  noise -50.3 dBFS  rms -18.1 dBFS  peak -18.1 dBFS  voice 0.97  wake 0.78  gap 384 ms',
      ),
      tryLine(
        'wake-ups 1 of 1  noise median -50.3 dBFS  maximum -50.3 dBFS  ' +
          'rms median -18.1 dBFS  maximum -18.1 dBFS  peak median -18.1 dBFS  maximum -18.1 dBFS  ' +
          'voice median 0.97  maximum 0.97  wake median 0.78  maximum 0.78  ' +
          'gap median 384 ms  maximum 384 ms',
      ),
    ]);
  });

  it('has a noise that is the level of the 2 s of the room before the sentence is asked for, and of no other frame', async () => {
    // Frames of the room that the operator's key leaves behind are not in it, and nor is what comes
    // after: the voice, and the room between the words.
    const script = new Script()
      .quiet(5, 20_000)
      .try(PHRASE + '.'.repeat(12) + 'sss' + QUESTION_SILENCE, { room: 100 });

    const rig = await runScript(script);

    expect(rig.lines[0]).toContain('noise -50.3 dBFS');
  });

  it('asks for the sentence once the 2 s of silence are over, which are 63 frames', async () => {
    const script = new Script().quiet(10).try(PHRASE + '.'.repeat(12) + 'sss' + QUESTION_SILENCE);

    const rig = await runScript(script);

    // The notices come as Enter is pressed, and as the 63rd frame of silence is heard.
    expect(rig.notices.slice(-2)).toEqual([
      "Try 1 of 1: stay silent for 2 s, which is the room's noise.",
      'Try 1 of 1: say "Hé Beni, quelle heure est-il ?" now, then stay silent.',
    ]);
    expect(rig.framesAtNotices.slice(-2)).toEqual([10, 10 + ROOM_SILENCE_FRAMES]);
  });

  it('has a voice level that is that of the frames heard as speech, from the phrase to the end of the question', async () => {
    // 2 frames of voice at 1000, then 2 at 3000, which the voice detector hears as speech, and a
    // click of 20000 that it does not: the rms of the speech is sqrt((2 * 1000^2 + 2 * 3000^2) / 4)
    // = 2236, which is -23.3 dBFS, and its peak is 3000, which is -20.8 dBFS. The click is silence
    // to the voice detector, so it is in the gap, with the 10 frames of the room: 11 frames, 352 ms.
    const sounds = {
      a: { amplitude: 1000, probability: 0.9, score: 0 },
      b: { amplitude: 3000, probability: 0.9, score: 0 },
      W: { amplitude: 1000, probability: 0.9, score: 0.78 },
      '!': { amplitude: 20_000, probability: 0.2, score: 0 },
    };
    const script = new Script().try('aW' + '.'.repeat(10) + '!' + 'bb' + QUESTION_SILENCE, {
      sounds,
    });

    const rig = await runScript(script);

    expect(rig.lines[0]).toBe(
      tryLine(
        'try 1  woke  noise -50.3 dBFS  rms -23.3 dBFS  peak -20.8 dBFS  voice 0.90  wake 0.78  gap 352 ms',
      ),
    );
  });

  it('has the level of minus infinity where the voice detector heard no speech', async () => {
    const script = new Script().try('w' + '.'.repeat(70));

    const rig = await runScript(script);

    expect(rig.lines[0]).toBe(
      tryLine(
        'try 1  woke  noise -50.3 dBFS  rms -inf dBFS  peak -inf dBFS  voice 0.00  wake 0.78  gap none',
      ),
    );
  });

  it('follows the question to the end for the level, 0.8 s of silence after it, and no further', async () => {
    // A loud voice of 20000 (-4.3 dBFS) comes back after the 25 frames of silence that end the
    // question: the try is over by then, and it is not in the level. One that comes back after
    // 24 frames is, as the silence has not ended the question.
    const loud = { b: { amplitude: 20_000, probability: 0.9, score: 0 } };
    const after = await runScript(
      new Script().try(PHRASE + '.'.repeat(12) + 'sss' + QUESTION_SILENCE + 'bbb', {
        sounds: loud,
      }),
    );
    const before = await runScript(
      new Script().try(
        PHRASE + '.'.repeat(12) + 'sss' + '.'.repeat(24) + 'bbb' + QUESTION_SILENCE,
        {
          sounds: loud,
        },
      ),
    );

    expect(after.lines[0]).toContain('rms -18.1 dBFS  peak -18.1 dBFS');
    expect(before.lines[0]).toContain('peak -4.3 dBFS');
  });
});

describe('the voice detectors of a try', () => {
  it('start with the sentence being asked for, and afresh with the frame after the wake-up', async () => {
    const script = new Script().try(PHRASE + '.'.repeat(12) + 'sss' + QUESTION_SILENCE);

    const rig = await runScript(script);

    // The audio is the key, the 63 frames of the room, then the 10 frames of the phrase, whose last
    // is the wake frame, the 12 of the room and the 3 and 25 of the end of the question.
    const listening = script.audio.slice(1 + ROOM_SILENCE_FRAMES);
    expect(rig.voice.started).toBe(2);
    expect(rig.voice.seenByStretch[0]).toHaveLength(10 + 12 + 3 + 25);
    expect(rig.voice.seenByStretch[0]?.[0]).toBe(listening[0]);
    expect(rig.voice.seenByStretch[1]).toHaveLength(12 + 3 + 25);
    expect(rig.voice.seenByStretch[1]?.[0]).toBe(listening[10]);
  });

  it('never read the frames of the room, which the wake word detector reads alone', async () => {
    const script = new Script().try(PHRASE + '.'.repeat(12) + 'sss' + QUESTION_SILENCE);

    const rig = await runScript(script);

    expect(rig.wakeWord.started).toBe(1);
    expect(rig.wakeWord.seen).toHaveLength(ROOM_SILENCE_FRAMES + 10 + 12 + 3 + 25);
    expect(rig.voice.seen).toHaveLength(10 + 12 + 3 + 25 + 12 + 3 + 25);
  });
});

describe('the gap of a try', () => {
  /**
   * What a try prints as its gap, and how many frames after the wake frame it listened to, for what
   * the voice does from the wake frame on: where it ended, when it did not use up the frames.
   */
  async function tryAfterTheWakeUp(
    afterTheWakeUp: string,
    phrase = PHRASE,
  ): Promise<{ gap: string; frames: number }> {
    const rig = await runScript(new Script().try(phrase + afterTheWakeUp));
    const gap = /gap (\d+ ms|none)$/.exec(rig.lines[0] ?? '');
    return {
      gap: gap?.[1] ?? `no gap in "${rig.lines[0] ?? ''}"`,
      frames: rig.voice.seenByStretch[1]?.length ?? 0,
    };
  }

  /** What a try prints as its gap, for what the voice does from the wake frame on. */
  async function gapAfterTheWakeUp(afterTheWakeUp: string, phrase = PHRASE): Promise<string> {
    return (await tryAfterTheWakeUp(afterTheWakeUp, phrase)).gap;
  }

  it('is the silence between a first stretch of voice after the wake-up and the next, 12 frames being 384 ms', async () => {
    // The end of "Beni" goes on for 3 frames after the wake frame, then the room is silent for 12,
    // and the rest of the sentence comes.
    expect(
      await gapAfterTheWakeUp('sss' + '.'.repeat(12) + 's'.repeat(26) + QUESTION_SILENCE),
    ).toBe('384 ms');
  });

  it('is the silence from the wake frame when the voice had stopped by it, as it often has', async () => {
    // The wake frame is a frame of the room, after the 10 of "Hé Beni": 14 frames of silence, 448 ms.
    expect(
      await gapAfterTheWakeUp('.'.repeat(14) + 's'.repeat(26) + QUESTION_SILENCE, 'ssssssssssw'),
    ).toBe('448 ms');
  });

  it('is 0 ms for a voice that does not stop, which is the question, and the try ends 5 s after the wake frame', async () => {
    const rig = await runScript(new Script().try(PHRASE + 's'.repeat(300)));

    expect(rig.lines[0]).toMatch(/gap 0 ms$/);
    expect(rig.lines).toHaveLength(2);
    // The try listens for 5 s after the wake frame, which are 157 frames.
    expect(rig.voice.seenByStretch[1]).toHaveLength(157);
  });

  it('is none for a first stretch that no second follows within 2 s, which is 63 frames, and the try ends there', async () => {
    // The first stretch is 3 frames, within the 0.5 s of a tail, and the 63rd frame of silence ends
    // the try: the voice detector reads 3 + 63 frames, and no further.
    expect(await tryAfterTheWakeUp('sss' + '.'.repeat(80))).toEqual({ gap: 'none', frames: 66 });
  });

  it('is 0 ms for a sentence in one breath, which has no pause, and the try ends 0.8 s after the voice stops', async () => {
    // 40 frames of voice, 1280 ms, which is more than the 0.5 s of a tail, then the 25 frames of
    // silence that end a question, 0.8 s: the voice detector reads 40 + 25 frames, and no further.
    expect(await tryAfterTheWakeUp('s'.repeat(40) + '.'.repeat(80))).toEqual({
      gap: '0 ms',
      frames: 65,
    });
  });

  it('is a pause up to a first stretch of 15 frames, 480 ms, and 0 ms from 16 frames, 512 ms, which is the question', async () => {
    // 0.5 s is 15.6 frames of 32 ms: 15 frames are a tail that a pause of 12 frames, 384 ms,
    // follows, and 16 frames are more than a tail, whatever follows them.
    const rest = '.'.repeat(12) + 's'.repeat(26) + QUESTION_SILENCE;

    expect(await gapAfterTheWakeUp('s'.repeat(15) + rest)).toBe('384 ms');
    expect(await gapAfterTheWakeUp('s'.repeat(16) + rest)).toBe('0 ms');
  });

  it('is 0 ms for a question that follows at once a phrase that had stopped by the wake frame', async () => {
    // The wake frame is a frame of the room, and the question comes right after it: its 40 frames
    // are the first stretch, 1280 ms, which is more than the 0.5 s of a tail, and no second one.
    expect(await tryAfterTheWakeUp('s'.repeat(40) + '.'.repeat(80), 'ssssssssssw')).toEqual({
      gap: '0 ms',
      frames: 65,
    });
  });

  it.each([
    { after: 'within the 25 frames that end a question', silence: 10, frames: 20 + 10 + 5 + 25 },
    { after: 'after the 25 frames that end a question', silence: 40, frames: 20 + 25 },
  ])(
    'is 0 ms for a sentence in one breath that a sound follows $after, which is no second stretch',
    async ({ silence, frames }) => {
      // A first stretch of 20 frames, 640 ms, which is more than the 0.5 s of a tail, then the
      // room for 10 or 40 frames, and a sound of 5 frames. To a first stretch of a tail's length,
      // the sound would be the rest of the sentence, and the gap 320 ms or 1280 ms. Here it goes on
      // with the question when it comes within the 25 frames of silence that end it, which then end
      // the try 25 frames after it, and when it comes after them, the try is over and has not read it.
      expect(
        await tryAfterTheWakeUp('s'.repeat(20) + '.'.repeat(silence) + 'sssss' + '.'.repeat(80)),
      ).toEqual({ gap: '0 ms', frames });
    },
  );

  it('counts a gap of 0 ms in the median and the maximum of the tries, and leaves none out of them', async () => {
    // A sentence in one breath, 0 ms, a pause of 12 frames, 384 ms, and a first stretch of a tail
    // that no second follows, none: the median of 0 and 384 is 192 ms, and the maximum is 384 ms.
    const script = new Script()
      .try(PHRASE + 's'.repeat(20) + '.'.repeat(80))
      .try(PHRASE + '.'.repeat(12) + 's'.repeat(26) + QUESTION_SILENCE)
      .try(PHRASE + 'sss' + '.'.repeat(63));

    const rig = await runScript(script, { tries: { count: 3 } });

    expect(rig.lines.slice(0, 3).map((line) => /gap (\d+ ms|none)$/.exec(line)?.[1])).toEqual([
      '0 ms',
      '384 ms',
      'none',
    ]);
    expect(rig.lines[3]).toMatch(/ {2}gap median 192 ms {2}maximum 384 ms$/);
  });

  it('is a number up to 62 frames of silence, 1984 ms, and none from 63, 2016 ms', async () => {
    expect(
      await gapAfterTheWakeUp('sss' + '.'.repeat(62) + 's'.repeat(20) + QUESTION_SILENCE),
    ).toBe('1984 ms');
    expect(
      await gapAfterTheWakeUp('sss' + '.'.repeat(63) + 's'.repeat(20) + QUESTION_SILENCE),
    ).toBe('none');
  });

  it('is one frame, 32 ms, for a voice that comes back at once', async () => {
    expect(await gapAfterTheWakeUp('.' + 's'.repeat(20) + QUESTION_SILENCE)).toBe('32 ms');
  });

  it('is the first pause when the question has another, which the question does not end at', async () => {
    // 5 frames of silence, 10 of voice, 10 of silence, which are fewer than the 25 that end a
    // question, and 10 of voice: the gap is the first 5 frames, 160 ms.
    expect(
      await gapAfterTheWakeUp(
        '.'.repeat(5) + 's'.repeat(10) + '.'.repeat(10) + 's'.repeat(10) + QUESTION_SILENCE,
      ),
    ).toBe('160 ms');
  });

  it('is the gap of the sentence in the session language', async () => {
    const rig = await runScript(
      new Script().try(PHRASE + '.'.repeat(12) + 'sss' + QUESTION_SILENCE),
      { tries: { language: 'en' } },
    );

    expect(rig.lines[0]).toContain('gap 384 ms');
    expect(rig.notices.at(-1)).toBe(
      'Try 1 of 1: say "Hey, Beni, what time is it?" now, then stay silent.',
    );
  });
});

describe('a try with no wake-up', () => {
  const SUMMARY_OF_NONE =
    'wake-ups 0 of 1  noise median none  maximum none  rms median none  maximum none  ' +
    'peak median none  maximum none  voice median none  maximum none  wake median none  ' +
    'maximum none  gap median none  maximum none';

  it('is listed with what it read, after 5 s, and is not counted among the wake-ups', async () => {
    // A voice that scores 0.31 at the wake word detector, which wakes Beni at 0.5: 5 frames of the
    // room, 3 of voice, then the room until the 157th frame, 5 s.
    const script = new Script().try('.....' + 'nnn' + '.'.repeat(149));

    const rig = await runScript(script);

    expect(rig.lines).toEqual([
      tryLine(
        'try 1  no wake-up  noise -50.3 dBFS  rms -18.1 dBFS  peak -18.1 dBFS  voice 0.90  wake 0.31  gap none',
      ),
      tryLine(SUMMARY_OF_NONE),
    ]);
    // The voice detector heard the frames of the listening, and none started afresh.
    expect(rig.voice.started).toBe(1);
    expect(rig.voice.seenByStretch[0]).toHaveLength(TIME_TO_GIVE_UP);
  });

  it('is a wake-up if it comes at the 157th frame, and none if it comes after it', async () => {
    const lateButInTime = await runScript(
      new Script().try('.'.repeat(TIME_TO_GIVE_UP - 1) + 'W' + '.'.repeat(70)),
    );
    const tooLate = await runScript(
      new Script().try('.'.repeat(TIME_TO_GIVE_UP) + 'W' + '.'.repeat(70)),
    );

    expect(lateButInTime.lines[0]).toContain('  woke  ');
    expect(tooLate.lines[0]).toContain('  no wake-up  ');
  });

  it('is cut at its figure of a score under 0.5, that a score of 0.499 reads as 0.49', async () => {
    const sounds = { n: { amplitude: 4096, probability: 0.9, score: 0.499 } };
    const script = new Script().try('nnn' + '.'.repeat(TIME_TO_GIVE_UP - 3), { sounds });

    const rig = await runScript(script);

    expect(rig.lines[0]).toContain('  wake 0.49  ');
  });
});

describe('the tries of a run', () => {
  /** One try of the run: how loud the room and the voice are, how it wakes Beni, and its pause. */
  interface PlannedTry {
    readonly room: number;
    readonly voice: number;
    readonly wake: number;
    /** The loudest probability of the phrase: `s` is 0.90, `T` 0.95 and `S` 0.97. */
    readonly probability: 's' | 'T' | 'S';
    /** The frames of silence before the rest of the sentence; null for a sentence with no rest. */
    readonly pause: number | null;
  }

  const WOKE: readonly PlannedTry[] = [
    { room: 64, voice: 512, wake: 0.6, probability: 's', pause: 12 },
    { room: 128, voice: 1024, wake: 0.7, probability: 'S', pause: 20 },
    { room: 256, voice: 2048, wake: 0.8, probability: 'T', pause: 8 },
    { room: 512, voice: 4096, wake: 0.9, probability: 'S', pause: 30 },
    // The fifth try wakes nobody, and is told apart below.
    { room: 1024, voice: 512, wake: 0.55, probability: 's', pause: 16 },
    { room: 2048, voice: 1024, wake: 0.65, probability: 'T', pause: 12 },
    { room: 64, voice: 2048, wake: 0.75, probability: 'S', pause: 24 },
    { room: 128, voice: 4096, wake: 0.85, probability: 's', pause: null },
    { room: 256, voice: 8192, wake: 0.95, probability: 'T', pause: 10 },
  ];

  /** The nine tries that wake Beni, with the one that does not between the fourth and the fifth. */
  function ranOfTen(): Promise<Rig> {
    const script = new Script();
    WOKE.forEach((planned, index) => {
      if (index === 4) {
        // A try that wakes nobody, as loud as can be, whose figures are listed and counted nowhere.
        script.try('.....' + 'nnn' + '.'.repeat(149), { room: 16_384, voice: 16_384 });
      }
      const phrase = `${planned.probability}ssssssssW`;
      const rest =
        planned.pause === null
          ? '.'.repeat(70)
          : '.'.repeat(planned.pause) + 's'.repeat(20) + QUESTION_SILENCE;
      script.try(phrase + rest, planned);
    });
    return runScript(script, { tries: { count: 10 } });
  }

  it('are listed one by one with their figures, and one of them with no wake-up', async () => {
    const rig = await ranOfTen();

    // The levels are worked out from the powers of 2: 64 is -54.2 dBFS, 128 -48.2, 256 -42.1, 512
    // -36.1, 1024 -30.1, 2048 -24.1, 4096 -18.1, 8192 -12.0 and 16384 -6.0.
    expect(rig.lines.slice(0, 10)).toEqual([
      tryLine(
        'try  1  woke  noise -54.2 dBFS  rms -36.1 dBFS  peak -36.1 dBFS  voice 0.90  wake 0.60  gap 384 ms',
      ),
      tryLine(
        'try  2  woke  noise -48.2 dBFS  rms -30.1 dBFS  peak -30.1 dBFS  voice 0.97  wake 0.70  gap 640 ms',
      ),
      tryLine(
        'try  3  woke  noise -42.1 dBFS  rms -24.1 dBFS  peak -24.1 dBFS  voice 0.95  wake 0.80  gap 256 ms',
      ),
      tryLine(
        'try  4  woke  noise -36.1 dBFS  rms -18.1 dBFS  peak -18.1 dBFS  voice 0.97  wake 0.90  gap 960 ms',
      ),
      tryLine(
        'try  5  no wake-up  noise -6.0 dBFS  rms -6.0 dBFS  peak -6.0 dBFS  voice 0.90  wake 0.31  gap none',
      ),
      tryLine(
        'try  6  woke  noise -30.1 dBFS  rms -36.1 dBFS  peak -36.1 dBFS  voice 0.90  wake 0.55  gap 512 ms',
      ),
      tryLine(
        'try  7  woke  noise -24.1 dBFS  rms -30.1 dBFS  peak -30.1 dBFS  voice 0.95  wake 0.65  gap 384 ms',
      ),
      tryLine(
        'try  8  woke  noise -54.2 dBFS  rms -24.1 dBFS  peak -24.1 dBFS  voice 0.97  wake 0.75  gap 768 ms',
      ),
      tryLine(
        'try  9  woke  noise -48.2 dBFS  rms -18.1 dBFS  peak -18.1 dBFS  voice 0.90  wake 0.85  gap none',
      ),
      tryLine(
        'try 10  woke  noise -42.1 dBFS  rms -12.0 dBFS  peak -12.0 dBFS  voice 0.95  wake 0.95  gap 320 ms',
      ),
    ]);
  });

  it('are summed up by the wake-ups out of ten, and the median and maximum of each figure over them', async () => {
    const rig = await ranOfTen();

    // Over the nine tries that woke Beni: the noise is, from the lowest, 64 64 128 128 256 256 512
    // 1024 2048, whose median is 256 (-42.1 dBFS) and maximum 2048 (-24.1); the voice, 512 512 1024
    // 1024 2048 2048 4096 4096 8192, whose median is 2048 (-24.1) and maximum 8192 (-12.0); the
    // probability, 0.90 three times, 0.95 three times and 0.97 three times, whose median is 0.95;
    // the score, 0.55 0.60 0.65 0.70 0.75 0.80 0.85 0.90 0.95, whose median is 0.75; and the gap,
    // which eight of them gave, 256 320 384 384 512 640 768 960, whose median is the mean of 384 and
    // 512, 448 ms. The fifth try, which woke nobody and was louder than any, is in none of them.
    expect(rig.lines).toHaveLength(11);
    expect(rig.lines[10]).toBe(
      tryLine(
        'wake-ups 9 of 10  noise median -42.1 dBFS  maximum -24.1 dBFS  ' +
          'rms median -24.1 dBFS  maximum -12.0 dBFS  peak median -24.1 dBFS  maximum -12.0 dBFS  ' +
          'voice median 0.95  maximum 0.97  wake median 0.75  maximum 0.95  ' +
          'gap median 448 ms  maximum 960 ms',
      ),
    );
  });

  it('start each with 2 s of the room, which the try before leaves nothing in', async () => {
    const rig = await ranOfTen();

    const asked = rig.notices.filter((notice) => notice.includes('now, then stay silent'));
    expect(asked).toHaveLength(10);
    expect(rig.notices.filter((notice) => notice.includes('stay silent for 2 s'))).toHaveLength(10);
  });
});

describe("the room's silence at the start of a try", () => {
  it('starts over when Beni wakes in it, as the noise is that of the room and not of a phrase', async () => {
    // The operator speaks too early: 30 frames of a loud voice, 5000 (-16.3 dBFS), and Beni wakes at
    // the 31st. The 2 s start over from there, and the noise is the 63 frames of the room after it.
    const script = new Script()
      .key('enter')
      .quiet(30, 5000)
      .wakeUp(5000)
      .quiet(ROOM_SILENCE_FRAMES)
      .listen(PHRASE + '.'.repeat(12) + 'sss' + QUESTION_SILENCE);

    const rig = await runScript(script);

    expect(rig.lines[0]).toContain('noise -50.3 dBFS');
    expect(rig.notices.slice(-3)).toEqual([
      "Try 1 of 1: stay silent for 2 s, which is the room's noise.",
      "Try 1 of 1: Beni woke in the room's silence, which starts over: stay silent for 2 s.",
      'Try 1 of 1: say "Hé Beni, quelle heure est-il ?" now, then stay silent.',
    ]);
    expect(rig.framesAtNotices.slice(-3)).toEqual([0, 31, 31 + ROOM_SILENCE_FRAMES]);
  });

  it.each([
    { debounceMs: 1000, frames: 63, told: '2 s' },
    { debounceMs: 2000, frames: 63, told: '2 s' },
    { debounceMs: 3000, frames: 94, told: '3 s' },
  ])(
    "lasts 2 s, or as long as the wake word detector's debounce if that is longer: $told for $debounceMs ms",
    async ({ debounceMs, frames, told }) => {
      // The sentence is asked for after the frames of silence that the debounce needs, and the noise
      // is the level of those frames alone.
      const rig = new Rig('robot');
      rig.wakeWord.debounceMs = debounceMs;
      const script = new Script()
        .key('enter')
        .quiet(frames)
        .listen(PHRASE + '.'.repeat(12) + 'sss' + QUESTION_SILENCE);

      await runScript(script, {}, rig);

      expect(rig.lines[0]).toContain('noise -50.3 dBFS');
      expect(rig.notices.slice(-2)).toEqual([
        `Try 1 of 1: stay silent for ${told}, which is the room's noise.`,
        'Try 1 of 1: say "Hé Beni, quelle heure est-il ?" now, then stay silent.',
      ]);
      expect(rig.framesAtNotices.slice(-2)).toEqual([0, frames]);
    },
  );
});

describe('the conditions of a run', () => {
  /** A try that wakes Beni, with a voice of the amplitude, whose pause is 12 frames. */
  const SENTENCE = PHRASE + '.'.repeat(12) + 'sss' + QUESTION_SILENCE;

  it('are measured one after the other, each with its tries, its summary and its condition in every line', async () => {
    const script = new Script().try(SENTENCE).try(SENTENCE).try(SENTENCE).try(SENTENCE);

    const rig = await runScript(script, {
      tries: { count: 2, conditions: [ONE_METER_SEATED, THREE_METERS_STANDING] },
    });

    expect(rig.lines.map((line) => line.slice(0, line.indexOf('  output')))).toEqual([
      'range at 1 m, robot seated',
      'range at 1 m, robot seated',
      'range at 1 m, robot seated',
      'range at 3 m, robot standing',
      'range at 3 m, robot standing',
      'range at 3 m, robot standing',
    ]);
    expect(rig.lines.map((line) => /(try +\d+|wake-ups \d+ of \d+)/.exec(line)?.[0])).toEqual([
      'try 1',
      'try 2',
      'wake-ups 2 of 2',
      'try 1',
      'try 2',
      'wake-ups 2 of 2',
    ]);
  });

  it('are told to the operator as the run begins, and each as the one before is summed up', async () => {
    const script = new Script().try(SENTENCE).try(SENTENCE);

    const rig = await runScript(script, {
      tries: { count: 1, conditions: [ONE_METER_SEATED, ONE_METER_STANDING] },
    });

    expect(rig.notices.slice(0, 3)).toEqual([
      'Measuring the range of "Hé Beni" through the robot\'s microphone, with no trial gain, ' +
        'in 1 try at each of 2 conditions: 1 m, robot seated; 1 m, robot standing. ' +
        'Press Enter to start a try, and say "Hé Beni, quelle heure est-il ?" once, then stay ' +
        'silent; Space cuts the try under way; Ctrl-C stops.',
      'The command moves nothing and reads no posture: you place the robot, seated or standing, ' +
        'and yourself, 1 m or 3 m from it, as each condition says.',
      'Condition 1 of 2: 1 m, robot seated. Place the robot and yourself as it says, then press ' +
        'Enter to start its first try.',
    ]);
    // The next condition is told once the summary of the one before is printed, and before its try.
    const sequence = rig.events.filter((event) => event === 'notice' || event === 'line');
    expect(sequence).toEqual([
      ...['notice', 'notice', 'notice', 'notice', 'notice'], // the opening, then the first try
      ...['line', 'line'], // the first condition
      ...['notice', 'notice', 'notice'], // the next condition, then the second try
      ...['line', 'line', 'line'], // the second condition, then the largest gain
    ]);
    expect(rig.notices[5]).toBe(
      'Condition 2 of 2: 1 m, robot standing. Place the robot and yourself as it says, then press ' +
        'Enter to start its first try.',
    );
  });

  it('say that the run holds no largest gain when it holds only one of the 1 m conditions', async () => {
    const script = new Script().try(SENTENCE).try(SENTENCE);

    const rig = await runScript(script, {
      tries: { count: 1, conditions: [ONE_METER_SEATED, THREE_METERS_SEATED] },
    });

    expect(rig.notices).toContain(
      'No largest gain is printed: it comes after both 1 m conditions, and this run holds only one of them.',
    );
    expect(rig.lines.some((line) => line.includes('largest gain'))).toBe(false);
  });

  it('say that the run holds no largest gain when it holds none of the 1 m conditions', async () => {
    const script = new Script().try(SENTENCE);

    const rig = await runScript(script, { tries: { count: 1, conditions: [THREE_METERS_SEATED] } });

    expect(rig.notices).toContain(
      'No largest gain is printed: it comes after both 1 m conditions, and this run holds neither.',
    );
  });

  it('say nothing of the largest gain when the run holds both of the 1 m conditions', async () => {
    const script = new Script().try(SENTENCE).try(SENTENCE);

    const rig = await runScript(script, {
      tries: { count: 1, conditions: [ONE_METER_SEATED, ONE_METER_STANDING] },
    });

    expect(rig.notices.some((notice) => notice.includes('No largest gain'))).toBe(false);
  });
});

describe('the highest voice peak and the largest gain', () => {
  const SENTENCE = PHRASE + '.'.repeat(12) + 'sss' + QUESTION_SILENCE;
  const LINE =
    'range at 1 m, robot seated and standing  output robot  microphone robot  gain 0 dB  ';

  it('are printed once both 1 m conditions are done, from the highest of their peaks', async () => {
    // The seated peak is 4096 (-18.1 dBFS) and the standing 8000 (-12.2 dBFS). 12 dB brings the
    // 8000 to 8000 * 3.981 = 31849, which is under 32768, and 13 dB to 35735, which is over.
    const script = new Script().try(SENTENCE, { voice: 4096 }).try(SENTENCE, { voice: 8000 });

    const rig = await runScript(script, {
      tries: { count: 1, conditions: [ONE_METER_SEATED, ONE_METER_STANDING] },
    });

    expect(rig.lines).toHaveLength(5);
    expect(rig.lines[4]).toBe(`${LINE}highest peak -12.2 dBFS  largest gain 12 dB`);
  });

  it('come from the 1 m conditions whichever the order of the run, and from no other', async () => {
    // A 3 m condition with a peak of 16384 (-6.0 dBFS), which would leave 5 dB, is not in it; the
    // 1 m peaks are 2048 (-24.1 dBFS) and 4096 (-18.1 dBFS): 4096 at 18 dB is 4096 * 7.943 =
    // 32535, under 32768, and at 19 dB 36508, over.
    const script = new Script()
      .try(SENTENCE, { voice: 16_384 })
      .try(SENTENCE, { voice: 2048 })
      .try(SENTENCE, { voice: 4096 });

    const rig = await runScript(script, {
      tries: {
        count: 1,
        conditions: [THREE_METERS_SEATED, ONE_METER_STANDING, ONE_METER_SEATED],
      },
    });

    expect(rig.lines.at(-1)).toBe(`${LINE}highest peak -18.1 dBFS  largest gain 18 dB`);
  });

  it('are those of the tries that woke Beni, as the maxima of the summaries are', async () => {
    // The seated condition has a try with no wake-up, as loud as can be (16384, -6.0 dBFS), which
    // the summary does not count, and so does not the gain: the highest peak is the standing 8000.
    const script = new Script()
      .try('.....' + 'nnn' + '.'.repeat(149), { voice: 16_384 })
      .try(SENTENCE, { voice: 4096 })
      .try(SENTENCE, { voice: 8000 })
      .try(SENTENCE, { voice: 2048 });

    const rig = await runScript(script, {
      tries: { count: 2, conditions: [ONE_METER_SEATED, ONE_METER_STANDING] },
    });

    expect(rig.lines.at(-1)).toBe(`${LINE}highest peak -12.2 dBFS  largest gain 12 dB`);
  });

  it('are worked out from the peak as the line prints it, to a tenth of a dB, so that the line can be checked by hand', async () => {
    // 16384 is -6.02 dBFS, which the line prints as -6.0. A peak on a whole number of dB leaves the
    // one below, 5 dB, as the README says; the gain of the unrounded peak, 6 dB, would read as
    // clipping next to a peak of -6.0.
    const script = new Script().try(SENTENCE, { voice: 16_384 }).try(SENTENCE, { voice: 1024 });

    const rig = await runScript(script, {
      tries: { count: 1, conditions: [ONE_METER_SEATED, ONE_METER_STANDING] },
    });

    expect(rig.lines.at(-1)).toBe(`${LINE}highest peak -6.0 dBFS  largest gain 5 dB`);
  });

  it('are none when no try woke Beni at 1 m', async () => {
    const script = new Script().try('.'.repeat(TIME_TO_GIVE_UP)).try('.'.repeat(TIME_TO_GIVE_UP));

    const rig = await runScript(script, {
      tries: { count: 1, conditions: [ONE_METER_SEATED, ONE_METER_STANDING] },
    });

    expect(rig.lines.at(-1)).toBe(`${LINE}highest peak none  largest gain none`);
  });

  it('are 0 dB for a voice that reaches full scale, which no gain keeps under it', async () => {
    const script = new Script().try(SENTENCE, { voice: 32_767 }).try(SENTENCE, { voice: 100 });

    const rig = await runScript(script, {
      tries: { count: 1, conditions: [ONE_METER_SEATED, ONE_METER_STANDING] },
    });

    expect(rig.lines.at(-1)).toBe(`${LINE}highest peak -0.0 dBFS  largest gain 0 dB`);
  });

  it('are those of the audio after the trial gain, which the label says, as the figures of the tries are', async () => {
    // 4096 at 6 dB is 8173, which is -12.1 dBFS, and 12 dB more brings it to 8173 * 3.981 = 32537,
    // under full scale, where 13 dB would give 36511: with the trial gain, the largest gain is what
    // may still be added to it.
    const script = new Script().try(SENTENCE, { voice: 4096 }).try(SENTENCE, { voice: 1024 });

    const rig = await runScript(script, {
      gainDb: 6,
      tries: { count: 1, conditions: [ONE_METER_SEATED, ONE_METER_STANDING] },
    });

    expect(rig.lines.at(-1)).toBe(
      'range at 1 m, robot seated and standing  output robot  microphone robot  gain 6 dB  ' +
        'highest peak -12.1 dBFS  largest gain 12 dB',
    );
  });

  it('are not printed when the run stops before both 1 m conditions are done', async () => {
    const rig = new Rig();
    rig.afterEachLine = (lines) => {
      if (lines.length === 2) {
        rig.operator.quit();
      }
    };
    new Script().try(SENTENCE).try(SENTENCE).play(rig);

    const result = await rig.run({
      tries: {
        measurement: 'range',
        count: 1,
        conditions: [ONE_METER_SEATED, ONE_METER_STANDING],
      },
    });

    expect(result).toEqual({ ok: true });
    expect(rig.lines).toHaveLength(2);
  });
});

describe('the range through the Mac microphone', () => {
  it('is refused, with the reason, before anything is touched', async () => {
    const rig = new Rig('mac');

    const result = await rig.run({
      microphone: 'mac',
      tries: { measurement: 'range', conditions: [ONE_METER_SEATED] },
    });

    expect(reasonOf(result)).toBe(
      "The range is measured through the robot's microphone only: the distances and the postures " +
        "that it is run at are the robot's, and so is the gain that it leads to, which the Mac's " +
        "microphone would say nothing of. Beni listens through the Mac's microphone now. Set " +
        'BENI_OUTPUT=robot, and leave BENI_INPUT unset or robot.',
    );
    expect(rig.events).toEqual([]);
    expect(rig.microphone.starts).toBe(0);
    expect(rig.operator.reads).toBe(0);
  });

  it("is refused with the robot's output too when its input is the Mac's, and the robot is left alone", async () => {
    const rig = new Rig('robot');

    const result = await rig.run({
      microphone: 'mac',
      tries: { measurement: 'range', conditions: [ONE_METER_SEATED] },
    });

    expect(result.ok).toBe(false);
    expect(rig.events).toEqual([]);
  });

  it('is not refused for the other measurements, which the Mac measures', async () => {
    // The run is stopped before it starts, which ends it as soon as it is let past the refusals.
    const rig = new Rig('mac');
    rig.stop.abort();

    const result = await rig.run({ microphone: 'mac', tries: { measurement: 'phrase-end' } });

    expect(result).toEqual({ ok: true });
  });
});

describe('the keys, the pause of the robot and the detectors, in the range', () => {
  const SENTENCE = PHRASE + '.'.repeat(12) + 'sss' + QUESTION_SILENCE;

  it("pause the robot's own wake-up before the first try, and resume it once the run is done", async () => {
    const rig = await runScript(new Script().try(SENTENCE));

    expect(rig.events.filter((event) => event !== 'notice' && event !== 'line')).toEqual([
      'microphone starts',
      'microphone stops',
      'pause',
      'microphone starts',
      'microphone is discarded',
      'resume',
    ]);
  });

  it('cut a try that Space cuts, which is listed and does not use up a try', async () => {
    const script = new Script().key('enter').quiet(20).key('space').try(SENTENCE);

    const rig = await runScript(script);

    expect(rig.lines).toHaveLength(3);
    expect(rig.lines[0]).toBe(tryLine('try 1  cut'));
    expect(rig.lines[1]).toContain('try 1  woke');
    expect(rig.lines[2]).toContain('wake-ups 1 of 1');
  });

  it('fail, with the reason, when the voice detector cannot tell, as the sentence is listened to', async () => {
    const rig = new Rig();
    rig.voice.override = (index, stretch) =>
      stretch === 0 && index === 3
        ? Promise.resolve({ ok: false, error: 'the voice detector failed: the model broke' })
        : undefined;
    new Script().try(SENTENCE).play(rig);

    const result = await rig.run({
      tries: { measurement: 'range', conditions: [ONE_METER_SEATED], count: 1 },
    });

    expect(result).toEqual({
      ok: false,
      error: 'Measuring stopped: the voice detector failed: the model broke.',
    });
    expect(rig.lines).toEqual([]);
    expect(rig.events.at(-1)).toBe('resume');
  });

  it('fail, with the reason, when the voice detector cannot tell after the wake-up', async () => {
    const rig = new Rig();
    rig.voice.override = (index, stretch) =>
      stretch === 1 && index === 2
        ? Promise.resolve({ ok: false, error: 'the voice detector failed: the model broke' })
        : undefined;
    new Script().try(SENTENCE).play(rig);

    const result = await rig.run({
      tries: { measurement: 'range', conditions: [ONE_METER_SEATED], count: 1 },
    });

    expect(result).toEqual({
      ok: false,
      error: 'Measuring stopped: the voice detector failed: the model broke.',
    });
    expect(rig.events.at(-1)).toBe('resume');
  });

  it('fail, with the reason, when the wake word detector cannot tell', async () => {
    const rig = new Rig();
    rig.wakeWord.override = (index) =>
      index === 80
        ? Promise.resolve({ ok: false, error: 'the wake word detector failed: the model broke' })
        : undefined;
    new Script().try(SENTENCE).play(rig);

    const result = await rig.run({
      tries: { measurement: 'range', conditions: [ONE_METER_SEATED], count: 1 },
    });

    expect(result).toEqual({
      ok: false,
      error: 'Measuring stopped: the wake word detector failed: the model broke.',
    });
    expect(rig.events.at(-1)).toBe('resume');
  });

  it("hand the wake word detector a score for each frame, and read the highest of a try, which is not the wake frame's", async () => {
    const script = new Script().try(PHRASE + '.'.repeat(12) + 'sss' + QUESTION_SILENCE, {
      wake: 0.62,
    });
    const rig = new Rig();
    script.play(rig);
    // The wake frame, the last of the phrase, scores 0.62. A frame before it scores 0.40, which
    // wakes nobody, and the frame after it 0.90, which is higher than the wake frame's: the highest
    // score of the try is that 0.90, from the frames that come after the wake-up as well.
    const wakeFrame = ROOM_SILENCE_FRAMES + PHRASE.length - 1;
    rig.wakeWord.scores = rig.wakeWord.scores.map((score, index) => {
      if (index === wakeFrame - 3) {
        return 0.4;
      }
      return index === wakeFrame + 1 ? 0.9 : score;
    });

    await rig.run({ tries: { measurement: 'range', conditions: [ONE_METER_SEATED], count: 1 } });

    expect(rig.lines[0]).toContain('  wake 0.90  ');
  });
});
