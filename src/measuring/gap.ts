import { FRAME_MS } from '../audio/frames.ts';
import type { VoiceActivity } from '../conversation/ports.ts';
import { computeFrameCount } from '../conversation/question-listening.ts';

/**
 * How long the silence after a stretch of voice may last for a stretch that follows it to be the
 * rest of the sentence: 2 s. A voice that comes back later is another sentence, and the gap is none.
 */
export const GAP_LIMIT_MS = 2000;

/**
 * The longest that the first stretch of voice after the wake frame may last to be the tail of "Hé
 * Beni", which a pause follows: 0.5 s. A first stretch that lasts more than that is the question
 * itself, said with no pause that the voice detector hears, and its gap is 0 ms. The bound comes
 * from the tests of the wake word detector (MAX_FRAMES_BEFORE_THE_END, in
 * src/adapters/livekit-wake-word.test.ts), which accept its wake-up up to 10 frames, 0.32 s, before
 * the end of "Hé Beni" as `say` says it: a tail past the wake frame may be as long as that there,
 * and 0.5 s leaves room above it. #181's figures check it at #184's session, on the robot.
 *
 * The stretch is counted in the frames after the wake frame. 0.5 s is 15.6 frames of 32 ms, so a
 * first stretch of 15 frames, 480 ms, is within the bound, and one of 16, 512 ms, is over it.
 */
export const LONGEST_TAIL_MS = 500;

/** The frames that make a first stretch last more than the longest tail: 16. */
const RUN_ON_FRAMES = Math.floor(LONGEST_TAIL_MS / FRAME_MS) + 1;

/** What the finder has made of the frames that it has heard. */
export type GapReading =
  /** Not yet: the first stretch of voice goes on, or the silence after it is not over. */
  | { readonly kind: 'looking' }
  /**
   * A second stretch of voice began after this many frames of silence; or, for 0 frames, the first
   * stretch has lasted longer than the longest tail, and is the question itself, with no pause.
   */
  | { readonly kind: 'found'; readonly frames: number }
  /** No second stretch came within 2 s of the first. */
  | { readonly kind: 'none' };

const LOOKING: GapReading = { kind: 'looking' };
const RUN_ON: GapReading = { kind: 'found', frames: 0 };
const NONE: GapReading = { kind: 'none' };

/**
 * Finds the gap in the verdicts that the voice detector gives of the frames that follow a wake-up:
 * the silence between the first stretch of voice after the wake-up and the next, which is the
 * natural pause before the rest of a sentence that is said in one breath, "Hé Beni, quelle heure
 * est-il ?". It is the pause that the conversation meets after its own wake-up, which a question's
 * listening starts afresh with the frames after the wake frame, as the finder is told them.
 *
 * The first stretch is what the voice detector hears as speech from the wake frame on. With the
 * simulator's `say`, the wake word detector wakes Beni about three frames after the last sound of
 * the phrase, which is the only place that this has been seen: #184's session measures it on the
 * robot. When the phrase's last sound is over by the wake frame, there is no first stretch: the
 * wake frame stands for it then, as the end of the phrase that woke Beni, and the gap runs from it
 * to the next stretch of voice. When the voice does go on past the wake frame, the first stretch is
 * that tail of the phrase, and the gap runs from its end, as long as the tail is no longer than
 * LONGEST_TAIL_MS. A voice that goes on for longer is the question, said with no pause that the
 * voice detector hears: its gap is 0, and what comes after it is no second stretch.
 *
 * The gap is the frames of silence between the first stretch and the second, which the finder gives
 * once the second begins. It gives none when the silence reaches 2 s with no second stretch. A voice
 * that does not stop gives 0, as soon as it has lasted longer than the longest tail: it is told by
 * itself, and whoever listens ends the listening.
 */
export class GapFinder {
  readonly #limitFrames = computeFrameCount(GAP_LIMIT_MS);
  /** The frames of voice in the first stretch, which end at the first frame of silence. */
  #voiced = 0;
  /** The frames of silence since the first stretch, or since the wake frame if it had none. */
  #silent = 0;
  #reading: GapReading = LOOKING;

  /**
   * Takes the verdict on the next frame after the wake frame. Gives the reading once it is made,
   * which it stays, whatever frames come after.
   */
  hear(activity: VoiceActivity): GapReading {
    if (this.#reading.kind !== 'looking') {
      return this.#reading;
    }
    if (activity === 'speech') {
      if (this.#silent > 0) {
        this.#reading = { kind: 'found', frames: this.#silent };
      } else {
        this.#voiced += 1;
        if (this.#voiced >= RUN_ON_FRAMES) {
          this.#reading = RUN_ON;
        }
      }
      return this.#reading;
    }
    this.#silent += 1;
    if (this.#silent >= this.#limitFrames) {
      this.#reading = NONE;
    }
    return this.#reading;
  }
}
