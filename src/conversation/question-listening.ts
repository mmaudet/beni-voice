import { type AudioFrame, FRAME_SAMPLES, MICROPHONE_SAMPLE_RATE } from '../audio/frames.ts';
import { describeError, makeFailureLogger } from '../errors.ts';
import type { Clock, Logger, VoiceActivity, VoiceDetection, VoiceReading } from './ports.ts';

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
 * How a question ended: in silence after speech, with no speech at all in the time that Beni waits
 * for it, at the time that a question may last, or with the talk key, which this listening never
 * tells of, as the talk key closes it.
 */
export type QuestionEnd = 'silence' | 'no-speech' | 'time-limit' | 'enter';

/**
 * How long after its limit the clock cuts a question that its frames did not. A microphone's audio
 * reaches the limit in about the time that it takes, so a question that is still listening this
 * much later has no audio coming, or a detector that cannot keep up with it.
 */
const BACKSTOP_GRACE_MS = 2_000;

export interface QuestionListeningOptions {
  /** The voice detection of this question alone. */
  readonly detection: VoiceDetection;
  readonly settings: QuestionSettings;
  /** Cuts the question at its limit when no frame comes to. */
  readonly clock: Pick<Clock, 'after'>;
  /** Where a failure of the frames' judging is logged, as no caller waits for it. */
  readonly logger: Logger;
  /**
   * How long from the question's first frame the voice detector's verdicts do not count. The
   * detector hears those frames all the same, so that it goes on from them, and they count in the
   * time that Beni waits for speech and in the question's limit, but none of them is speech, nor
   * silence, for the question: speech that goes on past them counts from the first frame after
   * them. A whole number of frames covers the time, as it does for every limit. None by default.
   */
  readonly ignoredMs?: number;
  /**
   * Told once, and never while a frame is being handed in, when the detector first hears speech in
   * a frame that counts, which is none of the frames that `ignoredMs` leaves out, before the
   * question ends from that same frame, if it does. It is not told when the detector cannot tell,
   * or when nobody speaks in the frames that count.
   */
  readonly onSpeech?: () => void;
  /** Told once, never while a frame is being handed in, that the question has ended on its own. */
  readonly onEnd: (how: Exclude<QuestionEnd, 'enter'>) => void;
  /**
   * Told once, in the same way, that the detector could not tell. It is not asked again: the
   * question then ends only as the caller ends it, or at its time limit.
   */
  readonly onFailure: (message: string) => void;
}

/**
 * Listens for the end of a question in its frames. The audio is the clock: a limit is a number of
 * frames, so that frames handed out all at once, as the end-to-end tests' recorder does, count
 * as much as those of a microphone, which come in real time. The detector is given one frame at a
 * time, in order, and the question ends from its verdicts, never in the middle of the call that
 * hands a frame in. The real clock only backs the time limit up, as a question whose audio stops
 * coming would otherwise listen for ever.
 */
export class QuestionListening {
  readonly #detection: VoiceDetection;
  readonly #onSpeech: (() => void) | null;
  readonly #onEnd: (how: Exclude<QuestionEnd, 'enter'>) => void;
  readonly #onFailure: (message: string) => void;
  readonly #logFailure: (error: unknown) => void;
  readonly #cancelBackstop: () => void;
  readonly #silenceFrames: number;
  readonly #noSpeechFrames: number;
  readonly #limitFrames: number;
  /** How many of the first frames the detector's verdicts do not count for. */
  readonly #ignoredFrames: number;
  /** The frames in turn, each given to the detector once the verdict on the one before is in. */
  #queue: Promise<void> = Promise.resolve();
  #over = false;
  /** Whether the detector has failed, after which it is not asked again. */
  #cannotTell = false;
  /** The frames heard so far, whatever the detector said of them: they time the question. */
  #heardFrames = 0;
  #hasSpoken = false;
  /** The frames of silence since the last of speech. */
  #quietFrames = 0;

  constructor(options: QuestionListeningOptions) {
    this.#detection = options.detection;
    this.#onSpeech = options.onSpeech ?? null;
    this.#onEnd = options.onEnd;
    this.#onFailure = options.onFailure;
    this.#logFailure = makeFailureLogger(options.logger, 'question_listening_failed');
    this.#silenceFrames = computeFrameCount(options.settings.silenceMs);
    this.#noSpeechFrames = computeFrameCount(options.settings.noSpeechMs);
    this.#limitFrames = computeFrameCount(options.settings.limitMs);
    this.#ignoredFrames = computeFrameCount(options.ignoredMs ?? 0);
    this.#cancelBackstop = options.clock.after(options.settings.limitMs + BACKSTOP_GRACE_MS, () => {
      this.#cutAtTheBackstop();
    });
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
    this.#cancelBackstop();
  }

  /** Whether the question has ended or been closed, which can happen at any await. */
  #isOver(): boolean {
    return this.#over;
  }

  async #judge(frame: AudioFrame): Promise<void> {
    if (this.#isOver()) {
      return;
    }
    this.#heardFrames += 1;
    const isIgnored = this.#heardFrames <= this.#ignoredFrames;
    if (!this.#cannotTell) {
      const reading = await this.#detect(frame);
      if (this.#isOver()) {
        return;
      }
      if (reading.ok) {
        if (!isIgnored) {
          this.#count(reading.activity);
        }
      } else {
        this.#cannotTell = true;
        this.#onFailure(reading.error);
      }
    }
    this.#endIfDue();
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
    if (activity === 'speech') {
      const isFirstSpeech = !this.#hasSpoken;
      this.#hasSpoken = true;
      this.#quietFrames = 0;
      if (isFirstSpeech) {
        this.#onSpeech?.();
      }
    } else {
      this.#quietFrames += 1;
    }
  }

  #endIfDue(): void {
    // Whoever was told of the speech may have closed the listening.
    if (this.#isOver()) {
      return;
    }
    if (this.#hasSpoken && this.#quietFrames >= this.#silenceFrames) {
      this.#end('silence');
    } else if (!this.#cannotTell && !this.#hasSpoken && this.#heardFrames >= this.#noSpeechFrames) {
      // A question that nobody speaks is given up, not answered, even when its limit is reached too.
      this.#end('no-speech');
    } else if (this.#heardFrames >= this.#limitFrames) {
      this.#end('time-limit');
    }
  }

  /** The frames did not reach the limit in time: the audio stopped, or the detector hangs or lags. */
  #cutAtTheBackstop(): void {
    if (this.#isOver()) {
      return;
    }
    try {
      this.#end('time-limit');
    } catch (error: unknown) {
      this.#logFailure(error);
    }
  }

  #end(how: Exclude<QuestionEnd, 'enter'>): void {
    this.#over = true;
    this.#cancelBackstop();
    this.#onEnd(how);
  }
}

/**
 * The whole frames that cover the duration, so that a limit is never reached early. The command
 * that measures counts the silence that ends a question with it, so that its figures follow the
 * same rule.
 */
export function computeFrameCount(ms: number): number {
  return Math.ceil((ms * MICROPHONE_SAMPLE_RATE) / (FRAME_SAMPLES * 1000));
}
