import { type AudioFrame, FRAME_SAMPLES, MICROPHONE_SAMPLE_RATE } from '../audio/frames.ts';
import { describeError, makeFailureLogger } from '../errors.ts';
import type { Logger, VoiceActivity, VoiceDetection, VoiceReading } from './ports.ts';

/** How a question ends other than with the talk key, each limit a duration in milliseconds. */
export interface QuestionSettings {
  /** How long a silence that follows speech ends the question. */
  readonly silenceMs: number;
  /** How long Beni waits for speech once it listens, before it goes back to idle. */
  readonly noSpeechMs: number;
  /** How long a question may last, after which it is cut and answered as it is. */
  readonly limitMs: number;
}

/**
 * How a question ended on its own, as the voice detector heard it: silence after speech, or no
 * speech at all in the time that Beni waits for it.
 */
export type QuestionEnd = 'silence' | 'no-speech';

export interface QuestionListeningOptions {
  /** The voice detection of this question alone. */
  readonly detection: VoiceDetection;
  readonly settings: QuestionSettings;
  /** Where a failure of the frames' judging is logged, as no caller waits for it. */
  readonly logger: Logger;
  /** Told once, never while a frame is being handed in, that the question has ended. */
  readonly onEnd: (how: QuestionEnd) => void;
  /**
   * Told once, in the same way, that the detector could not tell. It is not asked again: the
   * question then ends only as the caller ends it.
   */
  readonly onFailure: (message: string) => void;
}

/**
 * Listens for the end of a question in its frames. The audio is the clock: a limit is a number of
 * frames, so that frames handed out all at once, as the end-to-end tests' recorder does, count
 * as much as those of a microphone, which come in real time. The detector is given one frame at a
 * time, in order, and the question ends from its verdicts, never in the middle of the call that
 * hands a frame in.
 */
export class QuestionListening {
  readonly #detection: VoiceDetection;
  readonly #onEnd: (how: QuestionEnd) => void;
  readonly #onFailure: (message: string) => void;
  readonly #logFailure: (error: unknown) => void;
  readonly #silenceFrames: number;
  readonly #noSpeechFrames: number;
  /** The frames in turn, each given to the detector once the verdict on the one before is in. */
  #queue: Promise<void> = Promise.resolve();
  #over = false;
  /** Whether the detector has failed, after which it is not asked again. */
  #cannotTell = false;
  /** The frames that the detector has judged so far. */
  #judgedFrames = 0;
  #hasSpoken = false;
  /** The frames of silence since the last of speech. */
  #quietFrames = 0;

  constructor(options: QuestionListeningOptions) {
    this.#detection = options.detection;
    this.#onEnd = options.onEnd;
    this.#onFailure = options.onFailure;
    this.#logFailure = makeFailureLogger(options.logger, 'question_listening_failed');
    this.#silenceFrames = computeFrameCount(options.settings.silenceMs);
    this.#noSpeechFrames = computeFrameCount(options.settings.noSpeechMs);
  }

  /**
   * Has the voice detector hear the question's next frame, without waiting for its verdict. What
   * the judging throws is logged, and the frames after it are heard all the same.
   */
  hearAndForget(frame: AudioFrame): void {
    if (this.#isOver()) {
      return;
    }
    this.#queue = this.#queue.then(() => this.#judge(frame)).catch(this.#logFailure);
  }

  /** Stops listening: no frame is heard from now on, and no verdict ends the question. */
  close(): void {
    this.#over = true;
  }

  /** Whether the question has ended or been closed, which can happen at any await. */
  #isOver(): boolean {
    return this.#over;
  }

  async #judge(frame: AudioFrame): Promise<void> {
    if (this.#isOver() || this.#cannotTell) {
      return;
    }
    const reading = await this.#detect(frame);
    if (this.#isOver()) {
      return;
    }
    if (!reading.ok) {
      this.#cannotTell = true;
      this.#onFailure(reading.error);
      return;
    }
    this.#count(reading.activity);
  }

  /** A detector that throws breaks its contract: it is one that could not tell. */
  async #detect(frame: AudioFrame): Promise<VoiceReading> {
    try {
      return await this.#detection.detect(frame);
    } catch (error: unknown) {
      return { ok: false, error: describeError(error) };
    }
  }

  #count(activity: VoiceActivity): void {
    this.#judgedFrames += 1;
    if (activity === 'speech') {
      this.#hasSpoken = true;
      this.#quietFrames = 0;
    } else {
      this.#quietFrames += 1;
    }
    if (this.#hasSpoken && this.#quietFrames >= this.#silenceFrames) {
      this.#end('silence');
    } else if (!this.#hasSpoken && this.#judgedFrames >= this.#noSpeechFrames) {
      this.#end('no-speech');
    }
  }

  #end(how: QuestionEnd): void {
    this.#over = true;
    this.#onEnd(how);
  }
}

/** The whole frames that cover the duration, so that a limit is never reached early. */
function computeFrameCount(ms: number): number {
  return Math.ceil((ms * MICROPHONE_SAMPLE_RATE) / (FRAME_SAMPLES * 1000));
}
