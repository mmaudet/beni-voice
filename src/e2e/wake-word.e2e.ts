import { readdirSync, rmSync } from 'node:fs';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { makeFfplaySpeaker } from '../adapters/ffplay-speaker.ts';
import {
  startLivekitWakeWordDetector,
  WAKE_WORD_MODEL_PATH,
} from '../adapters/livekit-wake-word.ts';
import { makeSayVoice } from '../adapters/say-voice.ts';
import { SILERO_MODEL_PATH } from '../adapters/silero-model.ts';
import { startSileroVoiceDetector } from '../adapters/silero-vad.ts';
import { SYSTEM_CLOCK } from '../adapters/system-clock.ts';
import { findWakeWordSkipReason } from '../adapters/test-speech.ts';
import { makeTranscriptionClient } from '../adapters/transcription-client.ts';
import { computeWavAudioMs } from '../audio/wav.ts';
import { type Config, makeConversationSettings } from '../config.ts';
import { Conversation } from '../conversation/conversation.ts';
import type { SessionLanguage } from '../conversation/language.ts';
import type { TurnEvent, VoiceDetector, WakeWordDetector } from '../conversation/ports.ts';
import {
  ECHO_BRAIN,
  fetchSaidQuestion,
  fetchTestConfig,
  hasWholePhrase,
  joinWavs,
  makeCapturedLogs,
  makeReplayMicrophone,
  makeSilentWav,
  makeTestTempDir,
  parseLogRecords,
  phasesOf,
  PRIMER_WORD,
  SILENT_PLAYBACK,
  textsOf,
} from './support.ts';

// End-to-end tests against the real wake word model, Silero VAD, the transcription service, say and
// ffplay, with a replayed microphone that stays open: nobody presses a key.

process.env.SDL_AUDIODRIVER = SILENT_PLAYBACK.SDL_AUDIODRIVER;

/** What the presenter says to someone else before the phrase: Beni hears it, and neither wakes nor keeps it. */
interface Aside {
  readonly text: string;
  readonly keyWords: readonly string[];
}

interface Case {
  readonly language: SessionLanguage;
  /** What wakes Beni, said in the voice of the session's language. */
  readonly phrase: string;
  readonly question: string;
  /** Said after a pause, or in one breath with the phrase, as one sentence. */
  readonly how: 'after a pause' | 'in the same breath';
  /** What Beni must hear of the question: all of them, the question's first word among them. */
  readonly keyWords: readonly string[];
  readonly aside: Aside;
}

const FRENCH_ASIDE: Aside = { text: 'Quel temps fait-il à Paris ?', keyWords: ['temps', 'paris'] };
const FRENCH_OTHER_ASIDE: Aside = {
  text: "Qu'est-ce que j'ai à l'agenda aujourd'hui ?",
  keyWords: ['agenda', 'aujourd'],
};
const ENGLISH_ASIDE: Aside = {
  text: 'What is the weather like in Paris?',
  keyWords: ['weather', 'paris'],
};

const CASES: readonly Case[] = [
  {
    language: 'fr',
    phrase: 'Hé Beni',
    question: "Qu'est-ce que j'ai à l'agenda aujourd'hui ?",
    how: 'after a pause',
    keyWords: ['agenda', 'aujourd'],
    aside: FRENCH_ASIDE,
  },
  {
    language: 'en',
    phrase: 'Hey, Beni',
    question: 'What is on my calendar today?',
    how: 'after a pause',
    keyWords: ['calendar', 'today'],
    aside: ENGLISH_ASIDE,
  },
  {
    language: 'fr',
    phrase: 'Hé Beni',
    question: 'quel temps fait-il à Paris ?',
    how: 'in the same breath',
    keyWords: ['quel', 'temps', 'paris'],
    aside: FRENCH_OTHER_ASIDE,
  },
  {
    language: 'en',
    phrase: 'Hey, Beni',
    question: 'what is on my calendar today?',
    how: 'in the same breath',
    keyWords: ['what', 'calendar', 'today'],
    aside: ENGLISH_ASIDE,
  },
];

/** Words that start as Beni's name does, however the transcription spells it: Béni, Benny... */
const BENI_NAME = /\bb[eéè]r?n/iu;

/** The room before anyone speaks, and the pauses that the presenter leaves between sayings. */
const LEAD_IN_MS = 500;
const PAUSE_BEFORE_PHRASE_MS = 700;
const PAUSE_AFTER_PHRASE_MS = 500;

/** How much silence follows the question beyond the silence that ends it, as a presenter leaves. */
const MARGIN_OF_SILENCE_MS = 1_000;

/**
 * How much of the phrase the question's audio may hold: the detector hears the phrase through,
 * nearly to its end, before it wakes Beni, and the question is what comes after.
 */
const LAST_OF_THE_PHRASE_MS = 500;

/** How long Beni may take to hear the phrase and the end of the question in the replay. */
const TURN_START_LIMIT_MS = 20_000;

/** Why these tests cannot run on this machine, or null when they can. */
let skipReason: string | null = null;
let config: Config;
let voiceDetector: VoiceDetector;
let wakeWord: WakeWordDetector;

beforeAll(async () => {
  config = await fetchTestConfig();
  skipReason = await findWakeWordSkipReason(Object.values(config.voices.say));
  if (skipReason !== null) {
    // vitest shows why a test is skipped only for a single file run in a terminal, or with the
    // verbose reporter, so the reason is printed here, once, whatever the run.
    process.stderr.write(`The end-to-end tests of the wake word are skipped. ${skipReason}\n`);
    return;
  }
  const silero = await startSileroVoiceDetector({ modelPath: SILERO_MODEL_PATH });
  if (!silero.ok) {
    throw new Error(silero.error);
  }
  voiceDetector = silero.detector;
  const model = await startLivekitWakeWordDetector({ modelPath: WAKE_WORD_MODEL_PATH });
  if (!model.ok) {
    throw new Error(model.error);
  }
  wakeWord = model.detector;
});

describe.each(CASES)(
  'a "$phrase", then "$question" $how, in a $language session, through every real adapter but the microphone',
  ({ language, phrase, question, how, keyWords, aside }) => {
    it('is answered without a key press, from what is said after the phrase only', async ({
      skip,
    }) => {
      if (skipReason !== null) {
        skip(skipReason);
      }
      const session = new AbortController();
      const tempDir = makeTestTempDir();
      let conversation: Conversation | null = null;
      try {
        const voice = makeSayVoice({
          voices: config.voices.say,
          tempDir,
          signal: session.signal,
        });
        const saidAside = await fetchSaidQuestion(voice, aside.text, language);
        const saidPhrase = await fetchSaidQuestion(voice, phrase, language);
        // In one breath, the phrase and the question are one sentence, said as such.
        const saidPhraseAndQuestion =
          how === 'after a pause'
            ? [
                saidPhrase,
                makeSilentWav(PAUSE_AFTER_PHRASE_MS),
                await fetchSaidQuestion(voice, question, language),
              ]
            : [await fetchSaidQuestion(voice, `${phrase}, ${question}`, language)];
        const microphone = makeReplayMicrophone([
          makeSilentWav(LEAD_IN_MS),
          saidAside,
          makeSilentWav(PAUSE_BEFORE_PHRASE_MS),
          ...saidPhraseAndQuestion,
          makeSilentWav(config.question.silenceMs + MARGIN_OF_SILENCE_MS),
        ]);
        // What comes after the phrase, which is all that Beni may send to be transcribed.
        const questionAudioMs =
          computeWavAudioMs(joinWavs(saidPhraseAndQuestion)) - computeWavAudioMs(saidPhrase);
        const speaker = makeFfplaySpeaker({ signal: session.signal });
        const transcriber = makeTranscriptionClient({
          url: config.transcriptionUrl,
          signal: session.signal,
        });
        const transcribedMs: number[] = [];
        let playbacks = 0;
        const shown: TurnEvent[] = [];
        const logs = makeCapturedLogs();
        conversation = new Conversation(
          {
            clock: SYSTEM_CLOCK,
            recorder: microphone,
            voiceDetector,
            wakeWord,
            transcriber: {
              keepWarm: () => transcriber.keepWarm(),
              transcribe: (wav, sessionLanguage) => {
                transcribedMs.push(computeWavAudioMs(wav));
                return transcriber.transcribe(wav, sessionLanguage);
              },
            },
            brain: ECHO_BRAIN,
            voices: [voice],
            output: {
              kind: 'mac',
              speaker: {
                start: () => {
                  playbacks += 1;
                  return speaker.start();
                },
              },
            },
            display: {
              show: (event) => {
                shown.push(event);
              },
            },
            logger: logs.logger,
          },
          makeConversationSettings(config, language),
        );

        // The talk key is never pressed: the phrase wakes Beni, and the silence ends the question.
        await conversation.start();
        await vi.waitFor(
          () => {
            expect(
              phasesOf(shown),
              'the phrase did not wake Beni, or the silence did not end the question',
            ).toContain('transcribing');
          },
          { timeout: TURN_START_LIMIT_MS, interval: 100 },
        );
        await conversation.waitUntilTheTurnEnds();

        // A problem comes first: it says why the rest differs.
        expect(shown.filter((event) => event.type === 'problem')).toEqual([]);
        expect(phasesOf(shown), `what was shown: ${JSON.stringify(shown)}`).toEqual([
          'opening',
          'waiting',
          'listening',
          'transcribing',
          'thinking',
          'speaking',
          'waiting',
        ]);
        const heard = textsOf(shown, 'heard').join(' ');
        for (const word of keyWords) {
          expect(heard.toLowerCase(), `the question's "${word}"`).toContain(word);
        }
        // Neither what was said before the phrase nor the phrase is in what Beni heard.
        for (const word of aside.keyWords) {
          expect(heard.toLowerCase()).not.toContain(word);
        }
        expect(heard).not.toMatch(BENI_NAME);
        expect(heard).not.toMatch(PRIMER_WORD);
        expect(textsOf(shown, 'answer')).toEqual([heard]);
        expect(playbacks).toBe(1);
        // Nor did that audio leave for the transcription service: only what came after the phrase.
        expect(transcribedMs).toHaveLength(1);
        expect(transcribedMs[0]).toBeLessThanOrEqual(
          questionAudioMs +
            config.question.silenceMs +
            MARGIN_OF_SILENCE_MS +
            LAST_OF_THE_PHRASE_MS,
        );
        // The log records that Beni woke, and when, as its lines are dated, and no more.
        const records = parseLogRecords(logs.text);
        const wakeUps = records.filter(({ event }) => event === 'wake_word');
        expect(wakeUps.map((record) => Object.keys(record))).toEqual([['time', 'level', 'event']]);
        expect(records).toContainEqual(
          expect.objectContaining({ event: 'question_ended', how: 'silence' }),
        );
        for (const word of [...keyWords, ...aside.keyWords]) {
          expect(hasWholePhrase(logs.text.toLowerCase(), word), `"${word}" in the logs`).toBe(
            false,
          );
        }
        expect(readdirSync(tempDir)).toEqual([]);
        // Beni waits for the phrase again, in the microphone that stays open until the quit.
        expect(microphone.isOpen, 'Beni let the microphone go after the turn').toBe(true);
        await conversation.shutdown();
        expect(microphone.isOpen, 'the quit left the microphone open').toBe(false);
      } finally {
        await conversation?.shutdown();
        session.abort();
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  },
);
