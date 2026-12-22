import { readdirSync, rmSync } from 'node:fs';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { makeFfplaySpeaker } from '../adapters/ffplay-speaker.ts';
import { makeSayVoice } from '../adapters/say-voice.ts';
import { SYSTEM_CLOCK } from '../adapters/system-clock.ts';
import { makeTranscriptionClient } from '../adapters/transcription-client.ts';
import { computeWavAudioMs } from '../audio/wav.ts';
import { type Config, makeConversationSettings } from '../config.ts';
import { Conversation } from '../conversation/conversation.ts';
import type { SessionLanguage } from '../conversation/language.ts';
import { SPOKEN_MESSAGES } from '../conversation/messages.ts';
import type { TurnEvent, VoiceDetector, WakeWordDetector } from '../conversation/ports.ts';
import {
  BENI_NAME,
  ECHO_BRAIN,
  fetchSaidQuestion,
  fetchTestConfig,
  hasWholePhrase,
  joinWavs,
  LEAD_IN_MS,
  makeCapturedLogs,
  makeReplayMicrophone,
  makeSilentWav,
  makeTestTempDir,
  MARGIN_OF_SILENCE_MS,
  parseLogRecords,
  PAUSE_AFTER_PHRASE_MS,
  PAUSE_THAT_HAS_BENI_SAY_ITS_CUE_MS,
  phasesOf,
  PRIMER_WORD,
  SILENT_PLAYBACK,
  startHandsFreeDetectors,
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
  /**
   * Said after a pause, or in one breath with the phrase, as one sentence. A question said in one
   * breath is run with the listening cue on, and must be heard with no cue, which Beni renders at
   * startup all the same. The pause, as long as the wait before the cue, is run with the cue off,
   * where a wake-up begins the question at once.
   */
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

/** The pause that the presenter leaves between what they say to someone else and the phrase. */
const PAUSE_BEFORE_PHRASE_MS = 700;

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
  const detectors = await startHandsFreeDetectors(config, 'the wake word');
  if (!detectors.ok) {
    skipReason = detectors.skipReason;
    return;
  }
  ({ voiceDetector, wakeWord } = detectors);
});

describe.each(CASES)(
  'a "$phrase", then "$question" $how, in a $language session, through every real adapter but the microphone',
  ({ language, phrase, question, how, keyWords, aside }) => {
    const listeningCue = how === 'in the same breath';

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
          // The brain reads no source, so the startup renders no phrase of one, only the cue.
          makeConversationSettings({ ...config, listeningCue }, language, []),
        );
        if (listeningCue) {
          await conversation.renderAcknowledgements();
        }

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
        // With the cue on, a question that follows the phrase at once is heard with no cue: the one
        // playback is the answer's, and the log says that the cue was skipped.
        const cues = records.filter(({ event }) => event === 'listening_cue');
        expect(cues).toEqual(
          listeningCue ? [expect.objectContaining({ level: 'info', outcome: 'skipped' })] : [],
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

interface CueCase {
  readonly language: SessionLanguage;
  /** What wakes Beni, said in the voice of the session's language. */
  readonly phrase: string;
  readonly question: string;
  /** What Beni must hear of the question: all of them. */
  readonly keyWords: readonly string[];
  /** The words of the cue, which Beni must not hear: it is its own voice. */
  readonly cueWords: RegExp;
}

const CUE_CASES: readonly CueCase[] = [
  {
    language: 'fr',
    phrase: 'Hé Beni',
    question: "Qu'est-ce que j'ai à l'agenda aujourd'hui ?",
    keyWords: ['agenda', 'aujourd'],
    cueWords: /[eé]coute/i,
  },
  {
    language: 'en',
    phrase: 'Hey, Beni',
    question: 'What is on my calendar today?',
    keyWords: ['calendar', 'today'],
    cueWords: /listening/i,
  },
];

/** How long Beni may take to hear the phrase, wait 0.6 s for speech and say its cue. */
const CUE_LIMIT_MS = 20_000;

describe.each(CUE_CASES)(
  'a "$phrase", a pause, then "$question", in a $language session, with the listening cue, through every real adapter but the microphone',
  ({ language, phrase, question, keyWords, cueWords }) => {
    it('is answered after the cue, which is Beni saying that it listens, and which is not in what it heard', async ({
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
        const saidPhrase = await fetchSaidQuestion(voice, phrase, language);
        const saidQuestion = await fetchSaidQuestion(voice, question, language);
        // What the microphone hears of the cue as Beni says it: the room carries Beni's own voice back.
        const echoOfTheCue = await fetchSaidQuestion(
          voice,
          SPOKEN_MESSAGES[language].listeningCue,
          language,
        );
        const microphone = makeReplayMicrophone([
          makeSilentWav(LEAD_IN_MS),
          saidPhrase,
          makeSilentWav(PAUSE_THAT_HAS_BENI_SAY_ITS_CUE_MS),
        ]);
        const questionAudioMs = computeWavAudioMs(saidQuestion);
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
                  // The first playback is the cue, whose echo reaches the microphone as it plays.
                  if (playbacks === 1) {
                    microphone.say(echoOfTheCue);
                  }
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
          // The brain reads no source, so the startup renders no phrase of one, only the cue.
          makeConversationSettings({ ...config, listeningCue: true }, language, []),
        );
        await conversation.renderAcknowledgements();

        // Nobody says anything after the phrase: Beni says its cue, and listens after it.
        await conversation.start();
        await vi.waitFor(
          () => {
            expect(logs.text, 'the cue was not said').toContain('"outcome":"said"');
          },
          { timeout: CUE_LIMIT_MS, interval: 100 },
        );
        // The window opens 100 ms after the end of the cue, which the Mac's microphone hears: what
        // the microphone hands out before then is dropped, so the question is said once it is open.
        await vi.waitFor(
          () => {
            expect(phasesOf(shown), 'the window did not open after the cue').toContain(
              'following-up',
            );
          },
          { timeout: CUE_LIMIT_MS, interval: 100 },
        );
        microphone.say(
          joinWavs([saidQuestion, makeSilentWav(config.question.silenceMs + MARGIN_OF_SILENCE_MS)]),
        );
        await vi.waitFor(
          () => {
            expect(
              phasesOf(shown),
              'the question after the cue did not end, or the cue woke nothing',
            ).toContain('transcribing');
          },
          { timeout: TURN_START_LIMIT_MS, interval: 100 },
        );
        await conversation.waitUntilTheTurnEnds();

        expect(shown.filter((event) => event.type === 'problem')).toEqual([]);
        // Beni listens for the question that follows the phrase, says the cue, and listens again, in
        // a window whose first speech makes the question.
        expect(phasesOf(shown), `what was shown: ${JSON.stringify(shown)}`).toEqual([
          'opening',
          'waiting',
          'listening',
          'cueing',
          'following-up',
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
        // Nothing of the cue, which the microphone heard as Beni said it, is in what Beni heard.
        expect(heard).not.toMatch(cueWords);
        expect(heard).not.toMatch(BENI_NAME);
        expect(heard).not.toMatch(PRIMER_WORD);
        expect(textsOf(shown, 'answer')).toEqual([heard]);
        // The cue, then the answer.
        expect(playbacks).toBe(2);
        // The audio that went to the transcription service holds the question and its silence, and
        // nothing of the cue or of the 100 ms after it, which the window leaves out.
        expect(transcribedMs).toHaveLength(1);
        expect(transcribedMs[0]).toBeLessThanOrEqual(
          questionAudioMs + config.question.silenceMs + MARGIN_OF_SILENCE_MS,
        );
        const records = parseLogRecords(logs.text);
        const cues = records.filter(({ event }) => event === 'listening_cue');
        expect(cues).toEqual([expect.objectContaining({ level: 'info', outcome: 'said' })]);
        expect(records.filter(({ event }) => event === 'wake_word')).toHaveLength(1);
        expect(records).toContainEqual(
          expect.objectContaining({ event: 'question_ended', how: 'silence' }),
        );
        // The window that follows the cue says so as it opens and as its first speech ends it.
        expect(records.filter(({ event }) => event === 'follow_up_opened')).toEqual([
          expect.objectContaining({ level: 'info', after: 'cue' }),
        ]);
        expect(records.filter(({ event }) => event === 'follow_up_ended')).toEqual([
          expect.objectContaining({ level: 'info', after: 'cue', how: 'question' }),
        ]);
        for (const word of keyWords) {
          expect(hasWholePhrase(logs.text.toLowerCase(), word), `"${word}" in the logs`).toBe(
            false,
          );
        }
        // The log tells that the cue was said, never what it said.
        expect(logs.text).not.toContain(SPOKEN_MESSAGES[language].listeningCue);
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
