import type { AudioFrame } from '../audio/frames.ts';
import type { VoiceActivity } from '../conversation/ports.ts';

// The second, narrower interface of the two detectors, for the command that measures what Beni's
// ears hear. It gives what a detector reads in a frame beside the verdict that it gives the
// conversation core, and, of the wake word detector, the debounce that its verdicts go by, which a
// measuring counts its waits with: the core's ports, verdicts and thresholds are not these and do
// not change. The core calls what a detector says of a frame its reading; here a reading is the
// figure that the verdict comes from, which the figures of these types hold.

/** What the voice detector reads in a frame, beside the verdict that it gives from it. */
export type VoiceFigures =
  | {
      readonly ok: true;
      /**
       * The model's probability that the frame holds speech, from 0 to 1, before the thresholds and
       * the hysteresis that turn it into the verdict. A frame may be speech with a probability under
       * the threshold of speech, as the dip of a stressed syllable does not end a word.
       */
      readonly probability: number;
      /** The verdict: what `VoiceDetection.detect` gives for the same frame of the same audio. */
      readonly activity: VoiceActivity;
    }
  | { readonly ok: false; readonly error: string };

/** What the wake word detector reads in a frame, beside the verdict that it gives from it. */
export type WakeWordFigures =
  | {
      readonly ok: true;
      /**
       * The model's highest score for the phrase among the 80 ms steps that the frame completed, from
       * 0 to 1, and 0 when it completed none: before the threshold and the 2 s debounce that turn it
       * into the verdict. Each 80 ms step is two and a half frames, so a frame often has none.
       */
      readonly score: number;
      /** The verdict: what `WakeWordDetection.detect` gives for the same frame of the same audio. */
      readonly woke: boolean;
    }
  | { readonly ok: false; readonly error: string };

/** The voice detector, as the command that measures reads it. */
export interface VoiceMeter {
  /** Starts the reading of a new stretch of audio, which knows nothing of the audio before it. */
  start(): VoiceMetering;
}

/** The reading of one stretch of the microphone's audio by the voice detector. */
export interface VoiceMetering {
  /**
   * Reads the stretch's next frame, in the light of the frames before it. The frames come in order,
   * one at a time: the next is given once these figures have come. A metering and a detection of
   * the same detector share nothing, so each gives the verdicts that the other gives alone.
   */
  read(frame: AudioFrame): Promise<VoiceFigures>;
}

/** The wake word detector, as the command that measures reads it. */
export interface WakeWordMeter {
  /**
   * How long after a wake-up the detector wakes Beni no more, in ms of audio: the debounce that its
   * verdicts go by. A phrase said again within it still has its score, and no verdict.
   */
  readonly debounceMs: number;
  /**
   * Starts the reading of a new stretch of audio, which knows nothing of the audio before it. As a
   * wake word detector runs one detection at a time, starting a metering ends the detection or the
   * metering before it.
   */
  start(): WakeWordMetering;
}

/** The reading of one stretch of the microphone's audio by the wake word detector. */
export interface WakeWordMetering {
  /**
   * Reads the stretch's next frame, in the light of the frames before it. The frames come in order,
   * one at a time: the next is given once these figures have come.
   */
  read(frame: AudioFrame): Promise<WakeWordFigures>;
}
