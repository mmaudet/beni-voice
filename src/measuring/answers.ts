// What the measurement of the wake word over Beni's own voice says its answers through: the output
// of the session, as the conversation says an answer through it, and what the measurement reads of
// it beside the conversation's own, which is each frame that goes to the robot, as it goes. The
// conversation's ports are not these and do not change.

/** How an answer went when Beni said it through the output: said to its end, or why it was not. */
export type AnswerSaid = { readonly ok: true } | { readonly ok: false; readonly error: string };

/**
 * What tells of the frames that go to the robot, as they go: the tap on the intercom's connection,
 * which sees each frame that the output sends, whichever way the answer is said, and keeps none.
 */
export interface SentFrames {
  /**
   * Has the listener told of each frame sent from now on, in place of the listener before, and gives
   * what ends it: that ends it only if the listener has not been replaced since.
   */
  listen(listener: (frame: Uint8Array) => void): () => void;
}

/**
 * Beni's output, as the measurement says its fixed answers through it: the texts that
 * `answer-texts.ts` holds, rendered by its voices before anything starts.
 */
export interface AnswerOutput {
  /** How many answers the set holds: the index of an answer is under it. */
  readonly count: number;
  /**
   * Says the answer at the index, counted from 0, as the conversation says an answer through the
   * output, and resolves once it is said. It resolves with why when the answer was not said to its
   * end, as when it was cut, and never rejects. It calls `onSent` with each frame that goes to the
   * robot, as it goes: 20 ms of 48 kHz mono 16-bit audio, whichever way the answer is said, the
   * body's, with its frames all at hand, or the speaker's, with them as they are made.
   */
  say(index: number, onSent: (frame: Uint8Array) => void): Promise<AnswerSaid>;
  /** Silences the answer, if it is being said, so that what it says resolves at once. */
  cut(): void;
}
