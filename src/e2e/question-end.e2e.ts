import { readdirSync, rmSync } from 'node:fs';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { makeFfplaySpeaker } from '../adapters/ffplay-speaker.ts';
import { makeSayVoice } from '../adapters/say-voice.ts';
import { SILERO_MODEL_PATH } from '../adapters/silero-model.ts';
import { startSileroVoiceDetector } from '../adapters/silero-vad.ts';
import { SYSTEM_CLOCK } from '../adapters/system-clock.ts';
import { makeTranscriptionClient } from '../adapters/transcription-client.ts';
import { MICROPHONE_SAMPLE_RATE } from '../audio/frames.ts';
import { encodeWav, findWavPcm } from '../audio/wav.ts';
import { type Config, makeConversationSettings } from '../config.ts';
import { Conversation } from '../conversation/conversation.ts';
import type { SessionLanguage } from '../conversation/language.ts';
import type { Phase, TurnEvent, VoiceDetector } from '../conversation/ports.ts';
import {
  ECHO_BRAIN,
  fetchSaidQuestion,
  fetchTestConfig,
  makeCapturedLogs,
  makeReplayRecorder,
  makeTestTempDir,
  parseLogRecords,
  PRIMER_WORD,
  SILENT_PLAYBACK,
  textsOf,
} from './support.ts';

// End-to-end tests against the real transcription service, say, ffplay and Silero VAD.

process.env.SDL_AUDIODRIVER = SILENT_PLAYBACK.SDL_AUDIODRIVER;

const QUESTIONS: readonly {
  language: SessionLanguage;
  question: string;
  keyWords: readonly string[];
}[] = [
  {
    language: 'fr',
    question: "Qu'est-ce que j'ai à l'agenda aujourd'hui ?",
    keyWords: ['agenda', 'aujourd'],
  },
  { language: 'en', question: 'What is on my calendar today?', keyWords: ['calendar', 'today'] },
];

/** How much silence follows the question beyond the silence that ends it, as a presenter leaves. */
const MARGIN_OF_SILENCE_MS = 1_000;

/** How long the detector may take to hear the replayed question, which is handed over at once. */
const QUESTION_END_LIMIT_MS = 10_000;

let config: Config;
let voiceDetector: VoiceDetector;

beforeAll(async () => {
  config = await fetchTestConfig();
  const started = await startSileroVoiceDetector({ modelPath: SILERO_MODEL_PATH });
  if (!started.ok) {
    throw new Error(started.error);
  }
  voiceDetector = started.detector;
});

describe.each(QUESTIONS)(
  'a question of "$question" in a $language session, left in silence, through every real adapter but the microphone',
  ({ language, question, keyWords }) => {
    it('is answered once the silence ends it, without a second press of the talk key', async () => {
      const session = new AbortController();
      const tempDir = makeTestTempDir();
      try {
        const voice = makeSayVoice({
          voices: config.voices.say,
          tempDir,
          signal: session.signal,
        });
        const said = await fetchSaidQuestion(voice, question, language);
        const speaker = makeFfplaySpeaker({ signal: session.signal });
        let playbacks = 0;
        const shown: TurnEvent[] = [];
        const logs = makeCapturedLogs();
        const conversation = new Conversation(
          {
            clock: SYSTEM_CLOCK,
            recorder: makeReplayRecorder([
              followedBySilence(said, config.question.silenceMs + MARGIN_OF_SILENCE_MS),
            ]),
            voiceDetector,
            transcriber: makeTranscriptionClient({
              url: config.transcriptionUrl,
              signal: session.signal,
            }),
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

        // The talk key is pressed once: only the silence can end the question and start the turn.
        await conversation.pushToTalk();
        await vi.waitFor(
          () => {
            expect(phasesOf(shown), 'the silence did not end the question').toContain(
              'transcribing',
            );
          },
          { timeout: QUESTION_END_LIMIT_MS, interval: 100 },
        );
        await conversation.waitUntilTheTurnEnds();

        const heard = textsOf(shown, 'heard').join(' ');
        for (const word of keyWords) {
          expect(heard.toLowerCase()).toContain(word);
        }
        expect(heard).not.toMatch(PRIMER_WORD);
        expect(textsOf(shown, 'answer')).toEqual([heard]);
        expect(shown.filter((event) => event.type === 'problem')).toEqual([]);
        expect(playbacks).toBe(1);
        expect(parseLogRecords(logs.text)).toContainEqual(
          expect.objectContaining({ event: 'question_ended', how: 'silence' }),
        );
        for (const word of keyWords) {
          expect(logs.text.toLowerCase()).not.toContain(word);
        }
        expect(readdirSync(tempDir)).toEqual([]);
      } finally {
        session.abort();
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  },
);

/** The phases that the turn went through, in order. */
function phasesOf(shown: readonly TurnEvent[]): Phase[] {
  return shown.flatMap((event) => (event.type === 'phase' ? [event.phase] : []));
}

/** A question as the microphone records it, WAV in, WAV out, then the given time of silence. */
function followedBySilence(wav: Uint8Array, silenceMs: number): Uint8Array {
  const pcm = findWavPcm(wav, MICROPHONE_SAMPLE_RATE);
  if (pcm === null) {
    throw new Error('the question is not as the microphone records it');
  }
  const bytesOfSilence = 2 * Math.ceil((silenceMs * MICROPHONE_SAMPLE_RATE) / 1000);
  return encodeWav(Buffer.concat([pcm, new Uint8Array(bytesOfSilence)]), MICROPHONE_SAMPLE_RATE);
}
