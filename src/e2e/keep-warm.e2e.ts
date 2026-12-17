import { rmSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { loadavg } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';

import { runProcess } from '../adapters/processes.ts';
import { SYSTEM_CLOCK } from '../adapters/system-clock.ts';
import { makeTranscriptionClient } from '../adapters/transcription-client.ts';
import { makeConversationSettings } from '../config.ts';
import { Conversation } from '../conversation/conversation.ts';
import { computeDurationMs } from '../conversation/durations.ts';
import type { SessionLanguage } from '../conversation/language.ts';
import type { Transcriber, TurnEvent } from '../conversation/ports.ts';
import {
  ALWAYS_SPEAKING,
  ECHO_BRAIN,
  fetchTestConfig,
  makeReplayRecorder,
  makeTestTempDir,
  SILENT_SPEAKER,
} from './support.ts';

// The latency of questions asked after a pause, against the real transcription service. The
// transcription time runs from the end of the recording to the transcript. Each question is
// compared with the same audio transcribed again at once, as the warm period is there to make a
// question asked after a pause as fast as one asked right after another.

const IDLE_MS = 15_000;
/**
 * How much longer than the same audio transcribed again at once a question asked after a pause may
 * take. The Mac's load slows both transcriptions alike, while on an M4 Pro the first request after
 * idle takes 0.4 to 1.1 s without a warm period, against 0.1 to 0.2 s when requests follow each
 * other.
 */
const AFTER_PAUSE_MARGIN_MS = 200;
/** Questions of 2 to 5 s, one per turn, with how long Thomas takes to say each. */
const QUESTIONS: readonly { text: string; speakingMs: number; keyWords: readonly string[] }[] = [
  {
    text: "Qu'est-ce que j'ai à l'agenda demain matin ?",
    speakingMs: 2_100,
    keyWords: ['agenda', 'demain'],
  },
  {
    text: "Bonjour Beni, qu'est-ce que j'ai à l'agenda aujourd'hui ?",
    speakingMs: 3_300,
    keyWords: ['agenda', 'aujourd'],
  },
  {
    text: "Bonjour Beni, est-ce que j'ai des messages non lus, et qui m'a mentionné dans le chat ?",
    speakingMs: 4_600,
    keyWords: ['messages', 'mentionn'],
  },
];
const SPEAKING_MS = QUESTIONS.reduce((total, question) => total + question.speakingMs, 0);

/** A request to the transcription service, as the conversation sent it. */
interface TranscriptionRequest {
  readonly wav: Uint8Array;
  readonly language: SessionLanguage;
}

/** How long a transcription took, or why it failed. */
type TimedTranscription =
  { readonly ok: true; readonly ms: number } | { readonly ok: false; readonly error: string };

/** A question asked after a pause: its transcription time, then that of the same request again. */
interface TurnTimes {
  readonly afterPauseMs: number | null;
  readonly again: TimedTranscription;
}

describe('questions asked after a pause', () => {
  it(
    `are transcribed at most ${String(AFTER_PAUSE_MARGIN_MS)} ms slower than the same audio again at once, turn after turn`,
    { timeout: QUESTIONS.length * IDLE_MS + SPEAKING_MS + 30_000 },
    async ({ annotate }) => {
      const config = await fetchTestConfig();
      const session = new AbortController();
      const tempDir = makeTestTempDir();
      try {
        const questions: Uint8Array[] = [];
        for (const question of QUESTIONS) {
          questions.push(
            await fetchSpokenQuestion(question.text, config.voices.say.fr, tempDir, session.signal),
          );
        }
        const transcriber = makeTranscriptionClient({
          url: config.transcriptionUrl,
          signal: session.signal,
        });
        // A transcription ends any warm period an earlier test left open, so the pauses are idle.
        const greeting = await fetchSpokenQuestion(
          'Bonjour Beni.',
          config.voices.say.fr,
          tempDir,
          session.signal,
        );
        await transcriber.transcribe(greeting, 'fr');
        // The requests that the conversation sends, so that each can be sent again as it was.
        const sent: TranscriptionRequest[] = [];
        const observedTranscriber: Transcriber = {
          keepWarm: () => transcriber.keepWarm(),
          transcribe: (wav, language) => {
            sent.push({ wav, language });
            return transcriber.transcribe(wav, language);
          },
        };
        const shown: TurnEvent[] = [];
        const conversation = new Conversation(
          {
            clock: SYSTEM_CLOCK,
            recorder: makeReplayRecorder(questions),
            voiceDetector: ALWAYS_SPEAKING,
            transcriber: observedTranscriber,
            brain: ECHO_BRAIN,
            voices: [],
            output: { kind: 'mac', speaker: SILENT_SPEAKER },
            display: {
              show: (event) => {
                shown.push(event);
              },
            },
            logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
          },
          makeConversationSettings(config, 'fr'),
        );

        const turns: TurnTimes[] = [];
        for (const question of QUESTIONS) {
          const shownBefore = shown.length;
          const sentBefore = sent.length;
          await sleep(IDLE_MS);
          await conversation.pushToTalk();
          await sleep(question.speakingMs);
          // The turn has ended once this resolves, its transcription included.
          await conversation.pushToTalk();
          turns.push({
            afterPauseMs: findTranscriptionMs(shown.slice(shownBefore)),
            again: await fetchTimedTranscription(
              transcriber,
              sent.slice(sentBefore).at(-1) ?? null,
            ),
          });
        }

        // Other work on the Mac slows the GPU down, so the load tells a slow turn apart from a bug.
        await annotate(
          `transcription after each pause, then of the same audio again at once: ` +
            `${turns.map(describeTurn).join(', ')}, ` +
            `load average ${loadavg()[0]?.toFixed(1) ?? 'unknown'}`,
        );
        expect(shown.filter((event) => event.type === 'problem')).toEqual([]);
        const heard = shown.flatMap((event) => (event.type === 'heard' ? [event.text] : []));
        expect(heard).toHaveLength(QUESTIONS.length);
        QUESTIONS.forEach((question, turn) => {
          for (const word of question.keyWords) {
            expect(heard[turn]?.toLowerCase()).toContain(word);
          }
        });
        turns.forEach((turn, index) => {
          const name = `turn ${String(index + 1)}: ${describeTurn(turn)}`;
          expect(turn.afterPauseMs, name).not.toBeNull();
          expect(turn.again.ok, name).toBe(true);
          if (turn.afterPauseMs !== null && turn.again.ok) {
            expect(turn.afterPauseMs, name).toBeLessThanOrEqual(
              turn.again.ms + AFTER_PAUSE_MARGIN_MS,
            );
          }
        });
      } finally {
        session.abort();
        rmSync(tempDir, { recursive: true, force: true });
      }
    },
  );
});

/** A question as the microphone recorder hands it over: 16 kHz mono 16-bit WAV, said by say. */
async function fetchSpokenQuestion(
  text: string,
  voice: string,
  tempDir: string,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const path = join(tempDir, 'question.wav');
  const said = await runProcess(
    'say',
    ['-v', voice, '--file-format=WAVE', '--data-format=LEI16@16000', '-o', path, text],
    { signal },
  );
  if (!said.ok) {
    throw new Error(`say could not speak the question: ${said.error}`);
  }
  try {
    return new Uint8Array(await readFile(path));
  } finally {
    await rm(path, { force: true });
  }
}

/** The transcription time that a turn's events give, or null when they give none. */
function findTranscriptionMs(events: readonly TurnEvent[]): number | null {
  for (const event of events) {
    if (event.type === 'timings') {
      return event.timings.transcriptionMs;
    }
  }
  return null;
}

/** Sends the request again, at once, and times it as the conversation times its transcription. */
async function fetchTimedTranscription(
  transcriber: Transcriber,
  request: TranscriptionRequest | null,
): Promise<TimedTranscription> {
  if (request === null) {
    return { ok: false, error: 'the conversation sent no audio in this turn' };
  }
  const started = SYSTEM_CLOCK.now();
  const transcription = await transcriber.transcribe(request.wav, request.language);
  const ms = computeDurationMs(started, SYSTEM_CLOCK.now());
  return transcription.ok ? { ok: true, ms } : { ok: false, error: transcription.error };
}

/** A turn's time after the pause, then that of the same audio again, as "120 ms then 95 ms". */
function describeTurn(turn: TurnTimes): string {
  const afterPause = turn.afterPauseMs === null ? 'no time' : `${String(turn.afterPauseMs)} ms`;
  const again = turn.again.ok ? `${String(turn.again.ms)} ms` : `failed (${turn.again.error})`;
  return `${afterPause} then ${again}`;
}
