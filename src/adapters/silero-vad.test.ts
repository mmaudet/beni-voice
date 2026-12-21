import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { type AudioFrame, MICROPHONE_SAMPLE_RATE } from '../audio/frames.ts';
import type { VoicesByLanguage } from '../conversation/language.ts';
import type {
  Clock,
  Logger,
  VoiceActivity,
  VoiceDetection,
  VoiceDetector,
} from '../conversation/ports.ts';
import {
  type QuestionEnd,
  QuestionListening,
  type QuestionSettings,
} from '../conversation/question-listening.ts';
import type { VoiceMeter, VoiceMetering } from '../measuring/meters.ts';
import { makeSayVoice } from './say-voice.ts';
import { SILERO_MODEL_PATH } from './silero-model.ts';
import { startSileroVoiceDetector } from './silero-vad.ts';
import {
  findSpeechSkipReason,
  getSpoken,
  sayFrames,
  SECOND_FRAMES,
  silence,
} from './test-speech.ts';

const QUESTIONS = [
  { language: 'fr', name: 'French', text: "Qu'est-ce que j'ai à l'agenda aujourd'hui ?" },
  { language: 'en', name: 'English', text: 'What is on my calendar today?' },
] as const;

/** How many frames of a pause of 0.6 s. */
const PAUSE_FRAMES = 19;
/** The last frames of what say speaks, which hold the voice's last breath. */
const BREATH_FRAMES = 2;

/** The voices of say that speak the questions, as the README's prerequisites ask. */
const SAY_VOICES: VoicesByLanguage = { fr: 'Thomas', en: 'Samantha' };

// The tests that need speech are tuned to the voices of SAY_VOICES. vitest shows why a test is
// skipped only for a single file run in a terminal, or with the verbose reporter, so the reason is
// printed here, once, whatever the run.
const speechSkipReason = await findSpeechSkipReason(Object.values(SAY_VOICES));
const skipSpeech = speechSkipReason !== null;
if (skipSpeech) {
  process.stderr.write(
    `The tests of the voice detector that need speech are skipped. ${speechSkipReason}\n`,
  );
}
// The suites and the tests that need the speech of SAY_VOICES: skipped where say cannot speak it.
const describeOrSkip = describe.skipIf(skipSpeech);
const itOrSkip = it.skipIf(skipSpeech);

let detector: VoiceDetector;
let meter: VoiceMeter;
const spoken = new Map<string, readonly AudioFrame[]>();
// say cannot write to a pipe, so it writes each question to a file in this folder, which
// makeSayVoice deletes as soon as it has read it: the audio stays in memory.
const sayFolder = mkdtempSync(join(tmpdir(), 'beni-voice-vad-test-'));
const sayVoice = makeSayVoice({
  voices: SAY_VOICES,
  tempDir: sayFolder,
  sampleRate: MICROPHONE_SAMPLE_RATE,
  signal: new AbortController().signal,
});

beforeAll(async () => {
  const started = await startSileroVoiceDetector({ modelPath: SILERO_MODEL_PATH });
  if (!started.ok) {
    throw new Error(started.error);
  }
  detector = started.detector;
  meter = started.meter;
  for (const { language, text } of QUESTIONS) {
    spoken.set(text, await sayFrames(sayVoice, language, text));
  }
}, 60_000);

afterAll(() => {
  rmSync(sayFolder, { recursive: true, force: true });
});

/** What the detection says of each frame, in order. */
async function detectAll(
  detection: VoiceDetection,
  frames: readonly AudioFrame[],
): Promise<VoiceActivity[]> {
  const activities: VoiceActivity[] = [];
  for (const frame of frames) {
    activities.push(await detectOne(detection, frame));
  }
  return activities;
}

async function detectOne(detection: VoiceDetection, frame: AudioFrame): Promise<VoiceActivity> {
  const reading = await detection.detect(frame);
  if (!reading.ok) {
    throw new Error(reading.error);
  }
  return reading.activity;
}

function countSpeech(activities: readonly VoiceActivity[]): number {
  return activities.filter((activity) => activity === 'speech').length;
}

describeOrSkip.each(QUESTIONS)('the voice detector, on a question said in $name', ({ text }) => {
  it('hears silence before it, speech in it, and silence after it', async () => {
    const speech = getSpoken(spoken, text);

    const activities = await detectAll(detector.start(), [
      ...silence(SECOND_FRAMES),
      ...speech,
      ...silence(2 * SECOND_FRAMES),
    ]);

    const before = activities.slice(0, SECOND_FRAMES);
    const during = activities.slice(SECOND_FRAMES, SECOND_FRAMES + speech.length);
    const after = activities.slice(SECOND_FRAMES + speech.length + BREATH_FRAMES);
    expect(countSpeech(before)).toBe(0);
    expect(countSpeech(during)).toBeGreaterThan(0.7 * during.length);
    expect(countSpeech(after)).toBe(0);
  });

  it('hears the speech from its first words, within 0.2 s', async () => {
    const speech = getSpoken(spoken, text);

    const activities = await detectAll(detector.start(), [...silence(SECOND_FRAMES), ...speech]);

    expect(activities.indexOf('speech') - SECOND_FRAMES).toBeLessThanOrEqual(6);
  });

  it('hears a pause of 0.6 s in it as silence, and the speech that follows as speech', async () => {
    const speech = getSpoken(spoken, text);

    const activities = await detectAll(detector.start(), [
      ...speech,
      ...silence(PAUSE_FRAMES),
      ...speech,
    ]);

    const pause = activities.slice(speech.length + BREATH_FRAMES, speech.length + PAUSE_FRAMES);
    const second = activities.slice(speech.length + PAUSE_FRAMES);
    expect(countSpeech(pause)).toBe(0);
    expect(countSpeech(second)).toBeGreaterThan(0.7 * second.length);
  });
});

describeOrSkip('two detections at once', () => {
  it('do not hear each other: each gives what it gives alone', async () => {
    const speech = getSpoken(spoken, QUESTIONS[0].text);
    const quietThenSpeech = [...silence(SECOND_FRAMES), ...speech];
    const speechThenQuiet = [...speech, ...silence(SECOND_FRAMES)];
    const aloneFirst = await detectAll(detector.start(), quietThenSpeech);
    const aloneSecond = await detectAll(detector.start(), speechThenQuiet);

    const first = detector.start();
    const second = detector.start();
    const together: { first: VoiceActivity[]; second: VoiceActivity[] } = {
      first: [],
      second: [],
    };
    for (const [index, frame] of quietThenSpeech.entries()) {
      together.first.push(await detectOne(first, frame));
      together.second.push(await detectOne(second, speechThenQuiet[index] ?? frame));
    }

    expect(together.first).toEqual(aloneFirst);
    expect(together.second).toEqual(aloneSecond);
  });
});

/** What the metering reads in each frame, in order. */
async function readAll(
  metering: VoiceMetering,
  frames: readonly AudioFrame[],
): Promise<{ readonly probability: number; readonly activity: VoiceActivity }[]> {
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

describeOrSkip.each(QUESTIONS)(
  'the figures that the voice detector reads in a question said in $name',
  ({ text }) => {
    it('gives, for each frame, the verdict that the detector gives', async () => {
      const speech = getSpoken(spoken, text);
      const frames = [...silence(SECOND_FRAMES), ...speech, ...silence(SECOND_FRAMES)];

      const figures = await readAll(meter.start(), frames);

      expect(figures.map((figure) => figure.activity)).toEqual(
        await detectAll(detector.start(), frames),
      );
    });

    it('gives a probability from 0 to 1, under the speech threshold in silence, and over it in the speech', async () => {
      const speech = getSpoken(spoken, text);

      const figures = await readAll(meter.start(), [
        ...silence(SECOND_FRAMES),
        ...speech,
        ...silence(SECOND_FRAMES),
      ]);

      const probabilities = figures.map((figure) => figure.probability);
      expect(probabilities.every((probability) => probability >= 0 && probability <= 1)).toBe(true);
      expect(Math.max(...probabilities.slice(0, SECOND_FRAMES))).toBeLessThan(0.5);
      expect(
        Math.max(...probabilities.slice(SECOND_FRAMES, SECOND_FRAMES + speech.length)),
      ).toBeGreaterThanOrEqual(0.5);
    });
  },
);

describe('the figures that the voice detector reads in a frame that is not 32 ms of the microphone', () => {
  it('are refused, with why, as the verdict is', async () => {
    const frame = new Int16Array(100);

    const figures = await meter.start().read(frame);

    expect(figures).toEqual({
      ok: false,
      error: 'the voice detector takes frames of 512 samples, not 100',
    });
    expect(figures).toEqual(await detector.start().detect(frame));
  });
});

describe('a question that the real voice detector listens to', () => {
  const SETTINGS: QuestionSettings = { silenceMs: 800, noSpeechMs: 5_000, limitMs: 30_000 };
  /** The frames of 0.8 s, 5 s and 30 s, rounded up to whole frames. */
  const SILENCE_FRAMES = 25;
  const NO_SPEECH_FRAMES = 157;
  const LIMIT_FRAMES = 938;
  const SILENT_LOGGER: Logger = {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
  /** The frames alone end the question here, however long the detector takes to judge them. */
  const NEVER_DUE: Pick<Clock, 'after'> = { after: () => () => undefined };

  interface Ended {
    readonly how: QuestionEnd;
    /** How many frames the detector had judged when the question ended. */
    readonly judged: number;
  }

  async function listenTo(frames: readonly AudioFrame[]): Promise<Ended> {
    const detection = detector.start();
    const ended = Promise.withResolvers<Ended>();
    let judged = 0;
    const listening = new QuestionListening({
      detection: {
        detect: (frame) => {
          judged += 1;
          return detection.detect(frame);
        },
      },
      settings: SETTINGS,
      clock: NEVER_DUE,
      logger: SILENT_LOGGER,
      onEnd: (how) => {
        ended.resolve({ how, judged });
      },
      onFailure: (message) => {
        ended.reject(new Error(message));
      },
    });
    for (const frame of frames) {
      listening.hearAndForget(frame);
    }
    return ended.promise;
  }

  itOrSkip('ends 0.8 s after the last of its speech', async () => {
    const speech = getSpoken(spoken, QUESTIONS[0].text);
    const frames = [...silence(SECOND_FRAMES), ...speech, ...silence(SECOND_FRAMES)];
    const activities = await detectAll(detector.start(), frames);

    const ended = await listenTo(frames);

    expect(ended.how).toBe('silence');
    expect(ended.judged).toBe(activities.lastIndexOf('speech') + 1 + SILENCE_FRAMES);
    expect(ended.judged).toBeLessThanOrEqual(SECOND_FRAMES + speech.length + SILENCE_FRAMES);
  });

  it('is given up when nobody speaks within 5 s', async () => {
    const ended = await listenTo(silence(2 * NO_SPEECH_FRAMES));

    expect(ended).toEqual({ how: 'no-speech', judged: NO_SPEECH_FRAMES });
  });

  itOrSkip('is cut at 30 s when the speech goes on', async () => {
    const speech = getSpoken(spoken, QUESTIONS[0].text);
    const repeats = Math.ceil((LIMIT_FRAMES + 1) / speech.length);

    const ended = await listenTo(Array.from({ length: repeats }, () => speech).flat());

    expect(ended).toEqual({ how: 'time-limit', judged: LIMIT_FRAMES });
  });
});

describe('a frame that is not 32 ms of the microphone', () => {
  it('is refused, with why', async () => {
    const reading = await detector.start().detect(new Int16Array(100));

    expect(reading).toEqual({
      ok: false,
      error: 'the voice detector takes frames of 512 samples, not 100',
    });
  });
});

describe('starting the voice detector', () => {
  it('says where the model should be, and how to fetch it, when it is missing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'beni-voice-vad-test-'));
    try {
      const started = await startSileroVoiceDetector({ modelPath: join(dir, 'missing.onnx') });

      expect(started.ok).toBe(false);
      expect(!started.ok && started.error).toContain('npm run vad-model');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a file that is not the pinned model, whatever it holds', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'beni-voice-vad-test-'));
    try {
      const path = join(dir, 'other.onnx');
      writeFileSync(path, 'not a model');

      const started = await startSileroVoiceDetector({ modelPath: path });

      expect(started.ok).toBe(false);
      expect(!started.ok && started.error).toContain('is not the one that beni-voice pins');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
