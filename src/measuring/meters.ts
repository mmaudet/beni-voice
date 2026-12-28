import type { AudioFrame } from '../audio/frames.ts';
import type { BodySayResult, VoiceActivity } from '../conversation/ports.ts';

// The second, narrower interface of the two detectors, for the command that measures what Beni's
// ears hear. It gives what a detector reads in a frame beside the verdict that it gives the
// conversation core, and, of the wake word detector, the debounce that its verdicts go by, which a
// measuring counts its waits with: the core's ports, verdicts and thresholds are not these and do
// not change. The core calls what a detector says of a frame its reading; here a reading is the
// figure that the verdict comes from, which the figures of these types hold. The robot's speech has
// one too, for the take of its speaker, which the body of the robot reads as it says a text.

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
   * The score from which the detector hears its phrase, from 0 to 1: a frame whose score reaches it
   * wakes Beni, unless a wake-up came less than the debounce before. The measuring counts the
   * seconds and the phrases that "could wake Beni" by it, so that it is the detector's own.
   */
  readonly threshold: number;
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

/** What the robot's speech reads, beside the outcome that the body of the robot gives of it. */
export interface MeteredSaying {
  /** How the robot said the text: what `RobotBody.say` gives for the same text, said the same way. */
  readonly said: BodySayResult;
  /**
   * How long the robot took to hand over its speaker, in ms: the time from the request to talk to
   * the cockpit's report that Beni is talking. Null when the cockpit reported none, as when the
   * voice chain had no audio to say, so that the robot was not asked to talk, or when another client
   * of the cockpit held the speaker.
   */
  readonly takeMs: number | null;
}

/** The robot's speech, as the command that measures reads it. */
export interface SpeechMeter {
  /**
   * Has the robot say the text, as `RobotBody.say` does, with the same code, and reads the take of
   * its speaker beside how the saying went. Each request to talk has a take of its own. What it is
   * given to call, if anything, is called once, as the cockpit reports that Beni is talking, and
   * before the audio is sent: never when the robot does not take the speaker.
   */
  say(text: string, onTalking?: () => void): Promise<MeteredSaying>;
}
