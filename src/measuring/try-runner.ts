import type { AudioFrame } from '../audio/frames.ts';
import type { MicrophoneInput, OutputSettings } from '../config.ts';
import {
  type FigureKind,
  formatSummary,
  formatTry,
  type Listing,
  type Summary,
  summarizeTries,
  type TryKey,
  type TryOutcome,
  type TryWords,
} from './tries.ts';

// Runs a measurement in tries, whichever it is: the operator starts a try with Enter, and cuts the
// one under way with Space; each try that ends is listed under its label, and once the tries that
// count are all made, the run is summed up. What a try measures is the measurement's: it hears the
// frames, and says how the try ended. Everything else, which the measurements share, is here.

/** What a measurement is told of each frame of the audio, in order, after the trial gain. */
export interface Hearing {
  readonly frame: AudioFrame;
  /** The wake word detector's verdict on the frame: whether it wakes Beni. */
  readonly woke: boolean;
  /**
   * The wake word detector's score for the frame, from 0 to 1, from which the verdict comes: the
   * highest score of the 80 ms steps that the frame completed, and 0 when it completed none.
   */
  readonly score: number;
}

/** How a try stands after a frame: still under way, ended with its outcome, or failed. */
export type TryStep =
  | { readonly kind: 'under-way' }
  | { readonly kind: 'ended'; readonly outcome: TryOutcome }
  | { readonly kind: 'failed'; readonly error: string };

/** A try under way, which hears the frames from the one at which it was started. */
export interface Try {
  /** Hears the next frame, which comes once the step for the one before has. */
  hear(heard: Hearing): Promise<TryStep>;
  /**
   * The operator cuts the try: it stops what it started outside the audio, such as a cue that is
   * being said. A try that started nothing of the kind has no use for it.
   */
  cut?(): void;
  /**
   * The operator presses Enter while the try is under way. A try that takes the press, as the end of
   * a phrase that is said over Beni's answer, says so by returning true, and the runner says
   * nothing; a try that has no use for it leaves the runner to tell the operator that it is under
   * way. It is called in its place among the frames, as the keys are.
   */
  mark?(): boolean;
}

/**
 * Has what happened outside the audio take its place among the frames: once the frames that
 * came before it have all been heard, and before the next is, as a key of the operator does. What
 * the output does, such as the end of a cue that was said, is told that way, so that the try knows
 * how many frames it had heard when it happened.
 */
export type InOrder = (happen: () => void) => void;

/** What a measurement gives the runner: the figures of a try, and the tries themselves. */
export interface TriesMeasurement {
  /** What is measured, as the label says it, such as `end of "Hé Beni"`. */
  readonly name: string;
  /** The figures that a try gives, in the order of the figures of its outcome. */
  readonly figures: readonly FigureKind[];
  /**
   * What its tries that gave figures, and those that gave none, are called, as its lines say them:
   * a try that woke Beni and one with no wake-up, a try with an echo and one with none.
   */
  readonly words: TryWords;
  /** What the operator does in a try, for the notice that opens the run, such as `say "Hé Beni"`. */
  readonly asks: string;
  /**
   * What the operator is told as the run begins, beside what the tries ask, such as why a figure
   * is not given. None for a measurement that has nothing to add.
   */
  readonly notes: readonly string[];
  /**
   * Hears each frame of the run, in order, once the try under way has heard it, or alone when none
   * is: what the measurement follows in the room between its tries, such as the last wake-up.
   */
  observe(heard: Hearing): void;
  /**
   * Starts the try that the operator asked for, with the frames from the next one on. The try tells
   * the operator, through `say`, what it waits for, and is told, through `inOrder`, of what happens
   * outside the audio in its place among the frames.
   */
  start(say: (message: string) => void, inOrder: InOrder): Try;
}

/** What the session does after a key or a frame: goes on, ends, or fails. */
export type RunStep =
  | { readonly kind: 'go-on' }
  | { readonly kind: 'done' }
  | { readonly kind: 'failed'; readonly error: string };

/**
 * What the session drives of a measurement in tries: the keys and the frames, and what it tells the
 * operator as the run begins. A runner drives the tries of one measurement; the range of "Hé Beni"
 * and the wake word over Beni's own voice drive one runner after the other, one for each condition
 * that they are run at.
 */
export interface TriesRun {
  /** What is measured, as the line that opens the run says it, such as `end of "Hé Beni"`. */
  readonly name: string;
  /** How many tries the run is of, as that line says it, such as `in 10 tries`. */
  readonly extent: string;
  /** What the operator does in a try, which the line says after Enter. */
  readonly asks: string;
  /** What the operator is told after that line, such as why a figure is not given: one notice each. */
  readonly notes: readonly string[];
  /** The operator presses a key: Enter starts a try, and Space cuts the one under way. */
  press(key: TryKey): void;
  /** Hears the next frame of the run, and says how the run goes on. */
  hear(heard: Hearing): Promise<RunStep>;
}

export interface TryRunnerOptions {
  readonly measurement: TriesMeasurement;
  /** How many tries the run is of: tries that are cut are not among them. */
  readonly count: number;
  readonly output: OutputSettings['kind'];
  readonly microphone: MicrophoneInput;
  readonly gainDb: number;
  /** Prints a line of figures: the only way that a measurement leaves the runner. */
  readonly print: (line: string) => void;
  /** Tells the operator what is not a figure. */
  readonly say: (message: string) => void;
  /** Places what happens outside the audio among the frames, where the session reads them. */
  readonly inOrder: InOrder;
  /** Whether the session is over: what a try gives after it has is dropped, and printed nowhere. */
  readonly hasEnded: () => boolean;
}

/** What a run of tries is made with, beside the measurement: its count, its output, how it prints. */
export type RunnerSettings = Omit<TryRunnerOptions, 'measurement'>;

const GO_ON: RunStep = { kind: 'go-on' };

export class TryRunner implements TriesRun {
  readonly name: string;
  readonly extent: string;
  readonly asks: string;
  readonly notes: readonly string[];
  readonly #measurement: TriesMeasurement;
  readonly #listing: Listing;
  readonly #count: number;
  readonly #print: (line: string) => void;
  readonly #say: (message: string) => void;
  readonly #inOrder: InOrder;
  readonly #hasEnded: () => boolean;
  /** How every try ended, in order: numbers only, nothing of what was heard. */
  readonly #outcomes: TryOutcome[] = [];
  #current: Try | null = null;
  /** The number of the try under way: the tries made before it, those cut apart, and one. */
  #number = 0;

  constructor(options: TryRunnerOptions) {
    const { measurement, count, output, microphone, gainDb } = options;
    this.name = measurement.name;
    this.extent = `in ${String(count)} ${count === 1 ? 'try' : 'tries'}`;
    this.asks = measurement.asks;
    this.notes = measurement.notes;
    this.#measurement = measurement;
    this.#count = count;
    this.#print = options.print;
    this.#say = options.say;
    this.#inOrder = options.inOrder;
    this.#hasEnded = options.hasEnded;
    this.#listing = {
      label: { measurement: measurement.name, output, microphone, gainDb },
      figures: measurement.figures,
      words: measurement.words,
      total: count,
    };
  }

  press(key: TryKey): void {
    if (key === 'enter') {
      this.#start();
    } else {
      this.#cut();
    }
  }

  /** The tries made so far summed up, as the summary line sums them: a try that was cut is none. */
  summary(): Summary {
    return summarizeTries(this.#listing.figures, this.#outcomes);
  }

  /**
   * Hears the next frame of the run. Gives how the run goes on: after the last try that counts, it
   * has printed the summary, and the run is done.
   */
  async hear(heard: Hearing): Promise<RunStep> {
    const step = this.#current === null ? null : await this.#current.hear(heard);
    if (this.#hasEnded()) {
      return GO_ON;
    }
    // The measurement hears the frame once the try has, as the try goes by what came before it.
    this.#measurement.observe(heard);
    if (step === null || step.kind === 'under-way') {
      return GO_ON;
    }
    if (step.kind === 'failed') {
      return step;
    }
    this.#current = null;
    return this.#record(step.outcome);
  }

  #start(): void {
    if (this.#current !== null) {
      if (this.#current.mark?.() !== true) {
        this.#say(
          `Try ${String(this.#number)} of ${String(this.#count)} is under way: Space cuts it.`,
        );
      }
      return;
    }
    this.#number = this.#countMade() + 1;
    const number = this.#number;
    this.#current = this.#measurement.start((message) => {
      this.#say(`Try ${String(number)} of ${String(this.#count)}: ${message}`);
    }, this.#inOrder);
  }

  #cut(): void {
    const cutting = this.#current;
    if (cutting === null) {
      this.#say('No try is under way: Enter starts one.');
      return;
    }
    this.#current = null;
    cutting.cut?.();
    this.#record({ kind: 'cut' });
  }

  /** Lists the try that has ended, and sums the run up if that was the last that counts. */
  #record(outcome: TryOutcome): RunStep {
    this.#outcomes.push(outcome);
    this.#print(formatTry(this.#listing, this.#number, outcome));
    if (this.#countMade() < this.#count) {
      return GO_ON;
    }
    this.#print(formatSummary(this.#listing, this.summary()));
    return { kind: 'done' };
  }

  /** The tries that count so far, those that gave figures and those that did not: a cut try is neither. */
  #countMade(): number {
    return this.#outcomes.filter((outcome) => outcome.kind !== 'cut').length;
  }
}
