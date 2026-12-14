import type { TextLength } from './ports.ts';

/**
 * The most Beni says of an answer: three short sentences, as the persona asks, and 200 characters,
 * about 10 s of speech with Phonon.
 */
export const SPOKEN_LIMITS: TextLength = { sentences: 3, characters: 200 };

/**
 * Titles written before a name, after which a period ends no sentence, as after an initial such as
 * the F of John F. Kennedy, or the M of M. Dupont.
 */
const TITLES: ReadonlySet<string> = new Set(['MM', 'Mme', 'Mmes', 'Mlle', 'Dr', 'Mr', 'Mrs', 'Ms']);

/** What Beni says of the model's answer, and how much of it was left out, if any. */
export interface SpokenAnswer {
  readonly text: string;
  readonly leftOut: TextLength | null;
}

/**
 * What Beni says of the model's answer, on one line: its whole sentences, while they fit, or else
 * the start of the first one, so that a question never gets silence for an answer. A last sentence
 * without its final punctuation was left unfinished, as the token cap leaves it, so it is never
 * said unless it is the only one.
 */
export function computeSpokenAnswer(written: string): SpokenAnswer {
  const text = written.trim().replace(/\s+/gu, ' ');
  const ends = computeSentenceEnds(text);
  const sayable = hasFinalPunctuation(text) || ends.length === 1 ? ends : ends.slice(0, -1);
  const fitting = sayable.filter(
    (end, index) => index < SPOKEN_LIMITS.sentences && end <= SPOKEN_LIMITS.characters,
  );
  const spoken =
    fitting.length === 0
      ? computeSentenceStart(text.slice(0, sayable[0]))
      : text.slice(0, fitting.at(-1)).trim();
  if (spoken === text) {
    return { text, leftOut: null };
  }
  const sentencesSaid = Math.max(fitting.length, 1);
  return {
    text: spoken,
    leftOut: { sentences: ends.length - sentencesSaid, characters: text.length - spoken.length },
  };
}

/**
 * The start of a sentence too long to say: up to its last comma or semicolon within the limit,
 * closed by a period, or else up to its last word within it, closed by an ellipsis. A comma in the
 * first half of the limit would leave too little to say, such as the "Oui" of "Oui, vous avez…".
 */
function computeSentenceStart(sentence: string): string {
  const limit = SPOKEN_LIMITS.characters;
  const clauseEnd = [...sentence.matchAll(/\s*[,;](?=\s)/gu)]
    .map((match) => match.index)
    .filter((index) => index >= limit / 2 && index < limit)
    .at(-1);
  if (clauseEnd !== undefined) {
    return `${sentence.slice(0, clauseEnd)}.`;
  }
  const wordEnd = sentence.lastIndexOf(' ', limit - 1);
  return `${sentence.slice(0, wordEnd > 0 ? wordEnd : limit - 1).trimEnd()}…`;
}

/** How long a text is, its sentences counted as in what Beni says. */
export function computeTextLength(text: string): TextLength {
  const trimmed = text.trim();
  return { sentences: computeSentenceEnds(trimmed).length, characters: trimmed.length };
}

/**
 * Where each sentence of the text ends: at its final punctuation, before a space and the start of
 * the next one, a capital letter or a digit, maybe after an opening quote, but not at the period of
 * a title; the last one at the end of the text.
 */
function computeSentenceEnds(text: string): number[] {
  const ends = [...text.matchAll(/[.!?…]+(?=\s+(?:["«“‘(]\s*)?[\p{Lu}\p{Nd}])/gu)]
    .filter((match) => match[0] !== '.' || !isAfterTitle(text.slice(0, match.index)))
    .map((match) => match.index + match[0].length);
  return [...ends, text.length];
}

function isAfterTitle(before: string): boolean {
  const word = /\p{L}+$/u.exec(before)?.[0] ?? '';
  return TITLES.has(word) || /^\p{Lu}$/u.test(word);
}

/** True when the text ends a sentence, maybe inside closing quotes, French spaced ones included. */
function hasFinalPunctuation(text: string): boolean {
  return /[.!?…](?:\s*["»”’)\]])*$/u.test(text);
}
