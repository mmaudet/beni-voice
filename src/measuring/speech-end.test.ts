import { describe, expect, it } from 'vitest';

import { type AudioFrame, FRAME_SAMPLES } from '../audio/frames.ts';
import type { VoiceActivity } from '../conversation/ports.ts';
import { QuestionListening } from '../conversation/question-listening.ts';
import { SpeechEnd } from './speech-end.ts';

/** 0.8 s, the silence that ends a question, is 25 frames of 32 ms. */
const SILENCE_MS = 800;
const SILENCE_FRAMES = 25;

function speech(count: number): VoiceActivity[] {
  return Array.from({ length: count }, () => 'speech');
}

function silence(count: number): VoiceActivity[] {
  return Array.from({ length: count }, () => 'silence');
}

/** What the end of the speech says for each frame of the verdicts, in order. */
function hearAll(speechEnd: SpeechEnd, verdicts: readonly VoiceActivity[]): (number | null)[] {
  return verdicts.map((verdict) => speechEnd.hear(verdict));
}

describe('the end of the speech in the verdicts of a stretch of frames', () => {
  it.each([0, 1, 3, 10, 40])(
    'is the number of frames up to the last of %i frames of speech, once 25 frames of silence follow',
    (count) => {
      const speechEnd = new SpeechEnd(SILENCE_MS);

      const told = hearAll(speechEnd, [...speech(count), ...silence(SILENCE_FRAMES)]);

      expect(told.at(-1)).toBe(count);
    },
  );

  it('is 0 when no speech comes before the silence', () => {
    const speechEnd = new SpeechEnd(SILENCE_MS);

    const told = hearAll(speechEnd, silence(SILENCE_FRAMES));

    expect(told.at(-1)).toBe(0);
  });

  it('counts the frames that come before the speech, which a question holds as well', () => {
    const speechEnd = new SpeechEnd(SILENCE_MS);

    const told = hearAll(speechEnd, [...silence(5), ...speech(2), ...silence(SILENCE_FRAMES)]);

    expect(told.at(-1)).toBe(7);
  });

  it('is not told until the 25th frame of silence after the last of speech', () => {
    const speechEnd = new SpeechEnd(SILENCE_MS);

    const told = hearAll(speechEnd, [...speech(3), ...silence(SILENCE_FRAMES)]);

    expect(told.slice(0, 3 + SILENCE_FRAMES - 1).every((end) => end === null)).toBe(true);
    expect(told[3 + SILENCE_FRAMES - 1]).toBe(3);
  });

  it('goes on with a speech that resumes before 25 frames of silence, and the end is that of the second', () => {
    const speechEnd = new SpeechEnd(SILENCE_MS);

    const told = hearAll(speechEnd, [
      ...speech(3),
      ...silence(SILENCE_FRAMES - 1),
      ...speech(2),
      ...silence(SILENCE_FRAMES),
    ]);

    expect(told.slice(0, -1).every((end) => end === null)).toBe(true);
    expect(told.at(-1)).toBe(3 + SILENCE_FRAMES - 1 + 2);
  });

  it('is no longer moved by a speech that comes after the 25 frames of silence', () => {
    const speechEnd = new SpeechEnd(SILENCE_MS);

    const told = hearAll(speechEnd, [
      ...speech(3),
      ...silence(SILENCE_FRAMES),
      ...speech(4),
      ...silence(SILENCE_FRAMES),
    ]);

    expect(told.slice(3 + SILENCE_FRAMES - 1).every((end) => end === 3)).toBe(true);
  });

  it.each([
    { silenceMs: 100, frames: 4 },
    { silenceMs: 800, frames: 25 },
    { silenceMs: 810, frames: 26 },
  ])(
    'counts a silence of $silenceMs ms as the $frames whole frames that cover it',
    ({ silenceMs, frames }) => {
      const speechEnd = new SpeechEnd(silenceMs);

      const told = hearAll(speechEnd, [...speech(1), ...silence(frames)]);

      expect(told.slice(0, -1).every((end) => end === null)).toBe(true);
      expect(told.at(-1)).toBe(1);
    },
  );
});

describe('the end of the speech, beside the end of a question in silence', () => {
  /** A frame that a scripted detector hears as speech unless it holds zeros. */
  function frameOf(activity: VoiceActivity): AudioFrame {
    return new Int16Array(FRAME_SAMPLES).fill(activity === 'speech' ? 1000 : 0);
  }

  /**
   * The frame, counted from 1, at which a question ends in silence when its frames give these
   * verdicts, or null when it does not, as the conversation core's own listening says.
   */
  async function findWhereAQuestionEnds(
    verdicts: readonly VoiceActivity[],
  ): Promise<number | null> {
    let endedAt: number | null = null;
    let heard = 0;
    const listening = new QuestionListening({
      detection: {
        detect: (frame) =>
          Promise.resolve({
            ok: true,
            activity: frame.every((sample) => sample === 0) ? 'silence' : 'speech',
          }),
      },
      settings: { silenceMs: SILENCE_MS, noSpeechMs: 5000, limitMs: 30_000 },
      clock: { after: () => () => undefined },
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
      onEnd: () => {
        endedAt ??= heard;
      },
      onFailure: () => undefined,
    });
    for (const verdict of verdicts) {
      heard += 1;
      listening.hearAndForget(frameOf(verdict));
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
    }
    return endedAt;
  }

  /** The frame, counted from 1, at which the end of the speech is told, or null if it is not. */
  function findWhereTheSpeechEnds(verdicts: readonly VoiceActivity[]): number | null {
    const told = hearAll(new SpeechEnd(SILENCE_MS), verdicts);
    const index = told.findIndex((end) => end !== null);
    return index === -1 ? null : index + 1;
  }

  it.each([
    { name: 'a single word', verdicts: [...speech(8), ...silence(40)] },
    {
      name: 'a pause shorter than 0.8 s',
      verdicts: [...speech(5), ...silence(24), ...speech(5), ...silence(30)],
    },
    {
      name: 'a pause of 0.8 s',
      verdicts: [...speech(5), ...silence(25), ...speech(5), ...silence(30)],
    },
    { name: 'a speech that never stops', verdicts: [...speech(60)] },
    { name: 'a speech of one frame', verdicts: [...silence(3), ...speech(1), ...silence(30)] },
  ])('comes at the frame that ends a question in silence, for $name', async ({ verdicts }) => {
    const questionEnds = await findWhereAQuestionEnds(verdicts);
    const speechEnds = findWhereTheSpeechEnds(verdicts);

    expect(speechEnds).toBe(questionEnds);
  });
});
