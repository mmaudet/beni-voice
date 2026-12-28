import { type AudioFrame, FRAME_SAMPLES, MICROPHONE_SAMPLE_RATE } from '../audio/frames.ts';
import { applyGain, isGainDb, MAX_GAIN_DB } from '../audio/gain.ts';
import { LevelWindow } from '../audio/level.ts';
import type { MicrophoneInput, OutputSettings } from '../config.ts';
import type { SessionLanguage } from '../conversation/language.ts';
import type { Recorder, RobotBody } from '../conversation/ports.ts';
import { describeError } from '../errors.ts';
import { findMicrophoneProblem } from '../startup.ts';
import { ensureFullStop } from '../text.ts';
import type { AnswerOutput } from './answers.ts';
import type { CueOutput } from './cue.ts';
import { formatMeasurement, type Measurement } from './line.ts';
import { findMicrophoneRefusal, type MeasurementName, makeTriesRun } from './measurements.ts';
import type { VoiceMeter, WakeWordMeter } from './meters.ts';
import type { OwnVoiceCondition } from './own-voice-condition.ts';
import type { RangeCondition } from './range-condition.ts';
import type { TryKey } from './tries.ts';
import type { InOrder, RunStep, TriesRun } from './try-runner.ts';

/** What the session is given to hear with, to print with, and to keep the robot quiet with. */
export interface MeasuringPorts {
  /** The microphone that Beni's service uses. */
  readonly recorder: Recorder;
  readonly voice: VoiceMeter;
  readonly wakeWord: WakeWordMeter;
  /**
   * Beni's output, which says the listening cue for the measurement of its echo; null for a
   * measurement that has none to say. It says nothing until a try asks it to, and a run of that
   * measurement says the cue once for each try, and nothing else.
   */
  readonly cue: CueOutput | null;
  /**
   * Beni's output, which says the long answers for the measurement of the wake word over its own
   * voice, and tells of the audio that it sends to the robot; null for a measurement that has none
   * to say. It says nothing until a try asks it to, and a run of that measurement says one answer
   * for each try, and nothing else.
   */
  readonly answers: AnswerOutput | null;
  /**
   * The robot's body with the robot's output, null with the Mac's. Only its own voice wake-up is
   * used: the session lights nothing, and says nothing but the cue or the answers, through the
   * outputs above.
   */
  readonly robot: Pick<RobotBody, 'pauseOwnWakeUp' | 'resumeOwnWakeUp'> | null;
  /**
   * Prints one line of figures. It is the only way that a measurement leaves the session: no file
   * is written, nothing is logged, and nothing that the microphone hears is kept.
   */
  readonly print: (line: string) => void;
  /** Tells the operator what is not a figure: what is measured, and what went wrong around it. */
  readonly say: (message: string) => void;
  /**
   * Reads the operator's keys, which drive the tries: it calls `onKey` for each key that is pressed,
   * and is over once the signal aborts, or the operator quits, as Ctrl-C does at a terminal. The
   * plain measuring reads none.
   */
  readonly keys: KeyReader;
}

/** Reads the operator's keys, as the ports of the session say. */
export type KeyReader = (onKey: (key: TryKey) => void, signal: AbortSignal) => Promise<void>;

/** What the operator runs in tries, instead of reading the half-second lines. */
export interface TriesOptions {
  /** Which measurement the tries are of. */
  readonly measurement: MeasurementName;
  /** How many tries the run is of: those that are cut are not among them. */
  readonly count: number;
  /** Where Beni speaks, which the label of the figures says. */
  readonly output: OutputSettings['kind'];
  /** The session's language, in which the operator says the wake phrase. */
  readonly language: SessionLanguage;
  /** How much silence ends a question, as the question's settings have it. */
  readonly questionSilenceMs: number;
  /**
   * For the range, the conditions that it is run at, in order, which the operator states: `count`
   * tries at each. The other measurements have none.
   */
  readonly conditions?: readonly RangeCondition[];
  /**
   * For the wake word over Beni's own voice, the conditions that it is run at, in order, which the
   * operator states: `count` tries at each. The other measurements have none.
   */
  readonly ownVoiceConditions?: readonly OwnVoiceCondition[];
}

export interface MeasuringOptions {
  /** Whose microphone it is, which the words of a refusal depend on. */
  readonly microphone: MicrophoneInput;
  /** The trial gain, in whole dB from 0 to 24, applied to the frames before the readings. */
  readonly gainDb: number;
  /** Stops the session, as a person or a signal does, which resumes the robot's own wake-up. */
  readonly signal: AbortSignal;
  /** How long the microphone is listened to before the measuring begins; the startup's by default. */
  readonly probeMs?: number;
  /** Measures in tries, which the operator drives with the keys; the half-second lines without. */
  readonly tries?: TriesOptions;
}

/** How the session ended: stopped as asked, or why it could not start or go on. */
export type MeasuringResult =
  { readonly ok: true } | { readonly ok: false; readonly error: string };

/** A half second of the microphone's audio, in samples. */
const HALF_SECOND_SAMPLES = MICROPHONE_SAMPLE_RATE / 2;

/**
 * How much audio may wait for the detectors, as in the conversation's listening: the frames wait in
 * memory, so a detector that hangs would hold the whole of the microphone's audio for as long as
 * the session ran. A detector takes about a millisecond for a frame, so it is nowhere near.
 */
const BEHIND_LIMIT_MS = 10_000;
const BEHIND_LIMIT_FRAMES = Math.ceil(
  (BEHIND_LIMIT_MS * MICROPHONE_SAMPLE_RATE) / (FRAME_SAMPLES * 1000),
);

/**
 * Measures what Beni's ears hear through the microphone, and prints a line of figures for each half
 * second of audio: the level, and the highest probability of speech and score for "Hé Beni" that
 * the detectors read. Numbers only: nothing is kept past the figures of the half second under way.
 *
 * The audio is the clock, as it is in the conversation: a half second closes at the frame that
 * completes 8000 samples more, so that the lines do not drift from the audio however late the
 * detectors run, and are the same for the same audio.
 *
 * With `tries`, it measures one thing at a time instead, in tries that the operator's keys drive:
 * a line of figures for each try as it ends, and a summary after the last try of a run (see
 * try-runner.ts), which the range gives for each of its conditions, and then the line of the
 * largest gain (see range-series.ts). Only the wake word detector reads every frame then, and what
 * a try needs of the voice detector it asks for itself. A try may ask the output for what it
 * measures, as the echo of the cue does by having Beni say the cue, and the wake word over Beni's
 * own voice by having it say its answers, and is told what the output does in its place among the
 * frames, as it is told of the keys. The conversation's guard of Beni's own voice is not touched:
 * the wake word detector reads every frame here, Beni's voice included, and what it reads is
 * printed, not acted on. The gain, the privacy and the robot's wake-up are the same.
 *
 * With the robot's output, the robot's own voice wake-up is paused before the first line and
 * resumed on every way out: a stop, an interrupt, a failure, a refusal. The session refuses to
 * start, with why, when the Mac's microphone is asked to measure what only the robot's can, as the
 * range, before it touches anything; when the microphone is not ready; or when the wake-up cannot
 * be paused: the robot's own assistant may answer to "Hé Beni" too, as next to the real robot, on
 * 2026-12-20, it changed its posture by itself once with the wake-up on (#159, see
 * robot-wake-up.ts).
 */
export async function runMeasuringSession(
  ports: MeasuringPorts,
  options: MeasuringOptions,
): Promise<MeasuringResult> {
  const { robot } = ports;
  const { gainDb, signal } = options;
  // A call, as the stop may come while the session awaits, which a check of the flag would not see.
  const wasStopped = (): boolean => signal.aborted;
  if (!isGainDb(gainDb)) {
    return {
      ok: false,
      error:
        `The trial gain is a whole number of dB from 0 to ${String(MAX_GAIN_DB)}, ` +
        `not ${String(gainDb)}.`,
    };
  }
  // A measurement that is not run through this microphone is refused before anything is touched:
  // the microphone is not started, and the robot is not asked for anything.
  const refusal =
    options.tries === undefined
      ? null
      : findMicrophoneRefusal(options.tries.measurement, options.microphone);
  if (refusal !== null) {
    return { ok: false, error: refusal };
  }
  if (wasStopped()) {
    return { ok: true };
  }
  const problem = await findMicrophoneProblem(ports.recorder, options.microphone, options.probeMs);
  if (problem !== null) {
    return { ok: false, error: problem };
  }
  if (wasStopped()) {
    return { ok: true };
  }
  let pauseAsked = false;
  let pauseRefused = false;
  try {
    if (robot !== null) {
      pauseAsked = true;
      const paused = await robot.pauseOwnWakeUp();
      if (!paused.ok) {
        pauseRefused = true;
        return {
          ok: false,
          error:
            `The robot's own voice wake-up could not be paused (${paused.error}): the robot's ` +
            "own assistant may answer to Beni's wake phrase, so nothing is measured.",
        };
      }
    }
    if (wasStopped()) {
      return { ok: true };
    }
    return await listenAndPrint(ports, options);
  } finally {
    if (robot !== null && pauseAsked) {
      const resumed = await robot.resumeOwnWakeUp();
      // A refused pause may follow a pause that went through, so the resume is asked for all the
      // same, and its own refusal is not worth a word: the refusal of the pause has been told.
      if (!resumed.ok && !pauseRefused) {
        ports.say(
          `The robot's own voice wake-up could not be resumed: ${resumed.error}. ` +
            'It stays paused until beni-voice, or this command, next stops.',
        );
      }
    }
  }
}

/**
 * What the session does with what it hears, whichever it measures: the half-second lines, or the
 * tries. It is told of each frame once the trial gain is applied, and of each key.
 */
interface MeasuringMode {
  /** What the operator is told as the measuring begins. */
  readonly description: string;
  /** What the operator is told after it, such as why a figure is not given: one notice for each. */
  readonly notes: readonly string[];
  /** Hears the next frame, and says how the session goes on, which a failure of a detector ends. */
  hear(frame: AudioFrame): Promise<RunStep>;
  /** Hears a key, if keys drive what is measured; null for a measuring that reads none. */
  readonly press: ((key: TryKey) => void) | null;
}

/**
 * Something that happened outside the audio, which takes its place among the frames: the end of a
 * cue that Beni said, for one. It is run once the frames that came before it have been read.
 */
type Occurrence = () => void;

const GO_ON: RunStep = { kind: 'go-on' };

/**
 * Starts the microphone, and goes on until it is stopped, or fails. The recording is dropped on
 * every way out, with what it still holds.
 */
async function listenAndPrint(
  ports: MeasuringPorts,
  options: MeasuringOptions,
): Promise<MeasuringResult> {
  const { recorder, say } = ports;
  const { gainDb, signal } = options;
  const heard = new WaitingQueue<AudioFrame | TryKey | Occurrence>(BEHIND_LIMIT_FRAMES);
  /** What the session comes to, as soon as it ends: a stop, a loss or a failure, the first. */
  const ending = Promise.withResolvers<MeasuringResult>();
  let isOver = false;
  // A call, as the end may come while the session awaits, which a check of the flag would not see.
  const hasEnded = (): boolean => isOver;
  const end = (result: MeasuringResult): void => {
    if (!isOver) {
      isOver = true;
      heard.close();
      ending.resolve(result);
    }
  };
  const fail = (reason: string): void => {
    end({ ok: false, error: `Measuring stopped: ${ensureFullStop(reason)}` });
  };
  const stop = (): void => {
    end({ ok: true });
  };
  const keysEnding = new AbortController();
  /**
   * Takes in a frame, a key or an occurrence, and fails the session if the detectors are too far
   * behind.
   */
  const push = (sound: AudioFrame | TryKey | Occurrence): void => {
    if (!heard.push(sound)) {
      fail(`the detectors are ${String(BEHIND_LIMIT_MS / 1000)} s behind the microphone`);
    }
  };

  /**
   * Reads the frames, the keys and the occurrences in turn, in the order that they came, until the
   * session is over. Nobody waits for it, so a detector that hangs holds up nothing: the end does
   * not wait for the reading in flight, and what the reading gives after the end is dropped.
   */
  const readAll = async (mode: MeasuringMode): Promise<void> => {
    for (;;) {
      const sound = await heard.next();
      if (sound === null || hasEnded()) {
        return;
      }
      if (typeof sound === 'string') {
        mode.press?.(sound);
        continue;
      }
      if (typeof sound === 'function') {
        sound();
        continue;
      }
      const step = await mode.hear(applyGain(sound, gainDb));
      if (hasEnded()) {
        return;
      }
      if (step.kind === 'failed') {
        fail(step.error);
        return;
      }
      if (step.kind === 'done') {
        stop();
        return;
      }
    }
  };

  signal.addEventListener('abort', stop, { once: true });
  try {
    if (options.tries !== undefined) {
      // The keys are read from before the microphone starts, so that none is missed. Once the
      // operator quits, as Ctrl-C does at a terminal, there is nothing left to drive the tries.
      ports.keys(push, keysEnding.signal).then(
        () => {
          stop();
        },
        (error: unknown) => {
          fail(describeError(error));
        },
      );
    }
    const started = await recorder.start(push, (reason) => {
      fail(`the microphone stopped (${reason})`);
    });
    if (!started.ok) {
      return {
        ok: false,
        error: `The microphone did not start: ${ensureFullStop(started.error)}`,
      };
    }
    try {
      if (signal.aborted) {
        stop();
      }
      if (!hasEnded()) {
        const mode =
          options.tries === undefined
            ? makeLinesMode(ports, options, hasEnded)
            : makeTriesMode(ports, options, options.tries, { hasEnded, inOrder: push });
        say(mode.description);
        for (const note of mode.notes) {
          say(note);
        }
        readAll(mode).catch((error: unknown) => {
          fail(describeError(error));
        });
      }
      return await ending.promise;
    } finally {
      await started.recording.discard();
    }
  } finally {
    signal.removeEventListener('abort', stop);
    keysEnding.abort();
  }
}

/**
 * Makes the mode that reads each frame by both detectors, and prints a line of figures for each
 * half second.
 */
function makeLinesMode(
  { voice, wakeWord, print }: MeasuringPorts,
  options: MeasuringOptions,
  hasEnded: () => boolean,
): MeasuringMode {
  const voiceMetering = voice.start();
  const wakeWordMetering = wakeWord.start();
  const halfSeconds = new HalfSeconds();
  return {
    description: describeMeasuring(options),
    notes: [],
    press: null,
    hear: async (frame) => {
      const voiceFigures = await voiceMetering.read(frame);
      if (hasEnded()) {
        return GO_ON;
      }
      if (!voiceFigures.ok) {
        return { kind: 'failed', error: voiceFigures.error };
      }
      const wakeWordFigures = await wakeWordMetering.read(frame);
      if (hasEnded()) {
        return GO_ON;
      }
      if (!wakeWordFigures.ok) {
        return { kind: 'failed', error: wakeWordFigures.error };
      }
      const closedHalfSecond = halfSeconds.add(
        frame,
        voiceFigures.probability,
        wakeWordFigures.score,
      );
      if (closedHalfSecond !== null) {
        print(formatMeasurement(closedHalfSecond));
      }
      return GO_ON;
    },
  };
}

/**
 * Makes the mode that reads the wake word detector's figures for each frame, in one stretch for
 * the whole run, and hands them with the frame to the runner of the tries, which the keys drive.
 * What happens outside the audio, which a try is told of, comes among the frames by `inOrder`.
 */
function makeTriesMode(
  { voice, wakeWord, cue, answers, print, say }: MeasuringPorts,
  options: MeasuringOptions,
  tries: TriesOptions,
  { hasEnded, inOrder }: { hasEnded: () => boolean; inOrder: InOrder },
): MeasuringMode {
  const run = makeTriesRun(
    tries.measurement,
    {
      voice,
      wakeWord,
      cue,
      answers,
      language: tries.language,
      questionSilenceMs: tries.questionSilenceMs,
      conditions: tries.conditions ?? [],
      ownVoiceConditions: tries.ownVoiceConditions ?? [],
    },
    {
      count: tries.count,
      output: tries.output,
      microphone: options.microphone,
      gainDb: options.gainDb,
      print,
      say,
      inOrder,
      hasEnded,
    },
  );
  const wakeWordMetering = wakeWord.start();
  return {
    description: describeTries(options, run),
    notes: run.notes,
    press: (key) => {
      run.press(key);
    },
    hear: async (frame) => {
      const figures = await wakeWordMetering.read(frame);
      if (hasEnded()) {
        return GO_ON;
      }
      if (!figures.ok) {
        return { kind: 'failed', error: figures.error };
      }
      return run.hear({ frame, woke: figures.woke, score: figures.score });
    },
  };
}

/** What the operator is told of the microphone and the gain, as the measuring begins. */
function describeListening({ microphone, gainDb }: MeasuringOptions): string {
  const whose = microphone === 'robot' ? "the robot's microphone" : "the Mac's microphone";
  const gain = gainDb === 0 ? 'no trial gain' : `a trial gain of ${String(gainDb)} dB`;
  return `through ${whose}, with ${gain}`;
}

/** What the operator is told as the half-second lines begin. */
function describeMeasuring(options: MeasuringOptions): string {
  return (
    `Measuring what Beni hears ${describeListening(options)}. ` +
    'One line per half second; Ctrl-C stops.'
  );
}

/** What the operator is told as the tries begin: what is measured, and which keys drive it. */
function describeTries(options: MeasuringOptions, { name, extent, asks }: TriesRun): string {
  return (
    `Measuring the ${name} ${describeListening(options)}, ${extent}. ` +
    `Press Enter to start a try, and ${asks}; Space cuts the try under way; Ctrl-C stops.`
  );
}

/**
 * The figures of the half second under way, which closes at the frame that completes it. They are
 * all that is kept of the frames: the sums of the level, and the highest probability and score.
 */
class HalfSeconds {
  readonly #level = new LevelWindow();
  #frames = 0;
  #closed = 0;
  #probability = 0;
  #score = 0;

  /** Adds the frame's figures, and gives the half second's measurement if the frame completes it. */
  add(frame: AudioFrame, probability: number, score: number): Measurement | null {
    this.#level.add(frame);
    this.#probability = Math.max(this.#probability, probability);
    this.#score = Math.max(this.#score, score);
    this.#frames += 1;
    if (this.#frames * FRAME_SAMPLES < (this.#closed + 1) * HALF_SECOND_SAMPLES) {
      return null;
    }
    this.#closed += 1;
    const measurement = {
      seconds: this.#closed / 2,
      level: this.#level.take(),
      probability: this.#probability,
      score: this.#score,
    };
    this.#probability = 0;
    this.#score = 0;
    return measurement;
  }
}

/**
 * What the session has heard and has not read yet, oldest first, up to a limit: the frames, and the
 * operator's keys, which come between them in the order that they were heard, so that a key acts
 * where the audio was when it was pressed. A queue that goes over its limit, or that is closed,
 * drops what it holds and takes no more: nothing is kept.
 */
class WaitingQueue<T> {
  readonly #limit: number;
  #waiting: T[] = [];
  #resolveNext: ((item: T | null) => void) | null = null;
  #closed = false;

  constructor(limit: number) {
    this.#limit = limit;
  }

  /** Adds the item; false when that took the queue over its limit, which closed it. */
  push(item: T): boolean {
    if (this.#closed) {
      return true;
    }
    if (this.#resolveNext !== null) {
      const resolve = this.#resolveNext;
      this.#resolveNext = null;
      resolve(item);
      return true;
    }
    this.#waiting.push(item);
    if (this.#waiting.length > this.#limit) {
      this.close();
      return false;
    }
    return true;
  }

  /** Gives the oldest item, as soon as there is one, or null once the queue is closed. */
  next(): Promise<T | null> {
    if (this.#closed) {
      return Promise.resolve(null);
    }
    const item = this.#waiting.shift();
    if (item !== undefined) {
      return Promise.resolve(item);
    }
    return new Promise((resolve) => {
      this.#resolveNext = resolve;
    });
  }

  close(): void {
    this.#closed = true;
    this.#waiting = [];
    this.#resolveNext?.(null);
    this.#resolveNext = null;
  }
}
