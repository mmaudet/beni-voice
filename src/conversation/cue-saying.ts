import type { BodySayResult, Clock, Logger, Playback } from './ports.ts';
import { computeFrameCount } from './question-listening.ts';

/**
 * How long after the wake-up the voice detector hears the frames for speech, before Beni says its
 * listening cue: a question said in the same breath as the phrase, or just after it, is heard as it
 * is, with no cue to talk over it. The 0.6 s run from the wake-up in all, so that the cue comes no
 * later than it would, but the voice detector's verdicts on the first LISTENING_CUE_IGNORED_MS of
 * them are ignored: the 200 ms that are left tell speech from silence. A choice, to be measured
 * next to the robot (#77).
 */
export const LISTENING_CUE_DELAY_MS = 600;

/**
 * The whole frames of 32 ms that the 0.6 s make, 19, counted once, as the question's listening
 * counts every limit: the frame whose verdict has Beni say the cue, and, after it, the first frame
 * that the window which follows the cue may hold, when the microphone does not hear the cue.
 */
export const LISTENING_CUE_DELAY_FRAMES = computeFrameCount(LISTENING_CUE_DELAY_MS);

/**
 * How long from the wake-up the voice detector's verdicts are ignored in those 0.6 s: the end of
 * "Hé Beni" may still sound in the frames that follow the one where the wake word detector hears
 * the phrase, and Beni would take it for the start of a question, skip its cue and record a
 * question that holds no words. The frames stay in the question, which the transcription gets whole,
 * but their verdicts do not decide on the cue. Speech that goes on past them is heard from the first
 * frame after them, and speech that begins in the 200 ms that are left skips the cue, one frame of
 * it as well. The 400 ms are 13 whole frames of 32 ms, as every limit is. Speech that is over
 * within them, such as one short word said as the phrase ends, is not heard as a question: Beni
 * says its cue.
 *
 * The figure comes from two measurements next to the real robot, posted on #172, the first in its
 * text and the second in its comment of 2026-12-21, which `npm run measure -- phrase-end` can take
 * again, counting the end of the phrase as the conversation does:
 * - On 2026-12-20, with the robot's microphone, Beni skipped the cue 4 times, on speech that it
 *   heard 25 to 46 ms after the wake-up, too soon to be the presenter's. Each question ended 0.84 to
 *   1.18 s after it began, the 0.8 s of silence that ended it included, so the speech was over
 *   within 380 ms.
 * - On 2026-12-21, from 20:04 to 21:03, in a calm room, with the robot seated and the presenter at
 *   1 m, the end of "Hé Beni" lasted 0 ms in median and 128 ms at most through the robot's
 *   microphone, in 9 wake-ups out of 10 tries, and 0 ms every time through the Mac's, in 9 out of 10.
 * The 400 ms cover the 380 ms of the first, and leave 272 ms over the maximum of the second.
 */
export const LISTENING_CUE_IGNORED_MS = 400;

/**
 * How long after the end of Beni's listening cue the window opens, when the microphone hears the
 * cue, as the Mac's does, whether the Mac or the robot says it (hasEchoOfTheCue): the end of the
 * cue's voice may still be reaching the microphone, and would be taken for the start of the
 * question. What the microphone gets over the cue and in these 100 ms goes to no question and to no
 * wake word.
 *
 * The figure comes from the measuring session of 2026-12-21 next to the real robot, whose figures
 * are posted in the comment of that day on #172
 * (https://github.com/mmaudet/beni-voice/issues/172#issuecomment-7925536928; conditions: 20:04 to
 * 21:03, main at 80a53be, nebi at 2bc9cec, no gain, the robot's volume at 75, the cue in Phonon's
 * voice Coralie). The posted figures are signed, the time counting from the moment that Beni took
 * the cue as said, so that the maximum is the echo that came last: the echo of the cue ended before
 * that moment, by
 * - 1,408 ms in median and at least 1,344 ms, in 5 tries out of 5, with the robot saying the cue and
 *   the Mac's microphone near it;
 * - 1,232 ms in median and at least 1,184 ms, in 10 tries out of 10, with the Mac saying it and its
 *   own microphone.
 * Beni then took the cue as said at the end of the audio, which ended with 1,140 to 1,180 ms of
 * silence ("Je t'écoute." was 1,760 ms of audio, of which the voice took 580 to 620 ms), so in
 * these 15 tries the echo was over by the time that the voice was. Since #196, the audio ends
 * KEPT_SILENCE_MS after the voice, and Beni takes the cue as said there: the 100 ms, about 3
 * frames of 32 ms, are a margin over that, a choice and not a measurement. That the echo still ends
 * with the voice, once the audio is cut that way, was not measured again: #189 checks it next to
 * the robot.
 */
export const LISTENING_CUE_ECHO_WAIT_MS = 100;

/**
 * How long nobody may speak in the window that opens once the cue is said, counted from the window's
 * opening, before Beni gives it up and waits for "Hé Beni" again: 5 s, the time that a follow-up has
 * from the end of Beni's voice and that the question's wait for speech has by default, which the
 * window does not take from the settings: `question.noSpeechMs` no longer governs the question after
 * the cue.
 */
export const LISTENING_CUE_WINDOW_MS = 5_000;

/**
 * Whether the microphone that Beni listens through has an echo of its listening cue, which decides
 * what becomes of what the microphone gets while the cue is said: it has none only when the robot
 * says the cue and the robot's microphone is the one that Beni listens through. Then the frames of
 * the microphone are held, to be heard by the window that opens as the cue ends, whose voice
 * verdicts leave them out. In every other case the cue is in what the microphone gets, so the frames
 * over it are dropped, and the window opens after LISTENING_CUE_ECHO_WAIT_MS.
 *
 * Its source is the session of 2026-12-21 next to the real robot (comment of that day on #172,
 * https://github.com/mmaudet/beni-voice/issues/172#issuecomment-7925536928):
 * - The robot's microphone gave no echo of the cue in 11 tries out of 12, though the presenter heard
 *   it, the robot seated in 10 of them and standing in 2. The twelfth gave an echo that ended 544 ms
 *   before the cue was said, 0.9 s after its voice had ended, which may be a noise of the room.
 * - The Mac's microphone heard the cue in every try, whoever said it (see LISTENING_CUE_ECHO_WAIT_MS).
 * ADR 0002 says what it makes of the robot's microphone: the one that its first Consequences
 * reported on 2026-12-19, which heard a long answer, is the same microphone, and why the two
 * differ is not known.
 */
export function hasEchoOfTheCue(settings: { readonly listensThroughTheRobot: boolean }): boolean {
  return !settings.listensThroughTheRobot;
}

/**
 * How Beni's listening cue went after a wake-up: said, skipped because speech followed the phrase,
 * unavailable because no voice rendered it at startup, or failed as the voice played it.
 */
export type ListeningCueOutcome = 'said' | 'skipped' | 'unavailable' | 'failed';

/** An outcome with what the log adds to it: a cue that failed says why. */
export type ListeningCueReport =
  | { readonly outcome: Exclude<ListeningCueOutcome, 'failed'> }
  | { readonly outcome: 'failed'; readonly reason: string };

/**
 * Logs how the cue went, with nothing of the question: a cue that failed as a warning, with why,
 * and any other outcome as information.
 */
export function logListeningCue(logger: Logger, report: ListeningCueReport): void {
  if (report.outcome === 'failed') {
    logger.warn('listening_cue', { outcome: report.outcome, reason: report.reason });
  } else {
    logger.info('listening_cue', { outcome: report.outcome });
  }
}

/** Why the cue was not said, as the log and the measurement of the cue tell it, when the robot cut it. */
const ROBOT_VOICE_CUT = "the robot's voice was cut before its end";

/**
 * How the robot's saying of the cue went, from what its body answers to the request to say it. A
 * body that answers that it has said it, but not all of it, has not said the cue: a newer speech, a
 * cancel or the end of nebi-cockpit's intercom cut it, so its end is not the moment that the cue was
 * said. The conversation tells it so in its log, and so does the command that measures the cue.
 */
export function makeRobotCuePlayback(said: BodySayResult): Playback {
  if (!said.ok) {
    return said;
  }
  return said.completed ? { ok: true } : { ok: false, error: ROBOT_VOICE_CUT };
}

/**
 * How a cue that is over ended: it was said, or at least its saying has ended, as it was said, or
 * failed, or the robot cut it, and the wait for its echo has gone by if it has one; or the presenter
 * cut it with the talk key, which silenced it and has the question begin at once.
 */
export type CueEnd = 'said' | 'cut';

export interface CueSayingOptions {
  /** Calls the end of the wait for the cue's echo, once the cue has been said. */
  readonly clock: Pick<Clock, 'after'>;
  /**
   * Says the cue, and resolves once it has been said, or has failed, or was cut. Its signal aborts
   * when the presenter cuts the cue, which the saying then silences at once.
   */
  readonly say: (cut: AbortSignal) => Promise<void>;
  /**
   * Whether the microphone has an echo of the cue (hasEchoOfTheCue). If so, the cue is not over
   * until LISTENING_CUE_ECHO_WAIT_MS after its saying; if not, it is over as soon as it is said.
   */
  readonly hasAnEcho: boolean;
  /**
   * Told once that the cue is over, so that Beni may listen: how it ended says whether the window
   * opens as it does after a cue that was said, or the question begins at once, as the talk key has
   * it begin. Never told of a cue that was dropped.
   */
  readonly onOver: (how: CueEnd) => void;
}

/**
 * Where a cue is: not begun, said, waiting for its echo to go by after it was said, or over, as it
 * ended or was dropped.
 */
type CueState = 'ready' | 'saying' | 'echo' | 'over';

/**
 * Beni's listening cue, from the moment that nobody has spoken within the delay after "Hé Beni" to
 * the moment Beni listens again: Beni says the cue, and the wait for its echo goes by if the
 * microphone has one. The presenter may cut it with the talk key, in which case Beni listens at
 * once; hands-free listening stopping drops it, and the cue then goes on to its end, unheeded, with
 * no listening after it.
 */
export class CueSaying {
  readonly #options: CueSayingOptions;
  readonly #cutting = new AbortController();
  #state: CueState = 'ready';
  /** Calls off the end of the wait for the echo while it runs, and is null otherwise. */
  #cancelTheWait: (() => void) | null = null;

  constructor(options: CueSayingOptions) {
    this.#options = options;
  }

  /**
   * Says the cue, then waits for its echo if the microphone has one, at the end of which the cue is
   * over. Resolves once the wait runs, or at once when the cue was cut or dropped as it was said, or
   * has no echo to wait for. A saying that throws is reported by the rejection, and the cue is over
   * all the same, so that Beni listens.
   */
  async begin(): Promise<void> {
    this.#state = 'saying';
    try {
      await this.#options.say(this.#cutting.signal);
    } finally {
      this.#waitForTheEcho();
    }
  }

  /**
   * The presenter cut the cue with the talk key, as it is said or while its echo is waited for: the
   * saying is told to stop, and the cue is over at once. A cue that is over is not cut again.
   */
  cut(): void {
    if (this.#state === 'over') {
      return;
    }
    this.#cutting.abort();
    this.#end('cut');
  }

  /**
   * Nobody is to listen after the cue: the wait for its echo is called off, and it is never over.
   * What is being said goes on to its end.
   */
  drop(): void {
    this.#state = 'over';
    this.#cancelTheWait?.();
    this.#cancelTheWait = null;
  }

  #waitForTheEcho(): void {
    if (this.#state !== 'saying') {
      return;
    }
    if (!this.#options.hasAnEcho) {
      this.#end('said');
      return;
    }
    this.#state = 'echo';
    this.#cancelTheWait = this.#options.clock.after(LISTENING_CUE_ECHO_WAIT_MS, () => {
      this.#cancelTheWait = null;
      this.#end('said');
    });
  }

  #end(how: CueEnd): void {
    this.#cancelTheWait?.();
    this.#cancelTheWait = null;
    this.#state = 'over';
    this.#options.onOver(how);
  }
}
