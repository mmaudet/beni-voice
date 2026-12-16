import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  type AudioFrame,
  FRAME_SAMPLES,
  FrameCutter,
  MICROPHONE_SAMPLE_RATE,
} from '../audio/frames.ts';
import { findWavPcm } from '../audio/wav.ts';
import type { SessionLanguage, VoicesByLanguage } from '../conversation/language.ts';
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
import { gatherSpeech } from '../conversation/speech.ts';
import { ensureFullStop, joinInEnglish } from '../text.ts';
import { findMissingSayVoices, makeSayVoice, MANAGE_VOICES_PATH } from './say-voice.ts';
import { SILERO_MODEL_PATH } from './silero-model.ts';
import { startSileroVoiceDetector } from './silero-vad.ts';

const QUESTIONS = [
  { language: 'fr', name: 'French', text: "Qu'est-ce que j'ai à l'agenda aujourd'hui ?" },
  { language: 'en', name: 'English', text: 'What is on my calendar today?' },
] as const;

/** A second of silence, in whole frames. */
const SECOND_FRAMES = 32;
/** How many frames of a pause of 0.6 s. */
const PAUSE_FRAMES = 19;
/** The last frames of what say speaks, which hold the voice's last breath. */
const BREATH_FRAMES = 2;

/** The voices of say that speak the questions, as the README's prerequisites ask. */
const SAY_VOICES: VoicesByLanguage = { fr: 'Thomas', en: 'Samantha' };

/**
 * Why the tests that need speech cannot run on this machine, or null when they can. They are tuned
 * to the voices of SAY_VOICES, and say speaks with its default voice, without telling, when one is
 * missing.
 */
async function findSpeechSkipReason(): Promise<string | null> {
  const signal = new AbortController().signal;
  const found = await findMissingSayVoices(Object.values(SAY_VOICES), signal);
  if (!found.ok) {
    return `say could not list its voices: ${ensureFullStop(found.error)}`;
  }
  if (found.missing.length === 0) {
    return null;
  }
  const names = joinInEnglish(found.missing);
  return `Missing macOS voices: ${names}. Add them in ${MANAGE_VOICES_PATH}.`;
}

// vitest shows why a test is skipped only for a single file run in a terminal, or with the verbose
// reporter, so the reason is printed here, once, whatever the run.
const speechSkipReason = await findSpeechSkipReason();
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
  for (const { language, text } of QUESTIONS) {
    spoken.set(text, await sayFrames(language, text));
  }
}, 60_000);

afterAll(() => {
  rmSync(sayFolder, { recursive: true, force: true });
});

/** The microphone's frames of what say speaks. */
async function sayFrames(language: SessionLanguage, text: string): Promise<AudioFrame[]> {
  const said = await gatherSpeech(sayVoice.synthesize(text, language));
  if (!said.ok) {
    throw new Error(said.error);
  }
  const pcm = findWavPcm(said.wav, MICROPHONE_SAMPLE_RATE);
  if (pcm === null) {
    throw new Error('say did not write 16 kHz mono 16-bit samples');
  }
  const cutter = new FrameCutter();
  return [...cutter.push(pcm), ...cutter.flush()];
}

function getSpoken(text: string): readonly AudioFrame[] {
  const frames = spoken.get(text);
  if (frames === undefined) {
    throw new Error(`nobody said ${text}`);
  }
  return frames;
}

/** As many frames of digital silence as asked. */
function silence(frames: number): AudioFrame[] {
  return Array.from({ length: frames }, () => new Int16Array(FRAME_SAMPLES));
}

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
    const speech = getSpoken(text);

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
    const speech = getSpoken(text);

    const activities = await detectAll(detector.start(), [...silence(SECOND_FRAMES), ...speech]);

    expect(activities.indexOf('speech') - SECOND_FRAMES).toBeLessThanOrEqual(6);
  });

  it('hears a pause of 0.6 s in it as silence, and the speech that follows as speech', async () => {
    const speech = getSpoken(text);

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
    const speech = getSpoken(QUESTIONS[0].text);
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
    const speech = getSpoken(QUESTIONS[0].text);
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
    const speech = getSpoken(QUESTIONS[0].text);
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
