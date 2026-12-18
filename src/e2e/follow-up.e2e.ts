import { readdirSync, rmSync } from 'node:fs';
import { loadavg } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { makeFfplaySpeaker } from '../adapters/ffplay-speaker.ts';
import { makeSayVoice } from '../adapters/say-voice.ts';
import { SYSTEM_CLOCK } from '../adapters/system-clock.ts';
import { makeTranscriptionClient } from '../adapters/transcription-client.ts';
import { computeWavAudioMs } from '../audio/wav.ts';
import { type Config, makeConversationSettings } from '../config.ts';
import { Conversation } from '../conversation/conversation.ts';
import type { SessionLanguage } from '../conversation/language.ts';
import type { Phase, TurnEvent, VoiceDetector, WakeWordDetector } from '../conversation/ports.ts';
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
  phasesOf,
  PRIMER_WORD,
  SILENT_PLAYBACK,
  startHandsFreeDetectors,
  textsOf,
} from './support.ts';

// End-to-end tests against the real wake word model, Silero VAD, the transcription service, say and
// ffplay, with a replayed microphone that stays open: nobody presses a key, and after an answer
// Beni listens for a follow-up that is said without the phrase.

process.env.SDL_AUDIODRIVER = SILENT_PLAYBACK.SDL_AUDIODRIVER;

interface Case {
  readonly language: SessionLanguage;
  /** What wakes Beni, said in the voice of the session's language. */
  readonly phrase: string;
  readonly question: string;
  readonly questionKeyWords: readonly string[];
  /** Said in the window that follows the answer, with no phrase. */
  readonly followUp: string;
  /** What Beni must hear of the follow-up: all of them. */
  readonly followUpKeyWords: readonly string[];
  /** Said once the window has closed, with no phrase either: Beni waits for the phrase, so it does not hear it. */
  readonly ignored: string;
}

const CASES: readonly Case[] = [
  {
    language: 'fr',
    phrase: 'Hé Beni',
    question: 'Quel temps fait-il à Paris ?',
    questionKeyWords: ['temps', 'paris'],
    followUp: "Qu'est-ce que j'ai à l'agenda aujourd'hui ?",
    followUpKeyWords: ['agenda', 'aujourd'],
    ignored: 'Je vais prendre un café avant la réunion.',
  },
  {
    language: 'en',
    phrase: 'Hey, Beni',
    question: 'What is the weather like in Paris?',
    questionKeyWords: ['weather', 'paris'],
    followUp: 'What is on my calendar today?',
    followUpKeyWords: ['calendar', 'today'],
    ignored: 'I am going to get a coffee before the meeting.',
  },
];

/** How long Beni may take to hear what is said, answer it, and listen for a follow-up. */
const STEP_LIMIT_MS = 30_000;

/**
 * The silence that has the window given up: the 4 s that nobody may speak in it, and a little more.
 * The replayed microphone hands it out faster than a microphone would, so the test does not wait
 * for 4 s of the real clock.
 */
const SILENCE_THAT_ENDS_THE_WINDOW_MS = 4_600;

/** How long what is said with no phrase, after the window, is given to wake Beni, which it must not. */
const IGNORED_SPEECH_WAIT_MS = 3_000;

/** Why these tests cannot run on this machine, or null when they can. */
let skipReason: string | null = null;
let config: Config;
let voiceDetector: VoiceDetector;
let wakeWord: WakeWordDetector;

beforeAll(async () => {
  config = await fetchTestConfig();
  const detectors = await startHandsFreeDetectors(config, 'follow-ups');
  if (!detectors.ok) {
    skipReason = detectors.skipReason;
    return;
  }
  ({ voiceDetector, wakeWord } = detectors);
});

/** Waits until Beni has been in the phase the given number of times, or fails saying why. */
async function waitForPhase(
  shown: readonly TurnEvent[],
  phase: Phase,
  times: number,
  what: string,
): Promise<void> {
  await vi.waitFor(
    () => {
      const reached = phasesOf(shown).filter((shownPhase) => shownPhase === phase).length;
      expect(
        reached,
        `${what}: Beni was in the ${phase} phase ${String(reached)} times, not ${String(times)}; ` +
          `what was shown: ${JSON.stringify(shown)}`,
      ).toBe(times);
    },
    { timeout: STEP_LIMIT_MS, interval: 100 },
  );
}

describe.each(CASES)(
  'a follow-up said with no "$phrase", in a $language session, through every real adapter but the microphone',
  ({ language, phrase, question, questionKeyWords, followUp, followUpKeyWords, ignored }) => {
    it(
      'is answered, and Beni then waits for the phrase once the window has closed',
      { timeout: 4 * STEP_LIMIT_MS },
      async ({ skip, annotate }) => {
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
          const saidFollowUp = await fetchSaidQuestion(voice, followUp, language);
          const saidIgnored = await fetchSaidQuestion(voice, ignored, language);
          /** What the presenter leaves after what they say, which ends the question. */
          const endOfQuestion = makeSilentWav(config.question.silenceMs + MARGIN_OF_SILENCE_MS);
          const microphone = makeReplayMicrophone([
            makeSilentWav(LEAD_IN_MS),
            saidPhrase,
            makeSilentWav(PAUSE_AFTER_PHRASE_MS),
            saidQuestion,
            endOfQuestion,
          ]);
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
            // The tests turn follow-ups off by default, as the phases that they expect are those of
            // Beni waiting for its phrase after each answer.
            makeConversationSettings({ ...config, followUps: true }, language),
          );

          // The phrase wakes Beni, and the silence ends the question: its answer is said to its end,
          // then the margin goes by, and Beni listens for a follow-up.
          await conversation.start();
          await waitForPhase(shown, 'following-up', 1, 'Beni did not listen for a follow-up');

          // No phrase: the follow-up is said in the window, and ended by the silence after it.
          microphone.say(joinWavs([saidFollowUp, endOfQuestion]));
          await waitForPhase(shown, 'following-up', 2, 'the follow-up was not answered');

          // Nobody speaks in the second window: it is given up, and Beni waits for the phrase.
          microphone.say(makeSilentWav(SILENCE_THAT_ENDS_THE_WINDOW_MS));
          await waitForPhase(shown, 'waiting', 2, 'the window was not given up');

          // Once the window has closed, what is said with no phrase is not heard.
          microphone.say(joinWavs([saidIgnored, endOfQuestion]));
          await sleep(IGNORED_SPEECH_WAIT_MS);
          expect(phasesOf(shown).at(-1), 'Beni heard what was said with no phrase').toBe('waiting');
          expect(transcribedMs, 'what was said with no phrase was transcribed').toHaveLength(2);

          // The phrase still wakes Beni, who answers and listens for a follow-up again.
          microphone.say(
            joinWavs([
              saidPhrase,
              makeSilentWav(PAUSE_AFTER_PHRASE_MS),
              saidQuestion,
              endOfQuestion,
            ]),
          );
          await waitForPhase(shown, 'following-up', 3, 'the phrase did not wake Beni again');

          // A problem comes first: it says why the rest differs.
          expect(shown.filter((event) => event.type === 'problem')).toEqual([]);
          expect(phasesOf(shown), `what was shown: ${JSON.stringify(shown)}`).toEqual([
            'opening',
            'waiting',
            'listening',
            'transcribing',
            'thinking',
            'speaking',
            'following-up',
            'listening',
            'transcribing',
            'thinking',
            'speaking',
            'following-up',
            'waiting',
            'listening',
            'transcribing',
            'thinking',
            'speaking',
            'following-up',
          ]);
          const heard = textsOf(shown, 'heard');
          expect(heard).toHaveLength(3);
          const [firstHeard = '', followUpHeard = '', lastHeard = ''] = heard;
          for (const word of questionKeyWords) {
            expect(firstHeard.toLowerCase(), `the question's "${word}"`).toContain(word);
            expect(lastHeard.toLowerCase(), `the question's "${word}", asked again`).toContain(
              word,
            );
          }
          for (const word of followUpKeyWords) {
            expect(followUpHeard.toLowerCase(), `the follow-up's "${word}"`).toContain(word);
          }
          // The follow-up is the sentence said with no phrase: nothing of the phrase, or of the
          // question before it, is in it.
          for (const word of questionKeyWords) {
            expect(followUpHeard.toLowerCase()).not.toContain(word);
          }
          for (const text of heard) {
            expect(text).not.toMatch(BENI_NAME);
            expect(text).not.toMatch(PRIMER_WORD);
          }
          expect(textsOf(shown, 'answer')).toEqual(heard);
          expect(playbacks).toBe(3);
          expect(transcribedMs).toHaveLength(3);

          // The log records that Beni woke by its phrase twice, and that two windows opened after
          // the answers to a question that the phrase asked and after the follow-up, and a third
          // after the question that the phrase asked again. Only the first two have ended: one that
          // became a question, and one that nobody spoke in.
          const records = parseLogRecords(logs.text);
          expect(records.filter(({ event }) => event === 'wake_word')).toHaveLength(2);
          expect(records.filter(({ event }) => event === 'follow_up_opened')).toHaveLength(3);
          const ends = records.filter(({ event }) => event === 'follow_up_ended');
          expect(ends.map(({ how }) => how)).toEqual(['question', 'no-speech']);
          for (const end of ends) {
            expect(end.windowMs, 'how long the window was open').toEqual(expect.any(Number));
          }
          for (const word of [...questionKeyWords, ...followUpKeyWords]) {
            expect(hasWholePhrase(logs.text.toLowerCase(), word), `"${word}" in the logs`).toBe(
              false,
            );
          }
          expect(readdirSync(tempDir)).toEqual([]);
          // The window is only a state of Beni's: the microphone stayed open until the quit.
          expect(microphone.isOpen, 'Beni let the microphone go').toBe(true);
          await annotate(
            `the follow-up, said with no phrase, was heard as "${followUpHeard}", in a window ` +
              `open ${String(ends[0]?.windowMs)} ms before the speech; the window that nobody ` +
              `spoke in was given up after ${String(ends[1]?.windowMs)} ms of the real clock, as ` +
              `the replayed microphone hands out its 4 s of audio faster than it passes; ` +
              `load average ${loadavg()[0]?.toFixed(1) ?? 'unknown'}`,
          );
          await conversation.shutdown();
          expect(microphone.isOpen, 'the quit left the microphone open').toBe(false);
        } finally {
          await conversation?.shutdown();
          session.abort();
          rmSync(tempDir, { recursive: true, force: true });
        }
      },
    );
  },
);
