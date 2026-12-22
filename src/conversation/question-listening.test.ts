import { describe, expect, it } from 'vitest';

import { type AudioFrame, FRAME_SAMPLES } from '../audio/frames.ts';
import type { VoiceDetection, VoiceReading } from './ports.ts';
import { QuestionListening, type QuestionSettings } from './question-listening.ts';

/** A frame of the given sample value, which the scripted detector hears as speech unless it is 0. */
function makeFrame(value: number): AudioFrame {
  return new Int16Array(FRAME_SAMPLES).fill(value);
}

const SPEECH = makeFrame(1000);
const SILENCE = makeFrame(0);

/** Lets the promises that are ready run: a verdict handed in a turn of the loop ago is told. */
function settle(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

/** 0.1 s of silence ends a question once someone has spoken, which takes 4 frames of 32 ms. */
const SETTINGS: QuestionSettings = { silenceMs: 100, noSpeechMs: 1000, limitMs: 5000 };

/**
 * A question's listening whose detector hears silence in a frame of zeros, and speech in any other,
 * unless the test gives it another verdict, with what the listening told, in order: "speech",
 * "ended" and how, and "failed", and how many frames the detector was asked about.
 */
function setUp(
  options: {
    readonly settings?: QuestionSettings;
    readonly verdict?: (frame: AudioFrame) => VoiceReading;
    /** Whether the listening is given a way to be told of the first speech. */
    readonly isToldOfSpeech?: boolean;
    /** How long the verdicts of the first frames are ignored; none are by default. */
    readonly ignoredMs?: number;
  } = {},
): {
  readonly listening: QuestionListening;
  readonly told: string[];
  readonly detected: { frames: number };
} {
  const told: string[] = [];
  const detected = { frames: 0 };
  const detection: VoiceDetection = {
    detect: (frame) => {
      detected.frames += 1;
      return Promise.resolve(
        options.verdict?.(frame) ?? {
          ok: true,
          activity: frame.every((sample) => sample === 0) ? 'silence' : 'speech',
        },
      );
    },
  };
  const listening = new QuestionListening({
    detection,
    settings: options.settings ?? SETTINGS,
    clock: { after: () => () => undefined },
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    onEnd: (how) => told.push(`ended ${how}`),
    onFailure: (message) => told.push(`failed: ${message}`),
    ...(options.isToldOfSpeech === false ? {} : { onSpeech: () => told.push('speech') }),
    ...(options.ignoredMs === undefined ? {} : { ignoredMs: options.ignoredMs }),
  });
  return { listening, told, detected };
}

function hear(listening: QuestionListening, ...frames: AudioFrame[]): void {
  for (const frame of frames) {
    listening.hearAndForget(frame);
  }
}

describe("the listening of a question, told of the voice detector's first speech", () => {
  it('is told once, as the detector first hears speech, and not again as the speech goes on', async () => {
    const { listening, told } = setUp();

    hear(listening, SILENCE, SILENCE, SPEECH, SPEECH, SILENCE, SPEECH);
    await settle();

    expect(told).toEqual(['speech']);
  });

  it('is told of speech in the very first frame', async () => {
    const { listening, told } = setUp();

    hear(listening, SPEECH);
    await settle();

    expect(told).toEqual(['speech']);
  });

  it('is told nothing while nobody speaks, whatever the silence, and then that nobody did', async () => {
    const { listening, told } = setUp();

    hear(listening, ...Array.from({ length: 32 }, () => SILENCE));
    await settle();

    expect(told).toEqual(['ended no-speech']);
  });

  it('is told before the question ends, when the first speech comes with the last frame of its time limit', async () => {
    // The wait for speech may be as long as the question: the speech comes as the limit is reached.
    const { listening, told } = setUp({
      settings: { silenceMs: 100, noSpeechMs: 1000, limitMs: 1000 },
    });

    hear(listening, ...Array.from({ length: 31 }, () => SILENCE), SPEECH);
    await settle();

    expect(told).toEqual(['speech', 'ended time-limit']);
  });

  it('is told before the silence that follows the speech ends the question', async () => {
    const { listening, told } = setUp();

    hear(listening, SPEECH, SILENCE, SILENCE, SILENCE, SILENCE);
    await settle();

    expect(told).toEqual(['speech', 'ended silence']);
  });

  it('is never told while a frame is being handed in, even when the detector answers at once', async () => {
    const { listening, told } = setUp();

    listening.hearAndForget(SPEECH);

    expect(told).toEqual([]);
    await settle();
    expect(told).toEqual(['speech']);
  });

  it('is told nothing of a frame that comes once it is closed, nor of one that it was judging', async () => {
    const { listening, told } = setUp();

    hear(listening, SILENCE);
    listening.close();
    hear(listening, SPEECH);
    await settle();

    expect(told).toEqual([]);
  });

  it('is told nothing by a detector that cannot tell, which says why instead', async () => {
    const { listening, told } = setUp({
      verdict: () => ({ ok: false, error: 'the detector went on to another question' }),
    });

    hear(listening, SPEECH, SPEECH);
    await settle();

    expect(told).toEqual(['failed: the detector went on to another question']);
  });

  it('ends a question all the same when nobody asks to be told of the speech', async () => {
    const { listening, told } = setUp({ isToldOfSpeech: false });

    hear(listening, SPEECH, SILENCE, SILENCE, SILENCE, SILENCE);
    await settle();

    expect(told).toEqual(['ended silence']);
  });
});

describe('the listening of a question, which ignores the verdicts on its first frames', () => {
  /** 100 ms are 3.125 frames of 32 ms, so 4 whole ones, as every limit is rounded up. */
  const IGNORED_MS = 100;

  it('is told nothing of the speech that the first frames hold, and at the end of its wait, that nobody spoke', async () => {
    const { listening, told } = setUp({ ignoredMs: IGNORED_MS });

    // 1 s of waiting for speech is 32 frames, the 4 that are ignored among them.
    hear(listening, SPEECH, SPEECH, SPEECH, SPEECH, ...Array.from({ length: 27 }, () => SILENCE));
    await settle();
    const justBeforeTheEnd = [...told];
    hear(listening, SILENCE);
    await settle();

    expect(justBeforeTheEnd).toEqual([]);
    expect(told).toEqual(['ended no-speech']);
  });

  it('is told of speech in the first frame after them, though it is the shortest speech there is', async () => {
    const { listening, told } = setUp({ ignoredMs: IGNORED_MS });

    hear(listening, SILENCE, SILENCE, SILENCE, SILENCE);
    await settle();
    const beforeTheFirstFrameThatCounts = [...told];
    hear(listening, SPEECH);
    await settle();

    expect(beforeTheFirstFrameThatCounts).toEqual([]);
    expect(told).toEqual(['speech']);
  });

  it('is told of speech that began in them and goes on, from the first frame after them', async () => {
    const { listening, told } = setUp({ ignoredMs: IGNORED_MS });

    hear(listening, SPEECH, SPEECH, SPEECH, SPEECH);
    await settle();
    const whileTheFramesAreIgnored = [...told];
    hear(listening, SPEECH);
    await settle();

    expect(whileTheFramesAreIgnored).toEqual([]);
    expect(told).toEqual(['speech']);
  });

  it('is told of speech in the last frame of its wait, which is as good as in any other that counts', async () => {
    const { listening, told } = setUp({ ignoredMs: IGNORED_MS });

    hear(listening, ...Array.from({ length: 31 }, () => SILENCE), SPEECH);
    await settle();

    expect(told).toEqual(['speech']);
  });

  it('has the detector hear the frames that it ignores, so that it goes on from them', async () => {
    const { listening, detected } = setUp({ ignoredMs: IGNORED_MS });

    hear(listening, SPEECH, SPEECH, SPEECH, SPEECH, SILENCE);
    await settle();

    expect(detected.frames).toBe(5);
  });

  it('ends on the silence that follows the last speech that counts, not on that of the frames it ignores', async () => {
    const { listening, told } = setUp({ ignoredMs: IGNORED_MS });

    // 4 frames of silence end a question after speech: the ignored speech makes no such end.
    hear(listening, SPEECH, SPEECH, SILENCE, SILENCE, SILENCE, SILENCE);
    await settle();
    const afterTheIgnoredSpeech = [...told];
    hear(listening, SPEECH, SILENCE, SILENCE, SILENCE);
    await settle();
    const justBeforeTheEnd = [...told];
    hear(listening, SILENCE);
    await settle();

    expect(afterTheIgnoredSpeech).toEqual([]);
    expect(justBeforeTheEnd).toEqual(['speech']);
    expect(told).toEqual(['speech', 'ended silence']);
  });

  it('rounds the time that it ignores up to whole frames, so that a frame that it half holds is ignored too', async () => {
    const { listening, told } = setUp({ ignoredMs: 33 });

    // 33 ms are 1.03 frames of 32 ms, so 2 whole ones.
    hear(listening, SPEECH, SPEECH);
    await settle();
    const whileTheFramesAreIgnored = [...told];
    hear(listening, SPEECH);
    await settle();

    expect(whileTheFramesAreIgnored).toEqual([]);
    expect(told).toEqual(['speech']);
  });

  it('still tells that the detector cannot tell, in the frames that it ignores', async () => {
    const { listening, told } = setUp({
      ignoredMs: IGNORED_MS,
      verdict: () => ({ ok: false, error: 'the detector went on to another question' }),
    });

    hear(listening, SPEECH, SPEECH);
    await settle();

    expect(told).toEqual(['failed: the detector went on to another question']);
  });

  it('ignores nothing when it is told to ignore none', async () => {
    const { listening, told } = setUp({ ignoredMs: 0 });

    hear(listening, SPEECH);
    await settle();

    expect(told).toEqual(['speech']);
  });
});
