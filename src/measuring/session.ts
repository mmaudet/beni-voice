import { type AudioFrame, FRAME_SAMPLES, MICROPHONE_SAMPLE_RATE } from '../audio/frames.ts';
import { applyGain, isGainDb, MAX_GAIN_DB } from '../audio/gain.ts';
import { LevelWindow } from '../audio/level.ts';
import type { MicrophoneInput } from '../config.ts';
import type { Recorder, RobotBody } from '../conversation/ports.ts';
import { describeError } from '../errors.ts';
import { findMicrophoneProblem } from '../startup.ts';
import { ensureFullStop } from '../text.ts';
import { formatMeasurement, type Measurement } from './line.ts';
import type { VoiceMeter, WakeWordMeter } from './meters.ts';

/** What the session is given to hear with, to print with, and to keep the robot quiet with. */
export interface MeasuringPorts {
  /** The microphone that Beni's service uses. */
  readonly recorder: Recorder;
  readonly voice: VoiceMeter;
  readonly wakeWord: WakeWordMeter;
  /**
   * The robot's body with the robot's output, null with the Mac's. Only its own voice wake-up is
   * used: the session says and lights nothing.
   */
  readonly robot: Pick<RobotBody, 'pauseOwnWakeUp' | 'resumeOwnWakeUp'> | null;
  /**
   * Prints one line of figures. It is the only way that a measurement leaves the session: no file
   * is written, nothing is logged, and no audio is kept.
   */
  readonly print: (line: string) => void;
  /** Tells the operator what is not a figure: what is measured, and what went wrong around it. */
  readonly say: (message: string) => void;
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
 * With the robot's output, the robot's own voice wake-up is paused before the first line and
 * resumed on every way out: a stop, an interrupt, a failure, a refusal. The session refuses to
 * start, with why, when the microphone is not ready, or the wake-up cannot be paused: the robot's
 * own assistant may answer to "Hé Beni" too, as next to the real robot, on 2026-12-20, it changed
 * its posture by itself once with the wake-up on (#159, see robot-wake-up.ts).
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
 * Starts the microphone, and goes on until it is stopped, or fails. The recording is dropped on
 * every way out, with what it still holds.
 */
async function listenAndPrint(
  ports: MeasuringPorts,
  options: MeasuringOptions,
): Promise<MeasuringResult> {
  const { recorder, voice, wakeWord, print, say } = ports;
  const { gainDb, signal } = options;
  const frames = new FrameQueue(BEHIND_LIMIT_FRAMES);
  /** What the session comes to, as soon as it ends: a stop, a loss or a failure, the first. */
  const ending = Promise.withResolvers<MeasuringResult>();
  let isOver = false;
  // A call, as the end may come while the session awaits, which a check of the flag would not see.
  const hasEnded = (): boolean => isOver;
  const end = (result: MeasuringResult): void => {
    if (!isOver) {
      isOver = true;
      frames.close();
      ending.resolve(result);
    }
  };
  const fail = (reason: string): void => {
    end({ ok: false, error: `Measuring stopped: ${ensureFullStop(reason)}` });
  };
  const stop = (): void => {
    end({ ok: true });
  };

  /**
   * Reads the frames in turn, each by both detectors, until the session is over. Nobody waits for
   * it, so a detector that hangs holds up nothing: the end does not wait for the reading in flight,
   * and what the reading gives after the end is dropped.
   */
  const readAndPrint = async (): Promise<void> => {
    const voiceMetering = voice.start();
    const wakeWordMetering = wakeWord.start();
    const halfSeconds = new HalfSeconds();
    for (;;) {
      const frame = await frames.next();
      if (frame === null || hasEnded()) {
        return;
      }
      const heard = applyGain(frame, gainDb);
      const voiceFigures = await voiceMetering.read(heard);
      if (hasEnded()) {
        return;
      }
      if (!voiceFigures.ok) {
        fail(voiceFigures.error);
        return;
      }
      const wakeWordFigures = await wakeWordMetering.read(heard);
      if (hasEnded()) {
        return;
      }
      if (!wakeWordFigures.ok) {
        fail(wakeWordFigures.error);
        return;
      }
      const measurement = halfSeconds.add(heard, voiceFigures.probability, wakeWordFigures.score);
      if (measurement !== null) {
        print(formatMeasurement(measurement));
      }
    }
  };

  signal.addEventListener('abort', stop, { once: true });
  try {
    const started = await recorder.start(
      (frame) => {
        if (!frames.push(frame)) {
          fail(`the detectors are ${String(BEHIND_LIMIT_MS / 1000)} s behind the microphone`);
        }
      },
      (reason) => {
        fail(`the microphone stopped (${reason})`);
      },
    );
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
        say(describeMeasuring(options));
        readAndPrint().catch((error: unknown) => {
          fail(describeError(error));
        });
      }
      return await ending.promise;
    } finally {
      await started.recording.discard();
    }
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

/** What the operator is told as the measuring begins. */
function describeMeasuring({ microphone, gainDb }: MeasuringOptions): string {
  const whose = microphone === 'robot' ? "the robot's microphone" : "the Mac's microphone";
  const gain = gainDb === 0 ? 'no trial gain' : `a trial gain of ${String(gainDb)} dB`;
  return (
    `Measuring what Beni hears through ${whose}, with ${gain}. ` +
    'One line per half second; Ctrl-C stops.'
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
 * The frames that the detectors have not read yet, oldest first, up to a limit. A queue that goes
 * over its limit, or that is closed, drops what it holds and takes no more: nothing is kept.
 */
class FrameQueue {
  readonly #limit: number;
  #waiting: AudioFrame[] = [];
  #resolveNext: ((frame: AudioFrame | null) => void) | null = null;
  #closed = false;

  constructor(limit: number) {
    this.#limit = limit;
  }

  /** Adds the frame; false when that took the queue over its limit, which closed it. */
  push(frame: AudioFrame): boolean {
    if (this.#closed) {
      return true;
    }
    if (this.#resolveNext !== null) {
      const resolve = this.#resolveNext;
      this.#resolveNext = null;
      resolve(frame);
      return true;
    }
    this.#waiting.push(frame);
    if (this.#waiting.length > this.#limit) {
      this.close();
      return false;
    }
    return true;
  }

  /** Gives the oldest frame, as soon as there is one, or null once the queue is closed. */
  next(): Promise<AudioFrame | null> {
    if (this.#closed) {
      return Promise.resolve(null);
    }
    const frame = this.#waiting.shift();
    if (frame !== undefined) {
      return Promise.resolve(frame);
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
