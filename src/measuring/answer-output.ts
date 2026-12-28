import { makeRobotCuePlayback } from '../conversation/cue-saying.ts';
import type { BodyCommandResult, RobotSpeaker, RobotSpeech } from '../conversation/ports.ts';
import { describeError } from '../errors.ts';
import type { AnswerOutput, AnswerSaid, SentFrames } from './answers.ts';
import type { SpeechMeter } from './meters.ts';
import type { RenderedAnswer } from './render-answers.ts';

/**
 * How Beni's output says an answer to the robot: as the conversation says it, whichever of its two
 * ways the settings pick (`robotStreaming`), so that what the measurement reads of the audio that
 * goes out is the audio that the conversation sends.
 * - The body's way, with the robot's streaming off: the body has the robot say the text, whose audio
 *   the startup rendered, once it is whole.
 * - The speaker's way, with the streaming on: the robot's speaker says the audio as it comes, which
 *   the speaker cuts into frames and hands to a talk of the intercom.
 */
export type AnswerWay =
  | {
      readonly kind: 'body';
      /** The robot's speech, which says the text as the body does and reads the take beside it. */
      readonly speech: SpeechMeter;
      /** The robot's body, whose speech is cancelled to cut the answer. */
      readonly body: { cancelSpeech(): Promise<BodyCommandResult> };
    }
  | { readonly kind: 'speaker'; readonly speaker: RobotSpeaker };

export interface RobotAnswerOptions {
  /** The answers, in the order of the set, rendered before the command started anything. */
  readonly answers: readonly RenderedAnswer[];
  /** How the output says an answer. */
  readonly way: AnswerWay;
  /** What tells of the frames that go to the robot, from the connection that the intercom uses. */
  readonly tap: SentFrames;
}

/**
 * Beni's output as the measurement of the wake word over its own voice says its answers through it:
 * the robot says the answer as the conversation says an answer, the audio of the voice that
 * rendered it, and the frames that go to the robot are told of as they go, from the connection that
 * carries them, so that the audio that went out is known whichever way it is said.
 */
export function makeRobotAnswerOutput(options: RobotAnswerOptions): AnswerOutput {
  const { answers, way, tap } = options;
  /** Silences the answer that is being said, and is null when none is. */
  let silence: (() => void) | null = null;
  return {
    count: answers.length,
    say: async (index, onSent): Promise<AnswerSaid> => {
      const answer = answers[index];
      if (answer === undefined) {
        return { ok: false, error: `the set holds no answer ${String(index + 1)}` };
      }
      const stopListening = tap.listen(onSent);
      try {
        const saying = startSaying(way, answer);
        silence = saying.cut;
        return await saying.said;
      } catch (error: unknown) {
        // A failure of the output, even a throw, is the answer's outcome, as it is the cue's.
        return { ok: false, error: describeError(error) };
      } finally {
        stopListening();
      }
    },
    cut: (): void => {
      silence?.();
    },
  };
}

/** An answer being said: how it ends, and how to silence it. */
interface Saying {
  readonly said: Promise<AnswerSaid>;
  readonly cut: () => void;
}

function startSaying(way: AnswerWay, answer: RenderedAnswer): Saying {
  if (way.kind === 'body') {
    return {
      said: way.speech.say(answer.text).then(({ said }) => {
        const playback = makeRobotCuePlayback(said);
        return playback.ok ? { ok: true } : playback;
      }),
      cut: () => {
        // As the conversation does, a failure to cancel is no matter, even from a body that throws:
        // the try is over anyway.
        void cancel(way.body);
      },
    };
  }
  const speech: RobotSpeech = way.speaker.start();
  speech.write(answer.wav);
  return {
    said: speech.finish().then((said) => {
      const playback = makeRobotCuePlayback(said);
      return playback.ok ? { ok: true } : playback;
    }),
    cut: () => {
      void speech.stop();
    },
  };
}

async function cancel(body: { cancelSpeech(): Promise<BodyCommandResult> }): Promise<void> {
  try {
    await body.cancelSpeech();
  } catch {
    // Nothing to tell the operator.
  }
}
