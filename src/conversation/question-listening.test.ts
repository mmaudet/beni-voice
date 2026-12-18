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
 * "ended" and how, and "failed".
 */
function setUp(
  options: {
    readonly settings?: QuestionSettings;
    readonly verdict?: (frame: AudioFrame) => VoiceReading;
    /** Whether the listening is given a way to be told of the first speech. */
    readonly isToldOfSpeech?: boolean;
  } = {},
): { readonly listening: QuestionListening; readonly told: string[] } {
  const told: string[] = [];
  const detection: VoiceDetection = {
    detect: (frame) =>
      Promise.resolve(
        options.verdict?.(frame) ?? {
          ok: true,
          activity: frame.every((sample) => sample === 0) ? 'silence' : 'speech',
        },
      ),
  };
  const listening = new QuestionListening({
    detection,
    settings: options.settings ?? SETTINGS,
    clock: { after: () => () => undefined },
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    onEnd: (how) => told.push(`ended ${how}`),
    onFailure: (message) => told.push(`failed: ${message}`),
    ...(options.isToldOfSpeech === false ? {} : { onSpeech: () => told.push('speech') }),
  });
  return { listening, told };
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
