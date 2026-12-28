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
  computeMedian,
  ECHO_BRAIN,
  fetchTestConfig,
  makeKeepWarmObserver,
  makeReplayRecorder,
  makeTestTempDir,
  SILENT_SPEAKER,
} from './support.ts';

// The latency of questions asked after a pause, against the real transcription service. The
// transcription time runs from the end of the recording to the transcript. Each question is
// compared with the same audio transcribed again at once, as the warm period is there to make a
// question asked after a pause as fast as one asked right after another. The test judges the
// median of the turns' slowdowns, as the load may slow one turn and not its audio again.
//
// The conversation asks the service for a warm period as each question begins, and logs it when
// that fails, or when the service has none. The test keeps those lines, so that its notice and its
// failure message say, turn by turn, whether the warm period opened and, if not, why: a failure
// then tells a service that was not kept warm from a slow machine. A request that failed does not
// fail the test by itself, only the median does.

const IDLE_MS = 15_000;
/**
 * The most that the median of the turns' slowdowns may be: how much longer a question asked after
 * a pause takes than the same audio transcribed again at once. The load slows a turn after the
 * pause and its audio again by different amounts: on 2026-12-18, at load averages of 13 to 46, a
 * turn after the pause took from 198 ms less to 286 ms more than its audio again. Without a warm
 * period, on an M4 Pro, each question after idle would take 0.4 to 1.1 s, against 0.1 to 0.2 s
 * when requests follow each other.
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
    `are transcribed with a median slowdown of at most ${String(AFTER_PAUSE_MARGIN_MS)} ms against the same audio again at once`,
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
        // The lines that the conversation logs of each turn's request for a warm period, and
        // whether that request was answered: it logs nothing when a warm period opens, so a
        // warm period that opened is a request that was answered with no line.
        const keepWarmObserver = makeKeepWarmObserver();
        const observedTranscriber: Transcriber = {
          keepWarm: keepWarmObserver.observe(() => transcriber.keepWarm()),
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
            logger: keepWarmObserver.logger,
          },
          makeConversationSettings(config, 'fr'),
        );

        const turns: TurnTimes[] = [];
        // What each turn says of itself, with its warm period, for the notice and the failures
        // alike. It is read once the turns are over, not as each ends: the conversation may log
        // the outcome of a request after its turn's transcription (see makeKeepWarmObserver).
        let told: string[];
        try {
          for (const question of QUESTIONS) {
            const shownBefore = shown.length;
            const sentBefore = sent.length;
            await sleep(IDLE_MS);
            // The conversation sends its request for a warm period as the question begins, so the
            // turn begins here, after the pause: a line that comes during the pause is still the
            // line of the turn before.
            keepWarmObserver.beginTurn();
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
        } finally {
          // Other work on the Mac slows the GPU down, so the load tells a slow turn apart from a
          // bug, and whether the warm period opened tells a service that was not kept warm from a
          // slow machine. Written even when a turn throws, with the turns measured until then.
          told = turns.map((turn, index) =>
            describeTurn(index, turn, keepWarmObserver.describeTurn(index)),
          );
          await annotate(
            `transcription after each pause, then of the same audio again at once: ` +
              `${told.join('; ') || 'no turn'}; ` +
              `load average ${loadavg()[0]?.toFixed(1) ?? 'unknown'}`,
          );
        }
        expect(shown.filter((event) => event.type === 'problem')).toEqual([]);
        const heard = shown.flatMap((event) => (event.type === 'heard' ? [event.text] : []));
        expect(heard).toHaveLength(QUESTIONS.length);
        QUESTIONS.forEach((question, turn) => {
          for (const word of question.keyWords) {
            expect(heard[turn]?.toLowerCase()).toContain(word);
          }
        });
        turns.forEach((turn, index) => {
          const name = told[index];
          expect(turn.afterPauseMs, name).not.toBeNull();
          expect(turn.again.ok, name).toBe(true);
        });
        const slowdownsMs = turns.flatMap((turn) => {
          const slowdownMs = computeSlowdownMs(turn);
          return slowdownMs === null ? [] : [slowdownMs];
        });
        expect(
          computeMedian(slowdownsMs),
          `median of the slowdowns ${slowdownsMs.join(', ')} ms, from ${told.join('; ')}`,
        ).toBeLessThanOrEqual(AFTER_PAUSE_MARGIN_MS);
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

/**
 * How much longer a turn took after the pause than its audio again, less than zero when it was
 * faster, or null when the turn lacks one of the two times.
 */
function computeSlowdownMs(turn: TurnTimes): number | null {
  return turn.afterPauseMs !== null && turn.again.ok ? turn.afterPauseMs - turn.again.ms : null;
}

/**
 * A turn as the notice and the failures tell it: its number, its time after the pause, then that
 * of the same audio again, and whether its warm period opened, as
 * "turn 2: 120 ms then 95 ms (warm period opened)".
 */
function describeTurn(index: number, turn: TurnTimes, warmPeriod: string): string {
  const afterPause = turn.afterPauseMs === null ? 'no time' : `${String(turn.afterPauseMs)} ms`;
  const again = turn.again.ok ? `${String(turn.again.ms)} ms` : `failed (${turn.again.error})`;
  return `turn ${String(index + 1)}: ${afterPause} then ${again} (${warmPeriod})`;
}
