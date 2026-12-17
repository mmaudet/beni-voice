import { type AudioFrame, FRAME_SAMPLES, MICROPHONE_SAMPLE_RATE } from '../audio/frames.ts';
import { describeError, makeFailureLogger } from '../errors.ts';
import type { Logger, WakeWordDetection, WakeWordReading } from './ports.ts';

/**
 * How much audio may wait for the detector's verdict before the detector is given up on. The
 * frames wait in memory, so a detector that hangs would hold the whole of the microphone's audio
 * for as long as Beni ran. A detector takes about a millisecond for a frame, so it is nowhere near.
 */
const BEHIND_LIMIT_MS = 10_000;

const BEHIND_LIMIT_FRAMES = Math.ceil(
  (BEHIND_LIMIT_MS * MICROPHONE_SAMPLE_RATE) / (FRAME_SAMPLES * 1000),
);

export interface WakeListeningOptions {
  /** The wake word detection of this wait alone. */
  readonly detection: WakeWordDetection;
  /** Where a failure of the frames' judging is logged, as no caller waits for it. */
  readonly logger: Logger;
  /**
   * Told once, never while a frame is being handed in, that the phrase was heard, with the frames
   * that came after the one that it ended in, in order, which the detector had not judged yet.
   */
  readonly onWake: (laterFrames: readonly AudioFrame[]) => void;
  /**
   * Told once, in the same way, that the detector could not tell. It is not asked again, and the
   * frames that waited for its verdict are dropped.
   */
  readonly onFailure: (message: string) => void;
}

/**
 * Listens for the wake word in the frames of the microphone, while Beni waits for it and while it
 * answers, where it stops Beni. The detector is given one frame at a time, in order, and every
 * frame that it has judged is dropped, the one in which it heard the phrase end included, so that
 * the phrase is not in the question. The frames that came while it judged that one are kept, for
 * the question that follows the wake word: a detector that is slow to judge loses none of what is
 * said after the phrase.
 */
export class WakeListening {
  readonly #detection: WakeWordDetection;
  readonly #onWake: (laterFrames: readonly AudioFrame[]) => void;
  readonly #onFailure: (message: string) => void;
  readonly #logFailure: (error: unknown) => void;
  /** The frames handed in that the detector has not judged yet, oldest first. */
  #unjudged: AudioFrame[] = [];
  #isJudging = false;
  #over = false;

  constructor(options: WakeListeningOptions) {
    this.#detection = options.detection;
    this.#onWake = options.onWake;
    this.#onFailure = options.onFailure;
    this.#logFailure = makeFailureLogger(options.logger, 'wake_listening_failed');
  }

  /**
   * Has the wake word detector hear the next frame, without waiting for its verdict. What the
   * judging throws is logged, and Beni stops waiting for the wake word.
   */
  hearAndForget(frame: AudioFrame): void {
    if (this.#over) {
      return;
    }
    this.#unjudged.push(frame);
    if (this.#unjudged.length > BEHIND_LIMIT_FRAMES) {
      this.close();
      this.#failBehind().catch(this.#logFailure);
      return;
    }
    if (!this.#isJudging) {
      this.#isJudging = true;
      this.#judge().catch(this.#logFailure);
    }
  }

  /** Stops listening: no frame is heard from now on, and no verdict wakes Beni. */
  close(): void {
    this.#over = true;
    this.#unjudged = [];
  }

  /** Whether the listening has ended or been closed, which can happen at any await. */
  #isOver(): boolean {
    return this.#over;
  }

  /** Judges the frames in turn until none is left, or the phrase is heard, or the detector fails. */
  async #judge(): Promise<void> {
    try {
      while (!this.#isOver()) {
        const frame = this.#unjudged.shift();
        if (frame === undefined) {
          return;
        }
        const reading = await this.#detect(frame);
        if (this.#isOver()) {
          return;
        }
        if (!reading.ok) {
          this.#fail(reading.error);
        } else if (reading.woke) {
          const laterFrames = this.#unjudged;
          this.close();
          this.#onWake(laterFrames);
        }
      }
    } finally {
      this.#isJudging = false;
    }
  }

  /** A detector that throws breaks its contract: it is one that could not tell. */
  async #detect(frame: AudioFrame): Promise<WakeWordReading> {
    try {
      return await this.#detection.detect(frame);
    } catch (error: unknown) {
      return { ok: false, error: describeError(error) };
    }
  }

  #fail(message: string): void {
    this.close();
    this.#onFailure(message);
  }

  /** Told once the frame that went over the limit has been handed in, as every verdict is. */
  async #failBehind(): Promise<void> {
    await Promise.resolve();
    this.#onFailure(
      `the wake word detector is ${String(BEHIND_LIMIT_MS / 1000)} s behind the microphone`,
    );
  }
}
