import { FRAME_SAMPLES, MICROPHONE_SAMPLE_RATE } from '../audio/frames.ts';
import type { VoiceActivity } from '../conversation/ports.ts';
import { computeFrameCount } from '../conversation/question-listening.ts';

/** How long a frame is, which a figure of a try counts the frames of: 32 ms. */
export const FRAME_MS = (FRAME_SAMPLES * 1000) / MICROPHONE_SAMPLE_RATE;

/**
 * Finds where the speech ends in the verdicts that the voice detector gives of a stretch of frames,
 * by the rule that ends a question: the silence that follows the last frame of speech, as long as
 * the question's `silenceMs`, which is counted in the same whole frames. So it is told at the frame
 * at which a question that heard the same frames would end in silence, and what it tells is where
 * the speech ended: the last frame that the detector heard as speech before that silence.
 */
export class SpeechEnd {
  readonly #silenceFrames: number;
  /** The frames heard so far. */
  #heard = 0;
  /** The number, counted from 1, of the last frame heard as speech, and 0 while there is none. */
  #lastSpeech = 0;
  /** The frames of silence since the last of speech. */
  #quiet = 0;
  #end: number | null = null;

  constructor(silenceMs: number) {
    this.#silenceFrames = computeFrameCount(silenceMs);
  }

  /**
   * Takes the verdict on the stretch's next frame. Gives null while the speech may go on, and,
   * once the silence that ends a question has followed it, how many frames the stretch holds up to
   * the last of speech: 0 when no frame was speech. It tells the same, once it has told, whatever
   * frames come after.
   */
  hear(activity: VoiceActivity): number | null {
    if (this.#end !== null) {
      return this.#end;
    }
    this.#heard += 1;
    if (activity === 'speech') {
      this.#lastSpeech = this.#heard;
      this.#quiet = 0;
      return null;
    }
    this.#quiet += 1;
    if (this.#quiet >= this.#silenceFrames) {
      this.#end = this.#lastSpeech;
    }
    return this.#end;
  }
}
