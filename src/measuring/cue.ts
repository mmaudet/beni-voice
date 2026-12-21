// What the measurement of Beni's listening cue says the cue through: the output of the session, which
// the conversation says it through too, and the few things that the measurement reads of it beside
// the conversation's own: that the cue is said to its end, and how long the robot took to hand over
// its speaker. The conversation's ports are not these and do not change.

import type { BodyCommandResult, PlayingAudio, Speaker } from '../conversation/ports.ts';
import type { SpeechMeter } from './meters.ts';

/** How the cue went when Beni said it through the output: said to its end, or why it was not. */
export type CueSaid =
  | {
      readonly ok: true;
      /**
       * How long the robot took to hand over its speaker, in ms, from the request to talk to the
       * cockpit's report that Beni is talking; null where the output has no take.
       */
      readonly takeMs: number | null;
    }
  | { readonly ok: false; readonly error: string };

/** Beni's output, as the measurement of the cue says the cue through it. */
export interface CueOutput {
  /**
   * Why the output has no take, as the operator is told, or null when it has one: the robot's
   * speaker is handed over to Beni through nebi-cockpit, and the Mac's is not.
   */
  readonly noTakeBecause: string | null;
  /**
   * Says the cue as the conversation says it, and resolves once it is said: that is the moment
   * that the cue's margins count from. It resolves with why when the cue was not said to its end,
   * as when it was cut, and never rejects. It calls `onSounding` once, as the cue begins to sound
   * and before it resolves: on the robot, as the cockpit reports that Beni is talking, on the Mac,
   * as the speaker has the audio. What the microphone hears before is the room's, and not the
   * cue's echo.
   */
  say(onSounding: () => void): Promise<CueSaid>;
  /** Silences the cue, if it is being said, so that what it says resolves at once. */
  cut(): void;
}

/** What the Mac gives for its output having no take: the robot's speaker is handed over, the Mac's is not. */
export const NO_TAKE_ON_THE_MAC =
  'the Mac plays the cue on its own speaker, with no request to talk to hand it over';

/** What the cue says of a robot whose voice was cut before its end, as the conversation tells it. */
const ROBOT_VOICE_CUT = "the robot's voice was cut before its end";

export interface MacCueOptions {
  /** The Mac's speaker, which the conversation plays Beni's voice on when its output is the Mac. */
  readonly speaker: Speaker;
  /** The cue's audio, rendered by the voice chain, which the speaker plays in one piece. */
  readonly wav: Uint8Array;
}

/**
 * The cue said on the Mac as the conversation says it there: the speaker starts, plays the whole
 * WAV, and the cue is said once the speaker has played it. It begins to sound as the speaker has
 * the audio. It has no take.
 */
export function makeMacCueOutput(options: MacCueOptions): CueOutput {
  let playing: PlayingAudio | null = null;
  return {
    noTakeBecause: NO_TAKE_ON_THE_MAC,
    say: async (onSounding): Promise<CueSaid> => {
      const audio = options.speaker.start();
      playing = audio;
      try {
        audio.write(options.wav);
        onSounding();
        const played = await audio.finish();
        return played.ok ? { ok: true, takeMs: null } : played;
      } finally {
        playing = null;
      }
    },
    cut: (): void => {
      // A speaker that cannot stop has nothing to tell the operator: the try is over anyway.
      playing?.stop().catch(() => undefined);
    },
  };
}

export interface RobotCueOptions {
  /** The robot's speech, which says the text as the body does and reads the take beside it. */
  readonly speech: SpeechMeter;
  /** The robot's body, whose speech is cancelled to cut the cue. */
  readonly body: { cancelSpeech(): Promise<BodyCommandResult> };
  /** The text of the cue, which the voice chain rendered, and the body's speech asks it for. */
  readonly text: string;
}

/**
 * The cue said through the robot as the conversation says it: the body has the robot say the text,
 * whose audio the startup rendered, and the cue is said once the robot has played it to its end. The
 * take is read as the robot is asked to talk, and the cue begins to sound as the cockpit reports
 * that Beni is talking.
 */
export function makeRobotCueOutput(options: RobotCueOptions): CueOutput {
  // As the conversation does, a failure to cancel is no matter, even from a body that throws: the
  // try is over anyway.
  const cancelSpeech = async (): Promise<void> => {
    try {
      await options.body.cancelSpeech();
    } catch {
      // Nothing to tell the operator.
    }
  };
  return {
    noTakeBecause: null,
    say: async (onSounding): Promise<CueSaid> => {
      const { said, takeMs } = await options.speech.say(options.text, onSounding);
      if (!said.ok) {
        return said;
      }
      return said.completed ? { ok: true, takeMs } : { ok: false, error: ROBOT_VOICE_CUT };
    },
    cut: (): void => {
      void cancelSpeech();
    },
  };
}
