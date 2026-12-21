import { type AudioFrame, FRAME_SAMPLES } from '../audio/frames.ts';
import type {
  BodyCommandResult,
  FrameListener,
  LossListener,
  Recorder,
  RecorderStart,
} from '../conversation/ports.ts';
import type {
  VoiceFigures,
  VoiceMeter,
  VoiceMetering,
  WakeWordFigures,
  WakeWordMeter,
  WakeWordMetering,
} from './meters.ts';
import { type MeasuringResult, runMeasuringSession } from './session.ts';

// What the tests of the measuring session share: its ports, scripted, and the rig that runs the
// session through them and tells what they were asked. The audio is the session's clock, as it is
// the conversation's, so none of it needs a clock: the microphone says what time it is.

/** A frame whose samples are all the same. */
export function frameOf(sample: number): AudioFrame {
  return new Int16Array(FRAME_SAMPLES).fill(sample);
}

export function framesOf(sample: number, count: number): AudioFrame[] {
  return Array.from({ length: count }, () => frameOf(sample));
}

/** A frame of silence but for one loud sample, which has a high peak and a low RMS. */
export function frameWithOneSample(sample: number): AudioFrame {
  const frame = new Int16Array(FRAME_SAMPLES);
  frame[0] = sample;
  return frame;
}

/**
 * The microphone, whose audio is scripted. The first start is the probe's, which hears frames that
 * are not silence, as a microphone that works gives; each later start hands out the audio of the
 * test, as the microphone starts. Frames and the loss of the microphone can then be given by hand.
 */
export class ScriptedMicrophone implements Recorder {
  probe: readonly AudioFrame[] = [frameOf(100)];
  audio: readonly AudioFrame[] = [];
  /** The start that fails, counted from 1, and why. */
  failure: { readonly onStart: number; readonly error: string } | null = null;
  /** Called as each start begins, with its number counted from 1. */
  onStart: (start: number) => void = () => undefined;
  starts = 0;
  readonly #events: string[];
  #listeners: {
    readonly onFrame: FrameListener;
    readonly onLost: LossListener | undefined;
  } | null = null;

  constructor(events: string[]) {
    this.#events = events;
  }

  start(onFrame: FrameListener, onLost?: LossListener): Promise<RecorderStart> {
    this.starts += 1;
    this.#events.push('microphone starts');
    this.onStart(this.starts);
    if (this.failure?.onStart === this.starts) {
      return Promise.resolve({ ok: false, error: this.failure.error });
    }
    for (const frame of this.starts === 1 ? this.probe : this.audio) {
      onFrame(frame);
    }
    this.#listeners = { onFrame, onLost };
    return Promise.resolve({
      ok: true,
      recording: {
        stop: () => {
          this.#events.push('microphone stops');
          return Promise.resolve({ ok: true });
        },
        discard: () => {
          this.#events.push('microphone is discarded');
          return Promise.resolve();
        },
      },
    });
  }

  /** The microphone hands out a frame, as it does while it records. */
  hear(frame: AudioFrame): void {
    this.#listeners?.onFrame(frame);
  }

  /** The microphone stops on its own. */
  lose(reason: string): void {
    this.#listeners?.onLost?.(reason);
  }
}

/** The voice detector's figures, frame by frame, with the frames that it was given. */
export class ScriptedVoice implements VoiceMeter {
  started = 0;
  readonly seen: AudioFrame[] = [];
  /** The probability that each frame reads, by its number from 0; a frame past the list reads 0. */
  probabilities: readonly number[] = [];
  /** Takes the place of the figures of a frame, by its number from 0, when it gives any. */
  override: (index: number) => Promise<VoiceFigures> | undefined = () => undefined;

  start(): VoiceMetering {
    this.started += 1;
    return {
      read: (frame) => {
        const index = this.seen.length;
        this.seen.push(frame);
        const probability = this.probabilities[index] ?? 0;
        return (
          this.override(index) ??
          Promise.resolve({
            ok: true,
            probability,
            activity: probability >= 0.5 ? 'speech' : 'silence',
          })
        );
      },
    };
  }
}

/** The wake word detector's figures, frame by frame, with the frames that it was given. */
export class ScriptedWakeWord implements WakeWordMeter {
  /** What the detector says its debounce is, in ms: the real one's, which is 2 s. */
  debounceMs = 2000;
  started = 0;
  readonly seen: AudioFrame[] = [];
  /** The score that each frame reads, by its number from 0; a frame past the list reads 0. */
  scores: readonly number[] = [];
  override: (index: number) => Promise<WakeWordFigures> | undefined = () => undefined;

  start(): WakeWordMetering {
    this.started += 1;
    return {
      read: (frame) => {
        const index = this.seen.length;
        this.seen.push(frame);
        const score = this.scores[index] ?? 0;
        return this.override(index) ?? Promise.resolve({ ok: true, score, woke: score >= 0.5 });
      },
    };
  }
}

/** The session's ports and what they were told, in the order that they were told it. */
export class Rig {
  /** What the ports were asked, and what they printed, in order: lines show as "line". */
  readonly events: string[] = [];
  readonly lines: string[] = [];
  readonly notices: string[] = [];
  readonly microphone = new ScriptedMicrophone(this.events);
  readonly voice = new ScriptedVoice();
  readonly wakeWord = new ScriptedWakeWord();
  readonly stop = new AbortController();
  /** What the robot's body answers to the pause and to the resume. */
  paused: BodyCommandResult = { ok: true };
  resumed: BodyCommandResult = { ok: true };
  /** Called with all the lines after each one is printed, as a person who watches them would. */
  afterEachLine: (lines: readonly string[]) => void = () => undefined;
  /** Called as the robot's own wake-up is paused. */
  onPause: () => void = () => undefined;
  readonly #hasRobot: boolean;

  constructor(output: 'robot' | 'mac' = 'robot') {
    this.#hasRobot = output === 'robot';
  }

  /** A person stops the session after the given number of lines. */
  stopAfterLines(count: number): void {
    this.afterEachLine = (lines) => {
      if (lines.length === count) {
        this.stop.abort();
      }
    };
  }

  run(options: { gainDb?: number; microphone?: 'mac' | 'robot' } = {}): Promise<MeasuringResult> {
    return runMeasuringSession(
      {
        recorder: this.microphone,
        voice: this.voice,
        wakeWord: this.wakeWord,
        robot: this.#hasRobot
          ? {
              pauseOwnWakeUp: () => {
                this.events.push('pause');
                this.onPause();
                return Promise.resolve(this.paused);
              },
              resumeOwnWakeUp: () => {
                this.events.push('resume');
                return Promise.resolve(this.resumed);
              },
            }
          : null,
        print: (line) => {
          this.events.push('line');
          this.lines.push(line);
          this.afterEachLine(this.lines);
        },
        say: (message) => {
          this.events.push('notice');
          this.notices.push(message);
        },
      },
      {
        microphone: options.microphone ?? 'robot',
        gainDb: options.gainDb ?? 0,
        signal: this.stop.signal,
        probeMs: 0,
      },
    );
  }
}

/** Why the session did not measure, or a failure of the test when it did. */
export function reasonOf(result: MeasuringResult): string {
  if (result.ok) {
    throw new Error('the session was expected to refuse, and it measured');
  }
  return result.error;
}
