import type { BodySayResult, Clock, Logger, Playback } from './ports.ts';

/**
 * How long the voice detector hears the frames that follow "Hé Beni" for speech, before Beni says
 * its listening cue: a question said in the same breath as the phrase, or just after it, is heard
 * as it is, with no cue to talk over it. A choice, to be measured next to the robot (#77).
 */
export const LISTENING_CUE_DELAY_MS = 600;

/**
 * How long after the end of Beni's listening cue the question's recording begins, so that the end
 * of Beni's own voice, which may still be reaching the microphone, is not taken for the start of
 * the question. It is half of the second of NAME_MARGIN_MS, which keeps the end of an answer from
 * waking the wake word detector and from opening the window of a follow-up: a presenter who has
 * just heard an answer needs a moment to react to it, but one who has just heard that Beni listens
 * speaks right after the cue, and a whole second would take the start of their question. Like that
 * second, it is a guess, which #77 measures next to the robot, whose microphone hears Beni's own
 * voice loud (ADR 0002).
 */
export const LISTENING_CUE_MARGIN_MS = 500;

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
 * cancel or the end of nebi-cockpit's intercom cut it, so no margin may count from its end. The
 * conversation tells it so in its log, and so does the command that measures the cue.
 */
export function makeRobotCuePlayback(said: BodySayResult): Playback {
  if (!said.ok) {
    return said;
  }
  return said.completed ? { ok: true } : { ok: false, error: ROBOT_VOICE_CUT };
}

export interface CueSayingOptions {
  /** Calls the end of the margin, once the cue has been said. */
  readonly clock: Pick<Clock, 'after'>;
  /**
   * Says the cue, and resolves once it has been said, or has failed, or was cut. Its signal aborts
   * when the presenter cuts the cue, which the saying then silences at once.
   */
  readonly say: (cut: AbortSignal) => Promise<void>;
  /**
   * Told once that the cue is over, so that the question's recording may begin: its margin has
   * gone by, or it was cut. Never told of a cue that was dropped.
   */
  readonly onOver: () => void;
}

/** Where a cue is: not begun, said, in the margin that follows, or over, as it ended or was dropped. */
type CueState = 'ready' | 'saying' | 'margin' | 'over';

/**
 * Beni's listening cue, from the moment that nobody has spoken within the delay after "Hé Beni" to
 * the moment the question's recording may begin: Beni says the cue, then the margin goes by. The
 * presenter may cut it with the talk key, in which case the recording begins at once; hands-free
 * listening stopping drops it, and the cue then goes on to its end, unheeded, with no recording
 * after it.
 */
export class CueSaying {
  readonly #options: CueSayingOptions;
  readonly #cutting = new AbortController();
  #state: CueState = 'ready';
  /** Calls off the margin's end while it runs, and is null otherwise. */
  #cancelTheMargin: (() => void) | null = null;

  constructor(options: CueSayingOptions) {
    this.#options = options;
  }

  /**
   * Says the cue, then runs its margin, at the end of which the cue is over. Resolves once the
   * margin runs, or at once when the cue was cut or dropped as it was said. A saying that throws is
   * reported by the rejection, and the margin runs all the same, so that the question follows.
   */
  async begin(): Promise<void> {
    this.#state = 'saying';
    try {
      await this.#options.say(this.#cutting.signal);
    } finally {
      this.#runTheMargin();
    }
  }

  /**
   * The presenter cut the cue with the talk key, as it is said or in its margin: the saying is told
   * to stop, and the cue is over at once. A cue that is over is not cut again.
   */
  cut(): void {
    if (this.#state === 'over') {
      return;
    }
    this.#cutting.abort();
    this.#end();
  }

  /**
   * No question is to be recorded after the cue: its margin is called off, and it is never over.
   * What is being said goes on to its end.
   */
  drop(): void {
    this.#state = 'over';
    this.#cancelTheMargin?.();
    this.#cancelTheMargin = null;
  }

  #runTheMargin(): void {
    if (this.#state !== 'saying') {
      return;
    }
    this.#state = 'margin';
    this.#cancelTheMargin = this.#options.clock.after(LISTENING_CUE_MARGIN_MS, () => {
      this.#cancelTheMargin = null;
      this.#end();
    });
  }

  #end(): void {
    this.#cancelTheMargin?.();
    this.#cancelTheMargin = null;
    this.#state = 'over';
    this.#options.onOver();
  }
}
