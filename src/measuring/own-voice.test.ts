import { describe, expect, it } from 'vitest';

import type { AudioFrame } from '../audio/frames.ts';
import type { AnswerSaid } from './answers.ts';
import {
  ECHO_DELAY_MS,
  makeNoise,
  makeScenario,
  type Scenario,
  SMEARED_ECHO,
  toBytes,
} from './echo-scenario.ts';
import type { OwnVoiceCondition } from './own-voice-condition.ts';
import {
  type AnswerEnded,
  type AnswerSent,
  frameOf,
  reasonOf,
  Rig,
  ScriptedAudio,
} from './test-rig.ts';

// The measurement of the wake word over Beni's own voice, driven through the measuring session's
// ports, as the others are: the audio is the clock, so each frame of a script is 32 ms, the
// operator's keys come between the frames, each where the audio is when it is pressed, and so do the
// frames that Beni's answer sends to the robot and its end, which the scripted output does where the
// script says it. A try asks for its answer after a second of silence, 32 frames, and its first
// frame goes to the robot two frames later, the 34th. The levels are worked out by hand, from frames
// whose samples are all the same: one of 100 has a level of 20 log10(100 / 32768) = -50.3 dBFS, one
// of 50 has -56.3 dBFS, and each power of 2 is 6.02 dB over the one under it.

const NOBODY: OwnVoiceCondition = { kind: 'nobody' };
const ONE_METER: OwnVoiceCondition = { kind: 'phrase', distanceM: 1 };
const THREE_METERS: OwnVoiceCondition = { kind: 'phrase', distanceM: 3 };
const LABEL = 'own voice, nobody speaking  output robot  microphone robot  gain 0 dB';
const LABEL_ONE_METER = 'own voice, "Hé Beni" at 1 m  output robot  microphone robot  gain 0 dB';
const LABEL_THREE_METERS = 'own voice, "Hé Beni" at 3 m  output robot  microphone robot  gain 0 dB';
const SERIES = "wake word over Beni's own voice  output robot  microphone robot  gain 0 dB";

/** The frame at which the first frame of a try's answer goes to the robot, as the test scripts it. */
const FIRST_SENT_FRAME = 34;
/** The frames from the answer's end to the end of a try's listening, a second, and the second's end. */
const AFTER_THE_ANSWER = 32 + 32;

/** What a try is made of: where its answer is sent, the room's and the answer's levels, and the scores. */
interface TryOptions {
  /** The amplitude of the room before the answer, which is the silence: 50 by default. */
  readonly room?: number;
  /** The amplitude of the microphone from the answer's first frame: 100 by default. */
  readonly answer?: number;
  /** How many frames of 20 ms the answer sends: 100 by default, which is 2 s. */
  readonly sentFrames?: number;
  /** The wake score of the frames of the try that the test names, by their number from the try's first. */
  readonly scores?: Readonly<Record<number, number>>;
  /** The frames that Enter is pressed before, which mark the end of a phrase, by the try's frame count. */
  readonly marks?: readonly number[];
  /** How the answer ends: said to its end by default. */
  readonly ended?: AnswerSaid;
}

class Script extends ScriptedAudio<AnswerSent | AnswerEnded> {
  /** How many frames the script holds, which is the index of the next frame's score. */
  #frames = 0;

  /** A try whose microphone is flat: the room's silence, then a constant level while the answer goes. */
  flat(options: TryOptions = {}): this {
    const { room = 50, answer = 100, sentFrames = 100 } = options;
    const noise = makeNoise(sentFrames * 960, 7);
    const sent = Array.from({ length: sentFrames }, (_, index) => ({
      frame: toBytes(noise.slice(index * 960, (index + 1) * 960)),
      heard: FIRST_SENT_FRAME + Math.floor((Math.max(0, index - 4) * 20) / 32),
    }));
    const endedAt = (sent.at(-1)?.heard ?? 0) + 4;
    const microphone = Array.from({ length: endedAt + AFTER_THE_ANSWER }, (_, frame) =>
      frameOf(frame < FIRST_SENT_FRAME ? room : answer),
    );
    return this.#try(microphone, sent, endedAt, options);
  }

  /** A try whose microphone hears the answer back, from the scenario that the test builds. */
  scenario(scenario: Scenario, options: TryOptions = {}): this {
    const endedAt = (scenario.sent.at(-1)?.heard ?? 0) + 4;
    const microphone = scenario.microphone.slice(0, endedAt + AFTER_THE_ANSWER);
    return this.#try(microphone, scenario.sent, endedAt, options);
  }

  #try(
    microphone: readonly AudioFrame[],
    sent: readonly { readonly frame: Uint8Array; readonly heard: number }[],
    endedAt: number,
    { scores = {}, marks = [], ended = { ok: true } }: TryOptions,
  ): this {
    this.key('enter');
    for (const [frame, samples] of microphone.entries()) {
      for (const mark of marks) {
        if (mark === frame) {
          this.key('enter');
        }
      }
      for (const { frame: bytes, heard } of sent) {
        if (heard === frame) {
          this.audio.push({ sent: bytes });
        }
      }
      if (frame === endedAt) {
        this.audio.push({ answerEnded: ended });
      }
      this.audio.push(samples);
      this.scores[this.#frames] = scores[frame] ?? 0;
      this.#frames += 1;
    }
    return this;
  }
}

async function runScript(
  script: Script,
  tries: {
    count?: number;
    conditions?: readonly OwnVoiceCondition[];
    /** How many answers the set holds, which the output says: 5 by default. */
    answers?: number;
  } = {},
): Promise<Rig> {
  const rig = new Rig();
  rig.answers.count = tries.answers ?? 5;
  script.play(rig);
  await rig.run({
    tries: {
      measurement: 'own-voice',
      count: tries.count ?? 1,
      ownVoiceConditions: tries.conditions ?? [NOBODY],
    },
  });
  return rig;
}

const NO_ECHO_SUMMARY =
  'echoes 0 of 1  delay median none  maximum none  scale median none  maximum none  ' +
  'left median none  maximum none  filtered median none  maximum none  ' +
  'silence median none  maximum none  wake median none  maximum none';

describe("the wake word over Beni's own voice, with nobody speaking", () => {
  it('has Beni say its first answer, and lists each second of it, then the try that heard no echo', async () => {
    // The answer goes from the try's 34th frame, so its second 1 is the frames 34 to 65 and its
    // second 2 the frames 66 to 96. The wake word scores 0.12 in the frame 40, in the first, and
    // 0.45 in the frame 70, in the second. The microphone is as flat as the room was, at twice the
    // level, so no sound that Beni sent comes back in it: no echo, and all of it is left.
    const script = new Script().flat({ scores: { 40: 0.12, 70: 0.45 } });

    const rig = await runScript(script);

    expect(rig.answers.says).toEqual([0]);
    expect(rig.lines).toEqual([
      `${LABEL}  try 1  second 1  wake 0.12  heard -50.3 dBFS  left -50.3 dBFS  filtered -50.3 dBFS  silence -56.3 dBFS`,
      `${LABEL}  try 1  second 2  wake 0.45  heard -50.3 dBFS  left -50.3 dBFS  filtered -50.3 dBFS  silence -56.3 dBFS`,
      `${LABEL}  try 1  second 3  wake 0.00  heard -50.3 dBFS  left -50.3 dBFS  filtered -50.3 dBFS  silence -56.3 dBFS`,
      `${LABEL}  try 1  second 4  wake 0.00  heard -50.3 dBFS  left -50.3 dBFS  filtered -50.3 dBFS  silence -56.3 dBFS`,
      `${LABEL}  try 1  no echo  delay none  scale none  left -50.3 dBFS  filtered -50.3 dBFS  silence -56.3 dBFS  wake 0.45`,
      `${LABEL}  ${NO_ECHO_SUMMARY}`,
      `${SERIES}  own voice, apart from the seconds that a phrase overlaps  seconds 4 of 4  highest wake 0.45  at or above 0.5: 0  at or above 0.4: 1  at or above 0.3: 1`,
      `${SERIES}  echo  found in 0 of 1 tries  delay median none  spread none  left median -50.3 dBFS  filtered median -50.3 dBFS  silence median -56.3 dBFS`,
    ]);
  });

  it('scores the frames while Beni speaks, and the lead-in is no part of the answer', async () => {
    // A score of 0.9 in the lead-in, which is the room's silence before the answer, is the room's.
    const script = new Script().flat({ scores: { 10: 0.9, 33: 0.8, 34: 0.2 } });

    const rig = await runScript(script);

    // The frame 33 is the last before the answer, and 34 is its first.
    expect(rig.lines[0]).toBe(
      `${LABEL}  try 1  second 1  wake 0.20  heard -50.3 dBFS  left -50.3 dBFS  filtered -50.3 dBFS  silence -56.3 dBFS`,
    );
  });

  it('says what to do as the try begins, and numbers each answer from the first', async () => {
    const script = new Script().flat().flat();

    const rig = await runScript(script, { count: 2 });

    expect(rig.answers.says).toEqual([0, 1]);
    expect(rig.notices).toContain(
      'Try 1 of 2: Beni says one of its long answers in a second: stay silent.',
    );
    expect(rig.notices).toContain(
      'Try 2 of 2: Beni says one of its long answers in a second: stay silent.',
    );
  });

  it('goes round the set of answers, one for each try, and starts again when it has said them all', async () => {
    const script = new Script().flat().flat().flat();

    const rig = await runScript(script, { count: 3, answers: 2 });

    expect(rig.answers.says).toEqual([0, 1, 0]);
  });

  it('sums the answers of all its tries up: the highest score, and the seconds that reach each level', async () => {
    // The first try has 0.12 and 0.45 in its seconds 1 and 2; the second has 0.31 in its third, the
    // frame 104: the answer's frame 70, between 63 and 93. Of the 8 seconds, the highest is 0.45,
    // one reaches 0.4 and two reach 0.3, and none reaches 0.5.
    const script = new Script()
      .flat({ scores: { 40: 0.12, 70: 0.45 } })
      .flat({ scores: { 104: 0.31 } });

    const rig = await runScript(script, { count: 2 });

    expect(rig.lines.slice(-2)).toEqual([
      `${SERIES}  own voice, apart from the seconds that a phrase overlaps  seconds 8 of 8  highest wake 0.45  at or above 0.5: 0  at or above 0.4: 1  at or above 0.3: 2`,
      `${SERIES}  echo  found in 0 of 2 tries  delay median none  spread none  left median -50.3 dBFS  filtered median -50.3 dBFS  silence median -56.3 dBFS`,
    ]);
  });
});

describe("the echo of Beni's own voice in the microphone", () => {
  it('is found at its delay, and what is left is the room, as quiet as it was before the answer', async () => {
    const script = new Script().scenario(
      makeScenario({ firstSentMs: 1100, frames: 100, echo: true }),
    );

    const rig = await runScript(script);

    const tryLine = rig.lines.find((line) => line.includes('  try 1  delay '));
    const [, delay, scale, left, filtered, silence] =
      /try 1 {2}delay (\d+) ms {2}scale ([\d.]+) {2}left (-[\d.]+) dBFS {2}filtered (-[\d.]+) dBFS {2}silence (-[\d.]+) dBFS/u.exec(
        tryLine ?? '',
      ) ?? [];
    // The echo is 360 ms behind, within 3 ms, at half the level, to the hundredth.
    expect(Math.abs(Number(delay) - ECHO_DELAY_MS)).toBeLessThanOrEqual(3);
    expect(Number(scale)).toBeCloseTo(0.5, 2);
    // The room is 18 of rms, -65.2 dBFS, before the answer and under the echo, to a dB: it is what
    // both the single scale and the filter leave, as the echo is one delayed, scaled copy.
    expect(Number(silence)).toBeCloseTo(-65.2, 0);
    expect(Math.abs(Number(left) - Number(silence))).toBeLessThanOrEqual(1);
    expect(Math.abs(Number(filtered) - Number(silence))).toBeLessThanOrEqual(1);
    // And in each second of the answer, not only over the whole try: the echo, 289 of rms, is 24 dB
    // over the room, so a second that kept it would say so. The 2 s of audio that were sent come back
    // from 0.36 s on, so the seconds of the answer hear about 0.64 s of it, the whole second, about
    // 0.36 s of it and none, with the room's 18 of rms under it: 233, 289, 174 and 18 of rms, which
    // are -43.0, -41.1, -45.5 and -65.2 dBFS. The two seconds that hold the echo's start and its end
    // are held to 1.5 dB, as the frames that tell where they fall are 20 and 32 ms long, which is
    // 0.05 s of the echo, 1.2 dB at the end. What is left of each is the room's.
    const seconds = rig.lines.filter((line) => line.includes('  try 1  second '));
    expect(seconds).toHaveLength(4);
    const heard = seconds.map((second) => /heard (-[\d.]+) dBFS/u.exec(second)?.[1]);
    for (const [index, [expected, tolerance]] of [
      [-43.0, 1.5],
      [-41.1, 0.6],
      [-45.5, 1.5],
      [-65.2, 0.6],
    ].entries()) {
      expect(Math.abs(Number(heard[index]) - (expected ?? 0)), seconds[index]).toBeLessThanOrEqual(
        tolerance ?? 0,
      );
    }
    for (const second of seconds) {
      const [, secondLeft, secondFiltered] =
        /left (-[\d.]+) dBFS {2}filtered (-[\d.]+) dBFS/u.exec(second) ?? [];
      expect(Math.abs(Number(secondLeft) - Number(silence))).toBeLessThanOrEqual(1);
      expect(Math.abs(Number(secondFiltered) - Number(silence))).toBeLessThanOrEqual(1);
    }
  });

  it('is not found when the microphone does not hear it, and the level left is the microphone: no echo', async () => {
    const script = new Script().scenario(
      makeScenario({ firstSentMs: 1100, frames: 100, echo: false }),
    );

    const rig = await runScript(script);

    const tryLine = rig.lines.find((line) => line.includes('  try 1  no echo'));
    expect(tryLine).toMatch(
      /try 1 {2}no echo {2}delay none {2}scale none {2}left -[\d.]+ dBFS {2}filtered -[\d.]+ dBFS {2}silence -[\d.]+ dBFS/u,
    );
  });

  it('is told in the summary of the run, in the median and the spread of its delay', async () => {
    const script = new Script()
      .scenario(makeScenario({ firstSentMs: 1100, frames: 100, echo: true }))
      .scenario(makeScenario({ firstSentMs: 1130, frames: 100, echo: true }));

    const rig = await runScript(script, { count: 2 });

    // The two tries send their first frame 30 ms apart, which the frames of the microphone, 32 ms
    // each, do not tell: both echoes are 360 ms behind, within 3 ms, so they are within 6 of each other.
    const [, found, median, spread, left, filtered, silence] =
      /^wake word over Beni's own voice {2}output robot {2}microphone robot {2}gain 0 dB {2}echo {2}found in (\d) of 2 tries {2}delay median (\d+) ms {2}spread (\d+) ms {2}left median (-[\d.]+) dBFS {2}filtered median (-[\d.]+) dBFS {2}silence median (-[\d.]+) dBFS$/u.exec(
        rig.lines.at(-1) ?? '',
      ) ?? [];
    expect(found).toBe('2');
    expect(Math.abs(Number(median) - ECHO_DELAY_MS)).toBeLessThanOrEqual(3);
    expect(Number(spread)).toBeLessThanOrEqual(6);
    // The room is -65.2 dBFS, and what is left of the microphone once the echo is out is as quiet.
    expect(Number(silence)).toBeCloseTo(-65.2, 0);
    expect(Math.abs(Number(left) - Number(silence))).toBeLessThanOrEqual(1);
    expect(Math.abs(Number(filtered) - Number(silence))).toBeLessThanOrEqual(1);
  });

  it('is left to the room alone by the filter where the echo is smeared a few samples, and not by the single scale', async () => {
    // Three copies of the sent audio, 6 samples (0.375 ms) apart, at 0.3, 0.5 and -0.2 of its level:
    // the single delay and scale of the strongest leave the other two, 577 * sqrt(0.09 + 0.04) =
    // 208 of rms, which is -44 dBFS with the room's 18 beside it (-43.9 in all); the filter has the
    // three and leaves the room's 18, -65.2 dBFS, within a dB.
    const script = new Script().scenario(
      makeScenario({ firstSentMs: 1100, frames: 100, echo: true, taps: SMEARED_ECHO }),
    );

    const rig = await runScript(script);

    const tryLine = rig.lines.find((line) => line.includes('  try 1  delay '));
    const [, left, filtered, silence] =
      /left (-[\d.]+) dBFS {2}filtered (-[\d.]+) dBFS {2}silence (-[\d.]+) dBFS/u.exec(
        tryLine ?? '',
      ) ?? [];
    expect(Number(silence)).toBeCloseTo(-65.2, 0);
    expect(Math.abs(Number(filtered) - Number(silence))).toBeLessThanOrEqual(1);
    expect(Number(left) - Number(silence)).toBeGreaterThan(15);
  });
});

describe('the phrase that the presenter says over the answer', () => {
  it('is scored in the second before each Enter, apart from the answer, and marks the seconds that it overlaps', async () => {
    // Enter is pressed with 60 frames heard: the second before it is the frames 28 to 59. A score of
    // 0.8 in the frame 50 is the phrase's. The answer's second 1, which the frames 34 to 65 make,
    // overlaps the phrase, so its 0.8 is not Beni's: the answer's own seconds are the three after,
    // and none scores.
    const script = new Script().flat({ marks: [60], scores: { 50: 0.8 } });

    const rig = await runScript(script, { conditions: [ONE_METER] });

    expect(rig.lines).toEqual([
      `${LABEL_ONE_METER}  try 1  second 1  wake 0.80  heard -50.3 dBFS  left -50.3 dBFS  filtered -50.3 dBFS  silence -56.3 dBFS  phrase 1`,
      `${LABEL_ONE_METER}  try 1  second 2  wake 0.00  heard -50.3 dBFS  left -50.3 dBFS  filtered -50.3 dBFS  silence -56.3 dBFS`,
      `${LABEL_ONE_METER}  try 1  second 3  wake 0.00  heard -50.3 dBFS  left -50.3 dBFS  filtered -50.3 dBFS  silence -56.3 dBFS`,
      `${LABEL_ONE_METER}  try 1  second 4  wake 0.00  heard -50.3 dBFS  left -50.3 dBFS  filtered -50.3 dBFS  silence -56.3 dBFS`,
      `${LABEL_ONE_METER}  try 1  phrase 1  at second 1  wake 0.80`,
      `${LABEL_ONE_METER}  try 1  no echo  delay none  scale none  left -50.3 dBFS  filtered -50.3 dBFS  silence -56.3 dBFS  wake 0.00`,
      `${LABEL_ONE_METER}  ${NO_ECHO_SUMMARY}`,
      `${SERIES}  own voice, apart from the seconds that a phrase overlaps  seconds 3 of 4  highest wake 0.00  at or above 0.5: 0  at or above 0.4: 0  at or above 0.3: 0`,
      `${SERIES}  phrase at 1 m  phrases 1  median wake 0.80  lowest 0.80  highest 0.80  at or above 0.5: 1`,
      `${SERIES}  echo  found in 0 of 1 tries  delay median none  spread none  left median -50.3 dBFS  filtered median -50.3 dBFS  silence median -56.3 dBFS`,
    ]);
  });

  it('is told to the presenter as it is marked, and the try goes on', async () => {
    const script = new Script().flat({ marks: [60] });

    const rig = await runScript(script, { conditions: [ONE_METER] });

    expect(rig.notices).toContain('Try 1 of 1: phrase 1 marked.');
    expect(rig.notices.filter((notice) => notice.includes('is under way'))).toEqual([]);
  });

  it('can be said more than once over one answer, each phrase scored in the second before its Enter', async () => {
    const script = new Script().flat({ marks: [50, 110], scores: { 45: 0.6, 100: 0.3 } });

    const rig = await runScript(script, { conditions: [ONE_METER] });

    expect(rig.lines).toContain(`${LABEL_ONE_METER}  try 1  phrase 1  at second 1  wake 0.60`);
    expect(rig.lines).toContain(`${LABEL_ONE_METER}  try 1  phrase 2  at second 3  wake 0.30`);
  });

  it('is not asked of the presenter when nobody speaks: Enter during the try says that it is under way', async () => {
    const script = new Script().flat({ marks: [60] });

    const rig = await runScript(script);

    expect(rig.notices).toContain('Try 1 of 1 is under way: Space cuts it.');
    // No line names a phrase by its number: neither a phrase's own line nor a second that overlaps one.
    expect(rig.lines.filter((line) => /\sphrase \d/u.test(line))).toEqual([]);
  });
});

describe('the conditions of a run', () => {
  it('are run one after the other, each with its own summary and its own label, and told in the end together', async () => {
    const script = new Script().flat().flat({ marks: [60], scores: { 50: 0.9 } });

    const rig = await runScript(script, { conditions: [NOBODY, ONE_METER] });

    expect(rig.lines.filter((line) => line.includes('echoes 0 of 1'))).toEqual([
      `${LABEL}  ${NO_ECHO_SUMMARY}`,
      `${LABEL_ONE_METER}  ${NO_ECHO_SUMMARY}`,
    ]);
    expect(rig.notices.filter((notice) => notice.startsWith('Condition'))).toEqual([
      'Condition 1 of 2: nobody speaks. Press Enter to start its first try.',
      'Condition 2 of 2: you say "Hé Beni" over each answer, 1 m from the robot. ' +
        'Press Enter to start its first try.',
    ]);
    // The 4 seconds of the first try, and the 3 of the second that its phrase does not overlap.
    expect(rig.lines.slice(-3)).toEqual([
      `${SERIES}  own voice, apart from the seconds that a phrase overlaps  seconds 7 of 8  highest wake 0.00  at or above 0.5: 0  at or above 0.4: 0  at or above 0.3: 0`,
      `${SERIES}  phrase at 1 m  phrases 1  median wake 0.90  lowest 0.90  highest 0.90  at or above 0.5: 1`,
      `${SERIES}  echo  found in 0 of 2 tries  delay median none  spread none  left median -50.3 dBFS  filtered median -50.3 dBFS  silence median -56.3 dBFS`,
    ]);
  });

  it('sum the phrases up for each distance that the presenter names', async () => {
    const script = new Script()
      .flat({ marks: [60], scores: { 50: 0.9 } })
      .flat({ marks: [60], scores: { 50: 0.3 } });

    const rig = await runScript(script, { conditions: [ONE_METER, THREE_METERS] });

    expect(rig.lines).toContain(
      `${SERIES}  phrase at 1 m  phrases 1  median wake 0.90  lowest 0.90  highest 0.90  at or above 0.5: 1`,
    );
    expect(rig.lines).toContain(
      `${SERIES}  phrase at 3 m  phrases 1  median wake 0.30  lowest 0.30  highest 0.30  at or above 0.5: 0`,
    );
    expect(rig.lines).toContain(`${LABEL_THREE_METERS}  ${NO_ECHO_SUMMARY}`);
  });
});

describe("a try of the wake word over Beni's own voice that goes wrong or is cut", () => {
  it('fails, with why, when the answer cannot be said, and resumes the robot as it does for any failure', async () => {
    const script = new Script().flat({
      ended: { ok: false, error: 'Another cockpit tab is talking' },
    });

    const rig = new Rig();
    script.play(rig);
    const result = await rig.run({
      tries: { measurement: 'own-voice', count: 1, ownVoiceConditions: [NOBODY] },
    });

    expect(result).toEqual({
      ok: false,
      error: 'Measuring stopped: the answer could not be said: Another cockpit tab is talking.',
    });
    expect(rig.lines).toEqual([]);
    expect(rig.events.at(-1)).toBe('resume');
  });

  it('is cut by Space: the answer is silenced, the try is listed and does not use up a try', async () => {
    const script = new Script().key('enter');
    for (let frame = 0; frame < 40; frame += 1) {
      script.audio.push(frameOf(50));
    }
    script.key('space').flat();

    const rig = new Rig();
    script.play(rig);
    await rig.run({
      tries: { measurement: 'own-voice', count: 1, ownVoiceConditions: [NOBODY] },
    });

    expect(rig.answers.cuts).toBe(1);
    expect(rig.lines[0]).toBe(`${LABEL}  try 1  cut`);
    expect(rig.lines).toContain(
      `${LABEL}  try 1  no echo  delay none  scale none  left -50.3 dBFS  filtered -50.3 dBFS  silence -56.3 dBFS  wake 0.00`,
    );
  });
});

describe("the wake word over Beni's own voice through the Mac", () => {
  it('is refused, with the reason, before anything is touched', async () => {
    const rig = new Rig('mac');

    const result = await rig.run({
      microphone: 'mac',
      tries: { measurement: 'own-voice', ownVoiceConditions: [NOBODY] },
    });

    expect(reasonOf(result)).toBe(
      "The wake word over Beni's own voice is measured through the robot's microphone only: " +
        "what it measures is Beni's voice coming back from the robot's speaker into the robot's " +
        "microphone, which the Mac's microphone would say nothing of. Beni listens through the " +
        "Mac's microphone now. Set BENI_OUTPUT=robot, and leave BENI_INPUT unset or robot.",
    );
    expect(rig.events).toEqual([]);
    expect(rig.microphone.starts).toBe(0);
    expect(rig.answers.says).toEqual([]);
  });
});
