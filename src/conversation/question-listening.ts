/** How a question ends other than with the talk key, each limit a duration in milliseconds. */
export interface QuestionSettings {
  /** How long a silence that follows speech ends the question. */
  readonly silenceMs: number;
  /** How long Beni waits for speech once it listens, before it goes back to idle. */
  readonly noSpeechMs: number;
  /** How long a question may last, after which it is cut and answered as it is. */
  readonly limitMs: number;
}
