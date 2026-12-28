import { type AudioFrame, FRAME_SAMPLES } from '../audio/frames.ts';
import type {
  BodyCommandResult,
  FrameListener,
  LossListener,
  Recorder,
  RecorderStart,
} from '../conversation/ports.ts';
import type { AnswerOutput, AnswerSaid } from './answers.ts';
import type { CueOutput, CueSaid } from './cue.ts';
import type {
  VoiceFigures,
  VoiceMeter,
  VoiceMetering,
  WakeWordFigures,
  WakeWordMeter,
  WakeWordMetering,
} from './meters.ts';
import { type MeasuringResult, runMeasuringSession, type TriesOptions } from './session.ts';
import type { TryKey } from './tries.ts';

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
 * The probabilities that a stretch of frames reads, written one character for each frame: s is a
 * frame that the voice detector reads as speech, and any other character one that it reads as
 * silence.
 */
export function reads(pattern: string): number[] {
  return Array.from(pattern, (character) => (character === 's' ? 0.9 : 0));
}

/** The silence that ends a question, 0.8 s, which is 25 frames, written as a stretch of frames is. */
export const QUESTION_SILENCE = '.'.repeat(25);

/**
 * The operator's keys, which the session reads as they are pressed. The microphone presses them
 * between the frames of its audio, so that each comes where the audio is when it is pressed.
 */
export class ScriptedOperator {
  /** How many times the session has started to read the keys, and whether the reading is over. */
  reads = 0;
  isOver = false;
  #onKey: ((key: TryKey) => void) | null = null;
  #quit: (() => void) | null = null;

  read(onKey: (key: TryKey) => void, signal: AbortSignal): Promise<void> {
    this.reads += 1;
    this.#onKey = onKey;
    return new Promise((resolve) => {
      const end = (): void => {
        this.isOver = true;
        resolve();
      };
      this.#quit = end;
      signal.addEventListener('abort', end, { once: true });
    });
  }

  press(key: TryKey): void {
    this.#onKey?.(key);
  }

  /** The operator quits, as Ctrl-C does at a terminal, which ends the reading of the keys. */
  quit(): void {
    this.#quit?.();
  }
}

/** In the sounds of the microphone, where the cue that was asked for begins to sound. */
export interface CueSounding {
  readonly sounding: true;
}

/** A cue that was asked for and is not said yet. */
interface AskedCue {
  readonly onSounding: () => void;
  readonly resolve: (said: CueSaid) => void;
  isSounding: boolean;
}

/**
 * Beni's output, as the measurement of the cue says the cue through it. The cue is asked for, and
 * begins to sound and is said where the audio says so, which a `CueSounding` and a `CueSaid` among
 * the sounds of the microphone do: the oldest cue that was asked for and does not sound yet is
 * then told that it sounds, and the oldest that is not said yet is said as the sound tells. A cue
 * that is cut is silenced at once, which says it as not said to its end.
 */
export class ScriptedCue implements CueOutput {
  noTakeBecause: string | null = null;
  /** How many times the cue was asked for, and how many times it was cut. */
  says = 0;
  cuts = 0;
  readonly #events: string[];
  /** The cues that were asked for and are not said yet, oldest first. */
  readonly #asked: AskedCue[] = [];
  /** What the audio said of a cue that was not asked for yet, which the next one is said as. */
  readonly #early: CueSaid[] = [];
  /** How many times the audio said that a cue sounds before one was asked for. */
  #earlySoundings = 0;

  constructor(events: string[]) {
    this.#events = events;
  }

  say(onSounding: () => void): Promise<CueSaid> {
    this.says += 1;
    this.#events.push('cue says');
    const early = this.#early.shift();
    if (early !== undefined) {
      return Promise.resolve(early);
    }
    return new Promise((resolve) => {
      const asked = { onSounding, resolve, isSounding: false };
      this.#asked.push(asked);
      if (this.#earlySoundings > 0) {
        this.#earlySoundings -= 1;
        asked.isSounding = true;
        onSounding();
      }
    });
  }

  cut(): void {
    this.cuts += 1;
    this.#events.push('cue is cut');
    this.#asked.shift()?.resolve({ ok: false, error: 'the cue was cut' });
  }

  /** The audio comes to where the oldest cue that was asked for begins to sound. */
  begins(): void {
    const unsounding = this.#asked.find(({ isSounding }) => !isSounding);
    if (unsounding === undefined) {
      this.#earlySoundings += 1;
    } else {
      unsounding.isSounding = true;
      unsounding.onSounding();
    }
  }

  /** The audio comes to the end of the oldest cue that was asked for, which is said as told. */
  isSaid(said: CueSaid): void {
    const asked = this.#asked.shift();
    if (asked === undefined) {
      this.#early.push(said);
    } else {
      asked.resolve(said);
    }
  }
}

/** In the sounds of the microphone, a frame of the answer that goes to the robot, as the output tells it. */
export interface AnswerSent {
  readonly sent: Uint8Array;
}

/** In the sounds of the microphone, where the answer that was asked for is said, or fails to be. */
export interface AnswerEnded {
  readonly answerEnded: AnswerSaid;
}

/** An answer that was asked for and is not said yet. */
interface AskedAnswer {
  readonly onSent: (frame: Uint8Array) => void;
  readonly resolve: (said: AnswerSaid) => void;
}

/**
 * Beni's output, as the measurement of its own voice says its answers through it. An answer is asked
 * for, and its frames go to the robot and it is said where the audio says so, which an `AnswerSent`
 * and an `AnswerEnded` among the sounds of the microphone do: the oldest answer that was asked for
 * is told of each frame, and said as the sound tells. An answer that is cut is silenced at once,
 * which says it as not said to its end.
 */
export class ScriptedAnswers implements AnswerOutput {
  count = 5;
  /** The index of each answer that was asked for, in order, and how many times one was cut. */
  readonly says: number[] = [];
  cuts = 0;
  readonly #events: string[];
  /** The answers that were asked for and are not said yet, oldest first. */
  readonly #asked: AskedAnswer[] = [];

  constructor(events: string[]) {
    this.#events = events;
  }

  say(index: number, onSent: (frame: Uint8Array) => void): Promise<AnswerSaid> {
    this.says.push(index);
    this.#events.push(`answer ${String(index)} says`);
    return new Promise((resolve) => {
      this.#asked.push({ onSent, resolve });
    });
  }

  cut(): void {
    this.cuts += 1;
    this.#events.push('answer is cut');
    this.#asked.shift()?.resolve({ ok: false, error: 'the answer was cut' });
  }

  /** The audio comes to where a frame goes to the robot, which the oldest answer asked for is told. */
  sends(frame: Uint8Array): void {
    const asked = this.#asked[0];
    if (asked === undefined) {
      throw new Error('the script sent a frame before any answer was asked for');
    }
    asked.onSent(frame);
  }

  /** The audio comes to the end of the oldest answer that was asked for, which is said as told. */
  ends(said: AnswerSaid): void {
    const asked = this.#asked.shift();
    if (asked === undefined) {
      throw new Error('the script ended an answer before any was asked for');
    }
    asked.resolve(said);
  }
}

/** What the audio of the microphone holds: its frames, and what happens among them. */
type MicrophoneSound = AudioFrame | TryKey | CueSounding | CueSaid | AnswerSent | AnswerEnded;

/**
 * The microphone, whose audio is scripted. The first start is the probe's, which hears frames that
 * are not silence, as a microphone that works gives; each later start hands out the audio of the
 * test, as the microphone starts. Frames and the loss of the microphone can then be given by hand.
 * The audio may hold what the operator does, each key in its place among the frames, and what the
 * output does, a cue that begins to sound and is said, and an answer whose frames go to the robot and
 * is said, in its place among them.
 */
export class ScriptedMicrophone implements Recorder {
  probe: readonly AudioFrame[] = [frameOf(100)];
  audio: readonly MicrophoneSound[] = [];
  /**
   * Whether the audio comes one frame at a time, as a microphone's does, once the start is over,
   * and not all at once inside it, which a long audio would take the session past its limit with.
   */
  isPaced = false;
  /** The start that fails, counted from 1, and why. */
  failure: { readonly onStart: number; readonly error: string } | null = null;
  /** Called as each start begins, with its number counted from 1. */
  onStart: (start: number) => void = () => undefined;
  starts = 0;
  readonly #events: string[];
  readonly #operator: ScriptedOperator;
  readonly #cue: ScriptedCue;
  readonly #answers: ScriptedAnswers;
  #isDiscarded = false;
  #listeners: {
    readonly onFrame: FrameListener;
    readonly onLost: LossListener | undefined;
  } | null = null;

  constructor(
    events: string[],
    operator: ScriptedOperator,
    cue: ScriptedCue,
    answers: ScriptedAnswers,
  ) {
    this.#events = events;
    this.#operator = operator;
    this.#cue = cue;
    this.#answers = answers;
  }

  start(onFrame: FrameListener, onLost?: LossListener): Promise<RecorderStart> {
    this.starts += 1;
    this.#events.push('microphone starts');
    this.onStart(this.starts);
    if (this.failure?.onStart === this.starts) {
      return Promise.resolve({ ok: false, error: this.failure.error });
    }
    const isProbe = this.starts === 1;
    const sounds = isProbe ? this.probe : this.audio;
    if (this.isPaced && !isProbe) {
      void this.#handOutOneByOne(sounds, onFrame);
    } else {
      for (const sound of sounds) {
        this.#handOut(sound, onFrame);
      }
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
          this.#isDiscarded = true;
          return Promise.resolve();
        },
      },
    });
  }

  /**
   * Gives the session a sound: a frame, as the microphone hands it, a key, as it is pressed, a cue,
   * as it begins to sound or is said, or an answer, as a frame of it goes to the robot or it ends.
   */
  #handOut(sound: MicrophoneSound, onFrame: FrameListener): void {
    if (typeof sound === 'string') {
      this.#operator.press(sound);
    } else if ('ok' in sound) {
      this.#cue.isSaid(sound);
    } else if ('sounding' in sound) {
      this.#cue.begins();
    } else if ('sent' in sound) {
      this.#answers.sends(sound.sent);
    } else if ('answerEnded' in sound) {
      this.#answers.ends(sound.answerEnded);
    } else {
      onFrame(sound);
    }
  }

  /** Gives the sounds one in each turn of the event loop, so that the session reads each in turn. */
  async #handOutOneByOne(
    sounds: readonly MicrophoneSound[],
    onFrame: FrameListener,
  ): Promise<void> {
    for (const sound of sounds) {
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      if (this.#isDiscarded) {
        return;
      }
      this.#handOut(sound, onFrame);
    }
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

/**
 * The voice detector's figures, frame by frame, with the frames that it was given. Each start is a
 * stretch of its own, which reads the probabilities that the test scripted for it, by the number
 * of the frame in the stretch.
 */
export class ScriptedVoice implements VoiceMeter {
  started = 0;
  /** The frames of all the stretches, in the order that they were read. */
  readonly seen: AudioFrame[] = [];
  /** The frames that each stretch read, by the number of the stretch from 0. */
  readonly seenByStretch: AudioFrame[][] = [];
  /**
   * The probabilities that each stretch reads, by the number of the stretch from 0, and in each
   * by the number of the frame from 0; a frame past its stretch's list reads 0.
   */
  stretches: (readonly number[])[] = [];
  /** Takes the place of the figures of a frame, by its number in its stretch, when it gives any. */
  override: (index: number, stretch: number) => Promise<VoiceFigures> | undefined = () => undefined;

  /** The probabilities that the first stretch reads, which is all that a plain measuring has. */
  get probabilities(): readonly number[] {
    return this.stretches[0] ?? [];
  }

  set probabilities(values: readonly number[]) {
    this.stretches[0] = values;
  }

  start(): VoiceMetering {
    const stretch = this.started;
    this.started += 1;
    const seenHere: AudioFrame[] = [];
    this.seenByStretch.push(seenHere);
    return {
      read: (frame) => {
        const index = seenHere.length;
        seenHere.push(frame);
        this.seen.push(frame);
        const probability = this.stretches[stretch]?.[index] ?? 0;
        return (
          this.override(index, stretch) ??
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
  /** What the detector says its threshold is: the real one's, which is 0.5. */
  threshold = 0.5;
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
        return (
          this.override(index) ??
          Promise.resolve({ ok: true, score, woke: score >= this.threshold })
        );
      },
    };
  }
}

/**
 * What the script of a measurement's tests holds, which it hands to the rig to play: the audio that
 * the microphone plays, with the operator's keys between its frames, the score that the wake word
 * detector reads for each frame, and the probabilities that the voice detector reads in each of its
 * stretches. A script adds what is its measurement's: the frames of a try, and the sounds of the
 * cue or of the answer, which `Sound` names, among them.
 */
export class ScriptedAudio<Sound extends CueSounding | CueSaid | AnswerSent | AnswerEnded = never> {
  readonly audio: (AudioFrame | TryKey | Sound)[] = [];
  readonly scores: number[] = [];
  readonly stretches: number[][] = [];

  /** The operator presses a key, where the audio is. */
  key(key: TryKey): this {
    this.audio.push(key);
    return this;
  }

  /** Hands the script to the rig, which plays it when it runs. */
  play(rig: Rig): void {
    rig.microphone.audio = this.audio;
    rig.wakeWord.scores = this.scores;
    rig.voice.stretches = this.stretches;
  }
}

/** The session's ports and what they were told, in the order that they were told it. */
export class Rig {
  /** What the ports were asked, and what they printed, in order: lines show as "line". */
  readonly events: string[] = [];
  readonly lines: string[] = [];
  readonly notices: string[] = [];
  /** How many frames the wake word detector had read when each notice was said, one for each. */
  readonly framesAtNotices: number[] = [];
  readonly operator = new ScriptedOperator();
  readonly cue = new ScriptedCue(this.events);
  readonly answers = new ScriptedAnswers(this.events);
  readonly microphone = new ScriptedMicrophone(this.events, this.operator, this.cue, this.answers);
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
  readonly #output: 'robot' | 'mac';

  constructor(output: 'robot' | 'mac' = 'robot') {
    this.#output = output;
  }

  /** A person stops the session after the given number of lines. */
  stopAfterLines(count: number): void {
    this.afterEachLine = (lines) => {
      if (lines.length === count) {
        this.stop.abort();
      }
    };
  }

  /**
   * Runs the session: with the half-second lines, or, when the tries are given, in tries, whose
   * settings are the command's for the French session, but for what the test gives.
   */
  run(
    options: {
      gainDb?: number;
      microphone?: 'mac' | 'robot';
      tries?: Partial<TriesOptions>;
    } = {},
  ): Promise<MeasuringResult> {
    const { tries } = options;
    this.microphone.isPaced = tries !== undefined;
    return runMeasuringSession(
      {
        recorder: this.microphone,
        voice: this.voice,
        wakeWord: this.wakeWord,
        cue: this.cue,
        answers: this.answers,
        keys: (onKey, signal) => this.operator.read(onKey, signal),
        robot:
          this.#output === 'robot'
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
          this.framesAtNotices.push(this.wakeWord.seen.length);
        },
      },
      {
        microphone: options.microphone ?? 'robot',
        gainDb: options.gainDb ?? 0,
        signal: this.stop.signal,
        probeMs: 0,
        ...(tries === undefined
          ? {}
          : {
              tries: {
                measurement: 'phrase-end',
                count: 10,
                output: this.#output,
                language: 'fr',
                questionSilenceMs: 800,
                ...tries,
              },
            }),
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
