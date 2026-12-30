import { rmSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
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
import type {
  MemoryBroughtBack,
  SilentInferenceWait,
  Transcriber,
  TurnEvent,
} from '../conversation/ports.ts';
import {
  computeTimeLimitMs,
  DEFAULT_IDLE_MS,
  parseKeepWarmSettings,
} from './keep-warm-settings.ts';
import {
  ALWAYS_SPEAKING,
  computeMedian,
  describeLoad,
  describeMemoryBroughtBack,
  describeSilentInferenceWait,
  ECHO_BRAIN,
  fetchTestConfig,
  type KeepWarmTurn,
  makeKeepWarmObserver,
  makeReplayRecorder,
  makeTestTempDir,
  readLoadAverage,
  SILENT_SPEAKER,
} from './support.ts';

// The latency of questions asked after a pause, against the real transcription service. The
// transcription time runs from the end of the recording to the transcript. Each question is
// compared with the same audio transcribed again at once, as the warm period is there to make a
// question asked after a pause as fast as one asked right after another. The test judges the
// median of the turns' slowdowns, as the load may slow one turn and not its audio again.
//
// The conversation asks the service for a warm period as each question begins, and does not wait
// for the answer. The test sees each request and its answer, so that its notice and its failure
// messages say, turn by turn, whether the warm period opened and, if not, why: a failure then
// tells a service that was not kept warm from a slow machine. A request that failed does not fail
// the test by itself, only the median does.
//
// The notice also gives, turn by turn, what the question's transcription met of the silent
// inferences that the service runs while a warm period is open: how long the request waited for
// the one that was running as it came, how long that lasted, and the machine's load as the turn
// ended. The service takes one request at a time, so such a request waits for the inference to end.
// It gives as well the pages of memory that came back, as the service counted them, while that
// silent inference ran, while the question was transcribed and while the same audio was transcribed
// again: a Mac that is short of memory may have compressed or swapped out the model's during the
// pause (#226). These figures are there to tell why a turn was slow, and decide nothing: the test
// still fails only on the median of the slowdowns. Each turn's line is also written to stderr as
// soon as the turn is measured, so that a run that exceeds the test's time limit, and so gives no
// notice, still shows the turns that it measured.
//
// By default the pause before each question is 15 s and the test asks all its questions, as the
// self-test runs it. BENI_KEEP_WARM_IDLE_MS and BENI_KEEP_WARM_QUESTIONS give another pause, in
// milliseconds, and how many of the questions it asks, the first ones (see keep-warm-settings.ts),
// so that one question after 10 minutes of idle can be measured against a service of its own, with
// the same audio as any other run of the test (#226). Its time limit follows from both.

/**
 * The most that the median of the turns' slowdowns may be: how much longer a question asked after
 * a pause takes than the same audio transcribed again at once. The load slows a turn after the
 * pause and its audio again by different amounts: on 2026-12-18, at load averages of 13 to 46, a
 * turn after the pause took from 198 ms less to 286 ms more than its audio again. Without a warm
 * period, on an M4 Pro, each question after idle would take 0.4 to 1.1 s, against 0.1 to 0.2 s
 * when requests follow each other.
 */
const AFTER_PAUSE_MARGIN_MS = 200;
/**
 * Questions of 2 to 5 s, one per turn, with how long Thomas takes to say each. The test asks the
 * first ones of them when the environment says how many.
 */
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

const SETTINGS = parseKeepWarmSettings(process.env, QUESTIONS.length);
// A setting that the environment gets wrong fails the test, with its message, once it runs. The
// time limit is read before that, and is then the default's.
const { idleMs: IDLE_MS, questions: QUESTION_COUNT } = SETTINGS.ok
  ? SETTINGS.settings
  : { idleMs: DEFAULT_IDLE_MS, questions: QUESTIONS.length };
const ASKED_QUESTIONS = QUESTIONS.slice(0, QUESTION_COUNT);
const TIME_LIMIT_MS = computeTimeLimitMs(
  IDLE_MS,
  ASKED_QUESTIONS.map(({ speakingMs }) => speakingMs),
);

/** A request to the transcription service, as the conversation sent it, and what it came to. */
interface TranscriptionRequest {
  readonly wav: Uint8Array;
  readonly language: SessionLanguage;
  /**
   * How long the request waited for a silent inference, as the service told of it once it has
   * answered: null until then, and for a service that told of none. The conversation never reads
   * it.
   */
  silentInferenceWait: SilentInferenceWait | null;
  /**
   * What came back while the service took the request and transcribed it, as it told of it once it
   * has answered: null until then, and for a service that told of none. The conversation never
   * reads it.
   */
  memoryBroughtBack: MemoryBroughtBack | null;
}

/** How long a transcription took and what memory came back, or why it failed. */
type TimedTranscription =
  | {
      readonly ok: true;
      readonly ms: number;
      readonly memoryBroughtBack: MemoryBroughtBack | null;
    }
  | { readonly ok: false; readonly error: string };

/** A question asked after a pause: its transcription time, then that of the same request again. */
interface TurnTimes {
  readonly afterPauseMs: number | null;
  readonly again: TimedTranscription;
  /** How long the question's transcription waited for a silent inference of the service. */
  readonly silentInferenceWait: SilentInferenceWait | null;
  /** What came back while the service took the question's request and transcribed it. */
  readonly memoryBroughtBack: MemoryBroughtBack | null;
  /** The machine's load average over the last minute, as the turn ended. */
  readonly loadAverage: number | null;
}

/**
 * A question asked after a pause: its warm period, which it has from the moment the question
 * begins, and its times once they are measured.
 */
interface Turn {
  readonly warmPeriod: KeepWarmTurn;
  /** Null until the turn is done: a turn that throws never has them. */
  times: TurnTimes | null;
}

describe('questions asked after a pause', () => {
  it(
    `are transcribed with a median slowdown of at most ${String(AFTER_PAUSE_MARGIN_MS)} ms against the same audio again at once`,
    { timeout: TIME_LIMIT_MS },
    async ({ annotate }) => {
      if (!SETTINGS.ok) {
        throw new Error(SETTINGS.errors.join('; '));
      }
      const config = await fetchTestConfig();
      const session = new AbortController();
      const tempDir = makeTestTempDir();
      try {
        const questions: Uint8Array[] = [];
        for (const question of ASKED_QUESTIONS) {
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
        // Sees the request for a warm period that each question sends, and its answer.
        const keepWarmObserver = makeKeepWarmObserver();
        const observedTranscriber: Transcriber = {
          keepWarm: keepWarmObserver.observe(() => transcriber.keepWarm()),
          transcribe: async (wav, language) => {
            const request: TranscriptionRequest = {
              wav,
              language,
              silentInferenceWait: null,
              memoryBroughtBack: null,
            };
            sent.push(request);
            const transcription = await transcriber.transcribe(wav, language);
            if (transcription.ok) {
              request.silentInferenceWait = transcription.silentInference;
              request.memoryBroughtBack = transcription.memoryBroughtBack;
            }
            return transcription;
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

        // Each question asked, from the moment it begins, so that one that throws is still told.
        const turns: Turn[] = [];
        // What each turn says of itself, with its warm period, for the notice and the failures
        // alike. It is read once the turns are over, not as each ends: the answer to a request
        // for a warm period may come after its turn's transcription (see makeKeepWarmObserver).
        let turnDescriptions: string[];
        try {
          for (const [index, question] of ASKED_QUESTIONS.entries()) {
            const shownBefore = shown.length;
            const sentBefore = sent.length;
            await sleep(IDLE_MS);
            // The conversation sends its request for a warm period as the question begins, so the
            // turn begins here, after the pause and before the question (see makeKeepWarmObserver).
            const turn: Turn = { warmPeriod: keepWarmObserver.beginTurn(), times: null };
            turns.push(turn);
            await conversation.pushToTalk();
            await sleep(question.speakingMs);
            // The turn has ended once this resolves, its transcription included.
            await conversation.pushToTalk();
            const loadAverage = readLoadAverage();
            const request = sent.slice(sentBefore).at(-1) ?? null;
            turn.times = {
              afterPauseMs: findTranscriptionMs(shown.slice(shownBefore)),
              again: await fetchTimedTranscription(transcriber, request),
              silentInferenceWait: request?.silentInferenceWait ?? null,
              memoryBroughtBack: request?.memoryBroughtBack ?? null,
              loadAverage,
            };
            // Written as soon as it is measured, as the other end-to-end tests write what they find
            // (see own-source.ts), so that a run that exceeds the test's time limit, which gives no
            // notice, still shows the turns that it measured. The answer to the turn's request for
            // a warm period may not have come yet: its words then say so, and the notice, which
            // reads it once the turns are over, may tell more.
            process.stderr.write(`${describeTurn(index, turn)}\n`);
          }
        } finally {
          // Other work on the Mac slows the GPU down, so the load tells a slow turn apart from a
          // bug, and whether the warm period opened tells a service that was not kept warm from a
          // slow machine. Written even when a turn throws: that turn is told with its warm period
          // and no times.
          turnDescriptions = turns.map((turn, index) => describeTurn(index, turn));
          await annotate(
            `transcription after each pause, then of the same audio again at once: ` +
              `${turnDescriptions.join('; ') || 'no turn'}; ${describeLoad()}`,
          );
        }
        expect(shown.filter((event) => event.type === 'problem')).toEqual([]);
        const heard = shown.flatMap((event) => (event.type === 'heard' ? [event.text] : []));
        expect(heard).toHaveLength(ASKED_QUESTIONS.length);
        ASKED_QUESTIONS.forEach((question, turn) => {
          for (const word of question.keyWords) {
            expect(heard[turn]?.toLowerCase()).toContain(word);
          }
        });
        turns.forEach(({ times }, index) => {
          const description = turnDescriptions[index];
          expect(times?.afterPauseMs ?? null, description).not.toBeNull();
          expect(times?.again.ok, description).toBe(true);
        });
        const slowdownsMs = turns.flatMap(({ times }) => {
          const slowdownMs = times === null ? null : computeSlowdownMs(times);
          return slowdownMs === null ? [] : [slowdownMs];
        });
        expect(
          computeMedian(slowdownsMs),
          `median of the slowdowns ${slowdownsMs.join(', ')} ms, from ${turnDescriptions.join('; ')}`,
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
  return transcription.ok
    ? { ok: true, ms, memoryBroughtBack: transcription.memoryBroughtBack }
    : { ok: false, error: transcription.error };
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
 * of the same audio again, and in brackets whether its warm period opened, what its transcription
 * met of the service's silent inferences, the memory that came back while the silent inference
 * ran, while the question was transcribed and while the same audio was transcribed again, and the
 * load as the turn ended, as
 * "turn 2: 120 ms then 95 ms (warm period opened; waited 41 ms for the last silent inference,
 * which lasted 63 ms; memory during that silent inference: process_page_ins=0
 * process_minor_faults=310 host_swap_ins=12 host_decompressions=40210; memory during the question's
 * transcription: ...; memory during the same audio again: ...; load average 13.2)". A turn that was
 * not done, as it threw, has no times: "turn 3: not measured (warm period unknown: no answer yet)".
 */
function describeTurn(index: number, turn: Turn): string {
  const name = `turn ${String(index + 1)}`;
  const warmPeriod = turn.warmPeriod.describeWarmPeriod();
  if (turn.times === null) {
    return `${name}: not measured (${warmPeriod})`;
  }
  const { afterPauseMs, again, silentInferenceWait, memoryBroughtBack, loadAverage } = turn.times;
  const afterPause = afterPauseMs === null ? 'no time' : `${String(afterPauseMs)} ms`;
  const againTime = again.ok ? `${String(again.ms)} ms` : `failed (${again.error})`;
  const details = [
    warmPeriod,
    describeSilentInferenceWait(silentInferenceWait),
    // The silent inference has memory figures only when the service told of it.
    ...(silentInferenceWait === null
      ? []
      : [
          `memory during that silent inference: ${describeMemoryBroughtBack(silentInferenceWait.memoryBroughtBack)}`,
        ]),
    `memory during the question's transcription: ${describeMemoryBroughtBack(memoryBroughtBack)}`,
    // The transcription again has memory figures only when it succeeded.
    ...(again.ok
      ? [
          `memory during the same audio again: ${describeMemoryBroughtBack(again.memoryBroughtBack)}`,
        ]
      : []),
    describeLoad(loadAverage),
  ];
  return `${name}: ${afterPause} then ${againTime} (${details.join('; ')})`;
}
