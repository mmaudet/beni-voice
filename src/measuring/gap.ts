import type { VoiceActivity } from '../conversation/ports.ts';
import { computeFrameCount } from '../conversation/question-listening.ts';

/**
 * How long the silence after a stretch of voice may last for a stretch that follows it to be the
 * rest of the sentence: 2 s. A voice that comes back later is another sentence, and the gap is none.
 */
export const GAP_LIMIT_MS = 2000;

/** What the finder has made of the frames that it has heard. */
export type GapReading =
  /** Not yet: the first stretch of voice goes on, or the silence after it is not over. */
  | { readonly kind: 'looking' }
  /** A second stretch of voice began after this many frames of silence. */
  | { readonly kind: 'found'; readonly frames: number }
  /** No second stretch came within 2 s of the first. */
  | { readonly kind: 'none' };

const LOOKING: GapReading = { kind: 'looking' };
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
 * that tail of the phrase, and the gap runs from its end.
 *
 * The gap is the frames of silence between the first stretch and the second, which the finder gives
 * once the second begins. It gives none when the silence reaches 2 s with no second stretch. A voice
 * that does not stop gives no gap either, which the finder cannot tell by itself, as it waits for a
 * silence for as long as it is told frames: whoever listens ends the listening.
 */
export class GapFinder {
  readonly #limitFrames = computeFrameCount(GAP_LIMIT_MS);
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
