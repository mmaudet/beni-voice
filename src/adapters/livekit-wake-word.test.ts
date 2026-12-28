import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { type AudioFrame, FRAME_SAMPLES, MICROPHONE_SAMPLE_RATE } from '../audio/frames.ts';
import type { SessionLanguage, VoicesByLanguage } from '../conversation/language.ts';
import type { WakeWordDetection, WakeWordDetector } from '../conversation/ports.ts';
import type { WakeWordMeter, WakeWordMetering } from '../measuring/meters.ts';
import { startLivekitWakeWordDetector, WAKE_WORD_MODEL_PATH } from './livekit-wake-word.ts';
import { makeSayVoice } from './say-voice.ts';
import {
  findWakeWordSkipReason,
  getSpoken,
  sayFrames,
  SECOND_FRAMES,
  silence,
} from './test-speech.ts';

/**
 * The voices of say that speak the phrases and the questions, a French one and an English one: some
 * of those that the recipe holds out of the model's training, and that the README's prerequisites
 * already ask for.
 */
const SAY_VOICES: VoicesByLanguage = { fr: 'Thomas', en: 'Samantha' };

interface Saying {
  readonly language: SessionLanguage;
  readonly text: string;
}

/**
 * What the presenter says to wake Beni: "Hey Beni" also in the French voice, as a French presenter
 * may say it, and the English phrase with the pause that its comma makes.
 */
const WAKE_PHRASES: readonly Saying[] = [
  { language: 'fr', text: 'Hé Beni' },
  { language: 'fr', text: 'Hey Beni' },
  { language: 'en', text: 'Hey, Beni' },
];

/** What is not the phrase: names that sound close to Beni, and what Beni is asked. */
const OTHER_PHRASES: readonly Saying[] = [
  { language: 'fr', text: 'Hé Bernadette' },
  { language: 'fr', text: 'Hé Bénédicte' },
  { language: 'fr', text: 'Bonjour tout le monde' },
  { language: 'fr', text: 'Quel temps fait-il à Paris ?' },
  { language: 'fr', text: "Qu'est-ce que j'ai à l'agenda aujourd'hui ?" },
  { language: 'en', text: 'What is on my calendar today?' },
  { language: 'en', text: 'What is the weather like in Paris?' },
];

/** The phrase, then the question with no pause between, as when they are said in one breath. */
const SAME_BREATH = [
  { language: 'fr', phrase: 'Hé Beni', question: 'Quel temps fait-il à Paris ?' },
  { language: 'en', phrase: 'Hey, Beni', question: 'What is on my calendar today?' },
] as const;

/**
 * How far from the end of the phrase the detector may hear it, in frames of 32 ms. The question
 * begins after the frame that woke Beni: if that comes long before the end of the phrase, its last
 * syllables are in the question, and if it comes after, the question's first word is begun.
 */
const MAX_FRAMES_BEFORE_THE_END = 10;
const MAX_FRAMES_AFTER_THE_END = 3;

/** How many frames of 0.64 s, a pause after which the model hears the phrase again at once. */
const SHORT_PAUSE_FRAMES = 20;
/** How many frames of 2.56 s, longer than the 2 s in which the phrase is heard once. */
const LONG_PAUSE_FRAMES = 80;

// vitest shows why a test is skipped only for a single file run in a terminal, or with the verbose
// reporter, so the reason is printed here, once, whatever the run.
const skipReason = await findWakeWordSkipReason(Object.values(SAY_VOICES));
if (skipReason !== null) {
  process.stderr.write(`The tests of the wake word detector are skipped. ${skipReason}\n`);
}
const describeOrSkip = describe.skipIf(skipReason !== null);

/** The index of each frame at which the detection hears the phrase. */
async function findWakeUps(
  detection: WakeWordDetection,
  frames: readonly AudioFrame[],
): Promise<number[]> {
  const wakeUps: number[] = [];
  for (const [index, frame] of frames.entries()) {
    const reading = await detection.detect(frame);
    if (!reading.ok) {
      throw new Error(reading.error);
    }
    if (reading.woke) {
      wakeUps.push(index);
    }
  }
  return wakeUps;
}

/** What the metering reads in each frame, in order. */
async function readAll(
  metering: WakeWordMetering,
  frames: readonly AudioFrame[],
): Promise<{ readonly score: number; readonly woke: boolean }[]> {
  const figures = [];
  for (const frame of frames) {
    const read = await metering.read(frame);
    if (!read.ok) {
      throw new Error(read.error);
    }
    figures.push(read);
  }
  return figures;
}

/** The index of each frame at which the figures say that the phrase is heard. */
function findWakeUpsIn(figures: readonly { readonly woke: boolean }[]): number[] {
  return figures.flatMap((figure, index) => (figure.woke ? [index] : []));
}

/** Checks that the wake-up falls as the phrase ends, which comes after a second of silence. */
function expectWakeUpAsThePhraseEnds(wakeUp: number | undefined, phraseFrames: number): void {
  const fromTheEnd = (wakeUp ?? Number.NaN) - (SECOND_FRAMES + phraseFrames);
  expect(fromTheEnd, 'frames from the end of the phrase to the wake-up').toBeGreaterThanOrEqual(
    -MAX_FRAMES_BEFORE_THE_END,
  );
  expect(fromTheEnd, 'frames from the end of the phrase to the wake-up').toBeLessThanOrEqual(
    MAX_FRAMES_AFTER_THE_END,
  );
}

describeOrSkip('the wake word detector, on phrases said by say', () => {
  let detector: WakeWordDetector;
  let meter: WakeWordMeter;
  const spoken = new Map<string, readonly AudioFrame[]>();
  // say cannot write to a pipe, so it writes each phrase to a file in this folder, which
  // makeSayVoice deletes as soon as it has read it: the audio stays in memory.
  const sayFolder = mkdtempSync(join(tmpdir(), 'beni-voice-wake-word-test-'));

  beforeAll(async () => {
    const started = await startLivekitWakeWordDetector({ modelPath: WAKE_WORD_MODEL_PATH });
    if (!started.ok) {
      throw new Error(started.error);
    }
    detector = started.detector;
    meter = started.meter;
    const voice = makeSayVoice({
      voices: SAY_VOICES,
      tempDir: sayFolder,
      sampleRate: MICROPHONE_SAMPLE_RATE,
      signal: new AbortController().signal,
    });
    const sayings: Saying[] = [
      ...WAKE_PHRASES,
      ...OTHER_PHRASES,
      ...SAME_BREATH.flatMap(({ language, phrase, question }) => [
        { language, text: phrase },
        { language, text: question },
      ]),
    ];
    // A text that is on two lists is said once.
    for (const { language, text } of new Map(sayings.map((s) => [s.text, s])).values()) {
      spoken.set(text, await sayFrames(voice, language, text));
    }
  }, 60_000);

  afterAll(() => {
    rmSync(sayFolder, { recursive: true, force: true });
  });

  it.each(WAKE_PHRASES)(
    'hears "$text", said in $language, once, as the phrase ends',
    async ({ text }) => {
      const phrase = getSpoken(spoken, text);

      const wakeUps = await findWakeUps(detector.start(), [
        ...silence(SECOND_FRAMES),
        ...phrase,
        ...silence(2 * SECOND_FRAMES),
      ]);

      expect(wakeUps).toHaveLength(1);
      expectWakeUpAsThePhraseEnds(wakeUps[0], phrase.length);
    },
  );

  it.each(SAME_BREATH)(
    'hears "$phrase" once as the phrase ends, when "$question" follows it in the same breath',
    async ({ phrase, question }) => {
      const saidPhrase = getSpoken(spoken, phrase);

      const wakeUps = await findWakeUps(detector.start(), [
        ...silence(SECOND_FRAMES),
        ...saidPhrase,
        ...getSpoken(spoken, question),
        ...silence(2 * SECOND_FRAMES),
      ]);

      expect(wakeUps).toHaveLength(1);
      expectWakeUpAsThePhraseEnds(wakeUps[0], saidPhrase.length);
    },
  );

  it.each(OTHER_PHRASES)('hears nothing in "$text"', async ({ text }) => {
    const wakeUps = await findWakeUps(detector.start(), [
      ...silence(SECOND_FRAMES),
      ...getSpoken(spoken, text),
      ...silence(SECOND_FRAMES),
    ]);

    expect(wakeUps).toEqual([]);
  });

  it('hears nothing in silence', async () => {
    expect(await findWakeUps(detector.start(), silence(10 * SECOND_FRAMES))).toEqual([]);
  });

  it('starts each detection from a clean memory, which does not hear the phrase begun in the one before', async () => {
    const frames = [
      ...silence(SECOND_FRAMES),
      ...getSpoken(spoken, 'Hé Beni'),
      ...silence(2 * SECOND_FRAMES),
    ];
    const wakeUp = (await findWakeUps(detector.start(), frames))[0] ?? -1;
    expect(wakeUp).toBeGreaterThan(SECOND_FRAMES);
    const justBefore = wakeUp - 2;

    await findWakeUps(detector.start(), frames.slice(0, justBefore));
    const second = await findWakeUps(detector.start(), frames.slice(justBefore));

    expect(second).toEqual([]);
  });

  it('refuses the frames of a detection that another one has replaced', async () => {
    const first = detector.start();
    detector.start();

    const reading = await first.detect(new Int16Array(FRAME_SAMPLES));

    expect(reading).toEqual({
      ok: false,
      error: 'the wake word detector went on to another detection, which has the model now',
    });
  });

  it('hears the phrase once in 2 s, and again after them', async () => {
    const phrase = getSpoken(spoken, 'Hé Beni');
    const soon = [
      ...silence(SECOND_FRAMES),
      ...phrase,
      ...silence(SHORT_PAUSE_FRAMES),
      ...phrase,
      ...silence(SECOND_FRAMES),
    ];
    const later = [
      ...silence(SECOND_FRAMES),
      ...phrase,
      ...silence(LONG_PAUSE_FRAMES),
      ...phrase,
      ...silence(SECOND_FRAMES),
    ];

    expect(await findWakeUps(detector.start(), soon)).toHaveLength(1);
    expect(await findWakeUps(detector.start(), later)).toHaveLength(2);
  });

  describe('as the command that measures reads it', () => {
    it('gives, for each frame, the verdict that the detector gives', async () => {
      const frames = [
        ...silence(SECOND_FRAMES),
        ...getSpoken(spoken, 'Hé Beni'),
        ...silence(2 * SECOND_FRAMES),
      ];
      const wakeUps = await findWakeUps(detector.start(), frames);

      const figures = await readAll(meter.start(), frames);

      expect(wakeUps).toHaveLength(1);
      expect(findWakeUpsIn(figures)).toEqual(wakeUps);
    });

    it('gives a score from 0 to 1, under the threshold in silence and over it as the phrase ends', async () => {
      const phrase = getSpoken(spoken, 'Hé Beni');

      const figures = await readAll(meter.start(), [
        ...silence(SECOND_FRAMES),
        ...phrase,
        ...silence(SECOND_FRAMES),
      ]);

      const scores = figures.map((figure) => figure.score);
      expect(scores.every((score) => score >= 0 && score <= 1)).toBe(true);
      expect(Math.max(...scores.slice(0, SECOND_FRAMES))).toBeLessThan(0.5);
      expect(Math.max(...scores.slice(SECOND_FRAMES))).toBeGreaterThanOrEqual(0.5);
    });

    it('gives a score of 0 for a frame that completes no step of 80 ms, and a score for the others', async () => {
      const figures = await readAll(meter.start(), [
        ...silence(SECOND_FRAMES),
        ...getSpoken(spoken, 'Hé Beni'),
      ]);

      const scores = figures.map((figure) => figure.score);
      expect(scores.filter((score) => score === 0).length).toBeGreaterThan(0);
      expect(scores.filter((score) => score > 0).length).toBeGreaterThan(0);
    });

    it('gives the score before the debounce, which the phrase said again within 2 s still has', async () => {
      const phrase = getSpoken(spoken, 'Hé Beni');
      const frames = [
        ...silence(SECOND_FRAMES),
        ...phrase,
        ...silence(SHORT_PAUSE_FRAMES),
        ...phrase,
        ...silence(SECOND_FRAMES),
      ];

      const figures = await readAll(meter.start(), frames);

      const [firstWakeUp] = findWakeUpsIn(figures);
      const afterIt = figures.slice((firstWakeUp ?? Number.NaN) + 1);
      expect(findWakeUpsIn(figures)).toHaveLength(1);
      expect(afterIt.some((figure) => figure.score >= 0.5 && !figure.woke)).toBe(true);
    });

    it('says the debounce that its verdicts go by: it wakes again no sooner, and soon after', async () => {
      const phrase = getSpoken(spoken, 'Hé Beni');
      // The phrase said again after a pause that grows, until the detector wakes twice: that is the
      // least time between two wake-ups, which the debounce is.
      let frames = Number.NaN;
      for (let pause = 0; pause <= 60 && Number.isNaN(frames); pause += 4) {
        const figures = await readAll(meter.start(), [
          ...silence(SECOND_FRAMES),
          ...phrase,
          ...silence(pause),
          ...phrase,
          ...silence(SECOND_FRAMES),
        ]);
        const [first, second, ...others] = findWakeUpsIn(figures);
        if (first !== undefined && second !== undefined && others.length === 0) {
          frames = second - first;
        }
      }

      const debounceFrames = Math.ceil(
        (meter.debounceMs * MICROPHONE_SAMPLE_RATE) / (FRAME_SAMPLES * 1000),
      );
      expect(frames).toBeGreaterThanOrEqual(debounceFrames);
      expect(frames).toBeLessThanOrEqual(debounceFrames + 8);
    });

    it('says the threshold that its verdicts go by: the first frame that scores it wakes Beni, and none under it does', async () => {
      const figures = await readAll(meter.start(), [
        ...silence(SECOND_FRAMES),
        ...getSpoken(spoken, 'Hé Beni'),
        ...silence(SECOND_FRAMES),
      ]);

      const [wakeUp] = findWakeUpsIn(figures);
      const firstOver = figures.findIndex((figure) => figure.score >= meter.threshold);
      expect(firstOver).toBeGreaterThanOrEqual(0);
      expect(wakeUp).toBe(firstOver);
      expect(figures.slice(0, firstOver).every((figure) => figure.score < meter.threshold)).toBe(
        true,
      );
    });

    it('refuses the frames of a metering that another one has replaced, as it does a detection', async () => {
      const first = meter.start();
      meter.start();

      const figures = await first.read(new Int16Array(FRAME_SAMPLES));

      expect(figures).toEqual({
        ok: false,
        error: 'the wake word detector went on to another detection, which has the model now',
      });
    });
  });
});

describe('starting the wake word detector', () => {
  it('says where the model should be, and how to train it, when it is missing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'beni-voice-wake-word-test-'));
    try {
      const path = join(dir, 'missing.onnx');

      const started = await startLivekitWakeWordDetector({ modelPath: path });

      expect(started).toEqual({
        ok: false,
        error: `the wake word model is missing at ${path}. Train it with: npm run wake-word-model`,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('says that a file that is no model could not be loaded', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'beni-voice-wake-word-test-'));
    try {
      const path = join(dir, 'other.onnx');
      writeFileSync(path, 'not a model');

      const started = await startLivekitWakeWordDetector({ modelPath: path });

      expect(started.ok).toBe(false);
      expect(!started.ok && started.error).toContain(
        `the wake word model at ${path} could not be loaded`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
