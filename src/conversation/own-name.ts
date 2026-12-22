/**
 * How long after Beni's voice has said a text that names it the wake word detector goes on hearing
 * nothing. The detector wakes as a phrase ends, at most 3 frames of 32 ms after its sound, the limit
 * that its tests set, so a name that ends the audio wakes it a tenth of a second after the audio
 * ends. On top of that come the delays of the speaker and the microphone, and on the robot the time
 * its speaker may trail the body's report that the speech is done. Nobody measured those, so 1 s
 * is a guess with room, ten times what the detector alone needs.
 *
 * It costs a presenter who says "Hé Beni" within a second of the end of an answer that named Beni
 * one more try, which is rare: a person needs a moment to react, and the phrase takes a moment to
 * say.
 */
export const NAME_MARGIN_MS = 1000;

/**
 * Beni's name as a whole word, whatever the case and the accents: Beni, Béni, BENI, and Beni's or
 * Beni-Beni, where what follows is no letter. Benito and Bénin are other words.
 *
 * Only the name as the persona spells it is matched, not words that sound like it, such as Benny,
 * Bénie or Bernie. The model repeats the name as the persona spells it, and a sound-alike is in an
 * answer only when the answer is about something else, which is rare and which no list can bound:
 * the model's near misses depend on the voice (the README's "Wake word model" says that "Hey,
 * Bernie" wakes it with some voices and not with others). When one wakes the detector, Beni
 * listens, and the presenter stops it with Enter or says what they wanted.
 */
const NAME_PATTERN = /(?<!\p{L})beni(?!\p{L})/iu;

/** Whether the text names Beni, as a voice that says it would say its name. */
export function isNameSaid(text: string): boolean {
  return NAME_PATTERN.test(text.normalize('NFD').replace(/\p{M}/gu, ''));
}

/**
 * When the microphone may hold Beni's own voice saying its name, which the wake word detector must
 * not hear: "Hé Beni" wakes it, and so does a voice that says "Beni". In the full run of the
 * recipe's measurement on 2026-12-16, with a score of 0.5 as the threshold, Beni's own answers woke
 * it in 17 of the 107 that say the name, and in none of the 168 that do not.
 *
 * Beni's voice says utterances, each the audio of one request to a voice: the acknowledgement that
 * fills the wait while the brain reads Twake, and the answer. Beni cannot tell where in an
 * utterance's audio a word falls, so an utterance that covers the microphone covers it whole, from
 * the moment its audio starts to play to NAME_MARGIN_MS after it ends, and no finer: an answer of
 * three sentences, one of which says the name, covers all three. In the Mac's microphone, an
 * utterance covers it when its text names Beni, and one that does not covers nothing. The robot's
 * microphone heard Beni's own voice loud enough to wake it, whatever it said, when a long answer was
 * measured on 2026-12-19, but gave back none of the short listening cue in 11 tries of 12 on
 * 2026-12-21, and why the two differ is not known (ADR 0002). No answer has been measured since, so
 * when Beni listens through the robot's microphone every utterance covers it, as the window is
 * told when it is made.
 *
 * The acknowledgements and the listening cue are fixed, and none names Beni (the tests of the
 * sources and of the messages pin it), so on the Mac only the answers are given to this window. On
 * the robot, whose body is asked to say a text whichever it is, the window is given what the body
 * is asked to say, the answers, the acknowledgements and the cue. Nothing listens for the wake word
 * while Beni says the cue, nor in the window that follows it, but the window outlasts the cue: it
 * covers the robot's microphone to NAME_MARGIN_MS after the cue, as it does after any utterance, and
 * a detector that listens again by then, as after M has muted and turned hands-free listening back
 * on, is kept from hearing Beni's own voice.
 */
export class OwnNameWindow {
  /**
   * Whether every utterance covers the microphone, whatever its text: the robot's microphone hears
   * Beni's own voice loud enough for any of it to wake Beni, its echo cancellation
   * notwithstanding (#149).
   */
  readonly #coversEveryUtterance: boolean;
  /** Whether Beni's voice is saying an utterance that covers the microphone. */
  #saying = false;
  /** The monotonic time up to which the last utterance that covered it covers the microphone. */
  #coveredUntil = Number.NEGATIVE_INFINITY;

  constructor(options: { readonly coversEveryUtterance: boolean }) {
    this.#coversEveryUtterance = options.coversEveryUtterance;
  }

  /**
   * The audio of an utterance starts to play: it covers the microphone if its text names Beni, or
   * whatever it says when every utterance does. Beginning cannot fail, so there is nothing to return.
   */
  beginUtterance(text: string): void {
    if (this.#coversEveryUtterance || isNameSaid(text)) {
      this.#saying = true;
    }
  }

  /**
   * The audio of the utterance that began has ended, or has been stopped. Ending cannot fail, so
   * there is nothing to return.
   */
  endUtterance(now: number): void {
    if (this.#saying) {
      this.#saying = false;
      this.#coveredUntil = now + NAME_MARGIN_MS;
    }
  }

  /** Whether what the microphone hands out at this time may hold Beni's voice saying its name. */
  isCovering(now: number): boolean {
    return this.#saying || now < this.#coveredUntil;
  }
}
